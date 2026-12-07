package com.ishiroart.kaniyomi.installer.extensions

import eu.kanade.tachiyomi.animesource.AnimeSource
import eu.kanade.tachiyomi.animesource.model.AnimeFilterList
import eu.kanade.tachiyomi.animesource.model.AnimesPage
import eu.kanade.tachiyomi.animesource.model.Hoster
import eu.kanade.tachiyomi.animesource.model.SAnime
import eu.kanade.tachiyomi.animesource.model.SEpisode
import eu.kanade.tachiyomi.animesource.model.Video
import eu.kanade.tachiyomi.animesource.online.AnimeHttpSource
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.Headers
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.File
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class CallLimitsTest {

    private class Gauge {
        val calls = AtomicInteger()
        val most = AtomicInteger()
        private val now = AtomicInteger()

        suspend fun <T> measure(ms: Long = 20, block: () -> T): T {
            calls.incrementAndGet()
            most.accumulateAndGet(now.incrementAndGet(), ::maxOf)
            delay(ms)
            now.decrementAndGet()
            return block()
        }
    }

    @Suppress("OVERRIDE_DEPRECATION")
    private class Source(val title: Gauge, val videos: Gauge) : AnimeHttpSource() {
        override val name = "Test"
        override val lang = "es"
        override val baseUrl = "https://source.example"
        override val supportsLatest = false
        override val client = OkHttpClient()
        override fun headersBuilder() = Headers.Builder()

        override suspend fun getAnimeDetails(anime: SAnime) = title.measure { anime }
        override suspend fun getEpisodeList(anime: SAnime) =
            title.measure { listOf(SEpisode.create().apply { url = "/ep"; name = "Episodio 1" }) }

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

    private fun withCalls(block: suspend (AnimeCalls) -> Unit) = runBlocking {
        ItemStore(RuntimeEnvironment.getApplication()).use { block(AnimeCalls(it)) }
    }

    private val source = Source(Gauge(), Gauge())

    @Test
    fun `hosters and their videos share one limit`() = withCalls { calls ->
        val found = calls.call("s", source, "videos", JSONObject().put("episodeUrl", "/ep")) as JSONArray
        assertEquals(64, found.length())
        assertEquals("https://cdn.example/0/0", found.getJSONObject(0).getString("url"))
        assertEquals(8 + 64, source.videos.calls.get())
        assertEquals(6, source.videos.most.get())
    }

    @Test
    fun `the same title is asked for once, and one thing at a time`() = runBlocking {
        withCalls { calls ->
            val params = JSONObject().put("mediaUrl", "/anime")
            List(10) { async { calls.call("s", source as AnimeSource, if (it % 2 == 0) "details" else "chapters", params) } }.awaitAll()
        }
        // `chapters` may ask for the details by itself to know if there are seasons.
        assertTrue("${source.title.calls}", source.title.calls.get() in 2..3)
        assertEquals(1, source.title.most.get())
    }

    @Test
    fun `a shared call outlives whoever started it, but not everybody`() = runBlocking {
        val calls = KeyedCalls()
        val started = CompletableDeferred<Unit>()
        val finish = CompletableDeferred<String>()
        val first = launch { calls.shared<String>("k") { started.complete(Unit); finish.await() } }
        started.await()
        val second = async { calls.shared("k") { "not used" } }
        delay(50)
        first.cancel()
        finish.complete("shared")
        assertEquals("shared", second.await())
        assertEquals("new", calls.shared("k") { "new" })

        val cancelled = CompletableDeferred<Unit>()
        val alone = launch { calls.shared<String>("k") { try { delay(60_000); "" } finally { cancelled.complete(Unit) } } }
        delay(50)
        alone.cancel()
        withTimeout(5_000) { cancelled.await() }
        assertThrows(IllegalStateException::class.java) { runBlocking { calls.shared<String>("k") { error("fails") } } }
        assertEquals("again", calls.shared("k") { "again" })
    }

    @Test
    fun `a slow host does not hold up the images of others`() = runBlocking {
        val limits = ImageLimits(perHost = 2, total = 4)
        val gauge = Gauge()
        val never = CompletableDeferred<Unit>()
        val slow = List(10) { launch { limits.request("https://slow.example/$it.jpg") { gauge.measure(0) {}; never.await() } } }
        withTimeout(5_000) { List(10) { async { limits.request("https://fast.example/$it.jpg") { delay(5) } } }.awaitAll() }
        assertEquals(2, gauge.calls.get())
        slow.forEach { it.cancel() }
    }

    @Test
    fun `images of a host in a cooldown fail at once, also those in the queue`() = runBlocking {
        val guard = HostGuard()
        val limits = ImageLimits(perHost = 1, total = 1, guard = guard)
        val started = CompletableDeferred<Unit>()
        val finish = CompletableDeferred<Unit>()
        val first = async { limits.request("https://site.example/1.jpg") { started.complete(Unit); finish.await() } }
        started.await()
        val queued = async { runCatching { limits.request("https://site.example/2.jpg") { error("sent") } }.exceptionOrNull() }
        delay(50)
        val now = System.currentTimeMillis()
        val file = File.createTempFile("cooldowns", ".json")
        file.writeText("""[{"host":"site.example","since":$now,"until":${now + 600_000},"reason":"challenge","strikes":1}]""")
        guard.persistTo(file)
        assertThrows(HostCooldownException::class.java) {
            runBlocking { withTimeout(1_000) { limits.request("https://www.site.example/3.jpg") { error("sent") } } }
        }
        finish.complete(Unit)
        first.await()
        assertTrue(queued.await() is HostCooldownException)
        guard.reset(null)
    }

    @Test
    fun `time in the queue does not count for the timeout of an image`() = runBlocking {
        val limits = ImageLimits(perHost = 1, total = 1, timeoutMs = 400)
        // The last one waits for longer than the timeout.
        List(6) { async { limits.request("https://slow.example/$it.jpg") { delay(150) } } }.awaitAll()
        val error = assertThrows(ApkExtensionException::class.java) {
            runBlocking { limits.request("https://slow.example/") { Thread.sleep(2_000) } } // Cannot be cancelled.
        }
        assertEquals("La extensión tardó demasiado en responder", error.message)
    }
}
