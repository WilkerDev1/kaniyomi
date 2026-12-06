package com.ishiroart.kaniyomi.installer.extensions

import android.app.Application
import android.os.Looper
import android.util.Log
import eu.kanade.tachiyomi.animesource.AnimeSource
import eu.kanade.tachiyomi.network.JavaScriptEngine
import eu.kanade.tachiyomi.network.NetworkHelper
import eu.kanade.tachiyomi.source.Source
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import org.json.JSONArray
import org.json.JSONObject
import uy.kohesive.injekt.Injekt
import uy.kohesive.injekt.api.addSingleton
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList

internal const val TAG = "KaniyomiApkExt"

/** A source kept waiting longer than this is reported as failed. */
private const val CALL_TIMEOUT_MS = 120_000L

private const val ANIME_PREFIX = "apk-anime::"
private const val MANGA_PREFIX = "apk-manga::"

/** An extension whose code is running in the app. */
private class LoadedExtension(val candidate: ApkCandidate, val sources: Map<Long, Any>)

/**
 * Runs Aniyomi (anime) and Mihon (manga) extension APKs inside the app.
 *
 * The classes under `eu.kanade.tachiyomi` and `uy.kohesive.injekt` are the API those APKs were
 * compiled against. Source ids are `apk-anime::<pkg>::<id>` and `apk-manga::<pkg>::<id>`, where
 * `<id>` is the one the extension computes, so they are the same on every device.
 */
internal class ApkExtensionHost private constructor(app: Application) {

    private val loader = ApkExtensionLoader(app)
    private val items = ItemStore(app)
    private val anime = AnimeCalls(items)
    private val manga = MangaCalls(items)

    /** Guards changes to [loaded] and to the files of [loader]. */
    private val mutex = Mutex()
    private val loaded = ConcurrentHashMap<String, LoadedExtension>()
    private val classLoaders = CopyOnWriteArrayList<ExtensionClassLoader>()

    private val scope = CoroutineScope(
        SupervisorJob() + Dispatchers.IO +
            CoroutineExceptionHandler { _, e -> Log.e(TAG, "Uncaught extension error", e) },
    )

    init {
        val network = NetworkHelper(app)
        Injekt.addSingleton<Application>(app)
        Injekt.addSingleton<NetworkHelper>(network)
        Injekt.addSingleton<JavaScriptEngine>(JavaScriptEngine(app))
        Injekt.addSingleton<Json>(
            Json {
                ignoreUnknownKeys = true
                isLenient = true
                explicitNulls = false
            },
        )
        surviveExtensionThreads()
    }

    /**
     * Runs [block] off the main thread and always calls exactly one of the callbacks: extensions
     * may throw anything, or block for ever.
     */
    fun <T : Any> run(onSuccess: (T) -> Unit, onError: (String) -> Unit, block: suspend ApkExtensionHost.() -> T) {
        scope.launch {
            // Not a child of the timeout: an extension stuck in blocking code cannot be cancelled.
            val work = scope.async {
                try {
                    Result.success(block())
                } catch (e: Throwable) {
                    Log.e(TAG, "Extension call failed", e)
                    Result.failure(e)
                }
            }
            val result = withTimeoutOrNull(CALL_TIMEOUT_MS) { work.await() }
            if (result == null) {
                work.cancel()
                onError("La extensión tardó demasiado en responder")
            } else {
                result.fold(onSuccess) { onError(describeExtensionError(it)) }
            }
        }
    }

