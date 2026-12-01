package com.homephoto.server.search

import com.homephoto.server.config.AppProperties
import com.homephoto.server.db.Assets
import com.homephoto.server.db.Faces
import com.homephoto.server.service.PhotoDateRange
import com.homephoto.server.service.ThumbnailService
import com.homephoto.server.service.ServerActivity
import com.homephoto.server.service.ProcessMonitor
import jakarta.annotation.PreDestroy
import org.jetbrains.exposed.sql.*
import org.jetbrains.exposed.sql.transactions.transaction
import org.slf4j.LoggerFactory
import org.springframework.scheduling.annotation.Scheduled
import org.springframework.stereotype.Service
import org.springframework.http.HttpStatus
import org.springframework.web.server.ResponseStatusException
import java.nio.file.Files
import java.nio.file.Path
import java.time.LocalDate
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import javax.imageio.ImageIO

/** API name retained for clients; all work now runs inside the JVM. */
@Service
class PhotoSearchProcess(private val props: PhotoSearchProperties, private val app: AppProperties,
                         private val thumbnails: ThumbnailService, private val activity: ServerActivity) : SearchBackend {
    data class Status(val state: String, val message: String, val canStart: Boolean = false,
        val canStop: Boolean = false, val indexedPhotos: Long = 0, val indexedFaces: Long = 0,
        val processed: Long = 0, val failed: Long = 0, val lastError: String? = null,
        val model: String = SiglipEncoder.ID)
    private val log = LoggerFactory.getLogger(javaClass)
    private val executor = Executors.newSingleThreadExecutor { Thread(it, "photo-vector-index").apply { isDaemon = true } }
    private val busy = AtomicBoolean()
    private val resources = Any()
    @Volatile private var paused = false
    @Volatile private var closed = false
    @Volatile private var nextScan = 0L
    @Volatile private var settingsRevision = 0L
    @Volatile private var state = if (props.enabled) "starting" else "disabled"
    @Volatile private var indexedPhotos = 0L
    @Volatile private var indexedFaces = 0L
    @Volatile private var processed = 0L
    @Volatile private var failed = 0L
    @Volatile private var lastError: String? = null
    private var photos: LocalVectorIndex? = null
    private var faces: LocalVectorIndex? = null
    private var encoder: PhotoEncoder? = null
    private val reconciledAt = mutableMapOf<PhotoIndexChanges.Kind, Long>()
    internal var encoderFactory: (Path) -> PhotoEncoder = ::SiglipEncoder
    private val root get() = if (props.indexDir.isBlank()) app.storageRoot.resolve("vector-search") else Path.of(props.indexDir)
    val enabled get() = props.enabled
    private fun stopped() = closed || !props.enabled || paused || activity.blocked("PHOTO_INDEX")

    fun status(): Status {
        val isPaused = paused || activity.blocked("PHOTO_INDEX")
        val current = if (closed) "stopped" else if (!props.enabled) "disabled" else if (isPaused) {
            if (busy.get()) "stopping" else "stopped"
        } else state
        val message = when (current) {
            "disabled" -> "검색이 꺼져 있어요. 사진·얼굴 벡터 검색 사용을 켜고 설정을 저장해 주세요."
            "stopped" -> "자동 인덱싱을 중지했어요. 준비된 인덱스는 계속 검색할 수 있어요."
            "stopping" -> "현재 사진 처리를 마친 뒤 인덱싱을 중지해요."
            "starting" -> "JVM 검색 모델과 인덱스를 준비하고 있어요."
            "indexing" -> "사진과 얼굴 검색 인덱스를 갱신하고 있어요."
            "model_missing" -> "사진 검색 모델이 없어요. 설정의 모델 확인·다운로드 버튼으로 준비해 주세요. 얼굴 인덱싱은 계속 동작해요."
            "failed" -> "검색 인덱싱에 실패했어요. 오류를 확인해 주세요. 잠시 후 자동 재시도해요."
            "partial" -> "일부 항목을 처리하지 못했어요. 다음 순회에서 다시 시도해요."
            else -> "검색 준비가 됐어요. 새 사진과 얼굴은 자동으로 반영해요."
        }
        return Status(current, message, props.enabled && !closed && !activity.draining && (isPaused || current in setOf("failed", "model_missing", "partial")) && !busy.get(),
            props.enabled && !closed && !isPaused, indexedPhotos, indexedFaces, processed, failed, lastError)
    }
    @Synchronized fun setEnabled(enabled: Boolean) {
        if (props.enabled == enabled) return
        props.enabled = enabled
        settingsRevision++
        nextScan = 0
        if (enabled) {
            state = "starting"
            paused = false
        }
    }

    fun start(): Status {
        if (!props.enabled || closed) throw ResponseStatusException(HttpStatus.CONFLICT, status().message)
        if (activity.draining) return status()
        if (!activity.startProcess("PHOTO_INDEX")) resumeIndexing()
        return status()
    }
    @Synchronized internal fun resumeIndexing() {
        check(props.enabled && !closed && !activity.blocked("PHOTO_INDEX")) { "사진 검색 인덱싱을 시작할 수 없습니다." }
        paused = false; nextScan = 0
        tick()
    }
    fun stop(): Status {
        if (!activity.stopProcess("PHOTO_INDEX")) paused = true
        return status()
    }

    @Scheduled(fixedDelay = 1000, initialDelay = 15000)
    @Synchronized fun tick() {
        if (!props.enabled || stopped() || System.currentTimeMillis() < nextScan || !busy.compareAndSet(false, true)) return
        val revision = settingsRevision
        executor.submit {
            if (!activity.enter("PHOTO_INDEX")) { busy.set(false); return@submit }
            try {
                com.homephoto.server.service.ProcessMonitor.stage("모델 준비·검색 인덱스 갱신")
                scan()
                if(!stopped()) {
                    if (state == "ready") activity.success("PHOTO_INDEX","검색 인덱스 갱신 완료")
                    else if (state in setOf("model_missing","partial")) activity.issue("PHOTO_INDEX",status().message)
                }
            }
            catch (e: Exception) { fail(e) }
            catch (e: LinkageError) { fail(e) }
            finally {
                nextScan = if (!props.enabled || revision != settingsRevision) 0 else System.currentTimeMillis() + if (state == "failed") 60000 else 300000
                try { if (closed) closeResources() }
                finally { busy.set(false); activity.leave("PHOTO_INDEX") }
            }
        }
    }
    private fun fail(e: Throwable) {
        if (ProcessMonitor.cancelled()) return
        activity.issue("PHOTO_INDEX","검색 모델 또는 인덱스 준비 실패",System.currentTimeMillis()+60000)
        state = "failed"
        lastError = "검색 모델 또는 인덱스를 준비하지 못했어요 (${e.javaClass.simpleName}). 서버 로그를 확인해 주세요."
        log.warn("JVM 검색 인덱싱 실패", e)
    }
    internal fun scan() {
        if (stopped() || !props.enabled) return
        try { scanOnce() }
        finally {
            // Publish the last partial batch when pausing or draining, without pruning an incomplete scan.
            synchronized(resources) {
                faces?.let { it.commit(); indexedFaces = it.count() }
                photos?.let { it.commit(); indexedPhotos = it.count() }
            }
        }
    }
    private fun scanOnce() {
        processed = 0; failed = 0; lastError = null; state = "indexing"
        if (faces == null) {
            PhotoIndexChanges.initialize()
            synchronized(resources) { faces = LocalVectorIndex(root.resolve(FACE_VECTOR_MODEL), 512) }
        }
        scanFaces()
        if (stopped()) return
        if (encoder == null) {
            val model = Path.of(props.modelDir)
            if (!SiglipEncoder.HASHES.keys.all { Files.isRegularFile(model.resolve(it)) }) { state = "model_missing"; return }
            state = "starting"
            val candidate = encoderFactory(model)
            try {
                candidate.prepare()
                synchronized(resources) {
                    if (stopped()) { candidate.close(); return }
                    photos = LocalVectorIndex(root.resolve(SiglipEncoder.ID), SiglipEncoder.DIMENSION)
                    encoder = candidate
                }
            } catch (e: Throwable) { candidate.close(); throw e }
        }
        state = "indexing"
        scanPhotos()
        if (!stopped()) state = if (failed > 0) "partial" else "ready"
    }
    private fun active(row: ResultRow) = row[Assets.deletedAt] == null && row[Assets.purgedAt] == null &&
        row[Assets.sourceTag] == null && row[Assets.mediaType] == "PHOTO"
    private fun itemFailed(kind: String, id: Long, e: Exception) {
        ProcessMonitor.checkpoint()
        failed++
        lastError = "$kind #$id 처리 실패 (${e.javaClass.simpleName}). 다음 순회에서 재시도해요."
        log.warn("JVM 검색 {} #{} 처리 실패", kind, id, e)
    }
    private fun <T> scanPages(
        kind: PhotoIndexChanges.Kind, store: LocalVectorIndex,
        load: (Long, List<Long>?) -> Map<Long, T>, index: (Long, T) -> Unit,
    ) {
        val last = reconciledAt[kind]
        val full = last == null || System.nanoTime() - last >= TimeUnit.DAYS.toNanos(1)
        val seen = if (full) HashSet<Long>() else null
        var after = 0L
        while (!stopped()) {
            val changes = if (full) emptyMap() else PhotoIndexChanges.page(kind, after)
            if (!full && changes.isEmpty()) return
            val rows = load(after, if (full) null else changes.keys.toList())
            val ids = if (full) rows.keys else changes.keys
            val completed = changes.toMutableMap()
            for (id in ids) {
                if (stopped()) return
                seen?.add(id)
                try {
                    val row = rows[id]
                    if (row == null) store.delete(id) else index(id, row)
                } catch (e: Exception) {
                    itemFailed(if (kind == PhotoIndexChanges.Kind.FACE) "얼굴" else "사진", id, e)
                    completed.remove(id)
                    if (full) PhotoIndexChanges.retry(kind, id)
                }
                processed++
                if (processed % 16L == 0L) store.commit()
            }
            store.commit()
            PhotoIndexChanges.acknowledge(kind, completed)
            if (ids.size < 100) {
                if (seen != null && !stopped()) {
                    store.retain(seen)
                    store.commit()
                    reconciledAt[kind] = System.nanoTime()
                }
                return
            }
            after = ids.max()
        }
    }

    private fun scanFaces() {
        data class Face(val asset: Long, val bytes: ByteArray?)
        val store = faces!!
        scanPages(PhotoIndexChanges.Kind.FACE, store, { after, ids ->
            transaction {
                Faces.innerJoin(Assets).select(Faces.id, Faces.assetId, Faces.hidden, Faces.embedding,
                    Assets.deletedAt, Assets.purgedAt, Assets.sourceTag, Assets.mediaType)
                    .where { if (ids == null) Faces.id greater after else Faces.id inList ids }
                    .orderBy(Faces.id).limit(100).associate {
                        it[Faces.id] to Face(it[Faces.assetId], if (active(it) && !it[Faces.hidden]) it[Faces.embedding].bytes else null)
                    }
            }
        }) { id, face ->
            if (face.bytes == null) store.delete(id)
            else {
                val hash = faceFingerprint(face.bytes)
                val old = store.metadata(id)
                if (old?.fingerprint != hash || old.assetId != face.asset) {
                    try { store.put(id, face.asset, hash, 0, faceVector(face.bytes)) }
                    catch (e: IllegalArgumentException) { store.delete(id); throw e }
                }
            }
        }
    }

    private fun scanPhotos() {
        data class Photo(val hash: String, val takenAt: String?, val active: Boolean)
        val store = photos!!
        scanPages(PhotoIndexChanges.Kind.PHOTO, store, { after, ids ->
            transaction {
                Assets.select(Assets.id, Assets.hash, Assets.takenAt, Assets.deletedAt, Assets.purgedAt,
                    Assets.sourceTag, Assets.mediaType)
                    .where { if (ids == null) Assets.id greater after else Assets.id inList ids }
                    .orderBy(Assets.id).limit(100).associate {
                        it[Assets.id] to Photo(it[Assets.hash], it[Assets.takenAt], active(it))
                    }
            }
        }) { id, photo ->
            if (!photo.active) store.delete(id)
            else {
                val day = photo.takenAt?.take(10)?.let { LocalDate.parse(it).toEpochDay() } ?: Long.MIN_VALUE
                val old = store.metadata(id)
                if (old?.fingerprint != photo.hash) {
                    ProcessMonitor.stage("사진 검색 임베딩", "사진 #$id")
                    val vector = ProcessMonitor.cpu {
                        val image = ImageIO.read(thumbnails.thumbPath(photo.hash, 400).toFile())
                            ?: throw IllegalStateException("썸네일을 읽을 수 없습니다.")
                        encoder!!.image(image)
                    }
                    store.put(id, id, photo.hash, day, vector)
                } else if (old.day != day) store.put(id, id, photo.hash, day, store.lookup(id)!!.vector)
            }
        }
    }
    override fun photos(text: String, range: PhotoDateRange?, assetIds: Set<Long>?): SearchBackend.Result = synchronized(resources) {
        if (!props.enabled || closed) throw PhotoSearchUnavailable()
        val store = photos ?: throw PhotoSearchUnavailable()
        try { SearchBackend.Result(store.search(encoder!!.text(text), from = range?.start?.toEpochDay(), to = range?.end?.toEpochDay(), assetIds = assetIds), store.count()) }
        catch (e: Exception) { throw PhotoSearchUnavailable() }
    }
    override fun faces(embedding: ByteArray, sourceAsset: Long): SearchBackend.Result = synchronized(resources) {
        if (!props.enabled || closed) throw PhotoSearchUnavailable()
        val store = faces ?: throw PhotoSearchUnavailable()
        SearchBackend.Result(store.search(faceVector(embedding), excludeAsset = sourceAsset), store.count())
    }
    @PreDestroy fun shutdown() {
        synchronized(this) { closed = true; executor.shutdown() }
        if (executor.awaitTermination(30, TimeUnit.SECONDS)) closeResources()
        else { executor.shutdownNow(); log.warn("검색 작업 종료를 기다리는 중입니다. 작업이 끝나면 모델과 인덱스를 닫습니다.") }
    }
    private fun closeResources() = synchronized(resources) {
        photos?.close(); faces?.close(); encoder?.close(); photos = null; faces = null; encoder = null
    }
}
