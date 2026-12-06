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
}
