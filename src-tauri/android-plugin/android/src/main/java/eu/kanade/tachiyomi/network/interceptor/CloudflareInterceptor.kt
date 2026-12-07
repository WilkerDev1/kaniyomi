// Adapted from Aniyomi and Mihon (Apache-2.0) and modified for Kaniyomi. See NOTICE.
package eu.kanade.tachiyomi.network.interceptor

import okhttp3.Interceptor
import okhttp3.Response
import java.io.IOException

/**
 * Fails requests that Cloudflare answers with a challenge page, so that extensions never parse one
 * as content. Any other response passes untouched.
 *
 * Upstream solves the challenge in a WebView. Kaniyomi does not get around anti-bot checks (see
 * docs/EXTENSION_DEV_GUIDE.md), so this is like an upstream attempt that did not succeed.
 *
 * Keiyoushi's `KeiSource` looks for this class by its simple name in `NetworkHelper.client`, and
 * some of its sources remove it that way: do not rename it.
 */
class CloudflareInterceptor : Interceptor {

    override fun intercept(chain: Interceptor.Chain): Response {
        val response = chain.proceed(chain.request())
        if (!isChallenge(response)) return response
        response.close()
        throw CloudflareChallengeException(response.request.url.host)
    }

    // The official way to detect a Cloudflare challenge:
    // https://developers.cloudflare.com/cloudflare-challenges/challenge-types/challenge-pages/detect-response/
    private fun isChallenge(response: Response): Boolean =
        response.header("cf-mitigated") == "challenge" && response.header("Server") in SERVER_CHECK

    private companion object {
        val SERVER_CHECK = arrayOf("cloudflare-nginx", "cloudflare")
    }
}

/** The message is meant for the user. An [IOException], as OkHttp only handles those. */
class CloudflareChallengeException(host: String) : IOException(
    "$host está protegido por una comprobación de Cloudflare que Kaniyomi no puede superar. " +
        "Inténtalo más tarde o usa otra fuente.",
)
