package com.homephoto.server.api

import com.homephoto.server.service.TravelService
import org.springframework.http.HttpStatus
import org.springframework.http.converter.HttpMessageNotReadableException
import org.springframework.web.bind.annotation.*

data class TripInfo(val title: String, val start: String, val end: String, val destination: String = "",
    val travelers: Int? = null, val memo: String = "")
data class CreateTrip(val info: TripInfo, val photoIds: Set<Long>)
data class EditTrip(val revision: Long, val info: TripInfo, val coverId: Long? = null)
data class EditPhotos(val revision: Long, val add: Set<Long> = emptySet(), val remove: Set<Long> = emptySet())
data class EditCover(val revision: Long, val photoId: Long)
data class EditNote(val revision: Long, val memo: String)
data class EventInfo(val kind: String, val name: String, val location: String = "", val arrival: String = "",
    val flightNumber: String = "", val start: String, val end: String, val memo: String = "", val photoId: Long? = null)
data class EditEvent(val revision: Long, val event: EventInfo)
data class TripEvent(val id: Long, val info: EventInfo)
data class PhotoStamp(val id: Long, val takenAt: String)
data class TripSummary(val id: Long, val info: TripInfo, val revision: Long, val count: Long, val gpsCount: Long, val cover: Long?)
data class TripDetail(val summary: TripSummary, val photos: List<PhotoStamp>, val events: List<TripEvent>, val notes: Map<String, String>)
data class PhotoPin(val id: Long, val lat: Double, val lon: Double)

@RestController
@RequestMapping("/api/v1/trips")
class TravelController(private val travel: TravelService) {
    @ExceptionHandler(HttpMessageNotReadableException::class)
    @ResponseStatus(HttpStatus.BAD_REQUEST)
    fun invalidInput() = mapOf("error" to "여행 입력값을 확인해 주세요. 사진 ID, 인원, 편집 버전에는 정수가 필요해요.")
    @GetMapping fun list() = travel.list()
    @GetMapping("/candidates") fun candidates(@RequestParam start: String, @RequestParam end: String) = travel.search(start, end)
    @PostMapping fun create(@RequestBody body: CreateTrip) = mapOf("id" to travel.create(body))
    @GetMapping("/{id}") fun detail(@PathVariable id: Long) = travel.detail(id)
    @PutMapping("/{id}") fun edit(@PathVariable id: Long, @RequestBody body: EditTrip) = travel.edit(id, body)
    @DeleteMapping("/{id}") fun delete(@PathVariable id: Long, @RequestParam revision: Long) = travel.delete(id, revision)
    @PatchMapping("/{id}/photos") fun photos(@PathVariable id: Long, @RequestBody body: EditPhotos) = travel.editPhotos(id, body)
    @GetMapping("/{id}/photos") fun day(@PathVariable id: Long, @RequestParam day: String,
        @RequestParam(defaultValue = "0") offset: Long, @RequestParam(defaultValue = "60") limit: Int) =
        travel.page(id, day, offset, limit)
    @GetMapping("/{id}/pins") fun pins(@PathVariable id: Long, @RequestParam(required = false) day: String?) = travel.pins(id, day)
    @PutMapping("/{id}/cover") fun cover(@PathVariable id: Long, @RequestBody body: EditCover) = travel.cover(id, body)
    @PutMapping("/{id}/notes/{day}") fun note(@PathVariable id: Long, @PathVariable day: String,
        @RequestBody body: EditNote) = travel.note(id, day, body)
    @PostMapping("/{id}/events") fun addEvent(@PathVariable id: Long, @RequestBody body: EditEvent) = travel.saveEvent(id, null, body)
    @PutMapping("/{id}/events/{eventId}") fun editEvent(@PathVariable id: Long, @PathVariable eventId: Long,
        @RequestBody body: EditEvent) = travel.saveEvent(id, eventId, body)
    @DeleteMapping("/{id}/events/{eventId}") fun deleteEvent(@PathVariable id: Long, @PathVariable eventId: Long,
        @RequestParam revision: Long) = travel.deleteEvent(id, eventId, revision)
}
