package com.ishiroart.kaniyomi.installer.extensions

import android.app.Application
import android.content.Context
import android.os.Looper
import android.util.Log
import eu.kanade.tachiyomi.animesource.AnimeSource
import eu.kanade.tachiyomi.animesource.ConfigurableAnimeSource
import eu.kanade.tachiyomi.animesource.sourcePreferences
import eu.kanade.tachiyomi.network.JavaScriptEngine
import eu.kanade.tachiyomi.network.NetworkHelper
import eu.kanade.tachiyomi.source.ConfigurableSource
import eu.kanade.tachiyomi.source.Source
import eu.kanade.tachiyomi.source.sourcePreferences
import kotlinx.coroutines.CoroutineExceptionHandler
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.ExperimentalSerializationApi
import kotlinx.serialization.json.Json
import kotlinx.serialization.protobuf.ProtoBuf
import org.json.JSONArray
import org.json.JSONObject
import uy.kohesive.injekt.Injekt
import uy.kohesive.injekt.api.addSingleton
import java.io.File
import java.lang.ref.WeakReference
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList

internal const val TAG = "KaniyomiApkExt"

private const val ANIME_PREFIX = "apk-anime::"
private const val MANGA_PREFIX = "apk-manga::"

/** An extension whose code is running in the app. */
private class LoadedExtension(val candidate: ApkCandidate, val sources: Map<Long, Any>) {
    /** Its settings changed. Sources may have read them when created, so they are created again. */
    @Volatile
    var outdated = false
}

/** The settings of the source [id] while they are on screen. */
private class OpenPreferences(val id: String, val screen: SourcePreferenceScreen)

