package android.content;

import java.io.File;

/** The bridge's implementation is {@code BridgeApplication}. */
public abstract class Context {
    public static final int MODE_PRIVATE = 0;

    private static UnsupportedOperationException unsupported(String what) {
        return new UnsupportedOperationException(what + " is not available outside Android");
    }

    public Context getApplicationContext() {
        return this;
    }

    public String getPackageName() {
        throw unsupported("getPackageName");
    }

    public SharedPreferences getSharedPreferences(String name, int mode) {
        throw unsupported("getSharedPreferences");
    }

    public File getCacheDir() {
        throw unsupported("getCacheDir");
    }

    public File getFilesDir() {
        throw unsupported("getFilesDir");
    }

    public ContentResolver getContentResolver() {
        return new ContentResolver();
    }

    public void startActivity(Intent intent) {
        throw new ActivityNotFoundException("There are no activities outside Android");
    }
}
