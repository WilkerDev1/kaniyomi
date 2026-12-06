// Adapted from Aniyomi and Mihon (Apache-2.0) and modified for Kaniyomi. See NOTICE.
package eu.kanade.tachiyomi.network.interceptor

import okhttp3.Interceptor
import okhttp3.Response
import java.io.IOException

/**
 * Catches anything thrown later in the chain and rethrows it as a non-fatal IOException. OkHttp
 * rethrows other throwables on its dispatcher threads, which would kill the app.
 *
 * Unlike upstream this includes errors, since an incompatible extension throws LinkageError.
 *
 * This should be the first interceptor in the client.
 */
class UncaughtExceptionInterceptor : Interceptor {

    override fun intercept(chain: Interceptor.Chain): Response {
        return try {
            chain.proceed(chain.request())
        } catch (e: IOException) {
            throw e
        } catch (e: Throwable) {
            throw IOException(e)
        }
    }
}
