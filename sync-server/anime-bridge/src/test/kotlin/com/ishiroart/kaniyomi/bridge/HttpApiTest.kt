package com.ishiroart.kaniyomi.bridge

import com.sun.net.httpserver.HttpServer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.jupiter.api.io.TempDir
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.URI
import java.net.URLEncoder
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.nio.file.Path
import javax.crypto.Cipher
import javax.crypto.spec.SecretKeySpec
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

/** Drives the whole bridge over HTTP, with real APKs and a fake site. */
class HttpApiTest {
    @TempDir
    lateinit var data: Path

    private val local = InetSocketAddress(InetAddress.getLoopbackAddress(), 0)
    private val http = HttpClient.newHttpClient()
    private val apks = HashMap<String, ByteArray>()
    private val site = HttpServer.create(local, 0)
    private lateinit var api: HttpApi

    @BeforeTest
    fun start() {
        site.createContext("/") { exchange ->
            val uri = exchange.requestURI
            val body: ByteArray? = when {
                exchange.requestHeaders.getFirst("Referer") == null -> null
                uri.path == "/popular" -> """
                    <a class=anime href="/anime/1" data-cover="/1.jpg">Serie Uno</a>
                    <a class=anime href="/anime/1" data-cover="/1.jpg">Repetida</a>
                    ${if (uri.query == "page=1") "<a class=next>" else ""}
                """.toByteArray()
                uri.path == "/search" -> """<a class=anime href="/anime/9">${uri.query}</a>""".toByteArray()
                uri.path == "/anime/1" -> """{"synopsis": "Había una vez"}""".toByteArray()
                uri.path == "/anime/1/episodes" ->
                    """[{"path": "/ep/2", "title": "Serie Uno Episodio 2"}, {"path": "/ep/404", "title": "x"}]""".toByteArray()
                uri.path == "/ep/2" -> {
                    val cipher = Cipher.getInstance("AES/ECB/PKCS5Padding")
                    cipher.init(Cipher.ENCRYPT_MODE, SecretKeySpec("0123456789abcdef".toByteArray(), "AES"))
                    java.util.Base64.getEncoder().encode(cipher.doFinal("https://cdn.example/v/master.m3u8".toByteArray()))
                }
                else -> null
            }
            exchange.sendResponseHeaders(if (body == null) 404 else 200, body?.size?.toLong() ?: -1)
            body?.let(exchange.responseBody::write)
            exchange.close()
        }
        site.start()
        System.setProperty("fixture.port", "${site.address.port}")
        startBridge()
    }

