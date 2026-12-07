package com.ishiroart.kaniyomi.installer.extensions

import eu.kanade.tachiyomi.animesource.online.AnimeHttpSource
import eu.kanade.tachiyomi.network.GET
import eu.kanade.tachiyomi.network.awaitSuccess
import eu.kanade.tachiyomi.source.model.Page
import eu.kanade.tachiyomi.source.online.HttpSource
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Response
import okio.ByteString.Companion.encodeUtf8
import org.json.JSONArray
import org.json.JSONObject
import java.io.DataOutputStream
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardOpenOption
import java.util.concurrent.ConcurrentHashMap

private const val MAX_PAGES = 4096
private const val MAX_IMAGE_BYTES = 64L * 1024 * 1024

/** Keeps the actual Page objects because extensions can use their index, URL, or identity. */
internal class ApkImages(private val items: ItemStore, private val limits: ImageLimits = ImageLimits()) {
    private data class PageEntry(val sourceId: String, val page: Page)
    private val pages = LinkedHashMap<String, PageEntry>(16, 0.75f, true)

    fun rememberPage(sourceId: String, chapterUrl: String, position: Int, page: Page): String {
        val key = JSONArray(listOf(sourceId, chapterUrl, position, page.index, page.url, page.imageUrl))
            .toString().encodeUtf8().sha256().hex()
        synchronized(pages) {
            pages[key] = PageEntry(sourceId, page)
            while (pages.size > MAX_PAGES) pages.remove(pages.keys.first())
        }
        return key
    }

    fun rememberCovers(sourceId: String, rows: List<JSONObject>) {
        val covers = rows.mapNotNull { it.text("thumbnailUrl") }
            .filter { it.startsWith("https://") || it.startsWith("http://") }
        if (covers.isNotEmpty()) items.save(sourceId, ItemStore.Kind.COVER, covers.associateWith { JSONObject() })
    }

    suspend fun write(sourceId: String, source: Any, kind: String, key: String, file: File): Boolean {
        when (kind) {
            "page" -> {
                val page = synchronized(pages) { pages[key]?.takeIf { it.sourceId == sourceId }?.page }
                if (page == null || source !is HttpSource) return false
                if (page.imageUrl.isNullOrBlank()) {
                    val pageUrl = absoluteUrl(page.url, source.siteUrl) ?: source.siteUrl
                    limits.request(pageUrl) { if (page.imageUrl.isNullOrBlank()) page.imageUrl = source.getImageUrl(page) }
                }
                // The source owns this request, including its method, headers, and any OkHttp interceptors.
                limits.request(page.imageUrl.orEmpty()) { source.getImage(page).use { writeImage(it, file) } }
            }
            "cover" -> {
                if (items.load(sourceId, ItemStore.Kind.COVER, key) == null) return false
                val (client, headers) = when (source) {
                    is HttpSource -> source.client to source.headers
                    is AnimeHttpSource -> source.client to source.headers
                    else -> return false
                }
                val request = GET(key, headers).newBuilder().tag(MediaRequest::class.java, MediaRequest).build()
                limits.request(key) { client.newCall(request).awaitSuccess().use { writeImage(it, file) } }
            }
            else -> return false
        }
        return true
    }
}

/**
 * How many images are requested at once: few from the same site, so that a slow one leaves room for the
 * others. The time that a request waits for its turn does not count towards [timeoutMs].
 */
internal class ImageLimits(
    private val perHost: Int = 4,
    total: Int = 16,
    private val timeoutMs: Long = ApkExtensionHost.CALL_TIMEOUT_MS,
    private val guard: HostGuard = HostGuard.shared,
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val all = Semaphore(total)
    private val hosts = ConcurrentHashMap<String, Semaphore>()

    suspend fun <T> request(url: String, block: suspend () -> T): T {
        guard.requireAvailable(url)
        val host = url.toHttpUrlOrNull()?.let { HostGuard.keyOf(it) ?: it.host }.orEmpty()
        // First the host's, so that nobody holds one of the others while waiting for it.
        return hosts.getOrPut(host) { Semaphore(perHost) }.withPermit {
            all.withPermit {
                guard.requireAvailable(url) // It may have changed while waiting.
                withinTime(scope, timeoutMs, block)
            }
        }
    }
}

private suspend fun writeImage(response: Response, file: File) {
    val body = response.body ?: throw ApkExtensionException("La fuente no devolvió una imagen")
    val input = body.source()
    if (!input.request(1)) throw ApkExtensionException("La fuente devolvió una imagen vacía")
    val prefix = input.peek().let {
        it.request(512)
        it.readByteArray(minOf(512L, it.buffer.size))
    }
    val mime = imageMime(prefix, body.contentType()?.let { "${it.type}/${it.subtype}" })
        ?: throw ApkExtensionException("La fuente no devolvió una imagen")
    if (body.contentLength() > MAX_IMAGE_BYTES) throw ApkExtensionException("La imagen supera el tamaño máximo")

    // The Rust proxy already streams this cache format: big-endian MIME length, MIME, then bytes.
    // Rust owns the temporary file and only publishes it to the cache once this command succeeds.
    val context = currentCoroutineContext()
    DataOutputStream(Files.newOutputStream(file.toPath(), StandardOpenOption.WRITE, StandardOpenOption.TRUNCATE_EXISTING).buffered()).use { output ->
        output.writeInt(mime.length)
        output.writeBytes(mime)
        val buffer = ByteArray(32 * 1024)
        var total = 0L
        while (true) {
            context.ensureActive()
            val count = input.read(buffer)
            if (count == -1) break
            total += count
            if (total > MAX_IMAGE_BYTES) throw ApkExtensionException("La imagen supera el tamaño máximo")
            output.write(buffer, 0, count)
        }
    }
}

private fun imageMime(prefix: ByteArray, declared: String?): String? {
    val signature = prefix.toString(Charsets.ISO_8859_1)
    val beginning = prefix.toString(Charsets.UTF_8).trimStart('\uFEFF').trimStart().lowercase()
    return when {
        signature.startsWith("\u00FF\u00D8\u00FF") -> "image/jpeg"
        signature.startsWith("\u0089PNG\r\n\u001A\n") -> "image/png"
        signature.startsWith("GIF87a") || signature.startsWith("GIF89a") -> "image/gif"
        signature.startsWith("RIFF") && signature.startsWith("WEBP", 8) -> "image/webp"
        signature.startsWith("ftypavif", 4) || signature.startsWith("ftypavis", 4) -> "image/avif"
        signature.startsWith("BM") -> "image/bmp"
        listOf("<!doctype html", "<html", "<head", "<body").any(beginning::startsWith) -> null
        declared?.startsWith("image/") == true -> declared
        else -> null
    }
}
