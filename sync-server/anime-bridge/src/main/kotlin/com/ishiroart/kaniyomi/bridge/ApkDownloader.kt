package com.ishiroart.kaniyomi.bridge

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.net.UnknownHostException
import java.nio.file.Files
import java.nio.file.Path
import java.util.concurrent.TimeUnit

private const val MAX_REDIRECTS = 10
private const val DOWNLOAD_TIMEOUT_SECONDS = 90L

/** Accepts HTTPS URLs without credentials. */
internal fun checkApkUrl(url: String): HttpUrl {
    val trimmed = url.trim()
    if (!trimmed.startsWith("https://", ignoreCase = true)) throw badRequest("«apkUrl» debe ser una URL HTTPS válida")
    val parsed = trimmed.toHttpUrlOrNull() ?: throw badRequest("«apkUrl» debe ser una URL HTTPS válida")
    return checkApkUrl(parsed)
}

private fun checkApkUrl(url: HttpUrl): HttpUrl {
    if (!url.isHttps) throw badRequest("«apkUrl» debe ser una URL HTTPS válida")
    if (url.username.isNotEmpty() || url.password.isNotEmpty()) throw badRequest("«apkUrl» no puede llevar usuario ni contraseña")
    return url
}

private fun InetAddress.isPrivateOrLocal(): Boolean {
    if (isAnyLocalAddress || isLoopbackAddress || isLinkLocalAddress || isSiteLocalAddress || isMulticastAddress) return true
    val bytes = address
    val first = bytes[0].toInt() and 0xff
    if (bytes.size == 4) return first == 0
    // IPv6 unique-local and deprecated IPv4-compatible addresses.
    return (first and 0xfe) == 0xfc || bytes.take(12).all { it == 0.toByte() }
}

/** Uses a dedicated client so downloads do not inherit extension cookies, caches or proxies. */
internal class ApkDownloader(
    private val maxBytes: Long = 64L shl 20,
    httpClient: OkHttpClient = OkHttpClient(),
    private val resolve: (String) -> Array<InetAddress> = InetAddress::getAllByName,
) {
    private val client = httpClient.newBuilder()
        .proxy(Proxy.NO_PROXY)
        .followRedirects(false)
        .followSslRedirects(false)
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .build()

    fun download(url: HttpUrl, target: Path) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(DOWNLOAD_TIMEOUT_SECONDS)
        var current = checkApkUrl(url)
        try {
            repeat(MAX_REDIRECTS + 1) {
                current = downloadHop(current, target, deadline) ?: return
            }
            throw sourceFailed("El APK supera el máximo de redirecciones")
        } catch (e: IOException) {
            throw BridgeException(502, "No se pudo descargar el APK: ${e.message}", e)
        }
    }

    /** Resolves and checks every address on each hop, with a pinned DNS result for the connection. */
    private fun downloadHop(url: HttpUrl, target: Path, deadline: Long): HttpUrl? {
        val addresses = resolve(url.host).toList()
        if (addresses.isEmpty()) throw UnknownHostException(url.host)
        if (addresses.any { it.isPrivateOrLocal() }) throw badRequest("«apkUrl» apunta a una dirección de red no pública")

        val call = client.newBuilder()
            .dns { host -> if (host == url.host) addresses else throw UnknownHostException(host) }
            .build()
            .newCall(Request.Builder().url(url).build())
        val remaining = deadline - System.nanoTime()
        if (remaining <= 0) throw sourceFailed("Se agotó el tiempo para descargar el APK")
        call.timeout().timeout(remaining, TimeUnit.NANOSECONDS)
        call.execute().use { response ->
            if (response.isRedirect) {
                val location = response.header("Location")?.let(url::resolve)
                    ?: throw sourceFailed("La redirección del APK no tiene una URL válida")
                return checkApkUrl(location)
            }
            if (!response.isSuccessful) throw sourceFailed("No se pudo descargar el APK (HTTP ${response.code})")
            save(response, target)
        }
        return null
    }

    private fun save(response: Response, target: Path) {
        val body = response.body
        if (body.contentLength() > maxBytes) throw tooBig()
        Files.newOutputStream(target).use { output ->
            val input = body.byteStream()
            val buffer = ByteArray(64 * 1024)
            var total = 0L
            while (true) {
                val read = input.read(buffer)
                if (read < 0) break
                total += read
                if (total > maxBytes) throw tooBig()
                output.write(buffer, 0, read)
            }
        }
    }

    private fun tooBig() = BridgeException(413, "El APK supera el máximo de ${maxBytes shr 20} MiB")
}
