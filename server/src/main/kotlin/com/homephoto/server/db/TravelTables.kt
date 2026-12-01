package com.homephoto.server.db

import org.jetbrains.exposed.sql.Table
import java.time.Instant

object Trips : Table("trips") {
    val id = long("id").autoIncrement()
    val title = text("title")
    val start = text("start_date")
    val end = text("end_date")
    val destination = text("destination")
    val travelers = integer("travelers").nullable()
    val memo = text("memo")
    val cover = long("cover_asset_id").nullable()
    val revision = long("revision").default(0)
    val created = text("created_at").clientDefault { Instant.now().toString() }
    val updated = text("updated_at").clientDefault { Instant.now().toString() }
    override val primaryKey = PrimaryKey(id)
}

object TripPhotos : Table("trip_photos") {
    val trip = reference("trip_id", Trips.id)
    val asset = reference("asset_id", Assets.id).index()
    val created = text("created_at").clientDefault { Instant.now().toString() }
    override val primaryKey = PrimaryKey(trip, asset)
}

object TripEvents : Table("trip_events") {
    val id = long("id").autoIncrement()
    val trip = reference("trip_id", Trips.id).index()
    val kind = text("kind")
    val name = text("name")
    val location = text("location")
    val arrival = text("arrival")
    val flightNumber = text("flight_number")
    val start = text("start_value")
    val end = text("end_value")
    val photo = long("asset_id").nullable()
    val memo = text("memo")
    val created = text("created_at").clientDefault { Instant.now().toString() }
    val updated = text("updated_at").clientDefault { Instant.now().toString() }
    override val primaryKey = PrimaryKey(id)
}

object TripNotes : Table("trip_day_notes") {
    val trip = reference("trip_id", Trips.id)
    val day = text("day")
    val memo = text("memo")
    override val primaryKey = PrimaryKey(trip, day)
}
