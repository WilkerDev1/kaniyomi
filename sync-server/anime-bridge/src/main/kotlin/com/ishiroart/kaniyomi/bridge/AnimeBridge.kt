package com.ishiroart.kaniyomi.bridge

import android.app.Application
import eu.kanade.tachiyomi.animesource.AnimeSource
import eu.kanade.tachiyomi.animesource.online.AnimeHttpSource
import eu.kanade.tachiyomi.network.JavaScriptEngine
import eu.kanade.tachiyomi.network.NetworkHelper
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
import org.bouncycastle.jce.provider.BouncyCastleProvider
import uy.kohesive.injekt.Injekt
import uy.kohesive.injekt.api.addSingleton
import java.nio.file.Files
import java.nio.file.Path
import java.security.Security
import kotlin.io.path.deleteIfExists

/** Extensions kept in memory. Each takes a few MiB, and using another one again takes about 0.1 s. */
private const val MAX_LOADED = 16

/** An extension whose code is running in the bridge. */
private class LoadedExtension(val sources: Map<Long, AnimeSource>)

/** The [MAX_LOADED] most recently used extensions. The JVM unloads the others once their calls end. */
private class LoadedExtensions {
    private val entries = object : LinkedHashMap<String, LoadedExtension>(16, 0.75f, true) {
        override fun removeEldestEntry(eldest: Map.Entry<String, LoadedExtension>) = size > MAX_LOADED
    }

    @Synchronized
    operator fun get(pkg: String): LoadedExtension? = entries[pkg]

    @Synchronized
    operator fun set(pkg: String, extension: LoadedExtension) {
        entries[pkg] = extension
    }

    @Synchronized
    fun remove(pkg: String) {
        entries.remove(pkg)
    }
}

/**
 * Installs and runs Aniyomi extension APKs on a plain JVM.
 *
 * The classes under `eu.kanade.tachiyomi`, `uy.kohesive.injekt`, `android` and `androidx` are the API
 * those APKs were compiled against.
 *
 * Extensions are not sandboxed from the bridge. The container is the sandbox.
 */
