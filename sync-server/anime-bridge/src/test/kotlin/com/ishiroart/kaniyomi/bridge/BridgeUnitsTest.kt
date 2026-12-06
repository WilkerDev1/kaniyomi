package com.ishiroart.kaniyomi.bridge

import org.junit.jupiter.api.io.TempDir
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.FileTime
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertTrue

class BridgeUnitsTest {

    @Test
    fun `manifest is read in both string encodings`() {
        for (utf8 in listOf(false, true)) {
            val manifest = BinaryManifest.parse(TestApk.manifest(utf8 = utf8))
            assertEquals(TestApk.PKG, manifest.pkg)
            assertEquals(7, manifest.versionCode)
            assertEquals("16.1", manifest.versionName)
            assertEquals(setOf("tachiyomi.animeextension"), manifest.features)
            assertEquals("fixture.Factory", manifest.metaData["tachiyomi.animeextension.class"])
            assertEquals(1, manifest.metaData["tachiyomi.animeextension.nsfw"])
            assertEquals("Extensión", manifest.metaData["aniyomix.name"])
        }
    }

    @Test
    fun `corrupt manifests are rejected and never hang`() {
        val valid = TestApk.manifest()
        for (size in valid.indices) {
            runCatching { BinaryManifest.parse(valid.copyOf(size)) }.onFailure { assertTrue(it is IllegalArgumentException, "$size: $it") }
        }
        for (i in valid.indices) for (value in listOf(0x00, 0x7f, 0xff)) {
            val broken = valid.copyOf().also { it[i] = value.toByte() }
            runCatching { BinaryManifest.parse(broken) }.onFailure { assertTrue(it is IllegalArgumentException, "$i: $it") }
        }
    }

    @Test
    fun `only HTTPS urls without credentials and real package names are accepted`() {
        assertEquals("https://x.example/a.apk", checkApkUrl(" https://x.example/a.apk ").toString())
        for (bad in listOf("", "file:///etc/passwd", "ftp://x/a.apk", "jar:http://x!/a", "//x/a.apk", "http://x.example/a.apk", "https:x.example/a.apk", "https://me:pw@x.example/a.apk")) {
            assertEquals(400, assertFailsWith<BridgeException>(bad) { checkApkUrl(bad) }.status)
        }
        for (bad in listOf("", "nodots", "../x.y", "a..b", "a.b/c", "a.b\n", "a.${"b".repeat(300)}")) {
            assertEquals(400, assertFailsWith<BridgeException>(bad) { checkPkg(bad) }.status)
        }
    }

    @Test
    fun `trusted signers are normalised`() {
        val digest = "cbec121aa82ebb02aaa73806992e0368a97d47b5451ed6524816d03084c45905"
        assertEquals(emptySet(), parseSigners(null))
        assertEquals(emptySet(), parseSigners(" "))
        assertEquals(setOf(digest), parseSigners("${digest.uppercase().chunked(2).joinToString(":")}, $digest"))
        assertFailsWith<IllegalArgumentException> { parseSigners("yuzono") }
    }

    @Test
    fun `item store survives a restart, forgets and prunes the oldest`(@TempDir dir: Path) {
        val url = "/anime/../../x?a=b"
        ItemStore(dir, maxItems = 3).apply {
            saveAnime(1, mapOf(url to AnimeState(title = "Uno")))
            saveEpisodes(1, mapOf(url to EpisodeState(name = "Ep", number = 1.5f)))
            saveAnime(2, mapOf("b" to AnimeState(title = "Dos")))
        }
        dir.resolve("2").toFile().listFiles()!!.forEach { Files.setLastModifiedTime(it.toPath(), FileTime.fromMillis(1)) }
        with(ItemStore(dir, maxItems = 2)) {
            assertEquals("Uno", anime(1, url).title)
            assertEquals(EpisodeState(name = "Ep", number = 1.5f), episode(1, url))
            assertEquals(AnimeState(), anime(2, "b"))
            forget(1)
            assertEquals(AnimeState(), anime(1, url))
        }
    }

    @Test
    fun `the real error of an extension is found inside RxJava's`() {
        val parse = rx.Observable.just("page").map { error("No hay capítulos") }
        val error = assertFailsWith<IllegalStateException> { parse.toBlocking().single() }
        assertEquals("La extensión falló: No hay capítulos", describeError(error).message)
        assertEquals(502, describeError(error).status)
    }

    @Test
    fun `episode numbers are read from the name when the source has none`() {
        assertEquals(12.0, recognizeNumber("Serie 2", "Serie 2 Episodio 12", -1f))
        assertEquals(10.1, recognizeNumber("Serie", "da igual", 10.1f))
        assertEquals(-1.0, recognizeNumber("Serie", "Película", -1f))
    }
}
