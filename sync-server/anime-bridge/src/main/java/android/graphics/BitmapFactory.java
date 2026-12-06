package android.graphics;

import java.io.InputStream;

/** Only used for seek bar thumbnails, which the bridge does not offer. */
public class BitmapFactory {
    public static Bitmap decodeStream(InputStream is) {
        return null;
    }
}
