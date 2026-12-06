use serde::{Deserialize, Serialize};

/// Payload sent to the Kotlin `installApk` command.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallApkRequest {
    /// Absolute path to the downloaded APK. Must live under
    /// `<cacheDir>/updates/` or `<filesDir>/updates/` (see `kaniyomi_update_paths.xml`).
    pub file_path: String,
}

/// Result of an install attempt.
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallApkResponse {
    /// `true` when the system package installer UI was launched.
    pub launched: bool,
    /// `true` when the user must first allow "install unknown apps" for Kaniyomi.
    /// The settings screen has already been opened; retry after the user returns.
    pub needs_permission: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Result of `PackageManager.canRequestPackageInstalls()`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanRequestPackageInstallsResponse {
    /// `false` on every non-Android platform.
    pub granted: bool,
}
