package androidx.preference;

import android.content.Context;
import java.util.Arrays;

public class ListPreference extends DialogPreference {
    private CharSequence[] entries;
    private CharSequence[] entryValues;
    private String value;

    public ListPreference(Context context) {
        super(context);
    }

    public CharSequence[] getEntries() {
        return entries;
    }

    public void setEntries(CharSequence[] entries) {
        this.entries = entries;
    }

    public CharSequence[] getEntryValues() {
        return entryValues;
    }

    public void setEntryValues(CharSequence[] entryValues) {
        this.entryValues = entryValues;
    }

    public int findIndexOfValue(String value) {
        return value == null || entryValues == null ? -1 : Arrays.asList(entryValues).indexOf(value);
    }

    public String getValue() {
        return value;
    }

    public void setValue(String value) {
        this.value = value;
    }

    public CharSequence getEntry() {
        int index = findIndexOfValue(value);
        return index < 0 || entries == null ? null : entries[index];
    }
}
