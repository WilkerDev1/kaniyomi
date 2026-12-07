package com.ishiroart.kaniyomi.installer.extensions

import eu.kanade.tachiyomi.source.model.Page
import eu.kanade.tachiyomi.source.online.HttpSource
import kotlinx.coroutines.runBlocking
import okhttp3.Headers
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import java.io.DataInputStream
import java.io.File

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ApkImagesTest {
    @Test
    fun `page resolution and image download use the source request and interceptor`() = runBlocking {
        val page = Page(7, "https://source.example/resolve")
        val calls = mutableListOf<String>()
        val source = object : HttpSource() {
            override val name = "Test"
            override val lang = "en"
            override val baseUrl = "https://source.example"
            override val supportsLatest = false
            override val client = OkHttpClient.Builder().addInterceptor { chain ->
                val request = chain.request()
                calls += request.url.encodedPath
                val body = if (request.url.encodedPath == "/resolve") {
                    "https://source.example/image".toResponseBody()
                } else {
                    assertEquals("POST", request.method)
                    assertEquals("custom", request.header("X-Image-Header"))
                    // Bytes returned after the extension's interceptor transforms the response.
                    byteArrayOf(0xff.toByte(), 0xd8.toByte(), 0xff.toByte(), 42).toResponseBody()
                }
                Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
                    .code(200).message("OK").body(body).build()
            }.build()

            @Suppress("OVERRIDE_DEPRECATION")
            override fun imageUrlRequest(page: Page): Request {
                assertSame(originalPage, page)
                return Request.Builder().url(page.url).build()
            }

            @Suppress("OVERRIDE_DEPRECATION")
            override fun imageUrlParse(response: Response): String = response.body.string()

            override fun imageRequest(page: Page): Request {
                assertSame(originalPage, page)
                return Request.Builder().url(requireNotNull(page.imageUrl))
                    .post("seven".toRequestBody()).header("X-Image-Header", "custom").build()
            }

            private val originalPage = page
        }

        val context = RuntimeEnvironment.getApplication()
        ItemStore(context).use { store ->
            val images = ApkImages(store)
            val key = images.rememberPage("source", "/chapter", 0, page)
            val file = File.createTempFile("page", ".part", context.cacheDir)
            try {
                assertEquals(false, images.write("other source", source, "page", key, file))
                assertEquals(false, images.write("source", source, "cover", "https://source.example/other", file))
                assertEquals(emptyList<String>(), calls)
                assertEquals(true, images.write("source", source, "page", key, file))
                assertEquals(listOf("/resolve", "/image"), calls)
                DataInputStream(file.inputStream()).use {
                    assertEquals("image/jpeg", ByteArray(it.readInt()).also(it::readFully).decodeToString())
                    assertEquals(listOf(255, 216, 255, 42), it.readBytes().map { byte -> byte.toInt() and 255 })
                }
            } finally {
                file.delete()
            }
        }
    }

    @Test
    fun `video headers retain repeated cookies and source cache control`() {
        val headers = Headers.Builder()
            .add("Cookie", "a=1").add("cookie", "b=2")
            .add("X-Source-Token", "token").add("Cache-Control", "no-cache")
            .add("Connection", "close")
            .build().toVideoHeaderJson()
        assertEquals("a=1; b=2", headers.getString("Cookie"))
        assertEquals("token", headers.getString("X-Source-Token"))
        assertEquals("no-cache", headers.getString("Cache-Control"))
        assertEquals(false, headers.has("Connection"))
    }
}
