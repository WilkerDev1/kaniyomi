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

/// Payload of the Kotlin `saveFile` command: the file at `path` is copied to where the user picks.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveFileRequest {
    pub path: String,
    /// Suggested name; the user may change it.
    pub name: String,
    pub mime: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveFileResponse {
    /// `false` when the user closed the picker without choosing.
    pub saved: bool,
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

/// Payload sent to the Kotlin `installApkExtension` command. Only `pkg` or `apk_path` is required.
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallApkExtensionRequest {
    /// Absolute path to the downloaded APK, in any directory the app can read. It is copied, so it
    /// can be deleted afterwards. Empty: use the extension `pkg` already installed as an Android app.
    #[serde(default)]
    pub apk_path: String,
    /// When not empty, the install fails if the APK contains another package.
    #[serde(default)]
    pub pkg: String,
    #[serde(default)]
    pub name: String,
    /// `anime` or `manga`. When not empty, the install fails if the APK is of the other type.
    #[serde(default, alias = "type")]
    pub media_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lang: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon_url: Option<String>,
}

impl InstallApkExtensionRequest {
    pub(crate) fn validate(&self) -> crate::Result<()> {
        if self.apk_path.trim().is_empty() && self.pkg.trim().is_empty() {
            return Err(crate::Error::EmptyPath);
        }
        Ok(())
    }
}

/// One source of an extension APK. Mirrors `ExtensionMeta` in `shared/types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkSourceMeta {
    /// `apk-anime::<pkg>::<source id>` or `apk-manga::<pkg>::<source id>`.
    pub id: String,
    pub name: String,
    /// `anime` or `manga`; `type` in JSON.
    #[serde(rename = "type")]
    pub media_type: String,
    pub lang: String,
    pub version: String,
    pub base_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon_url: Option<String>,
    pub supports_latest: bool,
    pub nsfw: bool,
    /// Always `apk`.
    pub source_origin: String,
    pub apk_pkg: String,
    /// Has settings of its own, see [`SetApkSourcePreferenceRequest`].
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub configurable: bool,
    /// Set when the extension is installed but cannot run. It is then its only entry, and its `id`
    /// cannot be used in [`ApkSourceCallRequest`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    /// The exception behind `error`, for the log only.
    #[serde(default, skip_serializing)]
    pub error_stack: Option<String>,
}

/// Result of installing an extension. A failed install is an error, not `installed: false`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallApkExtensionResponse {
    pub installed: bool,
    pub sources: Vec<ApkSourceMeta>,
}

/// Payload sent to the Kotlin `apkSourceCall` command.
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkSourceCallRequest {
    /// An [`ApkSourceMeta::id`].
    pub source_id: String,
    /// `popular`, `latest`, `search`, `details`, `chapters`, `pages` or `videos`.
    pub action: String,
    #[serde(default)]
    pub params: ApkSourceCallParams,
}

impl ApkSourceCallRequest {
    pub(crate) fn validate(&self) -> crate::Result<()> {
        if self.source_id.trim().is_empty() || self.action.trim().is_empty() {
            return Err(crate::Error::EmptySourceCall);
        }
        Ok(())
    }
}

/// Arguments of a source call. Each action reads only its own.
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkSourceCallParams {
    /// `popular`, `latest`, `search`. Starts at 1, the default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub page: Option<u32>,
    /// `search`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub query: Option<String>,
    /// `details`, `chapters`: the `url` of a `MediaItem`, unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub media_url: Option<String>,
    /// `pages`: the `url` of a `ChapterOrEpisode`, unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chapter_url: Option<String>,
    /// `videos`: the `url` of a `ChapterOrEpisode`, unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub episode_url: Option<String>,
}

/// Wrapper the Kotlin side needs because it can only answer with an object.
#[cfg(any(target_os = "android", test))]
#[derive(Debug, Deserialize)]
pub(crate) struct ApkSourceList {
    pub sources: Vec<ApkSourceMeta>,
}

/// See [`ApkSourceList`].
#[cfg(any(target_os = "android", test))]
#[derive(Debug, Deserialize)]
pub(crate) struct ApkSourceCallResponse {
    pub result: serde_json::Value,
}