    /**
     * Adds the APK at `apkPath` to Kaniyomi. Without `apkPath` it adopts the extension `pkg` that is
     * already installed as an Android app. Fails, keeping any previous version, if it cannot run or
     * is not signed by a trusted repository.
     */
    suspend fun install(args: JSONObject): JSONObject = mutex.withLock {
        loader.recover()
        val path = args.text("apkPath")
        val wantedPkg = args.text("pkg")
        val source = when {
            path != null -> {
                val file = File(path)
                if (!file.isFile) throw ApkExtensionException("No se encontró el APK: $path")
                loader.readApk(file, isPrivate = false)
                    ?: throw ApkExtensionException("El archivo no es una extensión de Aniyomi o Mihon válida")
            }
            wantedPkg != null -> loader.systemCandidate(wantedPkg)
                ?: throw ApkExtensionException("La extensión $wantedPkg no está instalada en Android")
            else -> throw ApkExtensionException("Falta la ruta del APK")
        }
        if (wantedPkg != null && wantedPkg != source.pkg) {
            throw ApkExtensionException("El APK contiene ${source.pkg}, no $wantedPkg")
        }
        val wantedType = args.text("mediaType")
        if (wantedType != null && wantedType != source.mediaType) {
            throw ApkExtensionException("La extensión es de ${source.mediaType}, no de $wantedType")
        }
        loader.requireTrusted(source)
        val previous = loader.readApk(loader.apkFile(source.pkg), isPrivate = true)
        if (previous != null && loader.signers(previous.info) != loader.signers(source.info)) {
            throw ApkExtensionException(
                "La extensión está firmada por otro autor que la instalada. Desinstala primero la actual.",
            )
        }

        val meta = JSONObject()
            .put("pkg", source.pkg)
            .put("name", args.text("name") ?: source.label)
            .put("type", source.mediaType)
            .put("lang", args.text("lang") ?: "")
            .put("version", source.info.versionName ?: args.text("version") ?: "")
            .putOpt("iconUrl", args.text("iconUrl"))
        val extension = loader.store(source, meta) { load(it) }
        loaded[source.pkg] = extension
        JSONObject().put("installed", true).put("sources", describe(extension))
    }

    suspend fun uninstall(pkg: String): Unit = mutex.withLock {
        // Otherwise a leftover backup would bring the extension back later.
        loader.recover()
        val apk = loader.apkFile(pkg)
        if (!apk.exists() && loader.systemCandidate(pkg) != null) {
            throw ApkExtensionException("$pkg es una app de Android: desinstálala desde los ajustes del sistema")
        }
        if (apk.exists() && !apk.delete()) throw ApkExtensionException("No se pudo borrar la extensión $pkg")
        loader.metaFile(pkg).delete()
        loaded.remove(pkg)
        items.forget("$ANIME_PREFIX$pkg::")
        items.forget("$MANGA_PREFIX$pkg::")
    }

    /**
     * Sources of every extension. One that cannot run contributes a single entry with `error`, so
     * that it can still be shown and uninstalled.
     */
    suspend fun list(): JSONArray = mutex.withLock {
        loader.recover()
        val candidates = loader.candidates()
        loaded.keys.retainAll(candidates.mapTo(HashSet()) { it.pkg })
        val result = JSONArray()
        for (candidate in candidates.sortedBy { it.pkg }) {
            val entries = try {
                val current = loaded[candidate.pkg]?.takeIf { it.candidate.fingerprint == candidate.fingerprint }
                describe(current ?: load(candidate).also { loaded[candidate.pkg] = it })
            } catch (e: Throwable) {
                Log.e(TAG, "Cannot load ${candidate.pkg}", e)
                val entry = describe(candidate, id = 0, name = loader.readMeta(candidate.pkg).text("name") ?: candidate.label)
                JSONArray().put(entry.put("error", describeExtensionError(e)))
            }
            for (i in 0 until entries.length()) result.put(entries.get(i))
        }
        result
    }

    /** Returns a [JSONObject] or [JSONArray] with the shape of the matching type in `shared/types.ts`. */
    suspend fun callSource(sourceId: String, action: String, params: JSONObject): Any =
        when (val source = findSource(sourceId)) {
            is AnimeSource -> anime.call(sourceId, source, action, params)
            is Source -> manga.call(sourceId, source, action, params)
            else -> throw ApkExtensionException("Fuente no válida: $sourceId")
        }

    private suspend fun findSource(sourceId: String): Any {
        val parts = sourceId.split("::")
        val id = parts.getOrNull(2)?.toLongOrNull()
        if (parts.size != 3 || id == null || "${parts[0]}::" !in setOf(ANIME_PREFIX, MANGA_PREFIX)) {
            throw ApkExtensionException("Fuente no válida: $sourceId")
        }
        val pkg = parts[1]
        val extension = loaded[pkg] ?: mutex.withLock {
            loaded[pkg] ?: run {
                loader.recover()
                val candidate = loader.candidate(pkg)
                    ?: throw ApkExtensionException("La extensión $pkg no está instalada")
                load(candidate).also { loaded[pkg] = it }
            }
        }
        return extension.sources[id]
            ?: throw ApkExtensionException("La extensión $pkg ya no incluye esta fuente")
    }

