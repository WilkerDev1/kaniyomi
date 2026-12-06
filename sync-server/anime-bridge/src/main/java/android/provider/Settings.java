package android.provider;

import android.content.ContentResolver;

public final class Settings {
    public static final class Global {
        public static final String DEVICE_NAME = "device_name";

        public static String getString(ContentResolver resolver, String name) {
            return null;
        }
    }

    public static final class Secure {
        public static final String ANDROID_ID = "android_id";

        public static String getString(ContentResolver resolver, String name) {
            return null;
        }
    }
}
