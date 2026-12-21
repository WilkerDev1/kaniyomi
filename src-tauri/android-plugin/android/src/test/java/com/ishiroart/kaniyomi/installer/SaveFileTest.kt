package com.ishiroart.kaniyomi.installer

import android.app.Activity
import android.app.Application
import android.content.Intent
import android.net.Uri
import android.os.Looper
import androidx.appcompat.app.AppCompatActivity
import app.tauri.plugin.Invoke
import com.fasterxml.jackson.databind.ObjectMapper
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class SaveFileTest {

    class TestActivity : AppCompatActivity() {
        override fun onCreate(savedInstanceState: android.os.Bundle?) {
            setTheme(androidx.appcompat.R.style.Theme_AppCompat)
            super.onCreate(savedInstanceState)
        }
    }

    private val place = Uri.parse("content://docs/document/1")
    private val answers = LinkedBlockingQueue<Pair<String, String>>()
    private val file = File.createTempFile("copy", null).apply { writeText("a whole copy") }

    private fun ask(plugin: ApkInstallerPlugin) {
        val args = JSONObject().put("path", file.path).put("name", "kaniyomi.tachibk").put("mime", "application/octet-stream")
        plugin.saveFile(Invoke(1, "saveFile", 1, 2, { id, data -> answers.add((if (id == 1L) "ok" else "error") to data) }, args.toString(), ObjectMapper()))
        shadowOf(Looper.getMainLooper()).idle()
    }

    private fun answer(): Pair<String, String> {
        shadowOf(Looper.getMainLooper()).idle()
        return answers.poll(5, TimeUnit.SECONDS) ?: error("no answer")
    }

    private fun Activity.pick(uri: Uri?) {
        val asked = shadowOf(this).nextStartedActivityForResult
        assertNotNull("the picker opens", asked)
        assertEquals(Intent.ACTION_CREATE_DOCUMENT, asked.intent.action)
        assertEquals("kaniyomi.tachibk", asked.intent.getStringExtra(Intent.EXTRA_TITLE))
        shadowOf(this).receiveResult(asked.intent, if (uri == null) Activity.RESULT_CANCELED else Activity.RESULT_OK, uri?.let { Intent().setData(it) })
    }

    @Test
    fun `the file goes to the place that was picked, also in the activity that replaces the first one`() {
        val first = Robolectric.buildActivity(TestActivity::class.java).setup()
        val plugin = ApkInstallerPlugin(first.get()).apply { onResume(first.get()) }
        val written = ByteArrayOutputStream()
        shadowOf(first.get().contentResolver).registerOutputStream(place, written)
        ask(plugin)
        first.get().pick(place)
        assertEquals("ok", answer().also { assertTrue(it.second, "\"saved\":true" in it.second) }.first)
        assertEquals("a whole copy", written.toString())

        first.pause().stop().destroy()
        val second = Robolectric.buildActivity(TestActivity::class.java).setup()
        plugin.onResume(second.get())
        written.reset()
        ask(plugin)
        second.get().pick(place)
        assertTrue("\"saved\":true" in answer().second)
        assertEquals("a whole copy", written.toString())
    }

    @Test
    fun `closing the picker is not an error, and saves nothing`() {
        val activity = Robolectric.buildActivity(TestActivity::class.java).setup().get()
        val plugin = ApkInstallerPlugin(activity).apply { onResume(activity) }
        ask(plugin)
        activity.pick(null)
        assertEquals("ok" to true, answer().let { it.first to ("\"saved\":false" in it.second) })
        assertNull(answers.poll())
    }

    @Test
    fun `a place that cannot be written is an error with its reason`() {
        val activity = Robolectric.buildActivity(TestActivity::class.java).setup().get()
        val plugin = ApkInstallerPlugin(activity).apply { onResume(activity) }
        shadowOf(activity.contentResolver).registerOutputStream(place, object : OutputStream() {
            override fun write(b: Int) = throw IOException("sin espacio")
        })
        ask(plugin)
        activity.pick(place)
        val (kind, data) = answer()
        assertEquals("error", kind)
        assertTrue(data, "sin espacio" in data)
    }
}
