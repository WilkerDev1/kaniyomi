package android.view;

import android.content.Context;

/** The classes of android.view and android.widget only exist so that preference screens link. */
public class View {
    public View(Context context) {
    }

    public View findViewById(int id) {
        return null;
    }

    public View getRootView() {
        return this;
    }

    public boolean post(Runnable action) {
        return true;
    }

    public void setEnabled(boolean enabled) {
    }
}
