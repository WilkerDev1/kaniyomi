@file:Suppress("DEPRECATION") // Extensions built for older versions of the API still need it.

package com.ishiroart.kaniyomi.bridge

import eu.kanade.tachiyomi.animesource.AnimeSource
import eu.kanade.tachiyomi.animesource.model.AnimesPage
import eu.kanade.tachiyomi.animesource.model.FetchType
import eu.kanade.tachiyomi.animesource.model.Hoster
import eu.kanade.tachiyomi.animesource.model.HttpServer
import eu.kanade.tachiyomi.animesource.model.SAnime
import eu.kanade.tachiyomi.animesource.model.SEpisode
import eu.kanade.tachiyomi.animesource.model.Video
import eu.kanade.tachiyomi.animesource.online.AnimeHttpSource
import eu.kanade.tachiyomi.animesource.online.ParsedAnimeHttpSource
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import okhttp3.Headers
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.util.concurrent.ConcurrentHashMap

/** Requests for hosters and for their videos that a source gets at once. */
private const val HOSTER_PARALLELISM = 6

/** Seasons whose episodes are requested at once. */
private const val SEASON_PARALLELISM = 3

private val HOSTER_METHODS = setOf("getHosterList", "hosterListRequest", "hosterListParse")

/** Set by the HTTP client that sends the request, so they must not travel with a url. */
private val TRANSPORT_HEADERS =
    setOf("accept-encoding", "cache-control", "connection", "content-length", "host", "transfer-encoding")

/** Maps the bridge's API to an Aniyomi [AnimeSource]. The `id` is the one that the source computes. */
internal class AnimeCalls(private val items: ItemStore) {

    /** Local servers of the sources that rewrite their streams, kept while the bridge runs. */
    private val servers = ConcurrentHashMap<Long, HttpServer>()

    /** By source, so that a slow one does not hold up the others. */
    private val hosterPermits = ConcurrentHashMap<Long, Semaphore>()

    /**
     * Every user shares the address of the server, so the same request is sent once for all of them.
     * Details and episodes of a title never overlap, which extensions may not expect.
     */
    private val calls = KeyedCalls()

    suspend fun popular(id: Long, source: AnimeSource, page: Int): MediaPage =
        calls.shared("popular\n$id\n$page") { list(id, source, source.getPopularAnime(page)) }

    suspend fun latest(id: Long, source: AnimeSource, page: Int): MediaPage {
        if (!source.supportsLatest) throw badRequest("La fuente no tiene lista de recientes")
        return calls.shared("latest\n$id\n$page") { list(id, source, source.getLatestUpdates(page)) }
    }

    suspend fun search(id: Long, source: AnimeSource, query: String, page: Int, filters: org.json.JSONArray? = null): MediaPage =
        calls.shared("search\n$id\n$page\n$query\n${filters ?: ""}") {
            list(id, source, source.getSearchAnime(page, query, FilterJson.applyAnime(source.getFilterList(), filters)))
        }

    fun filters(source: AnimeSource) = FilterJson.fromAnime(source.getFilterList())

    private fun list(id: Long, source: AnimeSource, page: AnimesPage): MediaPage {
        val animes = page.animes.distinctBy { it.url }
        items.saveAnime(id, animes.associate { it.url to it.toState() })
        return MediaPage(animes.map { toItem(id, source, it) }, page.hasNextPage)
    }

    suspend fun details(id: Long, source: AnimeSource, url: String): MediaItem = calls.shared("details\n$id\n$url") {
        calls.oneAtATime("$id\n$url") { toItem(id, source, fetchDetails(id, source, url)) }
    }

    private suspend fun fetchDetails(id: Long, source: AnimeSource, url: String): SAnime {
        val known = restoreAnime(id, url)
        val fresh = source.getAnimeEpisodeUpdate(known, emptyList(), fetchDetails = true, fetchEpisodes = false).anime
        val anime = merge(known, fresh)
        items.saveAnime(id, mapOf(url to anime.toState()))
        return anime
    }

    suspend fun episodes(id: Long, source: AnimeSource, url: String): List<ChapterOrEpisode> = calls.shared("episodes\n$id\n$url") {
        calls.oneAtATime("$id\n$url") { fetchEpisodes(id, source, url) }
    }

