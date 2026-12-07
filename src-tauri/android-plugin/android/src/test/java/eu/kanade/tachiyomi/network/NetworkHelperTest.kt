package eu.kanade.tachiyomi.network

import android.content.ContextWrapper
import com.ishiroart.kaniyomi.installer.extensions.HostGuardNetworkInterceptor
import com.ishiroart.kaniyomi.installer.extensions.HostGuardPrecheckInterceptor
import eu.kanade.tachiyomi.network.interceptor.CloudflareChallengeException
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.brotli.BrotliInterceptor
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class NetworkHelperTest {

    @get:Rule
    val folder = TemporaryFolder()

    private val client by lazy {
        val context = object : ContextWrapper(null) {
            override fun getCacheDir(): File = folder.root
        }
        NetworkHelper(context).client
    }

    /** The checks of `keiyoushi.source.KeiSource.client`, which nearly every Keiyoushi APK contains. */
    @Test
    fun `client is accepted by KeiSource`() {
        val names = client.interceptors.map { it.javaClass.simpleName }
        for (required in listOf("UncaughtExceptionInterceptor", "UserAgentInterceptor", "CloudflareInterceptor")) {
            assertTrue("$required must be present in default client", required in names)
        }
        assertFalse(client.networkInterceptors.any { it.javaClass.simpleName == "IgnoreGzipInterceptor" })
        assertFalse(client.networkInterceptors.any { it is BrotliInterceptor })
    }

    @Test
    fun `sources that remove CloudflareInterceptor keep the host guard`() {
        val own = client.newBuilder().apply { interceptors().removeAll { it.javaClass.simpleName == "CloudflareInterceptor" } }.build()
        assertTrue(own.interceptors.any { it is HostGuardPrecheckInterceptor })
        assertTrue(own.networkInterceptors.single() is HostGuardNetworkInterceptor)
    }

    @Test
    fun `a Cloudflare challenge is an error for the user, not content`() {
        val error = assertThrows(CloudflareChallengeException::class.java) {
            get(403, "Server" to "cloudflare", "cf-mitigated" to "challenge")
        }
        assertTrue(error.message!!.startsWith("site.example está protegido por una comprobación de Cloudflare"))
    }

    @Test
    fun `other responses pass untouched, even errors behind Cloudflare`() {
        for (code in listOf(200, 403, 503)) {
            get(code, "Server" to "cloudflare").use {
                assertEquals(code, it.code)
                assertEquals("body", it.body.string())
            }
        }
        get(403, "Server" to "nginx", "cf-mitigated" to "challenge").use { assertEquals(403, it.code) }
    }

    /** Answers instead of the network, after the interceptors of the real client. */
    private fun get(code: Int, vararg headers: Pair<String, String>): Response {
        val network = Interceptor { chain ->
            Response.Builder()
                .request(chain.request())
                .protocol(Protocol.HTTP_2)
                .code(code)
                .message("")
                .apply { headers.forEach { (name, value) -> header(name, value) } }
                .body("body".toResponseBody())
                .build()
        }
        val offline: OkHttpClient = client.newBuilder().addInterceptor(network).build()
        val request = Request.Builder().url("https://site.example/").header("User-Agent", "test").build()
        return offline.newCall(request).execute()
    }
}
