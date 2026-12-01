package com.homephoto.server

import com.homephoto.server.api.*
import com.homephoto.server.config.*
import com.homephoto.server.db.*
import com.homephoto.server.service.AssetQueryService
import com.homephoto.server.service.TravelService
import com.zaxxer.hikari.HikariConfig
import com.zaxxer.hikari.HikariDataSource
import org.jetbrains.exposed.sql.*
import org.jetbrains.exposed.sql.SqlExpressionBuilder.eq
import org.jetbrains.exposed.sql.transactions.TransactionManager
import org.jetbrains.exposed.sql.transactions.transaction
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.AfterEach
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.io.TempDir
import org.springframework.test.web.servlet.request.MockMvcRequestBuilders.*
import org.springframework.test.web.servlet.setup.MockMvcBuilders
import org.springframework.web.server.ResponseStatusException
import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.*

class TravelTest {
    @TempDir lateinit var dir: Path
    private lateinit var ds: HikariDataSource
    private lateinit var db: Database
    private val travel = TravelService(AssetQueryService())
    private val info = TripInfo("여행", "2025-01-31", "2025-02-02", travelers = 4)
    private val first = "2025-01-31T00:00:00"
    private val last = "2025-02-02T23:59:59.999999"
    private var serial = 0

    @BeforeEach fun setup() {
        ds = HikariDataSource(HikariConfig().apply {
            jdbcUrl = "jdbc:sqlite:${dir.resolve("travel.db")}?foreign_keys=on"
            maximumPoolSize = 1
        })
        db = Database.connect(ds)
        DatabaseMigrations().migrate()
    }
    @AfterEach fun close() { TransactionManager.closeAndUnregister(db); ds.close() }

    private fun photo(time: String? = first, source: String = "EXIF", type: String = "PHOTO",
        kids: Boolean = false, gps: Pair<Double, Double>? = null): Long = transaction {
        val name = "photo-${++serial}"
        Assets.insert {
            it[hash] = name
            it[mediaType] = type
            it[originalPath] = name
            it[originalFilename] = name
            it[fileSize] = 10
            it[takenAt] = time
            it[takenAtSource] = source
            it[yearMonth] = time?.take(7) ?: ""
            it[createdAt] = first
            if (kids) it[sourceTag] = "KIDSNOTE"
            it[gpsLat] = gps?.first
            it[gpsLon] = gps?.second
        }[Assets.id]
    }

    @Test fun `snapshot survives late backup migration and pagination`() {
        val ids = transaction { (1..1001).map { photo() } + photo(last, "FILENAME") }
        photo(null); photo("2025-02-03T00:00:00"); photo("2025-01-30T23:59:59")
        photo(source = "FILE_MTIME"); photo(source = "UPLOAD_TIME"); photo(type = "VIDEO"); photo(kids = true)
        val snapshot = travel.search(info.start, info.end).map { it.id }
        assertEquals(ids, snapshot)
        val late = photo()
        val id = travel.create(CreateTrip(info, snapshot.toSet()))
        DatabaseMigrations().migrate()
        assertEquals(snapshot, travel.detail(id).photos.map { it.id })
        val pages = (0 until 1001 step 60).flatMap { travel.page(id, info.start, it.toLong(), 60) }
        assertEquals(ids.dropLast(1), pages.map { it.id })
        assertTrue(travel.page(id, "2025-02-01", 0, 60).isEmpty())
        travel.editPhotos(id, EditPhotos(0, setOf(late, ids.first())))
        assertEquals(1003L, travel.list().single().count)
        assertEquals(409, assertFailsWith<ResponseStatusException> {
            travel.editPhotos(id, EditPhotos(0, remove = setOf(late)))
        }.statusCode.value())
    }

    @Test fun `whole trip map includes only visible mapped coordinates across days`() {
        val firstPin = photo(gps = 35.0 to 139.0)
        val lastPin = photo(last, gps = 35.0 to 139.0)
        val hidden = photo(gps = 34.0 to 138.0)
        val invalid = photo(gps = 0.0 to 0.0)
        val id = travel.create(CreateTrip(info, setOf(lastPin, firstPin, hidden, invalid)))
        val foreign = photo(gps = 34.0 to 138.0)
        travel.create(CreateTrip(info, setOf(foreign)))
        transaction { Assets.update({ Assets.id eq hidden }) { it[deletedAt] = first } }
        assertEquals(listOf(firstPin, lastPin), travel.pins(id, null).map { it.id })
        assertEquals(listOf(lastPin), travel.pins(id, info.end).map { it.id })
        travel.editPhotos(id, EditPhotos(0, remove = setOf(firstPin)))
        assertEquals(listOf(lastPin), travel.pins(id, null).map { it.id })
        assertFailsWith<ResponseStatusException> { travel.pins(-1, null) }
    }

    @Test fun `deleting or excluding a shared photo only changes this trip`() {
        val shared = photo(gps = 35.0 to 139.0)
        val other = photo(last, gps = 0.0 to 0.0)
        Files.writeString(dir.resolve("photo-1"), "original")
        val a = travel.create(CreateTrip(info, setOf(shared, other)))
        val b = travel.create(CreateTrip(info, setOf(shared)))
        travel.cover(a, EditCover(0, shared))
        val stay = EventInfo("STAY", "숙소", start = info.start, end = info.end, photoId = shared)
        travel.saveEvent(a, null, EditEvent(1, stay))
        travel.note(a, info.start, EditNote(2,"도착"))
        travel.editPhotos(a, EditPhotos(3, remove = setOf(shared)))
        val after = travel.detail(a)
        assertNull(after.events.single().info.photoId)
        assertEquals(other, after.summary.cover)
        assertEquals(0L, after.summary.gpsCount)
        assertEquals(shared, travel.pins(b, info.start).single().id)
        travel.delete(a, 4)
        assertEquals(b, travel.list().single().id)
        assertEquals(shared, travel.detail(b).summary.cover)
        transaction {
            assertEquals(2L, Assets.selectAll().count())
            assertEquals(1L, TripPhotos.selectAll().count())
            assertTrue(TripNotes.selectAll().empty()); assertTrue(TripEvents.selectAll().empty())
        }
        assertEquals("original", Files.readString(dir.resolve("photo-1")))
    }

