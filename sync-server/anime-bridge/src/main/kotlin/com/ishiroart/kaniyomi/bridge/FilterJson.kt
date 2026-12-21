package com.ishiroart.kaniyomi.bridge

import eu.kanade.tachiyomi.animesource.model.AnimeFilter
import eu.kanade.tachiyomi.animesource.model.AnimeFilterList
import org.json.JSONArray
import org.json.JSONObject

/** Serializes Aniyomi FilterList to the `SourceFilterList` shape of `shared/types.ts`. */
internal object FilterJson {
    fun fromAnime(list: AnimeFilterList): JSONArray = JSONArray().also { out ->
        list.forEach { out.put(animeFilter(it)) }
    }

    fun applyAnime(list: AnimeFilterList, incoming: JSONArray?): AnimeFilterList {
        if (incoming == null) return list
        val n = minOf(list.size, incoming.length())
        for (i in 0 until n) {
            val json = incoming.optJSONObject(i) ?: continue
            applyAnimeFilter(list[i], json)
        }
        return list
    }

    fun parse(raw: String?): JSONArray? {
        val text = raw?.trim().orEmpty()
        if (text.isEmpty()) return null
        return JSONArray(text)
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
                applyAnime(AnimeFilterList(filter.state.filterIsInstance<AnimeFilter<*>>()), children)
                // Group state is the same list instance the extension reads.
                val n = minOf(filter.state.size, children.length())
                for (i in 0 until n) {
                    val child = filter.state[i]
                    val childJson = children.optJSONObject(i) ?: continue
                    if (child is AnimeFilter<*>) applyAnimeFilter(child, childJson)
                }
            }
            else -> {}
        }
    }

    private fun json(type: String, name: String) = JSONObject().put("type", type).put("name", name)
}
