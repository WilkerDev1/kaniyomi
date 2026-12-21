package com.ishiroart.kaniyomi.installer

import android.app.Application
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebView
import android.widget.Button
import android.widget.TextView
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.android.controller.ActivityController
import org.robolectric.annotation.Config
import java.time.Duration

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class PageProcessTest {
    /** Only what a page needs: the activity that shows it. */
    class PageActivity : androidx.activity.ComponentActivity() {
        override fun onResume() {
            super.onResume()
            PageProcess.resumed(this)
        }
    }

    private class Gone(private val crashed: Boolean) : RenderProcessGoneDetail() {
        override fun didCrash() = crashed
        override fun rendererPriorityAtExit() = WebView.RENDERER_PRIORITY_IMPORTANT
    }

    private val told = mutableListOf<JSONObject>()
    private val actions get() = told.map { it.getString("action") }
    private lateinit var controller: ActivityController<PageActivity>
    private val activity get() = controller.get()

    @Before
    fun start() {
        PageProcess.reset()
        PageProcess.listen(told::add)
        controller = Robolectric.buildActivity(PageActivity::class.java).setup()
    }

    private fun openPage() = WebView(activity).also {
        activity.setContentView(it)
        PageProcess.opened()
    }

    private fun die(page: WebView, crashed: Boolean = true) {
        assertTrue("the app closes when nobody answers", PageProcess.gone(page, Gone(crashed)))
        shadowOf(Looper.getMainLooper()).idle()
    }

    private fun <T : View> find(view: View, type: Class<T>): List<T> =
        listOfNotNull(if (type.isInstance(view)) type.cast(view) else null) +
            ((view as? ViewGroup)?.let { group -> (0 until group.childCount).flatMap { find(group.getChildAt(it), type) } } ?: emptyList())

    private val texts get() = find(activity.window.decorView, TextView::class.java).joinToString("\n") { it.text }

    @Test
    fun `a page that dies in view gets a new activity`() {
        val before = activity
        val page = openPage()
        die(page)
        assertNotSame(before, activity)
        assertTrue(shadowOf(page).wasDestroyCalled())
        assertEquals(listOf("reopened"), actions)
        assertFalse(PageProcess.isStopped)
    }

    @Test
    fun `the page of an activity already recreated is nobody's`() {
        val old = openPage()
        controller.recreate()
        val page = openPage()
        die(old)
        assertEquals(emptyList<String>(), actions)
        die(page)
        assertEquals("one death, told once", listOf("reopened"), actions)
    }

    @Test
    fun `in the background it waits for the user, however many times`() {
        repeat(PageProcess.MOST_DEATHS + 1) {
            val before = activity
            val page = openPage()
            controller.pause().stop()
            die(page, crashed = false)
            assertSame(before, activity)
            controller.start().resume()
            shadowOf(Looper.getMainLooper()).idle()
            assertNotSame(before, activity)
        }
        assertEquals(setOf("waiting"), actions.toSet())
    }

    @Test
    fun `one that keeps dying is not opened for ever`() {
        repeat(PageProcess.MOST_DEATHS - 1) { die(openPage()) }
        val before = activity
        die(openPage())
        assertSame("no other try", before, activity)
        assertEquals(listOf("reopened", "reopened", "stopped"), actions)
        assertTrue(PageProcess.isStopped)
        assertTrue(texts, "progreso están guardados" in texts && "WebView" in texts)

        // Only when asked to, and then from zero.
        find(activity.window.decorView, Button::class.java).single().performClick()
        shadowOf(Looper.getMainLooper()).idle()
        assertNotSame(before, activity)
        die(openPage())
        assertEquals("reopened", actions.last())
    }

    @Test
    fun `now and then is not over and over`() {
        repeat(PageProcess.MOST_DEATHS * 2) {
            die(openPage(), crashed = false)
            shadowOf(Looper.getMainLooper()).idleFor(Duration.ofMillis(PageProcess.WINDOW_MS / (PageProcess.MOST_DEATHS - 1) + 1))
        }
        assertEquals(setOf("reopened"), actions.toSet())
    }

    @Test
    fun `deaths from before anyone listened are told too`() {
        PageProcess.reset()
        die(openPage(), crashed = false)
        assertTrue(told.isEmpty())
        PageProcess.listen(told::add)
        assertEquals(1, told.size)
        assertFalse(told.single().getBoolean("crashed"))
        assertTrue(told.single().getBoolean("foreground"))
    }
}
