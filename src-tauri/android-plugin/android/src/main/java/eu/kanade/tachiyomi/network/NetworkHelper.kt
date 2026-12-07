// Adapted from Aniyomi and Mihon (Apache-2.0) and modified for Kaniyomi. See NOTICE.
package eu.kanade.tachiyomi.network

import android.content.Context
import android.webkit.WebSettings
import com.ishiroart.kaniyomi.installer.extensions.HostGuard
import com.ishiroart.kaniyomi.installer.extensions.HostGuardNetworkInterceptor
import com.ishiroart.kaniyomi.installer.extensions.HostGuardPrecheckInterceptor
import eu.kanade.tachiyomi.network.interceptor.CloudflareInterceptor
import eu.kanade.tachiyomi.network.interceptor.UncaughtExceptionInterceptor
import eu.kanade.tachiyomi.network.interceptor.UserAgentInterceptor
import okhttp3.Cache
import okhttp3.OkHttpClient
import java.io.File
import java.util.concurrent.TimeUnit

/** HTTP client shared by every extension. Follows redirects, which is OkHttp's default. */
class NetworkHelper(private val context: Context) {

    val cookieJar = MemoryCookieJar()

    /** Keiyoushi's extensions refuse to run unless it has the first three interceptors, checked by name. */
    val client: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .cookieJar(cookieJar)
            .connectTimeout(30, TimeUnit.SECONDS)
            .readTimeout(30, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .callTimeout(2, TimeUnit.MINUTES)
            .cache(
                Cache(
                    directory = File(context.cacheDir, "apk-extensions-http"),
                    maxSize = 5L * 1024 * 1024, // 5 MiB
                ),
            )
            .addInterceptor(UncaughtExceptionInterceptor())
            .addInterceptor(UserAgentInterceptor(::defaultUserAgentProvider))
            .addInterceptor(CloudflareInterceptor())
            .addInterceptor(HostGuardPrecheckInterceptor(HostGuard.shared))
            .addNetworkInterceptor(HostGuardNetworkInterceptor(HostGuard.shared))
            .build()
    }

    /**
     * @deprecated Since extension-lib 1.5
     */
    @Deprecated("The regular client handles Cloudflare by default")
    @Suppress("UNUSED")
    val cloudflareClient: OkHttpClient
        get() = client

    /** The WebView's user agent as Chrome would send it: no device model, build or `wv` marker. */
    private val userAgent by lazy {
        try {
            WebSettings.getDefaultUserAgent(context)
                .replace("; Android .*?\\)".toRegex(), "; Android 10; K)")
                .replace("Version/.* Chrome/".toRegex(), "Chrome/")
        } catch (_: Throwable) {
            FALLBACK_USER_AGENT
        }
    }

    fun defaultUserAgentProvider(): String = userAgent

    private companion object {
        const val FALLBACK_USER_AGENT = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36"
    }
}