/// See [`ApkSourceList`].
#[cfg(any(target_os = "android", test))]
#[derive(Debug, Deserialize)]
pub(crate) struct ApkSourcePreferences {
    pub preferences: serde_json::Value,
}

/// Payload sent to the Kotlin `getApkSourcePreferences` command.
#[cfg(target_os = "android")]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GetApkSourcePreferencesRequest {
    pub source_id: String,
    pub refresh: bool,
}

/// Payload sent to the Kotlin `setApkSourcePreference` command.
#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SetApkSourcePreferenceRequest {
    /// An [`ApkSourceMeta::id`].
    pub source_id: String,
    /// `id` of one `SourcePreference`.
    pub id: String,
    /// A string, boolean, number or array of strings, like the preference's own `value`. Null runs one
    /// of type `action`.
    #[serde(default)]
    pub value: serde_json::Value,
}

impl SetApkSourcePreferenceRequest {
    pub(crate) fn validate(&self) -> crate::Result<()> {
        if self.source_id.trim().is_empty() || self.id.is_empty() {
            return Err(crate::Error::EmptySourceCall);
        }
        Ok(())
    }
}

/// Answer of the extension. Mirrors `SourcePreferenceChange` in `shared/types.ts`.
#[derive(Debug, Clone, PartialEq, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApkSourcePreferenceChange {
    pub accepted: bool,
    /// Why the extension refused the value, when it says so.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    /// Every setting as it is now: changing one may change others.
    pub preferences: serde_json::Value,
}

/// Active per-host cooldown tracked inside the Android OkHttp HostGuard.
/// Mirrors `HostCooldown` in `shared/types.ts`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HostCooldownInfo {
    pub host: String,
    pub until: i64,
    pub reason: String,
    pub strikes: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

/// Wrapper returned by Kotlin `hostCooldowns`.
#[cfg(target_os = "android")]
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HostCooldownList {
    #[serde(default)]
    pub cooldowns: Vec<HostCooldownInfo>,
}

/// How the app ended once, from `ActivityManager.getHistoricalProcessExitReasons`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessExit {
    /// `crash`, `native-crash`, `anr`, `low-memory`, `signal`, `init-failure`, `excessive-resources`,
    /// `dependency-died` or `other`.
    pub reason: String,
    /// Milliseconds since 1970.
    pub at: i64,
    /// The app was on screen, or playing or downloading something.
    pub foreground: bool,
    /// Exit code or signal.
    pub status: i32,
    #[serde(default)]
    pub description: Option<String>,
    /// Memory it was using.
    #[serde(default)]
    pub pss_kb: i64,
    /// The main thread when it stopped answering, if Android kept it.
    #[serde(default)]
    pub trace: Option<String>,
}

/// Wrapper returned by Kotlin `processExits`.
#[cfg(target_os = "android")]
#[derive(Debug, Default, Deserialize)]
pub(crate) struct ProcessExitList {
    #[serde(default)]
    pub exits: Vec<ProcessExit>,
}

/// The process that draws the page ended while the app lives on (`PageProcess.kt`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PageDeath {
    /// It failed. Otherwise Android ended it, to get its memory back.
    pub crashed: bool,
    pub foreground: bool,
    /// Those in view within the last minutes, this one included.
    pub deaths: u32,
    /// What was done: `reopened`, `waiting` (until the app is in view), `stopped` (too many in a row)
    /// or `nothing` (the app was being closed).
    pub action: String,
}

/// Payload sent to Kotlin `watchPageProcess`.
#[cfg(target_os = "android")]
#[derive(Serialize)]
pub(crate) struct WatchPageProcessRequest {
    pub channel: tauri::ipc::Channel,
}

/// Payload sent to Kotlin `clearHostCooldown`.
#[cfg(target_os = "android")]
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClearHostCooldownRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<String>,
}

/// Payload sent to the Kotlin `uninstallApkExtension` command.
#[cfg(target_os = "android")]
#[derive(Debug, Serialize)]
pub(crate) struct UninstallApkExtensionRequest {
    pub pkg: String,
}
