package com.ishiroart.kaniyomi.installer

import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.core.content.FileProvider
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.File

@InvokeArg
class InstallApkArgs {
    var filePath: String? = null
}

/**
 * In-app APK self-update (Android 8–16):
 *  1. `REQUEST_INSTALL_PACKAGES` + per-app "install unknown apps" consent (API 26+).
 *  2. `FileProvider` content:// URI (file:// URIs throw FileUriExposedException on API 24+).
 *  3. `ACTION_VIEW` with the APK MIME type → system package installer.
 */
@TauriPlugin
class ApkInstallerPlugin(private val activity: Activity) : Plugin(activity) {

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
            activity.startActivity(intent)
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

    private fun openUnknownSourcesSettings() {
        val perApp = Intent(
            Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
            Uri.parse("package:${activity.packageName}")
        )
        try {
            activity.startActivity(perApp)
        } catch (e: ActivityNotFoundException) {
            // Some OEM builds lack the per-app screen; fall back to the generic security page.
            try {
                activity.startActivity(Intent(Settings.ACTION_SECURITY_SETTINGS))
            } catch (_: ActivityNotFoundException) {
                // Nothing else to try; the JS side still receives needsPermission = true.
            }
        }
    }
}
