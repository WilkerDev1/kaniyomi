// Adapted from Aniyomi and Mihon (Apache-2.0) and modified for Kaniyomi. See NOTICE.
package com.ishiroart.kaniyomi.installer.extensions

import android.content.Context
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import androidx.core.content.pm.PackageInfoCompat
import eu.kanade.tachiyomi.animesource.AnimeSource
import eu.kanade.tachiyomi.animesource.AnimeSourceFactory
import eu.kanade.tachiyomi.source.Source
import eu.kanade.tachiyomi.source.SourceFactory
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.lang.reflect.InvocationTargetException
import java.security.MessageDigest

/** An extension APK found on the device, not loaded yet. */
internal class ApkCandidate(
    val info: PackageInfo,
    val apkPath: String,
    val isAnime: Boolean,
    /** Installed by Kaniyomi, as opposed to an app of the system. */
    val isPrivate: Boolean,
) {
    val pkg: String = info.packageName

    /** Changes whenever the APK is replaced. */
    val fingerprint = "$apkPath:${PackageInfoCompat.getLongVersionCode(info)}:${File(apkPath).lastModified()}"
}

/**
 * Finds, stores and instantiates extension APKs.
 *
 * Private extensions live in `<filesDir>/apk-extensions/<pkg>.apk` next to a `<pkg>.meta.json`.
 *
 * An extension runs with Kaniyomi's permissions, and any APK can declare itself one. So only those
 * signed by a repository in [TRUSTED_SIGNERS] are ever run, wherever they come from.
 */
internal class ApkExtensionLoader(private val context: Context) {

    val dir = File(context.filesDir, "apk-extensions")

    private val packageManager = context.packageManager

    fun apkFile(pkg: String) = File(dir, "${checkPkg(pkg)}.apk")
    fun metaFile(pkg: String) = File(dir, "${checkPkg(pkg)}.meta.json")

    fun readMeta(pkg: String): JSONObject = try {
        JSONObject(metaFile(pkg).readText())
    } catch (_: Exception) {
        JSONObject()
    }

    /** Every usable extension. Ours win over an app of the system with the same package. */
    fun candidates(): List<ApkCandidate> {
        val own = dir.listFiles { f -> f.isFile && f.name.endsWith(".apk") }.orEmpty()
            .mapNotNull { readApk(it, isPrivate = true) }
            .filter { it.apkPath == apkFile(it.pkg).absolutePath }
        return (own + systemCandidates()).distinctBy { it.pkg }
    }

    fun candidate(pkg: String): ApkCandidate? =
        readApk(apkFile(pkg), isPrivate = true) ?: candidates().firstOrNull { it.pkg == pkg }

    /** Parses [file], or returns null when it is not a signed extension APK. */
    fun readApk(file: File, isPrivate: Boolean): ApkCandidate? {
        if (!file.isFile) return null
        // Android 14+ refuses to load writable dex files. Covers APKs restored from a backup. If it
        // fails, `instantiate` refuses to run the file.
        if (isPrivate && file.canWrite()) file.setReadOnly()
        val info = packageManager.getPackageArchiveInfo(file.absolutePath, PACKAGE_FLAGS) ?: return null
        return toCandidate(info, file.absolutePath, isPrivate)
    }

    /** An extension installed as a normal app, whoever signed it: check it with [requireTrusted]. */
    fun systemCandidate(pkg: String): ApkCandidate? = try {
        packageManager.getPackageInfo(pkg, PACKAGE_FLAGS).let { info ->
            info.applicationInfo?.sourceDir?.let { toCandidate(info, it, isPrivate = false) }
        }
    } catch (_: PackageManager.NameNotFoundException) {
        null
    }

    /** Trusted extensions installed as normal apps. The rest are ignored, as they were not added here. */
    private fun systemCandidates(): List<ApkCandidate> {
        val installed = try {
            packageManager.getInstalledPackages(PackageManager.GET_META_DATA or PackageManager.GET_CONFIGURATIONS)
        } catch (e: Exception) {
            Log.w(TAG, "Cannot list installed packages", e)
            return emptyList()
        }
        return installed
            .filter { extensionType(it) != null }
            .mapNotNull { systemCandidate(it.packageName) }
            .filter(::isTrusted)
    }

