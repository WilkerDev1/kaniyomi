package com.ishiroart.kaniyomi.bridge

import android.net.Uri
import android.util.Base64
import android.webkit.CookieManager
import org.junit.jupiter.api.io.TempDir
import java.nio.file.Path
import kotlin.io.path.writeText
import kotlin.test.Test
import kotlin.test.assertContentEquals
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNull
import kotlin.test.assertTrue

class AndroidStubsTest {

    @Test
    fun `Uri splits and decodes like Android`() {
        val uri = Uri.parse("https://user@site.example:8443/a%20b/c?q=uno+dos&q=%C3%B1&flag#end")
        assertEquals("https", uri.scheme)
        assertEquals("site.example", uri.host)
        assertEquals(8443, uri.port)
        assertEquals("/a b/c", uri.path)
        assertEquals(listOf("a b", "c"), uri.pathSegments)
        assertEquals("uno dos", uri.getQueryParameter("q"))
        assertEquals(listOf("uno dos", "ñ"), uri.getQueryParameters("q"))
        assertEquals("", uri.getQueryParameter("flag"))
        assertNull(uri.getQueryParameter("none"))
        assertEquals("end", uri.fragment)
        assertNull(Uri.parse("/relative path?x").host)
        assertEquals("", Uri.EMPTY.toString())
        assertEquals("a%20%C3%B1%2F%F0%9F%98%80", Uri.encode("a ñ/😀"))
        assertEquals("a ñ/😀+%zz%4", Uri.decode("a%20%C3%B1%2F%F0%9F%98%80+%zz%4"))
        val built = uri.buildUpon().appendQueryParameter("page", "2").build()
        assertEquals("2", built.getQueryParameter("page"))
        assertEquals("uno dos", built.getQueryParameter("q"))
    }

    @Test
    fun `Base64 honours the flags and tolerates noise`() {
        val bytes = ByteArray(100) { (it * 7).toByte() }
        for (flags in listOf(Base64.DEFAULT, Base64.NO_WRAP, Base64.URL_SAFE or Base64.NO_PADDING, Base64.CRLF)) {
            assertContentEquals(bytes, Base64.decode(Base64.encodeToString(bytes, flags), flags))
        }
        assertEquals("Pz8_\n", Base64.encodeToString("???".toByteArray(), Base64.URL_SAFE))
        assertEquals("YQ", Base64.encodeToString("a".toByteArray(), Base64.NO_PADDING or Base64.NO_WRAP))
        assertEquals("hola", String(Base64.decode(" aG9\nsYQ", Base64.DEFAULT)))
        assertFailsWith<IllegalArgumentException> { Base64.decode("aG9sY", Base64.DEFAULT) }
    }

    @Test
    fun `cookies only go to their site`() {
        val cookies = CookieManager.getInstance()
        cookies.setCookie("https://cookies.example/", "a=1; Path=/")
        cookies.setCookie("https://cookies.example/", "b=2; Max-Age=0")
        assertEquals("a=1", cookies.getCookie("https://cookies.example/x"))
        assertNull(cookies.getCookie("https://other.example/"))
        assertNull(cookies.getCookie("not a url"))
    }

    @Test
    fun `preferences survive a restart and keep their types`(@TempDir dir: Path) {
        val file = dir.resolve("source_1.json")
        val changed = ArrayList<String>()
        with(FilePreferences(file)) {
            registerOnSharedPreferenceChangeListener { _, key -> changed += key }
            assertTrue(
                edit().putString("s", "").putStringSet("set", setOf("a", "b")).putInt("i", 1).putLong("l", 2)
                    .putFloat("f", 1.5f).putBoolean("b", true).putString("gone", "x").commit(),
            )
            edit().remove("gone").apply()
        }
        assertEquals(listOf("s", "set", "i", "l", "f", "b", "gone", "gone"), changed)
        with(FilePreferences(file)) {
            assertEquals(mapOf("s" to "", "set" to setOf("a", "b"), "i" to 1, "l" to 2L, "f" to 1.5f, "b" to true), all)
            assertEquals("default", getString("gone", "default"))
            assertFailsWith<ClassCastException> { getInt("s", 0) }
        }
        file.writeText("{broken")
        assertEquals(emptyMap<String, Any>(), FilePreferences(file).all)
    }

    @Test
    fun `preference names cannot leave their directory`(@TempDir dir: Path) {
        BridgeApplication(dir).getSharedPreferences("../../evil", 0).edit().putInt("x", 1).commit()
        assertEquals(listOf("______evil.json"), dir.resolve("preferences").toFile().list()?.toList())
    }
}
