//! Serde mirrors of the TypeScript contracts in `shared/types.ts`.
//!
//! Everything is `camelCase` on the wire and optional fields are omitted when empty, so the
//! JSON the frontend receives is byte-compatible with what the Electron build produced.
//! Shapes that Rust only forwards (MediaItem, MediaPage, …) stay as `serde_json::Value`.

use std::collections::BTreeMap;

use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;

/// Per-source request headers (`Referer`, `User-Agent`, …) an extension attached to a media
/// item. They are persisted with library / progress rows so saved covers are requested exactly
/// like the source asked, instead of with a guessed Referer.
pub type SourceHeaders = BTreeMap<String, String>;

/// Lenient read of a JSON `headers` object: keeps string values only and yields `None` for
/// anything that is not a non-empty object, so a malformed blob can never break a row.
pub fn headers_from_value(v: &Value) -> Option<SourceHeaders> {
    let map: SourceHeaders = v
        .as_object()?
        .iter()
        .filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_owned())))
        .filter(|(k, _)| !k.trim().is_empty())
        .collect();
    (!map.is_empty()).then_some(map)
}

fn lenient_headers<'de, D: Deserializer<'de>>(d: D) -> Result<Option<SourceHeaders>, D::Error> {
    Ok(Option::<Value>::deserialize(d)?.as_ref().and_then(headers_from_value))
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AppSettings {
    pub preferred_langs: Vec<String>,
    pub reader_mode: String,
    pub reader_direction: String,
    pub player_auto_next: bool,
    pub suwayomi_enabled: bool,
    pub suwayomi_url: String,
    /// Kaniyomi session token sent as `Authorization: Bearer` to `suwayomi_url` when it is the
    /// authenticated bridge of a sync server (`https://<server>/suwayomi`). Empty for a plain
    /// LAN Suwayomi. The UI keeps it in step with the social session.
    pub suwayomi_token: String,
    /// Anime Bridge: Aniyomi extension APKs that run on the sync server (`https://<server>/aniyomi`).
    #[serde(default = "default_anime_bridge_enabled")]
    pub anime_bridge_enabled: bool,
    #[serde(default = "default_anime_bridge_url")]
    pub anime_bridge_url: String,
    /// Like `suwayomi_token`, for `anime_bridge_url`.
    #[serde(default)]
    pub anime_bridge_token: String,
    pub user_extensions_dir: String,
    pub proxy_port: u16,
}

pub const DEFAULT_PROXY_PORT: u16 = 47821;
/// Authenticated bridge on the public sync server (needs a Kaniyomi login).
pub const DEFAULT_SUWAYOMI_URL: &str = "https://kaniyomi.ishiroart.com/suwayomi";
pub const DEFAULT_ANIME_BRIDGE_URL: &str = "https://kaniyomi.ishiroart.com/aniyomi";
/// The previous default: Suwayomi straight on the LAN / Tailscale, no login.
pub const LAN_SUWAYOMI_URL: &str = "http://naski:4567";

fn default_anime_bridge_enabled() -> bool {
    true
}

fn default_anime_bridge_url() -> String {
    DEFAULT_ANIME_BRIDGE_URL.into()
}

impl AppSettings {
    pub fn defaults(user_extensions_dir: String) -> Self {
        Self {
            preferred_langs: vec!["es".into(), "en".into()],
            reader_mode: "vertical".into(),
            reader_direction: "ltr".into(),
            player_auto_next: true,
            suwayomi_enabled: true,
            suwayomi_url: DEFAULT_SUWAYOMI_URL.into(),
            suwayomi_token: String::new(),
            anime_bridge_enabled: default_anime_bridge_enabled(),
            anime_bridge_url: default_anime_bridge_url(),
            anime_bridge_token: String::new(),
            user_extensions_dir,
            proxy_port: DEFAULT_PROXY_PORT,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct LibraryEntry {
    pub media_id: String,
    pub source_id: String,
    #[serde(rename = "type")]
    pub media_type: String,
    pub url: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub thumbnail_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub author: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub status: Option<String>,
    pub category: String,
    pub added_at: i64,
    pub last_updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub unread_count: Option<i64>,
    /// Headers of the saved `MediaItem` (read back from the `data` blob).
    #[serde(skip_serializing_if = "Option::is_none", default, deserialize_with = "lenient_headers")]
    pub headers: Option<SourceHeaders>,
}

/// Input of `addToLibrary` — a `MediaItem` (extra fields are kept verbatim in `data`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaItemInput {
    pub id: String,
    pub source_id: String,
    #[serde(rename = "type")]
    pub media_type: String,
    pub url: String,
    pub title: String,
    #[serde(default)]
    pub thumbnail_url: Option<String>,
    #[serde(default)]
    pub author: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ProgressEntry {
    pub media_id: String,
    pub source_id: String,
    #[serde(rename = "type")]
    pub media_type: String,
    pub media_title: String,
    pub media_url: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub thumbnail_url: Option<String>,
    pub item_url: String,
    pub item_name: String,
    pub item_number: f64,
    pub position: f64,
    pub total: f64,
    pub completed: bool,
    pub updated_at: i64,
    #[serde(skip_serializing_if = "Option::is_none", default, deserialize_with = "lenient_headers")]
    pub headers: Option<SourceHeaders>,
}

/// `Omit<ProgressEntry, 'updatedAt'>` — lenient so a partially filled object still saves.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressInput {
    pub media_id: String,
    #[serde(default)]
    pub source_id: String,
    #[serde(rename = "type", default = "default_media_type")]
    pub media_type: String,
    #[serde(default)]
    pub media_title: String,
    #[serde(default)]
    pub media_url: String,
    #[serde(default)]
    pub thumbnail_url: Option<String>,
    pub item_url: String,
    #[serde(default)]
    pub item_name: String,
    #[serde(default)]
    pub item_number: f64,
    #[serde(default)]
    pub position: f64,
    #[serde(default)]
    pub total: f64,
    #[serde(default)]
    pub completed: bool,
    #[serde(default, deserialize_with = "lenient_headers")]
    pub headers: Option<SourceHeaders>,
}

fn default_media_type() -> String {
    "manga".into()
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalRepoConfig {
    pub id: String,
    pub name: String,
    pub url: String,
    #[serde(rename = "type")]
    pub media_type: String,
    pub format: String,
    pub enabled: bool,
    pub added_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RepoSource {
    pub name: String,
    pub lang: String,
    pub id: String,
    pub base_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalRepoExtension {
    pub repo_id: String,
    pub repo_name: String,
    pub name: String,
    pub pkg: String,
    pub apk: String,
    pub apk_url: String,
    #[serde(skip_serializing_if = "Option::is_none", default)]
    pub icon_url: Option<String>,
    pub lang: String,
    pub version: String,
    pub code: i64,
    pub nsfw: bool,
    #[serde(rename = "type")]
    pub media_type: String,
    pub sources: Vec<RepoSource>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct SuwayomiStatus {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_count: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Same shape: both bridges report a version, how many sources they have, or an error.
pub type AnimeBridgeStatus = SuwayomiStatus;

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn validate_media_type(t: &str) -> Result<(), String> {
    match t {
        "manga" | "anime" => Ok(()),
        other => Err(format!("Invalid media type \"{other}\" (expected 'manga' or 'anime')")),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CategoryEntry {
    pub id: i64,
    pub name: String,
    #[serde(rename = "type")]
    pub media_type: String,
    pub sort_order: i64,
    pub hidden: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupRestoreSummary {
    pub format: String,
    pub manga_count: usize,
    pub anime_count: usize,
    pub categories_count: usize,
    pub progress_count: usize,
    pub sources_mapped: usize,
    pub warnings: Vec<String>,
    /// Titles of the backup that are damaged and were left out.
    pub skipped_titles: usize,
    /// Chapters, episodes, history rows and links to trackers left out of titles that were restored.
    pub skipped_items: usize,
    /// How many of `skipped_items` are chapters or episodes.
    pub skipped_chapters: usize,
    /// Titles left out, then those that lost rows, one line each. The first [`MAX_SKIPPED`].
    pub skipped: Vec<SkippedEntry>,
    /// Lines that do not fit in `skipped`.
    pub skipped_unlisted: usize,
    /// Repositories of extensions added.
    pub repos_count: usize,
    /// Media id of every title written, or already here and in the copy.
    pub restored_ids: Vec<String>,
    /// Whether the library had nothing before starting.
    pub library_was_empty: bool,
    /// Bookmarked chapters by title, `[mediaId, urls]`. The renderer keeps them.
    pub bookmarks: Vec<(String, Vec<String>)>,
    /// Links to AniList and MyAnimeList. The renderer keeps them.
    pub tracking: Vec<RestoredTracking>,
    // Of the copies of Kaniyomi, only when they were picked: the renderer puts them in place.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_settings: Option<serde_json::Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logins: Option<crate::backup::Logins>,
}

/// What a copy has, without restoring anything. `BackupContents` in shared/types.ts.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupContents {
    pub format: String,
    /// Only the copies of Kaniyomi say it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
    pub manga: usize,
    pub anime: usize,
    /// Titles that were read and are not in the library.
    pub outside: usize,
    /// Chapters and episodes, also those of `outside`.
    pub progress: usize,
    pub bookmarks: usize,
    pub tracking: usize,
    pub categories: usize,
    pub repos: usize,
    pub settings: bool,
    /// Sources with settings.
    pub source_settings: usize,
    /// `anilist`, `mal` and `sources`; never what is in them.
    pub logins: Vec<String>,
    /// Settings of another app: they cannot be used here.
    pub foreign_settings: bool,
    /// Titles that cannot be read.
    pub damaged: usize,
    pub sources: Vec<BackupSourceUse>,
}

/// A source that titles of a copy come from.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupSourceUse {
    pub source_id: String,
    #[serde(rename = "type")]
    pub media_type: &'static str,
    /// Empty when the copy does not say it.
    pub name: String,
    pub titles: usize,
}

/// A link to a tracker, with the fields of `TrackerBinding` in packages/trackers.
#[derive(Debug, Clone, Default, PartialEq, Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RestoredTracking {
    pub local_media_id: String,
    /// `mal` or `anilist`.
    pub provider: String,
    pub remote_id: i64,
    #[serde(rename = "type")]
    pub media_type: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_count: Option<i32>,
    pub last_progress: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub score: Option<f64>,
}

/// A page of `get_progress_page`.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressPage {
    pub entries: Vec<ProgressEntry>,
    /// `after` of the next page; none when this is the last one.
    pub next: Option<i64>,
    pub unreadable: Vec<UnreadableProgress>,
}

/// A stored row that is damaged.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnreadableProgress {
    pub media_id: String,
    pub error: String,
}

/// Entries of `BackupRestoreSummary::skipped`, at most.
pub const MAX_SKIPPED: usize = 100;

/// Something a restore left out, in words for the user. The technical cause is in the log.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkippedEntry {
    pub title: String,
    /// Name of the source, when the backup gives it.
    pub source: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupCreateResult {
    pub file_name: String,
    pub data_base64: String,
    pub manga_count: usize,
    pub anime_count: usize,
    pub categories_count: usize,
    /// Bookmarks of titles that are not known here, so they are not in the copy.
    pub bookmarks_left_out: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PingTarget {
    pub id: String,
    pub base_url: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomExtensionRecord {
    pub id: String,
    pub file_name: String,
    pub code: String,
    pub enabled: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_from_before_the_anime_bridge_still_load() {
        let defaults = AppSettings::defaults("/ext".into());
        let mut saved = serde_json::to_value(&defaults).unwrap();
        for (key, value) in [
            ("animeBridgeEnabled", Value::Bool(true)),
            ("animeBridgeUrl", DEFAULT_ANIME_BRIDGE_URL.into()),
            ("animeBridgeToken", "".into()),
        ] {
            assert_eq!(saved.as_object_mut().unwrap().remove(key), Some(value), "{key}");
        }
        assert_eq!(serde_json::from_value::<AppSettings>(saved).unwrap(), defaults);
    }
}
