//! Kaniyomi persistence layer — 100% Rust SQLite via `rusqlite` (bundled SQLite, so it builds
//! self-contained on Linux and Windows). Uses WAL journaling and a single guarded connection.
//!
//! Tables: `library`, `progress`, `external_repos`, `settings`, `extension_state`.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex;

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::{Map, Value};

use crate::models::{
    headers_from_value, now_ms, validate_media_type, AppSettings, ExternalRepoConfig, LibraryEntry,
    MediaItemInput, ProgressEntry, ProgressInput, SourceHeaders, DEFAULT_SUWAYOMI_URL, LAN_SUWAYOMI_URL,
};

pub struct DefaultRepo {
    pub id: &'static str,
    pub name: &'static str,
    pub url: &'static str,
    pub media_type: &'static str,
    pub format: &'static str,
}

pub const DEFAULT_REPOS: [DefaultRepo; 2] = [
    DefaultRepo {
        id: "keiyoushi-manga",
        name: "Keiyoushi Manga",
        url: "https://raw.githubusercontent.com/keiyoushi/extensions/repo/index.pb",
        media_type: "manga",
        format: "pb",
    },
    DefaultRepo {
        id: "yuzono-anime",
        name: "Yuzono Anime",
        url: "https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.min.json",
        media_type: "anime",
        format: "json",
    },
];

/// 2 — `progress.headers` (per-title request headers, see [`SourceHeaders`]).
const SCHEMA_VERSION: i64 = 3;

const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS library (
  media_id        TEXT PRIMARY KEY,
  source_id       TEXT NOT NULL,
  type            TEXT NOT NULL CHECK (type IN ('manga','anime')),
  url             TEXT NOT NULL,
  title           TEXT NOT NULL,
  thumbnail_url   TEXT,
  author          TEXT,
  status          TEXT,
  category        TEXT NOT NULL DEFAULT 'Default',
  added_at        INTEGER NOT NULL,
  last_updated_at INTEGER NOT NULL,
  data            TEXT
);
CREATE INDEX IF NOT EXISTS idx_library_type ON library(type);

