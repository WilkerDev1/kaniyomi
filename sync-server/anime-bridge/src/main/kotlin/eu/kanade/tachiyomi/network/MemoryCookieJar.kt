package eu.kanade.tachiyomi.network

import android.webkit.CookieManager
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.HttpUrl

/** Session cookies of the extensions, shared with [CookieManager] as in Aniyomi. */
class MemoryCookieJar : CookieJar {

    private val manager = CookieManager.getInstance()

    override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) = manager.save(cookies)

    override fun loadForRequest(url: HttpUrl): List<Cookie> = manager.load(url)
}
