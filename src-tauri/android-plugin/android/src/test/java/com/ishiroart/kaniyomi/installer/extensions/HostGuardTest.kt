package com.ishiroart.kaniyomi.installer.extensions

import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.Cache
import okhttp3.Dns
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okio.Buffer
import okio.GzipSink
import okio.buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

private const val MINUTE = 60_000L

/** Real OkHttp calls to a local server that the guard sees as a site on the internet. */
class HostGuardTest {
    @get:Rule
    val folder = TemporaryFolder()

    private val start = 1_800_000_000_000L

    @Volatile
    private var time = start
    private val server = MockWebServer()
    private var guard = HostGuard(now = { time }, maxPerSecond = 1000)
    private val host get() = "site.example:${server.port}"

    @Before
    fun startServer() = server.start()

    @After
    fun stopServer() = server.close()

    private fun client(guard: HostGuard = this.guard): OkHttpClient.Builder = OkHttpClient.Builder()
        .dns(object : Dns {
            override fun lookup(hostname: String) = listOf(InetAddress.getLoopbackAddress())
        })
        .addInterceptor(HostGuardPrecheckInterceptor(guard))
        .addNetworkInterceptor(HostGuardNetworkInterceptor(guard))

    private val defaultClient by lazy { client().build() }

    private fun answer(code: Int, vararg headers: Pair<String, String>, body: String = "") = server.enqueue(response(code, *headers, body = body))

    private fun response(code: Int, vararg headers: Pair<String, String>, body: String = "") =
        MockResponse.Builder().code(code).body(body).apply { headers.forEach { (name, value) -> addHeader(name, value) } }.build()

    private fun get(path: String = "/", name: String = "site.example", client: OkHttpClient = defaultClient): Response =
        client.newCall(Request.Builder().url("http://$name:${server.port}$path").build()).execute()

    private fun refused(path: String = "/", name: String = "site.example"): HostCooldown =
        assertThrows(HostCooldownException::class.java) { get(path, name) }.cooldown

    private fun assertPasses(code: Int, path: String = "/") {
        get(path).use { assertEquals(code, it.code) }
        assertEquals(emptyList<HostCooldown>(), guard.cooldowns())
    }

    @Test
    fun `429 waits for what Retry-After says, in seconds or as a date`() {
        answer(429, "Retry-After" to "120")
        val cooldown = refused()
        assertEquals(HostCooldown(host, time + 2 * MINUTE, CooldownReason.RATE_LIMITED, 1, 429, cooldown.message), cooldown)
        assertEquals(listOf(cooldown), guard.cooldowns())
        // Not sent, whatever the path or the www.
        assertEquals(cooldown, refused("/other", "www.site.example"))
        assertEquals(1, server.requestCount)

        time += 2 * MINUTE
        assertEquals(emptyList<HostCooldown>(), guard.cooldowns())
        val date = DateTimeFormatter.RFC_1123_DATE_TIME.format(Instant.ofEpochMilli(time + 10 * MINUTE).atZone(ZoneOffset.UTC))
        answer(429, "Retry-After" to date)
        assertEquals(time + 10 * MINUTE, refused().until)
        assertEquals(2, server.requestCount)
    }

    @Test
    fun `Retry-After is kept within limits, and a timestamp is understood`() {
        for ((headers, wait) in listOf(
            ("Retry-After" to "0") to 5_000L,
            ("Retry-After" to "999999") to 360 * MINUTE,
            ("Retry-After" to "99999999999999999999999") to 360 * MINUTE,
            ("Retry-After" to "Wed, 21 Oct 2015 07:28:00 GMT") to 5_000L,
            ("Retry-After" to "soon") to 1 * MINUTE,
            ("X-RateLimit-Retry-After" to "${time / 1000 + 90}") to 90_000L,
        )) {
            answer(429, headers)
            assertEquals("$headers", time + wait, refused().until)
            guard.reset(null)
        }
    }

