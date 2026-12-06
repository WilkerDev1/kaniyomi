package com.ishiroart.kaniyomi.installer

import androidx.core.content.FileProvider

/**
 * Empty subclass: gives the provider a unique manifest `android:name` so it merges cleanly
 * alongside any other `androidx.core.content.FileProvider` in the final app.
 */
class KaniyomiUpdateFileProvider : FileProvider()
