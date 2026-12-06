use std::collections::BTreeMap;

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

/// External subtitle file (WebVTT, SubRip, ASS/SSA or TTML).
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayVideoSubtitle {
    pub url: String,
    #[serde(default)]
    pub lang: String,
    #[serde(default)]
    pub label: String,
}

/// Payload sent to the Kotlin `playVideo` command. Mirrors `NativePlayRequest` in
/// `shared/types.ts`, minus the mpv-only fields.
#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayVideoRequest {
    pub url: String,
    #[serde(default)]
    pub title: String,
    /// Secondary title line (episode name), not a subtitle track.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headers: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_position_sec: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitles: Option<Vec<PlayVideoSubtitle>>,
    /// mpv-style value; `"no"` prefers software decoders, anything else is hardware first.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hwdec: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_audio_lang: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_subtitle_lang: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playback_speed: Option<f64>,
}

/// Sent by the player when it is closed. Mirrors `NativePlayResult` in `shared/types.ts`.
#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayVideoResponse {
    /// `false` when the video could not be played; see `error`.
    pub ok: bool,
    pub position_sec: f64,
    /// `0` when unknown (live streams, or closed while loading).
    pub duration_sec: f64,
    /// At least 85 % of the video was reached.
    pub completed: bool,
    pub backend: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Mirrors `NativePlayerCapabilities` in `shared/types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlayerCapabilitiesResponse {
    /// `false` on every non-Android platform.
    pub available: bool,
    /// `exoplayer` on Android, `webview` elsewhere.
    pub backend: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}
