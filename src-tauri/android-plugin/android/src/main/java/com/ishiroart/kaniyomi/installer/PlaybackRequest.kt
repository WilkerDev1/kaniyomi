package com.ishiroart.kaniyomi.installer

import org.json.JSONObject

internal data class ExternalSubtitle(val url: String, val lang: String, val label: String)

/** Kotlin view of `PlayVideoRequest` (`src/models.rs`). */
internal class PlaybackRequest(
    val url: String,
    val title: String,
    val subtitle: String,
    val userAgent: String?,
    /** Every header except `User-Agent`, safe to hand to `HttpURLConnection`. */
    val headers: Map<String, String>,
    val startPositionMs: Long,
    val subtitles: List<ExternalSubtitle>,
    val preferSoftwareDecoder: Boolean,
    val audioLang: String?,
    val subtitleLang: String?,
    val speed: Float
) {
    companion object {
        /** Owned by the HTTP client; a fixed value would break seeking or the connection. */
        private val RESERVED_HEADERS =
            setOf("host", "range", "connection", "content-length", "accept-encoding")
        private val HEADER_NAME = Regex("[A-Za-z0-9!#$%&'*+.^_`|~-]+")

        fun parse(json: String): PlaybackRequest {
            val o = JSONObject(json)

            var userAgent: String? = null
            val headers = LinkedHashMap<String, String>()
            o.optJSONObject("headers")?.let { h ->
                for (rawName in h.keys()) {
                    val name = rawName.trim()
                    // Control or non-ASCII characters make HttpURLConnection throw.
                    val value = h.text(rawName).filter { it in ' '..'~' }.trim()
                    if (!HEADER_NAME.matches(name) || value.isEmpty()) continue
                    when (val key = name.lowercase()) {
                        "user-agent" -> userAgent = value
                        "referrer" -> headers["Referer"] = value
                        else -> if (key !in RESERVED_HEADERS) headers[name] = value
                    }
                }
            }

            val subtitles = ArrayList<ExternalSubtitle>()
            o.optJSONArray("subtitles")?.let { list ->
                for (i in 0 until list.length()) {
                    val s = list.optJSONObject(i) ?: continue
                    val url = s.text("url")
                    if (url.isNotEmpty()) subtitles += ExternalSubtitle(url, s.text("lang"), s.text("label"))
                }
            }

            val start = o.optDouble("startPositionSec", 0.0)
            val speed = o.optDouble("playbackSpeed", 1.0)
            return PlaybackRequest(
                url = o.text("url"),
                title = o.text("title"),
                subtitle = o.text("subtitle"),
                userAgent = userAgent,
                headers = headers,
                startPositionMs = if (start.isFinite() && start > 0) (start * 1000).toLong() else 0L,
                subtitles = subtitles,
                preferSoftwareDecoder = o.text("hwdec") == "no",
                audioLang = o.text("preferredAudioLang").ifEmpty { null },
                subtitleLang = o.text("preferredSubtitleLang").ifEmpty { null },
                speed = if (speed.isFinite() && speed > 0) speed.toFloat().coerceIn(0.25f, 4f) else 1f
            )
        }

        /** `optString` turns JSON `null` into the text "null". */
        private fun JSONObject.text(key: String): String =
            if (isNull(key)) "" else optString(key).trim()
    }
}
