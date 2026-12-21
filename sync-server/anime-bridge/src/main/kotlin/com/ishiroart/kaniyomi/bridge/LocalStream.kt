package com.ishiroart.kaniyomi.bridge

import com.sun.net.httpserver.HttpExchange
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.concurrent.TimeUnit

/** Publishes extension `localhost` streams through the bridge so a remote player can open them. */
internal object LocalStream {
    const val PATH = "/api/local-stream"

    private val client = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(60, TimeUnit.SECONDS)
        .followRedirects(true)
        .build()

    fun publish(url: String): String {
        if (!isLocal(url)) return url
        return "$PATH?url=${URLEncoder.encode(url, StandardCharsets.UTF_8)}"
    }

    fun serve(exchange: HttpExchange) {
        val raw = exchange.requestURI.rawQuery.orEmpty()
        val target = raw.split('&').firstOrNull { it.startsWith("url=") }?.removePrefix("url=")
            ?.let { java.net.URLDecoder.decode(it, StandardCharsets.UTF_8) }
            .orEmpty()
        if (!isLocal(target)) {
            writeJson(exchange, 400, """{"error":"Solo se sirven streams locales de la extensión"}""")
            return
        }
        val request = Request.Builder().url(target).apply {
            exchange.requestHeaders.getFirst("Range")?.let { header("Range", it) }
            exchange.requestHeaders.getFirst("Accept")?.let { header("Accept", it) }
        }.build()
        client.newCall(request).execute().use { response ->
            val bytes = response.body.bytes()
            val type = response.header("Content-Type").orEmpty()
            val playlist = type.contains("mpegurl", ignoreCase = true) ||
                target.contains("m3u8", ignoreCase = true) ||
                bytes.decodeToString().startsWith("#EXTM3U")
            val body = if (playlist) rewritePlaylist(bytes.decodeToString(), target, exchange).toByteArray() else bytes
            exchange.responseHeaders["Content-Type"] = if (playlist) "application/vnd.apple.mpegurl" else type.ifBlank { "application/octet-stream" }
            exchange.responseHeaders["Cache-Control"] = "no-store"
            response.header("Accept-Ranges")?.let { exchange.responseHeaders["Accept-Ranges"] = it }
            if (!playlist) response.header("Content-Range")?.let { exchange.responseHeaders["Content-Range"] = it }
            val status = if (playlist) 200 else response.code
            if (exchange.requestMethod == "HEAD") {
                exchange.sendResponseHeaders(status, -1)
            } else {
                exchange.sendResponseHeaders(status, body.size.toLong())
                exchange.responseBody.write(body)
            }
        }
    }

    private fun rewritePlaylist(text: String, playlistUrl: String, exchange: HttpExchange): String {
        val base = publicBase(exchange)
        val origin = playlistUrl.toHttpUrlOrNull()
        return text.lineSequence().joinToString("\n") { line ->
            val trimmed = line.trim()
            when {
                trimmed.isEmpty() || trimmed.startsWith("#") -> rewriteTag(line, origin, base)
                else -> absolute(base, publish(resolve(origin, trimmed)))
            }
        }
    }

    private fun rewriteTag(line: String, origin: okhttp3.HttpUrl?, base: String): String =
        Regex("""URI="([^"]+)"""").replace(line) { match ->
            val resolved = resolve(origin, match.groupValues[1])
            """URI="${absolute(base, publish(resolved))}""""
        }

    private fun absolute(base: String, url: String): String =
        if (url.startsWith(PATH)) "$base$url" else url

    private fun resolve(origin: okhttp3.HttpUrl?, value: String): String {
        if (value.startsWith("http://") || value.startsWith("https://")) return value
        return origin?.resolve(value)?.toString() ?: value
    }

    private fun publicBase(exchange: HttpExchange): String {
        val proto = exchange.requestHeaders.getFirst("X-Forwarded-Proto") ?: "http"
        val host = exchange.requestHeaders.getFirst("X-Forwarded-Host")
            ?: exchange.requestHeaders.getFirst("Host")
            ?: "127.0.0.1"
        val prefix = exchange.requestHeaders.getFirst("X-Forwarded-Prefix").orEmpty().trimEnd('/')
        return "$proto://$host$prefix"
    }

    private fun isLocal(url: String): Boolean {
        val host = url.toHttpUrlOrNull()?.host ?: return false
        return host == "localhost" || host == "::1" || host == "0.0.0.0" || host.matches(Regex("""127\.\d+\.\d+\.\d+"""))
    }

    private fun writeJson(exchange: HttpExchange, status: Int, json: String) {
        val bytes = json.toByteArray()
        exchange.responseHeaders["Content-Type"] = "application/json; charset=utf-8"
        exchange.sendResponseHeaders(status, bytes.size.toLong())
        exchange.responseBody.write(bytes)
    }
}
