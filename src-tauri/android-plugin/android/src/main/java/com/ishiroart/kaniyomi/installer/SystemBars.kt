package com.ishiroart.kaniyomi.installer

import android.app.Activity
import android.webkit.WebView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import java.lang.ref.WeakReference

/**
 * The app draws behind the status and navigation bars (`enableEdgeToEdge` in the generated
 * activity), so the page needs two things from here:
 *
 *  - Icon color. Android picks it from the system's dark mode, but the theme belongs to the page.
 *  - Bar sizes. Until recently `env(safe-area-inset-*)` in a WebView only covered the display
 *    cutout: the navigation bar counted as 0. They are written to `--native-inset-*`, which
 *    `src/index.css` combines with `env()`. `--native-inset-ime` is what the keyboard covers.
 *
 * Everything runs on the UI thread.
 */
internal class SystemBars {

    private var webView = WeakReference<WebView>(null)

    /** Null until the page reports its theme. */
    private var dark: Boolean? = null

    fun attach(view: WebView) {
        webView = WeakReference(view)
        ViewCompat.setOnApplyWindowInsetsListener(view) { v, insets ->
            sendInsets(view, insets)
            // The WebView still handles them itself: `env()` and the keyboard depend on it.
            ViewCompat.onApplyWindowInsets(v, insets)
        }
    }

    /** [dark]: what is painted behind the bars is dark, so their icons must be light. */
    fun setDark(activity: Activity, dark: Boolean) {
        this.dark = dark
        restore(activity)
        sendCurrentInsets()
    }

    /** A new activity starts with the colors of the system. */
    fun restore(activity: Activity) {
        val light = !(dark ?: return)
        val window = activity.window
        WindowCompat.getInsetsController(window, window.decorView).apply {
            isAppearanceLightStatusBars = light
            isAppearanceLightNavigationBars = light
        }
    }

    /** For a page that loaded after Android announced them. */
    fun sendCurrentInsets() {
        val view = webView.get() ?: return
        ViewCompat.getRootWindowInsets(view)?.let { sendInsets(view, it) }
    }

    private fun sendInsets(view: WebView, insets: WindowInsetsCompat) {
        val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
        // The page uses `width=device-width`, so a CSS pixel is a dp.
        val density = view.resources.displayMetrics.density
        val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
        val css = listOf("top" to bars.top, "right" to bars.right, "bottom" to bars.bottom, "left" to bars.left, "ime" to ime)
            .joinToString("") { (side, px) -> "s.setProperty('--native-inset-$side','${px / density}px');" }
        view.evaluateJavascript("(function(){var r=document.documentElement;if(!r)return;var s=r.style;$css})()", null)
    }
}
