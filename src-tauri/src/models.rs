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
    pub user_extensions_dir: String,
    pub proxy_port: u16,
}

pub const DEFAULT_PROXY_PORT: u16 = 47821;
/// Authenticated bridge on the public sync server (needs a Kaniyomi login).
pub const DEFAULT_SUWAYOMI_URL: &str = "https://kaniyomi.ishiroart.com/suwayomi";
/// The previous default: Suwayomi straight on the LAN / Tailscale, no login.
pub const LAN_SUWAYOMI_URL: &str = "http://naski:4567";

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
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupCreateResult {
    pub file_name: String,
    pub data_base64: String,
    pub manga_count: usize,
    pub anime_count: usize,
    pub categories_count: usize,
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
