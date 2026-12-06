package eu.kanade.tachiyomi.network

import android.webkit.CookieManager
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl

/**
 * Session cookies of the extensions, kept in memory.
 *
 * Extensions that solve a challenge in a WebView expect the client to send the cookies it left in
 * [CookieManager], so those are read (never written) when the jar has none of that name.
 */
class MemoryCookieJar : CookieJar {

    private val cookies = LinkedHashMap<String, Cookie>()

    @Synchronized
    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
        cookies.forEach { this.cookies["${it.name}|${it.domain}|${it.path}"] = it }
    }

    @Synchronized
    override fun loadForRequest(url: HttpUrl): List<Cookie> {
        val now = System.currentTimeMillis()
        cookies.values.removeAll { it.expiresAt <= now }
        val own = cookies.values.filter { it.matches(url) }
        val names = own.mapTo(HashSet()) { it.name }
        return own + webViewCookies(url).filterNot { it.name in names }
    }

    private fun webViewCookies(url: HttpUrl): List<Cookie> = try {
        CookieManager.getInstance().getCookie(url.toString())
            ?.split(";")
            ?.mapNotNull { Cookie.parse(url, it) }
            .orEmpty()
    } catch (_: Throwable) {
        emptyList() // No WebView installed, or it is being updated.
    }
}
