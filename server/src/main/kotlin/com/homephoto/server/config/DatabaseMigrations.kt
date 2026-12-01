package com.homephoto.server.config

import com.homephoto.server.db.*
import org.jetbrains.exposed.sql.SchemaUtils
import org.jetbrains.exposed.sql.Transaction
import org.jetbrains.exposed.sql.transactions.transaction
import org.springframework.stereotype.Component

/** 적용 이력을 같은 트랜잭션에 기록한다. 예상하지 못한 DDL 실패는 시작 실패로 드러낸다. */
@Component
class DatabaseMigrations {
    fun migrate() = transaction {
        SchemaUtils.create(Assets, Jobs, Persons, Faces, Devices, Captions, KidsnoteChildren, KidsnotePosts, KidsnotePostImages, Albums, AlbumAssets)
        exec("CREATE TABLE IF NOT EXISTS homephoto_schema_migrations (version INTEGER PRIMARY KEY)")
        val applied = exec("SELECT version FROM homephoto_schema_migrations") { rs ->
            buildSet { while (rs.next()) add(rs.getInt(1)) }
        }.orEmpty()
        if (1 !in applied) {
            addColumnIfMissing("assets", "favorite", "INTEGER NOT NULL DEFAULT 0")
            addColumnIfMissing("assets", "device_id", "TEXT")
            addColumnIfMissing("assets", "purged_at", "TEXT")
            addColumnIfMissing("assets", "source", "TEXT")
            addColumnIfMissing("faces", "hidden", "INTEGER NOT NULL DEFAULT 0")
            exec("CREATE INDEX IF NOT EXISTS idx_assets_gps ON assets(gps_lat, gps_lon) WHERE gps_lat IS NOT NULL")
            exec("CREATE INDEX IF NOT EXISTS idx_assets_taken_at ON assets(taken_at, id)")
            exec("INSERT INTO homephoto_schema_migrations(version) VALUES (1)")
        }
        if (2 !in applied) {
            SchemaUtils.create(GooglePhotosPublications)
            exec("INSERT INTO homephoto_schema_migrations(version) VALUES (2)")
        }
        if (3 !in applied) {
            SchemaUtils.create(GooglePhotosExistingFilenames)
            exec("INSERT INTO homephoto_schema_migrations(version) VALUES (3)")
        }
        if (4 !in applied) {
            SchemaUtils.create(IncomingUploads)
            exec("INSERT INTO homephoto_schema_migrations(version) VALUES (4)")
        }
        if (5 !in applied) {
            // JVM 얼굴 워커 전환 시 사용자 요청에 따른 1회 초기화. 원본/썸네일/캡션은 보존한다.
            exec("DELETE FROM faces")
            exec("DELETE FROM persons")
            exec("DELETE FROM jobs WHERE job_type = 'FACE'")
            exec("""INSERT INTO jobs(asset_id, job_type, status, attempts, priority, updated_at)
                SELECT id, 'FACE', 'PENDING', 0, 0, strftime('%Y-%m-%dT%H:%M:%f', 'now') FROM assets
                WHERE media_type = 'PHOTO' AND deleted_at IS NULL AND purged_at IS NULL""")
            exec("INSERT INTO homephoto_schema_migrations(version) VALUES (5)")
        }
        if (6 !in applied) {
            addColumnIfMissing("albums", "story_kind", "TEXT")
            addColumnIfMissing("albums", "period_start", "TEXT")
            addColumnIfMissing("albums", "period_end", "TEXT")
            addColumnIfMissing("albums", "note", "TEXT NOT NULL DEFAULT ''")
            addColumnIfMissing("albums", "revision", "INTEGER NOT NULL DEFAULT 0")
            addColumnIfMissing("album_assets", "position", "INTEGER NOT NULL DEFAULT 0")
            exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_albums_story_period ON albums(story_kind, period_start) WHERE story_kind IS NOT NULL")
            exec("INSERT INTO homephoto_schema_migrations(version) VALUES (6)")
        }
        if (7 !in applied) {
            exec("""CREATE TABLE IF NOT EXISTS document_analysis (
                asset_id INTEGER PRIMARY KEY REFERENCES assets(id), classification TEXT NOT NULL,
                document_type TEXT NOT NULL DEFAULT 'OTHER', title TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '',
                document_date TEXT, issuer TEXT NOT NULL DEFAULT '', ocr_text TEXT NOT NULL DEFAULT '',
                analysis_json TEXT NOT NULL DEFAULT '{}', search_text TEXT NOT NULL DEFAULT '',
                needs_review INTEGER NOT NULL DEFAULT 0, review_reason TEXT NOT NULL DEFAULT '', model TEXT,
                schema_version INTEGER NOT NULL DEFAULT 1, revision INTEGER NOT NULL DEFAULT 0,
                indexed_revision INTEGER NOT NULL DEFAULT 0, chunk_count INTEGER NOT NULL DEFAULT 0, analyzed_at TEXT)""")
            exec("CREATE INDEX IF NOT EXISTS idx_document_type_date ON document_analysis(document_type,document_date)")
            exec("CREATE TABLE IF NOT EXISTS document_control(id INTEGER PRIMARY KEY CHECK(id=1),enabled INTEGER NOT NULL DEFAULT 0)")
            exec("INSERT OR IGNORE INTO document_control(id) VALUES(1)")
            exec("""CREATE TABLE IF NOT EXISTS document_search_chunks(asset_id INTEGER NOT NULL REFERENCES assets(id),chunk_no INTEGER NOT NULL,
                text TEXT NOT NULL,source_revision INTEGER NOT NULL,PRIMARY KEY(asset_id,chunk_no))""")
            exec("CREATE TABLE IF NOT EXISTS document_search_changes(asset_id INTEGER PRIMARY KEY,version INTEGER NOT NULL DEFAULT 1)")
            fun change(name: String, event: String, table: String, id: String) {
                exec("CREATE TRIGGER IF NOT EXISTS $name AFTER $event ON $table BEGIN INSERT INTO document_search_changes(asset_id) VALUES($id) ON CONFLICT(asset_id) DO UPDATE SET version=version+1; END")
            }
            change("document_insert", "INSERT", "document_analysis", "NEW.asset_id")
            change("document_update", "UPDATE OF revision", "document_analysis", "NEW.asset_id")
            change("document_delete", "DELETE", "document_analysis", "OLD.asset_id")
            change("document_visibility", "UPDATE OF deleted_at,purged_at,media_type", "assets", "NEW.id")
            change("document_asset_delete", "DELETE", "assets", "OLD.id")
            exec("INSERT INTO homephoto_schema_migrations(version) VALUES (7)")
        }
        if (8 !in applied) {
            SchemaUtils.create(MemorySets, MemoryPhotos)
            exec("INSERT INTO homephoto_schema_migrations(version) VALUES (8)")
        }
        if (9 !in applied) {
            SchemaUtils.create(CaptionBatches, CaptionBatchItems)
            exec("INSERT INTO homephoto_schema_migrations(version) VALUES (9)")
        }
        if (10 !in applied) {
            com.homephoto.server.search.CaptionIndexQueue.initialize(false)
            exec("CREATE INDEX IF NOT EXISTS idx_faces_person ON faces(person_id)")
            exec("INSERT INTO homephoto_schema_migrations(version) VALUES (10)")
        }
        if (11 !in applied) {
            SchemaUtils.create(Trips, TripPhotos, TripEvents, TripNotes)
            // 기존 연결마다 SQLite FK 설정이 다를 수 있어 영구 삭제 정리는 트리거로도 보장한다.
            exec("""CREATE TRIGGER IF NOT EXISTS trip_unlink AFTER DELETE ON trip_photos BEGIN
                UPDATE trips SET cover_asset_id=NULL WHERE id=OLD.trip_id AND cover_asset_id=OLD.asset_id;
                UPDATE trip_events SET asset_id=NULL WHERE trip_id=OLD.trip_id AND asset_id=OLD.asset_id;
                END""")
            exec("""CREATE TRIGGER IF NOT EXISTS trip_asset_delete BEFORE DELETE ON assets BEGIN
                DELETE FROM trip_photos WHERE asset_id=OLD.id; END""")
            exec("""CREATE TRIGGER IF NOT EXISTS trip_asset_purge AFTER UPDATE OF purged_at ON assets
                WHEN NEW.purged_at IS NOT NULL BEGIN DELETE FROM trip_photos WHERE asset_id=NEW.id; END""")
            exec("INSERT INTO homephoto_schema_migrations(version) VALUES (11)")
        }
        if (12 !in applied) {
            exec("""CREATE INDEX IF NOT EXISTS idx_device_cover ON assets(device_id,taken_at DESC,id DESC)
                WHERE deleted_at IS NULL AND purged_at IS NULL AND source IS NULL""")
            exec("CREATE TABLE gallery_revisions(id INTEGER PRIMARY KEY, scenes INTEGER NOT NULL, documents INTEGER NOT NULL, people INTEGER NOT NULL)")
            exec("INSERT INTO gallery_revisions VALUES(1,0,0,0)")
            fun track(table: String, events: List<String>, changes: String) {
                for (event in events) {
                    val operation = event.substringBefore(' ')
                    exec("""CREATE TRIGGER gallery_${table}_${operation} AFTER $event ON $table
                        BEGIN UPDATE gallery_revisions SET $changes WHERE id=1; END""")
                }
            }
            val writes = listOf("INSERT", "UPDATE", "DELETE")
            track("assets", listOf("INSERT", "UPDATE OF deleted_at,purged_at,media_type,original_filename", "DELETE"),
                "scenes=scenes+1, documents=documents+1")
            track("captions", writes, "scenes=scenes+1")
            track("document_analysis", writes, "documents=documents+1")
            track("faces", listOf("INSERT", "UPDATE OF cluster_id,person_id,hidden,asset_id", "DELETE"),
                "people=people+1")
            track("persons", writes, "people=people+1")
            for (event in listOf("INSERT", "UPDATE OF status,last_error", "DELETE")) {
                val op = event.substringBefore(' ')
                val row = if (op == "DELETE") "OLD" else "NEW"
                exec("""CREATE TRIGGER gallery_jobs_$op AFTER $event ON jobs WHEN $row.job_type IN ('CAPTION','DOCUMENT')
                    BEGIN UPDATE gallery_revisions SET scenes=scenes+($row.job_type='CAPTION'),
                        documents=documents+($row.job_type='DOCUMENT') WHERE id=1; END""")
            }
            exec("INSERT INTO homephoto_schema_migrations(version) VALUES (12)")
        }
    }

    private fun Transaction.addColumnIfMissing(table: String, column: String, definition: String) {
        val names = exec("PRAGMA table_info($table)") { rs ->
            buildSet { while (rs.next()) add(rs.getString("name")) }
        }.orEmpty()
        if (column !in names) exec("ALTER TABLE $table ADD COLUMN $column $definition")
    }
}
