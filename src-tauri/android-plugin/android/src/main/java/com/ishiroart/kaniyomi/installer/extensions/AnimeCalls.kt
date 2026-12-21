@file:Suppress("DEPRECATION") // Extensions built for older versions of the API still need it.

package com.ishiroart.kaniyomi.installer.extensions

import android.util.Log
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
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap

/** Requests for hosters and for their videos that a source gets at once. */
private const val HOSTER_PARALLELISM = 6

/** Seasons whose episodes are requested at once. */
private const val SEASON_PARALLELISM = 3

private val HOSTER_METHODS = setOf("getHosterList", "hosterListRequest", "hosterListParse")

/** Maps Kaniyomi's source actions to an Aniyomi [AnimeSource]. */
internal class AnimeCalls(private val items: ItemStore) {

    /** Local servers of the sources that rewrite their streams, kept while the app runs. */
    private val servers = ConcurrentHashMap<String, HttpServer>()

    /** By source, so that a slow one does not hold up the others. */
    private val hosterPermits = ConcurrentHashMap<String, Semaphore>()

    /**
     * The detail screen asks for details and episodes at the same time, which extensions may not expect
     * for the same title (see [MangaCalls]), and several screens may ask for the same thing.
     */
    private val calls = KeyedCalls()

    /** Stops the servers of the sources whose id starts with [prefix], which are about to be replaced. */
    fun closeServers(prefix: String) {
        for (id in servers.keys.filter { it.startsWith(prefix) }) servers.remove(id)?.stop()
    }

    suspend fun call(sourceId: String, source: AnimeSource, action: String, params: JSONObject): Any = when (action) {
        "popular" -> list(sourceId, source, source.getPopularAnime(params.page()))
        "latest" -> {
            if (!source.supportsLatest) throw ApkExtensionException("La fuente no tiene lista de recientes")
            list(sourceId, source, source.getLatestUpdates(params.page()))
        }
        "search" -> list(
            sourceId,
            source,
            source.getSearchAnime(
                params.page(),
                params.optString("query").trim(),
                FilterJson.applyAnime(source.getFilterList(), params.optJSONArray("filters")),
            ),
        )
        "filters" -> FilterJson.fromAnime(source.getFilterList())
        "details" -> {
            val url = params.requireText("mediaUrl")
            calls.shared("details\n$sourceId\n$url") {
                calls.oneAtATime("$sourceId\n$url") { toItem(sourceId, source, details(sourceId, source, url)) }
            }
        }
        "chapters" -> {
            val url = params.requireText("mediaUrl")
            calls.shared("chapters\n$sourceId\n$url") {
                calls.oneAtATime("$sourceId\n$url") { episodes(sourceId, source, url) }
            }
        }
        "videos" -> {
            val url = params.requireText("episodeUrl")
            calls.shared("videos\n$sourceId\n$url") { videos(sourceId, source, url) }
        }
        else -> unknownAction(action)
    }

    private fun list(sourceId: String, source: AnimeSource, page: AnimesPage): JSONObject {
        val animes = page.animes.distinctBy { it.url }
        items.save(sourceId, ItemStore.Kind.MEDIA, animes.associate { it.url to it.toState() })
        return JSONObject()
            .put("items", animes.map { toItem(sourceId, source, it) }.toJsonArray())
            .put("hasNextPage", page.hasNextPage)
    }

    private suspend fun details(sourceId: String, source: AnimeSource, url: String): SAnime {
        val known = restoreAnime(sourceId, url)
        val fresh = source.getAnimeEpisodeUpdate(known, emptyList(), fetchDetails = true, fetchEpisodes = false).anime
        val anime = merge(known, fresh)
        items.save(sourceId, ItemStore.Kind.MEDIA, mapOf(url to anime.toState()))
        return anime
    }