class AnimeBridge internal constructor(
    private val dataDir: Path,
    /** SHA-256 of the certificates whose APKs can be installed. Empty disables installation. */
    private val trustedSigners: Set<String> = emptySet(),
    private val downloader: ApkDownloader = ApkDownloader(),
) {
    constructor(dataDir: Path, trustedSigners: Set<String>) : this(dataDir, trustedSigners, ApkDownloader())

    private val store = ExtensionStore(dataDir.resolve("extensions"))
    private val items = ItemStore(dataDir.resolve("items"))
    private val calls = AnimeCalls(items)

    /** Guards changes to [installed], to [loaded] and to the files of [store]. */
    private val mutex = Mutex()

    @Volatile
    private var installed: Map<String, StoredExtension> = emptyMap()

    /** Filled in when a source is first used, to save memory. */
    private val loaded = LoadedExtensions()

    init {
        // Android's default provider. Extensions ask for "AES/CBC/PKCS7Padding", which the JDK lacks.
        if (Security.getProvider(BouncyCastleProvider.PROVIDER_NAME) == null) Security.addProvider(BouncyCastleProvider())
        HostGuard.shared.persistTo(dataDir.resolve("host-cooldowns.json").toFile())
        val app = BridgeApplication(dataDir)
        Injekt.addSingleton<Application>(app)
        Injekt.addSingleton<NetworkHelper>(NetworkHelper(app))
        Injekt.addSingleton<JavaScriptEngine>(JavaScriptEngine(app))
        Injekt.addSingleton<Json>(
            Json {
                ignoreUnknownKeys = true
                isLenient = true
                explicitNulls = false
            },
        )
        installed = store.readAll().associateBy { it.pkg }
    }

    /** Two packages may implement the same source: the first one is used. */
    fun sources(): List<ExtensionMeta> = installed.values.flatMap { it.sources }.distinctBy { it.id }

    fun extensions(): List<ExtensionInfo> = installed.values.map {
        ExtensionInfo(it.pkg, it.name, it.version, it.iconUrl, it.nsfw, it.sources)
    }

    /** Adds or updates an extension. Fails, keeping any previous version, if it cannot run. */
    suspend fun install(request: InstallRequest): InstallResult {
        if (trustedSigners.isEmpty()) {
            throw BridgeException(403, "El servidor no tiene certificados de autores de confianza configurados")
        }
        val url = checkApkUrl(request.apkUrl)
        val pkg = checkPkg(request.pkg)
        val temp = Files.createTempFile(Files.createDirectories(dataDir.resolve("tmp")), "download", ".apk")
        try {
            downloader.download(url, temp)
            // One at a time: translating the code is what needs the most memory.
            return mutex.withLock { install(request, pkg, temp) }
        } finally {
            temp.deleteIfExists()
        }
    }

    private fun install(request: InstallRequest, pkg: String, download: Path): InstallResult {
        val apk = ApkPackage.read(download)
        if (apk.pkg != pkg) throw BridgeException(422, "El APK contiene ${apk.pkg}, no $pkg")
        if (!trustedSigners.containsAll(apk.signers)) {
            throw BridgeException(403, "El servidor no confía en el autor de esta extensión")
        }
        installed[pkg]?.let {
            if (it.signers != apk.signers) {
                throw BridgeException(
                    409,
                    "La extensión está firmada por otro autor que la instalada. Desinstálala primero si confías en ella.",
                )
            }
        }

        val directory = store.stage(pkg)
        try {
            apk.translateTo(store.jar(directory))
            Files.copy(download, store.apk(directory))
            val draft = StoredExtension(
                pkg = pkg,
                name = request.name?.ifBlank { null } ?: apk.name,
                version = apk.versionName.ifBlank { request.version.orEmpty() },
                versionCode = apk.versionCode,
                iconUrl = request.iconUrl?.ifBlank { null },
                nsfw = apk.nsfw,
                signers = apk.signers,
                sourceClasses = apk.sourceClasses,
                directory = directory.fileName.toString(),
            )
            val running = load(draft)
            val extension = draft.copy(sources = running.sources.map { (id, source) -> describe(draft, id, source, request.lang) })
            store.commit(extension)
            installed = (installed + (pkg to extension)).toSortedMap()
            loaded[pkg] = running
            log.info("Installed $pkg ${extension.version} with ${extension.sources.size} source(s)")
            return InstallResult(pkg = pkg, sources = extension.sources)
        } catch (e: Throwable) {
            store.discard(directory)
            throw e
        }
    }

    suspend fun uninstall(pkg: String): UninstallResult = mutex.withLock {
        val extension = installed[checkPkg(pkg)] ?: throw notFound("La extensión $pkg no está instalada")
        store.delete(pkg)
        installed = installed - pkg
        loaded.remove(pkg)
        val remaining = sources().mapTo(HashSet()) { it.id }
        extension.sources.filter { it.id !in remaining }.forEach { items.forget(it.numericId) }
        log.info("Uninstalled $pkg")
        UninstallResult(pkg = pkg)
    }

    suspend fun popular(sourceId: String, page: Int): MediaPage = find(sourceId).let { (id, source) -> calls.popular(id, source, page) }
    suspend fun latest(sourceId: String, page: Int): MediaPage = find(sourceId).let { (id, source) -> calls.latest(id, source, page) }
    suspend fun search(sourceId: String, query: String, page: Int, filters: org.json.JSONArray? = null): MediaPage =
        find(sourceId).let { (id, source) -> calls.search(id, source, query, page, filters) }

    suspend fun filters(sourceId: String) = find(sourceId).let { (_, source) -> calls.filters(source) }

    suspend fun details(sourceId: String, url: String): MediaItem = find(sourceId).let { (id, source) -> calls.details(id, source, url) }
    suspend fun episodes(sourceId: String, url: String): List<ChapterOrEpisode> =
        find(sourceId).let { (id, source) -> calls.episodes(id, source, url) }

    suspend fun videos(sourceId: String, url: String): List<VideoSource> = find(sourceId).let { (id, source) -> calls.videos(id, source, url) }

    /** [sourceId] with or without its prefix. */
    private suspend fun find(sourceId: String): Pair<Long, AnimeSource> {
        val id = sourceId.removePrefix(SOURCE_PREFIX).toLongOrNull() ?: throw notFound("Fuente no válida: $sourceId")
        val pkg = owner(id)
        val extension = loaded[pkg] ?: mutex.withLock {
            // It may have been replaced or uninstalled while waiting.
            owner(id).let { loaded[it] ?: load(installed.getValue(it)).also { extension -> loaded[it] = extension } }
        }
        return id to (extension.sources[id] ?: throw notFound("La extensión $pkg ya no incluye esta fuente"))
    }

    private fun owner(id: Long): String =
        installed.values.firstOrNull { e -> e.sources.any { it.numericId == id } }?.pkg
            ?: throw notFound("La fuente $SOURCE_PREFIX$id no está instalada")

    private fun load(extension: StoredExtension) =
        LoadedExtension(store.instantiate(extension).associateBy { it.id })

    private fun describe(extension: StoredExtension, id: Long, source: AnimeSource, lang: String?) = ExtensionMeta(
        id = "$SOURCE_PREFIX$id",
        name = source.name,
        lang = source.lang.ifBlank { lang.orEmpty() }.ifBlank { "all" },
        version = extension.version,
        baseUrl = (source as? AnimeHttpSource)?.baseUrl.orEmpty(),
        iconUrl = extension.iconUrl,
        supportsLatest = source.supportsLatest,
        nsfw = extension.nsfw,
        apkPkg = extension.pkg,
    )

    private val ExtensionMeta.numericId: Long get() = id.removePrefix(SOURCE_PREFIX).toLong()
}
