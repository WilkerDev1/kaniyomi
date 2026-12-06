// Adapted from Aniyomi and Mihon (Apache-2.0) and modified for Kaniyomi. See NOTICE.
package eu.kanade.tachiyomi

import com.ishiroart.kaniyomi.bridge.VERSION

/**
 * Used by extensions.
 */
@Suppress("UNUSED")
object AppInfo {

    /** @since extension-lib 1.3 */
    fun getVersionCode(): Int = VERSION.split('.').fold(0) { code, part -> code * 100 + part.toInt() }

    /** @since extension-lib 1.3 */
    fun getVersionName(): String = VERSION

    /** @since extension-lib 1.5 */
    fun getSupportedImageMimeTypes(): List<String> =
        listOf("image/avif", "image/gif", "image/jpeg", "image/png", "image/webp")
}
