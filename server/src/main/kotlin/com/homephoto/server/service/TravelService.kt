package com.homephoto.server.service

import com.homephoto.server.api.*
import com.homephoto.server.db.*
import org.jetbrains.exposed.sql.*
import org.jetbrains.exposed.sql.SqlExpressionBuilder.eq
import org.jetbrains.exposed.sql.SqlExpressionBuilder.inList
import org.jetbrains.exposed.sql.statements.UpdateBuilder
import org.jetbrains.exposed.sql.transactions.transaction
import org.springframework.http.HttpStatus
import org.springframework.stereotype.Service
import org.springframework.web.server.ResponseStatusException
import java.time.Instant
import java.time.LocalDate
import java.time.OffsetDateTime

@Service
class TravelService(private val assets: AssetQueryService) {
    private fun date(value: String): LocalDate = value.takeIf { it.length == 10 }
        ?.let { runCatching { LocalDate.parse(it) }.getOrNull() }?.takeIf { it.year in 1..9998 }
        ?: throw IllegalArgumentException("날짜를 YYYY-MM-DD 형식으로 입력해 주세요.")

    private fun range(start: String, end: String): PhotoDateRange {
        val period = PhotoDateRange(date(start), date(end), start == end)
        require(period.start <= period.end) { "여행 종료일을 확인해 주세요." }
        return period
    }

    private fun candidates(period: PhotoDateRange) = assets.filteredQuery(period.filter())
        .andWhere { Assets.takenAtSource inList listOf("EXIF", "FILENAME") }

    private fun members(id: Long, day: String? = null) =
        assets.filteredQuery(AssetFilter(mediaType = "PHOTO", day = day)).andWhere {
            Assets.takenAt.isNotNull() and (Assets.id inSubQuery TripPhotos.select(TripPhotos.asset).where { TripPhotos.trip eq id })
        }

    private fun Query.ordered() = orderBy(Assets.takenAt to SortOrder.ASC, Assets.id to SortOrder.ASC)
    private fun Query.stamps() = adjustSelect { select(Assets.id, Assets.takenAt) }.ordered()
        .map { PhotoStamp(it[Assets.id], it[Assets.takenAt]!!) }

    fun search(start: String, end: String) = transaction { candidates(range(start, end)).stamps() }

    private fun missing(): Nothing = throw ResponseStatusException(HttpStatus.NOT_FOUND, "여행 기록을 찾을 수 없어요.")
    private fun trip(id: Long) = Trips.selectAll().where { Trips.id eq id }.singleOrNull() ?: missing()

    // 첫 SQL에서 쓰기 잠금을 잡고 버전을 검사해 동시 편집으로 인한 덮어쓰기를 방지한다.
    private fun claim(id: Long, expected: Long) {
        val changed = Trips.update({ (Trips.id eq id) and (Trips.revision eq expected) }) {
            it[revision] = expected + 1
            it[updated] = Instant.now().toString()
        }
        if (changed == 0) {
            trip(id)
            throw ResponseStatusException(HttpStatus.CONFLICT, "다른 화면에서 여행이 변경됐어요. 다시 열어 주세요.")
        }
    }

    private fun writeInfo(target: UpdateBuilder<*>, info: TripInfo) {
        require(info.title.isNotBlank()) { "여행 제목을 입력해 주세요." }
        require(info.travelers == null || info.travelers > 0) { "인원은 양의 정수로 입력해 주세요." }
        target[Trips.title] = info.title.trim()
        target[Trips.start] = info.start
        target[Trips.end] = info.end
        target[Trips.travelers] = info.travelers
        target[Trips.destination] = info.destination.trim()
        target[Trips.memo] = info.memo.trim()
    }

    private fun link(id: Long, ids: Set<Long>, period: PhotoDateRange) {
        ids.chunked(400).forEach { batch ->
            require(candidates(period).andWhere { Assets.id inList batch }.count() == batch.size.toLong()) {
                "기간 밖이거나 사용할 수 없는 사진이 있어요. 검색 결과를 확인해 주세요."
            }
            TripPhotos.batchInsert(batch, ignore = true, shouldReturnGeneratedValues = false) { asset ->
                this[TripPhotos.trip] = id
                this[TripPhotos.asset] = asset
            }
        }
    }

    fun create(body: CreateTrip) = transaction {
        val period = range(body.info.start, body.info.end)
        require(body.photoIds.isNotEmpty()) { "여행 사진을 한 장 이상 선택해 주세요." }
        val id = Trips.insert { writeInfo(it, body.info) }[Trips.id]
        link(id, body.photoIds, period)
        id
    }

