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

    /// Always fails with [`crate::Error::UnsupportedPlatform`]: the webview of the computer saves files by itself.
    pub async fn save_file(&self, _req: SaveFileRequest) -> crate::Result<SaveFileResponse> {
        Err(crate::Error::UnsupportedPlatform)
    }

    /// Graceful fallback: reports the `webview` backend.
    pub fn player_capabilities(&self) -> crate::Result<PlayerCapabilitiesResponse> {
        Ok(PlayerCapabilitiesResponse { available: false, backend: "webview".into(), version: None })
    }

    /// Does nothing: only Android hands the Back button to the page.
    pub fn minimize_app(&self) -> crate::Result<()> {
        Ok(())
    }

    /// Does nothing: only Android draws the page behind the system bars.
    pub fn set_system_bars(&self, _dark: bool) -> crate::Result<()> {
        Ok(())
    }

    /// Always fails with [`crate::Error::UnsupportedPlatform`] ("Android only").
    pub async fn install_apk_extension(
        &self,
        req: InstallApkExtensionRequest,
    ) -> crate::Result<InstallApkExtensionResponse> {
        req.validate()?;
        Err(crate::Error::UnsupportedPlatform)
    }

    /// Always fails with [`crate::Error::UnsupportedPlatform`] ("Android only").
    pub async fn uninstall_apk_extension(&self, pkg: String) -> crate::Result<()> {
        if pkg.trim().is_empty() {
            return Err(crate::Error::EmptyPackage);
        }
        Err(crate::Error::UnsupportedPlatform)
    }

    /// Graceful fallback: no extensions.
    pub async fn list_apk_extensions(&self) -> crate::Result<Vec<ApkSourceMeta>> {
        Ok(Vec::new())
    }

    /// Always fails with [`crate::Error::UnsupportedPlatform`] ("Android only").
    pub async fn apk_source_call(
        &self,
        req: ApkSourceCallRequest,
    ) -> crate::Result<serde_json::Value> {
        req.validate()?;
        Err(crate::Error::UnsupportedPlatform)
    }

    /// Always fails with [`crate::Error::UnsupportedPlatform`] ("Android only").
    pub async fn get_apk_source_preferences(
        &self,
        source_id: String,
        _refresh: bool,
    ) -> crate::Result<serde_json::Value> {
        if source_id.trim().is_empty() {
            return Err(crate::Error::EmptySourceCall);
        }
        Err(crate::Error::UnsupportedPlatform)
    }

    /// Always fails with [`crate::Error::UnsupportedPlatform`] ("Android only").
    pub async fn set_apk_source_preference(
        &self,
        req: SetApkSourcePreferenceRequest,
    ) -> crate::Result<ApkSourcePreferenceChange> {
        req.validate()?;
        Err(crate::Error::UnsupportedPlatform)
    }

    /// Graceful fallback: no Android-side cooldowns outside Android.
    pub async fn host_cooldowns(&self) -> crate::Result<Vec<HostCooldownInfo>> {
        Ok(Vec::new())
    }

    /// Graceful fallback: only Android keeps a record of them.
    pub async fn process_exits(&self) -> crate::Result<Vec<ProcessExit>> {
        Ok(Vec::new())
    }

    /// Graceful fallback: elsewhere the system answers for the page.
    pub async fn watch_page_process(&self, _on_death: impl Fn(PageDeath) + Send + Sync + 'static) -> crate::Result<()> {
        Ok(())
    }

    /// Graceful fallback: no-op outside Android.
    pub async fn clear_host_cooldown(
        &self,
        _host: Option<String>,
        _mode: Option<String>,
    ) -> crate::Result<()> {
        Ok(())
    }
}