    @Test
    fun `without Retry-After each 429 in a row waits longer, until an answer is good`() {
        for ((strike, minutes) in listOf(1, 2, 5, 15, 30, 30).withIndex()) {
            answer(429)
            val cooldown = refused()
            assertEquals(strike + 1, cooldown.strikes)
            assertEquals(time + minutes * MINUTE, cooldown.until)
            time = cooldown.until
        }
        answer(200)
        assertPasses(200)
        answer(429)
        assertEquals(1, refused().strikes)
    }

    @Test
    fun `challenges start a cooldown and are never retried`() {
        val cases = listOf(
            response(403, "cf-mitigated" to "challenge", "Server" to "cloudflare", "Content-Type" to "text/html", body = "Just a moment..."),
            response(503, "cf-mitigated" to "challenge"),
            response(403, "Server" to "cloudflare", "Content-Type" to "text/html; charset=UTF-8"),
            // OkHttp would repeat this one at once.
            response(503, "Server" to "cloudflare", "Retry-After" to "0"),
            response(302, "Location" to "/edge/challenge?to=x"),
        )
        for ((sent, case) in cases.withIndex()) {
            server.enqueue(case)
            val cooldown = refused()
            assertEquals(CooldownReason.CHALLENGE, cooldown.reason)
            assertEquals(time + 10 * MINUTE, cooldown.until)
            assertEquals(sent + 1, server.requestCount)
            guard.reset(host)
        }
        for (minutes in listOf(10, 20, 40, 80, 120, 120)) {
            server.enqueue(cases[0])
            assertEquals(time + minutes * MINUTE, refused().until)
            time += minutes * MINUTE
        }
    }

    @Test
    fun `a ban by Cloudflare is recognized, also when compressed`() {
        val page = """<!DOCTYPE html><title>Access denied</title><h1><span class="cf-error-type">Error</span>
            <span class="cf-error-code">1006</span></h1>"""
        val gzip = Buffer().also { out -> GzipSink(out).buffer().use { it.writeUtf8(page) } }
        val html = arrayOf("Server" to "cloudflare", "Content-Type" to "text/html")
        server.enqueue(response(403, *html, body = page))
        assertEquals(CooldownReason.BLOCKED, refused().reason)
        time += 30 * MINUTE
        server.enqueue(response(403, *html, "Content-Encoding" to "gzip").newBuilder().body(gzip).build())
        assertEquals(time + 60 * MINUTE, refused().until)
        guard.reset(null)
        answer(403, body = "error code: 1020")
        assertEquals(CooldownReason.BLOCKED, refused().reason)
    }

    @Test
    fun `errors of the site itself never start a cooldown`() {
        for (code in listOf(404, 500, 502, 504)) {
            answer(code, "Server" to "cloudflare", "Content-Type" to "text/html")
            assertPasses(code)
        }
        answer(403, body = "Necesitas una cuenta. Error 1234")
        get().use { assertEquals("Necesitas una cuenta. Error 1234", it.body.string()) } // Peeking does not consume it.
        answer(403, "Server" to "cloudflare", "Content-Type" to "application/json", body = "{}")
        assertPasses(403)
    }

    @Test
    fun `a forbidden image does not start a cooldown unless it is a Cloudflare page`() {
        answer(403)
        assertPasses(403, "/1.jpg")
        answer(403, "Server" to "cloudflare")
        assertPasses(403, "/1.webp?x=1")
        answer(403, "Server" to "cloudflare", "Content-Type" to "text/html", body = "<b>Error</b> <i>1011</i> Hotlinking")
        assertPasses(403, "/1.png")
        answer(403, "Server" to "cloudflare", "cf-mitigated" to "challenge")
        assertEquals(CooldownReason.CHALLENGE, refused("/1.jpg").reason)
    }

    @Test
    fun `losing the connection says nothing about the site`() {
        val closed = MockWebServer().apply { start() }
        val port = closed.port
        closed.close()
        repeat(5) {
            val error = assertThrows(IOException::class.java) {
                defaultClient.newCall(Request.Builder().url("http://site.example:$port/").build()).execute()
            }
            assertTrue("$error", error !is HostCooldownException)
        }
        assertEquals(emptyList<HostCooldown>(), guard.cooldowns())
    }

