package com.ishiroart.kaniyomi.installer.extensions

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.Cache
import okhttp3.Dns
import okhttp3.Headers
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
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
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import java.util.concurrent.atomic.AtomicInteger

private const val MINUTE = 60_000L

/** A clock for waits. By itself nobody waits: each sleep moves it. With [manual], only [advance] does. */
private class FakeTicks(private val manual: Boolean = false) {
    private var time = 0L

    @Synchronized
    fun now() = time

    @Synchronized
    fun sleep(ms: Long) {
        if (!manual) time += ms
        val until = time + if (manual) ms else 0
        while (time < until) (this as Object).wait()
    }

    /** Until everybody waits for the clock, or has nothing left to do. */
    fun settle() = Thread.sleep(150)

    @Synchronized
    fun advance(ms: Long) {
        time += ms
        (this as Object).notifyAll()
    }
}

/** Real OkHttp calls to a local server that the guard sees as a site on the internet. */
class HostGuardTest {
    @get:Rule
    val folder = TemporaryFolder()

    private val start = 1_800_000_000_000L

    @Volatile
    private var time = start
    private val server = MockWebServer()
    private val ticks = FakeTicks()
    private var guard = guard(ticks)

    private fun guard(ticks: FakeTicks) = HostGuard(now = { time }, ticks = ticks::now, sleep = ticks::sleep)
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
            response(403, "Server" to "cloudflare", "Content-Type" to "text/html; charset=UTF-8", body = "<title>Attention Required!</title>"),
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
        // OkHttp would repeat this one at once.
        answer(503, "Server" to "cloudflare", "Retry-After" to "0")
        assertEquals(time + 5_000, refused().until)
        assertEquals(cases.size + 1, server.requestCount)
        guard.reset(host)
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
        get().close() // Nothing learned: the next one is the trial too.
        assertEquals(emptyList<HostCooldown>(), guard.cooldowns())
        answer(429)
        assertEquals(2, refused().strikes)
        assertEquals(3, server.requestCount)
        refused()