    private suspend fun fetchEpisodes(id: Long, source: AnimeSource, url: String): List<ChapterOrEpisode> {
        val anime = restoreAnime(id, url)
        val seasons = if (hasSeasons(id, source, anime)) {
            source.getAnimeSeasonUpdate(anime, emptyList(), fetchDetails = false, fetchSeasons = true).seasons
        } else {
            null
        }
        // Kaniyomi has no seasons: their episodes become one list, each with its season's name.
        val episodes = seasons
            ?.mapParallel(SEASON_PARALLELISM) { season ->
                episodesOf(source, season).onEach { it.name = "${orEmpty { season.title }} · ${it.name}".removePrefix(" · ") }
            }
            ?.flatten()
            ?: episodesOf(source, anime)

        val unique = episodes.distinctBy { it.url }
        items.saveEpisodes(id, unique.associate { it.url to it.toState() })
        return unique.map {
            ChapterOrEpisode(
                id = "$SOURCE_PREFIX$id::$url::${it.url}",
                sourceId = "$SOURCE_PREFIX$id",
                mediaUrl = url,
                url = it.url,
                name = it.name,
                number = recognizeNumber(anime.title, it.name, it.episode_number),
                dateUpload = it.date_upload.takeIf { date -> date > 0 },
                scanlator = it.scanlator?.ifBlank { null },
                lang = source.lang,
            )
        }
    }

    private suspend fun episodesOf(source: AnimeSource, anime: SAnime): List<SEpisode> {
        val episodes =
            source.getAnimeEpisodeUpdate(anime, emptyList(), fetchDetails = false, fetchEpisodes = true).episodes
        if (source is AnimeHttpSource) episodes.forEach { source.prepareNewEpisode(it, anime) }
        return episodes
    }

    /** Only the details tell, so an entry opened straight from the library may need them first. */
    private suspend fun hasSeasons(id: Long, source: AnimeSource, anime: SAnime): Boolean {
        if (anime.fetch_type == FetchType.Seasons) return true
        if (anime.initialized || !source.overrides(setOf("getSeasonList", "seasonListParse", "getAnimeSeasonUpdate"))) {
            return false
        }
        return attempt { fetchDetails(id, source, anime.url) }.getOrNull()?.fetch_type == FetchType.Seasons
    }

    suspend fun videos(id: Long, source: AnimeSource, url: String): List<VideoSource> =
        calls.shared("videos\n$id\n$url") { fetchVideos(id, source, url) }

    private suspend fun fetchVideos(id: Long, source: AnimeSource, url: String): List<VideoSource> {
        val episode = restoreEpisode(id, url)
        val http = source as? AnimeHttpSource ?: throw badRequest("La fuente no ofrece videos por internet")
        val hosters = hosters(http, episode)

        // Lazy hosters are slow or rate limited: only worth it when there is nothing else.
        val (lazy, eager) = hosters.partition { it.lazy }
        val permits = hosterPermits.getOrPut(id) { Semaphore(HOSTER_PARALLELISM) }
        var results = eager.mapAsync { attempt { videosOf(http, it, permits) } }
        if (results.all { it.getOrNull().isNullOrEmpty() }) {
            results = results + lazy.mapAsync { attempt { videosOf(http, it, permits) } }
        }
        val found = results.flatMap { it.getOrNull().orEmpty() }
            .map { (hoster, video) -> hoster to withLocalServer(id, http, video) }
        val playable = found.map { (hoster, video) -> hoster to publishLocal(video) }
            .filter { (_, video) -> isReachable(video.videoUrl) }
        if (playable.isEmpty()) {
            results.firstNotNullOfOrNull { it.exceptionOrNull() }?.let { throw it }
            throw when {
                found.isEmpty() -> notFound("No se encontraron videos para este episodio")
                found.any { (_, video) -> video.videoUrl.startsWith("http", ignoreCase = true) } ->
                    sourceFailed("Los videos de esta fuente necesitan un servidor local que el puente no pudo iniciar")
                else -> sourceFailed("Kaniyomi no puede reproducir torrents")
            }
        }
        return playable
            .sortedByDescending { (_, video) -> video.preferred } // Stable: keeps the source's order.
            .map { (hoster, video) -> toVideo(hoster, video, http) }
    }

    private fun withLocalServer(id: Long, source: AnimeHttpSource, video: Video): Video {
        if (!video.usesHttpServer()) return video
        val server = servers[id] ?: source.createHttpServer()?.also { servers[id] = it } ?: return video
        synchronized(server) { if (!server.isRunning()) server.start() }
        if (!server.isRunning()) return video
        return video.copyHttpServer(server.listeningPort)
    }

