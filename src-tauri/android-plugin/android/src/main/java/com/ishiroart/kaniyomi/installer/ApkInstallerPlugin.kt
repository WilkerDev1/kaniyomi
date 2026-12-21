package com.ishiroart.kaniyomi.installer

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.SystemClock
import android.provider.DocumentsContract
import android.provider.Settings
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.ActivityResult
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.FileProvider
import app.tauri.annotation.ActivityCallback
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Channel
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.ishiroart.kaniyomi.installer.extensions.ApkExtensionHost
import org.json.JSONObject
import org.json.JSONTokener
import java.io.File
import java.io.IOException
import java.lang.ref.WeakReference
import kotlin.concurrent.thread

@InvokeArg
class InstallApkArgs {
    var filePath: String? = null
}

@InvokeArg
class WatchPageProcessArgs {
    lateinit var channel: Channel
}

/** Keep in sync with `media3` in build.gradle.kts. */
private const val MEDIA3_VERSION = "1.5.1"

/** Time the player activity gets to start before a pending `playVideo` is considered lost. */
private const val PLAYER_LAUNCH_GRACE_MS = 5_000L

/**
 * `__kaniyomiHandleBack` is set by the frontend. The event covers the time before that, and a
 * handler that throws.
 */
private const val HANDLE_BACK_JS = """
(function () {
  try {
    if (typeof window.__kaniyomiHandleBack === 'function') return window.__kaniyomiHandleBack();
  } catch (e) {
    console.error('[kaniyomi] back handler failed', e);
  }
  window.dispatchEvent(new CustomEvent('kaniyomi:android-back'));
  return 'unhandled';
})()
"""

/**
 * In-app APK self-update (Android 8–16):
 *  1. `REQUEST_INSTALL_PACKAGES` + per-app "install unknown apps" consent (API 26+).
 *  2. `FileProvider` content:// URI (file:// URIs throw FileUriExposedException on API 24+).
 *  3. `ACTION_VIEW` with the APK MIME type → system package installer.
 *
 * Native video: `playVideo` opens [KaniyomiPlayerActivity] and resolves when it is closed.
 *
 * Back button and gesture: always handed to the page, which may call `minimizeApp`. The plugin
 * never closes the activity.
 *
 * A page whose process dies is opened again, see [PageProcess].
 *
 * Extensions: `*ApkExtension*`, `apkSourceCall` and `*ApkSourcePreference*` run Aniyomi / Mihon APKs,
 * see [ApkExtensionHost].
 */
@TauriPlugin
class ApkInstallerPlugin(private val activity: Activity) : Plugin(activity) {

    private var webView = WeakReference<WebView>(null)
    private val systemBars = SystemBars()

    /**
     * Android may replace the activity while the app runs (text size, color palette…), but
     * the plugin is created once, with the first one: [activity] can be destroyed. Use this instead.
     */
    private val currentActivity: Activity get() = resumedActivity.get() ?: activity
    private var resumedActivity = WeakReference<Activity>(null)

    private val backCallback = object : OnBackPressedCallback(true) {
        override fun handleOnBackPressed() {
            if (PageProcess.isStopped) {
                currentActivity.moveTaskToBack(true)
                return
            }
            val view = webView.get()?.takeIf { it.isAttachedToWindow } ?: return
            // The activity may be destroyed, and its WebView with it, before this runs.
            view.post { if (view.isAttachedToWindow) view.evaluateJavascript(HANDLE_BACK_JS, null) }
        }
    }

    override fun load(webView: WebView) {
        super.load(webView)
        interceptBack(activity)
        activity.runOnUiThread { useWebView(webView) }
    }

    /**
     * Tauri calls [load] for the first WebView only. A new activity brings another one, created after
     * its `onResume`, and this is the first the plugin hears of it.
     *
     * The insets are sent every time because the first call comes before the page has an `<html>` to
     * write them to. `backHandler.ts` adds a history entry once it runs, so there is always a later one.
     */
    override fun onWebViewHistoryChanged(webView: WebView) {
        super.onWebViewHistoryChanged(webView)
        useWebView(webView)
        systemBars.sendCurrentInsets()
    }

    private fun useWebView(webView: WebView) {
        if (this.webView.get() === webView) return
        this.webView = WeakReference(webView)
        PageProcess.opened()
        systemBars.attach(webView)
    }

    override fun onResume(activity: AppCompatActivity) {
        super.onResume(activity)
        resumedActivity = WeakReference(activity)
        interceptBack(activity)
        systemBars.restore(activity)
        PageProcess.resumed(activity)
        if (pendingSave != null) awaitSavePlace(activity)
    }

