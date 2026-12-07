package com.ishiroart.kaniyomi.installer

import android.app.Application
import android.os.Bundle
import android.os.Looper
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import app.tauri.plugin.PluginManager
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config

/** A change of text size or color palette makes Android replace the activity, and Tauri its WebView. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class ActivityRecreationTest {

    /** Calls the plugins when the generated `TauriActivity` does. */
    class TestActivity : AppCompatActivity() {
        override fun onCreate(savedInstanceState: Bundle?) {
            setTheme(androidx.appcompat.R.style.Theme_AppCompat)
            super.onCreate(savedInstanceState)
            PluginManager.onCreate(this)
        }

        override fun onResume() {
            super.onResume()
            PluginManager.onResume(this)
        }

        override fun onDestroy() {
            super.onDestroy()
            PluginManager.onDestroy(this)
        }

        /** wry creates the WebView from a message that arrives once the activity is on screen. */
        fun openPage(): WebView {
            val webView = WebView(this)
            setContentView(webView)
            PluginManager.onWebViewCreated(webView)
            PluginManager.onWebViewHistoryChanged(webView)
            shadowOf(Looper.getMainLooper()).idle()
            // Nothing run so far has an effect: the page had no <html> yet. Then it adds its history entry.
            webView.evaluateJavascript("loaded", null)
            PluginManager.onWebViewHistoryChanged(webView)
            return webView
        }
    }

    private fun start(): ActivityController<TestActivity> = Robolectric.buildActivity(TestActivity::class.java).setup()

    private val WebView.lastScript: String? get() = shadowOf(this).lastEvaluatedJavascript

    private fun assertBackReaches(activity: TestActivity, webView: WebView) {
        activity.onBackPressedDispatcher.onBackPressed()
        shadowOf(Looper.getMainLooper()).idle()
        assertTrue("Back: ${webView.lastScript}", webView.lastScript.orEmpty().contains("__kaniyomiHandleBack"))
    }

    @Test
    fun `back and insets follow the new activity`() {
        var current = start()
        PluginManager.load(null, "kaniyomi-android-installer", ApkInstallerPlugin(current.get()), "{}")
        assertBackReaches(current.get(), current.get().openPage())

        repeat(2) {
            current.pause().stop().destroy()
            current = start()
            val page = current.get().openPage()
            val insets = page.lastScript.orEmpty()
            assertTrue("Insets: $insets", "--native-inset-bottom" in insets && "--native-inset-ime" in insets)
            assertBackReaches(current.get(), page)
        }
    }
}
