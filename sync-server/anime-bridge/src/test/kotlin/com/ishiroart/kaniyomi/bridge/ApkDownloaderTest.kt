package com.ishiroart.kaniyomi.bridge

import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.jupiter.api.io.TempDir
import java.net.InetAddress
import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class ApkDownloaderTest {
    @Test
    fun `HTTP and local addresses are blocked before the request`(@TempDir dir: Path) {
        val client = OkHttpClient.Builder().addInterceptor { error("A blocked URL reached the HTTP client") }.build()
        val downloader = ApkDownloader(httpClient = client)
        val target = dir.resolve("apk")
        val blockedHosts = listOf(
            "localhost", "127.0.0.2", "169.254.169.254", "10.1.2.3", "172.31.2.3", "192.168.2.3",
            "0.0.0.0", "224.0.0.1", "[::]", "[::1]", "[::ffff:127.0.0.1]", "[fe80::1]", "[fec0::1]", "[fd00::1]", "[ff02::1]",
        )
        for (url in blockedHosts.map { "https://$it/a.apk" } + "http://192.0.2.1/a.apk") {
            assertEquals(400, assertFailsWith<BridgeException>(url) { downloader.download(url.toHttpUrl(), target) }.status)
        }
        assertTrue(Files.notExists(target))
    }

    @Test
    fun `all DNS answers must pass before connecting`(@TempDir dir: Path) {
        val client = OkHttpClient.Builder().addInterceptor { error("Mixed DNS results reached the HTTP client") }.build()
        val downloader = ApkDownloader(httpClient = client) {
            arrayOf(InetAddress.getByName("192.0.2.1"), InetAddress.getByName("10.1.2.3"))
        }
        val error = assertFailsWith<BridgeException> {
            downloader.download("https://apk.example/a.apk".toHttpUrl(), dir.resolve("apk"))
        }
        assertEquals(400, error.status)
    }

    @Test
    fun `redirects are validated and resolved on every hop`(@TempDir dir: Path) {
        val start = "https://apk.example/start".toHttpUrl()
        val resolved = mutableListOf<String>()
        val requested = mutableListOf<String>()
        var destination = ""
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            requested.add(request.url.encodedPath)
            val response = Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
            when (request.url.encodedPath) {
                "/start" -> response.code(302).message("Found").header("Location", "/next").body("".toResponseBody())
                "/next" -> response.code(302).message("Found").header("Location", destination).body("".toResponseBody())
                "/end" -> response.code(200).message("OK").body("apk".toResponseBody())
                else -> error("Unexpected request: ${request.url}")
            }.build()
        }.build()
        val downloader = ApkDownloader(httpClient = client) { host ->
            resolved.add(host)
            arrayOf(InetAddress.getByName(if (host == "internal.example") "169.254.169.254" else "192.0.2.1"))
        }
        val target = dir.resolve("apk")
        for ((url, hosts) in listOf(
            "http://mirror.example/end" to listOf("apk.example", "apk.example"),
            "https://internal.example/end" to listOf("apk.example", "apk.example", "internal.example"),
        )) {
            destination = url
            assertEquals(400, assertFailsWith<BridgeException> { downloader.download(start, target) }.status)
            assertEquals(hosts, resolved)
            assertEquals(listOf("/start", "/next"), requested)
            assertTrue(Files.notExists(target))
            resolved.clear()
            requested.clear()
        }

        destination = "https://mirror.example/end"
        downloader.download(start, target)
        assertEquals(listOf("apk.example", "apk.example", "mirror.example"), resolved)
        assertEquals(listOf("/start", "/next", "/end"), requested)
        assertEquals("apk", Files.readString(target))
    }
}
