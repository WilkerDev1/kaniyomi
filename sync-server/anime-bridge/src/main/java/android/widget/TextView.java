package android.widget;

import android.content.Context;
import android.text.TextWatcher;
import android.view.View;

public class TextView extends View {
    public TextView(Context context) {
        super(context);
    }

    public void addTextChangedListener(TextWatcher watcher) {
    }

    public CharSequence getError() {
        return null;
    }

    public void setError(CharSequence error) {
    }

    public void setHint(CharSequence hint) {
    }

    public void setHorizontallyScrolling(boolean whether) {
    }

    public void setInputType(int type) {
    }
}
