package com.ishiroart.kaniyomi.installer.extensions

import eu.kanade.tachiyomi.animesource.AnimeSource
import eu.kanade.tachiyomi.animesource.online.AnimeHttpSource
import eu.kanade.tachiyomi.source.Source
import eu.kanade.tachiyomi.source.online.HttpSource
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import okhttp3.Headers
import org.json.JSONArray
import org.json.JSONObject

/** Set by the HTTP client that sends the request, so they must not travel with a url. */
private val TRANSPORT_HEADERS =
    setOf("accept-encoding", "cache-control", "connection", "content-length", "host", "transfer-encoding")

/** Non-blank string under [key], or null. */
internal fun JSONObject.text(key: String): String? =
    if (isNull(key)) null else optString(key).trim().ifEmpty { null }

internal fun JSONObject.requireText(key: String): String =
    text(key) ?: throw ApkExtensionException("Falta el parámetro «$key»")

internal fun JSONObject.page(): Int = optInt("page", 1).coerceAtLeast(1)

internal fun Headers.toJson(): JSONObject {
    val json = JSONObject()
    for ((name, value) in this) if (name.lowercase() !in TRANSPORT_HEADERS) json.put(name, value)
    return json
}

/** Media3 takes one string per name. Preserve values from repeated end-to-end fields. */
internal fun Headers.toVideoHeaderJson(): JSONObject {
    val json = JSONObject()
    for (name in names()) {
        val normalized = name.lowercase()
        if (normalized in TRANSPORT_HEADERS && normalized != "cache-control") continue
        val separator = if (normalized == "cookie") "; " else ", "
        json.put(name, values(name).joinToString(separator))
    }
    return json
}

internal fun List<JSONObject>.toJsonArray() = JSONArray().also { array -> forEach(array::put) }

internal val AnimeSource.siteUrl: String get() = (this as? AnimeHttpSource)?.baseUrl.orEmpty()
internal val Source.siteUrl: String get() = (this as? HttpSource)?.baseUrl.orEmpty()

/** Sources should return absolute urls for images, but some do not. */
internal fun absoluteUrl(url: String?, site: String): String? = when {
    url.isNullOrBlank() -> null
    url.startsWith("//") -> "https:$url"
    url.startsWith("/") && site.isNotEmpty() -> site.trimEnd('/') + url
    else -> url
}

internal fun unknownAction(action: String): Nothing =
    throw ApkExtensionException("La fuente no admite la acción «$action»")

/** `lateinit` properties throw when the extension never set them. */
internal inline fun orEmpty(read: () -> String): String = try {
    read()
} catch (_: UninitializedPropertyAccessException) {
    ""
}

internal fun memoOf(state: JSONObject): JsonObject? =
    state.text("memo")?.let { Json.parseToJsonElement(it) as? JsonObject }

/** Like [map], running all at once and keeping the order. */
internal suspend fun <T, R> List<T>.mapAsync(transform: suspend (T) -> R): List<R> =
    coroutineScope { map { async { transform(it) } }.awaitAll() }

/** Like [map], running up to [parallelism] at once and keeping the order. */
internal suspend fun <T, R> List<T>.mapParallel(parallelism: Int, transform: suspend (T) -> R): List<R> =
    coroutineScope {
        val permits = Semaphore(parallelism)
        map { async { permits.withPermit { transform(it) } } }.awaitAll()
    }

/** Fields that `SAnime` and `SManga` share, as a `MediaItem` of `shared/types.ts`. */
internal fun mediaItem(
    sourceId: String,
    type: String,
    lang: String,
    headers: Headers?,
    url: String,
    title: String,
    thumbnailUrl: String?,
    author: String?,
    artist: String?,
    description: String?,
    genres: List<String>?,
    status: Int,
): JSONObject = JSONObject()
    .put("id", "$sourceId::$url")
    .put("sourceId", sourceId)
    .put("type", type)
    .put("url", url)
    .put("title", title)
    .putOpt("thumbnailUrl", thumbnailUrl)
    .putOpt("author", author?.ifBlank { null })
    .putOpt("artist", artist?.ifBlank { null })
    .putOpt("description", description?.ifBlank { null })
    .putOpt("genres", genres?.takeIf { it.isNotEmpty() }?.let { JSONArray(it) })
    .put("status", statusName(status))
    .put("lang", lang)
    .putOpt("headers", headers?.toJson()?.takeIf { it.length() > 0 })

/** The constants are the same in `SAnime` and `SManga`. */
private fun statusName(status: Int) = when (status) {
    1 -> "ONGOING"
    2, 4 -> "COMPLETED" // 4 is "publishing finished"
    3 -> "LICENSED"
    5 -> "CANCELLED"
    6 -> "HIATUS"
    else -> "UNKNOWN"
}

/** A `ChapterOrEpisode` of `shared/types.ts`. */
internal fun chapterOrEpisode(
    sourceId: String,
    mediaUrl: String,
    lang: String,
    url: String,
    name: String,
    number: Double,
    dateUpload: Long,
    scanlator: String?,
): JSONObject = JSONObject()
    .put("id", "$sourceId::$mediaUrl::$url")
    .put("sourceId", sourceId)
    .put("mediaUrl", mediaUrl)
    .put("url", url)
    .put("name", name)
    .put("number", number)
    .putOpt("dateUpload", dateUpload.takeIf { it > 0 })
    .putOpt("scanlator", scanlator?.ifBlank { null })
    .put("lang", lang)