    private fun startBridge(
        signers: Set<String> = setOf(TestApk.fingerprint("author"), TestApk.fingerprint("impostor")),
        maxBytes: Long = 64L shl 20,
    ) {
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            val apk = apks[request.url.pathSegments.last()]
            Response.Builder()
                .request(request)
                .protocol(Protocol.HTTP_1_1)
                .code(if (apk == null) 404 else 200)
                .message(if (apk == null) "Not Found" else "OK")
                .body((apk ?: byteArrayOf()).toResponseBody())
                .build()
        }.build()
        val downloader = ApkDownloader(maxBytes, client) { arrayOf(InetAddress.getByName("192.0.2.1")) }
        api = HttpApi(AnimeBridge(data, signers, downloader), local).also { it.start() }
    }

    @AfterTest
    fun stop() {
        api.stop()
        site.stop(0)
    }

    private fun call(method: String, path: String, body: JsonElement? = null): Pair<Int, JsonElement> {
        val request = HttpRequest.newBuilder(URI("http://${local.hostString}:${api.port}$path"))
            .method(method, body?.let { HttpRequest.BodyPublishers.ofString("$it") } ?: HttpRequest.BodyPublishers.noBody())
            .build()
        val response = http.send(request, HttpResponse.BodyHandlers.ofString())
        return response.statusCode() to Json.parseToJsonElement(response.body())
    }

    private fun ok(method: String, path: String, body: JsonElement? = null): JsonElement =
        call(method, path, body).let { (status, json) -> assertEquals(200, status, "$method $path: $json"); json }

    private fun assertError(status: Int, message: String, response: Pair<Int, JsonElement>) {
        assertEquals(status, response.first, "${response.second}")
        assertEquals(false, response.second.jsonObject.getValue("ok").jsonPrimitive.boolean)
        val error = response.second.text("error")!!
        assertTrue(message in error, error)
    }

    private fun JsonElement.text(key: String): String? = (jsonObject[key] as JsonPrimitive?)?.content

    private fun install(apk: ByteArray, pkg: String = TestApk.PKG): Pair<Int, JsonElement> {
        apks["test.apk"] = apk
        val body = buildJsonObject {
            put("apkUrl", "https://apk.example/test.apk")
            put("pkg", pkg)
            put("iconUrl", "https://icons.example/1.png")
        }
        return call("POST", "/api/extensions/install", body)
    }

    private fun url(url: String) = JsonObject(mapOf("url" to JsonPrimitive(url)))

    /** Id of the Spanish source, as the client would put it in a path. */
    private fun sourcePath(): String {
        val source = ok("GET", "/api/sources").jsonArray.first { it.text("lang") == "es" }
        return "/api/sources/" + URLEncoder.encode(source.text("id")!!, Charsets.UTF_8)
    }

    @Test
    fun `an APK is installed, used, kept across restarts and uninstalled`() {
        val health = ok("GET", "/api/health")
        assertEquals("""{"ok":true,"service":"kaniyomi-anime-bridge","version":"0.1.0","sourceCount":0}""", "$health")
        assertEquals("[]", "${ok("GET", "/api/extensions")}")

        val (status, installed) = install(TestApk.build())
        assertEquals(200, status, "$installed")
        assertEquals(TestApk.PKG, installed.text("pkg"))
        val sources = installed.jsonObject.getValue("sources").jsonArray
        assertEquals(2, sources.size)
        with(sources.first()) {
            assertTrue(Regex("""aniyomi-bridge::\d+""").matches(text("id")!!))
            assertEquals("Fixture", text("name"))
            assertEquals("anime", text("type"))
            assertEquals("es", text("lang"))
            assertEquals("16.1", text("version"))
            assertEquals("apk", text("sourceOrigin"))
            assertEquals(TestApk.PKG, text("apkPkg"))
            assertEquals("true", text("supportsLatest"))
            assertEquals("true", text("nsfw"))
        }
        assertEquals(sources, ok("GET", "/api/sources"))

        val popular = ok("GET", "${sourcePath()}/popular").jsonObject
        assertEquals(true, popular.getValue("hasNextPage").jsonPrimitive.boolean)
        val item = popular.getValue("items").jsonArray.single()
        assertEquals("Serie Uno", item.text("title"))
        assertEquals("/anime/1", item.text("url"))
        assertEquals("${item.text("sourceId")}::/anime/1", item.text("id"))
        assertEquals("http://localhost:${site.address.port}/1.jpg", item.text("thumbnailUrl"))
        assertTrue(item.jsonObject.getValue("headers").text("Referer")!!.startsWith("http://localhost"))
        assertEquals("false", ok("GET", "${sourcePath()}/latest?page=2").text("hasNextPage"))

        val found = ok("GET", "${sourcePath()}/search?q=a%20%26+%C3%B1&page=1").jsonObject.getValue("items").jsonArray.single()
        assertEquals("title=a & ñ", found.text("title"))

        // A new process: the source is loaded again, and still knows the title it gave before.
        api.stop()
        startBridge()
        assertEquals(2, ok("GET", "/api/health").jsonObject.getValue("sourceCount").jsonPrimitive.int)
        val details = ok("POST", "${sourcePath()}/details", url("/anime/1"))
        assertEquals("Serie Uno", details.text("title"))
        assertEquals("Estudio Fixture", details.text("author"))
        assertEquals("Había una vez", details.text("description"))
        assertEquals("COMPLETED", details.text("status"))
        assertEquals("""["Acción","Drama"]""", "${details.jsonObject["genres"]}")

        val episode = ok("POST", "${sourcePath()}/episodes", url("/anime/1")).jsonArray.first()
        assertEquals("/ep/2", episode.text("url"))
        assertEquals("/anime/1", episode.text("mediaUrl"))
        assertEquals("2.0", episode.text("number"))

        // Neither the video nor the subtitles that only exist inside the container.
        val video = ok("POST", "${sourcePath()}/videos", url("/ep/2")).jsonArray.single()
        assertEquals("https://cdn.example/v/master.m3u8", video.text("url"))
        assertEquals("1080p", video.text("quality"))
        assertEquals("true", video.text("isHls"))
        assertNull(video.text("server"))
        assertEquals(
            """[{"url":"https://cdn.example/es.vtt","lang":"Español","label":"Español"}]""",
            "${video.jsonObject["subtitles"]}",
        )

        val path = sourcePath()
        assertEquals("""{"ok":true,"pkg":"${TestApk.PKG}"}""", "${ok("DELETE", "/api/extensions/${TestApk.PKG}")}")
        assertEquals("[]", "${ok("GET", "/api/sources")}")
        assertError(404, "no está instalada", call("GET", "$path/popular"))
        assertError(404, "no está instalada", call("DELETE", "/api/extensions/${TestApk.PKG}"))
        assertEquals(emptyList(), data.resolve("extensions").toFile().list()!!.toList())
    }

    @Test
    fun `an update replaces the extension only if it works and has the same author`() {
        assertEquals(200, install(TestApk.build()).first)
        assertError(409, "otro autor", install(TestApk.build(versionName = "16.2", signer = "impostor")))
        assertError(502, "no es compatible", install(TestApk.build(versionName = "16.2", sourceClass = "fixture.Missing")))
        assertError(422, "convertir", install(TestApk.build(versionName = "16.2", dex = ByteArray(500))))
        assertEquals("16.1", ok("GET", "/api/extensions").jsonArray.single().text("version"))
        ok("GET", "${sourcePath()}/popular")

        assertEquals(200, install(TestApk.build(versionName = "16.2")).first)
        assertEquals("16.2", ok("GET", "/api/extensions").jsonArray.single().text("version"))
        ok("GET", "${sourcePath()}/popular")
        // extension.json and one version.
        assertEquals(2, data.resolve("extensions").resolve(TestApk.PKG).toFile().list()!!.size)
        assertEquals(0, data.resolve("tmp").toFile().list()!!.size)
    }

    @Test
    fun `bad APKs are refused`() {
        assertError(422, "no es un APK", install("<html>".toByteArray()))
        assertError(422, "firma", install(TestApk.build(signer = null)))
        val tampered = TestApk.build().also { apk -> apk[200] = (apk[200] + 1).toByte() }
        assertEquals(422, install(tampered).first)
        assertError(422, "no es un APK", install(TestApk.build(pkg = "../x")))
        assertError(422, "no es una extensión de anime", install(TestApk.build(feature = "tachiyomi.extension")))
        assertError(422, "no other.pkg", install(TestApk.build(), pkg = "other.pkg"))
        assertError(400, "paquete", install(TestApk.build(), pkg = "../x"))
        val missing = buildJsonObject { put("apkUrl", "https://apk.example/none.apk"); put("pkg", "a.b") }
        assertError(502, "HTTP 404", call("POST", "/api/extensions/install", missing))
        assertError(400, "apkUrl", call("POST", "/api/extensions/install", buildJsonObject { put("apkUrl", "file:///etc/passwd"); put("pkg", "a.b") }))
        assertEquals(emptyList(), data.resolve("extensions").toFile().list()!!.toList())

        api.stop()
        startBridge(maxBytes = 1000)
        assertError(413, "máximo", install(TestApk.build()))

        api.stop()
        startBridge(signers = setOf("0".repeat(64)))
        assertError(403, "no confía", install(TestApk.build()))
    }

    @Test
    fun `installation is disabled with no trusted certificates`() {
        api.stop()
        startBridge(signers = emptySet())
        assertError(403, "no tiene certificados", install(TestApk.build()))
        assertTrue(java.nio.file.Files.notExists(data.resolve("tmp")))
    }

    @Test
    fun `a site in a cooldown is a 429 that says when to try again`() {
        val host = "site.example:${site.address.port}"
        System.setProperty("fixture.host", "site.example")
        try {
            assertEquals(200, install(TestApk.build()).first)
            val until = System.currentTimeMillis() + 90_000
            data.resolve("saved.json").toFile().apply {
                writeText("""[{"host":"$host","since":${until - 600_000},"until":$until,"reason":"rate_limited","strikes":1,"httpStatus":429}]""")
                HostGuard.shared.persistTo(this)
            }
            val uri = URI("http://${local.hostString}:${api.port}${sourcePath()}/popular")
            val response = http.send(HttpRequest.newBuilder(uri).build(), HttpResponse.BodyHandlers.ofString())
            assertEquals(429, response.statusCode(), response.body())
            val wait = response.headers().firstValue("Retry-After").get()
            assertTrue(wait.toInt() in 30..90, wait)
            assertEquals("$until;rate_limited", response.headers().firstValue("X-Kaniyomi-Cooldown").get())
            val body = Json.parseToJsonElement(response.body())
            assertEquals(wait, body.text("retryAfterSec"))
            assertError(429, "$host ha recibido demasiadas peticiones", 429 to body)
        } finally {
            System.clearProperty("fixture.host")
            HostGuard.shared.reset(null)
        }
    }

    @Test
    fun `errors of extensions and requests are reported as JSON`() {
        assertEquals(200, install(TestApk.build()).first)
        val source = sourcePath()
        assertError(502, "crash", call("GET", "$source/search?q=crash"))
        assertError(502, "WebView", call("GET", "$source/search?q=browser"))
        assertError(502, "HTTP 404", call("POST", "$source/videos", url("/ep/404")))
        val english = ok("GET", "/api/sources").jsonArray.first { it.text("lang") == "en" }.text("id")
        assertError(400, "recientes", call("GET", "/api/sources/$english/latest"))

        assertError(400, "page", call("GET", "$source/popular?page=0"))
        assertError(400, "url", call("POST", "$source/details", JsonObject(emptyMap())))
        assertError(400, "JSON", call("POST", "$source/details", JsonPrimitive("x")))
        assertError(413, "grande", call("POST", "$source/details", url("x".repeat(1 shl 20))))
        assertError(405, "POST", call("GET", "$source/videos"))
        assertError(404, "Fuente", call("GET", "/api/sources/aniyomi-bridge::x/popular"))
        assertError(404, "Ruta", call("GET", "/api/nothing"))
    }
}
