package com.ishiroart.kaniyomi.installer.extensions

import eu.kanade.tachiyomi.source.Source
import eu.kanade.tachiyomi.source.model.MangasPage
import eu.kanade.tachiyomi.source.model.Page
import eu.kanade.tachiyomi.source.model.SChapter
import eu.kanade.tachiyomi.source.model.SManga
import eu.kanade.tachiyomi.source.online.HttpSource
import org.json.JSONArray
import org.json.JSONObject

/** Requests at once for sources that need one per page to find its image. */
private const val PAGE_PARALLELISM = 5

/** Maps Kaniyomi's source actions to a Mihon [Source]. */
internal class MangaCalls(private val items: ItemStore) {

    suspend fun call(sourceId: String, source: Source, action: String, params: JSONObject): Any = when (action) {
        "popular" -> list(sourceId, source, source.getPopularManga(params.page()))
        "latest" -> {
            if (!source.supportsLatest) throw ApkExtensionException("La fuente no tiene lista de recientes")
            list(sourceId, source, source.getLatestUpdates(params.page()))
        }
        "search" -> list(
            sourceId,
            source,
            source.getSearchManga(params.page(), params.optString("query").trim(), source.getFilterList()),
        )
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
        val fresh = source.getMangaUpdate(known, emptyList(), fetchDetails = true, fetchChapters = false).manga
        val manga = merge(known, fresh)
        items.save(sourceId, ItemStore.Kind.MEDIA, mapOf(url to manga.toState()))
        return toItem(sourceId, source, manga)
    }

    @Suppress("DEPRECATION")
    private suspend fun chapters(sourceId: String, source: Source, url: String): JSONArray {
        val manga = restoreManga(sourceId, url)
        val chapters = source.getMangaUpdate(manga, emptyList(), fetchDetails = false, fetchChapters = true).chapters
            .distinctBy { it.url }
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
        return pages.withIndex().toList()
            .mapParallel(PAGE_PARALLELISM) { (index, page) -> toImage(index, page, source) }
            .toJsonArray()
    }

    private suspend fun toImage(index: Int, page: Page, source: Source): JSONObject {
        val http = source as? HttpSource
        if (page.imageUrl.isNullOrBlank()) page.imageUrl = http?.getImageUrl(page)
        // The request is the source's last word on the url and headers (often a Referer).
        val request = try {
            http?.hostImageRequest(page)
        } catch (_: Exception) {
            null // Not an http url, such as data:
        }
        val imageUrl = request?.url?.toString() ?: absoluteUrl(page.imageUrl, source.siteUrl)
            ?: throw ApkExtensionException("La página ${index + 1} no tiene imagen")
        return JSONObject()
            .put("index", index)
            .put("imageUrl", imageUrl)
            .putOpt("headers", (request?.headers ?: http?.headers)?.toJson()?.takeIf { it.length() > 0 })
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