    @Test
    fun `answers to requests sent before the cooldown neither end it nor make it longer`() {
        val arrived = CountDownLatch(2)
        val finish = CountDownLatch(1)
        server.dispatcher = object : mockwebserver3.Dispatcher() {
            override fun dispatch(request: mockwebserver3.RecordedRequest): MockResponse {
                if (request.url.encodedPath == "/now") return response(429)
                arrived.countDown()
                finish.await(10, TimeUnit.SECONDS)
                return response(if (request.url.encodedPath == "/good") 200 else 429)
            }
        }
        val good = CompletableFuture.supplyAsync { get("/good").use { it.code } }
        val bad = CompletableFuture.supplyAsync { runCatching { get("/bad") }.exceptionOrNull() }
        assertTrue(arrived.await(10, TimeUnit.SECONDS))
        val cooldown = refused("/now")
        finish.countDown()
        assertEquals(200, good.get(10, TimeUnit.SECONDS))
        assertEquals(cooldown, (bad.get(10, TimeUnit.SECONDS) as HostCooldownException).cooldown)
        assertEquals(listOf(cooldown), guard.cooldowns())
    }

    @Test
    fun `a trial lets one request through, and its answer decides`() {
        answer(429)
        refused()
        guard.grantTrial("www.SITE.example:${server.port}")
        answer(500)
        get().close()
        assertEquals(1, refused().strikes) // Used up, and nothing learned.

        guard.grantTrial(null)
        answer(429)
        assertEquals(2, refused().strikes)
        assertEquals(3, server.requestCount)
        refused()

        guard.grantTrial(host)
        guard.requireAvailable("http://$host/") // Asking does not use it.
        answer(200)
        assertPasses(200)
        assertEquals(4, server.requestCount)
    }

    @Test
    fun `reset forgets the cooldown and its strikes`() {
        answer(429)
        refused()
        time += MINUTE
        answer(429)
        assertEquals(2, refused().strikes)
        assertThrows(HostCooldownException::class.java) { guard.requireAvailable("http://$host/a.jpg") }
        guard.reset(host)
        guard.requireAvailable("http://$host/a.jpg")
        answer(429)
        assertEquals(1, refused().strikes)
    }

    @Test
    fun `what is in the cache uses neither the rate nor the trial`() {
        val guard = HostGuard(now = { time }, maxPerSecond = 1)
        val client = client(guard).cache(Cache(folder.newFolder(), 1L shl 20)).build()
        answer(200, "Cache-Control" to "max-age=3600", body = "x")
        val begin = System.nanoTime()
        repeat(20) { get("/cached", client = client).use { it.body.string() } }
        assertTrue(System.nanoTime() - begin < TimeUnit.SECONDS.toNanos(1))
        assertEquals(1, server.requestCount)

        answer(429)
        assertThrows(HostCooldownException::class.java) { get("/other", client = client) }
        guard.grantTrial(null)
        get("/cached", client = client).use { it.body.string() }
        answer(200)
        get("/other", client = client).use { assertEquals(200, it.code) }
    }

    @Test
    fun `requests are paced, except for images`() {
        server.dispatcher = object : mockwebserver3.Dispatcher() {
            override fun dispatch(request: mockwebserver3.RecordedRequest) = response(200)
        }
        val client = client(HostGuard(maxPerSecond = 4)).build()
        fun seconds(count: Int, path: String): Double {
            val begin = System.nanoTime()
            repeat(count) { get(path, client = client).close() }
            return (System.nanoTime() - begin) / 1e9
        }
        assertTrue(seconds(12, "/1.jpg") < 0.9)
        val paced = seconds(9, "/page")
        assertTrue("$paced", paced in 2.0..3.5)
    }

