package android.util;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;

public class Base64 {
    public static final int DEFAULT = 0;
    public static final int NO_PADDING = 1;
    public static final int NO_WRAP = 2;
    public static final int CRLF = 4;
    public static final int URL_SAFE = 8;
    public static final int NO_CLOSE = 16;

    private static final int LINE_LENGTH = 76;

    private Base64() {
    }

    public static byte[] decode(String str, int flags) {
        return decode(str.getBytes(StandardCharsets.UTF_8), flags);
    }

    /** Skips anything outside the alphabet, as Android does, but rejects a truncated input. */
    public static byte[] decode(byte[] input, int flags) {
        boolean urlSafe = (flags & URL_SAFE) != 0;
        byte[] clean = new byte[input.length];
        int n = 0;
        for (byte b : input) {
            if (b == '=') break;
            boolean symbol = urlSafe ? b == '-' || b == '_' : b == '+' || b == '/';
            if (symbol || (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9')) clean[n++] = b;
        }
        if (n % 4 == 1) throw new IllegalArgumentException("bad base-64");
        java.util.Base64.Decoder decoder = urlSafe ? java.util.Base64.getUrlDecoder() : java.util.Base64.getDecoder();
        return decoder.decode(Arrays.copyOf(clean, n));
    }

    public static String encodeToString(byte[] input, int flags) {
        return new String(encode(input, flags), StandardCharsets.US_ASCII);
    }

    public static byte[] encode(byte[] input, int flags) {
        java.util.Base64.Encoder encoder =
            (flags & URL_SAFE) != 0 ? java.util.Base64.getUrlEncoder() : java.util.Base64.getEncoder();
        byte[] encoded = ((flags & NO_PADDING) != 0 ? encoder.withoutPadding() : encoder).encode(input);
        if ((flags & NO_WRAP) != 0 || encoded.length == 0) return encoded;
        String newLine = (flags & CRLF) != 0 ? "\r\n" : "\n";
        StringBuilder out = new StringBuilder(encoded.length + encoded.length / LINE_LENGTH * 2 + 2);
        for (int i = 0; i < encoded.length; i += LINE_LENGTH) {
            int length = Math.min(LINE_LENGTH, encoded.length - i);
            out.append(new String(encoded, i, length, StandardCharsets.US_ASCII)).append(newLine);
        }
        return out.toString().getBytes(StandardCharsets.US_ASCII);
    }
}
