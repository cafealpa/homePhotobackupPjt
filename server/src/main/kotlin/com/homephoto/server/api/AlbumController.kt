package com.homephoto.server.api

import com.homephoto.server.db.AlbumAssets
import com.homephoto.server.db.Albums
import com.homephoto.server.db.Assets
import org.jetbrains.exposed.sql.ResultRow
import org.jetbrains.exposed.sql.SqlExpressionBuilder.eq
import org.jetbrains.exposed.sql.SqlExpressionBuilder.inList
import org.jetbrains.exposed.sql.and
import org.jetbrains.exposed.sql.deleteWhere
import org.jetbrains.exposed.sql.insert
import org.jetbrains.exposed.sql.insertIgnore
import org.jetbrains.exposed.sql.selectAll
import org.jetbrains.exposed.sql.transactions.transaction
import org.jetbrains.exposed.sql.update
import org.springframework.http.HttpStatus
import org.springframework.web.bind.annotation.DeleteMapping
import org.springframework.web.bind.annotation.GetMapping
import org.springframework.web.bind.annotation.PathVariable
import org.springframework.web.bind.annotation.PostMapping
import org.springframework.web.bind.annotation.RequestBody
import org.springframework.web.bind.annotation.RequestMapping
import org.springframework.web.bind.annotation.RestController
import org.springframework.web.server.ResponseStatusException
import java.time.LocalDateTime
import java.time.format.DateTimeFormatter

data class AlbumSummaryDto(
    val id: Long,
    val name: String,
    val count: Long,          // 활성(휴지통·키즈노트 제외) 사진 수
    val coverAssetId: Long?,  // 썸네일은 /assets/{id}/thumb — 빈 앨범이면 null
    val createdAt: String,
)

data class CreateAlbumRequest(val name: String)
data class RenameAlbumRequest(val name: String)
data class AlbumAssetsRequest(val assetIds: List<Long>)

/** 수동 앨범 CRUD + 사진 연결 관리. 사진 원본은 불변 — album_assets 연결만 조작한다. */
@RestController
@RequestMapping("/api/v1")
class AlbumController {

    @GetMapping("/albums")
    fun list(): List<AlbumSummaryDto> = transaction {
        exec("""
            WITH ranked AS (
                SELECT aa.album_id, a.id,
                    COUNT(*) OVER (PARTITION BY aa.album_id) AS n,
                    ROW_NUMBER() OVER (PARTITION BY aa.album_id ORDER BY a.taken_at DESC,a.id DESC) AS rank
                FROM album_assets aa JOIN assets a ON a.id=aa.asset_id
                WHERE a.deleted_at IS NULL AND a.source IS NULL
            )
            SELECT al.id, al.name, COALESCE(r.n,0), COALESCE(cover.id,r.id), al.created_at
            FROM albums al LEFT JOIN ranked r ON r.album_id=al.id AND r.rank=1
            LEFT JOIN assets cover ON cover.id=al.cover_asset_id AND cover.deleted_at IS NULL
            ORDER BY al.created_at DESC, al.id DESC
        """.trimIndent(), explicitStatementType = org.jetbrains.exposed.sql.statements.StatementType.SELECT) { rows ->
            buildList {
                while (rows.next()) add(AlbumSummaryDto(rows.getLong(1), rows.getString(2), rows.getLong(3),
                    rows.getLong(4).takeUnless { rows.wasNull() }, rows.getString(5)))
            }
        }.orEmpty()
    }

    @PostMapping("/albums")
    fun create(@RequestBody request: CreateAlbumRequest): AlbumSummaryDto {
        val name = request.name.trim()
        require(name.isNotEmpty()) { "name must not be empty" }
        return transaction {
            val id = Albums.insert {
                it[Albums.name] = name
                it[createdAt] = now()
            } get Albums.id
            AlbumSummaryDto(id = id, name = name, count = 0, coverAssetId = null, createdAt = now())
        }
    }

    @PostMapping("/albums/{id}/name")
    fun rename(@PathVariable id: Long, @RequestBody request: RenameAlbumRequest): Map<String, Any> {
        val name = request.name.trim()
        require(name.isNotEmpty()) { "name must not be empty" }
        transaction {
            val album = findAlbum(id)
            Albums.update({ Albums.id eq id }) { it[Albums.name] = name; it[revision] = album[Albums.revision] + 1 }
        }
        return mapOf("id" to id, "name" to name)
    }

    /** 앨범 삭제 — 연결 행만 지운다. 사진(assets)은 그대로. */
    @DeleteMapping("/albums/{id}")
    fun delete(@PathVariable id: Long): Map<String, Any> = transaction {
        findAlbum(id)
        AlbumAssets.deleteWhere { albumId eq id }
        Albums.deleteWhere { Albums.id eq id }
        mapOf("deleted" to true, "id" to id)
    }

    /** 사진 추가 — UNIQUE(album_id, asset_id) + insertIgnore로 재추가 멱등. */
    @PostMapping("/albums/{id}/assets")
    fun addAssets(@PathVariable id: Long, @RequestBody request: AlbumAssetsRequest): Map<String, Any> {
        require(request.assetIds.isNotEmpty()) { "assetIds must not be empty" }
        return transaction {
            val album = findAlbum(id)
            if (album[Albums.storyKind] != null) {
                throw ResponseStatusException(HttpStatus.CONFLICT, "가족 앨범의 사진 추가는 앱의 가족 앨범 편집에서 진행해 주세요.")
            }
            // SQLite JDBC는 FK를 강제하지 않으므로 실재하는 활성 자산만 걸러 고아 행을 막는다
            val valid = Assets.select(Assets.id)
                .where { (Assets.id inList request.assetIds) and Assets.deletedAt.isNull() }
                .map { it[Assets.id] }
            val addedAt = now()
            var added = 0
            for (assetId in valid) {
                val result = AlbumAssets.insertIgnore {
                    it[albumId] = id
                    it[AlbumAssets.assetId] = assetId
                    it[AlbumAssets.addedAt] = addedAt
                }
                if (result.insertedCount > 0) added++
            }
            mapOf("added" to added, "requested" to request.assetIds.size)
        }
    }

    /** 사진 제거. DELETE+body는 클라이언트 지원이 갈려서 POST 하위 경로로 받는다. */
    @PostMapping("/albums/{id}/assets/remove")
    fun removeAssets(@PathVariable id: Long, @RequestBody request: AlbumAssetsRequest): Map<String, Any> {
        require(request.assetIds.isNotEmpty()) { "assetIds must not be empty" }
        return transaction {
            val album = findAlbum(id)
            val removed = AlbumAssets.deleteWhere { (albumId eq id) and (assetId inList request.assetIds) }
            if (removed > 0) Albums.update({ Albums.id eq id }) {
                it[revision] = album[Albums.revision] + 1
                if (album[Albums.coverAssetId] in request.assetIds) it[coverAssetId] = null
            }
            mapOf("removed" to removed)
        }
    }

    /** transaction 안에서 호출. 없으면 404. */
    private fun findAlbum(id: Long): ResultRow =
        Albums.selectAll().where { Albums.id eq id }.firstOrNull()
            ?: throw ResponseStatusException(HttpStatus.NOT_FOUND, "album $id not found")

    private fun now(): String = LocalDateTime.now().format(DateTimeFormatter.ISO_LOCAL_DATE_TIME)
}