    /** The back callback needs nothing here: it is removed with the lifecycle it was added to. */
    override fun onDestroy(activity: AppCompatActivity) {
        super.onDestroy(activity)
        // With several activities, the WebView may belong to one that is still open.
        if (webView.get()?.context === activity) webView.clear()
        ApkExtensionHost.closePreferences()
    }

    /**
     * The dispatcher only calls the last enabled callback added, and Tauri's own (which goes back
     * in the WebView history or closes the app) may be added after ours. So it is added again every
     * time the activity comes to the foreground. It is tied to that activity's lifecycle: active
     * while started, and gone once destroyed.
     */
    private fun interceptBack(activity: Activity) {
        if (activity !is ComponentActivity) return
        activity.runOnUiThread {
            backCallback.remove()
            activity.onBackPressedDispatcher.addCallback(activity, backCallback)
        }
    }

    /** Sends the app to the background, as the Home button does. */
    @Command
    fun minimizeApp(invoke: Invoke) {
        activity.runOnUiThread {
            currentActivity.moveTaskToBack(true)
            invoke.resolve()
        }
    }

    /** Colors the icons of the status and navigation bars for a `dark` or light page. */
    @Command
    fun setSystemBars(invoke: Invoke) {
        val dark = invoke.getArgs().getBoolean("dark", true)
        activity.runOnUiThread {
            PageProcess.dark = dark
            systemBars.setDark(currentActivity, dark)
            invoke.resolve()
        }
    }

    @Command
    fun installApkExtension(invoke: Invoke) = withExtensions(invoke) { args ->
        install(args) { stage -> reportInstallStage(args.optString("pkg"), stage) }
    }

    /** Same DOM event as the download progress sent by the Rust core (`ApkInstallProgress`). */
    private fun reportInstallStage(pkg: String, stage: String) {
        val detail = JSONObject().put("pkg", pkg).put("stage", stage)
        val view = webView.get() ?: return
        view.post {
            if (!view.isAttachedToWindow) return@post
            view.evaluateJavascript(
                "window.dispatchEvent(new CustomEvent('kaniyomi:apk-install-progress',{detail:$detail}))",
                null,
            )
        }
    }

    @Command
    fun uninstallApkExtension(invoke: Invoke) = withExtensions(invoke) { args ->
        uninstall(args.optString("pkg"))
        JSONObject()
    }

    @Command
    fun listApkExtensions(invoke: Invoke) = withExtensions(invoke) { JSONObject().put("sources", list()) }

    @Command
    fun apkSourceCall(invoke: Invoke) = withExtensions(invoke) { args ->
        val params = args.optJSONObject("params") ?: JSONObject()
        JSONObject().put("result", callSource(args.optString("sourceId"), args.optString("action"), params))
    }

    // Private Rust-to-Android command. No renderer permission or Rust IPC command exposes it.
    @Command
    fun writeApkImage(invoke: Invoke) = withExtensions(invoke, timeoutMs = null) { args ->
        val fileName = args.getString("fileName")
        require(fileName.matches(Regex("apk-image-[A-Za-z0-9]+\\.part"))) { "Nombre de imagen temporal no válido" }
        writeImage(
            args.getString("sourceId"), args.getString("kind"), args.getString("key"),
            File(activity.cacheDir, fileName),
        )
    }

    @Command
    fun getApkSourcePreferences(invoke: Invoke) = withExtensions(invoke) { args ->
        val preferences = sourcePreferences(currentActivity, args.optString("sourceId"), args.optBoolean("refresh"))
        JSONObject().put("preferences", preferences)
    }

    @Command
    fun setApkSourcePreference(invoke: Invoke) = withExtensions(invoke) { args ->
        val value = args.opt("value").takeUnless { it == JSONObject.NULL }
        setSourcePreference(currentActivity, args.optString("sourceId"), args.optString("id"), value)
    }

    /** Sites that are being left alone, as a `HostCooldown[]`. See `HostGuard`. */
    @Command
    fun hostCooldowns(invoke: Invoke) = withExtensions(invoke) { JSONObject().put("cooldowns", hostCooldowns()) }

    @Command
    fun clearHostCooldown(invoke: Invoke) = withExtensions(invoke) { args ->
        clearHostCooldown(args.optString("host").takeUnless { args.isNull("host") }, args.optString("mode"))
        JSONObject()
    }

    // Private Rust-to-Android command, like `writeApkImage`.
    @Command
    fun processExits(invoke: Invoke) {
        // The trace of an ANR is read from a file.
        thread(name = "kaniyomi-process-exits") {
            try {
                invoke.resolveObject(JSONObject().put("exits", ProcessExits.takeNew(activity.applicationContext)))
            } catch (e: Throwable) {
                invoke.reject("No se pudo leer cómo terminó la app: ${e.message}")
            }
        }
    }