    private fun load(candidate: ApkCandidate): LoadedExtension {
        val sources = loader.instantiate(candidate, classLoaders::add).associateBy {
            when (it) {
                is AnimeSource -> it.id
                else -> (it as Source).id
            }
        }
        if (sources.isEmpty()) throw ApkExtensionException("La extensión no contiene ninguna fuente")
        return LoadedExtension(candidate, sources)
    }

    private fun describe(extension: LoadedExtension): JSONArray {
        val result = JSONArray()
        for ((id, source) in extension.sources) {
            val entry = when (source) {
                is AnimeSource -> describe(extension.candidate, id, source.name)
                    .put("lang", source.lang)
                    .put("baseUrl", source.siteUrl)
                    .put("supportsLatest", source.supportsLatest)
                else -> describe(extension.candidate, id, (source as Source).name)
                    .put("lang", source.lang)
                    .put("baseUrl", source.siteUrl)
                    .put("supportsLatest", source.supportsLatest)
            }
            result.put(entry)
        }
        return result
    }

    /** `ExtensionMeta` of `shared/types.ts`. */
    private fun describe(candidate: ApkCandidate, id: Long, name: String): JSONObject {
        val meta = if (candidate.isPrivate) loader.readMeta(candidate.pkg) else JSONObject()
        return JSONObject()
            .put("id", "${if (candidate.isAnime) ANIME_PREFIX else MANGA_PREFIX}${candidate.pkg}::$id")
            .put("name", name)
            .put("type", candidate.mediaType)
            .put("lang", meta.text("lang") ?: "all")
            .put("version", candidate.info.versionName ?: "")
            .put("baseUrl", "")
            .putOpt("iconUrl", meta.text("iconUrl"))
            .put("supportsLatest", false)
            .put("nsfw", candidate.isNsfw)
            .put("sourceOrigin", "apk")
            .put("apkPkg", candidate.pkg)
    }

    private val ApkCandidate.mediaType get() = if (isAnime) "anime" else "manga"

    private val ApkCandidate.label: String
        get() {
            val meta = info.applicationInfo?.metaData
            return meta?.getString("aniyomix.name") ?: meta?.getString("tachiyomix.name") ?: pkg.substringAfterLast('.')
        }

    private val ApkCandidate.isNsfw: Boolean
        get() {
            val meta = info.applicationInfo?.metaData ?: return false
            return meta.getInt(if (isAnime) "${ApkExtensionLoader.ANIME}.nsfw" else "${ApkExtensionLoader.MANGA}.nsfw") == 1 ||
                meta.getInt(if (isAnime) "aniyomix.contentWarning" else "tachiyomix.contentWarning") > 0
        }

    /**
     * Extensions start coroutines and OkHttp calls of their own. An error there has no caller to
     * report to and would kill the app, so it is only logged when the extension's code is in the
     * stack. The main thread is left alone: its looper would be gone.
     */
    private fun surviveExtensionThreads() {
        val next = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            if (thread !== Looper.getMainLooper().thread && isFromExtension(error)) {
                Log.e(TAG, "Uncaught extension error in ${thread.name}", error)
            } else {
                next?.uncaughtException(thread, error)
            }
        }
    }

    private fun isFromExtension(error: Throwable): Boolean = try {
        generateSequence(error) { it.cause }.take(8)
            .flatMap { it.stackTrace.asSequence() }
            .any { frame -> classLoaders.any { it.owns(frame.className) } }
    } catch (_: Throwable) {
        false
    }

    companion object {
        @Volatile
        private var instance: ApkExtensionHost? = null

        fun get(app: Application): ApkExtensionHost =
            instance ?: synchronized(this) { instance ?: ApkExtensionHost(app).also { instance = it } }
    }
}
