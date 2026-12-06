package com.ishiroart.kaniyomi.bridge

@Suppress("ClassName")
internal object log {
    private const val TAG = "AnimeBridge"

    fun info(message: String) = android.util.Log.i(TAG, message).let {}
    fun warn(message: String, error: Throwable? = null) =
        (if (error == null) android.util.Log.w(TAG, message) else android.util.Log.w(TAG, message, error)).let {}
}
