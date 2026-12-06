//! Android implementation backed by `ApkInstallerPlugin.kt`.

use serde::de::DeserializeOwned;
use tauri::{
    plugin::{PluginApi, PluginHandle},
    AppHandle, Runtime,
};

use crate::models::*;

const PLUGIN_IDENTIFIER: &str = "com.ishiroart.kaniyomi.installer";
const PLUGIN_CLASS: &str = "ApkInstallerPlugin";

pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    api: PluginApi<R, C>,
) -> crate::Result<AndroidInstaller<R>> {
    let handle = api.register_android_plugin(PLUGIN_IDENTIFIER, PLUGIN_CLASS)?;
    Ok(AndroidInstaller(handle))
}

/// Access to the native Android APK installer.
pub struct AndroidInstaller<R: Runtime>(PluginHandle<R>);

impl<R: Runtime> AndroidInstaller<R> {
    /// Launches the system installer for `file_path`, or opens the
    /// "install unknown apps" settings screen when the permission is missing.
    pub fn install_apk(&self, file_path: String) -> crate::Result<InstallApkResponse> {
        if file_path.trim().is_empty() {
            return Err(crate::Error::EmptyPath);
        }
        self.0
            .run_mobile_plugin("installApk", InstallApkRequest { file_path })
            .map_err(Into::into)
    }

    /// Wraps `PackageManager.canRequestPackageInstalls()`.
    pub fn can_request_package_installs(&self) -> crate::Result<CanRequestPackageInstallsResponse> {
        self.0
            .run_mobile_plugin("canRequestPackageInstalls", ())
            .map_err(Into::into)
    }

    /// Opens the fullscreen ExoPlayer activity and resolves when the user closes it.
    /// Async because that can take hours: a blocking call would hold a runtime thread.
    pub async fn play_video(&self, req: PlayVideoRequest) -> crate::Result<PlayVideoResponse> {
        if req.url.trim().is_empty() {
            return Err(crate::Error::EmptyUrl);
        }
        self.0
            .run_mobile_plugin_async("playVideo", req)
            .await
            .map_err(Into::into)
    }

    /// Reports the bundled Media3 ExoPlayer version.
    pub fn player_capabilities(&self) -> crate::Result<PlayerCapabilitiesResponse> {
        self.0
            .run_mobile_plugin("playerCapabilities", ())
            .map_err(Into::into)
    }

    /// Sends the app to the background, as the Home button does. It keeps running.
    pub fn minimize_app(&self) -> crate::Result<()> {
        self.0
            .run_mobile_plugin("minimizeApp", ())
            .map_err(Into::into)
    }

    /// Adds an Aniyomi or Mihon extension APK to Kaniyomi and returns its sources. If the APK cannot
    /// run it fails with a message for the user, and a version installed before is kept.
    ///
    /// This and the other extension calls are async because they run third-party code, which gets up
    /// to two minutes to answer.
    pub async fn install_apk_extension(
        &self,
        req: InstallApkExtensionRequest,
    ) -> crate::Result<InstallApkExtensionResponse> {
        req.validate()?;
        self.0
            .run_mobile_plugin_async("installApkExtension", req)
            .await
            .map_err(Into::into)
    }

    /// Deletes an extension added with [`Self::install_apk_extension`]. Fails for one that is only
    /// installed as an Android app.
    pub async fn uninstall_apk_extension(&self, pkg: String) -> crate::Result<()> {
        if pkg.trim().is_empty() {
            return Err(crate::Error::EmptyPackage);
        }
        self.0
            .run_mobile_plugin_async::<serde_json::Value>(
                "uninstallApkExtension",
                UninstallApkExtensionRequest { pkg },
            )
            .await?;
        Ok(())
    }

    /// Sources of every extension added to Kaniyomi, and of the trusted ones installed as Android apps.
    pub async fn list_apk_extensions(&self) -> crate::Result<Vec<ApkSourceMeta>> {
        let list: ApkSourceList = self
            .0
            .run_mobile_plugin_async("listApkExtensions", ())
            .await?;
        Ok(list.sources)
    }

    /// Runs one action of a source. The result has the shape of the matching type in
    /// `shared/types.ts`; see the README for each action.
    pub async fn apk_source_call(
        &self,
        req: ApkSourceCallRequest,
    ) -> crate::Result<serde_json::Value> {
        req.validate()?;
        let res: ApkSourceCallResponse = self
            .0
            .run_mobile_plugin_async("apkSourceCall", req)
            .await?;
        Ok(res.result)
    }
}
