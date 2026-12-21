//! Wire types. Field names mirror `shared/types.ts` 1:1 (camelCase JSON).
//!
//! Every synced entity keeps unknown fields in `extra` (`#[serde(flatten)]`) so
//! newer clients can add optional properties without older servers dropping them.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// `MediaType = 'manga' | 'anime'`
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaType {
    Manga,
    Anime,
}

/// `MediaStatus = 'UNKNOWN' | 'ONGOING' | 'COMPLETED' | 'LICENSED' | 'HIATUS' | 'CANCELLED'`
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub enum MediaStatus {
    Unknown,
    Ongoing,
    Completed,
    Licensed,
    Hiatus,
    Cancelled,
}

/// `ExternalRepoConfig.format = 'pb' | 'json'`
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RepoFormat {
    Pb,
    Json,
}

/// `interface LibraryEntry` — keyed by `mediaId`, LWW on `lastUpdatedAt`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryEntry {
    pub media_id: String,
    pub source_id: String,
    #[serde(rename = "type")]
    pub media_type: MediaType,
    pub url: String,
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumbnail_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<MediaStatus>,
    pub category: String,
    pub added_at: i64,
    pub last_updated_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unread_count: Option<i64>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// `interface ProgressEntry` — keyed by (`mediaId`, `itemUrl`), LWW on `updatedAt`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgressEntry {
    pub media_id: String,
    pub source_id: String,
    #[serde(rename = "type")]
    pub media_type: MediaType,
    pub media_title: String,
    pub media_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thumbnail_url: Option<String>,
    pub item_url: String,
    pub item_name: String,
    pub item_number: f64,
    /// manga: 0-based page index; anime: playback seconds
    pub position: f64,
    /// manga: total pages; anime: duration seconds
    pub total: f64,
    pub completed: bool,
    pub updated_at: i64,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// `interface ExternalRepoConfig` — keyed by `id`.
///
/// LWW uses the optional `updatedAt` (sync-server extension, not in types.ts)
/// and falls back to `addedAt`, so clients that never send `updatedAt` still work.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalRepoConfig {
    pub id: String,
    pub name: String,
    pub url: String,
    #[serde(rename = "type")]
    pub media_type: MediaType,
    pub format: RepoFormat,
    pub enabled: bool,
    pub added_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<i64>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

impl ExternalRepoConfig {
    pub fn effective_ts(&self) -> i64 {
        self.updated_at.unwrap_or(self.added_at)
    }
}

/// Tombstone for a library entry removed on some device.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaTombstone {
    pub media_id: String,
    pub deleted_at: i64,
    /// When the user removed it. `deleted_at` may be later: it also has to win over the last update.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removed_at: Option<i64>,
}

/// Tombstone for an external repo removed on some device.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RepoTombstone {
    pub id: String,
    pub deleted_at: i64,
}

/// Incoming tombstone: either a bare id (`"mangadex-en::/title/x"`, deleted "now")
/// or an object `{ mediaId | id, deletedAt? }`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(untagged)]
pub enum TombstoneInput {
    Id(String),
    Full {
        #[serde(alias = "mediaId", alias = "repoId")]
        id: String,
        #[serde(default, alias = "deleted_at")]
        #[serde(rename = "deletedAt")]
        deleted_at: Option<i64>,
        #[serde(default, rename = "removedAt")]
        removed_at: Option<i64>,
    },
}

impl TombstoneInput {
    pub fn resolve(&self, now: i64) -> (String, i64) {
        match self {
            TombstoneInput::Id(id) => (id.clone(), now),
            TombstoneInput::Full { id, deleted_at, .. } => (id.clone(), deleted_at.unwrap_or(now)),
        }
    }

    pub fn removed_at(&self) -> Option<i64> {
        match self {
            TombstoneInput::Id(_) => None,
            TombstoneInput::Full { removed_at, .. } => removed_at.filter(|at| *at > 0),
        }
    }
}

/// `POST /api/sync/push` body. Every field is optional so clients can push partial deltas.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SyncPush {
    pub library: Vec<LibraryEntry>,
    pub progress: Vec<ProgressEntry>,
    pub external_repos: Vec<ExternalRepoConfig>,
    pub deleted_media_ids: Vec<TombstoneInput>,
    pub deleted_repo_ids: Vec<TombstoneInput>,
    /// «This title is now that one» (`src/lib/migrationRecords.ts`). Checked one by one in `db::merge_migrations`.
    pub migrations: Vec<Value>,
    /// Titles of `library` that are no news for friends: migrated from another source or restored from a backup.
    pub quiet_media_ids: Vec<String>,
    /// Informational only (logged).
    pub device_id: Option<String>,
}

