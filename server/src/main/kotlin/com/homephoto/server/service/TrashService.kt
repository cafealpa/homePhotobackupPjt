package com.homephoto.server.service

import com.homephoto.server.api.AssetDto
import com.homephoto.server.api.toAssetDto
import com.homephoto.server.config.AppProperties
import com.homephoto.server.storage.StorageAdapter
import com.homephoto.server.publication.GooglePhotosPublicationQueue
import com.homephoto.server.db.Assets
import com.homephoto.server.db.Captions
import com.homephoto.server.db.Faces
import com.homephoto.server.db.Jobs
import org.jetbrains.exposed.sql.ResultRow
import org.jetbrains.exposed.sql.SqlExpressionBuilder.eq
import org.jetbrains.exposed.sql.and
import org.jetbrains.exposed.sql.deleteWhere
import org.jetbrains.exposed.sql.selectAll
import org.jetbrains.exposed.sql.transactions.transaction
import org.jetbrains.exposed.sql.update
import org.slf4j.LoggerFactory
import org.springframework.scheduling.annotation.Scheduled
import org.springframework.stereotype.Service
import java.time.LocalDateTime
import org.springframework.http.HttpStatus
import org.springframework.web.server.ResponseStatusException
import kotlin.io.path.deleteIfExists

/** 휴지통 영구 삭제 처리. 파일·faces·jobs를 제거하고 행은 재백업 스킵용 묘비로 남긴다. */
@Service
class TrashService(
    private val props: AppProperties,
    private val thumbnailService: ThumbnailService,
    private val locks: AssetLocks,
    private val originals: StorageAdapter,
    private val publications: GooglePhotosPublicationQueue? = null,
    private val activity: ServerActivity = ServerActivity(),
) {
    private val cleaning=java.util.concurrent.atomic.AtomicBoolean()

    private val log = LoggerFactory.getLogger(javaClass)

    /** 휴지통의 한 항목을 영구 삭제한다. */
    fun purge(id: Long): Boolean = withAsset(id) { row ->
        // 목록을 조회한 뒤 복원됐을 수 있으므로 락 안에서 최신 상태를 확인한다.
        if (row[Assets.deletedAt] == null || row[Assets.purgedAt] != null) return@withAsset false
        val hash = row[Assets.hash]
        originals.delete(row[Assets.originalPath])
        ThumbnailService.SIZES.forEach { size ->
            thumbnailService.thumbPath(hash, size).deleteIfExists()
        }
        transaction {
            Assets.update({ Assets.id eq id }) {
                it[purgedAt] = LocalDateTime.now().format(AssetIngestService.ISO)
            }
            Faces.deleteWhere { Faces.assetId eq id }
            Jobs.deleteWhere { Jobs.assetId eq id }
            Captions.deleteWhere { Captions.assetId eq id }
            exec("DELETE FROM document_search_chunks WHERE asset_id=$id")
            exec("DELETE FROM document_analysis WHERE asset_id=$id")
        }
        runCatching { publications?.cancelInactive(id) }
            .onFailure { log.warn("원본 영구 삭제는 완료됐지만 게시 준비 정리 실패: asset={} ({})", id, it.javaClass.simpleName) }
        log.info("영구 삭제: #{} {} — 파일 제거, 해시는 재백업 스킵용 묘비로 유지", id, row[Assets.originalFilename])
        true
    } ?: false

    fun trash(id: Long, acceptAlreadyTrashed: Boolean = false): Boolean = withAsset(id) { row ->
        if (row[Assets.deletedAt] != null) return@withAsset acceptAlreadyTrashed
        transaction {
            Assets.update({ Assets.id eq id }) {
                it[deletedAt] = LocalDateTime.now().format(AssetIngestService.ISO)
            }
        }
        runCatching { publications?.cancelInactive(id) }
            .onFailure { log.warn("휴지통 이동은 완료됐지만 게시 준비 정리 실패: asset={} ({})", id, it.javaClass.simpleName) }
        log.info("휴지통 이동: #{} {} ({}일 후 자동 영구 삭제)", id, row[Assets.originalFilename], props.trashRetentionDays)
        true
    } ?: false

    fun trashSelection(ids: List<Long>): List<Long> = ids.distinct().chunked(50).flatMap { batch ->
        try {
            trashBatch(batch)
        } catch (e: Exception) {
            // 한 행의 DB 오류로 전체가 롤백되면 항목별로 재시도해 실제 실패 ID만 응답한다.
            log.warn("휴지통 일괄 이동 재시도 ({}건)", batch.size, e)
            batch.filterNot { id ->
                try { trash(id, acceptAlreadyTrashed = true) }
                catch (failure: Exception) { log.warn("휴지통 이동 실패: asset={}", id, failure); false }
            }
        }
    }

    private fun trashBatch(ids: List<Long>): List<Long> {
        val hashes = transaction {
            Assets.select(Assets.id, Assets.hash).where { Assets.id inList ids }.associate { it[Assets.id] to it[Assets.hash] }
        }
        return locks.withHashes(hashes.values) {
            val (present, moved) = transaction {
                val rows = Assets.select(Assets.id, Assets.hash, Assets.deletedAt).where { Assets.id inList ids }
                    .filter { hashes[it[Assets.id]] == it[Assets.hash] }
                val active = rows.filter { it[Assets.deletedAt] == null }.map { it[Assets.id] }
                if (active.isNotEmpty()) Assets.update({ Assets.id inList active }) {
                    it[deletedAt] = LocalDateTime.now().format(AssetIngestService.ISO)
                }
                rows.map { it[Assets.id] }.toSet() to active
            }
            try {
                publications?.cancelInactive(moved)
            } catch (e: Exception) {
                log.warn("일괄 이동 후 게시 정리 재시도", e)
                moved.forEach { id -> runCatching { publications?.cancelInactive(id) }
                    .onFailure { log.warn("게시 정리 실패: asset={}", id, it) } }
            }
            ids.filterNot { it in present }
        }
    }

    fun restore(id: Long): AssetDto? = withAsset(id) { row ->
        if (row[Assets.deletedAt] == null || row[Assets.purgedAt] != null) return@withAsset null
        // 파일 삭제 중 실패한 항목은 원본 재업로드로 복구해야 한다.
        if (originals.stat(row[Assets.originalPath]) == null) {
            throw ResponseStatusException(
                HttpStatus.CONFLICT, "original missing; re-upload required",
            )
        }
        transaction {
            Assets.update({ Assets.id eq id }) { it[deletedAt] = null }
            Assets.selectAll().where { Assets.id eq id }.first().toAssetDto()
        }
    }

    private fun <T> withAsset(id: Long, action: (ResultRow) -> T): T? {
        val hash = transaction {
            Assets.select(Assets.hash).where { Assets.id eq id }.firstOrNull()?.get(Assets.hash)
        } ?: return null
        return locks.withHash(hash) {
            val current = transaction { Assets.selectAll().where { Assets.id eq id }.firstOrNull() }
            current?.let(action)
        }
    }

    /** 휴지통에 있는(아직 영구 삭제 안 된) 행들 */
    fun trashRows(): List<ResultRow> = transaction {
        Assets.selectAll()
            .where { Assets.deletedAt.isNotNull() and Assets.purgedAt.isNull() }
            .toList()
    }

    /** 보관 기간이 지난 휴지통 항목 자동 영구 삭제 — 1시간 후 시작, 6시간마다 */
    @Scheduled(initialDelay = 3_600_000, fixedDelay = 21_600_000)
    fun purgeExpired() {
        if(!cleaning.compareAndSet(false,true)) return
        val accepted=activity.launch("TRASH_CLEANUP","trash-cleanup") {
            try { ProcessMonitor.checkpoint(); runPurgeExpired() }
            catch(e: Exception) { if(!ProcessMonitor.cancelled()) activity.issue("TRASH_CLEANUP","휴지통 자동 정리 실패: ${e.javaClass.simpleName}") }
            finally { cleaning.set(false) }
        }
        if(!accepted) cleaning.set(false)
    }

    private fun runPurgeExpired() {
        val cutoff = LocalDateTime.now().minusDays(props.trashRetentionDays).format(AssetIngestService.ISO)
        val expired = transaction {
            Assets.selectAll()
                .where {
                    Assets.deletedAt.isNotNull() and Assets.purgedAt.isNull() and (Assets.deletedAt less cutoff)
                }
                .toList()
        }
        var done=0L; var failed=0L
        fun report() { activity.progress("TRASH_CLEANUP",ProcessManagementService.Counts(done=done,failed=failed,pending=expired.size-done-failed,total=expired.size.toLong())) }
        report()
        val purged = expired.count { row ->
            ProcessMonitor.checkpoint()
            ProcessMonitor.stage("기간이 지난 휴지통 항목 정리","사진 #${row[Assets.id]}")
            runCatching { purge(row[Assets.id]) }
                .onSuccess { done++ }
                .onFailure { failed++; activity.issue("TRASH_CLEANUP","사진 #${row[Assets.id]} 정리 실패: ${it.javaClass.simpleName}"); log.error("자동 영구 삭제 실패: #{} — 다음 주기에 재시도", row[Assets.id], it) }
                .also { report() }
                .getOrDefault(false)
        }
        if(failed==0L) activity.success("TRASH_CLEANUP","휴지통 자동 정리 완료 · ${purged}건")
        log.info("휴지통 자동 비우기: {}건 영구 삭제 (보관 {}일 초과)", purged, props.trashRetentionDays)
    }
}
