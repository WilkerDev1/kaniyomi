package com.ishiroart.kaniyomi.installer.extensions

import eu.kanade.tachiyomi.animesource.model.AnimeFilter
import eu.kanade.tachiyomi.animesource.model.AnimeFilterList
import eu.kanade.tachiyomi.source.model.Filter
import eu.kanade.tachiyomi.source.model.FilterList
import org.json.JSONArray
import org.json.JSONObject

/** Serializes Mihon/Aniyomi FilterList to the `SourceFilterList` shape of `shared/types.ts`. */
internal object FilterJson {
    fun fromManga(list: FilterList): JSONArray = JSONArray().also { out ->
        list.forEach { out.put(mangaFilter(it)) }
    }

    fun fromAnime(list: AnimeFilterList): JSONArray = JSONArray().also { out ->
        list.forEach { out.put(animeFilter(it)) }
    }

    fun applyManga(list: FilterList, incoming: JSONArray?): FilterList {
        if (incoming == null) return list
        applyList(list, incoming) { filter, json -> applyMangaFilter(filter, json) }
        return list
    }

    fun applyAnime(list: AnimeFilterList, incoming: JSONArray?): AnimeFilterList {
        if (incoming == null) return list
        applyList(list, incoming) { filter, json -> applyAnimeFilter(filter, json) }
        return list
    }

    private fun mangaFilter(filter: Filter<*>): JSONObject = when (filter) {
        is Filter.Header -> json("header", filter.name)
        is Filter.Separator -> json("separator", filter.name)
        is Filter.Select<*> -> json("select", filter.name)
            .put("values", JSONArray(filter.values.map { it.toString() }))
            .put("state", filter.state)
        is Filter.Text -> json("text", filter.name).put("state", filter.state)
        is Filter.CheckBox -> json("checkbox", filter.name).put("state", filter.state)
        is Filter.TriState -> json("tristate", filter.name).put("state", filter.state)
        is Filter.Group<*> -> json("group", filter.name).put(
            "state",
            JSONArray().also { children ->
                filter.state.forEach { child ->
                    if (child is Filter<*>) children.put(mangaFilter(child))
                }
            },
        )
        is Filter.Sort -> json("sort", filter.name)
            .put("values", JSONArray(filter.values.toList()))
            .put(
                "state",
                filter.state?.let { JSONObject().put("index", it.index).put("ascending", it.ascending) } ?: JSONObject.NULL,
            )
        else -> json("header", filter.name)
    }

    private fun animeFilter(filter: AnimeFilter<*>): JSONObject = when (filter) {
        is AnimeFilter.Header -> json("header", filter.name)
        is AnimeFilter.Separator -> json("separator", filter.name)
        is AnimeFilter.Select<*> -> json("select", filter.name)
            .put("values", JSONArray(filter.values.map { it.toString() }))
            .put("state", filter.state)
        is AnimeFilter.Text -> json("text", filter.name).put("state", filter.state)
        is AnimeFilter.CheckBox -> json("checkbox", filter.name).put("state", filter.state)
        is AnimeFilter.TriState -> json("tristate", filter.name).put("state", filter.state)
        is AnimeFilter.Group<*> -> json("group", filter.name).put(
            "state",
            JSONArray().also { children ->
                filter.state.forEach { child ->
                    if (child is AnimeFilter<*>) children.put(animeFilter(child))
                }
            },
        )
        is AnimeFilter.Sort -> json("sort", filter.name)
            .put("values", JSONArray(filter.values.toList()))
            .put(
                "state",
                filter.state?.let { JSONObject().put("index", it.index).put("ascending", it.ascending) } ?: JSONObject.NULL,
            )
        else -> json("header", filter.name)
    }

    private fun applyMangaFilter(filter: Filter<*>, json: JSONObject) {
        when (filter) {
            is Filter.Select<*> -> if (json.has("state")) filter.state = json.optInt("state", filter.state)
            is Filter.Text -> if (json.has("state")) filter.state = json.optString("state", filter.state)
            is Filter.CheckBox -> if (json.has("state")) filter.state = json.optBoolean("state", filter.state)
            is Filter.TriState -> if (json.has("state")) filter.state = json.optInt("state", filter.state)
            is Filter.Sort -> {
                val state = json.optJSONObject("state")
                filter.state = state?.let { Filter.Sort.Selection(it.optInt("index"), it.optBoolean("ascending")) }
            }
            is Filter.Group<*> -> {
                val children = json.optJSONArray("state") ?: return
                applyList(filter.state, children) { child, childJson ->
                    if (child is Filter<*>) applyMangaFilter(child, childJson)
                }
            }
            else -> {}
        }
    }

    private fun applyAnimeFilter(filter: AnimeFilter<*>, json: JSONObject) {
        when (filter) {
            is AnimeFilter.Select<*> -> if (json.has("state")) filter.state = json.optInt("state", filter.state)
            is AnimeFilter.Text -> if (json.has("state")) filter.state = json.optString("state", filter.state)
            is AnimeFilter.CheckBox -> if (json.has("state")) filter.state = json.optBoolean("state", filter.state)
            is AnimeFilter.TriState -> if (json.has("state")) filter.state = json.optInt("state", filter.state)
            is AnimeFilter.Sort -> {
                val state = json.optJSONObject("state")
                filter.state = state?.let { AnimeFilter.Sort.Selection(it.optInt("index"), it.optBoolean("ascending")) }
            }
            is AnimeFilter.Group<*> -> {
                val children = json.optJSONArray("state") ?: return
                applyList(filter.state, children) { child, childJson ->
                    if (child is AnimeFilter<*>) applyAnimeFilter(child, childJson)
                }
            }
            else -> {}
        }
    }

    private fun <T> applyList(target: List<T>, incoming: JSONArray, apply: (T, JSONObject) -> Unit) {
        val n = minOf(target.size, incoming.length())
        for (i in 0 until n) {
            val json = incoming.optJSONObject(i) ?: continue
            apply(target[i], json)
        }
    }

    private fun json(type: String, name: String) = JSONObject().put("type", type).put("name", name)
}
