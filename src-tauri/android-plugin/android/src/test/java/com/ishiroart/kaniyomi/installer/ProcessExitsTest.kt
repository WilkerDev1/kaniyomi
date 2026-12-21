package com.ishiroart.kaniyomi.installer

import android.app.ActivityManager
import android.app.Application
import android.app.ApplicationExitInfo
import android.content.Context
import org.json.JSONArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowActivityManager

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34], application = Application::class)
class ProcessExitsTest {
    private val context: Context get() = RuntimeEnvironment.getApplication()

    private fun ended(reason: Int, at: Long, importance: Int = 100) {
        val exit = ShadowActivityManager.ApplicationExitInfoBuilder.newBuilder()
            .setReason(reason).setTimestamp(at).setImportance(importance).setStatus(9).setPss(512_000).setDescription("why")
            .build()
        shadowOf(context.getSystemService(ActivityManager::class.java)).addApplicationExitInfo(exit)
    }

    private fun JSONArray.reasons() = List(length()) { getJSONObject(it).getString("reason") }

    @Test
    fun eachUnexpectedEndIsToldOnce() {
        assertEquals(0, ProcessExits.takeNew(context).length())
        ended(ApplicationExitInfo.REASON_LOW_MEMORY, 1_000, importance = 400)
        ended(ApplicationExitInfo.REASON_USER_REQUESTED, 2_000)
        ended(ApplicationExitInfo.REASON_CRASH_NATIVE, 3_000)
        val exits = ProcessExits.takeNew(context)
        assertEquals(listOf("low-memory", "native-crash"), exits.reasons())
        assertFalse(exits.getJSONObject(0).getBoolean("foreground"))
        val crash = exits.getJSONObject(1)
        assertEquals(listOf(3_000L, true, 9, "why", 512_000L), listOf(crash.getLong("at"), crash.getBoolean("foreground"), crash.getInt("status"), crash.getString("description"), crash.getLong("pssKb")))

        assertEquals(0, ProcessExits.takeNew(context).length())
        ended(ApplicationExitInfo.REASON_ANR, 4_000)
        assertEquals(listOf("anr"), ProcessExits.takeNew(context).reasons())
    }

    @Test
    @Config(sdk = [29])
    fun beforeAndroid11ThereIsNothingToTell() = assertEquals(0, ProcessExits.takeNew(context).length())
}
