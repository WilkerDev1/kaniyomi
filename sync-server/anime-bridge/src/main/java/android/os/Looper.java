package android.os;

import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;

/** There is a single looper, whose thread stands in for Android's main thread. */
public final class Looper {
    private static final Looper MAIN = new Looper();

    final ScheduledExecutorService executor;
    private volatile Thread thread;

    private Looper() {
        executor = Executors.newSingleThreadScheduledExecutor(task -> {
            Thread t = new Thread(task, "main-looper");
            t.setDaemon(true);
            thread = t;
            return t;
        });
    }

    public static Looper getMainLooper() {
        return MAIN;
    }

    public static Looper myLooper() {
        return Thread.currentThread() == MAIN.thread ? MAIN : null;
    }

    public static void prepare() {
    }

    public Thread getThread() {
        return thread;
    }
}
