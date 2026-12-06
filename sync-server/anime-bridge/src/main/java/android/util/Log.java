package android.util;

import java.io.PrintWriter;
import java.io.StringWriter;
import java.time.Instant;
import java.time.temporal.ChronoUnit;

/** Writes to the standard error, which is the container's log. */
public final class Log {
    public static final int VERBOSE = 2;
    public static final int DEBUG = 3;
    public static final int INFO = 4;
    public static final int WARN = 5;
    public static final int ERROR = 6;
    public static final int ASSERT = 7;

    /** Messages below this level are dropped. Set it with ANIME_BRIDGE_DEBUG=true. */
    private static final int MIN_LEVEL = "true".equalsIgnoreCase(System.getenv("ANIME_BRIDGE_DEBUG")) ? VERBOSE : INFO;
    private static final int MAX_LENGTH = 8_000;

    private Log() {
    }

    public static int v(String tag, String msg) {
        return println(VERBOSE, tag, msg);
    }

    public static int v(String tag, String msg, Throwable tr) {
        return println(VERBOSE, tag, msg + '\n' + getStackTraceString(tr));
    }

    public static int d(String tag, String msg) {
        return println(DEBUG, tag, msg);
    }

    public static int d(String tag, String msg, Throwable tr) {
        return println(DEBUG, tag, msg + '\n' + getStackTraceString(tr));
    }

    public static int i(String tag, String msg) {
        return println(INFO, tag, msg);
    }

    public static int i(String tag, String msg, Throwable tr) {
        return println(INFO, tag, msg + '\n' + getStackTraceString(tr));
    }

    public static int w(String tag, String msg) {
        return println(WARN, tag, msg);
    }

    public static int w(String tag, String msg, Throwable tr) {
        return println(WARN, tag, msg + '\n' + getStackTraceString(tr));
    }

    public static int e(String tag, String msg) {
        return println(ERROR, tag, msg);
    }

    public static int e(String tag, String msg, Throwable tr) {
        return println(ERROR, tag, msg + '\n' + getStackTraceString(tr));
    }

    public static int w(String tag, Throwable tr) {
        return println(WARN, tag, getStackTraceString(tr));
    }

    public static boolean isLoggable(String tag, int level) {
        return level >= MIN_LEVEL;
    }

    public static String getStackTraceString(Throwable tr) {
        if (tr == null) return "";
        StringWriter out = new StringWriter();
        tr.printStackTrace(new PrintWriter(out));
        return out.toString();
    }

    public static int println(int priority, String tag, String msg) {
        if (priority < MIN_LEVEL) return 0;
        String text = String.valueOf(msg);
        if (text.length() > MAX_LENGTH) text = text.substring(0, MAX_LENGTH) + "…";
        char level = "??VDIWEA".charAt(Math.max(0, Math.min(priority, ASSERT)));
        System.err.println(Instant.now().truncatedTo(ChronoUnit.SECONDS) + " " + level + " " + tag + ": " + text.stripTrailing());
        return text.length();
    }
}
