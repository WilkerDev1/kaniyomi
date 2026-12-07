// Adapted from Aniyomi and Mihon (Apache-2.0) and modified for Kaniyomi. See NOTICE.
package com.ishiroart.kaniyomi.installer.extensions

import android.annotation.SuppressLint
import android.content.Context
import android.content.SharedPreferences
import android.text.InputType
import android.util.Log
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import androidx.core.content.edit
import androidx.preference.CheckBoxPreference
import androidx.preference.DialogPreference
import androidx.preference.EditTextPreference
import androidx.preference.ListPreference
import androidx.preference.MultiSelectListPreference
import androidx.preference.Preference
import androidx.preference.PreferenceDataStore
import androidx.preference.PreferenceGroup
import androidx.preference.PreferenceManager
import androidx.preference.PreferenceScreen
import androidx.preference.SeekBarPreference
import androidx.preference.TwoStatePreference
import androidx.preference.bindEditTextListener
import org.json.JSONArray
import org.json.JSONObject

/**
 * The settings screen that an extension builds in `setupPreferenceScreen`.
 *
 * As in Mihon, the `androidx.preference` objects are the model, so extensions get the exact behaviour
 * of the library. Nothing draws them here: [describe] turns them into JSON for Kaniyomi's own screen,
 * and [change] does what the library does when the user changes one.
 *
 * Only for the main thread, like the library. Extensions may change the objects after [change] has
 * returned, e.g. once a login has finished, so keep the instance and call [describe] again.
 *
 * @param prefs the `source_<id>` file, which the source reads by itself.
 */
