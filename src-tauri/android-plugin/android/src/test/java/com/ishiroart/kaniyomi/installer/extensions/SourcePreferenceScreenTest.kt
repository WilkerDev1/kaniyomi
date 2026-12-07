package com.ishiroart.kaniyomi.installer.extensions

import android.app.Application
import android.content.Context
import android.content.SharedPreferences
import android.text.InputType
import android.widget.Button
import androidx.core.content.edit
import androidx.core.widget.doAfterTextChanged
import androidx.preference.CheckBoxPreference
import androidx.preference.DialogPreference
import androidx.preference.EditTextPreference
import androidx.preference.ListPreference
import androidx.preference.MultiSelectListPreference
import androidx.preference.Preference
import androidx.preference.PreferenceCategory
import androidx.preference.PreferenceScreen
import androidx.preference.SeekBarPreference
import androidx.preference.SwitchPreferenceCompat
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class SourcePreferenceScreenTest {

    private val context: Context = RuntimeEnvironment.getApplication()
    private val prefs: SharedPreferences = context.getSharedPreferences("source_1", Context.MODE_PRIVATE)
    private val offered = ArrayList<Any?>()

    private fun open(setup: PreferenceScreen.() -> Unit) = SourcePreferenceScreen(context, prefs) { it.setup() }

    private fun SourcePreferenceScreen.row(id: String): JSONObject =
        describe().let { list -> (0 until list.length()).map(list::getJSONObject) }.single { it.getString("id") == id }

    private fun <T : Preference> PreferenceScreen.add(preference: T, key: String?, configure: T.() -> Unit = {}): T {
        preference.key = key
        preference.title = key
        preference.configure()
        addPreference(preference)
        return preference
    }

    /** Like the address of a self-hosted server in Keiyoushi's and Yuzono's extensions. */
    private fun PreferenceScreen.address() = add(EditTextPreference(context), "address") {
        summary = "Not set"
        dialogTitle = "Server address"
        dialogMessage = "e.g. https://example.com"
        setDefaultValue("")
        setOnBindEditTextListener { field ->
            field.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            field.hint = "https://"
            field.doAfterTextChanged {
                field.error = if (it!!.isEmpty() || it.startsWith("http")) null else "Invalid URL"
                field.rootView.findViewById<Button>(android.R.id.button1).isEnabled = field.error == null
            }
        }
        setOnPreferenceChangeListener { preference, value ->
            offered += value
            if (value == "https://banned") return@setOnPreferenceChangeListener false
            preference.summary = value as String
            true
        }
    }

    private fun PreferenceScreen.quality() = add(ListPreference(context), "quality") {
        entries = arrayOf("Full HD", "HD")
        entryValues = arrayOf("1080", "720")
        summary = "Now: %s"
        setDefaultValue("1080")
        setOnPreferenceChangeListener { _, value -> offered.add(value) }
    }

    @Test
    fun `describes a text preference and its dialog`() {
        val row = open { address() }.row("address")
        assertEquals("text", row.getString("type"))
        assertEquals("", row.getString("value"))
        assertEquals("", row.getString("defaultValue"))
        assertEquals("url", row.getString("input"))
        assertEquals("https://", row.getString("hint"))
        assertEquals("Not set", row.getString("summary"))
        assertEquals("Server address", row.getString("dialogTitle"))
        assertEquals("e.g. https://example.com", row.getString("dialogMessage"))
        assertTrue(row.getBoolean("enabled") && row.getBoolean("visible"))
    }

    @Test
    fun `a text goes through the listener and reaches the file of the source`() {
        val screen = open { address() }
        assertTrue(screen.change("address", "https://jelly.example").accepted)
        assertEquals(listOf<Any?>("https://jelly.example"), offered)
        assertEquals("https://jelly.example", prefs.getString("address", null))
        assertEquals("https://jelly.example", screen.row("address").getString("summary"))
        assertTrue(screen.savedChanges())
        assertFalse(screen.savedChanges())
        // The next time the screen is opened.
        assertEquals("https://jelly.example", open { address() }.row("address").getString("value"))
    }

    @Test
    fun `the listener can refuse a value`() {
        val screen = open { address() }
        assertFalse(screen.change("address", "https://banned").accepted)
        assertFalse(prefs.contains("address"))
        assertFalse(screen.savedChanges())
        assertEquals("", screen.row("address").getString("value"))
    }

    @Test
    fun `a listener that saves the value itself did not refuse it`() {
        val screen = open {
            add(EditTextPreference(context), "url") {
                setOnPreferenceChangeListener { _, value ->
                    if ((value as String).startsWith("https://")) text = value.trimEnd('/')
                    false
                }
            }
        }
        assertFalse(screen.change("url", "site").accepted)
        assertTrue(screen.change("url", "https://site/").accepted)
        assertEquals("https://site", prefs.getString("url", null))
        assertTrue(screen.change("url", "https://site").accepted)
        assertFalse(screen.change("url", "site").accepted)
    }

    @Test
    fun `a value that disables the dialog's button never reaches the listener`() {
        val screen = open { address() }
        val change = screen.change("address", "jelly")
        assertFalse(change.accepted)
        assertEquals("Invalid URL", change.message)
        assertEquals(emptyList<Any?>(), offered)
        assertTrue(screen.change("address", "https://jelly").accepted)
    }

    @Test
    fun `list, multiple choice and slider keep their value types`() {
        val screen = open {
            quality()
            add(MultiSelectListPreference(context), "langs") {
                entries = arrayOf("Español", "English", "日本語")
                entryValues = arrayOf("es", "en", "ja")
                setDefaultValue(setOf("es"))
            }
            add(SeekBarPreference(context), "limit") {
                min = 1
                max = 10
                setDefaultValue(5)
            }
        }
        val quality = screen.row("quality")
        assertEquals("list", quality.getString("type"))
        assertEquals("1080", quality.getString("value"))
        assertEquals("Now: Full HD", quality.getString("summary"))
        assertEquals("""[{"value":"1080","label":"Full HD"},{"value":"720","label":"HD"}]""", quality.getJSONArray("options").toString())
        assertEquals("""["es"]""", screen.row("langs").getJSONArray("value").toString())
        assertEquals("""["es"]""", screen.row("langs").getJSONArray("defaultValue").toString())
        assertEquals(5, screen.row("limit").getInt("value"))

        assertTrue(screen.change("quality", "720").accepted)
        assertTrue(screen.change("langs", JSONArray(listOf("en", "ja"))).accepted)
        assertTrue(screen.change("limit", 8).accepted)
        assertEquals(mapOf<String, Any>("quality" to "720", "langs" to setOf("en", "ja"), "limit" to 8), prefs.all)
        assertEquals("Now: HD", screen.row("quality").getString("summary"))
        assertEquals("1080", screen.row("quality").getString("defaultValue"))
    }

    @Test
    fun `switches toggle, can be refused and enable other preferences`() {
        val screen = open {
            val custom = add(SwitchPreferenceCompat(context), "custom") {
                summaryOn = "On"
                summaryOff = "Off"
                setDefaultValue(false)
            }
            add(CheckBoxPreference(context), "locked") {
                setDefaultValue(true)
                setOnPreferenceChangeListener { _, _ -> false }
            }
            val address = address().apply { isEnabled = false }
            custom.setOnPreferenceChangeListener { _, value ->
                address.isEnabled = value as Boolean
                true
            }
        }
        assertEquals("switch", screen.row("custom").getString("type"))
        assertEquals("Off", screen.row("custom").getString("summary"))
        assertFalse(screen.row("address").getBoolean("enabled"))
        assertThrows(ApkExtensionException::class.java) { screen.change("address", "https://x") }

        assertTrue(screen.change("custom", true).accepted)
        assertTrue(prefs.getBoolean("custom", false))
        assertEquals("On", screen.row("custom").getString("summary"))
        assertTrue(screen.row("address").getBoolean("enabled"))

        assertEquals("checkbox", screen.row("locked").getString("type"))
        assertFalse(screen.change("locked", false).accepted)
        assertTrue(screen.row("locked").getBoolean("value"))
    }

    @Test
    fun `groups, hidden rows and rows without a key`() {
        var clicks = 0
        val screen = open {
            add(Preference(context), null) { title = "Read the guide first" }
            val group = add(PreferenceCategory(context), null) { title = "Account" }
            group.addPreference(Preference(context).apply {
                title = "Log out"
                setOnPreferenceClickListener { ++clicks > 0 }
            })
            group.addPreference(SwitchPreferenceCompat(context).apply {
                key = "secret"
                isVisible = false
            })
        }
        val rows = screen.describe()
        assertEquals(listOf("#0", "#1", "#1/0", "secret"), (0 until rows.length()).map { rows.getJSONObject(it).getString("id") })
        assertEquals(listOf("info", "category", "action", "switch"), (0 until rows.length()).map { rows.getJSONObject(it).getString("type") })
        assertFalse(screen.row("secret").getBoolean("visible"))
        assertTrue(screen.change("#1/0", null).accepted)
        assertEquals(1, clicks)
    }

    @Test
    fun `opening the screen saves nothing, unless the extension does`() {
        open {
            address()
            quality()
            add(SwitchPreferenceCompat(context), "switch")
        }
        assertEquals(emptyMap<String, Any>(), prefs.all)
        open { quality().value = "720" }
        assertEquals(mapOf<String, Any>("quality" to "720"), prefs.all)
    }

    @Test
    fun `changes that the extension makes later are seen and saved`() {
        lateinit var library: ListPreference
        val screen = open {
            library = add(ListPreference(context), "library") {
                entries = emptyArray()
                entryValues = emptyArray()
                isEnabled = false
            }
        }
        assertFalse(screen.row("library").getBoolean("enabled"))
        // What Yuzono's Jellyfin does once it has logged in.
        library.entries = arrayOf("Anime")
        library.entryValues = arrayOf("42")
        library.isEnabled = true
        library.value = "42"
        assertEquals("42", screen.row("library").getString("value"))
        assertTrue(screen.savedChanges())
        assertEquals("42", prefs.getString("library", null))
    }

    @Test
    fun `rejects what the preference cannot hold`() {
        val screen = open {
            address()
            quality()
            add(object : DialogPreference(context) {}, "own dialog")
        }
        assertEquals("unsupported", screen.row("own dialog").getString("type"))
        for ((id, value) in listOf("address" to 3, "quality" to "480", "quality" to null, "own dialog" to "x", "gone" to "x")) {
            assertThrows("$id = $value", ApkExtensionException::class.java) { screen.change(id, value) }
        }
        assertEquals(emptyList<Any?>(), offered)
    }

    @Test
    fun `survives a value saved with another type and a summary that is not a format`() {
        prefs.edit { putBoolean("quality", true) }
        val row = open { quality().summary = "100 %" }.row("quality")
        assertEquals("1080", row.getString("value"))
        assertNull(row.opt("summary"))
    }

    @Test
    fun `keyboards`() {
        val screen = open {
            add(EditTextPreference(context), "plain")
            add(EditTextPreference(context), "lines") {
                setOnBindEditTextListener { it.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_MULTI_LINE or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS }
            }
        }
        assertEquals("text", screen.row("plain").getString("input"))
        assertEquals("multiline", screen.row("lines").getString("input"))

        val text = InputType.TYPE_CLASS_TEXT
        val number = InputType.TYPE_CLASS_NUMBER
        assertEquals("text", inputKind(text))
        assertEquals("text", inputKind(text or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD))
        assertEquals("password", inputKind(text or InputType.TYPE_TEXT_VARIATION_PASSWORD))
        assertEquals("email", inputKind(text or InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS))
        assertEquals("multiline", inputKind(text or InputType.TYPE_TEXT_FLAG_MULTI_LINE))
        assertEquals("number", inputKind(number))
        assertEquals("decimal", inputKind(number or InputType.TYPE_NUMBER_FLAG_SIGNED))
        assertEquals("password", inputKind(number or InputType.TYPE_NUMBER_VARIATION_PASSWORD))
    }
}
