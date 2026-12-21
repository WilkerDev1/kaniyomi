package android.text;

/** Decodes the HTML entities extensions pass through {@code fromHtml}. */
public final class Html {
    private Html() {}

    public static final int FROM_HTML_MODE_LEGACY = 0;
    public static final int FROM_HTML_MODE_COMPACT = 63;

    public static Spanned fromHtml(String source) {
        return new HtmlSpanned(decode(source));
    }

    public static Spanned fromHtml(String source, int flags) {
        return fromHtml(source);
    }

    private static String decode(String source) {
        if (source == null) return "";
        String text = source.replaceAll("(?i)<br\\s*/?>", "\n").replaceAll("<[^>]+>", "");
        return text.replace("&nbsp;", " ")
            .replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&#39;", "'")
            .replace("&apos;", "'");
    }

    private static final class HtmlSpanned implements Spanned {
        private final String text;
        private HtmlSpanned(String text) { this.text = text; }
        @Override public int length() { return text.length(); }
        @Override public char charAt(int index) { return text.charAt(index); }
        @Override public CharSequence subSequence(int start, int end) { return text.subSequence(start, end); }
        @Override public String toString() { return text; }
    }
}
