package androidx.preference;

import android.content.Context;

public class TwoStatePreference extends Preference {
    private boolean checked;

    public TwoStatePreference(Context context) {
        super(context);
    }

    public boolean isChecked() {
        return checked;
    }

    public void setChecked(boolean checked) {
        this.checked = checked;
    }
}