    @Test fun `invalid save rolls back both maps and revision`() {
        val a = photo(last)
        val outside = photo("2025-02-03T12:00")
        assertFailsWith<IllegalArgumentException> { travel.create(CreateTrip(info, setOf(a,outside))) }
        assertTrue(travel.list().isEmpty())
        val id = travel.create(CreateTrip(info, setOf(a)))
        val late = photo()
        assertFailsWith<IllegalArgumentException> { travel.editPhotos(id, EditPhotos(0, setOf(late,outside), setOf(a))) }
        assertFailsWith<IllegalArgumentException> { travel.editPhotos(id, EditPhotos(0, remove = setOf(a))) }
        assertFailsWith<IllegalArgumentException> { travel.edit(id, EditTrip(0, info.copy(end = info.start))) }
        assertFailsWith<IllegalArgumentException> { travel.cover(id, EditCover(0,late)) }
        assertFailsWith<IllegalArgumentException> { travel.edit(id, EditTrip(0, info.copy(travelers = 0))) }
        assertFailsWith<IllegalArgumentException> { travel.edit(id, EditTrip(0, info.copy(title = " "))) }
        val result = travel.detail(id)
        assertEquals(0L, result.summary.revision)
        assertEquals(listOf(a), result.photos.map { it.id })
    }

    @Test fun `external trash restore purge and hard delete preserve recoverable trips`() {
        val a = photo()
        val id = travel.create(CreateTrip(info, setOf(a)))
        transaction { Assets.update({ Assets.id eq a }) { it[deletedAt] = first } }
        assertNull(travel.detail(id).summary.cover)
        assertTrue(travel.search(info.start,info.end).isEmpty())
        transaction { Assets.update({ Assets.id eq a }) { it[deletedAt] = null } }
        assertEquals(a, travel.detail(id).summary.cover)
        transaction { Assets.update({ Assets.id eq a }) { it[purgedAt] = first } }
        transaction { assertTrue(TripPhotos.selectAll().empty()) }
        val b = photo()
        travel.editPhotos(id, EditPhotos(0,setOf(b)))
        transaction { Assets.deleteWhere { Assets.id eq b } }
        assertEquals(0L, travel.detail(id).summary.count)
    }

    @Test fun `itinerary ownership dates notes and UTC ordering`() {
        val photo = photo(gps = 95.0 to 4.0)
        val id = travel.create(CreateTrip(info, setOf(photo)))
        val other = travel.create(CreateTrip(info, setOf(photo)))
        val flight = EventInfo("FLIGHT","항공사","ICN","LAX","123","2025-02-01T12:00+09:00","2025-02-01T04:00-08:00")
        travel.saveEvent(id,null,EditEvent(0,flight))
        travel.saveEvent(id,null,EditEvent(1,flight.copy(name = "먼저",start = "2025-02-01T13:00+11:00")))
        val entry = travel.detail(id).events.first()
        assertEquals("먼저",entry.info.name)
        assertFailsWith<ResponseStatusException> { travel.deleteEvent(other,entry.id,0) }
        assertFailsWith<IllegalArgumentException> { travel.saveEvent(id,entry.id,EditEvent(2,flight.copy(end="2025-02-01T02:00Z"))) }
        val stay = EventInfo("STAY","호텔",start=info.start,end=info.end,photoId=photo)
        travel.saveEvent(id,null,EditEvent(2,stay))
        travel.saveEvent(id,null,EditEvent(3,stay.copy(name="두 번째 숙소")))
        travel.saveEvent(id,entry.id,EditEvent(4,flight.copy(memo="변경")))
        travel.deleteEvent(id,entry.id,5)
        assertEquals(3,travel.detail(id).events.size)
        travel.note(id,info.end,EditNote(6,"마지막 날"))
        assertFailsWith<IllegalArgumentException> { travel.edit(id,EditTrip(7,info.copy(end=info.start))) }
        travel.note(id,info.end,EditNote(7,""))
        travel.edit(id,EditTrip(8,info.copy(end=info.start)))
        assertTrue(travel.detail(id).notes.isEmpty())
        assertTrue(travel.pins(id,info.start).isEmpty())
    }

    @Test fun `all travel API routes share library authentication`() {
        val mvc = MockMvcBuilders.standaloneSetup(TravelController(travel))
            .addFilter<org.springframework.test.web.servlet.setup.StandaloneMockMvcBuilder>(ApiKeyFilter(AppProperties(dir,"travel-test"))).build()
        for (url in listOf("", "/candidates", "/1", "/1/photos", "/1/pins")) {
            assertEquals(401,mvc.perform(get("/api/v1/trips$url")).andReturn().response.status)
        }
        assertEquals(401,mvc.perform(patch("/api/v1/trips/1/photos")).andReturn().response.status)
        assertEquals(200,mvc.perform(get("/api/v1/trips").header("X-Api-Key","travel-test")).andReturn().response.status)
    }
}