    fun edit(id: Long, body: EditTrip): Unit = transaction {
        val period = range(body.info.start, body.info.end)
        claim(id, body.revision)
        val old = trip(id)
        if (old[Trips.start] != body.info.start || old[Trips.end] != body.info.end) {
            val outside = (TripPhotos innerJoin Assets).selectAll().where {
                (TripPhotos.trip eq id) and ((Assets.takenAt less body.info.start) or
                    (Assets.takenAt greaterEq period.end.plusDays(1).toString()))
            }
            require(outside.empty()) { "기간 밖의 사진을 먼저 여행에서 제외해 주세요. 휴지통 사진은 복원 후 제외할 수 있어요." }
            require(TripNotes.selectAll().where { (TripNotes.trip eq id) and
                ((TripNotes.day less body.info.start) or (TripNotes.day greater body.info.end)) }.empty()) {
                "변경할 기간 밖에 날짜별 메모가 있어요. 메모를 먼저 옮기거나 지워 주세요."
            }
        }
        body.coverId?.let { requireMember(id, it) }
        Trips.update({ Trips.id eq id }) {
            writeInfo(it, body.info)
            if (body.coverId != null) it[cover] = body.coverId
        }
    }

    fun editPhotos(id: Long, body: EditPhotos): Unit = transaction {
        require(body.add.intersect(body.remove).isEmpty()) { "추가와 제외에 같은 사진이 있어요." }
        claim(id, body.revision)
        val row = trip(id)
        link(id, body.add, range(row[Trips.start], row[Trips.end]))
        body.remove.chunked(400).forEach { batch ->
            TripPhotos.deleteWhere { (trip eq id) and (asset inList batch) }
        }
        require(!members(id).empty()) { "마지막 사진은 제외할 수 없어요. 여행 삭제를 이용해 주세요." }
    }

    private fun requireMember(id: Long, photo: Long) {
        require(!members(id).andWhere { Assets.id eq photo }.empty()) { "여행에 포함된 사진을 선택해 주세요." }
    }

    fun cover(id: Long, body: EditCover): Unit = transaction {
        claim(id, body.revision)
        requireMember(id, body.photoId)
        Trips.update({ Trips.id eq id }) { it[cover] = body.photoId }
    }

    fun delete(id: Long, revision: Long): Unit = transaction {
        claim(id, revision)
        TripNotes.deleteWhere { trip eq id }
        TripEvents.deleteWhere { trip eq id }
        TripPhotos.deleteWhere { trip eq id }
        Trips.deleteWhere { Trips.id eq id }
    }

    private fun Transaction.summaries(id: Long? = null): List<TripSummary> {
        val filter = if (id == null) "" else "WHERE t.id=?"
        val args = if (id == null) emptyList() else listOf(LongColumnType() to id)
        // 윈도 함수로 명시한 커버 또는 첫 활성 사진을 선택한다. 빈 여행도 한 행을 반환한다.
        return exec("""
            WITH ranked AS (
                SELECT t.id AS trip_id, a.id AS photo,
                    COUNT(a.id) OVER (PARTITION BY t.id) AS total,
                    SUM(CASE WHEN a.gps_lat BETWEEN -90 AND 90 AND a.gps_lon BETWEEN -180 AND 180
                        AND (a.gps_lat<>0 OR a.gps_lon<>0) THEN 1 ELSE 0 END)
                        OVER (PARTITION BY t.id) AS gps,
                    ROW_NUMBER() OVER (PARTITION BY t.id ORDER BY a.id IS NULL,
                        CASE WHEN a.id=t.cover_asset_id THEN 0 ELSE 1 END, a.taken_at, a.id) AS position
                FROM trips t LEFT JOIN trip_photos p ON p.trip_id=t.id
                LEFT JOIN assets a ON a.id=p.asset_id AND a.deleted_at IS NULL AND a.purged_at IS NULL
                    AND a.source IS NULL AND a.media_type='PHOTO' AND a.taken_at IS NOT NULL $filter
            ) SELECT t.*, r.photo, r.total, r.gps FROM ranked r JOIN trips t ON t.id=r.trip_id
              WHERE r.position=1 ORDER BY t.start_date DESC,t.id DESC
        """.trimIndent(), args, explicitStatementType = org.jetbrains.exposed.sql.statements.StatementType.SELECT) { rs ->
            buildList {
                while (rs.next()) {
                    val info = TripInfo(rs.getString("title"), rs.getString("start_date"), rs.getString("end_date"),
                        rs.getString("destination"), rs.getInt("travelers").takeUnless { rs.wasNull() }, rs.getString("memo"))
                    add(TripSummary(rs.getLong("id"), info, rs.getLong("revision"), rs.getLong("total"),
                        rs.getLong("gps"), rs.getLong("photo").takeUnless { rs.wasNull() }))
                }
            }
        }.orEmpty()
    }

