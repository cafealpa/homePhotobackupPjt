package com.homephoto.server.api

import com.homephoto.server.db.*
import com.homephoto.server.service.AssetIngestService
import com.homephoto.server.worker.CaptionWorker
import com.homephoto.server.search.CaptionSearchCandidates
import org.jetbrains.exposed.sql.*
import org.jetbrains.exposed.sql.SqlExpressionBuilder.eq
import org.jetbrains.exposed.sql.SqlExpressionBuilder.isNull
import org.jetbrains.exposed.sql.SqlExpressionBuilder.isNotNull
import org.jetbrains.exposed.sql.SqlExpressionBuilder.inList
import org.jetbrains.exposed.sql.SqlExpressionBuilder.inSubQuery
import org.jetbrains.exposed.sql.SqlExpressionBuilder.like
import org.jetbrains.exposed.sql.transactions.transaction
import org.springframework.web.bind.annotation.*
import java.time.LocalDateTime

/** 사진 한 장의 완료 트랜잭션이 커밋되면 다음 조회부터 바로 노출한다. */
@RestController
@RequestMapping("/api/v1/admin/captions")
class CaptionController(private val worker: CaptionWorker, private val semantic: CaptionSearchCandidates) {
    data class Item(val assetId: Long, val filename: String, val caption: String?, val tags: List<String>,
                    val model: String?, val analyzedAt: String?, val status: String, val error: String?)
    data class Page(val total: Long, val items: List<Item>, val semanticState: String = "idle",
                    val textSearchState: String = semanticState, val imageSearchState: String = "disabled")
    private fun active() = (Assets.mediaType eq "PHOTO") and Assets.deletedAt.isNull() and Assets.purgedAt.isNull()
    private fun photos() = Assets.join(Jobs, JoinType.LEFT, Assets.id, Jobs.assetId) { Jobs.jobType eq "CAPTION" }
        .join(Captions, JoinType.LEFT, Assets.id, Captions.assetId)

    private data class Snapshot(val scenes: Long, val people: Long, val counts: Map<String, Long>)
    private var cached: Snapshot? = null

    @Synchronized private fun snapshot(): Snapshot = transaction {
        val revisions = exec("SELECT scenes,people FROM gallery_revisions WHERE id=1") { row ->
            row.next(); row.getLong(1) to row.getLong(2)
        }!!
        val counts = cached?.takeIf { it.scenes == revisions.first }?.counts ?: exec("""
            SELECT COUNT(*), COUNT(c.asset_id),
                COUNT(CASE WHEN j.status='PENDING' THEN 1 END),
                COUNT(CASE WHEN j.status='RUNNING' THEN 1 END),
                COUNT(CASE WHEN j.status='FAILED' THEN 1 END),
                COUNT(*) - COUNT(c.asset_id)
            FROM assets a LEFT JOIN jobs j ON j.asset_id=a.id AND j.job_type='CAPTION'
            LEFT JOIN captions c ON c.asset_id=a.id
            WHERE a.media_type='PHOTO' AND a.deleted_at IS NULL AND a.purged_at IS NULL
        """.trimIndent()) { row ->
            row.next()
            listOf("total", "completed", "pending", "running", "failed", "missing")
                .mapIndexed { i, key -> key to row.getLong(i + 1) }.toMap()
        }!!
        Snapshot(revisions.first, revisions.second, counts).also { cached = it }
    }

    @GetMapping("/status") fun status(): Map<String, Any> {
        val snapshot = snapshot()
        return mapOf("revision" to snapshot.scenes, "peopleRevision" to snapshot.people,
            "worker" to worker.status(), "counts" to snapshot.counts, "textSearch" to (semantic.status() ?: com.homephoto.server.search.CaptionTextSearch.Status("disabled", 0)))
    }