/** Runs [block] in [scope], and stops waiting for it after [timeoutMs]. */
internal suspend fun <T> withinTime(scope: CoroutineScope, timeoutMs: Long, block: suspend () -> T): T {
    // Not a child of the timeout: an extension stuck in blocking code cannot be cancelled.
    val work = scope.async { runCatching { block() } }
    val result = withTimeoutOrNull(timeoutMs) { work.await() }
    if (result == null) {
        work.cancel()
        throw ApkExtensionException("La extensión tardó demasiado en responder")
    }
    return result.getOrThrow()
}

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
    private val images = ApkImages(items)
    private val manga = MangaCalls(items, images)

    /** Guards changes to [loaded] and to the files of [loader]. */
    private val mutex = Mutex()
    private val loaded = ConcurrentHashMap<String, LoadedExtension>()
    private val classLoaders = CopyOnWriteArrayList<WeakReference<ExtensionClassLoader>>()

    @Volatile
    private var openPreferences: OpenPreferences? = null

    private val scope = CoroutineScope(
        SupervisorJob() + Dispatchers.IO +
            CoroutineExceptionHandler { _, e -> Log.e(TAG, "Uncaught extension error", e) },
    )

    init {
        HostGuard.shared.persistTo(File(app.filesDir, "host-cooldowns.json"))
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
        registerProtoBuf()
        surviveExtensionThreads()
    }

    @OptIn(ExperimentalSerializationApi::class)
    private fun registerProtoBuf() {
        Injekt.addSingleton<ProtoBuf>(ProtoBuf.Default)
    }

    /**
     * Runs [block] off the main thread and always calls exactly one of the callbacks: extensions
     * may throw anything, or block for ever. Without [timeoutMs], [block] must limit its own time.
     */
    fun <T : Any> run(
        onSuccess: (T) -> Unit,
        onError: (String) -> Unit,
        timeoutMs: Long? = CALL_TIMEOUT_MS,
        block: suspend ApkExtensionHost.() -> T,
    ) {
        scope.launch {
            val result = try {
                Result.success(if (timeoutMs == null) block() else withinTime(scope, timeoutMs) { block() })
            } catch (e: Throwable) {
                Log.e(TAG, "Extension call failed", e)
                Result.failure(e)
            }
            result.fold(onSuccess) { onError(describeWithFailure(it)) }
        }
    }

    /**
     * Adds the APK at `apkPath` to Kaniyomi. Without `apkPath` it adopts the extension `pkg` that is
     * already installed as an Android app. Fails, keeping any previous version, if it cannot run or
     * is not signed by a trusted repository. [onStage] receives `verify` and then `load`.
     */
    suspend fun install(args: JSONObject, onStage: (String) -> Unit = {}): JSONObject = mutex.withLock {
        onStage("verify")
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
        onStage("load")
        val extension = loader.store(source, meta) { load(it) }
        loaded[source.pkg] = extension
        closePreferences()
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
        closePreferences()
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
                describe(current?.let(::upToDate) ?: load(candidate).also { loaded[candidate.pkg] = it })
            } catch (e: Throwable) {
                Log.e(TAG, "Cannot load ${candidate.pkg}", e)
                val entry = describe(candidate, id = 0, name = loader.readMeta(candidate.pkg).text("name") ?: candidate.label)
                JSONArray().put(entry.put("error", describeExtensionError(e)).put("errorStack", failureStack(e)))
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
        }.also { result ->
            if (result is JSONObject) {
                val rows = result.optJSONArray("items")
                images.rememberCovers(sourceId, if (rows == null) listOf(result) else List(rows.length(), rows::getJSONObject))
            }
        }

    suspend fun writeImage(sourceId: String, kind: String, key: String, file: File): JSONObject =
        JSONObject().put("found", images.write(sourceId, withinTime(scope, CALL_TIMEOUT_MS) { findSource(sourceId) }, kind, key, file))

    /** A `HostCooldown[]` of `shared/types.ts`. */
    fun hostCooldowns() = JSONArray().also { array ->
        for (cooldown in HostGuard.shared.cooldowns()) {
            array.put(
                JSONObject()
                    .put("host", cooldown.host)
                    .put("until", cooldown.until)
                    .put("reason", cooldown.reason.id)
                    .put("strikes", cooldown.strikes)
                    .putOpt("httpStatus", cooldown.httpStatus)
                    .put("message", cooldown.message),
            )
        }
    }

    /** With the [mode] `trial`, only lets one request through. Without a [host], for all of them. */
    fun clearHostCooldown(host: String?, mode: String) =
        if (mode == "trial") HostGuard.shared.grantTrial(host) else HostGuard.shared.reset(host)

    /**
     * Settings of a source, as a `SourcePreference[]`. With [refresh], those of the screen that is
     * already open: extensions may change them on their own, e.g. once a login has finished.
     */
    suspend fun sourcePreferences(context: Context, sourceId: String, refresh: Boolean): JSONArray {
        val open = openPreferences(context, sourceId, reuse = refresh)
        return withContext(Dispatchers.Main) {
            if (open.screen.savedChanges()) markOutdated(sourceId)
            open.screen.describe()
        }
    }

    /** Changes one setting, unless the extension refuses. Returns a `SourcePreferenceChange`. */
    suspend fun setSourcePreference(context: Context, sourceId: String, id: String, value: Any?): JSONObject {
        val open = openPreferences(context, sourceId, reuse = true)
        return withContext(Dispatchers.Main) {
            val change = open.screen.change(id, value)
            // An extension may also save a value by itself and refuse it.
            if (open.screen.savedChanges() || change.accepted) markOutdated(sourceId)
            JSONObject()
                .put("accepted", change.accepted)
                .putOpt("message", change.message)
                .put("preferences", open.screen.describe())
        }
    }

    /** Forgets the open settings, and with them the activity they were created with. */
    fun closePreferences() {
        openPreferences = null
    }

    private suspend fun openPreferences(context: Context, sourceId: String, reuse: Boolean): OpenPreferences {
        openPreferences?.takeIf { reuse && it.id == sourceId }?.let { return it }
        val source = findSource(sourceId)
        val prefs = when (source) {
            is ConfigurableSource -> source.sourcePreferences()
            is ConfigurableAnimeSource -> source.sourcePreferences()
            else -> throw ApkExtensionException("La fuente no tiene ajustes")
        }
        prefs.all // Reads the file, which the main thread should not wait for.
        // On the main thread as upstream: extensions show toasts and create views.
        return withContext(Dispatchers.Main) {
            val screen = SourcePreferenceScreen(context, prefs) {
                when (source) {
                    is ConfigurableSource -> source.setupPreferenceScreen(it)
                    is ConfigurableAnimeSource -> source.setupPreferenceScreen(it)
                }
            }
            OpenPreferences(sourceId, screen).also { openPreferences = it }
        }
    }

    private fun markOutdated(sourceId: String) {
        loaded[sourceId.split("::")[1]]?.outdated = true
    }

    private suspend fun findSource(sourceId: String): Any {
        val parts = sourceId.split("::")
        val id = parts.getOrNull(2)?.toLongOrNull()
        if (parts.size != 3 || id == null || "${parts[0]}::" !in setOf(ANIME_PREFIX, MANGA_PREFIX)) {
            throw ApkExtensionException("Fuente no válida: $sourceId")
        }
        val pkg = parts[1]
        val extension = loaded[pkg]?.takeUnless { it.outdated } ?: mutex.withLock {
            loaded[pkg]?.let(::upToDate) ?: run {
                loader.recover()
                val candidate = loader.candidate(pkg)
                    ?: throw ApkExtensionException("La extensión $pkg no está instalada")
                load(candidate).also { loaded[pkg] = it }
            }
        }
        return extension.sources[id]
            ?: throw ApkExtensionException("La extensión $pkg ya no incluye esta fuente")
    }

    /**
     * Creates the sources of [extension] again if its settings changed. Upstream asks the user to
     * restart the app for the settings that a source only reads once. Call it with [mutex] locked.
     */
    private fun upToDate(extension: LoadedExtension): LoadedExtension {
        if (!extension.outdated) return extension
        return try {
            load(extension.candidate).also {
                loaded[extension.candidate.pkg] = it
                anime.closeServers("$ANIME_PREFIX${extension.candidate.pkg}::")
            }
        } catch (e: Throwable) {
            // A setting may break it. The old sources are the only way back to its settings screen.
            Log.e(TAG, "Cannot load ${extension.candidate.pkg} with its new settings", e)
            extension.outdated = false
            extension
        }
    }

    private fun load(candidate: ApkCandidate): LoadedExtension {
        val sources = loader.instantiate(candidate, ::track).associateBy {
            when (it) {
                is AnimeSource -> it.id
                else -> (it as Source).id
            }
        }
        if (sources.isEmpty()) throw ApkExtensionException("La extensión no contiene ninguna fuente")
        return LoadedExtension(candidate, sources)
    }

    /** Weakly, as every change of settings leaves one behind. */
    private fun track(classLoader: ExtensionClassLoader) {
        classLoaders.removeAll { it.get() == null }
        classLoaders.add(WeakReference(classLoader))
    }

    private fun describe(extension: LoadedExtension): JSONArray {
        val result = JSONArray()
        for ((id, source) in extension.sources) {
            val entry = when (source) {
                is AnimeSource -> describe(extension.candidate, id, source.name)
                    .put("lang", source.lang)
                    .put("baseUrl", orUnset { source.siteUrl })
                    .put("supportsLatest", source.supportsLatest)
                else -> describe(extension.candidate, id, (source as Source).name)
                    .put("lang", source.lang)
                    .put("baseUrl", orUnset { source.siteUrl })
                    .put("supportsLatest", source.supportsLatest)
            }
            if (source is ConfigurableSource || source is ConfigurableAnimeSource) entry.put("configurable", true)
            result.put(entry)
        }
        return result
    }

    /** A source may refuse to give its url until its settings have one, and is still listed. */
    private inline fun orUnset(url: () -> String): String = try {
        url()
    } catch (e: Exception) {
        Log.w(TAG, "Source without a url", e)
        ""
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
            .any { frame -> classLoaders.any { it.get()?.owns(frame.className) == true } }
    } catch (_: Throwable) {
        false
    }

    companion object {
        /** A source kept waiting longer than this is reported as failed. */
        const val CALL_TIMEOUT_MS = 120_000L

        @Volatile
        private var instance: ApkExtensionHost? = null

        /** See the member function. Does not start the host. */
        fun closePreferences() {
            instance?.closePreferences()
        }

        fun get(app: Application): ApkExtensionHost =
            instance ?: synchronized(this) { instance ?: ApkExtensionHost(app).also { instance = it } }
    }
}