@SuppressLint("RestrictedApi")
internal class SourcePreferenceScreen(
    private val context: Context,
    private val prefs: SharedPreferences,
    setup: (PreferenceScreen) -> Unit,
) {

    /** @param message why the extension refused the value, when it says so. */
    class Change(val accepted: Boolean, val message: String? = null)

    private val store = SourceDataStore(prefs)
    private val screen: PreferenceScreen
    private val fields = HashMap<EditTextPreference, TextField>()

    init {
        val manager = PreferenceManager(context)
        manager.preferenceDataStore = store
        screen = manager.createPreferenceScreen(context)
        setup(screen)
        manager.setPreferences(screen)
        screen.onAttached() // As when the library shows it.
        store.building = false
    }

    private var saved = prefs.all

    /** Whether the file changed since the last call, through [change] or by the extension itself. */
    fun savedChanges(): Boolean {
        val previous = saved
        saved = prefs.all
        return saved != previous
    }

    /** `SourcePreference[]` of `shared/types.ts`. Groups come before their content, in one flat list. */
    fun describe(): JSONArray = entries().map { (id, preference) -> describe(id, preference) }.toJsonArray()

    /** Offers [value] to the preference [id] of [describe]. The extension may refuse it. */
    fun change(id: String, value: Any?): Change {
        val preference = entries()[id] ?: throw ApkExtensionException("La extensión ya no tiene ese ajuste")
        if (!preference.isEnabled) throw ApkExtensionException("Ese ajuste está desactivado")
        return when (preference) {
            is EditTextPreference -> {
                val text = value as? String ?: invalid()
                field(preference).refuse(text)?.let { return Change(false, it) }
                offer(preference, text, { preference.text }) { preference.text = text }
            }
            is ListPreference -> {
                val choice = value as? String ?: invalid()
                if (preference.findIndexOfValue(choice) < 0) invalid()
                offer(preference, choice, { preference.value }) { preference.value = choice }
            }
            is MultiSelectListPreference -> {
                val list = value as? JSONArray ?: invalid()
                val choices = (0 until list.length()).mapTo(HashSet()) { list.getString(it) }
                if (choices == preference.values) return Change(true)
                offer(preference, choices, { preference.values }) { preference.values = choices }
            }
            is TwoStatePreference -> {
                val checked = value as? Boolean ?: invalid()
                // Toggles it, unless the extension refuses.
                if (preference.isChecked != checked) preference.performClick()
                Change(preference.isChecked == checked)
            }
            is SeekBarPreference -> {
                val number = (value as? Number ?: invalid()).toInt().coerceIn(preference.min, preference.max)
                offer(preference, number, { preference.value }) { preference.value = number }
            }
            is PreferenceGroup, is DialogPreference -> invalid()
            else -> {
                preference.performClick()
                Change(true)
            }
        }
    }

    /**
     * A listener that returns false keeps the library from saving [value]. That is a refusal, unless it
     * saved something itself: Keiyoushi's setting for the site's url tidies it up, saves it and always
     * returns false.
     */
    private inline fun offer(preference: Preference, value: Any, current: () -> Any?, save: () -> Unit): Change {
        val previous = current()
        if (preference.callChangeListener(value)) {
            save()
            return Change(true)
        }
        val now = current()
        return Change(now != previous || now == value)
    }

    private fun invalid(): Nothing = throw ApkExtensionException("Valor no válido para este ajuste")

    /** Every preference by its key, or by its position when it has none or repeats another's. */
    private fun entries(): Map<String, Preference> {
        val result = LinkedHashMap<String, Preference>()
        fun add(group: PreferenceGroup, path: String) {
            for (i in 0 until group.preferenceCount) {
                val preference = group.getPreference(i)
                val id = preference.key?.takeIf { it.isNotEmpty() && it !in result } ?: "#$path$i"
                result[id] = preference
                if (preference is PreferenceGroup) add(preference, "$path$i/")
            }
        }
        add(screen, "")
        return result
    }

    private fun describe(id: String, preference: Preference): JSONObject {
        val json = JSONObject()
            .put("id", id)
            .putOpt("key", preference.key)
            .putOpt("title", preference.title.text())
            .putOpt("summary", summaryOf(preference))
            .put("enabled", preference.isEnabled)
            .put("visible", preference.isShown)
            .putOpt("defaultValue", toJson(store.defaults[preference.key]))
        if (preference is DialogPreference) {
            json.putOpt("dialogTitle", preference.dialogTitle.text()).putOpt("dialogMessage", preference.dialogMessage.text())
        }
        return when (preference) {
            is PreferenceGroup -> json.put("type", "category")
            is EditTextPreference -> {
                val field = field(preference)
                json.put("type", "text")
                    .put("value", preference.text.orEmpty())
                    .put("input", inputKind(field.inputType))
                    .putOpt("hint", field.hint)
            }
            is ListPreference -> json.put("type", "list")
                .putOpt("value", preference.value)
                .put("options", options(preference.entries, preference.entryValues))
            is MultiSelectListPreference -> json.put("type", "multi")
                .put("value", toJson(preference.values))
                .put("options", options(preference.entries, preference.entryValues))
            is TwoStatePreference -> json.put("type", if (preference is CheckBoxPreference) "checkbox" else "switch")
                .put("value", preference.isChecked)
            is SeekBarPreference -> json.put("type", "slider")
                .put("value", preference.value)
                .put("min", preference.min)
                .put("max", preference.max)
                .put("step", preference.seekBarIncrement.coerceAtLeast(1))
            // A dialog of the extension's own, which only an Android screen could show.
            is DialogPreference -> json.put("type", "unsupported")
            else -> {
                val reacts = preference.onPreferenceClickListener != null || preference.intent != null
                json.put("type", if (preference.isSelectable && reacts) "action" else "info")
            }
        }
    }

    private fun summaryOf(preference: Preference): String? = try {
        when {
            preference !is TwoStatePreference -> preference.summary
            preference.isChecked && !preference.summaryOn.isNullOrEmpty() -> preference.summaryOn
            !preference.isChecked && !preference.summaryOff.isNullOrEmpty() -> preference.summaryOff
            else -> preference.summary
        }.text()
    } catch (e: IllegalArgumentException) {
        null // ListPreference uses its summary as a format, and a lone "%" is not a valid one.
    }

    private fun options(labels: Array<CharSequence>?, values: Array<CharSequence>?): JSONArray =
        values.orEmpty().zip(labels.orEmpty()) { value, label ->
            JSONObject().put("value", value.toString()).put("label", label.toString())
        }.toJsonArray()

    private fun CharSequence?.text(): String? = this?.toString()?.ifBlank { null }

    private fun toJson(value: Any?): Any? = if (value is Set<*>) JSONArray(value) else value

    private fun field(preference: EditTextPreference) = fields.getOrPut(preference) { TextField(context, preference) }
}

/**
 * The text field of a preference's dialog, never shown. Extensions set it up in
 * `OnBindEditTextListener`: its keyboard, and often a validation that writes the field's error and
 * disables the dialog's `android.R.id.button1`, found from the root view. So there is one here too.
 */
private class TextField(context: Context, preference: EditTextPreference) {

    private val confirm = Button(context).apply { id = android.R.id.button1 }
    private val editor = EditText(context)
    private val untouched = editor.inputType

