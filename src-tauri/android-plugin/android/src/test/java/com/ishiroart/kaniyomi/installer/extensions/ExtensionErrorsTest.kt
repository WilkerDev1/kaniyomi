package com.ishiroart.kaniyomi.installer.extensions

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.net.UnknownHostException

/** `failure.rs` reads what these write. */
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = android.app.Application::class)
class ExtensionErrorsTest {

    private fun frame(name: String, method: String) = StackTraceElement(name, method, "F.kt", 12)

    @Test
    fun theLogGetsTheClassAndFramesOfTheRootCause() {
        val root = NullPointerException("rows").apply {
            stackTrace = Array(40) { if (it == 1) frame("eu.kanade.tachiyomi.extension.es.x.X", "parse") else frame("java.util.List", "get$it") }
        }
        val text = describeWithFailure(RuntimeException("wrapper", root))
        val (message, detail) = text.split(FAILURE_MARK)
        assertEquals("La extensión falló: rows", message)
        val failure = JSONObject(detail)
        assertEquals("eu.kanade.tachiyomi.extension.es.x.X.parse(F.kt:12)", failure.getString("at"))
        val stack = failure.getString("stack").lines()
        assertEquals("java.lang.NullPointerException: rows", stack[0])
        assertEquals("\tat eu.kanade.tachiyomi.extension.es.x.X.parse(F.kt:12)", stack[2])
        assertEquals("Wrapped by: java.lang.RuntimeException: wrapper", stack[13])
        assertTrue(failure.getString("stack").length <= 3500)
    }

    @Test
    fun aKnownErrorKeepsItsTextAndItsClass() {
        val text = describeWithFailure(UnknownHostException("x.test"))
        assertEquals(describeExtensionError(UnknownHostException("x.test")), text.substringBefore(FAILURE_MARK))
        assertTrue(text.contains("java.net.UnknownHostException: x.test"))
    }

    @Test
    fun anExceptionWithoutFramesOrTextIsStillNamed() {
        val text = describeWithFailure(IllegalStateException().apply { stackTrace = emptyArray() })
        val failure = JSONObject(text.substringAfter(FAILURE_MARK))
        assertFalse(failure.has("at"))
        assertEquals("java.lang.IllegalStateException", failure.getString("stack"))
    }
}