    @GetMapping fun list(@RequestParam(defaultValue = "completed") filter: String,
                         @RequestParam(defaultValue = "") q: String,
                         @RequestParam(defaultValue = "0") page: Int,
                         @RequestParam(required = false) clusterId: Int? = null): Page {
        require(page in 0..1_000_000 && q.length <= 200) { "검색 범위를 확인하세요" }
        require(clusterId == null || clusterId >= 0) { "인물 선택을 확인하세요" }
        require(filter in setOf("all", "completed", "pending", "failed", "missing")) { "지원하지 않는 필터" }
        val text = q.trim()
        // Never hold a SQLite transaction while waiting for the optional worker.
        val candidates = if (text.isEmpty()) CaptionSearchCandidates.Result(state = "idle")
        else if (clusterId == null) semantic.find(text)
        else {
            val ids = transaction {
                (Faces innerJoin Assets).select(Faces.assetId).where {
                    active() and (Faces.clusterId eq clusterId) and (Faces.hidden eq false)
                }.withDistinct().map { it[Faces.assetId] }.toSet()
            }
            semantic.find(text, ids)
        }
        return transaction {
            val condition = when (filter) {
                "all" -> Op.TRUE
                "completed" -> Captions.assetId.isNotNull()
                "pending" -> Jobs.status inList listOf("PENDING", "RUNNING")
                "failed" -> Jobs.status eq "FAILED"
                "missing" -> Captions.assetId.isNull()
                else -> throw IllegalArgumentException("지원하지 않는 필터")
            }
            val words = text.split(Regex("\\s+")).filter(String::isNotBlank).distinct()
            val lexical = words.map { word ->
                (Captions.caption like "%$word%") or (Captions.tags like "%$word%") or
                    (Assets.originalFilename like "%$word%") or
                    com.homephoto.server.search.CaptionSceneSource.personMatches(word)
            }.reduceOrNull { left, right -> left and right } ?: Op.TRUE
            val visual = if (candidates.ids.isEmpty()) Op.FALSE else Assets.id inList candidates.ids
            val search = if (text.isEmpty()) Op.TRUE else lexical or visual
            // 얼굴 수정/숨김은 벡터 캐시와 관계없이 현재 DB 상태로 다시 확인한다.
            val person = if (clusterId == null) Op.TRUE else Assets.id inSubQuery
                Faces.select(Faces.assetId).where { (Faces.clusterId eq clusterId) and (Faces.hidden eq false) }
            val query = photos().selectAll().where { active() and condition and search and person }
            val total = query.count()
            // 단어·벡터 동시 일치, 단어 일치, 벡터 일치 순서. 각 그룹 안에서는 결합 순위를 유지한다.
            val rank = Case().When(lexical and visual, intLiteral(2)).When(lexical, intLiteral(1)).Else(intLiteral(0))
            val visualOrder = Case().When(Op.FALSE, intLiteral(201))
            candidates.ids.forEachIndexed { index, id -> visualOrder.When(Assets.id eq id, intLiteral(index)) }
            val visualRank = visualOrder.Else(intLiteral(201))
            Page(total, query.orderBy(rank to SortOrder.DESC, visualRank to SortOrder.ASC,
                Captions.createdAt to SortOrder.DESC, Assets.id to SortOrder.DESC)
                .limit(40).offset(page.toLong() * 40).map { row ->
                    Item(row[Assets.id], row[Assets.originalFilename], row.getOrNull(Captions.caption),
                        row.getOrNull(Captions.tags)?.split(',')?.filter(String::isNotBlank).orEmpty(),
                        row.getOrNull(Captions.model), row.getOrNull(Captions.createdAt),
                        row.getOrNull(Jobs.status) ?: "NONE", row.getOrNull(Jobs.lastError))
                }, candidates.state, candidates.textState, candidates.imageState)
        }
    }

    data class EnqueueRequest(val mode: String = "missing")
    /** 완료 결과는 보존한다. 실행 중인 작업은 건드리지 않고 실패만 명시적으로 재등록한다. */
    @PostMapping("/enqueue") fun enqueue(@RequestBody request: EnqueueRequest): Map<String, Int> = transaction {
        require(request.mode in setOf("missing", "failed")) { "지원하지 않는 등록 방식" }
        val now = LocalDateTime.now().format(AssetIngestService.ISO)
        val eligible = "a.media_type = 'PHOTO' AND a.deleted_at IS NULL AND a.purged_at IS NULL"
        if (request.mode == "failed") exec("""
            UPDATE jobs SET status='PENDING', attempts=0, last_error=NULL, updated_at='$now'
            WHERE job_type='CAPTION' AND status='FAILED' AND asset_id IN (SELECT a.id FROM assets a WHERE $eligible)
        """.trimIndent()) else exec("""
            INSERT INTO jobs(asset_id,job_type,status,priority,attempts,updated_at)
            SELECT a.id,'CAPTION','PENDING',0,0,'$now' FROM assets a
            WHERE $eligible AND NOT EXISTS (SELECT 1 FROM captions c WHERE c.asset_id=a.id)
            ON CONFLICT(asset_id,job_type) DO UPDATE SET status='PENDING', attempts=0,last_error=NULL,updated_at='$now'
            WHERE jobs.status IN ('DONE','FAILED')
        """.trimIndent())
        val count = exec("SELECT changes()") { rs -> rs.next(); rs.getInt(1) } ?: 0
        mapOf("queued" to count)
    }
}
