// Adapted from Aniyomi and Mihon (Apache-2.0) and modified for Kaniyomi. See NOTICE.
package com.ishiroart.kaniyomi.bridge

import java.net.URL
import java.net.URLClassLoader
import java.nio.file.Path

/** What Android itself provides. An extension can never replace it. */
private val FRAMEWORK = listOf("android.", "androidx.preference.", "org.json.")

/**
 * Loads the translated classes of one extension from [jar], and its assets from [apk].
 *
 * With [childFirst] the extension's own classes win over the bridge's. That matters because the
 * APKs are minified, so that unrelated classes may share a name. Adapted from Aniyomi's
 * `ChildFirstPathClassLoader`.
 */
internal class ExtensionClassLoader(
    jar: Path,
    apk: Path,
    parent: ClassLoader,
    private val childFirst: Boolean,
) : URLClassLoader(arrayOf(jar.toUri().toURL(), apk.toUri().toURL()), parent) {

    override fun loadClass(name: String, resolve: Boolean): Class<*> {
        if (!childFirst || FRAMEWORK.any(name::startsWith)) return super.loadClass(name, resolve)
        synchronized(getClassLoadingLock(name)) {
            findLoadedClass(name)?.let { return it }
            try {
                return getPlatformClassLoader().loadClass(name)
            } catch (_: ClassNotFoundException) {
            }
            return try {
                findClass(name)
            } catch (_: ClassNotFoundException) {
                super.loadClass(name, resolve)
            }
        }
    }

    // Extensions read their bundled assets with `javaClass.getResource("/assets/…")`.
    override fun getResource(name: String): URL? = findResource(name) ?: super.getResource(name)
}