CREATE TABLE IF NOT EXISTS progress (
  media_id      TEXT NOT NULL,
  item_url      TEXT NOT NULL,
  source_id     TEXT NOT NULL,
  type          TEXT NOT NULL CHECK (type IN ('manga','anime')),
  media_title   TEXT NOT NULL,
  media_url     TEXT NOT NULL,
  thumbnail_url TEXT,
  item_name     TEXT NOT NULL,
  item_number   REAL NOT NULL DEFAULT 0,
  position      REAL NOT NULL DEFAULT 0,
  total         REAL NOT NULL DEFAULT 0,
  completed     INTEGER NOT NULL DEFAULT 0,
  updated_at    INTEGER NOT NULL,
  headers       TEXT,
  PRIMARY KEY (media_id, item_url)
);
CREATE INDEX IF NOT EXISTS idx_progress_updated ON progress(updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_progress_media ON progress(media_id);

CREATE TABLE IF NOT EXISTS external_repos (
  id       TEXT PRIMARY KEY,
  name     TEXT NOT NULL,
  url      TEXT NOT NULL UNIQUE,
  type     TEXT NOT NULL CHECK (type IN ('manga','anime')),
  format   TEXT NOT NULL CHECK (format IN ('pb','json')),
  enabled  INTEGER NOT NULL DEFAULT 1,
  added_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS extension_state (
  id         TEXT PRIMARY KEY,
  enabled    INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL
);
"#;

/// The library row of the same title, used as a header fallback for progress rows saved
/// before `progress.headers` existed.
const LIBRARY_DATA_OF_P: &str = "(SELECT l.data FROM library l WHERE l.media_id = p.media_id) AS library_data";

type DbResult<T> = Result<T, String>;

/// Headers stored as a bare JSON object (`progress.headers`).
fn headers_from_json(text: Option<String>) -> Option<SourceHeaders> {
    headers_from_value(&serde_json::from_str::<Value>(&text?).ok()?)
}

/// Headers of a serialized `MediaItem` (`library.data`).
fn media_headers_from_json(text: Option<String>) -> Option<SourceHeaders> {
    headers_from_value(serde_json::from_str::<Value>(&text?).ok()?.get("headers")?)
}

fn sql_err(e: rusqlite::Error) -> String {
    format!("Database error: {e}")
}

pub struct Database {
    conn: Mutex<Connection>,
    defaults: AppSettings,
}

impl Database {
    /// Opens (or creates) the database file. A corrupt file is moved aside and a fresh
    /// database is created instead of refusing to boot.
    pub fn open(path: &Path, defaults: AppSettings) -> DbResult<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("Cannot create data directory {}: {e}", parent.display()))?;
        }
        let conn = match Self::open_checked(path) {
            Ok(c) => c,
            Err(err) => {
                let backup = path.with_extension(format!("db.corrupt-{}", now_ms()));
                log::error!(
                    "[db] {} unreadable ({err}); moving it to {}",
                    path.display(),
                    backup.display()
                );
                let _ = std::fs::rename(path, &backup);
                for suffix in ["-wal", "-shm"] {
                    let mut side = path.as_os_str().to_owned();
                    side.push(suffix);
                    let _ = std::fs::remove_file(std::path::PathBuf::from(side));
                }
                Self::open_checked(path)?
            }
        };
        Self::from_connection(conn, defaults)
    }

    fn open_checked(path: &Path) -> DbResult<Connection> {
        let conn = Connection::open(path).map_err(sql_err)?;
        conn.busy_timeout(std::time::Duration::from_secs(5))
            .map_err(sql_err)?;
        let check: String = conn
            .query_row("PRAGMA quick_check", [], |r| r.get(0))
            .map_err(sql_err)?;
        if check != "ok" {
            return Err(format!("quick_check failed: {check}"));
        }
        // WAL is unsupported on some network filesystems; fall back silently.
        let _ = conn.pragma_update(None, "journal_mode", "WAL");
        let _ = conn.pragma_update(None, "synchronous", "NORMAL");
        Ok(conn)
    }

    /// In-memory database (tests).
    pub fn open_in_memory(defaults: AppSettings) -> DbResult<Self> {
        Self::from_connection(Connection::open_in_memory().map_err(sql_err)?, defaults)
    }

    fn from_connection(conn: Connection, defaults: AppSettings) -> DbResult<Self> {
        conn.pragma_update(None, "foreign_keys", "ON").map_err(sql_err)?;
        conn.execute_batch(SCHEMA).map_err(sql_err)?;
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .map_err(sql_err)?;
        // v1 → v2: databases created before `progress.headers` keep their rows; the column is
        // simply added (checked by name so a half-applied upgrade can never fail twice).
        let has_progress_headers = conn
            .prepare("SELECT 1 FROM pragma_table_info('progress') WHERE name = 'headers'")
            .and_then(|mut s| s.exists([]))
            .map_err(sql_err)?;
        if !has_progress_headers {
            conn.execute("ALTER TABLE progress ADD COLUMN headers TEXT", [])
                .map_err(sql_err)?;
        }
        if version < 1 {
            let now = now_ms();
            for repo in DEFAULT_REPOS.iter() {
                conn.execute(
                    "INSERT OR IGNORE INTO external_repos (id, name, url, type, format, enabled, added_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6)",
                    params![repo.id, repo.name, repo.url, repo.media_type, repo.format, now],
                )
                .map_err(sql_err)?;
            }
        }
        // v2 → v3: the Suwayomi default moved from the LAN address to the authenticated bridge
        // on the sync server. Only a stored value equal to the old default is rewritten, once;
        // a user who switches back to the LAN address afterwards keeps it.
        if version < 3 {
            conn.execute(
                "UPDATE settings SET value = ?1 WHERE key = 'suwayomiUrl' AND value = ?2",
                params![
                    Value::String(DEFAULT_SUWAYOMI_URL.into()).to_string(),
                    Value::String(LAN_SUWAYOMI_URL.into()).to_string()
                ],
            )
            .map_err(sql_err)?;
        }
        if version != SCHEMA_VERSION {
            conn.pragma_update(None, "user_version", SCHEMA_VERSION)
                .map_err(sql_err)?;
        }
        Ok(Self {
            conn: Mutex::new(conn),
            defaults,
        })
    }

    fn with<T>(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> DbResult<T> {
        let guard = self.conn.lock().unwrap_or_else(|p| p.into_inner());
        f(&guard).map_err(sql_err)
    }

    // ------------------------------------------------------------------ settings

    pub fn get_settings(&self) -> DbResult<AppSettings> {
        let stored: Vec<(String, String)> = self.with(|c| {
            let mut stmt = c.prepare("SELECT key, value FROM settings")?;
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
            rows.collect()
        })?;
        let mut merged = match serde_json::to_value(&self.defaults) {
            Ok(Value::Object(m)) => m,
            _ => Map::new(),
        };
        for (key, raw) in stored {
            if !merged.contains_key(&key) {
                continue;
            }
            if let Ok(v) = serde_json::from_str::<Value>(&raw) {
                if v.is_null() {
                    continue;
                }
                // Only accept a stored value if it still type-checks against the schema.
                let mut candidate = merged.clone();
                candidate.insert(key.clone(), v.clone());
                if serde_json::from_value::<AppSettings>(Value::Object(candidate)).is_ok() {
                    merged.insert(key, v);
                }
            }
        }
        serde_json::from_value(Value::Object(merged)).map_err(|e| format!("Invalid settings: {e}"))
    }

    pub fn update_settings(&self, patch: &Value) -> DbResult<AppSettings> {
        let Some(patch) = patch.as_object() else {
            return Err("updateSettings: patch must be an object".into());
        };
        let current = self.get_settings()?;
        let mut merged = match serde_json::to_value(&current) {
            Ok(Value::Object(m)) => m,
            _ => Map::new(),
        };
        let mut changes: Vec<(String, String)> = Vec::new();
        for (key, value) in patch {
            if !merged.contains_key(key) {
                return Err(format!("Unknown setting \"{key}\""));
            }
            if value.is_null() {
                continue;
            }
            merged.insert(key.clone(), value.clone());
            changes.push((key.clone(), value.to_string()));
        }
        let validated: AppSettings = serde_json::from_value(Value::Object(merged))
            .map_err(|e| format!("Invalid setting value: {e}"))?;
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            for (k, v) in &changes {
                tx.execute(
                    "INSERT INTO settings (key, value) VALUES (?1, ?2)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![k, v],
                )?;
            }
            tx.commit()
        })?;
        Ok(validated)
    }

    // ------------------------------------------------------------------ library

    fn row_to_library(r: &Row) -> rusqlite::Result<LibraryEntry> {
        Ok(LibraryEntry {
            media_id: r.get("media_id")?,
            source_id: r.get("source_id")?,
            media_type: r.get("type")?,
            url: r.get("url")?,
            title: r.get("title")?,
            thumbnail_url: r.get("thumbnail_url")?,
            author: r.get("author")?,
            status: r.get("status")?,
            category: r
                .get::<_, Option<String>>("category")?
                .unwrap_or_else(|| "Default".into()),
            added_at: r.get("added_at")?,
            last_updated_at: r.get("last_updated_at")?,
            unread_count: r.get::<_, Option<i64>>("unread_count").unwrap_or(None),
            headers: media_headers_from_json(r.get::<_, Option<String>>("data").unwrap_or(None)),
        })
    }

    pub fn get_library(&self) -> DbResult<Vec<LibraryEntry>> {
        self.with(|c| {
            let mut stmt = c.prepare(
                "SELECT l.*,
                        (SELECT COUNT(*) FROM progress p WHERE p.media_id = l.media_id AND p.completed = 0) AS unread_count
                   FROM library l
                  ORDER BY l.last_updated_at DESC",
            )?;
            let rows = stmt.query_map([], Self::row_to_library)?;
            rows.collect()
        })
    }

    pub fn add_to_library(&self, raw_item: &Value, category: Option<&str>) -> DbResult<LibraryEntry> {
        let item: MediaItemInput = serde_json::from_value(raw_item.clone())
            .map_err(|e| format!("addToLibrary: invalid MediaItem ({e})"))?;
        if item.id.is_empty() || item.source_id.is_empty() || item.url.is_empty() || item.title.is_empty() {
            return Err("addToLibrary: item must include id, sourceId, url and title".into());
        }
        validate_media_type(&item.media_type)?;
        let category = category.filter(|c| !c.trim().is_empty()).unwrap_or("Default");
        let now = now_ms();
        let data = raw_item.to_string();
        self.with(|c| {
            c.execute(
                "INSERT INTO library (media_id, source_id, type, url, title, thumbnail_url, author, status,
                                      category, added_at, last_updated_at, data)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10, ?11)
                 ON CONFLICT(media_id) DO UPDATE SET
                   title = excluded.title, thumbnail_url = excluded.thumbnail_url, author = excluded.author,
                   status = excluded.status, category = excluded.category,
                   last_updated_at = excluded.last_updated_at, data = excluded.data",
                params![
                    item.id,
                    item.source_id,
                    item.media_type,
                    item.url,
                    item.title,
                    item.thumbnail_url,
                    item.author,
                    item.status,
                    category,
                    now,
                    data
                ],
            )?;
            c.query_row(
                "SELECT l.*,
                        (SELECT COUNT(*) FROM progress p WHERE p.media_id = l.media_id AND p.completed = 0) AS unread_count
                   FROM library l WHERE media_id = ?1",
                params![item.id],
                Self::row_to_library,
            )
        })
    }

    pub fn remove_from_library(&self, media_id: &str) -> DbResult<()> {
        self.with(|c| c.execute("DELETE FROM library WHERE media_id = ?1", params![media_id]))
            .map(|_| ())
    }

    pub fn is_in_library(&self, media_id: &str) -> DbResult<bool> {
        self.with(|c| {
            c.query_row(
                "SELECT 1 FROM library WHERE media_id = ?1",
                params![media_id],
                |_| Ok(()),
            )
            .optional()
        })
        .map(|r| r.is_some())
    }

    // ------------------------------------------------------------------ progress

    fn row_to_progress(r: &Row) -> rusqlite::Result<ProgressEntry> {
        Ok(ProgressEntry {
            media_id: r.get("media_id")?,
            source_id: r.get("source_id")?,
            media_type: r.get("type")?,
            media_title: r.get("media_title")?,
            media_url: r.get("media_url")?,
            thumbnail_url: r.get("thumbnail_url")?,
            item_url: r.get("item_url")?,
            item_name: r.get("item_name")?,
            item_number: r.get("item_number")?,
            position: r.get("position")?,
            total: r.get("total")?,
            completed: r.get::<_, i64>("completed")? == 1,
            updated_at: r.get("updated_at")?,
            // Own headers first; older rows fall back to the saved library item of the title.
            headers: headers_from_json(r.get::<_, Option<String>>("headers").unwrap_or(None)).or_else(|| {
                media_headers_from_json(r.get::<_, Option<String>>("library_data").unwrap_or(None))
            }),
        })
    }

    /// Most recent progress entry per media, newest first.
    pub fn get_history(&self, limit: Option<i64>) -> DbResult<Vec<ProgressEntry>> {
        let limit = limit.unwrap_or(50).clamp(1, 1000);
        self.with(|c| {
            let mut stmt = c.prepare(
                &format!(
                    "SELECT p.*, {LIBRARY_DATA_OF_P} FROM (
                       SELECT q.*, ROW_NUMBER() OVER (PARTITION BY q.media_id ORDER BY q.updated_at DESC, q.rowid DESC) AS rn
                         FROM progress q
                     ) p WHERE p.rn = 1
                     ORDER BY p.updated_at DESC
                     LIMIT ?1"
                ),
            )?;
            let rows = stmt.query_map(params![limit], Self::row_to_progress)?;
            rows.collect()
        })
    }

    pub fn get_progress_for_media(&self, media_id: &str) -> DbResult<Vec<ProgressEntry>> {
        self.with(|c| {
            let mut stmt = c.prepare(&format!(
                "SELECT p.*, {LIBRARY_DATA_OF_P} FROM progress p
                  WHERE p.media_id = ?1 ORDER BY p.item_number ASC, p.updated_at DESC"
            ))?;
            let rows = stmt.query_map(params![media_id], Self::row_to_progress)?;
            rows.collect()
        })
    }

    pub fn save_progress(&self, entry: ProgressInput) -> DbResult<ProgressEntry> {
        if entry.media_id.is_empty() || entry.item_url.is_empty() {
            return Err("saveProgress: mediaId and itemUrl are required".into());
        }
        validate_media_type(&entry.media_type)?;
        let finite = |v: f64| if v.is_finite() { v } else { 0.0 };
        let now = now_ms();
        let out = ProgressEntry {
            media_id: entry.media_id,
            source_id: entry.source_id,
            media_type: entry.media_type,
            media_title: entry.media_title,
            media_url: entry.media_url,
            thumbnail_url: entry.thumbnail_url,
            item_url: entry.item_url,
            item_name: entry.item_name,
            item_number: finite(entry.item_number),
            position: finite(entry.position),
            total: finite(entry.total),
            completed: entry.completed,
            updated_at: now,
            headers: entry.headers,
        };
        let headers_json = out.headers.as_ref().and_then(|h| serde_json::to_string(h).ok());
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            tx.execute(
                "INSERT INTO progress (media_id, item_url, source_id, type, media_title, media_url, thumbnail_url,
                                       item_name, item_number, position, total, completed, updated_at, headers)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
                 ON CONFLICT(media_id, item_url) DO UPDATE SET
                   source_id = excluded.source_id, type = excluded.type, media_title = excluded.media_title,
                   media_url = excluded.media_url, thumbnail_url = excluded.thumbnail_url,
                   item_name = excluded.item_name, item_number = excluded.item_number,
                   position = excluded.position, total = excluded.total,
                   completed = excluded.completed, updated_at = excluded.updated_at,
                   headers = COALESCE(excluded.headers, progress.headers)",
                params![
                    out.media_id,
                    out.item_url,
                    out.source_id,
                    out.media_type,
                    out.media_title,
                    out.media_url,
                    out.thumbnail_url,
                    out.item_name,
                    out.item_number,
                    out.position,
                    out.total,
                    out.completed as i64,
                    out.updated_at,
                    headers_json
                ],
            )?;
            // Keep library ordering fresh when the user reads/watches something they follow.
            tx.execute(
                "UPDATE library SET last_updated_at = ?1 WHERE media_id = ?2",
                params![now, out.media_id],
            )?;
            tx.commit()
        })?;
        Ok(out)
    }

    // ------------------------------------------------------------------ external repos

    fn row_to_repo(r: &Row) -> rusqlite::Result<ExternalRepoConfig> {
        Ok(ExternalRepoConfig {
            id: r.get("id")?,
            name: r.get("name")?,
            url: r.get("url")?,
            media_type: r.get("type")?,
            format: r.get("format")?,
            enabled: r.get::<_, i64>("enabled")? == 1,
            added_at: r.get("added_at")?,
        })
    }

    pub fn list_external_repos(&self) -> DbResult<Vec<ExternalRepoConfig>> {
        self.with(|c| {
            let mut stmt =
                c.prepare("SELECT * FROM external_repos ORDER BY added_at ASC, name ASC")?;
            let rows = stmt.query_map([], Self::row_to_repo)?;
            rows.collect()
        })
    }

    pub fn get_external_repo(&self, id: &str) -> DbResult<Option<ExternalRepoConfig>> {
        self.with(|c| {
            c.query_row(
                "SELECT * FROM external_repos WHERE id = ?1",
                params![id],
                Self::row_to_repo,
            )
            .optional()
        })
    }

    pub fn add_external_repo(
        &self,
        name: &str,
        url: &str,
        media_type: &str,
        format: &str,
    ) -> DbResult<ExternalRepoConfig> {
        let name = name.trim();
        let url = url.trim();
        if name.is_empty() {
            return Err("Repository name is required".into());
        }
        match url::Url::parse(url) {
            Ok(u) if u.scheme() == "http" || u.scheme() == "https" => {}
            _ => return Err("Repository URL must be an absolute http(s) URL".into()),
        }
        validate_media_type(media_type)?;
        if format != "pb" && format != "json" {
            return Err(format!("Invalid repository format \"{format}\""));
        }
        let existing: Option<String> = self.with(|c| {
            c.query_row(
                "SELECT id FROM external_repos WHERE url = ?1",
                params![url],
                |r| r.get(0),
            )
            .optional()
        })?;
        if let Some(dup) = existing {
            return Err(format!("A repository with this URL already exists ({dup})"));
        }
        let id = self.unique_repo_id(name)?;
        self.with(|c| {
            c.execute(
                "INSERT INTO external_repos (id, name, url, type, format, enabled, added_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6)",
                params![id, name, url, media_type, format, now_ms()],
            )
        })?;
        self.get_external_repo(&id)?
            .ok_or_else(|| "Repository was not saved".to_string())
    }

    fn unique_repo_id(&self, name: &str) -> DbResult<String> {
        let mut slug: String = name
            .to_lowercase()
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
            .collect();
        while slug.contains("--") {
            slug = slug.replace("--", "-");
        }
        let slug = slug.trim_matches('-');
        let base = if slug.is_empty() { "repo".to_string() } else { slug.chars().take(40).collect() };
        let mut candidate = base.clone();
        let mut n = 2;
        while self.get_external_repo(&candidate)?.is_some() {
            candidate = format!("{base}-{n}");
            n += 1;
        }
        Ok(candidate)
    }

    pub fn remove_external_repo(&self, id: &str) -> DbResult<()> {
        self.with(|c| c.execute("DELETE FROM external_repos WHERE id = ?1", params![id]))
            .map(|_| ())
    }

    // ------------------------------------------------------------------ extension state

    pub fn get_extension_states(&self) -> DbResult<HashMap<String, bool>> {
        self.with(|c| {
            let mut stmt = c.prepare("SELECT id, enabled FROM extension_state")?;
            let rows = stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)? == 1)))?;
            rows.collect()
        })
    }

    pub fn set_extension_enabled(&self, id: &str, enabled: bool) -> DbResult<()> {
        self.with(|c| {
            c.execute(
                "INSERT INTO extension_state (id, enabled, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at",
                params![id, enabled as i64, now_ms()],
            )
        })
        .map(|_| ())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn db() -> Database {
        Database::open_in_memory(AppSettings::defaults("/tmp/kaniyomi-ext".into())).unwrap()
    }

    #[test]
    fn moves_the_old_lan_suwayomi_default_to_the_bridge_once() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("kaniyomi.db");
        let defaults = AppSettings::defaults("x".into());
        // A v2 install that had the old LAN default stored explicitly.
        {
            let db = Database::open(&path, defaults.clone()).unwrap();
            db.update_settings(&json!({ "suwayomiUrl": LAN_SUWAYOMI_URL })).unwrap();
            db.with(|c| c.pragma_update(None, "user_version", 2)).unwrap();
        }
        let db = Database::open(&path, defaults.clone()).unwrap();
        let s = db.get_settings().unwrap();
        assert_eq!(s.suwayomi_url, DEFAULT_SUWAYOMI_URL);
        assert_eq!(s.suwayomi_token, "");
        // Going back to the LAN address afterwards is respected across restarts.
        db.update_settings(&json!({ "suwayomiUrl": LAN_SUWAYOMI_URL, "suwayomiToken": "abc" })).unwrap();
        drop(db);
        let s = Database::open(&path, defaults).unwrap().get_settings().unwrap();
        assert_eq!(s.suwayomi_url, LAN_SUWAYOMI_URL);
        assert_eq!(s.suwayomi_token, "abc");
    }

    #[test]
    fn seeds_default_repos() {
        let db = db();
        let repos = db.list_external_repos().unwrap();
        assert_eq!(repos.len(), 2);
        let kei = repos.iter().find(|r| r.id == "keiyoushi-manga").unwrap();
        assert_eq!(kei.url, "https://raw.githubusercontent.com/keiyoushi/extensions/repo/index.pb");
        assert_eq!((kei.media_type.as_str(), kei.format.as_str()), ("manga", "pb"));
        let yuz = repos.iter().find(|r| r.id == "yuzono-anime").unwrap();
        assert_eq!(yuz.url, "https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.min.json");
        assert_eq!((yuz.media_type.as_str(), yuz.format.as_str()), ("anime", "json"));
    }

    #[test]
    fn reopen_does_not_reseed_removed_repos() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("k.db");
        let defaults = AppSettings::defaults("x".into());
        {
            let db = Database::open(&path, defaults.clone()).unwrap();
            db.remove_external_repo("yuzono-anime").unwrap();
        }
        let db = Database::open(&path, defaults).unwrap();
        assert_eq!(db.list_external_repos().unwrap().len(), 1);
    }

    #[test]
    fn settings_roundtrip_and_validation() {
        let db = db();
        let s = db.get_settings().unwrap();
        assert_eq!(s.proxy_port, 47821);
        assert_eq!(s.user_extensions_dir, "/tmp/kaniyomi-ext");
        let s = db
            .update_settings(&json!({ "readerMode": "single", "suwayomiEnabled": true, "preferredLangs": ["ja"] }))
            .unwrap();
        assert_eq!(s.reader_mode, "single");
        assert!(s.suwayomi_enabled);
        assert_eq!(db.get_settings().unwrap().preferred_langs, vec!["ja".to_string()]);
        assert!(db.update_settings(&json!({ "nope": 1 })).is_err());
        assert!(db.update_settings(&json!({ "proxyPort": "abc" })).is_err());
        assert_eq!(db.get_settings().unwrap().proxy_port, 47821);
    }

    #[test]
    fn library_and_progress() {
        let db = db();
        let item = json!({
            "id": "src::/m/1", "sourceId": "src", "type": "manga", "url": "/m/1",
            "title": "One", "thumbnailUrl": "https://x/1.jpg", "genres": ["a"]
        });
        let e = db.add_to_library(&item, None).unwrap();
        assert_eq!(e.category, "Default");
        assert!(db.is_in_library("src::/m/1").unwrap());
        assert!(!db.is_in_library("nope").unwrap());
        assert!(db.add_to_library(&json!({"id": "x"}), None).is_err());

        for (i, url) in ["/c/1", "/c/2"].iter().enumerate() {
            db.save_progress(ProgressInput {
                media_id: "src::/m/1".into(),
                source_id: "src".into(),
                media_type: "manga".into(),
                media_title: "One".into(),
                media_url: "/m/1".into(),
                thumbnail_url: None,
                item_url: url.to_string(),
                item_name: format!("Ch {}", i + 1),
                item_number: (i + 1) as f64,
                position: 3.0,
                total: 10.0,
                completed: i == 0,
                headers: None,
            })
            .unwrap();
        }
        let lib = db.get_library().unwrap();
        assert_eq!(lib.len(), 1);
        assert_eq!(lib[0].unread_count, Some(1));
        let prog = db.get_progress_for_media("src::/m/1").unwrap();
        assert_eq!(prog.len(), 2);
        let hist = db.get_history(Some(10)).unwrap();
        assert_eq!(hist.len(), 1, "history is one row per media");
        assert_eq!(hist[0].item_url, "/c/2");
        let v = serde_json::to_value(&hist[0]).unwrap();
        assert_eq!(v["type"], "manga");
        assert!(v.get("thumbnailUrl").is_none());
        db.remove_from_library("src::/m/1").unwrap();
        assert!(db.get_library().unwrap().is_empty());
    }

    fn progress_input(media_id: &str, item_url: &str, headers: Option<Value>) -> ProgressInput {
        let mut v = json!({
            "mediaId": media_id, "sourceId": "src", "type": "manga", "mediaTitle": "One",
            "mediaUrl": "/m/1", "itemUrl": item_url, "itemName": "Ch", "itemNumber": 1,
            "position": 1, "total": 10, "completed": false
        });
        if let Some(h) = headers {
            v["headers"] = h;
        }
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn saved_entries_keep_the_source_headers() {
        let db = db();
        let headers = json!({ "Referer": "https://site.example/", "User-Agent": "Kani/1 (ñ)" });
        let expected: SourceHeaders = serde_json::from_value(headers.clone()).unwrap();

        // Library: headers come back from the persisted MediaItem blob, on add and on list.
        let item = json!({
            "id": "src::/m/1", "sourceId": "src", "type": "manga", "url": "/m/1", "title": "One",
            "thumbnailUrl": "https://cdn.example/1.jpg", "headers": headers
        });
        let added = db.add_to_library(&item, None).unwrap();
        assert_eq!(added.headers.as_ref(), Some(&expected));
        let lib = db.get_library().unwrap();
        assert_eq!(lib[0].headers.as_ref(), Some(&expected));
        assert_eq!(serde_json::to_value(&lib[0]).unwrap()["headers"], headers);

        // Items saved without headers (sync server, shares) serialize without the key, and
        // junk in the blob is ignored instead of failing the whole library.
        let bare = json!({ "id": "src::/m/2", "sourceId": "src", "type": "manga", "url": "/m/2", "title": "Two" });
        assert!(db.add_to_library(&bare, None).unwrap().headers.is_none());
        let junk = json!({
            "id": "src::/m/3", "sourceId": "src", "type": "manga", "url": "/m/3", "title": "Three",
            "headers": { "Referer": "https://ok.example/", "X-Num": 7, "": "x" }
        });
        let junk_entry = db.add_to_library(&junk, None).unwrap();
        assert_eq!(junk_entry.headers.unwrap().into_iter().collect::<Vec<_>>(), vec![(
            "Referer".to_string(),
            "https://ok.example/".to_string()
        )]);
        db.with(|c| c.execute("UPDATE library SET data = 'not json' WHERE media_id = 'src::/m/2'", []))
            .unwrap();
        let lib = db.get_library().unwrap();
        assert_eq!(lib.len(), 3);
        let two = lib.iter().find(|e| e.media_id == "src::/m/2").unwrap();
        assert!(two.headers.is_none());
        assert!(serde_json::to_value(two).unwrap().get("headers").is_none());

        // Progress: a row saved without headers inherits them from the library item…
        let saved = db.save_progress(progress_input("src::/m/1", "/c/1", None)).unwrap();
        assert!(saved.headers.is_none());
        assert_eq!(db.get_history(None).unwrap()[0].headers.as_ref(), Some(&expected));
        assert_eq!(db.get_progress_for_media("src::/m/1").unwrap()[0].headers.as_ref(), Some(&expected));

        // …a title that is not in the library keeps the headers it was saved with…
        let own = json!({ "Referer": "https://other.example/" });
        let saved = db.save_progress(progress_input("src::/m/9", "/c/1", Some(own.clone()))).unwrap();
        assert_eq!(serde_json::to_value(&saved).unwrap()["headers"], own);
        let hist = db.get_history(None).unwrap();
        let nine = hist.iter().find(|h| h.media_id == "src::/m/9").unwrap();
        assert_eq!(serde_json::to_value(nine).unwrap()["headers"], own);

        // …a later save without headers (sync pull, backup restore) does not wipe them, and
        // malformed headers never reject the save.
        db.save_progress(progress_input("src::/m/9", "/c/1", None)).unwrap();
        db.save_progress(progress_input("src::/m/9", "/c/1", Some(json!("nope")))).unwrap();
        let rows = db.get_progress_for_media("src::/m/9").unwrap();
        assert_eq!(serde_json::to_value(&rows[0]).unwrap()["headers"], own);
        assert!(serde_json::to_value(&db.get_progress_for_media("src::/m/3").unwrap()).unwrap().as_array().unwrap().is_empty());
    }

    #[test]
    fn upgrades_v1_progress_table_in_place() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("k.db");
        {
            // A database exactly as schema v1 created it: no `progress.headers` column.
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(
                "CREATE TABLE progress (
                   media_id TEXT NOT NULL, item_url TEXT NOT NULL, source_id TEXT NOT NULL,
                   type TEXT NOT NULL CHECK (type IN ('manga','anime')), media_title TEXT NOT NULL,
                   media_url TEXT NOT NULL, thumbnail_url TEXT, item_name TEXT NOT NULL,
                   item_number REAL NOT NULL DEFAULT 0, position REAL NOT NULL DEFAULT 0,
                   total REAL NOT NULL DEFAULT 0, completed INTEGER NOT NULL DEFAULT 0,
                   updated_at INTEGER NOT NULL, PRIMARY KEY (media_id, item_url));
                 INSERT INTO progress VALUES ('src::/m/1', '/c/1', 'src', 'manga', 'One', '/m/1',
                   'https://cdn.example/1.jpg', 'Ch 1', 1, 4, 10, 0, 1700000000000);
                 PRAGMA user_version = 1;",
            )
            .unwrap();
        }
        let defaults = AppSettings::defaults("x".into());
        for _ in 0..2 {
            // Twice: the upgrade must be idempotent across restarts.
            let db = Database::open(&path, defaults.clone()).unwrap();
            let hist = db.get_history(None).unwrap();
            assert_eq!(hist.len(), 1);
            assert_eq!(hist[0].thumbnail_url.as_deref(), Some("https://cdn.example/1.jpg"));
            assert_eq!(hist[0].position, 4.0);
            assert!(hist[0].headers.is_none());
            assert_eq!(db.list_external_repos().unwrap().len(), 0, "v1 databases are not re-seeded");
        }
        let db = Database::open(&path, defaults).unwrap();
        let version: i64 = db.with(|c| c.query_row("PRAGMA user_version", [], |r| r.get(0))).unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        db.save_progress(progress_input("src::/m/1", "/c/1", Some(json!({ "Referer": "https://site.example/" }))))
            .unwrap();
        assert_eq!(
            db.get_history(None).unwrap()[0].headers.as_ref().and_then(|h| h.get("Referer")).map(String::as_str),
            Some("https://site.example/")
        );
    }

    #[test]
    fn repos_and_extension_state() {
        let db = db();
        let r = db
            .add_external_repo("My Repo!", "https://example.com/index.min.json", "anime", "json")
            .unwrap();
        assert_eq!(r.id, "my-repo");
        assert!(db
            .add_external_repo("Dup", "https://example.com/index.min.json", "anime", "json")
            .is_err());
        assert!(db.add_external_repo("Bad", "ftp://x", "anime", "json").is_err());
        let r2 = db.add_external_repo("My Repo", "https://example.com/b.pb", "manga", "pb").unwrap();
        assert_eq!(r2.id, "my-repo-2");
        db.set_extension_enabled("mangadex-en", false).unwrap();
        db.set_extension_enabled("mangadex-en", true).unwrap();
        db.set_extension_enabled("other", false).unwrap();
        let st = db.get_extension_states().unwrap();
        assert_eq!(st.get("mangadex-en"), Some(&true));
        assert_eq!(st.get("other"), Some(&false));
    }
}
