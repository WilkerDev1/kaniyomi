package com.ishiroart.kaniyomi.installer

import android.app.ActivityManager
import android.app.ActivityManager.RunningAppProcessInfo
import android.app.ApplicationExitInfo
import android.content.Context
import android.os.Build
import androidx.annotation.RequiresApi
import org.json.JSONArray
import org.json.JSONObject

/**
 * How the app ended the last times. A crash of the system's own code, or a kill for lack of memory,
 * leaves nothing in the app's log: only Android knows (11 and later).
 */
internal object ProcessExits {
    private const val PREFS = "kaniyomi-process-exits"
    private const val SEEN = "seen"
    private const val MOST = 10
    private const val TRACE_CHARS = 3500

    /**
     * The ones that nobody asked for and were not returned before, oldest first, as `ProcessExit[]`.
     *
     * Android also keeps those of the WebView helper processes under this app's name: they end with it, also
     * when the user closes it, and say nothing about the app. The first call only takes note of where to start.
     */
    fun takeNew(context: Context): JSONArray {
        val out = JSONArray()
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return out
        val manager = context.getSystemService(ActivityManager::class.java) ?: return out
        val prefs = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val own = context.applicationInfo.processName
        val exits = manager.getHistoricalProcessExitReasons(null, 0, 0).filter { it.processName == own }
        val first = !prefs.contains(SEEN)
        val seen = prefs.getLong(SEEN, 0)
        val new = if (first) emptyList() else exits.filter { it.timestamp > seen }
        new.filter { nameOf(it.reason) != null }
            .sortedBy { it.timestamp }
            .takeLast(MOST)
            .forEach { out.put(describe(it)) }
        val last = exits.maxOfOrNull { it.timestamp } ?: 0
        if (first || last > seen) prefs.edit().putLong(SEEN, last).apply()
        return out
    }

    @RequiresApi(Build.VERSION_CODES.R)
    private fun describe(exit: ApplicationExitInfo) = JSONObject()
        .put("reason", nameOf(exit.reason))
        .put("at", exit.timestamp)
        .put("foreground", exit.importance <= RunningAppProcessInfo.IMPORTANCE_FOREGROUND_SERVICE)
        .put("status", exit.status)
        .putOpt("description", exit.description?.take(300))
        .put("pssKb", exit.pss)
        .putOpt("trace", if (exit.reason == ApplicationExitInfo.REASON_ANR) mainThread(exit) else null)

    /** The one that has to answer the user. The rest of the file is long and says nothing of the cause. */
    @RequiresApi(Build.VERSION_CODES.R)
    private fun mainThread(exit: ApplicationExitInfo): String? = runCatching {
        exit.traceInputStream?.bufferedReader()?.useLines { lines ->
            lines.dropWhile { !it.startsWith("\"main\"") }.takeWhile { it.isNotBlank() }.joinToString("\n").take(TRACE_CHARS)
        }
    }.getOrNull()?.ifEmpty { null }

    /** Null when the user, an update or the app itself ended it. */
    @RequiresApi(Build.VERSION_CODES.R)
    private fun nameOf(reason: Int): String? = when (reason) {
        ApplicationExitInfo.REASON_CRASH -> "crash"
        ApplicationExitInfo.REASON_CRASH_NATIVE -> "native-crash"
        ApplicationExitInfo.REASON_ANR -> "anr"
        ApplicationExitInfo.REASON_LOW_MEMORY -> "low-memory"
        ApplicationExitInfo.REASON_SIGNALED -> "signal"
        ApplicationExitInfo.REASON_INITIALIZATION_FAILURE -> "init-failure"
        ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "excessive-resources"
        ApplicationExitInfo.REASON_DEPENDENCY_DIED -> "dependency-died"
        ApplicationExitInfo.REASON_OTHER, ApplicationExitInfo.REASON_UNKNOWN -> "other"
        else -> null
    }
}