    init {
        LinearLayout(context).apply {
            addView(confirm)
            addView(editor)
        }
        editor.setText(preference.text)
        try {
            preference.bindEditTextListener()?.onBindEditText(editor)
        } catch (e: Exception) {
            Log.w(TAG, "Cannot set up the field of ${preference.key}", e)
        }
    }

    /** A new field admits several lines, but only those set up for it are meant to have them. */
    val inputType: Int get() = editor.inputType.let { if (it == untouched) InputType.TYPE_CLASS_TEXT else it }
    val hint: String? get() = editor.hint?.toString()?.ifBlank { null }

    /** Types [text] and returns why it cannot be confirmed, or null when it can. */
    fun refuse(text: String): String? {
        editor.setText(text)
        return if (confirm.isEnabled) null else editor.error?.toString() ?: "La extensión no admite este valor"
    }
}

/** `input` of a text `SourcePreference`. */
internal fun inputKind(inputType: Int): String {
    val variation = inputType and InputType.TYPE_MASK_VARIATION
    return when (inputType and InputType.TYPE_MASK_CLASS) {
        InputType.TYPE_CLASS_NUMBER -> when {
            variation == InputType.TYPE_NUMBER_VARIATION_PASSWORD -> "password"
            inputType and (InputType.TYPE_NUMBER_FLAG_DECIMAL or InputType.TYPE_NUMBER_FLAG_SIGNED) != 0 -> "decimal"
            else -> "number"
        }
        InputType.TYPE_CLASS_TEXT -> when {
            variation == InputType.TYPE_TEXT_VARIATION_PASSWORD -> "password"
            variation == InputType.TYPE_TEXT_VARIATION_WEB_PASSWORD -> "password"
            variation == InputType.TYPE_TEXT_VARIATION_URI -> "url"
            variation == InputType.TYPE_TEXT_VARIATION_EMAIL_ADDRESS -> "email"
            variation == InputType.TYPE_TEXT_VARIATION_WEB_EMAIL_ADDRESS -> "email"
            inputType and InputType.TYPE_TEXT_FLAG_MULTI_LINE != 0 -> "multiline"
            else -> "text"
        }
        else -> "text"
    }
}

/**
 * Connects the preferences to the source's own file, with the same keys and types.
 *
 * Upstream, opening the screen already saves every default. Here it saves nothing: a default that the
 * user never chose would otherwise survive an update of the extension that changes it, such as a site
 * that moved to another domain.
 */
private class SourceDataStore(private val prefs: SharedPreferences) : PreferenceDataStore() {

    /** While the extension builds the screen. */
    var building = true

    /** Each preference reads its value as it is added, passing its default, which it never exposes. */
    val defaults = HashMap<String?, Any?>()

    private inline fun <T> read(key: String?, default: T, get: () -> T): T {
        if (building && key !in defaults) defaults[key] = default
        return try {
            get()
        } catch (_: ClassCastException) {
            default // Saved by an older version of the extension, with another type.
        }
    }

    private inline fun write(key: String?, value: Any?, put: SharedPreferences.Editor.() -> Unit) {
        if (building && !prefs.contains(key) && value == defaults[key]) return
        prefs.edit { put() }
    }

    override fun getString(key: String?, defValue: String?) = read(key, defValue) { prefs.getString(key, defValue) }
    override fun getStringSet(key: String?, defValues: Set<String>?) =
        read(key, defValues) { prefs.getStringSet(key, defValues) }
    override fun getBoolean(key: String?, defValue: Boolean) = read(key, defValue) { prefs.getBoolean(key, defValue) }
    override fun getInt(key: String?, defValue: Int) = read(key, defValue) { prefs.getInt(key, defValue) }
    override fun getLong(key: String?, defValue: Long) = read(key, defValue) { prefs.getLong(key, defValue) }
    override fun getFloat(key: String?, defValue: Float) = read(key, defValue) { prefs.getFloat(key, defValue) }

    override fun putString(key: String?, value: String?) = write(key, value) { putString(key, value) }
    override fun putStringSet(key: String?, values: Set<String>?) = write(key, values) { putStringSet(key, values) }
    override fun putBoolean(key: String?, value: Boolean) = write(key, value) { putBoolean(key, value) }
    override fun putInt(key: String?, value: Int) = write(key, value) { putInt(key, value) }
    override fun putLong(key: String?, value: Long) = write(key, value) { putLong(key, value) }
    override fun putFloat(key: String?, value: Float) = write(key, value) { putFloat(key, value) }
}