/// Canonical server state (`GET /api/sync/snapshot`).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    pub library: Vec<LibraryEntry>,
    pub progress: Vec<ProgressEntry>,
    pub external_repos: Vec<ExternalRepoConfig>,
    pub deleted_media_ids: Vec<MediaTombstone>,
    pub deleted_repo_ids: Vec<RepoTombstone>,
    /// Always there, even empty: it tells the app that this server keeps them.
    #[serde(default)]
    pub migrations: Vec<Value>,
    /// Server cursor (unix ms). Pass it back as `?since=` for the next delta.
    pub server_time: i64,
}

/// `GET /api/sync/changes?since=` response, as `Db::changes_json` writes it.
#[cfg(test)]
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Changes {
    pub since: i64,
    /// true when `since` was 0/absent and this is effectively a full snapshot.
    pub full: bool,
    #[serde(flatten)]
    pub snapshot: Snapshot,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EntityStats {
    pub received: u64,
    pub inserted: u64,
    pub updated: u64,
    pub unchanged: u64,
    /// Incoming record was older than the server copy (server won the conflict), or not valid.
    pub stale: u64,
    /// Tombstones that removed a live record.
    pub deleted: u64,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeStats {
    pub library: EntityStats,
    pub progress: EntityStats,
    pub external_repos: EntityStats,
    pub migrations: EntityStats,
    /// Total conflicts resolved in favour of the server copy.
    pub conflicts: u64,
    /// Timestamps more than `MAX_FUTURE_SKEW_MS` in the future that were clamped.
    pub clamped_timestamps: u64,
}

/// `POST /api/sync/push` and `POST /api/backup/import` response.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushResult {
    #[serde(flatten)]
    pub snapshot: Snapshot,
    pub stats: MergeStats,
}

/// `POST /api/sync/push?reply=stats` response: what the server has is not sent back.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushSummary {
    pub stats: MergeStats,
    pub server_time: i64,
}

pub const BACKUP_FORMAT: &str = "kaniyomi-sync-backup";
pub const BACKUP_VERSION: u32 = 1;

/// Portable backup file (`GET /api/backup/export`).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Backup {
    #[serde(default = "default_backup_format")]
    pub format: String,
    #[serde(default = "default_backup_version")]
    pub version: u32,
    #[serde(default)]
    pub exported_at: i64,
    #[serde(default)]
    pub server_version: String,
    #[serde(default)]
    pub library: Vec<LibraryEntry>,
    #[serde(default)]
    pub progress: Vec<ProgressEntry>,
    #[serde(default)]
    pub external_repos: Vec<ExternalRepoConfig>,
    #[serde(default)]
    pub migrations: Vec<Value>,
}

fn default_backup_format() -> String {
    BACKUP_FORMAT.to_string()
}
fn default_backup_version() -> u32 {
    BACKUP_VERSION
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn library_entry_roundtrip_matches_types_ts() {
        let raw = serde_json::json!({
            "mediaId": "mangadex-en::/title/1",
            "sourceId": "mangadex-en",
            "type": "manga",
            "url": "/title/1",
            "title": "One",
            "thumbnailUrl": "https://x/y.jpg",
            "status": "ONGOING",
            "category": "Default",
            "addedAt": 1,
            "lastUpdatedAt": 2,
            "unreadCount": 3,
            "futureField": {"a": 1}
        });
        let e: LibraryEntry = serde_json::from_value(raw.clone()).unwrap();
        assert_eq!(e.media_type, MediaType::Manga);
        assert_eq!(e.status, Some(MediaStatus::Ongoing));
        assert_eq!(serde_json::to_value(&e).unwrap(), raw, "unknown fields must survive");
    }

    #[test]
    fn tombstone_accepts_string_or_object() {
        let v: Vec<TombstoneInput> =
            serde_json::from_str(r#"["a", {"mediaId":"b","deletedAt":5}, {"id":"c"}]"#).unwrap();
        assert_eq!(v[0].resolve(9), ("a".into(), 9));
        assert_eq!(v[1].resolve(9), ("b".into(), 5));
        assert_eq!(v[2].resolve(9), ("c".into(), 9));
    }
}
