package android.media;

public final class MediaCodecInfo {
    private MediaCodecInfo() {
    }

    public String getName() {
        return "";
    }

    public String[] getSupportedTypes() {
        return new String[0];
    }

    public boolean isEncoder() {
        return false;
    }

    public boolean isHardwareAccelerated() {
        return false;
    }
}