    /** Local streams leave through the bridge, so a player on another machine can open them. */
    private fun publishLocal(video: Video): Video {
        if (!isStartedLocal(video.videoUrl) && video.subtitleTracks.none { isStartedLocal(it.url) } && video.audioTracks.none { isStartedLocal(it.url) }) {
            return video
        }
        return video.copy(
            videoUrl = LocalStream.publish(video.videoUrl),
            subtitleTracks = video.subtitleTracks.map { it.copy(url = LocalStream.publish(it.url)) },
            audioTracks = video.audioTracks.map { it.copy(url = LocalStream.publish(it.url)) },
        )
    }

    private suspend fun hosters(source: AnimeHttpSource, episode: SEpisode): List<Hoster> =
        if (source.overrides(HOSTER_METHODS)) {
            source.run { getHosterList(episode).sortHosters() }
        } else {
            // extensions-lib 14: a flat list of videos.
            listOf(Hoster(hosterName = Hoster.NO_HOSTER_LIST, videoList = source.getVideoList(episode), internalData = ""))
        }

    /**
     * Videos of [hoster] with their final url. Those that cannot be resolved are dropped. Each step takes
     * one of the [permits] and none is kept between them, as the videos of every hoster share them.
     */
    private suspend fun videosOf(source: AnimeHttpSource, hoster: Hoster, permits: Semaphore): List<Pair<Hoster, Video>> {
        val videos = hoster.videoList ?: permits.withPermit { source.getVideoList(hoster) }
        val resolved = source.run { videos.sortVideos() }.mapAsync { video ->
            attempt {
                permits.withPermit {
                    // The old constructor stores a missing url as "null", see Video.
                    val withUrl = if (video.videoUrl == "null") video.also { it.videoUrl = source.getVideoUrl(it) } else video
                    if (withUrl.initialized) withUrl else source.resolveVideo(withUrl)
                }
            }
        }
        val usable = resolved.mapNotNull { it.getOrNull() }.filter { it.videoUrl.isNotBlank() && it.videoUrl != "null" }
        if (usable.isEmpty()) resolved.firstNotNullOfOrNull { it.exceptionOrNull() }?.let { throw it }
        return usable.map { hoster to it }
    }

    private fun toVideo(hoster: Hoster, video: Video, source: AnimeHttpSource) = VideoSource(
        url = video.videoUrl,
        quality = video.videoTitle.ifBlank { video.resolution?.let { "${it}p" } ?: "Video" },
        server = hoster.hosterName.takeIf { it.isNotBlank() && it != Hoster.NO_HOSTER_LIST },
        isHls = video.videoUrl.contains("m3u8", ignoreCase = true),
        headers = (video.headers ?: source.headers).toMap(),
        subtitles = video.subtitleTracks.filter { isReachable(it.url) }
            .map { SubtitleTrack(url = it.url, lang = it.lang, label = it.lang) }
            .ifEmpty { null },
    )

    /**
     * Whether the player can open [url]. Local streams are published as `/api/local-stream`.
     * Unstarted `localhost` urls and files stay unreachable.
     */
    private fun isReachable(url: String): Boolean {
        if (url.startsWith(LocalStream.PATH)) return true
        val host = url.toHttpUrlOrNull()?.host ?: return false
        return host != "localhost" && host != "::1" && host != "0.0.0.0" && !host.matches(Regex("""127\.\d+\.\d+\.\d+"""))
    }

    private fun isStartedLocal(url: String): Boolean {
        val parsed = url.toHttpUrlOrNull() ?: return false
        val host = parsed.host
        val local = host == "localhost" || host == "::1" || host == "0.0.0.0" || host.matches(Regex("""127\.\d+\.\d+\.\d+"""))
        return local && parsed.port != 1
    }

    /** Whether the extension itself, not the shim, defines any of these [methods]. */
    private fun AnimeSource.overrides(methods: Set<String>): Boolean =
        generateSequence<Class<*>>(javaClass) { it.superclass }
            .takeWhile { it != AnimeHttpSource::class.java && it != ParsedAnimeHttpSource::class.java }
            .any { c -> c.declaredMethods.any { it.name in methods } }

    /** Like [runCatching], but lets the cancellation of the whole call through. */
    private suspend fun <T> attempt(block: suspend () -> T): Result<T> = try {
        Result.success(block())
    } catch (e: Throwable) {
        currentCoroutineContext().ensureActive()
        log.warn("Extension step failed: $e")
        Result.failure(e)
    }

