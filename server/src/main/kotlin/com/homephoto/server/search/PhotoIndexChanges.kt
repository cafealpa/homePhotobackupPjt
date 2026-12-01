package com.homephoto.server.search

import org.jetbrains.exposed.sql.transactions.transaction

/** 변경된 ID는 Lucene 커밋 이후에만 제거한다. 처리 중 재변경된 행은 다음 순회에 남긴다. */
internal object PhotoIndexChanges {
    enum class Kind(val table: String) { PHOTO("photo_vector_changes"), FACE("face_vector_changes") }

    fun initialize() = transaction {
        for (kind in Kind.entries) {
            exec("CREATE TABLE IF NOT EXISTS ${kind.table}(id INTEGER PRIMARY KEY, version INTEGER NOT NULL)")
        }
        fun mark(kind: Kind, select: String) = "INSERT INTO ${kind.table}(id,version) $select " +
            "ON CONFLICT(id) DO UPDATE SET version=version+1;"
        fun trigger(name: String, table: String, event: String, body: String) {
            exec("CREATE TRIGGER IF NOT EXISTS vector_$name AFTER $event ON $table BEGIN $body END")
        }
        for ((event, row) in listOf("INSERT" to "NEW", "DELETE" to "OLD")) {
            trigger("asset_$event", "assets", event, mark(Kind.PHOTO, "VALUES($row.id,1)") +
                mark(Kind.FACE, "SELECT id,1 FROM faces WHERE asset_id=$row.id"))
            trigger("face_$event", "faces", event, mark(Kind.FACE, "VALUES($row.id,1)"))
        }
        trigger("asset_photo", "assets", "UPDATE OF hash,taken_at,deleted_at,purged_at,source,media_type",
            mark(Kind.PHOTO, "VALUES(NEW.id,1)"))
        trigger("asset_faces", "assets", "UPDATE OF deleted_at,purged_at,source,media_type",
            mark(Kind.FACE, "SELECT id,1 FROM faces WHERE asset_id=NEW.id"))
        trigger("face_update", "faces", "UPDATE OF embedding,asset_id,hidden", mark(Kind.FACE, "VALUES(NEW.id,1)"))
    }

    fun page(kind: Kind, after: Long) = transaction {
        exec("SELECT id,version FROM ${kind.table} WHERE id>$after ORDER BY id LIMIT 100") { rows ->
            buildMap { while (rows.next()) put(rows.getLong(1),rows.getLong(2)) }
        }.orEmpty()
    }

    fun fullPage(kind: Kind, after: Long) = transaction {
        val source = if (kind == Kind.PHOTO) "assets" else "faces"
        exec("""
            SELECT page.id,changes.version FROM (
                SELECT id FROM $source WHERE id>$after
                UNION SELECT id FROM ${kind.table} WHERE id>$after
                ORDER BY id LIMIT 100
            ) page LEFT JOIN ${kind.table} changes ON changes.id=page.id ORDER BY page.id
        """.trimIndent()) { rows ->
            buildMap {
                while (rows.next()) put(rows.getLong(1), rows.getLong(2).takeUnless { rows.wasNull() })
            }
        }.orEmpty()
    }

    fun retry(kind: Kind, id: Long) = transaction {
        exec("INSERT OR IGNORE INTO ${kind.table}(id,version) VALUES($id,1)")
        Unit
    }

    fun acknowledge(kind: Kind, changes: Map<Long, Long>) {
        if (changes.isEmpty()) return
        transaction {
            changes.entries.groupBy { it.value }.forEach { (version, entries) ->
                val ids = entries.joinToString(",") { it.key.toString() }
                exec("DELETE FROM ${kind.table} WHERE version=$version AND id IN ($ids)")
            }
        }
    }
}
