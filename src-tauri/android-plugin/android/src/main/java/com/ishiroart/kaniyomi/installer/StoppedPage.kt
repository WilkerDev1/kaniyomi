package com.ishiroart.kaniyomi.installer

import android.app.Activity
import android.content.res.ColorStateList
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.view.Gravity
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat

/**
 * What is seen when the page died over and over (see [PageProcess]): there is no page to say it, so it
 * is said here, in the colors of the default theme (`m3Palettes.ts`).
 */
internal object StoppedPage {
    private const val MAX_WIDTH_DP = 520

    private class Colors(surface: String, onSurface: String, onSurfaceVariant: String, primary: String, onPrimary: String) {
        val surface = Color.parseColor(surface)
        val onSurface = Color.parseColor(onSurface)
        val onSurfaceVariant = Color.parseColor(onSurfaceVariant)
        val primary = Color.parseColor(primary)
        val onPrimary = Color.parseColor(onPrimary)
    }

    /** [dark]: theme of the page that was there; null for that of the system. */
    fun show(activity: Activity, dark: Boolean?, crashed: Boolean, onRetry: () -> Unit) {
        val night = activity.resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK == Configuration.UI_MODE_NIGHT_YES
        val colors = if (dark ?: night) {
            Colors("#211A18", "#EDE0DD", "#D8C2BC", "#FFB59D", "#5F1600")
        } else {
            Colors("#FCFCFC", "#211A18", "#53433F", "#AE3200", "#FFFFFF")
        }
        fun dp(value: Int) = (value * activity.resources.displayMetrics.density).toInt()
        fun row(top: Int) = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(top) }

        val title = TextView(activity).apply {
            text = "No se puede mostrar Kaniyomi"
            textSize = 24f
            setTextColor(colors.onSurface)
            gravity = Gravity.CENTER
            ViewCompat.setAccessibilityHeading(this, true)
        }
        val message = TextView(activity).apply {
            text = "La pantalla se ha cerrado varias veces seguidas. Tu biblioteca y tu progreso están guardados.\n\n" +
                if (crashed) {
                    "Si vuelve a pasar, actualiza «Android System WebView» en Google Play."
                } else {
                    "Al dispositivo le falta memoria: cierra otras aplicaciones e inténtalo de nuevo."
                }
            textSize = 16f
            setTextColor(colors.onSurfaceVariant)
            setLineSpacing(0f, 1.15f)
            gravity = Gravity.CENTER
        }
        val button = Button(activity, null, 0).apply {
            text = "Intentar de nuevo"
            isAllCaps = false
            textSize = 16f
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
            setTextColor(colors.onPrimary)
            gravity = Gravity.CENTER
            isClickable = true
            isFocusable = true
            minHeight = dp(56)
            setPadding(dp(24), dp(12), dp(24), dp(12))
            val shape = GradientDrawable().apply {
                cornerRadius = dp(28).toFloat()
                setColor(colors.primary)
            }
            background = RippleDrawable(ColorStateList.valueOf(colors.onPrimary and 0x33FFFFFF), shape, null)
            setOnClickListener {
                isEnabled = false
                onRetry()
            }
        }
        val column = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(24), dp(24), dp(24), dp(24))
            addView(title, row(0))
            addView(message, row(16))
            addView(button, row(32))
        }
        val screen = ScrollView(activity).apply {
            isFillViewport = true
            setBackgroundColor(colors.surface)
            val wide = activity.resources.configuration.screenWidthDp > MAX_WIDTH_DP
            addView(column, FrameLayout.LayoutParams(if (wide) dp(MAX_WIDTH_DP) else MATCH_PARENT, WRAP_CONTENT, Gravity.CENTER_HORIZONTAL))
            // Read out when it appears, as a new screen is.
            ViewCompat.setAccessibilityPaneTitle(this, title.text)
        }
        ViewCompat.setOnApplyWindowInsetsListener(screen) { view: View, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            insets
        }
        activity.setContentView(screen)
        // The reader hides them.
        WindowCompat.getInsetsController(activity.window, screen).show(WindowInsetsCompat.Type.systemBars())
    }
}