    private fun toItem(id: Long, source: AnimeSource, anime: SAnime) = MediaItem(
        id = "$SOURCE_PREFIX$id::${anime.url}",
        sourceId = "$SOURCE_PREFIX$id",
        url = anime.url,
        title = orEmpty { anime.title },
        thumbnailUrl = absoluteUrl(anime.thumbnail_url, (source as? AnimeHttpSource)?.baseUrl.orEmpty()),
        author = anime.author?.ifBlank { null },
        artist = anime.artist?.ifBlank { null },
        description = anime.description?.ifBlank { null },
        genres = anime.getGenres()?.ifEmpty { null },
        status = statusName(anime.status),
        lang = source.lang,
        headers = (source as? AnimeHttpSource)?.headers?.toMap(),
    )

    private fun statusName(status: Int) = when (status) {
        SAnime.ONGOING -> "ONGOING"
        SAnime.COMPLETED, SAnime.PUBLISHING_FINISHED -> "COMPLETED"
        SAnime.LICENSED -> "LICENSED"
        SAnime.CANCELLED -> "CANCELLED"
        SAnime.ON_HIATUS -> "HIATUS"
        else -> "UNKNOWN"
    }

    /** [fresh] often has no url or title: sources only fill in what the details page adds. */
    private fun merge(known: SAnime, fresh: SAnime): SAnime = known.copy().also {
        it.title = orEmpty { fresh.title }.ifBlank { known.title }
        it.thumbnail_url = fresh.thumbnail_url?.ifBlank { null } ?: known.thumbnail_url
        it.author = fresh.author
        it.artist = fresh.artist
        it.description = fresh.description
        it.genre = fresh.genre
        it.status = fresh.status
        it.fetch_type = fresh.fetch_type
        it.season_number = fresh.season_number
        if (fresh.memo.isNotEmpty()) it.memo = fresh.memo
        it.initialized = true
    }

    private fun SAnime.toState() = AnimeState(
        title = orEmpty { title },
        thumbnail = thumbnail_url,
        author = author,
        artist = artist,
        description = description,
        genre = genre,
        status = status,
        seasons = fetch_type == FetchType.Seasons,
        initialized = initialized,
        memo = memo.ifEmpty { null },
    )

    private fun restoreAnime(id: Long, url: String): SAnime = SAnime.create().also {
        val state = items.anime(id, url)
        it.url = url
        it.title = state.title
        it.thumbnail_url = state.thumbnail
        it.author = state.author
        it.artist = state.artist
        it.description = state.description
        it.genre = state.genre
        it.status = state.status
        it.fetch_type = if (state.seasons) FetchType.Seasons else FetchType.Episodes
        it.initialized = state.initialized
        if (state.memo != null) it.memo = state.memo
    }

    private fun SEpisode.toState() = EpisodeState(
        name = name,
        number = episode_number.takeIf(Float::isFinite) ?: -1f,
        date = date_upload,
        scanlator = scanlator,
        memo = memo.ifEmpty { null },
    )

    private fun restoreEpisode(id: Long, url: String): SEpisode = SEpisode.create().also {
        val state = items.episode(id, url)
        it.url = url
        it.name = state.name
        it.episode_number = state.number
        it.date_upload = state.date
        it.scanlator = state.scanlator
        if (state.memo != null) it.memo = state.memo
    }
}

private fun Headers.toMap(): Map<String, String>? = filter { (name, _) -> name.lowercase() !in TRANSPORT_HEADERS }.toMap().ifEmpty { null }

/** Sources should return absolute urls for images, but some do not. */
private fun absoluteUrl(url: String?, site: String): String? = when {
    url.isNullOrBlank() -> null
    url.startsWith("//") -> "https:$url"
    url.startsWith("/") && site.isNotEmpty() -> site.trimEnd('/') + url
    else -> url
}

/** `lateinit` properties throw when the extension never set them. */
private inline fun orEmpty(read: () -> String): String = try {
    read()
} catch (_: UninitializedPropertyAccessException) {
    ""
}

/** Like [map], running all at once and keeping the order. */
private suspend fun <T, R> List<T>.mapAsync(transform: suspend (T) -> R): List<R> =
    coroutineScope { map { async { transform(it) } }.awaitAll() }

/** Like [map], running up to [parallelism] at once and keeping the order. */
private suspend fun <T, R> List<T>.mapParallel(parallelism: Int, transform: suspend (T) -> R): List<R> = coroutineScope {
    val permits = Semaphore(parallelism)
    map { async { permits.withPermit { transform(it) } } }.awaitAll()
}
