@file:Suppress("DEPRECATION", "OVERRIDE_DEPRECATION") // Like most published extensions.

package fixture

import android.app.Application
import android.util.Base64
import android.webkit.WebView
import androidx.preference.ListPreference
import androidx.preference.PreferenceScreen
import eu.kanade.tachiyomi.animesource.AnimeSource
import eu.kanade.tachiyomi.animesource.AnimeSourceFactory
import eu.kanade.tachiyomi.animesource.ConfigurableAnimeSource
import eu.kanade.tachiyomi.animesource.model.AnimeFilterList
import eu.kanade.tachiyomi.animesource.model.AnimesPage
import eu.kanade.tachiyomi.animesource.model.SAnime
import eu.kanade.tachiyomi.animesource.model.SEpisode
import eu.kanade.tachiyomi.animesource.model.Track
import eu.kanade.tachiyomi.animesource.model.Video
import eu.kanade.tachiyomi.animesource.online.AnimeHttpSource
import eu.kanade.tachiyomi.network.GET
import eu.kanade.tachiyomi.util.asJsoup
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import okhttp3.CacheControl
import okhttp3.Request
import okhttp3.Response
import org.json.JSONObject
import uy.kohesive.injekt.Injekt
import uy.kohesive.injekt.api.get
import uy.kohesive.injekt.injectLazy
import javax.crypto.Cipher
import javax.crypto.spec.SecretKeySpec
import kotlin.time.Duration.Companion.minutes

/** Does what published extensions do, against a site whose port is in `fixture.port`, on localhost unless `fixture.host` says otherwise. */
class Factory : AnimeSourceFactory {
    override fun createSources(): List<AnimeSource> = listOf(FixtureSource("es"), FixtureSource("en"))
}

@Serializable
private data class EpisodeDto(val path: String, val title: String)

class FixtureSource(override val lang: String) : AnimeHttpSource(), ConfigurableAnimeSource {
    override val name = "Fixture"
    override val baseUrl = "http://" + System.getProperty("fixture.host", "localhost") + ":" + System.getProperty("fixture.port")
    override val supportsLatest = lang == "es"

    private val json: Json by injectLazy()
    private val preferences = Injekt.get<Application>().getSharedPreferences("source_$id", 0)

    override fun headersBuilder() = super.headersBuilder().set("Referer", "$baseUrl/")

    private fun page(path: String) = GET("$baseUrl$path", headers, CacheControl.Builder().maxAge(1.minutes).build())

    override fun popularAnimeRequest(page: Int): Request = page("/popular?page=$page")
    override fun popularAnimeParse(response: Response): AnimesPage {
        val document = response.asJsoup()
        val animes = document.select("a.anime").map {
            SAnime.create().apply {
                setUrlWithoutDomain(it.absUrl("href"))
                title = it.text()
                thumbnail_url = it.attr("data-cover")
            }
        }
        return AnimesPage(animes, document.selectFirst("a.next") != null)
    }

    override fun latestUpdatesRequest(page: Int): Request = page("/popular?page=$page")
    override fun latestUpdatesParse(response: Response): AnimesPage = popularAnimeParse(response)

    override fun searchAnimeRequest(page: Int, query: String, filters: AnimeFilterList): Request = when (query) {
        "crash" -> throw StackOverflowError("crash")
        "browser" -> WebView(Injekt.get<Application>()).let { error("unreachable") }
        else -> page("/search?title=" + android.net.Uri.encode(query))
    }

    override fun searchAnimeParse(response: Response): AnimesPage = popularAnimeParse(response)

    override fun animeDetailsParse(response: Response): SAnime = SAnime.create().apply {
        // No title: the one of the list must be kept.
        val asset = FixtureSource::class.java.getResource("/assets/studio.txt")!!.readText()
        val info = JSONObject(response.body.string())
        author = asset
        description = info.getString("synopsis")
        genre = "Acción, Drama"
        status = SAnime.COMPLETED
        preferences.edit().putInt("opened", preferences.getInt("opened", 0) + 1).apply()
    }

    override fun episodeListRequest(anime: SAnime): Request = page(anime.url + "/episodes")
    override fun episodeListParse(response: Response): List<SEpisode> =
        json.decodeFromString<List<EpisodeDto>>(response.body.string()).map {
            SEpisode.create().apply {
                url = it.path
                name = it.title
            }
        }

    override fun videoListRequest(episode: SEpisode): Request = page(episode.url)
    override fun videoListParse(response: Response): List<Video> {
        // Android's name for the padding. The JDK only knows PKCS5Padding.
        val cipher = Cipher.getInstance("AES/ECB/PKCS7Padding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec("0123456789abcdef".toByteArray(), "AES"))
        val url = runCatching { String(cipher.doFinal(Base64.decode(response.body.string(), Base64.DEFAULT))) }.getOrThrow()
        return listOf(
            Video("http://localhost:1/proxied.m3u8", "Local", "http://localhost:1/proxied.m3u8"),
            Video(
                url,
                "1080p",
                url,
                headers,
                subtitleTracks = listOf(Track("https://cdn.example/es.vtt", "Español"), Track("file:///tmp/en.vtt", "English")),
            ),
        )
    }

    override fun setupPreferenceScreen(screen: PreferenceScreen) {
        screen.addPreference(
            ListPreference(screen.context).apply {
                key = "quality"
                entries = arrayOf("1080p")
                entryValues = arrayOf("1080")
            },
        )
    }
}
