// Adapted from Mihon (Apache-2.0) and modified for Kaniyomi. See NOTICE.
package androidx.preference

/** The library only lets its own package read the listener that extensions set. */
internal fun EditTextPreference.bindEditTextListener(): EditTextPreference.OnBindEditTextListener? =
    onBindEditTextListener
