package com.ishiroart.kaniyomi.installer

import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.text.TextUtils
import android.view.GestureDetector
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowManager
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.annotation.OptIn
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.mediacodec.MediaCodecSelector
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.PlayerView
import java.util.Locale
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * Fullscreen native player (Media3 ExoPlayer) with Aniyomi-style gestures:
 *  - vertical swipe on the left / right side: brightness / volume
 *  - double tap on the left / right side: -10 s / +10 s
 *
 * Started by [ApkInstallerPlugin] for a result; [finish] always reports the playback position.
 */
@OptIn(UnstableApi::class)
class KaniyomiPlayerActivity : ComponentActivity() {

    companion object {
        const val BACKEND = "exoplayer"
        const val EXTRA_REQUEST = "com.ishiroart.kaniyomi.player.REQUEST"
        const val EXTRA_POSITION_SEC = "com.ishiroart.kaniyomi.player.POSITION_SEC"
        const val EXTRA_DURATION_SEC = "com.ishiroart.kaniyomi.player.DURATION_SEC"
        const val EXTRA_COMPLETED = "com.ishiroart.kaniyomi.player.COMPLETED"
        const val EXTRA_ERROR = "com.ishiroart.kaniyomi.player.ERROR"

        private const val STATE_POSITION = "position"
        private const val STATE_DURATION = "duration"
        private const val STATE_SPEED = "speed"
        private const val STATE_STARTED = "started"

        /** Same threshold as `COMPLETION_THRESHOLD` in `src-tauri/src/player.rs`. */
        private const val COMPLETION_THRESHOLD = 0.85
        private const val SEEK_MS = 10_000L
        private const val SKIP_INTRO_MS = 85_000L

        // When skipping the intro is offered: same numbers as `offersSkipIntro` in `src/player/seeking.ts`.
        private const val INTRO_WINDOW_MS = 300_000L
        private const val INTRO_WINDOW_RATIO = 0.3
        private const val INTRO_CHECK_MS = 500L
        private const val CONTROLS_TIMEOUT_MS = 3_500
        private const val HTTP_TIMEOUT_MS = 20_000
        private val SPEEDS = floatArrayOf(0.5f, 0.75f, 1f, 1.25f, 1.5f, 1.75f, 2f)

        private var aliveCount = 0

        /** Whether a player activity exists. UI thread only. */
        internal val isAlive: Boolean
            get() = aliveCount > 0
    }

    private enum class Drag { NONE, BRIGHTNESS, VOLUME }

    private lateinit var request: PlaybackRequest
    private lateinit var audio: AudioManager
    private lateinit var playerView: PlayerView
    private lateinit var topBar: LinearLayout
    private lateinit var speedButton: TextView
    private lateinit var skipIntroButton: TextView
    private lateinit var unlockButton: ImageButton
    private lateinit var indicator: TextView

    private var player: ExoPlayer? = null

    // Survives releasing the player in onStop().
    private var positionMs = 0L
    private var durationMs = 0L
    private var speed = 1f
    private var playWhenReady = true

    private var hasStarted = false
    private var ended = false
    private var fatalError: String? = null
    private var locked = false

    // Error recovery: subtitles that failed to load, and the container type to assume.
    private val brokenSubtitles = HashSet<String>()
    private var treatAsHls = false
    private var containerRetried = false

    private var drag = Drag.NONE
    private var dragStart = 0f

    /** Where the intro was skipped, or -1. Offered again only before that point. */
    private var introSkippedAt = -1L
    private val introCheck = Runnable { updateSkipIntro() }

    private val hideIndicator = Runnable { indicator.visibility = View.GONE }
    private val hideUnlock = Runnable { unlockButton.visibility = View.GONE }

    // ---- Lifecycle -------------------------------------------------------------------------

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        aliveCount++

        val parsed = try {
            PlaybackRequest.parse(intent.getStringExtra(EXTRA_REQUEST).orEmpty())
        } catch (e: Exception) {
            fatalError = "Petición de reproducción inválida: ${e.message}"
            finish()
            return
        }
        request = parsed
        positionMs = savedInstanceState?.getLong(STATE_POSITION) ?: parsed.startPositionMs
        durationMs = savedInstanceState?.getLong(STATE_DURATION) ?: 0L
        speed = savedInstanceState?.getFloat(STATE_SPEED) ?: parsed.speed
        hasStarted = savedInstanceState?.getBoolean(STATE_STARTED) ?: false
        treatAsHls = looksLikeHls(parsed.url)