    // Private Rust-to-Android command, like `writeApkImage`. The core hears of it although there is no page to tell.
    @Command
    fun watchPageProcess(invoke: Invoke) {
        val channel = invoke.parseArgs(WatchPageProcessArgs::class.java).channel
        activity.runOnUiThread {
            PageProcess.listen { channel.send(JSObject.fromJSONObject(it)) }
            invoke.resolve()
        }
    }

    /** Answers [invoke] with what [block] returns, or with a message for the user if it fails. */
    private fun withExtensions(
        invoke: Invoke,
        timeoutMs: Long? = ApkExtensionHost.CALL_TIMEOUT_MS,
        block: suspend ApkExtensionHost.(JSONObject) -> JSONObject,
    ) {
        try {
            // Commands without arguments receive `null`.
            val args = JSONTokener(invoke.getRawArgs()).nextValue() as? JSONObject ?: JSONObject()
            ApkExtensionHost.get(activity.application).run<JSONObject>(
                onSuccess = { invoke.resolveObject(it) },
                onError = { invoke.reject(it) },
                timeoutMs = timeoutMs,
            ) { block(args) }
        } catch (e: Throwable) {
            invoke.reject("No se pudo iniciar el motor de extensiones: ${e.message}")
        }
    }

    private val authority: String
        get() = "${activity.packageName}.kaniyomi.fileprovider"

    /** minSdk is 26, so `canRequestPackageInstalls()` (API 26+) is always available. */
    private fun canInstall(): Boolean = activity.packageManager.canRequestPackageInstalls()

    @Command
    fun canRequestPackageInstalls(invoke: Invoke) {
        val ret = JSObject()
        ret.put("granted", canInstall())
        invoke.resolve(ret)
    }

    @Command
    fun installApk(invoke: Invoke) {
        val args = try {
            invoke.parseArgs(InstallApkArgs::class.java)
        } catch (e: Exception) {
            invoke.reject("Argumentos inválidos: ${e.message}")
            return
        }

        val path = args.filePath?.trim().orEmpty()
        if (path.isEmpty()) {
            invoke.reject("filePath es obligatorio")
            return
        }

        val file = File(path)
        if (!file.isFile) {
            invoke.reject("No se encontró el APK: $path")
            return
        }

        if (!canInstall()) {
            openUnknownSourcesSettings()
            val ret = JSObject()
            ret.put("launched", false)
            ret.put("needsPermission", true)
            ret.put(
                "message",
                "Activa el permiso para instalar aplicaciones desconocidas y vuelve a intentar."
            )
            invoke.resolve(ret)
            return
        }

        val uri: Uri = try {
            FileProvider.getUriForFile(activity, authority, file)
        } catch (e: IllegalArgumentException) {
            invoke.reject(
                "El APK debe estar en <cache>/updates/ o <files>/updates/ " +
                    "(kaniyomi_update_paths.xml): ${e.message}"
            )
            return
        }

        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }

        try {
            currentActivity.startActivity(intent)
        } catch (e: ActivityNotFoundException) {
            invoke.reject("No hay un instalador de paquetes disponible: ${e.message}")
            return
        } catch (e: SecurityException) {
            invoke.reject("El sistema bloqueó el instalador: ${e.message}")
            return
        }

