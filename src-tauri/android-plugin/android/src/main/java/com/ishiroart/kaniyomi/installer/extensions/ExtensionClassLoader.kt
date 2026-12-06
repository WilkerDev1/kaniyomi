// Adapted from Aniyomi and Mihon (Apache-2.0) and modified for Kaniyomi. See NOTICE.
package com.ishiroart.kaniyomi.installer.extensions

import dalvik.system.PathClassLoader
import java.io.IOException
import java.io.InputStream
import java.net.URL
import java.util.Collections
import java.util.Enumeration

/**
 * Loads the classes of one extension APK, with Kaniyomi's shim as parent.
 *
 * With [childFirst] the extension's own classes win over the app's. That matters because extension
 * APKs are minified: they define classes such as `a0`, and so may Kaniyomi's release build. The
 * framework always goes first. Adapted from Aniyomi's `ChildFirstPathClassLoader`.
 */
internal class ExtensionClassLoader(
    apkPath: String,
    parent: ClassLoader,
    private val childFirst: Boolean,
) : PathClassLoader(apkPath, null, parent) {

    private val system: ClassLoader? = getSystemClassLoader()

    /** Whether the class called [name] was loaded from this APK. */
    fun owns(name: String): Boolean = findLoadedClass(name)?.classLoader === this

    override fun loadClass(name: String, resolve: Boolean): Class<*> {
        if (!childFirst) return super.loadClass(name, resolve)
        findLoadedClass(name)?.let { return it }
        try {
            system?.let { return it.loadClass(name) }
        } catch (_: ClassNotFoundException) {
        }
        return try {
            findClass(name)
        } catch (_: ClassNotFoundException) {
            super.loadClass(name, resolve)
        }
    }

    // Extensions read their bundled assets with `javaClass.getResource("/assets/…")`.
    override fun getResource(name: String): URL? =
        system?.getResource(name) ?: findResource(name) ?: super.getResource(name)

    override fun getResources(name: String): Enumeration<URL> = Collections.enumeration(
        listOfNotNull(system?.getResources(name), findResources(name), parent?.getResources(name))
            .flatMap { it.toList() },
    )

    override fun getResourceAsStream(name: String): InputStream? = try {
        getResource(name)?.openStream()
    } catch (_: IOException) {
        null
    }
}