        guard.grantTrial(host)
        guard.requireAvailable("http://$host/")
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
        val client = client(guard).cache(Cache(folder.newFolder(), 1L shl 20)).build()
        answer(200, "Cache-Control" to "max-age=3600", body = "x")
        repeat(20) { get("/cached", client = client).use { it.body.string() } }
        assertEquals(0L, ticks.now())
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
        repeat(12) { get("/$it.jpg").close() }
        assertEquals(0L, ticks.now())
        repeat(9) { get("/page").close() }
        assertEquals(2_000L, ticks.now())
    }

    @Test
    fun `few requests at once reach a host, and those waiting stop with the cooldown`() {
        val now = AtomicInteger()
        val most = AtomicInteger()
        val full = CountDownLatch(3)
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
        assertEquals(3, most.get())
        assertEquals(3, server.requestCount)
        assertEquals(1, guard.cooldowns().single().strikes)
    }

    @Test
    fun `an interceptor of the extension can send requests to the same host`() {
        server.dispatcher = object : mockwebserver3.Dispatcher() {
            override fun dispatch(request: mockwebserver3.RecordedRequest) = response(200)
        }
        val inner = client(guard).build()
        val outer = client(guard).addNetworkInterceptor { chain ->
            get("/token", client = inner).close()
            chain.proceed(chain.request())
        }.callTimeout(5, TimeUnit.SECONDS).build()
        get(client = outer).use { assertEquals(200, it.code) }
        // Also when the outer one is the trial, which nobody else may join.
        guard.persistTo(File(folder.root, "cooldowns.json").apply { writeText(savedCooldown(until = time - 1)) })
        get(client = outer).use { assertEquals(200, it.code) }
    }

    private fun savedCooldown(until: Long, reason: String = "rate_limited", strikes: Int = 1) =
        """[{"host":"$host","since":${until - 10 * MINUTE},"until":$until,"reason":"$reason","strikes":$strikes}]"""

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
            "http://api.mangadex.org:8080/" to "mangadex.org",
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

        fun restart() = guard(FakeTicks()).also { it.persistTo(file) }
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

    @Test
    fun `nobody is told when to come back to a site that asks for a verification`() {
        answer(403, "cf-mitigated" to "challenge")
        val error = assertThrows(HostCooldownException::class.java) { get() }
        assertEquals("$host está protegido por su web con una comprobación anti-bots, que Kaniyomi no intenta saltarse", error.message)
    }

    // ── The rules every runtime shares ──────────────────────────────────────

    private val vectors by lazy { Json.parseToJsonElement(File("../../../tests/host-guard-vectors.json").readText()).jsonObject }

    private fun JsonObject.text(key: String) = get(key)?.jsonPrimitive?.contentOrNull
    private fun JsonObject.number(key: String) = get(key)?.jsonPrimitive?.longOrNull
    private fun JsonObject.rows(key: String) = getValue(key).jsonArray.map { it.jsonObject }
    private val JsonObject.traffic get() = if (text("class") == "image") Traffic.IMAGE else Traffic.DOCUMENT
    private val JsonObject.path get() = if (traffic == Traffic.IMAGE) "/1.jpg" else "/a"

    /** `{unix+N}` and `{date+N}` are N seconds from now. */
    private fun JsonObject.headers(): Array<Pair<String, String>> = get("headers")?.jsonObject.orEmpty().map { (name, json) ->
        val value = json.jsonPrimitive.content
        val (kind, seconds) = Regex("""\{(unix|date)\+(\d+)\}""").matchEntire(value)?.destructured ?: return@map name to value
        val at = Instant.ofEpochMilli(time).plusSeconds(seconds.toLong())
        name to if (kind == "unix") "${at.epochSecond}" else DateTimeFormatter.RFC_1123_DATE_TIME.format(at.atZone(ZoneOffset.UTC))
    }.toTypedArray()

    @Test
    fun `the limits are those of every runtime`() {
        fun window(max: Int, span: Long) = buildJsonObject { put("max", max); put("span", span) }
        fun list(values: List<Long>) = JsonArray(values.map(::JsonPrimitive))
        val own = buildJsonObject {
            put("minCooldown", GuardLimits.MIN_COOLDOWN)
            put("maxCooldown", GuardLimits.MAX_COOLDOWN)
            put("strikeMemory", GuardLimits.STRIKE_MEMORY)
            put("persistOver", GuardLimits.PERSIST_OVER)
            put("backoff", list(GuardLimits.BACKOFF))
            put("challenge", list(GuardLimits.CHALLENGE))
            put("blocked", list(GuardLimits.BLOCKED))
            put("softStrikes", GuardLimits.SOFT_STRIKES)
            put("softWindow", GuardLimits.SOFT_WINDOW)
            put("bodyPrefix", GuardLimits.BODY_PREFIX)
            put("documentsAtOnce", GuardLimits.DOCUMENTS_AT_ONCE)
            put("imagesAtOnce", GuardLimits.IMAGES_AT_ONCE)
            put("requests", window(GuardLimits.REQUESTS, GuardLimits.REQUESTS_SPAN))
            put("atHome", window(GuardLimits.AT_HOME, GuardLimits.AT_HOME_SPAN))
            put("slowGaps", list(GuardLimits.SLOW_GAPS))
            put("imageSpeed", GuardLimits.IMAGE_SPEED)
            put("recoverAfter", GuardLimits.RECOVER_AFTER)
        }
        // As text: 5 and 5L are the same number.
        fun JsonObject.sorted() = toSortedMap().toString()
        assertEquals(vectors.getValue("limits").jsonObject.sorted(), own.sorted())
    }

    @Test
    fun `answers mean the same in every runtime`() {
        for (row in vectors.rows("answers")) {
            val response = Response.Builder()
                .request(Request.Builder().url("https://site.example${row.path}").build())
                .protocol(Protocol.HTTP_1_1).message("").code(row.number("status")!!.toInt())
                .headers(Headers.headersOf(*row.headers().flatMap { it.toList() }.toTypedArray()))
                .body(row.text("body").orEmpty().toResponseBody())
                .build()
            fun reason(id: String?) = CooldownReason.entries.single { it.id == id }
            val expected = when (val kind = row.text("is")) {
                "open" -> HostGuard.Verdict.Open
                "neutral" -> HostGuard.Verdict.Neutral
                "suspicious" -> HostGuard.Verdict.Suspicious(reason(row.text("reason")))
                else -> HostGuard.Verdict.Block(reason(kind), row.number("wait"))
            }
            assertEquals(row.text("name"), expected, guard.classify(row.traffic, response))
        }
    }

    @Test
    fun `a host that warns goes through the same steps in every runtime`() {
        for (timeline in vectors.rows("timelines")) {
            guard = guard(ticks)
            val client = client().build()
            for ((index, step) in timeline.rows("steps").withIndex()) {
                val at = "${timeline.text("name")}, step $index"
                time += step.number("after") ?: 0
                when (step.text("do")) {
                    "trial" -> guard.grantTrial(null)
                    "reset" -> guard.reset(null)
                }
                repeat(step.number("times")?.toInt() ?: 1) {
                    answer(step.number("status")!!.toInt(), *step.headers())
                    val cooldown = try {
                        get(step.path, client = client).close()
                        null
                    } catch (e: HostCooldownException) {
                        e.cooldown
                    }
                    assertEquals(at, step.number("pause") to step.number("strikes"), cooldown?.let { it.until - time } to cooldown?.strikes?.toLong())
                }
                assertEquals(at, step.number("slow")!!.toInt(), guard.slowness(host))
            }
        }
    }

    @Test
    fun `after a pause one goes first and the others follow at the pace of the host`() {
        for (row in vectors.rows("paces")) {
            val ticks = FakeTicks(manual = true)
            guard = guard(ticks)
            val client = client().build()
            val arrived = LinkedBlockingQueue<Long>()
            val answer = CompletableFuture<MockResponse>()
            server.dispatcher = object : mockwebserver3.Dispatcher() {
                override fun dispatch(request: mockwebserver3.RecordedRequest): MockResponse {
                    if (request.url.encodedPath.startsWith("/first")) return response(429, "Retry-After" to "60")
                    arrived.add(ticks.now())
                    return answer.get(10, TimeUnit.SECONDS)
                }
            }
            repeat(row.number("warnings")!!.toInt()) {
                assertThrows(HostCooldownException::class.java) { get("/first${row.path}", client = client) }
                time += MINUTE
                ticks.advance(MINUTE)
            }
            val begin = ticks.now()
            val starts = row.getValue("starts").jsonArray.map { it.jsonPrimitive.long }
            val calls = List(starts.size + 1) { CompletableFuture.runAsync { get(row.path, client = client).close() } }
            assertEquals(begin, arrived.poll(10, TimeUnit.SECONDS))
            // The trial has not answered, so nobody else goes.
            assertNull("$row", arrived.poll(100, TimeUnit.MILLISECONDS))
            answer.complete(response(200))
            ticks.settle()
            for (start in starts) {
                ticks.advance(begin + start - 1 - ticks.now())
                assertNull("$row, before $start", arrived.poll(60, TimeUnit.MILLISECONDS))
                ticks.advance(1)
                assertEquals("$row", begin + start, arrived.poll(10, TimeUnit.SECONDS))
            }
            for (call in calls) call.get(10, TimeUnit.SECONDS)
        }
    }

    @Test
    fun `a host without warnings keeps its pace, and a video always`() {
        server.dispatcher = object : mockwebserver3.Dispatcher() {
            override fun dispatch(request: mockwebserver3.RecordedRequest) = response(if (request.url.encodedPath == "/bad") 429 else 200)
        }
        refused("/bad", "other.example")
        repeat(4) { get("/page").close() }
        repeat(50) { get("/$it.jpg").close() }
        assertEquals(0L, ticks.now())
        assertEquals(1, guard.slowness("other.example:${server.port}"))

        time += MINUTE
        repeat(5) { get("/$it.ts", "other.example").close() }
        assertEquals(0L, ticks.now())
    }

    @Test
    fun `chapters of MangaDex have their own budget, which does not stop the rest`() {
        server.dispatcher = object : mockwebserver3.Dispatcher() {
            override fun dispatch(request: mockwebserver3.RecordedRequest) = response(200)
        }
        val ticks = FakeTicks(manual = true)
        guard = guard(ticks)
        val client = client().build()
        fun ask(path: String) = CompletableFuture.runAsync { get(path, "api.mangadex.org", client).close() }
        repeat(30) {
            if (it % 4 == 0) ticks.advance(1_000)
            ask("/at-home/server/$it").get(10, TimeUnit.SECONDS)
        }
        val first = 1_000L
        ticks.advance(1_000)
        val waiting = ask("/at-home/server/30")
        ask("/manga").get(10, TimeUnit.SECONDS)
        ticks.advance(first + MINUTE - 1 - ticks.now())
        assertThrows(TimeoutException::class.java) { waiting.get(300, TimeUnit.MILLISECONDS) }
        ticks.advance(1)
        waiting.get(10, TimeUnit.SECONDS)
    }

    @Test
    fun `a redirect inside a host does not count as a good answer`() {
        for (strikes in 1..2) {
            answer(302, "Location" to "/es/")
            answer(403, "cf-mitigated" to "challenge")
            val cooldown = refused()
            assertEquals(strikes, cooldown.strikes)
            time = cooldown.until
        }
    }

    @Test
    fun `a cooldown read from the disk also slows the host down`() {
        val file = File(folder.root, "cooldowns.json")
        for ((reason, slow) in listOf("rate_limited" to 4, "challenge" to 0)) {
            file.writeText(savedCooldown(time + MINUTE, reason, strikes = 9))
            assertEquals(slow, guard(FakeTicks()).also { it.persistTo(file) }.slowness(host))
        }
    }
}