        val ret = JSObject()
        ret.put("launched", true)
        ret.put("needsPermission", false)
        invoke.resolve(ret)
    }

    /** Only touched on the UI thread, where Tauri runs commands and activity callbacks. */
    private var pendingPlay: Invoke? = null
    private var pendingPlaySince = 0L

    @Command
    fun playerCapabilities(invoke: Invoke) {
        val ret = JSObject()
        ret.put("available", true)
        ret.put("backend", KaniyomiPlayerActivity.BACKEND)
        ret.put("version", "media3-$MEDIA3_VERSION")
        invoke.resolve(ret)
    }

    @Command
    fun playVideo(invoke: Invoke) {
        val request = try {
            PlaybackRequest.parse(invoke.getRawArgs())
        } catch (e: Exception) {
            invoke.reject("Argumentos inválidos: ${e.message}")
            return
        }
        if (request.url.isEmpty()) {
            invoke.reject("url es obligatorio")
            return
        }

        // Tauri keeps a single activity callback: a second launch would orphan the first promise.
        pendingPlay?.let { previous ->
            val launching = SystemClock.elapsedRealtime() - pendingPlaySince < PLAYER_LAUNCH_GRACE_MS
            if (launching || KaniyomiPlayerActivity.isAlive) {
                invoke.reject("Ya hay un vídeo en reproducción")
                return
            }
            pendingPlay = null
            previous.reject("El reproductor se cerró sin devolver un resultado")
        }

        val intent = Intent(currentActivity, KaniyomiPlayerActivity::class.java)
            .putExtra(KaniyomiPlayerActivity.EXTRA_REQUEST, invoke.getRawArgs())
        pendingPlay = invoke
        pendingPlaySince = SystemClock.elapsedRealtime()
        try {
            startActivityForResult(invoke, intent, "onPlayVideoResult")
        } catch (e: Exception) {
            pendingPlay = null
            invoke.reject("No se pudo abrir el reproductor: ${e.message}")
        }
    }

    @ActivityCallback
    fun onPlayVideoResult(invoke: Invoke, result: ActivityResult) {
        if (pendingPlay !== invoke) return // Already rejected as lost.
        pendingPlay = null

        val data = result.data
        if (data == null) {
            invoke.reject("El reproductor se cerró sin devolver un resultado")
            return
        }
        val error = data.getStringExtra(KaniyomiPlayerActivity.EXTRA_ERROR)
        val ret = JSObject()
        ret.put("ok", error == null)
        ret.put("positionSec", data.getDoubleExtra(KaniyomiPlayerActivity.EXTRA_POSITION_SEC, 0.0))
        ret.put("durationSec", data.getDoubleExtra(KaniyomiPlayerActivity.EXTRA_DURATION_SEC, 0.0))
        ret.put("completed", data.getBooleanExtra(KaniyomiPlayerActivity.EXTRA_COMPLETED, false))
        ret.put("backend", KaniyomiPlayerActivity.BACKEND)
        if (error != null) ret.put("error", error)
        invoke.resolve(ret)
    }

    private var pendingSave: Invoke? = null
    private var saveLauncher: ActivityResultLauncher<Intent>? = null
    private var saveActivity = WeakReference<Activity>(null)

    /** The WebView does not save files. The user picks the place and the name, as in Mihon and Aniyomi. */
    @Command
    fun saveFile(invoke: Invoke) {
        val args = invoke.getArgs()
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(args.optString("mime").ifBlank { "application/octet-stream" })
            .putExtra(Intent.EXTRA_TITLE, args.optString("name"))
        activity.runOnUiThread {
            // The picker covers the app: if it can ask again, the answer to the first one was lost.
            pendingSave?.resolve(saved(false))
            pendingSave = invoke
            try {
                awaitSavePlace(currentActivity)
                saveLauncher!!.launch(intent)
            } catch (e: ActivityNotFoundException) {
                pendingSave = null
                invoke.reject("Este dispositivo no tiene ninguna aplicación para guardar archivos")
            } catch (e: Exception) {
                pendingSave = null
                invoke.reject("No se pudo abrir el selector de archivos: ${e.message}")
            }
        }
    }

    /**
     * Tauri only listens with the first activity. The same key in the one that replaces it, with the
     * picker open or before, receives the answer.
     */
    private fun awaitSavePlace(activity: Activity) {
        if (saveActivity.get() === activity) return
        saveLauncher?.unregister()
        saveLauncher = (activity as ComponentActivity).activityResultRegistry
            .register("kaniyomi-save-file", ActivityResultContracts.StartActivityForResult(), ::onSavePlace)
        saveActivity = WeakReference(activity)
    }

    private fun onSavePlace(result: ActivityResult) {
        val invoke = pendingSave ?: return
        pendingSave = null
        val target = result.data?.data?.takeIf { result.resultCode == Activity.RESULT_OK }
        if (target == null) {
            invoke.resolve(saved(false))
            return
        }
        val resolver = activity.applicationContext.contentResolver
        val source = File(invoke.getArgs().optString("path"))
        // The place may be a slow one, such as a cloud drive.
        thread(name = "kaniyomi-save-file") {
            try {
                source.inputStream().use { from ->
                    // "wt": a shorter file must not keep the end of the one it replaces.
                    val out = resolver.openOutputStream(target, "wt") ?: throw IOException("sin acceso a la carpeta")
                    out.use { from.copyTo(it) }
                }
                invoke.resolve(saved(true))
            } catch (e: Exception) {
                // Half a copy looks like a good one.
                runCatching { DocumentsContract.deleteDocument(resolver, target) }
                val full = e.message.orEmpty().contains("ENOSPC")
                invoke.reject(if (full) "No queda espacio en la ubicación elegida" else "La ubicación elegida no dejó escribirlo (${e.message})")
            }
        }
    }

    private fun saved(done: Boolean) = JSObject().apply { put("saved", done) }

    private fun openUnknownSourcesSettings() {
        val perApp = Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:${activity.packageName}")
        )
        try {
            currentActivity.startActivity(perApp)
        } catch (e: ActivityNotFoundException) {
            // Some OEM builds lack the per-app screen; fall back to the generic security page.
            try {
                currentActivity.startActivity(Intent(Settings.ACTION_SECURITY_SETTINGS))
            } catch (_: ActivityNotFoundException) {
                // Nothing else to try; the JS side still receives needsPermission = true.
            }
        }
    }
}