    @Test
    fun `few requests at once reach a host, and those waiting stop with the cooldown`() {
        val now = AtomicInteger()
        val most = AtomicInteger()
        val full = CountDownLatch(5)
        val finish = CountDownLatch(1)
        server.dispatcher = object : mockwebserver3.Dispatcher() {
            override fun dispatch(request: mockwebserver3.RecordedRequest): MockResponse {
                most.accumulateAndGet(now.incrementAndGet(), ::maxOf)
                full.countDown()
                finish.await(10, TimeUnit.SECONDS)
                now.decrementAndGet()
                return response(429)
            }
        }
        // Blocking calls, which OkHttp itself does not limit.
        val errors = List(20) { CompletableFuture<Throwable?>().also { f -> Thread { f.complete(runCatching { get() }.exceptionOrNull()) }.start() } }
        assertTrue(full.await(10, TimeUnit.SECONDS))
        Thread.sleep(200)
        finish.countDown()
        for (error in errors) assertTrue(error.get(10, TimeUnit.SECONDS) is HostCooldownException)
        assertEquals(5, most.get())
        assertEquals(5, server.requestCount)
        assertEquals(1, guard.cooldowns().single().strikes)
    }

    @Test
    fun `an interceptor of the extension can send requests to the same host`() {
        server.dispatcher = object : mockwebserver3.Dispatcher() {
            override fun dispatch(request: mockwebserver3.RecordedRequest) = response(200)
        }
        val guard = HostGuard(maxConcurrent = 1, maxPerSecond = 1000)
        val inner = client(guard).build()
        val outer = client(guard).addNetworkInterceptor { chain ->
            get("/token", client = inner).close()
            chain.proceed(chain.request())
        }.callTimeout(5, TimeUnit.SECONDS).build()
        get(client = outer).use { assertEquals(200, it.code) }
    }

    @Test
    fun `the user's own network is never limited`() {
        repeat(3) { answer(429) }
        repeat(3) { get(name = "localhost").use { assertEquals(429, it.code) } }
        assertEquals(emptyList<HostCooldown>(), guard.cooldowns())
        for (url in listOf(
            "http://localhost/", "http://127.0.0.1:8080/", "http://[::1]/", "http://10.1.2.3/", "http://172.16.0.1/",
            "http://192.168.1.5:4567/", "http://[fd00::1]/", "http://nas/", "http://nas.local/",
        )) {
            assertNull(url, HostGuard.keyOf(url.toHttpUrl()))
        }
    }

    @Test
    fun `hosts are normalized`() {
        for ((url, key) in mapOf(
            "https://WWW.Site.example/a" to "site.example",
            "https://site.example:8443/" to "site.example:8443",
            "http://site.example:443/" to "site.example:443",
            "https://api.mangadex.org/manga" to "mangadex.org",
            "https://uploads.mangadex.org/covers" to "mangadex.org",
            "https://notmangadex.org/" to "notmangadex.org",
            "https://172.32.0.1/" to "172.32.0.1",
            "https://8.8.8.8/" to "8.8.8.8",
        )) {
            assertEquals(key, HostGuard.keyOf(url.toHttpUrl()))
        }
    }

    @Test
    fun `long cooldowns survive a restart, whatever happens to the clock`() {
        val file = File(folder.root, "cooldowns.json")
        guard.persistTo(file)
        answer(429, "Retry-After" to "30")
        refused()
        assertTrue(!file.exists())
        time += MINUTE
        answer(429, "Retry-After" to "600")
        val saved = refused()

        fun restart() = HostGuard(now = { time }).also { it.persistTo(file) }
        time += MINUTE
        assertEquals(listOf(saved), restart().cooldowns())
        time -= 100 * 24 * 60 * MINUTE
        assertEquals(time + 10 * MINUTE, restart().cooldowns().single().until)
        assertEquals(time + 10 * MINUTE, guard.cooldowns().single().until)
        file.writeText(file.readText().replace("${saved.until}", "${Long.MAX_VALUE / 2}"))
        assertTrue(restart().cooldowns().single().until <= time + 360 * MINUTE)
        guard.reset(null)
        assertTrue(!file.exists())
        file.writeText("[{")
        assertEquals(emptyList<HostCooldown>(), restart().cooldowns())
    }

    @Test
    fun `the error tells the app which host and until when`() {
        answer(429, "Retry-After" to "90")
        val error = assertThrows(HostCooldownException::class.java) { get() }
        assertEquals(
            "[cooldown host=$host until=${start + 90_000} reason=rate_limited] " +
                "$host ha recibido demasiadas peticiones y pide esperar. Vuelve a intentarlo en 2 min",
            describeExtensionError(RuntimeException("wrapped", IOException(error.message, error))),
        )
    }
}
