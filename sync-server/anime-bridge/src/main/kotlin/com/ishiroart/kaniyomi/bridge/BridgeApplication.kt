package com.ishiroart.kaniyomi.bridge

import android.app.Application
import android.content.SharedPreferences
import android.content.SharedPreferences.OnSharedPreferenceChangeListener
import kotlinx.serialization.Serializable
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArraySet
import kotlin.io.path.readText
import kotlin.io.path.writeText

/** The `Application` that extensions get from Injekt. */
internal class BridgeApplication(private val dataDir: Path) : Application() {

    private val preferences = ConcurrentHashMap<String, SharedPreferences>()

    override fun getPackageName() = "com.ishiroart.kaniyomi"
    override fun getCacheDir(): File = directory("cache")
    override fun getFilesDir(): File = directory("files")

    override fun getSharedPreferences(name: String, mode: Int): SharedPreferences = preferences.computeIfAbsent(name) {
        // Names such as "source_123" come from the extension, so they cannot be trusted as a path.
        val safe = name.replace(Regex("[^A-Za-z0-9_-]"), "_").take(100)
        FilePreferences(directory("preferences").toPath().resolve("$safe.json"))
    }

    private fun directory(name: String): File = Files.createDirectories(dataDir.resolve(name)).toFile()
}

/** A preference has exactly one non-null field. */
@Serializable
private data class StoredValue(
    val string: String? = null,
    val strings: Set<String>? = null,
    val int: Int? = null,
    val long: Long? = null,
    val float: Float? = null,
    val boolean: Boolean? = null,
) {
    val value: Any get() = string ?: strings ?: int ?: long ?: float ?: boolean ?: ""

    companion object {
        @Suppress("UNCHECKED_CAST")
        fun of(value: Any) = when (value) {
            is Set<*> -> StoredValue(strings = value as Set<String>)
            is Int -> StoredValue(int = value)
            is Long -> StoredValue(long = value)
            is Float -> StoredValue(float = value)
            is Boolean -> StoredValue(boolean = value)
            else -> StoredValue(string = value as String)
        }
    }
}

/** [SharedPreferences] kept in a JSON file. */
internal class FilePreferences(private val file: Path) : SharedPreferences {

    @Volatile
    private var values: Map<String, Any> = try {
        ApiJson.decodeFromString<Map<String, StoredValue>>(file.readText()).mapValues { it.value.value }
    } catch (_: IOException) {
        emptyMap()
    } catch (e: IllegalArgumentException) {
        log.warn("Corrupt preferences: $file", e)
        emptyMap()
    }
    private val listeners = CopyOnWriteArraySet<OnSharedPreferenceChangeListener>()

    private inline fun <reified T : Any> get(key: String, default: T?): T? = when (val value = values[key]) {
        null -> default
        else -> value as T // Like Android, fails with ClassCastException on the wrong type.
    }

    override fun getAll(): Map<String, *> = values
    override fun getString(key: String, defValue: String?): String? = get(key, defValue)
    override fun getStringSet(key: String, defValues: Set<String>?): Set<String>? = get(key, defValues)
    override fun getInt(key: String, defValue: Int): Int = get(key, defValue)!!
    override fun getLong(key: String, defValue: Long): Long = get(key, defValue)!!
    override fun getFloat(key: String, defValue: Float): Float = get(key, defValue)!!
    override fun getBoolean(key: String, defValue: Boolean): Boolean = get(key, defValue)!!
    override fun contains(key: String): Boolean = key in values
    override fun edit(): SharedPreferences.Editor = Editor()

    override fun registerOnSharedPreferenceChangeListener(listener: OnSharedPreferenceChangeListener) {
        listeners += listener
    }

    override fun unregisterOnSharedPreferenceChangeListener(listener: OnSharedPreferenceChangeListener) {
        listeners -= listener
    }

    private fun update(clear: Boolean, changes: Map<String, Any?>): Boolean {
        val saved = synchronized(this) {
            val updated = if (clear) HashMap() else HashMap(values)
            for ((key, value) in changes) if (value == null) updated.remove(key) else updated[key] = value
            values = updated
            save(updated)
        }
        for (key in changes.keys) listeners.forEach { it.onSharedPreferenceChanged(this, key) }
        return saved
    }

    private fun save(values: Map<String, Any>): Boolean = try {
        val temp = file.resolveSibling("${file.fileName}.tmp")
        temp.writeText(ApiJson.encodeToString(values.mapValues { StoredValue.of(it.value) }))
        Files.move(temp, file, ATOMIC_MOVE)
        true
    } catch (e: IOException) {
        log.warn("Cannot save $file", e)
        false
    }

    private inner class Editor : SharedPreferences.Editor {
        private val changes = LinkedHashMap<String, Any?>()
        private var clear = false

        private fun put(key: String, value: Any?) = apply { changes[key] = value }

        override fun putString(key: String, value: String?) = put(key, value)
        override fun putStringSet(key: String, values: Set<String>?) = put(key, values?.toSet())
        override fun putInt(key: String, value: Int) = put(key, value)
        override fun putLong(key: String, value: Long) = put(key, value)
        override fun putFloat(key: String, value: Float) = put(key, value)
        override fun putBoolean(key: String, value: Boolean) = put(key, value)
        override fun remove(key: String) = put(key, null)
        override fun clear() = apply { clear = true }
        override fun commit(): Boolean = update(clear, changes)
        override fun apply() {
            commit()
        }
    }
}