    /** Whether every certificate that signed the APK belongs to a known repository. */
    private fun isTrusted(candidate: ApkCandidate): Boolean =
        signers(candidate.info).let { it.isNotEmpty() && TRUSTED_SIGNERS.containsAll(it) }

    fun requireTrusted(candidate: ApkCandidate) {
        if (!isTrusted(candidate)) {
            throw ApkExtensionException(
                "${candidate.pkg} no está firmada por un repositorio de confianza (Keiyoushi o Yuzono), así que no se puede usar",
            )
        }
    }

    private fun toCandidate(info: PackageInfo, path: String, isPrivate: Boolean): ApkCandidate? {
        val isAnime = extensionType(info) ?: return null
        if (signers(info).isEmpty()) return null
        return ApkCandidate(info, path, isAnime, isPrivate)
    }

    /** True for anime, false for manga, null when the package is not an extension. */
    private fun extensionType(info: PackageInfo): Boolean? {
        val features = info.reqFeatures.orEmpty().mapNotNull { it.name }
        val meta = info.applicationInfo?.metaData ?: return null
        return when {
            ANIME in features && meta.containsKey("$ANIME.class") -> true
            MANGA in features && meta.containsKey("$MANGA.class") -> false
            else -> null
        }
    }

    /** SHA-256 of each certificate that signed the package. */
    @Suppress("DEPRECATION")
    fun signers(info: PackageInfo): Set<String> {
        val signatures = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.signingInfo?.apkContentsSigners ?: info.signatures
        } else {
            info.signatures
        }
        return signatures.orEmpty().filterNotNull().mapTo(HashSet()) { signature ->
            MessageDigest.getInstance("SHA-256").digest(signature.toByteArray())
                .joinToString("") { "%02x".format(it) }
        }
    }

    /**
     * Copies [source] to its final place and runs [load] on the result. The copy is checked before
     * it gets there. The previous version is kept as `.bak` until [load] succeeds, and comes back if
     * anything fails. Call [recover] first.
     */
    fun <T> store(source: ApkCandidate, meta: JSONObject, load: (ApkCandidate) -> T): T {
        // Not in `dir` itself, so that a copy left by a crash never looks like an extension.
        val staging = File(dir, "staging")
        if (!staging.isDirectory && !staging.mkdirs()) throw IOException("No se pudo crear $staging")
        val apk = apkFile(source.pkg)
        val metaFile = metaFile(source.pkg)
        val staged = File(staging, apk.name)
        val stagedMeta = File(staging, metaFile.name)
        val backup = File(dir, "${apk.name}.bak")
        // The last version known to work, which `recover` could not put back.
        if (backup.exists()) throw IOException("No se pudo recuperar $backup")
        try {
            staged.delete()
            File(source.apkPath).inputStream().use { input ->
                staged.outputStream().use { output ->
                    input.copyTo(output)
                    output.fd.sync()
                }
            }
            // Android 14+: "Writable dex file is not allowed". Done before anything can load it.
            if (!staged.setReadOnly() || staged.canWrite()) throw IOException("No se pudo proteger $staged")
            // The copy is what will run, so it is checked again instead of relying on `source`.
            val copy = readApk(staged, isPrivate = true) ?: throw IOException("El APK copiado no es válido")
            requireTrusted(copy)
            if (copy.pkg != source.pkg || copy.isAnime != source.isAnime || signers(copy.info) != signers(source.info)) {
                throw IOException("El APK cambió mientras se copiaba")
            }
            stagedMeta.writeText(meta.toString())

            val replaces = apk.isFile
            if (replaces && !apk.renameTo(backup)) throw IOException("No se pudo reemplazar $apk")
            try {
                if (!staged.renameTo(apk)) throw IOException("No se pudo guardar $apk")
                val stored = readApk(apk, isPrivate = true) ?: throw IOException("El APK guardado no es válido")
                val result = load(stored)
                if (!stagedMeta.renameTo(metaFile)) throw IOException("No se pudo guardar $metaFile")
                if (replaces && !backup.delete()) throw IOException("No se pudo borrar $backup")
                return result
            } catch (e: Throwable) {
                // Renaming replaces the new APK. If it fails the backup stays, for `recover`.
                if (replaces) restore(backup) else apk.delete()
                throw e
            }
        } finally {
            staged.delete()
            stagedMeta.delete()
        }
    }

    /**
     * Puts back the versions that [store] was replacing when the process died. A backup only exists
     * until its replacement has run, so it wins: that replacement may be what killed the process.
     */
    fun recover() {
        dir.listFiles { f -> f.name.endsWith(".apk.bak") }.orEmpty().forEach(::restore)
    }

    private fun restore(backup: File) {
        if (!backup.renameTo(File(dir, backup.name.removeSuffix(".bak")))) Log.e(TAG, "Cannot restore $backup")
    }

    /**
     * Runs the extension's code and returns its sources: [AnimeSource] or [Source] instances. Nothing
     * else creates an [ExtensionClassLoader], so no APK runs without passing these checks.
     */
    fun instantiate(candidate: ApkCandidate, onLoader: (ExtensionClassLoader) -> Unit): List<Any> {
        requireTrusted(candidate)
        if (File(candidate.apkPath).canWrite()) throw ApkExtensionException("No se pudo proteger el APK de ${candidate.pkg}")
        val key = if (candidate.isAnime) ANIME else MANGA
        val classes = candidate.info.applicationInfo?.metaData?.getString("$key.class").orEmpty()
            .split(";")
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .map { if (it.startsWith(".")) candidate.pkg + it else it }
        if (classes.isEmpty()) throw ApkExtensionException("La extensión no declara ninguna fuente")

        fun create(childFirst: Boolean): List<Any> {
            val loader = ExtensionClassLoader(candidate.apkPath, javaClass.classLoader!!, childFirst)
            onLoader(loader)
            return classes.flatMap { sourcesOf(newInstance(it, loader)) }
        }
        return try {
            create(childFirst = true)
        } catch (e: LinkageError) {
            // Same fallback as Aniyomi: an APK may bundle a library that clashes with the app's.
            try {
                create(childFirst = false)
            } catch (_: Throwable) {
                throw e
            }
        }
    }

    private fun newInstance(name: String, loader: ClassLoader): Any = try {
        Class.forName(name, false, loader).getDeclaredConstructor().newInstance()
    } catch (e: InvocationTargetException) {
        throw e.targetException
    }

    private fun sourcesOf(instance: Any): List<Any> = when (instance) {
        is AnimeSource, is Source -> listOf(instance)
        is AnimeSourceFactory -> instance.createSources()
        is SourceFactory -> instance.createSources()
        else -> throw ApkExtensionException("Tipo de fuente desconocido: ${instance.javaClass.name}")
    }

    /** Package names become file names, so nothing else is accepted. */
    private fun checkPkg(pkg: String): String =
        if (PKG.matches(pkg)) pkg else throw ApkExtensionException("Nombre de paquete no válido: $pkg")

    companion object {
        const val ANIME = "tachiyomi.animeextension"
        const val MANGA = "tachiyomi.extension"

        private val PKG = Regex("""[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+""")

        /** `signingKeyFingerprint` in the repo.json of Kaniyomi's two default repositories. */
        private val TRUSTED_SIGNERS = setOf(
            "9add655a78e96c4ec7a53ef89dccb557cb5d767489fac5e785d671a5a75d4da2", // Keiyoushi
            "cbec121aa82ebb02aaa73806992e0368a97d47b5451ed6524816d03084c45905", // Yuzono
        )

        // Archives may come without signingInfo on some versions, hence both signature flags.
        @Suppress("DEPRECATION")
        private val PACKAGE_FLAGS = PackageManager.GET_CONFIGURATIONS or
            PackageManager.GET_META_DATA or
            PackageManager.GET_SIGNATURES or
            (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) PackageManager.GET_SIGNING_CERTIFICATES else 0)
    }
}
