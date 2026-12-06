package android.media;

import java.util.Map;

/** Extensions use it to label a video with its height, and go on without the label if it fails. */
public class MediaMetadataRetriever {
    public static final int METADATA_KEY_VIDEO_WIDTH = 18;
    public static final int METADATA_KEY_VIDEO_HEIGHT = 19;

    public void setDataSource(String uri, Map<String, String> headers) {
        throw new IllegalArgumentException("MediaMetadataRetriever is not available outside Android");
    }

    public String extractMetadata(int keyCode) {
        return null;
    }

    public void release() {
    }
}
