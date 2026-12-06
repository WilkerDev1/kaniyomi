//! Non-Android fallback: compiles everywhere, never touches the OS.

use std::marker::PhantomData;

use serde::de::DeserializeOwned;
use tauri::{plugin::PluginApi, AppHandle, Runtime};

use crate::models::*;

pub fn init<R: Runtime, C: DeserializeOwned>(
    _app: &AppHandle<R>,
    _api: PluginApi<R, C>,
) -> crate::Result<AndroidInstaller<R>> {
    Ok(AndroidInstaller::new())
}

/// Access to the APK installer APIs (no-op outside Android).
pub struct AndroidInstaller<R: Runtime>(PhantomData<fn() -> R>);

impl<R: Runtime> AndroidInstaller<R> {
    pub(crate) fn new() -> Self {
        Self(PhantomData)
    }

    /// Always fails with [`crate::Error::UnsupportedPlatform`] ("Android only").
    pub fn install_apk(&self, file_path: String) -> crate::Result<InstallApkResponse> {
        if file_path.trim().is_empty() {
            return Err(crate::Error::EmptyPath);
        }
        Err(crate::Error::UnsupportedPlatform)
    }

    /// Graceful fallback: reports `granted: false`.
    pub fn can_request_package_installs(&self) -> crate::Result<CanRequestPackageInstallsResponse> {
        Ok(CanRequestPackageInstallsResponse { granted: false })
    }

    /// Always fails with [`crate::Error::UnsupportedPlatform`] ("Android only").
    pub async fn play_video(&self, req: PlayVideoRequest) -> crate::Result<PlayVideoResponse> {
        if req.url.trim().is_empty() {
            return Err(crate::Error::EmptyUrl);
        }
        Err(crate::Error::UnsupportedPlatform)
    }

    /// Graceful fallback: reports the `webview` backend.
    pub fn player_capabilities(&self) -> crate::Result<PlayerCapabilitiesResponse> {
        Ok(PlayerCapabilitiesResponse { available: false, backend: "webview".into(), version: None })
    }
}
