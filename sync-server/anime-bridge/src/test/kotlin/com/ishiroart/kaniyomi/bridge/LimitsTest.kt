package com.ishiroart.kaniyomi.bridge

import eu.kanade.tachiyomi.animesource.model.AnimeFilterList
import eu.kanade.tachiyomi.animesource.model.AnimesPage
import eu.kanade.tachiyomi.animesource.model.Hoster
import eu.kanade.tachiyomi.animesource.model.SAnime
import eu.kanade.tachiyomi.animesource.model.SEpisode
import eu.kanade.tachiyomi.animesource.model.Video
import eu.kanade.tachiyomi.animesource.online.AnimeHttpSource
import eu.kanade.tachiyomi.network.HttpException
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.Dns
import okhttp3.Headers
import okhttp3.Headers.Companion.headersOf
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.junit.jupiter.api.Assumptions.assumeTrue
import org.junit.jupiter.api.io.TempDir
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.nio.file.Path
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class LimitsTest {

    private class Gauge {
        val calls = AtomicInteger()
        val most = AtomicInteger()
        private val now = AtomicInteger()

        suspend fun <T> measure(block: () -> T): T {
            calls.incrementAndGet()
            most.accumulateAndGet(now.incrementAndGet(), ::maxOf)
            delay(20)
            now.decrementAndGet()
            return block()
        }
    }

    @Suppress("OVERRIDE_DEPRECATION", "DEPRECATION")
    private class Source(val title: Gauge, val videos: Gauge) : AnimeHttpSource() {
        override val name = "Test"
        override val lang = "es"
        override val baseUrl = "https://source.example"
        override val supportsLatest = false
        override val client = OkHttpClient()
        override fun headersBuilder() = Headers.Builder()

        override suspend fun getPopularAnime(page: Int) = title.measure { AnimesPage(emptyList(), false) }
        override suspend fun getAnimeDetails(anime: SAnime) = title.measure { anime }
        override suspend fun getEpisodeList(anime: SAnime) = title.measure { emptyList<SEpisode>() }
        override suspend fun getHosterList(episode: SEpisode) = List(8) { Hoster(hosterUrl = "$it", hosterName = "Hoster $it") }
        override suspend fun getVideoList(hoster: Hoster) =
            videos.measure { List(8) { Video(videoUrl = "https://cdn.example/${hoster.hosterUrl}/$it", videoTitle = "$it") } }
        override suspend fun resolveVideo(video: Video): Video = videos.measure { video }

        override fun popularAnimeRequest(page: Int): Request = error("unused")
        override fun popularAnimeParse(response: Response): AnimesPage = error("unused")
        override fun latestUpdatesRequest(page: Int): Request = error("unused")
        override fun latestUpdatesParse(response: Response): AnimesPage = error("unused")
        override fun searchAnimeRequest(page: Int, query: String, filters: AnimeFilterList): Request = error("unused")
        override fun searchAnimeParse(response: Response): AnimesPage = error("unused")
        override fun animeDetailsParse(response: Response): SAnime = error("unused")
        override fun episodeListParse(response: Response): List<SEpisode> = error("unused")
        override fun hosterListParse(response: Response): List<Hoster> = error("unused")
        override fun seasonListParse(response: Response): List<SAnime> = error("unused")
        override fun videoListParse(response: Response, hoster: Hoster): List<Video> = error("unused")
    }

    private val source = Source(Gauge(), Gauge())

    @Test
    fun `hosters and their videos share one limit, and users share the call`(@TempDir dir: Path) {
        val calls = AnimeCalls(ItemStore(dir))
        val found = runBlocking { List(5) { async { calls.videos(1, source, "/ep") } }.awaitAll() }
        assertEquals(64, found.distinct().single().size)
        assertEquals(8 + 64, source.videos.calls.get())
        assertEquals(6, source.videos.most.get())
    }

    @Test
    fun `identical requests are sent once, and those of a title one at a time`(@TempDir dir: Path) {
        val calls = AnimeCalls(ItemStore(dir))
        runBlocking { List(10) { async { calls.popular(1, source, 1) } }.awaitAll() }
        assertEquals(1, source.title.calls.getAndSet(0))
        runBlocking { List(10) { async { if (it % 2 == 0) calls.details(1, source, "/a") else calls.episodes(1, source, "/a") } }.awaitAll() }
        // `episodes` may ask for the details by itself to know if there are seasons.
        assertTrue(source.title.calls.get() in 2..3, "${source.title.calls}")
        assertEquals(1, source.title.most.get())
    }

    /** The plugin's tests cover the guard in detail. */
    @Test
    fun `a site that refuses requests is left alone and answered as 429`() {
        MockWebServer().use { server ->
            server.start()
            val guard = HostGuard()
            val client = OkHttpClient.Builder()
                .dns(Dns { listOf(InetAddress.getLoopbackAddress()) })
                .addInterceptor(HostGuardPrecheckInterceptor(guard))
                .addNetworkInterceptor(HostGuardNetworkInterceptor(guard))
                .build()

            fun failure(): BridgeException {
                val request = Request.Builder().url("http://www.site.example:${server.port}/").build()
                val error = assertFailsWith<HostCooldownException> { client.newCall(request).execute() }
                return describeError(RuntimeException(IOException(error.message, error)))
            }
            for ((headers, code, seconds, reason) in listOf(
                Case(headersOf("Retry-After", "120"), 429, 120, "rate_limited"),
                Case(headersOf("Server", "cloudflare", "cf-mitigated", "challenge"), 403, 600, "challenge"),
            )) {
                server.enqueue(MockResponse(code = code, headers = headers))
                val sent = server.requestCount
                repeat(3) {
                    val error = failure()
                    assertEquals(429, error.status)
                    assertTrue(error.retryAfterSec!! in seconds - 10..seconds)
                    assertTrue(Regex("\\d+;$reason").matches(error.cooldown!!), error.cooldown)
                }
                assertEquals(sent + 1, server.requestCount)
                guard.reset(null)
            }
        }
        assertEquals(429 to 60L, describeError(HttpException(429)).let { it.status to it.retryAfterSec })
        assertEquals(502 to null, describeError(HttpException(500)).let { it.status to it.retryAfterSec })
    }

    private data class Case(val headers: Headers, val code: Int, val seconds: Long, val reason: String)

    @Test
    fun `the files shared with the Android plugin are the same`() {
        val plugin = File("../../src-tauri/android-plugin/android/src/main/java/com/ishiroart/kaniyomi/installer/extensions")
        assumeTrue(plugin.isDirectory) // The image is built without the rest of the repository.
        for (name in listOf("HostGuard.kt", "KeyedCalls.kt")) {
            fun File.code() = readLines().filterNot { it.startsWith("package ") }
            assertEquals(plugin.resolve(name).code(), File("src/main/kotlin/com/ishiroart/kaniyomi/bridge/$name").code(), name)
        }
    }
}
