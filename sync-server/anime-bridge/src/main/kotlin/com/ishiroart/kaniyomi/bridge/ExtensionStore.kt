// Adapted from Aniyomi and Mihon (Apache-2.0) and modified for Kaniyomi. See NOTICE.
package com.ishiroart.kaniyomi.bridge

import eu.kanade.tachiyomi.animesource.AnimeSource
import eu.kanade.tachiyomi.animesource.AnimeSourceFactory
import kotlinx.serialization.Serializable
import java.io.IOException
import java.lang.reflect.InvocationTargetException
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import kotlin.io.path.ExperimentalPathApi
import kotlin.io.path.deleteIfExists
import kotlin.io.path.deleteRecursively
import kotlin.io.path.isDirectory
import kotlin.io.path.listDirectoryEntries
import kotlin.io.path.name
import kotlin.io.path.readText
import kotlin.io.path.writeText

/** Contents of `extension.json`. It has the sources, so that listing them does not run the extension. */
@Serializable
internal data class StoredExtension(
    val pkg: String,
    val name: String,
    val version: String,
    val versionCode: Int,
    val iconUrl: String? = null,
    val nsfw: Boolean,
    val signers: Set<String>,
    val sourceClasses: List<String>,
    /** Subdirectory with the files in use. */
    val directory: String,
    val sources: List<ExtensionMeta> = emptyList(),
)

/**
 * Installed extensions, in [dir]:
 *
 *     <pkg>/extension.json         StoredExtension. Replaced atomically, so an update is all or nothing.
 *     <pkg>/<random>/extension.apk
 *     <pkg>/<random>/classes.jar   The code of the APK, translated for the JVM.
 */
@OptIn(ExperimentalPathApi::class)
internal class ExtensionStore(private val dir: Path) {

    init {
        Files.createDirectories(dir)
    }

    fun readAll(): List<StoredExtension> = dir.listDirectoryEntries().filter { it.isDirectory() }.sortedBy { it.name }.mapNotNull { home ->
        val extension = try {
            ApiJson.decodeFromString<StoredExtension>(home.resolve(META).readText()).takeIf { it.pkg == home.name }
        } catch (e: IOException) {
            null // An installation that never finished.
        } catch (e: IllegalArgumentException) {
            log.warn("Corrupt extension in $home", e)
            null
        }
        // Left over when the process dies in the middle of a change.
        if (extension == null) home.deleteRecursively() else removeOthers(extension)
        extension
    }

    /** Creates a directory for the files of a new version of [pkg]. */
    fun stage(pkg: String): Path = Files.createTempDirectory(Files.createDirectories(dir.resolve(checkPkg(pkg))), "v")

    fun apk(extension: StoredExtension): Path = apk(home(extension))
    fun apk(directory: Path): Path = directory.resolve("extension.apk")
    fun jar(directory: Path): Path = directory.resolve("classes.jar")

    /** Makes [extension] the installed version of its package. */
    fun commit(extension: StoredExtension) {
        val home = dir.resolve(checkPkg(extension.pkg))
        val staged = home.resolve("$META.tmp")
        staged.writeText(ApiJson.encodeToString(extension))
        Files.move(staged, home.resolve(META), ATOMIC_MOVE)
        removeOthers(extension)
    }

    /** Undoes [stage]. */
    fun discard(staged: Path) {
        staged.deleteRecursively()
        if (staged.parent.listDirectoryEntries().isEmpty()) staged.parent.deleteIfExists()
    }

    fun delete(pkg: String) {
        val home = dir.resolve(checkPkg(pkg))
        home.resolve(META).deleteIfExists() // First, in case the rest is interrupted.
        home.deleteRecursively()
    }

    /** Runs the extension's code and returns its sources. */
    fun instantiate(extension: StoredExtension): List<AnimeSource> {
        fun create(childFirst: Boolean): List<AnimeSource> {
            val home = home(extension)
            val loader = ExtensionClassLoader(jar(home), apk(home), javaClass.classLoader, childFirst)
            return extension.sourceClasses.flatMap { sourcesOf(newInstance(it, loader)) }
        }
        val sources = try {
            create(childFirst = true)
        } catch (e: LinkageError) {
            // Same fallback as Aniyomi: an APK may bundle a library that clashes with the app's.
            try {
                create(childFirst = false)
            } catch (_: Throwable) {
                throw e
            }
        }
        if (sources.isEmpty()) throw BridgeException(422, "La extensión no contiene ninguna fuente")
        return sources
    }

    private fun newInstance(name: String, loader: ClassLoader): Any = try {
        Class.forName(name, false, loader).getDeclaredConstructor().newInstance()
    } catch (e: InvocationTargetException) {
        throw e.targetException
    }

    private fun sourcesOf(instance: Any): List<AnimeSource> = when (instance) {
        is AnimeSource -> listOf(instance)
        is AnimeSourceFactory -> instance.createSources()
        else -> throw BridgeException(422, "Tipo de fuente desconocido: ${instance.javaClass.name}")
    }

    private fun home(extension: StoredExtension): Path = dir.resolve(checkPkg(extension.pkg)).resolve(extension.directory)

    /** Classes already loaded from the deleted files keep working: the loader has them open. */
    private fun removeOthers(extension: StoredExtension) {
        dir.resolve(extension.pkg).listDirectoryEntries()
            .filter { it.name != extension.directory && it.name != META }
            .forEach { it.deleteRecursively() }
    }

    private companion object {
        const val META = "extension.json"
    }
}
