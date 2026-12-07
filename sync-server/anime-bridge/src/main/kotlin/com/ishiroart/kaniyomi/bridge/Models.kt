package com.ishiroart.kaniyomi.bridge

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** Keep in sync with `version` in build.gradle.kts. */
const val VERSION = "0.1.0"

/** Prefix of the source ids that clients see. The rest is the id that the extension computes. */
const val SOURCE_PREFIX = "aniyomi-bridge::"

internal val ApiJson = Json {
    encodeDefaults = true
    explicitNulls = false
    ignoreUnknownKeys = true
}

// The next types have the shape of their namesakes in `shared/types.ts`.

@Serializable
data class ExtensionMeta(
    val id: String,
    val name: String,
    val type: String = "anime",
    val lang: String,
    val version: String,
    val baseUrl: String,
    val iconUrl: String? = null,
    val supportsLatest: Boolean,
    val nsfw: Boolean,
    val isBuiltIn: Boolean = false,
    val enabled: Boolean = true,
    val sourceOrigin: String = "apk",
    val apkPkg: String,
)

@Serializable
data class MediaItem(
    val id: String,
    val sourceId: String,
    val type: String = "anime",
    val url: String,
    val title: String,
    val thumbnailUrl: String? = null,
    val author: String? = null,
    val artist: String? = null,
    val description: String? = null,
    val genres: List<String>? = null,
    val status: String,
    val lang: String,
    val headers: Map<String, String>? = null,
)

@Serializable
data class MediaPage(val items: List<MediaItem>, val hasNextPage: Boolean)

@Serializable
data class ChapterOrEpisode(
    val id: String,
    val sourceId: String,
    val mediaUrl: String,
    val url: String,
    val name: String,
    val number: Double,
    val dateUpload: Long? = null,
    val scanlator: String? = null,
    val lang: String,
)

@Serializable
data class SubtitleTrack(val url: String, val lang: String, val label: String)

@Serializable
data class VideoSource(
    val url: String,
    val quality: String,
    val server: String? = null,
    val isHls: Boolean,
    val headers: Map<String, String>? = null,
    val subtitles: List<SubtitleTrack>? = null,
)

// Types of this API only.

@Serializable
data class Health(val ok: Boolean = true, val service: String = "kaniyomi-anime-bridge", val version: String = VERSION, val sourceCount: Int)

@Serializable
data class InstallRequest(
    val apkUrl: String = "",
    val pkg: String = "",
    val name: String? = null,
    val lang: String? = null,
    val version: String? = null,
    val iconUrl: String? = null,
)

@Serializable
data class InstallResult(val ok: Boolean = true, val pkg: String, val sources: List<ExtensionMeta>)

@Serializable
data class UninstallResult(val ok: Boolean = true, val pkg: String)

@Serializable
data class UrlRequest(val url: String = "")

@Serializable
data class ErrorBody(val ok: Boolean = false, val error: String, val retryAfterSec: Long? = null)

@Serializable
data class ExtensionInfo(
    val pkg: String,
    val name: String,
    val version: String,
    val iconUrl: String? = null,
    val nsfw: Boolean,
    val sources: List<ExtensionMeta>,
)
