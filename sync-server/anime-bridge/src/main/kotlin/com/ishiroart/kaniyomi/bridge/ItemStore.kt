package com.ishiroart.kaniyomi.bridge

import kotlinx.serialization.KSerializer
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import java.io.IOException
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.security.MessageDigest
import java.util.concurrent.atomic.AtomicInteger
import kotlin.io.path.ExperimentalPathApi
import kotlin.io.path.PathWalkOption
import kotlin.io.path.deleteIfExists
import kotlin.io.path.deleteRecursively
import kotlin.io.path.getLastModifiedTime
import kotlin.io.path.readText
import kotlin.io.path.walk
import kotlin.io.path.writeText

@Serializable
internal data class AnimeState(
    val title: String = "",
    val thumbnail: String? = null,
    val author: String? = null,
    val artist: String? = null,
    val description: String? = null,
    val genre: String? = null,
    val status: Int = 0,
    val seasons: Boolean = false,
    val initialized: Boolean = false,
    val memo: JsonObject? = null,
)

@Serializable
internal data class EpisodeState(
    val name: String = "",
    val number: Float = -1f,
    val date: Long = 0,
    val scanlator: String? = null,
    val memo: JsonObject? = null,
)

/**
 * Remembers what each extension returned for a url.
 *
 * Clients only keep urls, but extensions expect to get back the object they produced: its title, its
 * number, and above all its `memo`, the private data that newer sources depend on. This must outlive
 * the process, so each one is a small file in [dir]. Losing them is never fatal.
 */
@OptIn(ExperimentalPathApi::class)
internal class ItemStore(private val dir: Path, private val maxItems: Int = 20_000) {

    private val writes = AtomicInteger()

    init {
        prune()
    }

    fun saveAnime(sourceId: Long, states: Map<String, AnimeState>) = save(sourceId, "anime", states, AnimeState.serializer())
    fun saveEpisodes(sourceId: Long, states: Map<String, EpisodeState>) = save(sourceId, "episode", states, EpisodeState.serializer())

    fun anime(sourceId: Long, url: String): AnimeState = load(sourceId, "anime", url, AnimeState.serializer()) ?: AnimeState()
    fun episode(sourceId: Long, url: String): EpisodeState = load(sourceId, "episode", url, EpisodeState.serializer()) ?: EpisodeState()

    fun forget(sourceId: Long) = quietly(Unit) { dir.resolve("$sourceId").deleteRecursively() }

    private fun file(sourceId: Long, kind: String, url: String): Path {
        val key = MessageDigest.getInstance("SHA-256").digest("$kind:$url".toByteArray()).toHexString()
        return dir.resolve("$sourceId").resolve("$key.json")
    }

    private fun <T> save(sourceId: Long, kind: String, states: Map<String, T>, serializer: KSerializer<T>) = quietly(Unit) {
        Files.createDirectories(dir.resolve("$sourceId"))
        for ((url, state) in states) {
            val temp = Files.createTempFile(dir.resolve("$sourceId"), "item", ".tmp")
            try {
                temp.writeText(ApiJson.encodeToString(serializer, state))
                Files.move(temp, file(sourceId, kind, url), ATOMIC_MOVE)
            } finally {
                temp.deleteIfExists()
            }
        }
        if (writes.addAndGet(states.size) > maxItems / 10) {
            writes.set(0)
            prune()
        }
    }

    private fun <T> load(sourceId: Long, kind: String, url: String, serializer: KSerializer<T>): T? = quietly(null) {
        val file = file(sourceId, kind, url)
        if (Files.isRegularFile(file)) ApiJson.decodeFromString(serializer, file.readText()) else null
    }

    /** Deletes the oldest items over [maxItems]. */
    fun prune() = quietly(Unit) {
        if (!Files.isDirectory(dir)) return@quietly
        val files = dir.walk(PathWalkOption.BREADTH_FIRST).map { it to it.getLastModifiedTime().toMillis() }.toList()
        files.sortedByDescending { it.second }.drop(maxItems).forEach { (file, _) -> file.deleteIfExists() }
    }

    private inline fun <T> quietly(fallback: T, block: () -> T): T = try {
        block()
    } catch (e: IOException) {
        log.warn("Item store unavailable", e)
        fallback
    } catch (e: IllegalArgumentException) { // Includes SerializationException.
        log.warn("Corrupt item", e)
        fallback
    }
}
