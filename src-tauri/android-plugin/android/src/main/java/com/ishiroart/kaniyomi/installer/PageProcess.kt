package com.ishiroart.kaniyomi.installer

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import org.json.JSONObject
import java.lang.ref.WeakReference

/**
 * The page runs in a process of its own (the WebView's renderer), which Android may end to get its
 * memory back, or which may crash. The app lives on, with its database and its downloads, but nobody
 * draws it: without an answer here Android closes the whole app.
 *
 * The dead WebView is of no more use, so its activity is recreated, as when the text size changes, and
 * Tauri gives the new one a new page. In the background it waits until the app is back in view: the
 * memory was needed by somebody else.
 *
 * A page that keeps dying is not opened for ever: see [MOST_DEATHS] and [StoppedPage].
 *
 * Called by the `RustWebViewClient` that wry generates (`.cargo/config.toml`). Everything
 * runs on the UI thread.
 */
object PageProcess {
    /** This many deaths in view within [WINDOW_MS], and the page is not opened again by itself. */
    internal const val MOST_DEATHS = 3
    internal const val WINDOW_MS = 2 * 60_000L

    private val deaths = ArrayDeque<Long>()
    private var waiting = WeakReference<Activity>(null)
    private var stopped = false
    private val untold = ArrayDeque<JSONObject>()
    private var listener: ((JSONObject) -> Unit)? = null

    /** What is painted while there is no page. Null until the page says which theme it uses. */
    internal var dark: Boolean? = null

    /** Nothing is on screen but [StoppedPage]. */
    internal val isStopped: Boolean get() = stopped

    /** For the log: also hears of the deaths from before it was here. */
    internal fun listen(listener: (JSONObject) -> Unit) {
        this.listener = listener
        while (true) listener(untold.removeFirstOrNull() ?: break)
    }

    /** `WebViewClient.onRenderProcessGone`. Always handled: the alternative is that the app closes. */
    @JvmStatic
    fun gone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        val activity = view.context as? Activity
        (view.parent as? ViewGroup)?.removeView(view)
        view.destroy()
        // All the WebViews of the app share that process: this one was left by an activity already recreated.
        if (activity?.isDestroyed == true) return true

        val inView = (activity as? LifecycleOwner)?.lifecycle?.currentState?.isAtLeast(Lifecycle.State.STARTED) == true
        val now = SystemClock.elapsedRealtime()
        // Those of the background do not count: each one needs the user to come back first.
        if (inView) deaths.addLast(now)
        while (deaths.isNotEmpty() && now - deaths.first() > WINDOW_MS) deaths.removeFirst()
        val stop = inView && deaths.size >= MOST_DEATHS
        val then = when {
            activity == null || activity.isFinishing -> "nothing"
            stop -> "stopped"
            inView -> "reopened"
            else -> "waiting"
        }
        tell(JSONObject().put("crashed", detail.didCrash()).put("foreground", inView).put("deaths", deaths.size).put("action", then))

        if (activity == null) return true
        when (then) {
            "stopped" -> {
                stopped = true
                StoppedPage.show(activity, dark, detail.didCrash()) { retry(activity) }
            }
            // Not from inside the WebView's own call.
            "reopened" -> Handler(Looper.getMainLooper()).post { if (!activity.isFinishing && !activity.isDestroyed) activity.recreate() }
            "waiting" -> waiting = WeakReference(activity)
        }
        return true
    }

    /** The activity is back in view: its page may have died meanwhile. */
    internal fun resumed(activity: Activity) {
        if (waiting.get() !== activity) return
        waiting.clear()
        activity.recreate()
    }

    /** There is a page again. */
    internal fun opened() {
        stopped = false
    }

    private fun retry(activity: Activity) {
        deaths.clear()
        activity.recreate()
    }

    private fun tell(event: JSONObject) {
        val listener = listener
        if (listener != null) listener(event) else untold.addLast(event)
    }

    /** For the tests: it lives as long as the process. */
    internal fun reset() {
        deaths.clear()
        untold.clear()
        waiting.clear()
        stopped = false
        listener = null
        dark = null
    }
}
