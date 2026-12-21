package com.ishiroart.kaniyomi.installer.extensions

import eu.kanade.tachiyomi.source.Source
import eu.kanade.tachiyomi.source.model.MangasPage
import eu.kanade.tachiyomi.source.model.SChapter
import eu.kanade.tachiyomi.source.model.SManga
import eu.kanade.tachiyomi.source.online.HttpSource
import java.util.concurrent.ConcurrentHashMap
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONObject

/** Maps Kaniyomi's source actions to a Mihon [Source]. */
internal class MangaCalls(private val items: ItemStore, private val images: ApkImages = ApkImages(items)) {

    /**
     * One lock per title. The detail screen asks for details and chapters at the same time, and
     * extensions refuse overlapping `getMangaUpdate` calls for the same manga.
     */
    private val updateLocks = ConcurrentHashMap<String, Mutex>()

    private suspend fun <T> oneUpdateAtATime(sourceId: String, url: String, block: suspend () -> T): T =
        updateLocks.getOrPut("$sourceId\n$url") { Mutex() }.withLock { block() }

    suspend fun call(sourceId: String, source: Source, action: String, params: JSONObject): Any = when (action) {
        "popular" -> list(sourceId, source, source.getPopularManga(params.page()))
        "latest" -> {
            if (!source.supportsLatest) throw ApkExtensionException("La fuente no tiene lista de recientes")
            list(sourceId, source, source.getLatestUpdates(params.page()))
        }
        "search" -> list(
            sourceId,
            source,
            source.getSearchManga(
                params.page(),
                params.optString("query").trim(),
                FilterJson.applyManga(source.getFilterList(), params.optJSONArray("filters")),
            ),
        )
        "filters" -> FilterJson.fromManga(source.getFilterList())
        "details" -> details(sourceId, source, params.requireText("mediaUrl"))
        "chapters" -> chapters(sourceId, source, params.requireText("mediaUrl"))
        "pages" -> pages(sourceId, source, params.requireText("chapterUrl"))
        else -> unknownAction(action)
    }

    private fun list(sourceId: String, source: Source, page: MangasPage): JSONObject {
        val mangas = page.mangas.distinctBy { it.url }
        items.save(sourceId, ItemStore.Kind.MEDIA, mangas.associate { it.url to it.toState() })
        return JSONObject()
            .put("items", mangas.map { toItem(sourceId, source, it) }.toJsonArray())
            .put("hasNextPage", page.hasNextPage)
    }

    private suspend fun details(sourceId: String, source: Source, url: String): JSONObject {
        val known = restoreManga(sourceId, url)
        val fresh = oneUpdateAtATime(sourceId, url) {
            source.getMangaUpdate(known, emptyList(), fetchDetails = true, fetchChapters = false).manga
        }
        val manga = merge(known, fresh)
        items.save(sourceId, ItemStore.Kind.MEDIA, mapOf(url to manga.toState()))
        return toItem(sourceId, source, manga)
    }

    @Suppress("DEPRECATION")
    private suspend fun chapters(sourceId: String, source: Source, url: String): JSONArray {
        val manga = restoreManga(sourceId, url)
        val chapters = oneUpdateAtATime(sourceId, url) {
            source.getMangaUpdate(manga, emptyList(), fetchDetails = false, fetchChapters = true).chapters
        }.distinctBy { it.url }
        if (source is HttpSource) chapters.forEach { source.prepareNewChapter(it, manga) }
        items.save(sourceId, ItemStore.Kind.ITEM, chapters.associate { it.url to it.toState() })
        return chapters.map {
            chapterOrEpisode(
                sourceId = sourceId,
                mediaUrl = url,
                lang = source.lang,
                url = it.url,
                name = it.name,
                number = recognizeNumber(manga.title, it.name, it.chapter_number),
                dateUpload = it.date_upload,
                scanlator = it.scanlator,
            )
        }.toJsonArray()
    }

    private suspend fun pages(sourceId: String, source: Source, url: String): JSONArray {
        val pages = source.getPageList(restoreChapter(sourceId, url))
        if (pages.isEmpty()) throw ApkExtensionException("El capítulo no tiene páginas")
        return pages.mapIndexed { index, page ->
            val imageUrl = absoluteUrl(page.imageUrl, source.siteUrl)
            JSONObject().put("index", index).apply {
                if (source is HttpSource && imageUrl?.startsWith("data:") != true) {
                    put("apkImageKey", images.rememberPage(sourceId, url, index, page))
                } else {
                    put("imageUrl", imageUrl ?: throw ApkExtensionException("La página ${index + 1} no tiene imagen"))
                }
            }
        }.toJsonArray()
    }

    private fun toItem(sourceId: String, source: Source, manga: SManga) = mediaItem(
        sourceId = sourceId,
        type = "manga",
        lang = source.lang,
        headers = (source as? HttpSource)?.headers,
        url = manga.url,
        title = orEmpty { manga.title },
        thumbnailUrl = absoluteUrl(manga.thumbnail_url, source.siteUrl),
        author = manga.author,
        artist = manga.artist,
        description = manga.description,
        genres = manga.getGenres(),
        status = manga.status,
    )

    /** [fresh] often has no url or title: sources only fill in what the details page adds. */
    private fun merge(known: SManga, fresh: SManga): SManga = known.copy().also {
        it.title = orEmpty { fresh.title }.ifBlank { known.title }
        it.thumbnail_url = fresh.thumbnail_url?.ifBlank { null } ?: known.thumbnail_url
        it.author = fresh.author
        it.artist = fresh.artist
        it.description = fresh.description
        it.genre = fresh.genre
        it.status = fresh.status
        it.update_strategy = fresh.update_strategy
        if (fresh.memo.isNotEmpty()) it.memo = fresh.memo
        it.initialized = true
    }

    private fun SManga.toState() = JSONObject()
        .put("title", orEmpty { title })
        .putOpt("thumbnail", thumbnail_url)
        .putOpt("author", author)
        .putOpt("artist", artist)
        .putOpt("description", description)
        .putOpt("genre", genre)
        .put("status", status)
        .put("initialized", initialized)
        .putOpt("memo", memo.takeIf { it.isNotEmpty() }?.toString())

    private fun restoreManga(sourceId: String, url: String): SManga = SManga.create().also {
        val state = items.load(sourceId, ItemStore.Kind.MEDIA, url) ?: JSONObject()
        it.url = url
        it.title = state.optString("title")
        it.thumbnail_url = state.text("thumbnail")
        it.author = state.text("author")
        it.artist = state.text("artist")
        it.description = state.text("description")
        it.genre = state.text("genre")
        it.status = state.optInt("status")
        it.initialized = state.optBoolean("initialized")
        memoOf(state)?.let { memo -> it.memo = memo }
    }

    private fun SChapter.toState() = JSONObject()
        .put("name", name)
        .put("number", chapter_number.toString())
        .put("date", date_upload)
        .putOpt("scanlator", scanlator)
        .putOpt("memo", memo.takeIf { it.isNotEmpty() }?.toString())

    private fun restoreChapter(sourceId: String, url: String): SChapter = SChapter.create().also {
        val state = items.load(sourceId, ItemStore.Kind.ITEM, url) ?: JSONObject()
        it.url = url
        it.name = state.optString("name")
        it.chapter_number = state.text("number")?.toFloatOrNull() ?: -1f
        it.date_upload = state.optLong("date")
        it.scanlator = state.text("scanlator")
        memoOf(state)?.let { memo -> it.memo = memo }
    }
}