    private suspend fun episodes(sourceId: String, source: AnimeSource, url: String): JSONArray {
        val anime = restoreAnime(sourceId, url)
        val seasons = if (hasSeasons(sourceId, source, anime)) {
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
        items.save(sourceId, ItemStore.Kind.ITEM, unique.associate { it.url to it.toState() })
        return unique.map {
            chapterOrEpisode(
                sourceId = sourceId,
                mediaUrl = url,
                lang = source.lang,
                url = it.url,
                name = it.name,
                number = recognizeNumber(anime.title, it.name, it.episode_number),
                dateUpload = it.date_upload,
                scanlator = it.scanlator,
            )
        }.toJsonArray()
    }

    private suspend fun episodesOf(source: AnimeSource, anime: SAnime): List<SEpisode> {
        val episodes =
            source.getAnimeEpisodeUpdate(anime, emptyList(), fetchDetails = false, fetchEpisodes = true).episodes
        if (source is AnimeHttpSource) episodes.forEach { source.prepareNewEpisode(it, anime) }
        return episodes
    }

    /** Only the details tell, so an entry opened straight from the library may need them first. */
    private suspend fun hasSeasons(sourceId: String, source: AnimeSource, anime: SAnime): Boolean {
        if (anime.fetch_type == FetchType.Seasons) return true
        if (anime.initialized || !source.overrides(setOf("getSeasonList", "seasonListParse", "getAnimeSeasonUpdate"))) {
            return false
        }
        return attempt { details(sourceId, source, anime.url) }.getOrNull()?.fetch_type == FetchType.Seasons
    }

    private suspend fun videos(sourceId: String, source: AnimeSource, url: String): JSONArray {
        val episode = restoreEpisode(sourceId, url)
        val http = source as? AnimeHttpSource
            ?: throw ApkExtensionException("La fuente no ofrece videos por internet")
        val hosters = hosters(http, episode)

        // Lazy hosters are slow or rate limited: only worth it when there is nothing else.
        val (lazy, eager) = hosters.partition { it.lazy }
        val permits = hosterPermits.getOrPut(sourceId) { Semaphore(HOSTER_PARALLELISM) }
        var results = eager.mapAsync { attempt { videosOf(http, it, permits) } }
        if (results.all { it.getOrNull().isNullOrEmpty() }) {
            results = results + lazy.mapAsync { attempt { videosOf(http, it, permits) } }
        }
        val found = results.flatMap { it.getOrNull().orEmpty() }
        val playable = found.filter { (_, video) -> video.videoUrl.startsWith("http", ignoreCase = true) }
        if (playable.isEmpty()) {
            results.firstNotNullOfOrNull { it.exceptionOrNull() }?.let { throw it }
            throw ApkExtensionException(
                if (found.isEmpty()) "No se encontraron videos para este episodio" else "Kaniyomi no puede reproducir torrents",
            )
        }
        return playable
            .sortedByDescending { (_, video) -> video.preferred } // Stable: keeps the source's order.
            .map { (hoster, video) -> toVideo(hoster, withLocalServer(sourceId, http, video), http) }
            .toJsonArray()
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

    private fun withLocalServer(sourceId: String, source: AnimeHttpSource, video: Video): Video {
        if (!video.usesHttpServer()) return video
        val server = servers.getOrPut(sourceId) {
            source.createHttpServer() ?: throw ApkExtensionException("La fuente no pudo preparar el video")
        }
        synchronized(server) { if (!server.isRunning()) server.start() }
        if (!server.isRunning()) throw ApkExtensionException("La fuente no pudo iniciar su servidor local")
        return video.copyHttpServer(server.listeningPort)
    }

    /** A `VideoSource` of `shared/types.ts`. */
    private fun toVideo(hoster: Hoster, video: Video, source: AnimeHttpSource): JSONObject {
        val subtitles = video.subtitleTracks.filter { it.url.isNotBlank() }.map {
            JSONObject().put("url", it.url).put("lang", it.lang).put("label", it.lang)
        }
        return JSONObject()
            .put("url", video.videoUrl)
            .put("quality", video.videoTitle.ifBlank { video.resolution?.let { "${it}p" } ?: "Video" })
            .putOpt("server", hoster.hosterName.takeIf { it.isNotBlank() && it != Hoster.NO_HOSTER_LIST })
            .put("isHls", video.videoUrl.contains("m3u8", ignoreCase = true))
            .putOpt("headers", (video.headers ?: source.headers).toVideoHeaderJson().takeIf { it.length() > 0 })
            .putOpt("subtitles", subtitles.takeIf { it.isNotEmpty() }?.toJsonArray())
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
        Log.w(TAG, "Extension step failed", e)
        Result.failure(e)
    }

    private fun toItem(sourceId: String, source: AnimeSource, anime: SAnime) = mediaItem(
        sourceId = sourceId,
        type = "anime",
        lang = source.lang,
        headers = (source as? AnimeHttpSource)?.headers,
        url = anime.url,
        title = orEmpty { anime.title },
        thumbnailUrl = absoluteUrl(anime.thumbnail_url, source.siteUrl),
        author = anime.author,
        artist = anime.artist,
        description = anime.description,
        genres = anime.getGenres(),
        status = anime.status,
    )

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

    private fun SAnime.toState() = JSONObject()
        .put("title", orEmpty { title })
        .putOpt("thumbnail", thumbnail_url)
        .putOpt("author", author)
        .putOpt("artist", artist)
        .putOpt("description", description)
        .putOpt("genre", genre)
        .put("status", status)
        .put("seasons", fetch_type == FetchType.Seasons)
        .put("initialized", initialized)
        .putOpt("memo", memo.takeIf { it.isNotEmpty() }?.toString())

    private fun restoreAnime(sourceId: String, url: String): SAnime = SAnime.create().also {
        val state = items.load(sourceId, ItemStore.Kind.MEDIA, url) ?: JSONObject()
        it.url = url
        it.title = state.optString("title")
        it.thumbnail_url = state.text("thumbnail")
        it.author = state.text("author")
        it.artist = state.text("artist")
        it.description = state.text("description")
        it.genre = state.text("genre")
        it.status = state.optInt("status")
        it.fetch_type = if (state.optBoolean("seasons")) FetchType.Seasons else FetchType.Episodes
        it.initialized = state.optBoolean("initialized")
        memoOf(state)?.let { memo -> it.memo = memo }
    }

    private fun SEpisode.toState() = JSONObject()
        .put("name", name)
        .put("number", episode_number.toString())
        .put("date", date_upload)
        .putOpt("scanlator", scanlator)
        .putOpt("memo", memo.takeIf { it.isNotEmpty() }?.toString())

    private fun restoreEpisode(sourceId: String, url: String): SEpisode = SEpisode.create().also {
        val state = items.load(sourceId, ItemStore.Kind.ITEM, url) ?: JSONObject()
        it.url = url
        it.name = state.optString("name")
        it.episode_number = state.text("number")?.toFloatOrNull() ?: -1f
        it.date_upload = state.optLong("date")
        it.scanlator = state.text("scanlator")
        memoOf(state)?.let { memo -> it.memo = memo }
    }
}
