package com.ishiroart.kaniyomi.installer.extensions

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.util.Log
import org.json.JSONObject

/**
 * Remembers what each extension returned for a url.
 *
 * Kaniyomi only keeps urls, but extensions expect to get back the object they produced: its title,
 * its number, and above all its `memo`, the private data that newer sources depend on. This must
 * outlive the process, so it is a small database. Losing it is never fatal.
 */
internal class ItemStore(context: Context) : SQLiteOpenHelper(context, "apk_extensions.db", null, 1) {

    enum class Kind { MEDIA, ITEM, COVER }

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            "CREATE TABLE items (source TEXT NOT NULL, kind INTEGER NOT NULL, url TEXT NOT NULL, " +
                "state TEXT NOT NULL, updated INTEGER NOT NULL, PRIMARY KEY (source, kind, url))",
        )
        db.execSQL("CREATE INDEX items_updated ON items (updated)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        db.execSQL("DROP TABLE IF EXISTS items")
        onCreate(db)
    }

    override fun onOpen(db: SQLiteDatabase) {
        if (db.isReadOnly) return
        db.execSQL(
            "DELETE FROM items WHERE rowid IN (SELECT rowid FROM items ORDER BY updated DESC LIMIT -1 OFFSET $MAX_ROWS)",
        )
    }

    fun save(source: String, kind: Kind, states: Map<String, JSONObject>) = quietly(Unit) {
        val now = System.currentTimeMillis()
        val db = writableDatabase
        db.beginTransaction()
        try {
            for ((url, state) in states) {
                val row = ContentValues().apply {
                    put("source", source)
                    put("kind", kind.ordinal)
                    put("url", url)
                    put("state", state.toString())
                    put("updated", now)
                }
                db.insertWithOnConflict("items", null, row, SQLiteDatabase.CONFLICT_REPLACE)
            }
            db.setTransactionSuccessful()
        } finally {
            db.endTransaction()
        }
    }

    fun load(source: String, kind: Kind, url: String): JSONObject? = quietly(null) {
        readableDatabase.rawQuery(
            "SELECT state FROM items WHERE source = ? AND kind = ${kind.ordinal} AND url = ?",
            arrayOf(source, url),
        ).use { if (it.moveToFirst()) JSONObject(it.getString(0)) else null }
    }

    /** Forgets every source whose id starts with [prefix]. */
    fun forget(prefix: String) = quietly(Unit) {
        writableDatabase.delete("items", "substr(source, 1, ${prefix.length}) = ?", arrayOf(prefix))
    }

    private inline fun <T> quietly(fallback: T, block: () -> T): T = try {
        block()
    } catch (e: Exception) {
        Log.w(TAG, "Item store unavailable", e)
        fallback
    }

    private companion object {
        const val MAX_ROWS = 50_000
    }
}
