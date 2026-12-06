package android.os;

import android.util.Log;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

public class Handler {
    private final Looper looper;
    private final Map<Runnable, Future<?>> pending = new HashMap<>();

    public Handler() {
        this(Looper.getMainLooper());
    }

    public Handler(Looper looper) {
        this.looper = looper;
    }

    public final Looper getLooper() {
        return looper;
    }

    public final boolean post(Runnable r) {
        looper.executor.execute(() -> run(r));
        return true;
    }

    public final boolean postDelayed(Runnable r, long delayMillis) {
        synchronized (pending) {
            pending.put(r, looper.executor.schedule(() -> {
                synchronized (pending) {
                    pending.remove(r);
                }
                run(r);
            }, delayMillis, TimeUnit.MILLISECONDS));
        }
        return true;
    }

    private static void run(Runnable r) {
        try {
            r.run();
        } catch (Throwable e) {
            // On Android this would crash the app.
            Log.w("Handler", "Posted task failed: " + e);
        }
    }

    public final void removeCallbacks(Runnable r) {
        synchronized (pending) {
            Future<?> task = pending.remove(r);
            if (task != null) task.cancel(false);
        }
    }

    public final void removeCallbacksAndMessages(Object token) {
        synchronized (pending) {
            pending.values().forEach(task -> task.cancel(false));
            pending.clear();
        }
    }
}