        audio = getSystemService(AUDIO_SERVICE) as AudioManager
        volumeControlStream = AudioManager.STREAM_MUSIC
        requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.attributes = window.attributes.apply {
                layoutInDisplayCutoutMode =
                    WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
            }
        }

        setContentView(buildUi())
        hideSystemBars()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (locked) showUnlockButton() else finish()
            }
        })
    }

    override fun onStart() {
        super.onStart()
        if (::request.isInitialized && !isFinishing && player == null) startPlayer()
    }

    override fun onStop() {
        releasePlayer()
        super.onStop()
    }

    override fun onDestroy() {
        releasePlayer()
        aliveCount--
        super.onDestroy()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        captureProgress()
        outState.putLong(STATE_POSITION, positionMs)
        outState.putLong(STATE_DURATION, durationMs)
        outState.putFloat(STATE_SPEED, speed)
        outState.putBoolean(STATE_STARTED, hasStarted)
        super.onSaveInstanceState(outState)
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) hideSystemBars()
    }

    /** Single exit point (back, end of video, fatal error): reports the result to the plugin. */
    override fun finish() {
        captureProgress()
        if (ended && durationMs > 0) positionMs = durationMs
        val completed = durationMs > 0 && positionMs.toDouble() / durationMs >= COMPLETION_THRESHOLD
        setResult(
            RESULT_OK,
            Intent()
                .putExtra(EXTRA_POSITION_SEC, positionMs / 1000.0)
                .putExtra(EXTRA_DURATION_SEC, durationMs / 1000.0)
                .putExtra(EXTRA_COMPLETED, completed)
                .putExtra(EXTRA_ERROR, fatalError)
        )
        super.finish()
    }

    // ---- Playback --------------------------------------------------------------------------

    private fun startPlayer() {
        val http = DefaultHttpDataSource.Factory()
            .setAllowCrossProtocolRedirects(true)
            .setConnectTimeoutMs(HTTP_TIMEOUT_MS)
            .setReadTimeoutMs(HTTP_TIMEOUT_MS)
            .setDefaultRequestProperties(request.headers)
        request.userAgent?.let { http.setUserAgent(it) }

        val renderers = DefaultRenderersFactory(this).setEnableDecoderFallback(true)
        if (request.preferSoftwareDecoder) {
            renderers.setMediaCodecSelector { mimeType, secure, tunneling ->
                MediaCodecSelector.DEFAULT.getDecoderInfos(mimeType, secure, tunneling)
                    .sortedByDescending { it.softwareOnly }
            }
        }

        val exo = ExoPlayer.Builder(this, renderers)
            .setMediaSourceFactory(
                DefaultMediaSourceFactory(this)
                    .setDataSourceFactory(DefaultDataSource.Factory(this, http))
            )
            .setSeekBackIncrementMs(SEEK_MS)
            .setSeekForwardIncrementMs(SEEK_MS)
            .setHandleAudioBecomingNoisy(true)
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(C.USAGE_MEDIA)
                    .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
                    .build(),
                true
            )
            .build()

        exo.trackSelectionParameters = exo.trackSelectionParameters.buildUpon()
            .apply {
                request.audioLang?.let { setPreferredAudioLanguage(it) }
                request.subtitleLang?.let { setPreferredTextLanguage(it) }
            }
            .build()
        exo.addListener(playerListener)
        exo.setPlaybackSpeed(speed)
        exo.playWhenReady = playWhenReady
        player = exo
        playerView.player = exo
        load(exo)
        updateSkipIntro()
    }

    private fun load(exo: ExoPlayer) {
        exo.setMediaItem(buildMediaItem(), if (positionMs > 0) positionMs else C.TIME_UNSET)
        exo.prepare()
    }

    private fun buildMediaItem(): MediaItem {
        val usable = request.subtitles.filter { it.url !in brokenSubtitles }
        val default = request.subtitleLang?.let { lang -> usable.find { sameLanguage(it.lang, lang) } }
            ?: usable.firstOrNull()
        return MediaItem.Builder()
            .setUri(request.url)
            .apply { if (treatAsHls) setMimeType(MimeTypes.APPLICATION_M3U8) }
            .setSubtitleConfigurations(usable.map { sub ->
                MediaItem.SubtitleConfiguration.Builder(Uri.parse(sub.url))
                    .setMimeType(subtitleMimeType(sub.url))
                    .setLanguage(sub.lang.ifEmpty { null })
                    .setLabel(sub.label.ifEmpty { null })
                    .setSelectionFlags(if (sub === default) C.SELECTION_FLAG_DEFAULT else 0)
                    .build()
            })
            .build()
    }

    private fun captureProgress() {
        val p = player ?: return
        // Before the first frame the position is not meaningful: keep the requested start.
        if (hasStarted) positionMs = p.currentPosition.coerceAtLeast(0L)
        if (p.duration != C.TIME_UNSET && !p.isCurrentMediaItemLive) durationMs = p.duration
    }

    private fun releasePlayer() {
        val p = player ?: return
        captureProgress()
        playWhenReady = p.playWhenReady
        playerView.player = null
        player = null
        updateSkipIntro()
        p.removeListener(playerListener)
        p.release()
    }

    private val playerListener = object : Player.Listener {
        override fun onPlaybackStateChanged(state: Int) {
            if (state == Player.STATE_READY) {
                hasStarted = true
                captureProgress()
            } else if (state == Player.STATE_ENDED) {
                ended = true
                finish()
            }
        }

        override fun onPlaybackParametersChanged(parameters: PlaybackParameters) {
            speed = parameters.speed
            speedButton.text = speedLabel(speed)
        }

        override fun onPlayerError(error: PlaybackException) {
            val exo = player ?: return
            captureProgress()
            if (recover(exo, error)) return

            val message = describe(error)
            if (hasStarted) {
                // Mid-episode (usually the network): stay open, the play button retries.
                Toast.makeText(this@KaniyomiPlayerActivity, message, Toast.LENGTH_LONG).show()
                playerView.showController()
            } else {
                fatalError = message
                finish()
            }
        }
    }

    /** Retries what a different configuration can fix. */
    private fun recover(exo: ExoPlayer, error: PlaybackException): Boolean {
        if (error.errorCode == PlaybackException.ERROR_CODE_BEHIND_LIVE_WINDOW) {
            exo.seekToDefaultPosition()
            exo.prepare()
            return true
        }

        // A missing subtitle file must not prevent the video from playing.
        val failedUrl = generateSequence<Throwable>(error) { it.cause }
            .filterIsInstance<HttpDataSource.HttpDataSourceException>()
            .firstOrNull()?.dataSpec?.uri?.toString()
        if (failedUrl != null && request.subtitles.any { it.url == failedUrl } && brokenSubtitles.add(failedUrl)) {
            load(exo)
            return true
        }

        // The URL did not reveal whether this is HLS: try the other container once.
        val wrongContainer = error.errorCode == PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED ||
            error.errorCode == PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED ||
            error.errorCode == PlaybackException.ERROR_CODE_PARSING_MANIFEST_MALFORMED
        if (!hasStarted && !containerRetried && wrongContainer) {
            containerRetried = true
            treatAsHls = !treatAsHls
            load(exo)
            return true
        }
        return false
    }

    private fun describe(error: PlaybackException): String {
        val status = generateSequence<Throwable>(error) { it.cause }
            .filterIsInstance<HttpDataSource.InvalidResponseCodeException>()
            .firstOrNull()?.responseCode
        return when {
            status != null -> "El servidor de vídeo respondió HTTP $status"
            error.errorCode == PlaybackException.ERROR_CODE_IO_CLEARTEXT_NOT_PERMITTED ->
                "Android bloquea los vídeos http:// sin cifrar"
            else -> "No se pudo reproducir el vídeo (${error.errorCodeName})"
        }
    }

    // ---- UI --------------------------------------------------------------------------------

    private fun buildUi(): View {
        val root = FrameLayout(this).apply { setBackgroundColor(Color.BLACK) }

        playerView = PlayerView(this).apply {
            setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING)
            setShowNextButton(false)
            setShowPreviousButton(false)
            setShowSubtitleButton(true)
            controllerShowTimeoutMs = CONTROLS_TIMEOUT_MS
            setControllerVisibilityListener(PlayerView.ControllerVisibilityListener { visibility ->
                topBar.visibility = if (locked) View.GONE else visibility
                updateSkipIntro()
            })
        }
        root.addView(playerView, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))

        speedButton = textButton(speedLabel(speed), "Velocidad de reproducción") { cycleSpeed() }
        speedButton.setOnLongClickListener {
            player?.setPlaybackSpeed(1f)
            true
        }
        topBar = LinearLayout(this).apply {
            gravity = Gravity.CENTER_VERTICAL
            background = GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,
                intArrayOf(0xB3000000.toInt(), Color.TRANSPARENT)
            )
            addView(iconButton(R.drawable.kaniyomi_player_back, "Volver") { finish() })
            addView(buildTitles(), LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
            addView(speedButton)
            addView(iconButton(R.drawable.kaniyomi_player_rotate, "Girar pantalla") { toggleOrientation() })
            addView(iconButton(R.drawable.kaniyomi_player_lock_open, "Bloquear controles") { setLocked(true) })
        }
        root.addView(topBar, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.TOP))

        skipIntroButton = textButton("+85 s  Saltar intro", "Saltar 85 segundos") { skipIntro() }
        skipIntroButton.background = pill()
        skipIntroButton.visibility = View.GONE
        root.addView(
            skipIntroButton,
            FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.BOTTOM or Gravity.END)
        )

        unlockButton = iconButton(R.drawable.kaniyomi_player_lock, "Desbloquear controles") { setLocked(false) }
        unlockButton.background = pill()
        unlockButton.visibility = View.GONE
        root.addView(
            unlockButton,
            FrameLayout.LayoutParams(dp(56), dp(56), Gravity.CENTER_VERTICAL or Gravity.START)
                .apply { marginStart = dp(32) }
        )

        indicator = TextView(this).apply {
            setTextColor(Color.WHITE)
            textSize = 18f
            background = pill()
            setPadding(dp(20), dp(10), dp(20), dp(10))
            visibility = View.GONE
        }
        root.addView(
            indicator,
            FrameLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT, Gravity.TOP or Gravity.CENTER_HORIZONTAL)
                .apply { topMargin = dp(72) }
        )

        // The video goes under the display cutout; the controls must not.
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val safe = insets.getInsets(
                WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.systemBars()
            )
            topBar.setPadding(safe.left + dp(8), safe.top + dp(4), safe.right + dp(8), dp(16))
            (skipIntroButton.layoutParams as FrameLayout.LayoutParams).apply {
                marginEnd = safe.right + dp(24)
                // Above the time bar of PlayerView's own controls.
                bottomMargin = safe.bottom + dp(88)
            }
            skipIntroButton.requestLayout()
            insets
        }
        installGestures()
        return root
    }

    private fun buildTitles(): View = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(8), 0, dp(8), 0)
        fun line(text: String, size: Float, color: Int) {
            if (text.isEmpty()) return
            addView(TextView(context).apply {
                this.text = text
                textSize = size
                setTextColor(color)
                isSingleLine = true
                ellipsize = TextUtils.TruncateAt.END
            })
        }
        line(request.title, 16f, Color.WHITE)
        line(request.subtitle, 13f, 0xCCFFFFFF.toInt())
    }

    private fun iconButton(icon: Int, description: String, onClick: () -> Unit) = ImageButton(this).apply {
        setImageResource(icon)
        setBackgroundColor(Color.TRANSPARENT)
        contentDescription = description
        layoutParams = LinearLayout.LayoutParams(dp(48), dp(48))
        setOnClickListener { onClick() }
    }

    private fun textButton(label: String, description: String, onClick: () -> Unit) = TextView(this).apply {
        text = label
        textSize = 15f
        setTextColor(Color.WHITE)
        gravity = Gravity.CENTER
        minWidth = dp(48)
        minHeight = dp(48)
        setPadding(dp(16), 0, dp(16), 0)
        contentDescription = description
        setOnClickListener { onClick() }
    }

    private fun pill() = GradientDrawable().apply {
        setColor(0xB3202020.toInt())
        cornerRadius = dp(28).toFloat()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).roundToInt()

    private fun hideSystemBars() {
        WindowCompat.setDecorFitsSystemWindows(window, false)
        WindowInsetsControllerCompat(window, window.decorView).apply {
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            hide(WindowInsetsCompat.Type.systemBars())
        }
    }

    private fun showIndicator(text: String) {
        indicator.text = text
        indicator.visibility = View.VISIBLE
        indicator.removeCallbacks(hideIndicator)
        indicator.postDelayed(hideIndicator, 800)
    }

    private fun cycleSpeed() {
        val p = player ?: return
        val next = SPEEDS.firstOrNull { it > p.playbackParameters.speed + 0.01f } ?: SPEEDS.first()
        p.setPlaybackSpeed(next)
        showIndicator(speedLabel(next))
    }

    private fun speedLabel(value: Float): String =
        String.format(Locale.ROOT, "%.2f", value).trimEnd('0').trimEnd('.') + "×"

    private fun toggleOrientation() {
        requestedOrientation =
            if (requestedOrientation == ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE) {
                ActivityInfo.SCREEN_ORIENTATION_SENSOR_PORTRAIT
            } else {
                ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            }
    }

    private fun setLocked(value: Boolean) {
        locked = value
        if (value) {
            playerView.hideController()
            playerView.useController = false
            topBar.visibility = View.GONE
            updateSkipIntro()
            showUnlockButton()
        } else {
            unlockButton.removeCallbacks(hideUnlock)
            unlockButton.visibility = View.GONE
            playerView.useController = true
            playerView.showController()
        }
    }

    private fun showUnlockButton() {
        unlockButton.visibility = View.VISIBLE
        unlockButton.removeCallbacks(hideUnlock)
        unlockButton.postDelayed(hideUnlock, 2_500)
    }

    private fun skipIntro() {
        introSkippedAt = player?.currentPosition ?: return
        seekBy(SKIP_INTRO_MS)
        updateSkipIntro()
    }

    /** Shown with the controls while an intro is likely. Checks again by itself until they are hidden. */
    private fun updateSkipIntro() {
        skipIntroButton.removeCallbacks(introCheck)
        val p = player
        val controls = p != null && !locked && topBar.visibility == View.VISIBLE
        skipIntroButton.visibility = if (controls && offersSkipIntro(p)) View.VISIBLE else View.GONE
        if (controls) skipIntroButton.postDelayed(introCheck, INTRO_CHECK_MS)
    }

    private fun offersSkipIntro(p: Player): Boolean {
        val duration = p.duration
        if (duration == C.TIME_UNSET || duration <= SKIP_INTRO_MS * 2) return false
        val position = p.currentPosition
        if (position >= minOf(INTRO_WINDOW_MS, (duration * INTRO_WINDOW_RATIO).toLong())) return false
        return introSkippedAt < 0 || position < introSkippedAt - 2_000
    }

    private fun seekBy(deltaMs: Long) {
        val p = player ?: return
        if (!p.isCurrentMediaItemSeekable) return
        val end = if (p.duration == C.TIME_UNSET) Long.MAX_VALUE else p.duration
        p.seekTo((p.currentPosition + deltaMs).coerceIn(0L, end))
        showIndicator(if (deltaMs > 0) "+${deltaMs / 1000} s" else "${deltaMs / 1000} s")
    }

    // ---- Gestures --------------------------------------------------------------------------

    // The listener replaces PlayerView's own tap handling; its buttons still get their touches.
    @SuppressLint("ClickableViewAccessibility")
    private fun installGestures() {
        val detector = GestureDetector(this, object : GestureDetector.SimpleOnGestureListener() {
            override fun onDown(e: MotionEvent): Boolean {
                drag = Drag.NONE
                return true
            }

            override fun onSingleTapConfirmed(e: MotionEvent): Boolean {
                when {
                    locked -> showUnlockButton()
                    playerView.isControllerFullyVisible -> playerView.hideController()
                    else -> playerView.showController()
                }
                return true
            }

            override fun onDoubleTap(e: MotionEvent): Boolean {
                if (locked) return true
                when (side(e.x)) {
                    -1 -> seekBy(-SEEK_MS)
                    1 -> seekBy(SEEK_MS)
                    else -> player?.let { Util.handlePlayPauseButtonAction(it) }
                }
                return true
            }

            override fun onScroll(e1: MotionEvent?, e2: MotionEvent, dx: Float, dy: Float): Boolean {
                if (locked || e1 == null) return true
                if (drag == Drag.NONE && !beginDrag(e1, e2)) return true
                // A swipe over 3/4 of the height covers the whole range.
                val delta = (e1.y - e2.y) / (playerView.height * 0.75f)
                val value = (dragStart + delta).coerceIn(0f, 1f)
                if (drag == Drag.BRIGHTNESS) setBrightness(value) else setVolume(value)
                return true
            }
        })
        playerView.setOnTouchListener { _, event -> detector.onTouchEvent(event) }
    }

    /** -1 left third, 1 right third, 0 center. */
    private fun side(x: Float): Int = when {
        x < playerView.width / 3f -> -1
        x > playerView.width * 2 / 3f -> 1
        else -> 0
    }

    private fun beginDrag(down: MotionEvent, now: MotionEvent): Boolean {
        // Swipes from the top / bottom edge reveal the system bars.
        val edge = dp(40)
        if (down.y < edge || down.y > playerView.height - edge) return false
        if (abs(now.y - down.y) <= abs(now.x - down.x)) return false
        when (side(down.x)) {
            -1 -> {
                drag = Drag.BRIGHTNESS
                dragStart = currentBrightness()
            }
            1 -> {
                drag = Drag.VOLUME
                dragStart = audio.getStreamVolume(AudioManager.STREAM_MUSIC).toFloat() / maxVolume()
            }
            else -> return false
        }
        return true
    }

    private fun currentBrightness(): Float {
        val own = window.attributes.screenBrightness
        if (own >= 0f) return own
        val system = Settings.System.getInt(contentResolver, Settings.System.SCREEN_BRIGHTNESS, 128)
        return (system / 255f).coerceIn(0f, 1f)
    }

    private fun setBrightness(value: Float) {
        // Applies to this window only; 0 turns the backlight off on some devices.
        window.attributes = window.attributes.apply { screenBrightness = value.coerceAtLeast(0.01f) }
        showIndicator("Brillo ${(value * 100).roundToInt()} %")
    }

    private fun maxVolume(): Int = audio.getStreamMaxVolume(AudioManager.STREAM_MUSIC).coerceAtLeast(1)

    private fun setVolume(value: Float) {
        try {
            audio.setStreamVolume(AudioManager.STREAM_MUSIC, (value * maxVolume()).roundToInt(), 0)
        } catch (_: SecurityException) {
            return // "Do not disturb" forbids changing the volume.
        }
        showIndicator("Volumen ${(value * 100).roundToInt()} %")
    }

    // ---- Media types -----------------------------------------------------------------------

    /** Also matches proxied URLs, where the playlist is in an (encoded) query parameter. */
    private fun looksLikeHls(url: String): Boolean = url.contains("m3u8", ignoreCase = true)

    private fun subtitleMimeType(url: String): String {
        val path = Uri.decode(url).substringBefore('#').lowercase()
        return when {
            Regex("\\.srt\\b").containsMatchIn(path) -> MimeTypes.APPLICATION_SUBRIP
            Regex("\\.(ass|ssa)\\b").containsMatchIn(path) -> MimeTypes.TEXT_SSA
            Regex("\\.(ttml|dfxp)\\b").containsMatchIn(path) -> MimeTypes.APPLICATION_TTML
            else -> MimeTypes.TEXT_VTT
        }
    }

    private fun sameLanguage(a: String, b: String): Boolean {
        fun primary(s: String) = s.trim().split('-', '_').first().lowercase()
        return primary(a).isNotEmpty() && primary(a) == primary(b)
    }
}