    fun list() = transaction { summaries() }
    fun detail(id: Long) = transaction {
        val summary = summaries(id).singleOrNull() ?: missing()
        val photos = members(id).stamps()
        val visible = photos.mapTo(hashSetOf()) { it.id }
        val events = TripEvents.selectAll().where { TripEvents.trip eq id }.orderBy(TripEvents.id).map {
            TripEvent(it[TripEvents.id], EventInfo(it[TripEvents.kind], it[TripEvents.name], it[TripEvents.location],
                it[TripEvents.arrival], it[TripEvents.flightNumber], it[TripEvents.start], it[TripEvents.end],
                it[TripEvents.memo], it[TripEvents.photo]?.takeIf(visible::contains)))
        }.sortedBy { if (it.info.kind == "FLIGHT") OffsetDateTime.parse(it.info.start).toInstant().epochSecond
            else date(it.info.start).toEpochDay() * 86400 }
        TripDetail(summary, photos, events, TripNotes.selectAll().where { TripNotes.trip eq id }
            .associate { it[TripNotes.day] to it[TripNotes.memo] })
    }

    private fun checkDay(id: Long, day: String) {
        val row = trip(id)
        require(date(day) in date(row[Trips.start])..date(row[Trips.end])) { "여행 기간 안의 날짜를 선택해 주세요." }
    }

    fun page(id: Long, day: String, offset: Long, limit: Int) = transaction {
        checkDay(id, day)
        require(offset >= 0 && limit in 1..200) { "사진 페이지 범위를 확인해 주세요." }
        members(id, day).ordered().limit(limit).offset(offset).map { it.toAssetDto() }
    }

    fun pins(id: Long, day: String?) = transaction {
        if (day == null) trip(id) else checkDay(id, day)
        members(id, day).adjustSelect { select(Assets.id, Assets.gpsLat, Assets.gpsLon) }.andWhere {
            (Assets.gpsLat.between(-90.0, 90.0)) and (Assets.gpsLon.between(-180.0, 180.0)) and
                not((Assets.gpsLat eq 0.0) and (Assets.gpsLon eq 0.0))
        }.ordered().map { PhotoPin(it[Assets.id], it[Assets.gpsLat]!!, it[Assets.gpsLon]!!) }
    }

    fun note(id: Long, day: String, body: EditNote): Unit = transaction {
        claim(id, body.revision)
        checkDay(id, day)
        TripNotes.deleteWhere { (trip eq id) and (TripNotes.day eq day) }
        if (body.memo.isNotBlank()) TripNotes.insert {
            it[trip] = id
            it[TripNotes.day] = day
            it[memo] = body.memo.trim()
        }
    }

    fun saveEvent(id: Long, eventId: Long?, body: EditEvent): Unit = transaction {
        claim(id, body.revision)
        val info = body.event
        require(info.name.isNotBlank()) { "항공사 또는 숙소명을 입력해 주세요." }
        when (info.kind) {
            "FLIGHT" -> {
                require(info.location.isNotBlank() && info.arrival.isNotBlank() && info.flightNumber.isNotBlank()) {
                    "출발·도착 공항과 편명을 입력해 주세요."
                }
                fun flightTime(value: String) = runCatching { OffsetDateTime.parse(value) }.getOrNull()
                    ?: throw IllegalArgumentException("항공편 일시에는 현지 UTC 오프셋이 필요해요.")
                require(!flightTime(info.end).isBefore(flightTime(info.start))) { "도착 일시가 출발보다 빨라요." }
                require(info.photoId == null) { "사진은 숙박 기록에 연결할 수 있어요." }
            }
            "STAY" -> {
                require(date(info.start) <= date(info.end)) { "체크아웃 날짜를 확인해 주세요." }
                info.photoId?.let { requireMember(id, it) }
            }
            else -> throw IllegalArgumentException("여행 기록 유형을 확인해 주세요.")
        }
        fun fields(row: UpdateBuilder<*>) {
            row[TripEvents.name] = info.name.trim()
            row[TripEvents.kind] = info.kind
            row[TripEvents.start] = info.start
            row[TripEvents.end] = info.end
            row[TripEvents.location] = info.location.trim()
            row[TripEvents.arrival] = info.arrival.trim()
            row[TripEvents.flightNumber] = info.flightNumber.trim()
            row[TripEvents.memo] = info.memo.trim()
            row[TripEvents.photo] = info.photoId
            row[TripEvents.updated] = Instant.now().toString()
        }
        if (eventId == null) TripEvents.insert {
            it[trip] = id
            fields(it)
        } else if (TripEvents.update({ (TripEvents.trip eq id) and (TripEvents.id eq eventId) }, body = { fields(it) }) == 0) missing()
    }

    fun deleteEvent(id: Long, eventId: Long, revision: Long): Unit = transaction {
        claim(id, revision)
        if (TripEvents.deleteWhere { (trip eq id) and (TripEvents.id eq eventId) } == 0) missing()
    }
}
