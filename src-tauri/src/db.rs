//! Kaniyomi persistence layer — 100% Rust SQLite via `rusqlite` (bundled SQLite, so it builds
//! self-contained on Linux and Windows). Uses WAL journaling and a single guarded connection.
//!
//! Tables: `library`, `progress`, `external_repos`, `settings`, `extension_state`, `storage_journal`.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::{Mutex, OnceLock};

use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::Deserialize;
use serde_json::{Map, Value};

use crate::backup::{
    self, BackupFault, BackupParts, FaultItem, ParsedBackup, ParsedBackupAnime, ParsedBackupCategory, ParsedBackupChapter, ParsedBackupEpisode,
    ParsedBackupExtensionRepo, ParsedBackupHistory, ParsedBackupManga, ParsedBackupTracking, RowFault,
};
use crate::diagnostics::restore::Finding;
use crate::models::{
    headers_from_value, now_ms, validate_media_type, AppSettings, BackupRestoreSummary, CategoryEntry,
    ExternalRepoConfig, LibraryEntry, MediaItemInput, ProgressEntry, ProgressInput, ProgressPage, RestoredTracking, SkippedEntry, SourceHeaders, UnreadableProgress,
    DEFAULT_SUWAYOMI_URL, LAN_SUWAYOMI_URL, MAX_SKIPPED,
};

/// Progress from the bridge can carry its original timestamp and an explicit reset.
///
/// Without either it is someone reading or watching: that never takes the finished mark away, however
/// early they leave this time. A synced row (`updated_at`) already comes merged, so it is stored as is.
#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveProgressInput {
    #[serde(flatten)]
    pub progress: ProgressInput,
    pub updated_at: Option<i64>,
    #[serde(default)]
    pub reset: bool,
    /// A row of a copy: it joins the one that is here ([`JOIN_PROGRESS`]).
    #[serde(default)]
    pub merge: bool,
}

impl From<ProgressInput> for SaveProgressInput {
    fn from(progress: ProgressInput) -> Self {
        Self { progress, updated_at: None, reset: false, merge: false }
    }
}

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
const SCHEMA_VERSION: i64 = 4;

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

-- Durable copy of the renderer's localStorage: see journal.rs.
CREATE TABLE IF NOT EXISTS storage_journal (
  key   TEXT PRIMARY KEY,
  value TEXT,
  stamp INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_journal_stamp ON storage_journal(stamp);
"#;

/// The library row of the same title, used as a header fallback for progress rows saved
/// before `progress.headers` existed.
const LIBRARY_DATA_OF_P: &str = "(SELECT l.data FROM library l WHERE l.media_id = p.media_id) AS library_data";

pub(crate) type DbResult<T> = Result<T, String>;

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
        if version < SCHEMA_VERSION {
            let tx = conn.unchecked_transaction().map_err(sql_err)?;
            tx.execute_batch(
                "CREATE TABLE IF NOT EXISTS categories (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL,
                    media_type TEXT NOT NULL,
                    sort_order INTEGER NOT NULL DEFAULT 0,
                    hidden INTEGER NOT NULL DEFAULT 0,
                    UNIQUE(name, media_type)
                );
                INSERT OR IGNORE INTO categories (name, media_type, sort_order)
                SELECT category, type, ROW_NUMBER() OVER (PARTITION BY type ORDER BY category) - 1
                  FROM (SELECT DISTINCT category, type FROM library
                         WHERE trim(category) <> '' AND category NOT IN ('Default', 'Por defecto'));",
            )
            .map_err(sql_err)?;
            tx.pragma_update(None, "user_version", SCHEMA_VERSION)
                .map_err(sql_err)?;
            tx.commit().map_err(sql_err)?;
        }
        Ok(Self {
            conn: Mutex::new(conn),
            defaults,
        })
    }

    pub(crate) fn with<T>(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> DbResult<T> {
        let guard = self.conn.lock().unwrap_or_else(|p| p.into_inner());
        f(&guard).map_err(sql_err)
    }

    // ------------------------------------------------------------------ settings

    pub fn get_settings(&self) -> DbResult<AppSettings> {
        self.read_settings(&self.conn.lock().unwrap_or_else(|p| p.into_inner()))
    }

    fn read_settings(&self, conn: &Connection) -> DbResult<AppSettings> {
        let read = || {
            let mut stmt = conn.prepare("SELECT key, value FROM settings")?;
            let rows = stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?;
            rows.collect::<rusqlite::Result<Vec<(String, String)>>>()
        };
        let stored = read().map_err(sql_err)?;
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

    /// A bridge token only goes to the server it was saved for: changing the address of a bridge
    /// without giving its new token also deletes the old one, in the same transaction.
    pub fn update_settings(&self, patch: &Value) -> DbResult<AppSettings> {
        let Some(patch) = patch.as_object() else {
            return Err("updateSettings: patch must be an object".into());
        };
        let conn = self.conn.lock().unwrap_or_else(|p| p.into_inner());
        let tx = conn.unchecked_transaction().map_err(sql_err)?;
        let current = self.read_settings(&tx)?;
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
        let mut validated: AppSettings = serde_json::from_value(Value::Object(merged))
            .map_err(|e| format!("Invalid setting value: {e}"))?;
        let moved = {
            use crate::{aniyomi, suwayomi};
            [
                (
                    "suwayomiToken",
                    suwayomi::normalize_base_url(&current.suwayomi_url) != suwayomi::normalize_base_url(&validated.suwayomi_url),
                    &mut validated.suwayomi_token,
                ),
                (
                    "animeBridgeToken",
                    aniyomi::normalize_base_url(&current.anime_bridge_url) != aniyomi::normalize_base_url(&validated.anime_bridge_url),
                    &mut validated.anime_bridge_token,
                ),
            ]
        };
        for (key, moved, token) in moved {
            if moved && patch.get(key).map_or(true, Value::is_null) {
                token.clear();
                changes.push((key.into(), Value::String(String::new()).to_string()));
            }
        }
        for (k, v) in &changes {
            tx.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![k, v],
            )
            .map_err(sql_err)?;
        }
        tx.commit().map_err(sql_err)?;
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
        self.add_to_library_at(raw_item, category, None, None)
    }

    /// `added_at`: the date a new row is saved with, such as the one of the title it replaces in a
    /// migration; `last_updated_at`, the same for its last change. A row that already exists keeps its own, and keeps the details (cover, author,
    /// description, genres, headers…) the new item comes without, such as when the source failed.
    pub fn add_to_library_at(&self, raw_item: &Value, category: Option<&str>, added_at: Option<i64>, last_updated_at: Option<i64>) -> DbResult<LibraryEntry> {
        let item: MediaItemInput = serde_json::from_value(raw_item.clone())
            .map_err(|e| format!("addToLibrary: invalid MediaItem ({e})"))?;
        if item.id.is_empty() || item.source_id.is_empty() || item.url.is_empty() || item.title.is_empty() {
            return Err("addToLibrary: item must include id, sourceId, url and title".into());
        }
        validate_media_type(&item.media_type)?;
        let category = category.filter(|c| !c.trim().is_empty()).unwrap_or("Default");
        let now = now_ms();
        let past = |at: Option<i64>| at.filter(|at| *at > 0 && *at <= now).unwrap_or(now);
        let (added_at, last_updated_at) = (past(added_at), past(last_updated_at));
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let stored: Option<Option<String>> = tx
                .query_row("SELECT data FROM library WHERE media_id = ?1", params![item.id], |r| r.get(0))
                .optional()?;
            let data = match stored.flatten().and_then(|text| serde_json::from_str::<Value>(&text).ok()) {
                Some(old) => keep_media_details(&old, raw_item),
                None => raw_item.clone(),
            }
            .to_string();
            tx.execute(
                "INSERT INTO library (media_id, source_id, type, url, title, thumbnail_url, author, status,
                                      category, added_at, last_updated_at, data)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?12, ?13, ?11)
                 ON CONFLICT(media_id) DO UPDATE SET
                   title = excluded.title,
                   thumbnail_url = COALESCE(NULLIF(excluded.thumbnail_url, ''), library.thumbnail_url),
                   author = COALESCE(NULLIF(excluded.author, ''), library.author),
                   status = COALESCE(NULLIF(excluded.status, ''), library.status),
                   category = excluded.category,
                   last_updated_at = ?10, data = excluded.data",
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
                    data,
                    added_at,
                    last_updated_at
                ],
            )?;
            let saved = tx.query_row(
                "SELECT l.*,
                        (SELECT COUNT(*) FROM progress p WHERE p.media_id = l.media_id AND p.completed = 0) AS unread_count
                   FROM library l WHERE media_id = ?1",
                params![item.id],
                Self::row_to_library,
            )?;
            tx.commit()?;
            Ok(saved)
        })
    }

    /// Names restored backups gave the sources that have no extension here (`backup:<id>` → name).
    pub fn get_backup_source_names(&self) -> DbResult<BTreeMap<String, String>> {
        self.with(read_backup_source_names)
    }

    pub fn remove_from_library(&self, media_id: &str) -> DbResult<()> {
        self.with(|c| c.execute("DELETE FROM library WHERE media_id = ?1", params![media_id]))
            .map(|_| ())
    }

    /// Library, history and categories, all or nothing. For the library of another account.
    pub fn clear_library(&self) -> DbResult<()> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            for table in ["library", "progress", "categories"] {
                tx.execute(&format!("DELETE FROM {table}"), [])?;
            }
            tx.commit()
        })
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

    /// Most recent progress entry per media, newest first. `limit` counts only those of `media_type`:
    /// a screen that shows one type asks for it, or the other one may take every place.
    pub fn get_history(&self, limit: Option<i64>, media_type: Option<&str>) -> DbResult<Vec<ProgressEntry>> {
        if let Some(media_type) = media_type {
            validate_media_type(media_type)?;
        }
        let limit = limit.unwrap_or(50).clamp(1, 1000);
        self.with(|c| {
            let mut stmt = c.prepare(
                &format!(
                    "SELECT p.*, {LIBRARY_DATA_OF_P} FROM (
                       SELECT q.*, ROW_NUMBER() OVER (PARTITION BY q.media_id ORDER BY q.updated_at DESC, q.rowid DESC) AS rn
                         FROM progress q WHERE (?2 IS NULL OR q.type = ?2)
                     ) p WHERE p.rn = 1
                     ORDER BY p.updated_at DESC
                     LIMIT ?1"
                ),
            )?;
            let rows = stmt.query_map(params![limit, media_type], Self::row_to_progress)?;
            rows.collect()
        })
    }

    /// Every progress row, in pages: `after` is the `next` of the page before (0 for the first). A
    /// row that cannot be read is named instead of losing its page. Rows keep their rowid when they
    /// are updated, so what is read or saved meanwhile never makes the pages skip one.
    pub fn get_progress_page(&self, after: i64, limit: Option<i64>) -> DbResult<ProgressPage> {
        let limit = limit.unwrap_or(1000).clamp(1, 2000);
        self.with(|c| {
            let mut stmt = c.prepare_cached(&format!(
                "SELECT p.*, p.rowid AS row_id, {LIBRARY_DATA_OF_P} FROM progress p
                  WHERE p.rowid > ?1 ORDER BY p.rowid LIMIT ?2"
            ))?;
            let mut rows = stmt.query(params![after, limit])?;
            let mut page = ProgressPage::default();
            let (mut read, mut last) = (0, after);
            while let Some(row) = rows.next()? {
                (read, last) = (read + 1, row.get("row_id")?);
                match Self::row_to_progress(row) {
                    Ok(entry) => page.entries.push(entry),
                    Err(e) => page.unreadable.push(UnreadableProgress {
                        media_id: match row.get_ref("media_id")? {
                            rusqlite::types::ValueRef::Text(id) => String::from_utf8_lossy(id).into_owned(),
                            _ => String::new(),
                        },
                        error: format!("Database error: {e}"),
                    }),
                }
            }
            page.next = (read == limit).then_some(last);
            Ok(page)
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

    pub fn save_progress(&self, input: impl Into<SaveProgressInput>) -> DbResult<ProgressEntry> {
        let SaveProgressInput { progress: entry, updated_at, reset, merge } = input.into();
        if merge {
            let out = progress_row(entry, backup_time(updated_at.unwrap_or(0), now_ms()))?;
            return self.with(|c| {
                let tx = c.unchecked_transaction()?;
                upsert_backup_progress(&tx, &out)?;
                tx.execute("UPDATE library SET last_updated_at = MAX(last_updated_at, ?1) WHERE media_id = ?2", params![out.updated_at, out.media_id])?;
                let saved = read_progress(&tx, &out.media_id, &out.item_url)?.expect("the row was just saved");
                tx.commit()?;
                Ok(saved)
            });
        }
        let updated_at = updated_at.filter(|&time| time > 0);
        let keep_completed = updated_at.is_none() && !reset;
        let out = progress_row(entry, updated_at.unwrap_or_else(now_ms))?;
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            upsert_progress(&tx, &out, reset, keep_completed)?;
            let saved = read_progress(&tx, &out.media_id, &out.item_url)?.expect("the row was just saved");
            tx.commit()?;
            Ok(saved)
        })
    }

    /// Migration: carries one progress row to the new title, deciding and writing in one
    /// transaction (see [`may_carry`]), so a reader saving meanwhile is never overwritten.
    /// Returns the row as it now stands and whether this call wrote it.
    pub fn carry_progress(&self, entry: ProgressInput, guard: CarryGuard) -> DbResult<CarriedProgress> {
        let out = progress_row(entry, carried_at(&guard, now_ms()))?;
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let here = read_progress(&tx, &out.media_id, &out.item_url)?;
            let written = may_carry(here.as_ref(), out.completed, &guard);
            if written {
                // The decision is taken: write regardless of the clock of the row it replaces.
                upsert_progress(&tx, &out, true, false)?;
            }
            let entry = read_progress(&tx, &out.media_id, &out.item_url)?.expect("the row exists");
            tx.commit()?;
            Ok(CarriedProgress { written, entry })
        })
    }

    /// Deletes one progress row only if it is still the one saved at `updated_at`. True if deleted.
    pub fn delete_progress_if_unchanged(&self, media_id: &str, item_url: &str, updated_at: i64) -> DbResult<bool> {
        self.with(|c| {
            c.execute(
                "DELETE FROM progress WHERE media_id = ?1 AND item_url = ?2 AND updated_at = ?3",
                params![media_id, item_url, updated_at],
            )
        })
        .map(|n| n > 0)
    }

    /// The same for many rows, in one transaction. Returns how many were deleted.
    pub fn delete_progress_rows(&self, rows: &[(String, String, i64)]) -> DbResult<usize> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let mut deleted = 0;
            {
                let mut stmt = tx.prepare("DELETE FROM progress WHERE media_id = ?1 AND item_url = ?2 AND updated_at = ?3")?;
                for (media_id, item_url, updated_at) in rows {
                    deleted += stmt.execute(params![media_id, item_url, updated_at])?;
                }
            }
            tx.commit()?;
            Ok(deleted)
        })
    }

    fn row_to_category(row: &Row) -> rusqlite::Result<CategoryEntry> {
        Ok(CategoryEntry {
            id: row.get("id")?,
            name: row.get("name")?,
            media_type: row.get("media_type")?,
            sort_order: row.get("sort_order")?,
            hidden: row.get("hidden")?,
        })
    }

    fn categories(conn: &Connection, media_type: Option<&str>) -> rusqlite::Result<Vec<CategoryEntry>> {
        let mut stmt = conn.prepare(
            "SELECT * FROM categories WHERE (?1 IS NULL OR media_type = ?1)
              ORDER BY media_type, sort_order, id",
        )?;
        let rows = stmt.query_map([media_type], Self::row_to_category)?;
        rows.collect()
    }

    pub fn list_categories(&self, media_type: Option<&str>) -> DbResult<Vec<CategoryEntry>> {
        self.with(|c| Self::categories(c, media_type))
    }

    pub fn create_category(&self, name: &str, media_type: &str) -> DbResult<CategoryEntry> {
        let name = checked_category_name(name)?;
        validate_media_type(media_type)?;
        self.with(|c| {
            c.query_row(
                "INSERT INTO categories (name, media_type, sort_order)
                 VALUES (?1, ?2, COALESCE((SELECT MAX(sort_order) + 1 FROM categories WHERE media_type = ?2), 0))
                 RETURNING *",
                params![name, media_type],
                Self::row_to_category,
            )
        })
    }

    pub fn update_category(
        &self,
        id: i64,
        name: Option<&str>,
        hidden: Option<bool>,
        sort_order: Option<i64>,
    ) -> DbResult<CategoryEntry> {
        let name = name.map(checked_category_name).transpose()?;
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let old = tx.query_row("SELECT * FROM categories WHERE id = ?1", [id], Self::row_to_category)?;
            let entry = tx.query_row(
                "UPDATE categories SET name = COALESCE(?2, name), hidden = COALESCE(?3, hidden),
                                       sort_order = COALESCE(?4, sort_order) WHERE id = ?1 RETURNING *",
                params![id, name, hidden, sort_order],
                Self::row_to_category,
            )?;
            if entry.name != old.name {
                tx.execute(
                    "UPDATE library SET category = ?1 WHERE category = ?2 AND type = ?3",
                    params![entry.name, old.name, old.media_type],
                )?;
            }
            tx.commit()?;
            Ok(entry)
        })
    }

    pub fn delete_category(&self, id: i64) -> DbResult<()> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let old = tx
                .query_row(
                    "DELETE FROM categories WHERE id = ?1 RETURNING *",
                    [id],
                    Self::row_to_category,
                )
                .optional()?;
            if let Some(old) = old {
                tx.execute(
                    "UPDATE library SET category = 'Default' WHERE category = ?1 AND type = ?2",
                    params![old.name, old.media_type],
                )?;
            }
            tx.commit()
        })
    }

    pub fn reorder_categories(&self, media_type: &str, ordered_ids: &[i64]) -> DbResult<Vec<CategoryEntry>> {
        validate_media_type(media_type)?;
        let mut seen = HashSet::new();
        if ordered_ids.iter().any(|id| !seen.insert(*id)) {
            return Err("Category order contains duplicate IDs".into());
        }
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let existing = Self::categories(&tx, Some(media_type))?;
            let rest = existing.iter().map(|entry| entry.id).filter(|id| !seen.contains(id));
            for (order, id) in ordered_ids.iter().copied().chain(rest).enumerate() {
                let changed = tx.execute(
                    "UPDATE categories SET sort_order = ?1 WHERE id = ?2 AND media_type = ?3",
                    params![order as i64, id, media_type],
                )?;
                if changed == 0 {
                    return Err(rusqlite::Error::QueryReturnedNoRows);
                }
            }
            let entries = Self::categories(&tx, Some(media_type))?;
            tx.commit()?;
            Ok(entries)
        })
    }

    pub fn set_library_category(&self, media_id: &str, category: &str) -> DbResult<LibraryEntry> {
        let category = category.trim();
        let category = if is_default_category(category) {
            "Default"
        } else {
            category
        };
        self.with(|c| {
            c.query_row(
                "UPDATE library SET category = ?2 WHERE media_id = ?1
                 RETURNING *, (SELECT COUNT(*) FROM progress p WHERE p.media_id = ?1 AND p.completed = 0) AS unread_count",
                params![media_id, category],
                Self::row_to_library,
            )
        })
    }

    pub fn delete_history_entry(&self, media_id: &str, item_url: Option<&str>) -> DbResult<()> {
        self.with(|c| {
            c.execute(
                "DELETE FROM progress WHERE media_id = ?1 AND (?2 IS NULL OR item_url = ?2)",
                params![media_id, item_url],
            )?;
            Ok(())
        })
    }

    pub fn clear_history(&self, media_type: Option<&str>) -> DbResult<()> {
        if let Some(media_type) = media_type {
            validate_media_type(media_type)?;
        }
        self.with(|c| {
            c.execute("DELETE FROM progress WHERE (?1 IS NULL OR type = ?1)", [media_type])?;
            Ok(())
        })
    }

    /// Restores a backup in one transaction, leaving out what is damaged: a title is restored
    /// with its progress and its category, or stays as it was. A fault of the database or of the
    /// device undoes everything.
    pub fn restore_parsed_backup(&self, parsed: &ParsedBackup) -> DbResult<BackupRestoreSummary> {
        self.restore_backup_with(parsed, &InstalledSources::new())
    }

    /// `installed`: extensions of this device, so that a title goes straight to its own.
    pub fn restore_backup_with(&self, parsed: &ParsedBackup, installed: &InstalledSources) -> DbResult<BackupRestoreSummary> {
        self.restore_reporting(parsed, installed, true, &mut crate::diagnostics::restore::log_fault)
    }

    /// Restores what the user picked. `parsed` loses the rest, so that it cannot be written.
    pub fn restore_backup_parts(&self, parsed: &mut ParsedBackup, parts: BackupParts, installed: &InstalledSources) -> DbResult<BackupRestoreSummary> {
        parsed.keep_only(parts);
        self.restore_reporting(parsed, installed, parts.normalized().outside, &mut crate::diagnostics::restore::log_fault)
    }

    /// `outside`: also the titles that are not in the library. `report` hears of every title and row
    /// left out, and with `true` of the fault that stopped the restore.
    fn restore_reporting(&self, parsed: &ParsedBackup, installed: &InstalledSources, outside: bool, report: &mut dyn FnMut(&BackupFault, bool)) -> DbResult<BackupRestoreSummary> {
        let guard = self.conn.lock().unwrap_or_else(|p| p.into_inner());
        let tx = guard.unchecked_transaction().map_err(|e| restore_stopped(&e))?;
        let library_was_empty = !tx
            .query_row("SELECT EXISTS (SELECT 1 FROM library)", [], |r| r.get::<_, bool>(0))
            .map_err(|e| restore_stopped(&e))?;
        let mut restore = Restore {
            conn: &tx,
            installed,
            now: now_ms(),
            summary: BackupRestoreSummary {
                format: parsed.format.clone(),
                warnings: backup::describe_warnings(&parsed.warnings),
                library_was_empty,
                settings: parsed.settings.clone(),
                source_settings: parsed.source_settings.clone(),
                logins: parsed.logins.clone(),
                ..Default::default()
            },
            outside,
            unsaved_categories: 0,
            other_category: Finding::default(),
            several_categories: Finding::default(),
            other_trackers: BTreeMap::new(),
            restored_ids: HashSet::new(),
            other_bookmarks: Vec::new(),
            mapped: HashSet::new(),
            titles: Vec::new(),
            rows: Vec::new(),
            lines: 0,
            unnamed: Finding::default(),
            given_names: Vec::new(),
            restored: 0,
            report,
        };
        restore.run(parsed).map_err(|e| restore_stopped(&e))?;
        restore.describe_losses();
        let mut summary = restore.summary;
        if restore.restored == 0 && summary.skipped_titles > 0 {
            // Nothing of it is left: dropping the transaction undoes the categories too.
            return Err(match summary.skipped_titles {
                1 => "La única obra de la copia está dañada, así que no se restauró nada".into(),
                n => format!("Las {n} obras de la copia están dañadas, así que no se restauró nada"),
            });
        }
        summary.sources_mapped = restore.mapped.len();
        // Those of the library first: if they do not all fit, the others are the ones left out.
        summary.bookmarks.append(&mut restore.other_bookmarks);
        // Titles first: they are what the user misses.
        summary.skipped = restore.titles.into_iter().chain(restore.rows).take(MAX_SKIPPED).collect();
        summary.skipped_unlisted = restore.lines - summary.skipped.len();
        tx.commit().map_err(|e| restore_stopped(&e))?;
        Ok(summary)
    }

    /// A copy with what the user picked. `renderer`: what only the renderer keeps. Returns also how
    /// many bookmarks are left out, because nothing is known of their title.
    pub fn export_to_parsed_backup(&self, renderer: RendererData, parts: BackupParts) -> DbResult<(ParsedBackup, usize)> {
        let parts = parts.normalized();
        let bookmarks = if parts.bookmarks { renderer.bookmarks } else { HashMap::new() };
        let mut tracking: HashMap<String, Vec<RestoredTracking>> = HashMap::new();
        for link in renderer.tracking {
            tracking.entry(link.local_media_id.clone()).or_default().push(link);
        }
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            let mut backup = ParsedBackup {
                format: backup::FORMAT_KANIYOMI.into(),
                created_at: now_ms(),
                settings: renderer.settings,
                source_settings: renderer.source_settings,
                logins: renderer.logins.and_then(backup::Logins::new),
                ..Default::default()
            };
            let mut category_orders = HashMap::new();
            for (media_type, target) in [
                ("manga", &mut backup.manga_categories),
                ("anime", &mut backup.anime_categories),
            ] {
                let entries = Self::categories(&tx, Some(media_type))?;
                let mut used_orders = HashSet::new();
                let distinct_orders = entries.iter().all(|entry| used_orders.insert(entry.sort_order));
                for (index, category) in entries.into_iter().enumerate() {
                    // Backup references use order as an identifier, so ties need unique values.
                    let order = if distinct_orders { category.sort_order } else { index as i64 };
                    target.push(ParsedBackupCategory {
                        name: category.name.clone(),
                        order,
                        flags: i64::from(category.hidden),
                    });
                    category_orders.insert((category.media_type, category.name), order);
                }
            }

            let library = {
                let mut stmt = tx.prepare("SELECT *, NULL AS unread_count FROM library ORDER BY media_id")?;
                let rows = stmt.query_map([], Self::row_to_library)?;
                rows.collect::<rusqlite::Result<Vec<_>>>()?
            };
            let mut titles: BTreeMap<_, _> = library
                .into_iter()
                .map(|entry| (entry.media_id.clone(), (Some(entry), Vec::new())))
                .collect();
            {
                let mut stmt = tx.prepare(&format!(
                    "SELECT p.*, {LIBRARY_DATA_OF_P} FROM progress p ORDER BY p.item_number, p.item_url"
                ))?;
                for row in stmt.query_map([], Self::row_to_progress)? {
                    let row = row?;
                    titles.entry(row.media_id.clone()).or_default().1.push(row);
                }
            }
            let unknown = bookmarks.iter().filter(|(id, _)| !titles.contains_key(*id)).map(|(_, urls)| urls.len()).sum();
            let mut names = read_backup_source_names(&tx)?;
            names.extend(renderer.source_names);
            for (media_id, (library, progress)) in titles {
                if library.is_none() && !parts.outside {
                    continue;
                }
                let source = library.as_ref().map(|e| &e.source_id).or(progress.first().map(|p| &p.source_id));
                if let Some((id, name)) = source.and_then(|id| names.get_key_value(id)) {
                    backup.source_labels.insert(id.clone(), name.clone());
                }
                let more = MoreOfTitle {
                    bookmarks: bookmarks.get(&media_id).map(Vec::as_slice).unwrap_or_default(),
                    tracking: tracking.remove(&media_id).unwrap_or_default(),
                    source_name: source.and_then(|id| names.get(id)).cloned(),
                };
                export_backup_title(&mut backup, &mut category_orders, library, progress, more);
            }
            for repo in Self::repos(&tx)? {
                let list = if repo.media_type == "anime" { &mut backup.anime_extension_repos } else { &mut backup.manga_extension_repos };
                list.push(ParsedBackupExtensionRepo { url: repo.url, name: repo.name, ..Default::default() });
            }
            backup.keep_only(parts);
            tx.commit()?;
            Ok((backup, unknown))
        })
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
        self.with(Self::repos)
    }

    fn repos(c: &Connection) -> rusqlite::Result<Vec<ExternalRepoConfig>> {
        let mut stmt = c.prepare("SELECT * FROM external_repos ORDER BY added_at ASC, name ASC")?;
        let rows = stmt.query_map([], Self::row_to_repo)?;
        rows.collect()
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
        self.with(|c| free_repo_id(c, name))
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

/// Details of a saved `MediaItem` that an update without them must not erase.
const KEPT_MEDIA_DETAILS: [&str; 7] = ["thumbnailUrl", "author", "artist", "description", "genres", "status", "headers"];

/// `incoming` with every detail it lacks (missing, null, "", [] or {}) taken from `old`.
fn keep_media_details(old: &Value, incoming: &Value) -> Value {
    let empty = |v: Option<&Value>| match v {
        None | Some(Value::Null) => true,
        Some(Value::String(s)) => s.trim().is_empty(),
        Some(Value::Array(a)) => a.is_empty(),
        Some(Value::Object(o)) => o.is_empty(),
        Some(_) => false,
    };
    let mut merged = incoming.clone();
    if let Some(out) = merged.as_object_mut() {
        for key in KEPT_MEDIA_DETAILS {
            if empty(out.get(key)) && !empty(old.get(key)) {
                out.insert(key.to_string(), old[key].clone());
            }
        }
    }
    merged
}

/// What a migration knows about the progress it carries (see [`Database::carry_progress`]).
#[derive(Debug, Clone, Copy, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CarryGuard {
    /// When the migration was planned: a row of the new title changed after it is someone reading
    /// right now, and is never touched.
    pub not_after: i64,
    /// When the carried progress was saved in the old title; absent for a chapter inferred as read.
    #[serde(default)]
    pub source_updated_at: Option<i64>,
    /// Date of the row written: when the old title was read, so History keeps it. Absent, not
    /// positive or in the future: now. It plays no part in [`may_carry`]: a row dated before the
    /// plan is only ever this migration's own, never a reader's, so the guard stays sound.
    #[serde(default)]
    pub at: Option<i64>,
}

/// The `updated_at` a carried row is written with (see [`CarryGuard::at`]).
pub fn carried_at(guard: &CarryGuard, now: i64) -> i64 {
    guard.at.filter(|&at| at > 0).map_or(now, |at| at.min(now))
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CarriedProgress {
    pub written: bool,
    pub entry: ProgressEntry,
}

/// Whether migrated progress may replace `here`, the row the new title has for that chapter:
/// - no row: always;
/// - a finished row, or one changed after the plan: never;
/// - inferred progress never replaces progress of its own;
/// - otherwise a finished chapter wins, else the newer row wins.
pub fn may_carry(here: Option<&ProgressEntry>, completed: bool, guard: &CarryGuard) -> bool {
    let Some(here) = here else { return true };
    if here.completed || here.updated_at > guard.not_after {
        return false;
    }
    match guard.source_updated_at {
        None => false,
        Some(from) => completed || here.updated_at < from,
    }
}

fn progress_row(entry: ProgressInput, updated_at: i64) -> DbResult<ProgressEntry> {
    if entry.media_id.is_empty() || entry.item_url.is_empty() {
        return Err("saveProgress: mediaId and itemUrl are required".into());
    }
    validate_media_type(&entry.media_type)?;
    let finite = |v: f64| if v.is_finite() { v } else { 0.0 };
    Ok(ProgressEntry {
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
        updated_at,
        headers: entry.headers,
    })
}

fn read_progress(conn: &Connection, media_id: &str, item_url: &str) -> rusqlite::Result<Option<ProgressEntry>> {
    conn.query_row(
        "SELECT * FROM progress WHERE media_id = ?1 AND item_url = ?2",
        params![media_id, item_url],
        Database::row_to_progress,
    )
    .optional()
}

/// Saves `out` unless the row is newer (`force` skips that check); `keep_completed` never takes a
/// finished mark away. Returns whether it wrote.
fn upsert_progress(conn: &Connection, out: &ProgressEntry, force: bool, keep_completed: bool) -> rusqlite::Result<bool> {
    let headers_json = out.headers.as_ref().and_then(|h| serde_json::to_string(h).ok());
    let changed = conn.execute(
        "INSERT INTO progress (media_id, item_url, source_id, type, media_title, media_url, thumbnail_url,
                               item_name, item_number, position, total, completed, updated_at, headers)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
         ON CONFLICT(media_id, item_url) DO UPDATE SET
           source_id = excluded.source_id, type = excluded.type, media_title = excluded.media_title,
           media_url = excluded.media_url, thumbnail_url = excluded.thumbnail_url,
           item_name = excluded.item_name, item_number = excluded.item_number,
           position = excluded.position, total = excluded.total,
           completed = excluded.completed OR (?16 AND progress.completed), updated_at = excluded.updated_at,
           headers = COALESCE(excluded.headers, progress.headers)
         WHERE excluded.updated_at >= progress.updated_at OR ?15",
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
            headers_json,
            force,
            keep_completed,
        ],
    )?;
    if changed > 0 {
        // Synced progress should not move a library entry backwards.
        conn.execute(
            "UPDATE library SET last_updated_at = MAX(last_updated_at, ?1) WHERE media_id = ?2",
            params![out.updated_at, out.media_id],
        )?;
    }
    Ok(changed > 0)
}

/// An id for a repository of that name, not taken yet.
fn free_repo_id(conn: &Connection, name: &str) -> rusqlite::Result<String> {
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
    while conn.query_row("SELECT EXISTS (SELECT 1 FROM external_repos WHERE id = ?1)", [&candidate], |r| r.get(0))? {
        candidate = format!("{base}-{n}");
        n += 1;
    }
    Ok(candidate)
}

/// Joins the row of a copy with the one that is here, and never takes anything away from it: a
/// chapter finished on either side is finished, the last date stays, and of two half-read rows the
/// position of the newest one that has a position counts (on a tie, the furthest).
/// `tests/restore-progress-vectors.json` has the cases.
const JOIN_PROGRESS: &str = "
    position = CASE
      WHEN excluded.completed OR progress.completed THEN MAX(excluded.position, progress.position)
      WHEN excluded.position <= 0 THEN progress.position
      WHEN progress.position <= 0 OR excluded.updated_at > progress.updated_at THEN excluded.position
      WHEN excluded.updated_at = progress.updated_at THEN MAX(excluded.position, progress.position)
      ELSE progress.position END,
    total = CASE
      WHEN excluded.completed OR progress.completed THEN MAX(excluded.total, progress.total)
      WHEN progress.total <= 0 OR (excluded.total > 0 AND excluded.updated_at > progress.updated_at) THEN excluded.total
      ELSE progress.total END,
    completed = excluded.completed OR progress.completed,
    updated_at = MAX(excluded.updated_at, progress.updated_at),
    media_title = CASE WHEN TRIM(progress.media_title) = '' THEN excluded.media_title ELSE progress.media_title END,
    thumbnail_url = COALESCE(NULLIF(progress.thumbnail_url, ''), excluded.thumbnail_url),
    item_name = CASE WHEN TRIM(progress.item_name) = '' OR progress.item_name = progress.item_url THEN excluded.item_name ELSE progress.item_name END,
    item_number = CASE WHEN progress.item_number = 0 THEN excluded.item_number ELSE progress.item_number END,
    headers = COALESCE(progress.headers, excluded.headers)";

/// A date of a copy in milliseconds: Mihon keeps some of them in seconds. 0 when there is none; one
/// in the future counts as now, or nothing read later would ever be newer.
fn backup_time(time: i64, now: i64) -> i64 {
    match time {
        ..=0 => 0,
        1_000_000_000..10_000_000_000 => time * 1000,
        _ => time.min(now),
    }
}

pub(crate) fn is_default_category(name: &str) -> bool {
    matches!(name, "" | "Default" | "Por defecto")
}

fn checked_category_name(name: &str) -> DbResult<&str> {
    let name = name.trim();
    if is_default_category(name) {
        return Err("Choose a non-empty name other than the default category".into());
    }
    Ok(name)
}

/// A value of the backup that the database does not take. Anything else (disk full, input or
/// output, busy, corrupt, read-only…) would also fail for every other title.
fn is_data_fault(error: &rusqlite::Error) -> bool {
    use rusqlite::{Error, ErrorCode};
    match error {
        Error::SqliteFailure(e, _) => matches!(
            e.code,
            ErrorCode::ConstraintViolation | ErrorCode::TypeMismatch | ErrorCode::TooBig | ErrorCode::ParameterOutOfRange
        ),
        Error::ToSqlConversionFailure(_)
        | Error::FromSqlConversionFailure(..)
        | Error::IntegralValueOutOfRange(..)
        | Error::InvalidColumnType(..)
        | Error::Utf8Error(_)
        | Error::NulError(_) => true,
        _ => false,
    }
}

/// What the user reads when the restore was undone. The technical error is in the log.
fn restore_stopped(error: &rusqlite::Error) -> String {
    use rusqlite::ErrorCode;
    let cause = match error.sqlite_error_code() {
        Some(ErrorCode::DiskFull) => "No queda espacio en el dispositivo",
        Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => "La base de datos está ocupada. Vuelve a intentarlo dentro de un momento",
        Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase) => "La base de datos de Kaniyomi está dañada",
        Some(ErrorCode::ReadOnly | ErrorCode::PermissionDenied | ErrorCode::CannotOpen) => "No se puede escribir en la base de datos de Kaniyomi",
        Some(ErrorCode::SystemIoFailure) => "El almacenamiento del dispositivo falló",
        _ => "La base de datos falló",
    };
    format!("{cause}. No se restauró nada")
}

/// Runs `f` so that a failure inside undoes only what it did.
fn in_savepoint<T>(conn: &Connection, f: impl FnOnce() -> rusqlite::Result<T>) -> rusqlite::Result<T> {
    // Cached: there is one for each title.
    let run = |sql: &str| conn.prepare_cached(sql)?.execute([]).map(|_| ());
    run("SAVEPOINT backup_title")?;
    let result = f();
    if result.is_err() {
        if let Err(e) = run("ROLLBACK TO backup_title") {
            // SQLite already undid the whole transaction (disk full, input or output): nothing to
            // go on with. The first error says why.
            return result.and(Err(e));
        }
    }
    run("RELEASE backup_title")?;
    result
}

/// A title of a backup, manga or anime.
struct TitleToRestore<'a> {
    anime: bool,
    /// Position in the file.
    index: usize,
    source: i64,
    source_name: Option<&'a str>,
    url: &'a str,
    title: &'a str,
    thumbnail: Option<&'a str>,
    author: Option<&'a str>,
    status: i32,
    date_added: i64,
    favorite: bool,
    category: &'a str,
    /// Categories of the copy it is in.
    categories: usize,
    history: &'a [ParsedBackupHistory],
    tracking: Vec<ParsedBackupTracking>,
}

/// Sources of the extensions this device has: `(is anime, id of the Android source)` → Kaniyomi id.
pub type InstalledSources = HashMap<(bool, i64), String>;

/// A chapter or an episode. Position and total in pages or seconds.
struct ItemToRestore<'a> {
    url: &'a str,
    name: &'a str,
    number: f64,
    position: f64,
    total: f64,
    completed: bool,
    bookmark: bool,
    updated_at: i64,
}

struct Restore<'a> {
    conn: &'a Connection,
    installed: &'a InstalledSources,
    now: i64,
    summary: BackupRestoreSummary,
    /// Also the titles that are not in the library.
    outside: bool,
    unsaved_categories: usize,
    /// Titles that were in another category here, and stay in it.
    other_category: Finding,
    /// Titles in more than one: Kaniyomi keeps the first.
    several_categories: Finding,
    /// Links to trackers Kaniyomi does not have, by id.
    other_trackers: BTreeMap<i32, usize>,
    /// Those of `summary.restored_ids`.
    restored_ids: HashSet<String>,
    /// Bookmarks of titles that are not in the library.
    other_bookmarks: Vec<(String, Vec<String>)>,
    /// Sources that Kaniyomi has, among those of the titles restored.
    mapped: HashSet<(bool, i64)>,
    titles: Vec<SkippedEntry>,
    rows: Vec<SkippedEntry>,
    /// Lines for the user, also those that did not fit in the two above.
    lines: usize,
    /// Titles the copy does not name.
    unnamed: Finding,
    /// The first names given to them.
    given_names: Vec<String>,
    restored: usize,
    report: &'a mut dyn FnMut(&BackupFault, bool),
}

impl Restore<'_> {
    fn run(&mut self, parsed: &ParsedBackup) -> rusqlite::Result<()> {
        // Rows of a title that could be read; the unreadable titles go first.
        let mut rows: HashMap<(bool, usize), Vec<&BackupFault>> = HashMap::new();
        for fault in &parsed.faults {
            if fault.item.is_some() {
                rows.entry((fault.anime, fault.title_index)).or_default().push(fault);
            } else {
                self.skip_title(fault, "No se pudo leer: está dañada en la copia");
            }
        }
        let mut lost_rows = |anime: bool, index: usize| rows.remove(&(anime, index)).unwrap_or_default();

        let outside = self.outside;
        let manga_categories = self.categories("manga", &parsed.manga_categories)?;
        let anime_categories = self.categories("anime", &parsed.anime_categories)?;
        for (manga, index) in parsed.manga.iter().zip(parsed.file_positions(false)).filter(|(m, _)| outside || m.favorite) {
            let title = TitleToRestore {
                anime: false,
                index,
                source: manga.source_id,
                source_name: manga.source_name.as_deref().or_else(|| parsed.manga_sources.get(&manga.source_id).map(String::as_str)),
                url: &manga.url,
                title: &manga.title,
                thumbnail: manga.thumbnail_url.as_deref(),
                author: manga.author.as_deref(),
                status: manga.status,
                date_added: manga.date_added,
                favorite: manga.favorite,
                category: backup_category_name(&manga_categories, &manga.categories),
                categories: count_categories(&manga_categories, &manga.categories),
                history: &manga.history,
                tracking: manga.tracking.clone(),
            };
            let chapters = manga.chapters.iter().map(|chapter| ItemToRestore {
                url: &chapter.url,
                name: &chapter.name,
                number: chapter.chapter_number,
                position: chapter.last_page_read.max(0) as f64,
                total: 0.0,
                completed: chapter.read,
                bookmark: chapter.bookmark,
                updated_at: chapter.last_modified_at,
            });
            self.title(title, chapters, &lost_rows(false, index))?;
        }
        for (anime, index) in parsed.anime.iter().zip(parsed.file_positions(true)).filter(|(a, _)| outside || a.favorite) {
            let title = TitleToRestore {
                anime: true,
                index,
                source: anime.source_id,
                source_name: anime.source_name.as_deref().or_else(|| parsed.anime_sources.get(&anime.source_id).map(String::as_str)),
                url: &anime.url,
                title: &anime.title,
                thumbnail: anime.thumbnail_url.as_deref(),
                author: anime.author.as_deref(),
                status: anime.status,
                date_added: anime.date_added,
                favorite: anime.favorite,
                category: backup_category_name(&anime_categories, &anime.categories),
                categories: count_categories(&anime_categories, &anime.categories),
                history: &anime.history,
                tracking: anime.tracking.iter().map(Into::into).collect(),
            };
            let episodes = anime.episodes.iter().map(|episode| ItemToRestore {
                url: &episode.url,
                name: &episode.name,
                number: episode.episode_number,
                position: episode.last_second_seen.max(0) as f64 / 1000.0,
                total: episode.total_seconds.max(0) as f64 / 1000.0,
                completed: episode.seen,
                bookmark: episode.bookmark,
                updated_at: episode.last_modified_at,
            });
            self.title(title, episodes, &lost_rows(true, index))?;
        }
        self.repositories("manga", &parsed.manga_extension_repos)?;
        self.repositories("anime", &parsed.anime_extension_repos)?;
        remember_backup_source_names(self.conn, parsed)
    }

    /// What could not come along, said in the summary and with examples in the log.
    fn describe_losses(&mut self) {
        let say = |n: usize, one: &str, many: &str| if n == 1 { one.to_owned() } else { many.replace("{n}", &n.to_string()) };
        let warnings = &mut self.summary.warnings;
        if self.unsaved_categories > 0 {
            warnings.push(say(self.unsaved_categories, "No se pudo restaurar una categoría: sus obras están en «Por defecto»", "No se pudieron restaurar {n} categorías: sus obras están en «Por defecto»"));
        }
        let kept = self.other_category.count as usize;
        if kept > 0 {
            warnings.push(say(kept, "1 obra ya estaba en otra categoría y sigue en ella", "{n} obras ya estaban en otra categoría y siguen en ella"));
        }
        let several = self.several_categories.count as usize;
        if several > 0 {
            warnings.push(say(several, "1 obra estaba en varias categorías: se quedó con la primera", "{n} obras estaban en varias categorías: se quedaron con la primera"));
        }
        let trackers: usize = self.other_trackers.values().sum();
        if trackers > 0 {
            warnings.push(say(trackers, "1 seguimiento es de un servicio que Kaniyomi no tiene", "{n} seguimientos son de servicios que Kaniyomi no tiene"));
        }
        let unnamed = self.unnamed.count as usize;
        if unnamed > 0 {
            warnings.push(describe_unnamed(unnamed, &self.given_names));
        }
        for (event, found, message) in [
            ("restore.title_unnamed", &self.unnamed, "Obras sin nombre en la copia: llevan el final de su dirección"),
            ("restore.category_kept", &self.other_category, "Obras que ya estaban en otra categoría: siguen en ella"),
            ("restore.several_categories", &self.several_categories, "Obras en varias categorías: se quedan con la primera"),
        ] {
            crate::diagnostics::restore::log_finding(event, found, message);
        }
    }

    /// Repositories of extensions the copy has and this device does not.
    fn repositories(&mut self, media_type: &str, repos: &[ParsedBackupExtensionRepo]) -> rusqlite::Result<()> {
        for repo in repos {
            let own = self.summary.format == backup::FORMAT_KANIYOMI;
            let Some((url, format)) = repo_index_url(repo, own) else { continue };
            let here: Vec<String> = self
                .conn
                .prepare_cached("SELECT url FROM external_repos WHERE type = ?1")?
                .query_map([media_type], |r| r.get(0))?
                .collect::<rusqlite::Result<_>>()?;
            if here.iter().any(|known| same_repository(known, &url)) {
                continue;
            }
            let host = url::Url::parse(&url).ok().and_then(|u| u.host_str().map(str::to_owned)).unwrap_or_default();
            let name = [repo.name.trim(), &host].into_iter().find(|n| !n.is_empty()).unwrap_or("Repositorio").to_owned();
            let id = free_repo_id(self.conn, &name)?;
            self.summary.repos_count += self.conn.execute(
                "INSERT INTO external_repos (id, name, url, type, format, enabled, added_at) VALUES (?1, ?2, ?3, ?4, ?5, 1, ?6) ON CONFLICT DO NOTHING",
                params![id, name, url, media_type, format, self.now],
            )?;
        }
        Ok(())
    }

    /// Those that are here keep their place and stay hidden or shown; the new ones go after them.
    fn categories<'c>(&mut self, media_type: &str, categories: &'c [ParsedBackupCategory]) -> rusqlite::Result<HashMap<i64, &'c str>> {
        let last: Option<i64> = self.conn.query_row("SELECT MAX(sort_order) FROM categories WHERE media_type = ?1", [media_type], |r| r.get(0))?;
        let mut sorted: Vec<_> = categories.iter().filter(|c| !is_default_category(c.name.trim())).collect();
        sorted.sort_by_key(|c| c.order);
        let mut names = HashMap::new();
        let mut added = 0;
        for category in sorted {
            let name = category.name.trim();
            let saved = self.conn.execute(
                "INSERT INTO categories (name, media_type, sort_order, hidden) VALUES (?1, ?2, ?3, ?4)
                 ON CONFLICT(name, media_type) DO NOTHING",
                params![
                    name,
                    media_type,
                    last.map_or(category.order, |last| last.saturating_add(1 + added)),
                    self.summary.format == backup::FORMAT_KANIYOMI && category.flags & 1 != 0
                ],
            );
            match saved {
                Ok(new) => {
                    added += new as i64;
                    names.insert(category.order, name);
                    self.summary.categories_count += 1;
                }
                // Its titles go to the default one.
                Err(e) if is_data_fault(&e) => {
                    self.unsaved_categories += 1;
                    crate::diagnostics::restore::log_category(name, media_type, &e.to_string());
                }
                Err(e) => return Err(e),
            }
        }
        Ok(names)
    }

    /// `lost`: rows of this title that could not be read.
    fn title<'t>(&mut self, at: TitleToRestore<'t>, items: impl Iterator<Item = ItemToRestore<'t>>, lost: &[&BackupFault]) -> rusqlite::Result<()> {
        let unnamed = at.title.trim().is_empty() && !at.url.trim().is_empty();
        let name = if unnamed { backup::name_from_url(at.url) } else { at.title.to_owned() };
        let at = TitleToRestore { title: &name, ..at };
        let mut fault = BackupFault {
            anime: at.anime,
            title_index: at.index,
            title: at.title.to_owned(),
            source_id: Some(at.source),
            source_name: at.source_name.map(str::to_owned),
            step: "library",
            ..Default::default()
        };
        if at.url.trim().is_empty() {
            // Nothing could open it, and it would be mixed with the others of its source.
            self.skip_title(&BackupFault { error: "the title has no url".into(), ..fault }, "La copia no guarda su dirección");
            return Ok(());
        }
        let (source_id, url) = self.identity(&at)?;
        let known = !source_id.starts_with(backup::BACKUP_SOURCE_PREFIX);
        let media_type = if at.anime { "anime" } else { "manga" };
        let title = BackupTitle::new(source_id, url, media_type, at.title, at.thumbnail);
        let mut rows = Vec::new();
        let mut bookmarks = Vec::new();
        let (conn, now) = (self.conn, self.now);
        let result = in_savepoint(conn, || {
            let mut kept = None;
            if at.favorite {
                kept = title.other_category(conn, at.category)?;
                title.restore_library(conn, at.author, at.status, backup_time(at.date_added, now), at.category)?;
            }
            fault.step = "progress";
            // Also those of chapters that were never opened, or whose row the database refuses.
            let items = items.inspect(|item| {
                if item.bookmark && !item.url.is_empty() {
                    bookmarks.push(absolute_backup_url(&title.source_id, item.url));
                }
            });
            Ok((title.restore_progress(conn, items, at.history, now, &mut rows)?, kept))
        });
        let (count, kept) = match result {
            Ok(done) => done,
            Err(e) => {
                fault.error = e.to_string();
                if is_data_fault(&e) {
                    self.skip_title(&fault, "Tiene datos que no son válidos");
                    return Ok(());
                }
                (self.report)(&fault, true);
                return Err(e);
            }
        };
        self.restored += 1;
        self.summary.progress_count += count;
        match (at.favorite, at.anime) {
            (true, true) => self.summary.anime_count += 1,
            (true, false) => self.summary.manga_count += 1,
            _ => {}
        }
        if known {
            self.mapped.insert((at.anime, at.source));
        }
        let sample = |reason: String| serde_json::json!({ "media.title": at.title, "media.id": title.media_id, "reason": reason });
        // One that is already here keeps its name.
        if unnamed && (!at.favorite || title.name_in_library(conn)? == name) {
            self.unnamed.add(|| sample("sin nombre en la copia".into()));
            if self.given_names.len() < NAMES_SAID {
                self.given_names.push(name.clone());
            }
        }
        if let Some(kept) = kept {
            self.other_category.add(|| sample(format!("«{kept}» aquí, «{}» en la copia", at.category)));
        }
        if at.favorite && at.categories > 1 {
            self.several_categories.add(|| sample(format!("en {} categorías", at.categories)));
        }
        for tracking in &at.tracking {
            match restored_tracking(&title, tracking) {
                Some(link) => self.summary.tracking.push(link),
                None if matches!(tracking.sync_id, TRACKER_MAL | TRACKER_ANILIST) => {}
                None => *self.other_trackers.entry(tracking.sync_id).or_default() += 1,
            }
        }
        if !bookmarks.is_empty() {
            let list = if at.favorite { &mut self.summary.bookmarks } else { &mut self.other_bookmarks };
            list.push((title.media_id.clone(), bookmarks));
        }
        if (at.favorite || count > 0) && self.restored_ids.insert(title.media_id.clone()) {
            self.summary.restored_ids.push(title.media_id.clone());
        }
        let mut skipped = Vec::new();
        for lost in lost {
            (self.report)(lost, false);
            skipped.push(lost.step);
        }
        for row in rows {
            (self.report)(&BackupFault { step: row.step, item: Some(row.item), error: row.error, ..fault.clone() }, false);
            skipped.push(row.step);
        }
        if !skipped.is_empty() {
            self.summary.skipped_items += skipped.len();
            self.summary.skipped_chapters += skipped.iter().filter(|step| matches!(**step, "chapter" | "episode")).count();
            self.lines += 1;
            if self.rows.len() < MAX_SKIPPED {
                self.rows.push(skipped_entry(&fault, describe_rows(&skipped)));
            }
        }
        Ok(())
    }

    /// Source and address the title is saved with. One that Kaniyomi does not have by itself goes to
    /// the extension of this device, unless an earlier copy left it as `backup:<id>` and the
    /// extension does not have it yet: two entries of the same title would split its progress.
    fn identity(&self, at: &TitleToRestore) -> rusqlite::Result<(String, String)> {
        let (source_id, url) = backup_identity(at.source, at.source_name, at.url, at.anime);
        let installed = self.installed.get(&(at.anime, at.source)).filter(|_| source_id.starts_with(backup::BACKUP_SOURCE_PREFIX));
        let Some(installed) = installed else { return Ok((source_id, url)) };
        let here = |source: &str| -> rusqlite::Result<bool> {
            self.conn
                .prepare_cached("SELECT EXISTS (SELECT 1 FROM library WHERE media_id = ?1) OR EXISTS (SELECT 1 FROM progress WHERE media_id = ?1)")?
                .query_row([format!("{source}::{url}")], |r| r.get(0))
        };
        let source_id = if here(&source_id)? && !here(installed)? { source_id } else { installed.clone() };
        Ok((source_id, url))
    }

    fn skip_title(&mut self, fault: &BackupFault, reason: &str) {
        (self.report)(fault, false);
        self.summary.skipped_titles += 1;
        self.lines += 1;
        if self.titles.len() < MAX_SKIPPED {
            self.titles.push(skipped_entry(fault, reason.into()));
        }
    }
}

fn skipped_entry(fault: &BackupFault, reason: String) -> SkippedEntry {
    let title = fault.title.trim();
    SkippedEntry {
        title: if title.is_empty() { "Sin título".into() } else { title.into() },
        source: fault.source_name.as_deref().unwrap_or_default().trim().into(),
        reason,
    }
}

/// «2 capítulos y 1 entrada del historial con datos dañados»
fn describe_rows(steps: &[&str]) -> String {
    let kinds = [("chapter", "capítulo", "capítulos"), ("episode", "episodio", "episodios"), ("history", "entrada del historial", "entradas del historial"), ("tracking", "seguimiento", "seguimientos")];
    let parts: Vec<String> = kinds
        .iter()
        .filter_map(|(step, one, many)| match steps.iter().filter(|s| *s == step).count() {
            0 => None,
            1 => Some(format!("1 {one}")),
            n => Some(format!("{n} {many}")),
        })
        .collect();
    let list = match parts.split_last() {
        Some((last, rest)) if !rest.is_empty() => format!("{} y {last}", rest.join(", ")),
        _ => parts.join(""),
    };
    format!("{list} con datos dañados")
}

/// Names said in the notice; the log has more.
const NAMES_SAID: usize = 5;

/// The renderer says the same of the `.json` copies (`describeUnnamed`).
fn describe_unnamed(count: usize, names: &[String]) -> String {
    let quoted: Vec<String> = names.iter().map(|name| format!("«{name}»")).collect();
    if count == 1 {
        return format!("1 obra no tenía nombre en la copia. Ahora se llama {}", quoted.join(""));
    }
    let list = match quoted.split_last() {
        _ if count > names.len() => format!("{} y {} más", quoted.join(", "), count - names.len()),
        Some((last, rest)) if !rest.is_empty() => format!("{} y {last}", rest.join(", ")),
        _ => quoted.join(""),
    };
    format!("{count} obras no tenían nombre en la copia. Ahora se llaman: {list}")
}

fn count_categories(names: &HashMap<i64, &str>, orders: &[i64]) -> usize {
    orders.iter().filter_map(|order| names.get(order)).collect::<HashSet<_>>().len()
}

pub(crate) const TRACKER_MAL: i32 = 1;
pub(crate) const TRACKER_ANILIST: i32 = 2;

/// The inverse of [`restored_tracking`], so that the other apps understand it too.
fn exported_tracking(link: &RestoredTracking) -> Option<ParsedBackupTracking> {
    let sync_id = match link.provider.as_str() {
        "mal" => TRACKER_MAL,
        "anilist" => TRACKER_ANILIST,
        _ => return None,
    };
    let anime = link.media_type == "anime";
    let status = match link.status.as_deref() {
        Some("CURRENT") if anime => 11,
        Some("CURRENT") => 1,
        Some("COMPLETED") => 2,
        Some("PAUSED") => 3,
        Some("DROPPED") => 4,
        Some("PLANNING") => (if sync_id == TRACKER_MAL { 6 } else { 5 }) + if anime { 10 } else { 0 },
        _ => 0,
    };
    let site = if sync_id == TRACKER_MAL { "https://myanimelist.net" } else { "https://anilist.co" };
    Some(ParsedBackupTracking {
        sync_id,
        media_id: link.remote_id,
        tracking_url: format!("{site}/{}/{}", link.media_type, link.remote_id),
        title: link.title.clone(),
        last_chapter_read: link.last_progress,
        total_chapters: link.total_count.unwrap_or(0),
        score: link.score.unwrap_or(0.0) * if sync_id == TRACKER_ANILIST { 10.0 } else { 1.0 },
        status,
        ..Default::default()
    })
    .filter(|t| t.media_id > 0)
}

/// The link of a copy as the app keeps it; none for the trackers it does not have, or without the
/// id of the title there.
pub(crate) fn restored_tracking(title: &BackupTitle, t: &ParsedBackupTracking) -> Option<RestoredTracking> {
    let provider = match t.sync_id {
        TRACKER_MAL => "mal",
        TRACKER_ANILIST => "anilist",
        _ => return None,
    };
    if t.media_id <= 0 {
        return None;
    }
    // Codes of Mihon for chapters, and of Aniyomi for episodes.
    let status = match (t.sync_id, t.status) {
        (_, 1 | 11) | (TRACKER_MAL, 7 | 17) | (TRACKER_ANILIST, 6 | 16) => Some("CURRENT"),
        (_, 2) => Some("COMPLETED"),
        (_, 3) => Some("PAUSED"),
        (_, 4) => Some("DROPPED"),
        (TRACKER_MAL, 6 | 16) | (TRACKER_ANILIST, 5 | 15) => Some("PLANNING"),
        _ => None,
    };
    Some(RestoredTracking {
        local_media_id: title.media_id.clone(),
        provider: provider.into(),
        remote_id: t.media_id,
        media_type: title.media_type.into(),
        title: t.title.clone(),
        total_count: Some(t.total_chapters).filter(|n| *n > 0),
        last_progress: t.last_chapter_read.max(0.0).floor(),
        status: status.map(Into::into),
        // Mihon keeps those of AniList out of 100.
        score: Some(if t.sync_id == TRACKER_ANILIST { t.score / 10.0 } else { t.score }).filter(|s| *s > 0.0),
    })
}

/// Whether two addresses are of one repository, whichever of its usual indexes each one is. Any other file of a folder
/// (`manga-a.json`, `manga-b.json`) is a repository of its own.
fn same_repository(a: &str, b: &str) -> bool {
    let split = |url: &str| {
        let url = url.to_ascii_lowercase();
        let (folder, file) = url.rsplit_once('/').unwrap_or(("", &url));
        let usual = matches!(file, "index.min.json" | "index.json" | "repo.json" | "index.pb" | "index.pb.gz");
        (folder.to_owned(), if usual { String::new() } else { file.to_owned() })
    };
    split(a) == split(b)
}

/// Address of the index of a repository of extensions, and its format. Mihon keeps its folder; a copy of
/// Kaniyomi (`own`) keeps the very address, whatever its name.
pub(crate) fn repo_index_url(repo: &ParsedBackupExtensionRepo, own: bool) -> Option<(String, &'static str)> {
    let url = repo.extension_list_url.as_deref().filter(|u| !u.trim().is_empty()).unwrap_or(&repo.url).trim();
    let parsed = url::Url::parse(url).ok().filter(|u| matches!(u.scheme(), "http" | "https"))?;
    let path = parsed.path().to_ascii_lowercase();
    if own || [".json", ".pb", ".pb.gz"].iter().any(|end| path.ends_with(end)) {
        return Some((url.into(), crate::repo_parsers::guess_repo_format(url)));
    }
    Some((format!("{}/index.min.json", url.trim_end_matches('/')), "json"))
}

fn backup_category_name<'a>(names: &HashMap<i64, &'a str>, orders: &[i64]) -> &'a str {
    orders
        .iter()
        .find_map(|order| names.get(order).copied())
        .unwrap_or("Default")
}

/// Settings row (outside [`AppSettings`]) with the names backups gave the sources Kaniyomi has
/// no extension for: `{"backup:<id>": "<name>"}`.
const BACKUP_SOURCE_NAMES_KEY: &str = "backupSourceNames";

/// Keeps the name of every `backup:<id>` source of `parsed`, so they are not shown as bare numbers.
fn remember_backup_source_names(conn: &Connection, parsed: &ParsedBackup) -> rusqlite::Result<()> {
    let mut found = BTreeMap::new();
    let mut add = |id: i64, own: Option<&str>, sources: &BTreeMap<i64, String>, anime: bool| {
        let name = own.or_else(|| sources.get(&id).map(String::as_str)).map(str::trim).filter(|n| !n.is_empty());
        let source_id = backup::map_source_id_to_kaniyomi(id, name, anime);
        if let (Some(name), true) = (name, source_id.starts_with(backup::BACKUP_SOURCE_PREFIX)) {
            found.insert(source_id, name.to_owned());
        }
    };
    for manga in &parsed.manga {
        add(manga.source_id, manga.source_name.as_deref(), &parsed.manga_sources, false);
    }
    for anime in &parsed.anime {
        add(anime.source_id, anime.source_name.as_deref(), &parsed.anime_sources, true);
    }
    if found.is_empty() {
        return Ok(());
    }
    let mut names = read_backup_source_names(conn)?;
    names.extend(found);
    conn.execute(
        "INSERT INTO settings (key, value) VALUES (?1, ?2)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![BACKUP_SOURCE_NAMES_KEY, serde_json::to_string(&names).unwrap_or_else(|_| "{}".into())],
    )?;
    Ok(())
}

fn read_backup_source_names(conn: &Connection) -> rusqlite::Result<BTreeMap<String, String>> {
    let raw: Option<String> = conn
        .query_row("SELECT value FROM settings WHERE key = ?1", params![BACKUP_SOURCE_NAMES_KEY], |r| r.get(0))
        .optional()?;
    Ok(raw.and_then(|raw| serde_json::from_str(&raw).ok()).unwrap_or_default())
}

pub(crate) fn backup_identity(
    id: i64,
    name: Option<&str>,
    url: &str,
    anime: bool,
) -> (String, String) {
    let source_id = backup::map_source_id_to_kaniyomi(id, name, anime);
    let source_id = if source_id.starts_with("kaniyomi:suwayomi:") {
        source_id.trim_start_matches("kaniyomi:").to_owned()
    } else {
        source_id
    };
    let url = absolute_backup_url(&source_id, url);
    (source_id, url)
}

fn absolute_backup_url(source_id: &str, raw: &str) -> String {
    if raw.is_empty() {
        return String::new();
    }
    let base = match source_id {
        "mangadex-en" | "mangadex-es" => "https://mangadex.org",
        "mangaplus-en" | "mangaplus-es" => "https://mangaplus.shueisha.co.jp",
        "webtoon-en" => "https://www.webtoons.com",
        "mangapill-en" => "https://mangapill.com",
        "mangakatana-en" => "https://mangakatana.com",
        "manhwaweb-es" => "https://manhwaweb.com",
        "animeav1-es" => "https://animeav1.com",
        "jkanime-es" => "https://jkanime.net",
        "tioanime-es" => "https://tioanime.com",
        "miruro-en" => "https://miruro.cx",
        "animeheaven-en" => "https://animeheaven.me",
        _ => return raw.into(),
    };
    let Some(mut resolved) = url::Url::parse(base).ok().and_then(|base| base.join(raw).ok()) else {
        return raw.into();
    };
    if source_id.starts_with("mangadex-") && resolved.host_str() == Some("mangadex.org") {
        if let Some(id) = resolved.path().strip_prefix("/manga/") {
            resolved.set_path(&format!("/title/{id}"));
        }
    }
    if source_id.starts_with("mangaplus-") && resolved.host_str() == Some("mangaplus.shueisha.co.jp") {
        if let Some(path) = resolved.fragment().filter(|path| {
            path.starts_with("/titles/") || path.starts_with("/viewer/")
        }).map(str::to_owned) {
            resolved.set_path(&path);
            resolved.set_fragment(None);
        }
    }
    resolved.into()
}

pub(crate) struct BackupTitle<'a> {
    source_id: String,
    url: String,
    media_id: String,
    media_type: &'a str,
    title: &'a str,
    thumbnail: Option<&'a str>,
}

impl<'a> BackupTitle<'a> {
    pub(crate) fn new(source_id: String, url: String, media_type: &'a str, title: &'a str, thumbnail: Option<&'a str>) -> Self {
        let media_id = format!("{source_id}::{url}");
        Self {
            source_id,
            url,
            media_id,
            media_type,
            title,
            thumbnail,
        }
    }

    /// The category it is in here, when it is another one than that of the copy.
    fn other_category(&self, conn: &Connection, category: &str) -> rusqlite::Result<Option<String>> {
        let here: Option<String> = conn
            .prepare_cached("SELECT category FROM library WHERE media_id = ?1")?
            .query_row([&self.media_id], |r| r.get(0))
            .optional()?;
        Ok(here.filter(|here| !is_default_category(here) && !is_default_category(category) && here != category))
    }

    /// Fills in what a title that is here lacks; it never changes what it has.
    fn restore_library(
        &self,
        conn: &Connection,
        author: Option<&str>,
        status: i32,
        date_added: i64,
        category: &str,
    ) -> rusqlite::Result<()> {
        conn.prepare_cached(
            "INSERT INTO library (media_id, source_id, type, url, title, thumbnail_url, author, status,
                                  category, added_at, last_updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)
             ON CONFLICT(media_id) DO UPDATE SET
               title = CASE WHEN TRIM(library.title) = '' THEN excluded.title ELSE library.title END,
               thumbnail_url = COALESCE(NULLIF(library.thumbnail_url, ''), excluded.thumbnail_url),
               author = COALESCE(NULLIF(library.author, ''), excluded.author),
               status = CASE WHEN COALESCE(library.status, '') IN ('', 'UNKNOWN') THEN excluded.status ELSE library.status END,
               category = CASE WHEN library.category IN ('', 'Default', 'Por defecto') THEN excluded.category ELSE library.category END,
               last_updated_at = MAX(library.last_updated_at, excluded.last_updated_at)",
        )?
        .execute(params![
                self.media_id,
                self.source_id,
                self.media_type,
                self.url,
                self.title,
                self.thumbnail,
                author,
                backup::map_status(status),
                category,
                date_added
        ])?;
        Ok(())
    }

    /// The one it has now, whoever gave it.
    fn name_in_library(&self, conn: &Connection) -> rusqlite::Result<String> {
        conn.prepare_cached("SELECT title FROM library WHERE media_id = ?1")?.query_row([&self.media_id], |r| r.get(0))
    }

    fn progress(&self) -> ProgressEntry {
        ProgressEntry {
            media_id: self.media_id.clone(),
            source_id: self.source_id.clone(),
            media_type: self.media_type.into(),
            media_title: self.title.into(),
            media_url: self.url.clone(),
            thumbnail_url: self.thumbnail.map(str::to_owned),
            item_url: String::new(),
            item_name: String::new(),
            item_number: 0.0,
            position: 0.0,
            total: 0.0,
            completed: false,
            updated_at: 0,
            headers: None,
        }
    }

    /// Rows with values the database refuses go to `faults`, and the title goes on without them.
    fn restore_progress<'i>(
        &self,
        conn: &Connection,
        items: impl Iterator<Item = ItemToRestore<'i>>,
        history: &[ParsedBackupHistory],
        now: i64,
        faults: &mut Vec<RowFault>,
    ) -> rusqlite::Result<usize> {
        let row_step = if self.media_type == "anime" { "episode" } else { "chapter" };
        let mut history_by_url: BTreeMap<String, (i64, usize)> = BTreeMap::new();
        for (index, entry) in history.iter().enumerate() {
            let url = absolute_backup_url(&self.source_id, &entry.url);
            let last_read = backup_time(entry.last_read, now);
            history_by_url
                .entry(url)
                .and_modify(|(time, _)| *time = (*time).max(last_read))
                .or_insert((last_read, index));
        }
        let mut count = 0;
        // A refused row leaves the statement undone and the savepoint as it was.
        let mut save = |step: &'static str, index: usize, name: &str, result: rusqlite::Result<()>| match result {
            Ok(()) => {
                count += 1;
                Ok(())
            }
            Err(e) if is_data_fault(&e) => {
                faults.push(RowFault { step, item: FaultItem { index, name: name.into() }, error: e.to_string() });
                Ok(())
            }
            Err(e) => Err(e),
        };
        for (index, item) in items.enumerate() {
            let item_url = absolute_backup_url(&self.source_id, item.url);
            let last_read = if item_url.is_empty() { None } else { history_by_url.remove(&item_url).map(|(time, _)| time) };
            if item_url.is_empty() || (!item.completed && item.position == 0.0 && item.total == 0.0 && last_read.is_none()) {
                continue;
            }
            let row = ProgressEntry {
                item_url,
                item_name: item.name.into(),
                item_number: item.number,
                position: item.position,
                total: item.total,
                completed: item.completed,
                updated_at: last_read.filter(|time| *time > 0).unwrap_or(backup_time(item.updated_at, now)),
                ..self.progress()
            };
            save(row_step, index, item.name, upsert_backup_progress(conn, &row))?;
        }
        for (item_url, (updated_at, index)) in history_by_url {
            if item_url.is_empty() {
                continue;
            }
            // History can reference a chapter absent from the backup. Keep any existing progress.
            let saved = conn
                .prepare_cached("UPDATE progress SET updated_at = MAX(updated_at, ?3) WHERE media_id = ?1 AND item_url = ?2")
                .and_then(|mut stmt| stmt.execute(params![self.media_id, item_url, updated_at]))
                .and_then(|updated| match updated {
                    0 => upsert_backup_progress(
                        conn,
                        &ProgressEntry { item_name: item_url.clone(), item_url: item_url.clone(), updated_at, ..self.progress() },
                    ),
                    _ => Ok(()),
                });
            save("history", index, &item_url, saved)?;
        }
        conn.prepare_cached(
            "UPDATE library SET last_updated_at = MAX(last_updated_at, COALESCE(
                 (SELECT MAX(updated_at) FROM progress WHERE media_id = ?1), last_updated_at))
             WHERE media_id = ?1",
        )?
        .execute([&self.media_id])?;
        Ok(count)
    }
}

fn upsert_backup_progress(conn: &Connection, item: &ProgressEntry) -> rusqlite::Result<()> {
    static SQL: OnceLock<String> = OnceLock::new();
    let sql = SQL.get_or_init(|| {
        format!(
            "INSERT INTO progress (media_id, item_url, source_id, type, media_title, media_url,
                                   thumbnail_url, item_name, item_number, position, total, completed, updated_at, headers)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
             ON CONFLICT(media_id, item_url) DO UPDATE SET {JOIN_PROGRESS}"
        )
    });
    let headers = item.headers.as_ref().and_then(|h| serde_json::to_string(h).ok());
    conn.prepare_cached(sql)?
        .execute(params![item.media_id, item.item_url, item.source_id, item.media_type, item.media_title, item.media_url, item.thumbnail_url,
                         item.item_name, item.item_number, item.position, item.total, item.completed, item.updated_at, headers])?;
    Ok(())
}

/// What only the renderer keeps of what goes in a copy.
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RendererData {
    /// Bookmarked chapters by media id.
    pub bookmarks: HashMap<String, Vec<String>>,
    pub tracking: Vec<RestoredTracking>,
    pub settings: Option<Value>,
    pub source_settings: Option<Value>,
    pub logins: Option<Value>,
    /// Names of the sources by id, to say them where they are not installed.
    pub source_names: BTreeMap<String, String>,
}

/// What a title has apart from its rows in the database.
struct MoreOfTitle<'a> {
    bookmarks: &'a [String],
    tracking: Vec<RestoredTracking>,
    source_name: Option<String>,
}

fn export_backup_title(
    backup: &mut ParsedBackup,
    category_orders: &mut HashMap<(String, String), i64>,
    library: Option<LibraryEntry>,
    progress: Vec<ProgressEntry>,
    more: MoreOfTitle<'_>,
) {
    let bookmarks = more.bookmarks;
    let tracking = more.tracking.iter().filter_map(exported_tracking);
    // Bookmarked and never opened: there is no more than the address.
    let mut unopened: Vec<&String> = bookmarks.iter().filter(|url| !progress.iter().any(|p| p.item_url == **url)).collect();
    unopened.sort();
    unopened.dedup();
    let marked: HashSet<&String> = bookmarks.iter().collect();
    let (source, media_type, url, title, thumbnail) = match (library.as_ref(), progress.first()) {
        (Some(entry), _) => (
            &entry.source_id,
            &entry.media_type,
            &entry.url,
            &entry.title,
            &entry.thumbnail_url,
        ),
        (None, Some(entry)) => (
            &entry.source_id,
            &entry.media_type,
            &entry.media_url,
            &entry.media_title,
            &entry.thumbnail_url,
        ),
        (None, None) => return,
    };
    // Suwayomi URLs are numeric bridge IDs. Keep the origin distinct from a direct
    // Android source ID, even when the bridge serves that same Android extension.
    let (source_id, source_name) = if source.starts_with("suwayomi:") {
        backup::map_kaniyomi_to_source(&format!("kaniyomi:{source}"))
    } else {
        backup::map_kaniyomi_to_source(source)
    };
    // One that came in another copy: its number says nothing, but that copy named it.
    let source_name = source_name.or_else(|| more.source_name.filter(|_| source.starts_with(backup::BACKUP_SOURCE_PREFIX)));
    let history = progress
        .iter()
        .map(|entry| ParsedBackupHistory {
            url: entry.item_url.clone(),
            last_read: entry.updated_at,
            read_duration: 0,
        })
        .collect();
    let mut categories = Vec::new();
    if let Some(entry) = library.as_ref().filter(|entry| !is_default_category(&entry.category)) {
        let target = if media_type == "anime" {
            &mut backup.anime_categories
        } else {
            &mut backup.manga_categories
        };
        let order = category_orders
            .entry((media_type.clone(), entry.category.clone()))
            .or_insert_with(|| {
                let mut order = target.last().map_or(0, |category| category.order.saturating_add(1));
                while target.iter().any(|category| category.order == order) {
                    order = order.wrapping_add(1);
                }
                target.push(ParsedBackupCategory {
                    name: entry.category.clone(),
                    order,
                    flags: 0,
                });
                order
            });
        categories.push(*order);
    }
    let author = library.as_ref().and_then(|entry| entry.author.clone());
    let status = library
        .as_ref()
        .and_then(|entry| entry.status.as_deref())
        .map_or(0, backup::map_status_to_code);
    let date_added = library.as_ref().map_or(0, |entry| entry.added_at);
    if media_type == "anime" {
        if let Some(name) = &source_name {
            backup.anime_sources.insert(source_id, name.clone());
        }
        backup.anime.push(ParsedBackupAnime {
            source_id,
            source_name,
            url: url.clone(),
            title: title.clone(),
            author,
            status,
            thumbnail_url: thumbnail.clone(),
            date_added,
            categories,
            history,
            tracking: tracking.map(Into::into).collect(),
            favorite: library.is_some(),
            episodes: progress
                .iter()
                .map(|entry| ParsedBackupEpisode {
                    url: entry.item_url.clone(),
                    name: entry.item_name.clone(),
                    seen: entry.completed,
                    last_second_seen: (entry.position * 1000.0).round() as i64,
                    total_seconds: (entry.total * 1000.0).round() as i64,
                    episode_number: entry.item_number,
                    last_modified_at: entry.updated_at,
                    bookmark: marked.contains(&entry.item_url),
                    ..Default::default()
                })
                .chain(unopened.iter().map(|url| ParsedBackupEpisode {
                    url: (*url).clone(),
                    name: (*url).clone(),
                    bookmark: true,
                    episode_number: -1.0,
                    ..Default::default()
                }))
                .collect(),
            ..Default::default()
        });
    } else {
        if let Some(name) = &source_name {
            backup.manga_sources.insert(source_id, name.clone());
        }
        backup.manga.push(ParsedBackupManga {
            source_id,
            source_name,
            url: url.clone(),
            title: title.clone(),
            author,
            status,
            thumbnail_url: thumbnail.clone(),
            date_added,
            categories,
            history,
            tracking: tracking.collect(),
            favorite: library.is_some(),
            chapters: progress
                .iter()
                .map(|entry| ParsedBackupChapter {
                    url: entry.item_url.clone(),
                    name: entry.item_name.clone(),
                    read: entry.completed,
                    last_page_read: entry.position as i64,
                    chapter_number: entry.item_number,
                    last_modified_at: entry.updated_at,
                    bookmark: marked.contains(&entry.item_url),
                    ..Default::default()
                })
                .chain(unopened.iter().map(|url| ParsedBackupChapter {
                    url: (*url).clone(),
                    name: (*url).clone(),
                    bookmark: true,
                    chapter_number: -1.0,
                    ..Default::default()
                }))
                .collect(),
            ..Default::default()
        });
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
    fn a_migrated_title_keeps_the_date_it_was_added() {
        let db = db();
        let item = json!({ "id": "s::/a", "sourceId": "s", "type": "manga", "url": "/a", "title": "A" });
        let saved = db.add_to_library_at(&item, None, Some(1_000), Some(2_000)).unwrap();
        assert_eq!((saved.added_at, saved.last_updated_at), (1_000, 2_000));
        // An existing row keeps its own date; a date in the future is ignored.
        assert_eq!(db.add_to_library_at(&item, None, Some(5), None).unwrap().added_at, 1_000);
        let other = json!({ "id": "s::/b", "sourceId": "s", "type": "manga", "url": "/b", "title": "B" });
        assert!(db.add_to_library_at(&other, None, Some(i64::MAX), Some(i64::MAX)).unwrap().added_at < i64::MAX);
    }

    #[test]
    fn clearing_the_library_leaves_nothing_of_the_other_account() {
        let db = db();
        db.create_category("Leyendo", "manga").unwrap();
        let item = json!({ "id": "s::/1", "sourceId": "s", "type": "manga", "url": "/1", "title": "Uno" });
        db.add_to_library(&item, Some("Leyendo")).unwrap();
        db.with(|c| c.execute("INSERT INTO progress (media_id, source_id, type, media_title, media_url, item_url, item_name, item_number, position, total, completed, updated_at) VALUES ('s::/1','s','manga','Uno','/1','/c/1','1',1,1,2,0,5)", [])).unwrap();
        db.clear_library().unwrap();
        assert!(db.get_library().unwrap().is_empty());
        assert!(db.get_history(None, None).unwrap().is_empty());
        assert!(db.list_categories(None).unwrap().is_empty());
    }

    #[test]
    fn an_existing_title_keeps_its_details_when_the_update_lacks_them() {
        let db = db();
        let full = json!({
            "id": "s::/a", "sourceId": "s", "type": "manga", "url": "/a", "title": "A",
            "thumbnailUrl": "https://img/a.jpg", "author": "Autor", "description": "Sinopsis",
            "genres": ["Acción"], "status": "ongoing", "headers": { "Referer": "https://s/" }
        });
        db.add_to_library_at(&full, None, None, None).unwrap();
        // The source failed: only what the search gave.
        let bare = json!({
            "id": "s::/a", "sourceId": "s", "type": "manga", "url": "/a", "title": "A (nuevo)",
            "thumbnailUrl": "", "author": null, "genres": [], "headers": {}
        });
        let saved = db.add_to_library_at(&bare, Some("Leyendo"), None, None).unwrap();
        assert_eq!(saved.title, "A (nuevo)");
        assert_eq!(saved.category, "Leyendo");
        assert_eq!(saved.thumbnail_url.as_deref(), Some("https://img/a.jpg"));
        assert_eq!(saved.author.as_deref(), Some("Autor"));
        assert_eq!(saved.status.as_deref(), Some("ongoing"));
        assert_eq!(saved.headers.as_ref().and_then(|h| h.get("Referer")).map(String::as_str), Some("https://s/"));
        let data: Value = db.with(|c| c.query_row("SELECT data FROM library WHERE media_id = 's::/a'", [], |r| r.get::<_, String>(0))).map(|t| serde_json::from_str(&t).unwrap()).unwrap();
        assert_eq!(data["description"], "Sinopsis");
        assert_eq!(data["genres"], json!(["Acción"]));
        assert_eq!(data["title"], "A (nuevo)");
        // New details still replace the old ones.
        let newer = json!({ "id": "s::/a", "sourceId": "s", "type": "manga", "url": "/a", "title": "A", "author": "Otro" });
        assert_eq!(db.add_to_library_at(&newer, None, None, None).unwrap().author.as_deref(), Some("Otro"));
    }

    #[test]
    fn restored_backups_name_the_sources_kaniyomi_lacks() {
        let db = db();
        let mut parsed = ParsedBackup::default();
        parsed.manga_sources.insert(1203917935, "Lector Manga".into());
        parsed.manga.push(ParsedBackupManga { source_id: 1203917935, url: "/x".into(), title: "X".into(), favorite: true, ..Default::default() });
        parsed.manga.push(ParsedBackupManga { source_id: 77, url: "/y".into(), title: "Y".into(), favorite: true, source_name: Some("TuMangaOnline".into()), ..Default::default() });
        // Known sources are mapped to an extension, so they need no name.
        parsed.manga.push(ParsedBackupManga { source_id: 2499283573021220255, url: "/title/z".into(), title: "Z".into(), favorite: true, ..Default::default() });
        db.restore_parsed_backup(&parsed).unwrap();
        let names = db.get_backup_source_names().unwrap();
        assert_eq!(names.len(), 2);
        assert_eq!(names["backup:1203917935"], "Lector Manga");
        assert_eq!(names["backup:77"], "TuMangaOnline");
        // A later backup adds names without forgetting the earlier ones, and settings ignore the row.
        let mut later = ParsedBackup::default();
        later.anime.push(ParsedBackupAnime { source_id: 5, url: "/e".into(), title: "E".into(), favorite: true, source_name: Some("AnimeFLV".into()), ..Default::default() });
        db.restore_parsed_backup(&later).unwrap();
        assert_eq!(db.get_backup_source_names().unwrap().len(), 3);
        db.get_settings().unwrap();
    }

    #[test]
    fn the_reader_starts_with_one_page_from_right_to_left_and_keeps_what_was_chosen() {
        let db = Database::open_in_memory(AppSettings::defaults("x".into())).unwrap();
        let reader = || db.get_settings().map(|s| (s.reader_mode, s.reader_direction)).unwrap();
        assert_eq!(reader(), ("single".into(), "rtl".into()));
        db.update_settings(&json!({ "readerMode": "vertical" })).unwrap();
        assert_eq!(reader(), ("vertical".into(), "rtl".into()));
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
    fn a_bridge_token_never_outlives_the_address_it_was_saved_for() {
        let db = db();
        let tokens = |s: &AppSettings| (s.suwayomi_token.clone(), s.anime_bridge_token.clone());
        let update = |patch: Value| {
            let returned = db.update_settings(&patch).unwrap();
            assert_eq!(returned, db.get_settings().unwrap(), "{patch}");
            tokens(&returned)
        };
        let pair = |manga: &str, anime: &str| (manga.to_owned(), anime.to_owned());
        let sign_in = json!({ "suwayomiToken": "m", "animeBridgeToken": "a" });

        assert_eq!(update(sign_in.clone()), pair("m", "a"));
        // The same server, or something else.
        assert_eq!(update(json!({ "suwayomiUrl": format!("{DEFAULT_SUWAYOMI_URL}/"), "readerMode": "single" })), pair("m", "a"));
        // Each bridge loses only its own.
        assert_eq!(update(json!({ "suwayomiUrl": "https://other.test/suwayomi" })), pair("", "a"));
        assert_eq!(update(sign_in.clone()), pair("m", "a"));
        assert_eq!(update(json!({ "animeBridgeUrl": "https://other.test/aniyomi" })), pair("m", ""));
        // `null` is the same as not giving it.
        assert_eq!(update(sign_in), pair("m", "a"));
        assert_eq!(update(json!({ "suwayomiUrl": "http://192.168.1.5:4567", "suwayomiToken": null })), pair("", "a"));
        // With the new address comes its token.
        assert_eq!(
            update(json!({
                "suwayomiUrl": "https://new.test/suwayomi", "suwayomiToken": "m2",
                "animeBridgeUrl": "https://new.test/aniyomi", "animeBridgeToken": "a2",
            })),
            pair("m2", "a2")
        );
        // A patch that is refused changes neither.
        assert!(db.update_settings(&json!({ "suwayomiUrl": "https://bad.test/suwayomi", "proxyPort": "x" })).is_err());
        assert_eq!(tokens(&db.get_settings().unwrap()), pair("m2", "a2"));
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
        let hist = db.get_history(Some(10), None).unwrap();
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
    fn progress_preserves_timestamps_and_ignores_stale_updates() {
        let db = db();
        let input = |updated_at: i64, position: f64, reset: bool| {
            serde_json::from_value::<SaveProgressInput>(json!({
                "mediaId": "src::/m/1", "itemUrl": "/c/1",
                "updatedAt": updated_at, "position": position, "reset": reset,
            }))
            .unwrap()
        };
        let original = db.save_progress(input(200, 9.0, false)).unwrap();
        assert_eq!(original.updated_at, 200);
        assert_eq!(db.save_progress(input(100, 3.0, false)).unwrap(), original);

        let tied = db.save_progress(input(200, 10.0, false)).unwrap();
        assert_eq!(tied.updated_at, 200);
        assert_eq!(tied.position, 10.0);

        let reset = db.save_progress(input(150, 0.0, true)).unwrap();
        assert_eq!(reset.updated_at, 150);
        assert_eq!(reset.position, 0.0);
        assert_eq!(db.get_progress_for_media("src::/m/1").unwrap(), vec![reset]);

        assert!(db.save_progress(input(0, 1.0, false)).unwrap().updated_at >= 200);
    }

    #[test]
    fn opening_a_finished_item_again_keeps_it_finished() {
        let db = db();
        for media_type in ["manga", "anime"] {
            let media_id = format!("src::/{media_type}/1");
            let save = |extra: Value| {
                let mut v = json!({ "mediaId": media_id, "itemUrl": "/c/1", "type": media_type, "total": 10 });
                v.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
                db.save_progress(serde_json::from_value::<SaveProgressInput>(v).unwrap()).unwrap()
            };
            assert!(!save(json!({ "position": 4, "completed": false })).completed);
            assert!(save(json!({ "position": 9, "completed": true })).completed);

            let again = save(json!({ "position": 0, "completed": false }));
            assert_eq!((again.completed, again.position), (true, 0.0));
            assert_eq!(db.get_progress_for_media(&media_id).unwrap(), vec![again.clone()]);

            // Marked as unread on another device and started again there.
            let synced = save(json!({ "position": 2, "completed": false, "updatedAt": again.updated_at + 1 }));
            assert_eq!((synced.completed, synced.position), (false, 2.0));

            save(json!({ "position": 9, "completed": true, "updatedAt": again.updated_at + 2 }));
            assert!(!save(json!({ "position": 0, "completed": false, "reset": true })).completed);

            // «Marcar como no leído» deletes the row.
            save(json!({ "position": 9, "completed": true }));
            db.delete_history_entry(&media_id, Some("/c/1")).unwrap();
            assert!(!save(json!({ "position": 0, "completed": false })).completed);
        }
    }

    /// A row of the new title as `save_progress` would leave it, at `updated_at`.
    fn seed(db: &Database, item_url: &str, position: f64, completed: bool, updated_at: i64) -> ProgressEntry {
        db.save_progress(
            serde_json::from_value::<SaveProgressInput>(json!({
                "mediaId": "new::/m", "itemUrl": item_url, "position": position, "total": 10,
                "completed": completed, "updatedAt": updated_at, "reset": true,
            }))
            .unwrap(),
        )
        .unwrap()
    }

    fn carry(db: &Database, item_url: &str, position: f64, completed: bool, guard: CarryGuard) -> CarriedProgress {
        let entry = serde_json::from_value(json!({
            "mediaId": "new::/m", "itemUrl": item_url, "position": position, "total": 10, "completed": completed,
        }))
        .unwrap();
        db.carry_progress(entry, guard).unwrap()
    }

    #[test]
    fn save_progress_refuses_an_older_row_and_returns_the_one_kept() {
        let db = db();
        // The new title's row was synced with a clock ahead of this one.
        let future = now_ms() + 3_600_000;
        let kept = seed(&db, "/c/1", 4.0, false, future);
        let answer = db
            .save_progress(
                serde_json::from_value::<SaveProgressInput>(json!({
                    "mediaId": "new::/m", "itemUrl": "/c/1", "position": 0, "total": 10,
                    "completed": true, "updatedAt": future - 1,
                }))
                .unwrap(),
            )
            .unwrap();
        // The caller must read this answer: it is not what was asked for.
        assert_eq!(answer, kept);
        assert!(!answer.completed);
    }

    #[test]
    fn carried_progress_never_overwrites_what_the_new_title_has() {
        let db = db();
        let plan = now_ms() - 10_000;
        let real = |from: i64| CarryGuard { not_after: plan, source_updated_at: Some(from), at: None };
        let inferred = CarryGuard { not_after: plan, source_updated_at: None, at: None };

        // Nothing there: written.
        let fresh = carry(&db, "/c/1", 3.0, false, real(plan - 50));
        assert!(fresh.written);
        assert_eq!(fresh.entry.position, 3.0);

        // A finished row is never touched, not even by a finished one.
        seed(&db, "/c/2", 0.0, true, plan - 500);
        let r = carry(&db, "/c/2", 9.0, true, real(plan - 100));
        assert!(!r.written && r.entry.completed);

        // Inferred progress never touches a row of its own.
        seed(&db, "/c/3", 2.0, false, plan - 500);
        let r = carry(&db, "/c/3", 0.0, true, inferred);
        assert!(!r.written && !r.entry.completed && r.entry.position == 2.0);

        // The newer row wins, unless the old one finished the chapter.
        seed(&db, "/c/4", 6.0, false, plan - 100);
        assert!(!carry(&db, "/c/4", 2.0, false, real(plan - 200)).written);
        assert!(carry(&db, "/c/4", 8.0, false, real(plan - 50)).written);
        seed(&db, "/c/5", 6.0, false, plan - 100);
        let r = carry(&db, "/c/5", 0.0, true, real(plan - 200));
        assert!(r.written && r.entry.completed);
    }

    #[test]
    fn carried_progress_spares_a_chapter_read_after_the_plan() {
        let db = db();
        let plan = now_ms() - 10_000;
        // The reader saved page 50 after the plan was made.
        seed(&db, "/c/1", 50.0, false, plan + 1);
        let r = carry(&db, "/c/1", 5.0, false, CarryGuard { not_after: plan, source_updated_at: Some(plan - 1), at: None });
        assert!(!r.written);
        assert_eq!(r.entry.position, 50.0);
        // Nor does a finished old chapter, or an inferred one, take it over.
        assert!(!carry(&db, "/c/1", 0.0, true, CarryGuard { not_after: plan, source_updated_at: Some(plan - 1), at: None }).written);
        assert!(!carry(&db, "/c/1", 0.0, true, CarryGuard { not_after: plan, source_updated_at: None, at: None }).written);
        assert!(!db.get_progress_for_media("new::/m").unwrap()[0].completed);
    }

    #[test]
    fn carried_progress_keeps_the_date_it_was_read() {
        let db = db();
        let plan = now_ms() - 10_000;
        let read_at = 1_700_000_000_000;
        let guard = |from: Option<i64>, at: Option<i64>| CarryGuard { not_after: plan, source_updated_at: from, at };

        // History shows when it was really read, not the day of the migration.
        let r = carry(&db, "/c/1", 4.0, false, guard(Some(read_at), Some(read_at)));
        assert!(r.written);
        assert_eq!(r.entry.updated_at, read_at);
        assert_eq!(db.get_history(None, None).unwrap()[0].updated_at, read_at);

        // Carried again (a retry): its old date is not «changed after the plan», and it stays as is.
        let again = carry(&db, "/c/1", 4.0, false, guard(Some(read_at), Some(read_at)));
        assert!(!again.written);
        assert_eq!(again.entry, r.entry);
        // A later read of the old title still replaces it, with its own date.
        let later = carry(&db, "/c/1", 6.0, false, guard(Some(read_at + 5), Some(read_at + 5)));
        assert!(later.written && later.entry.updated_at == read_at + 5 && later.entry.position == 6.0);

        // A reader saving after the plan is still never overwritten, whatever date is carried.
        seed(&db, "/c/2", 9.0, false, plan + 1);
        assert!(!carry(&db, "/c/2", 0.0, true, guard(Some(read_at), Some(read_at))).written);

        // No date, a bad one or one in the future: now.
        let before = now_ms();
        assert!(carry(&db, "/c/3", 1.0, false, guard(Some(read_at), None)).entry.updated_at >= before);
        assert!(carry(&db, "/c/4", 1.0, false, guard(Some(read_at), Some(0))).entry.updated_at >= before);
        let future = carry(&db, "/c/5", 1.0, false, guard(Some(read_at), Some(now_ms() + 86_400_000))).entry.updated_at;
        assert!(future >= before && future <= now_ms());
    }

    #[test]
    fn a_changed_history_row_survives_the_conditional_delete() {
        let db = db();
        let row = seed(&db, "/c/1", 3.0, false, 1_000);
        // Read again elsewhere since the migration read it.
        seed(&db, "/c/1", 7.0, false, 2_000);
        assert!(!db.delete_progress_if_unchanged("new::/m", "/c/1", row.updated_at).unwrap());
        assert_eq!(db.get_progress_for_media("new::/m").unwrap()[0].position, 7.0);
        assert!(db.delete_progress_if_unchanged("new::/m", "/c/1", 2_000).unwrap());
        assert!(db.get_progress_for_media("new::/m").unwrap().is_empty());
        assert!(!db.delete_progress_if_unchanged("new::/m", "/c/1", 2_000).unwrap());

        // Many at once: only those that nobody read again.
        for n in 1..=5 {
            seed(&db, &format!("/c/{n}"), 3.0, false, 1_000 + n);
        }
        seed(&db, "/c/3", 9.0, false, 5_000);
        let rows: Vec<_> = (1..=6).map(|n| ("new::/m".to_string(), format!("/c/{n}"), 1_000 + n)).collect();
        assert_eq!(db.delete_progress_rows(&rows).unwrap(), 4);
        let left = db.get_progress_for_media("new::/m").unwrap();
        assert_eq!((left.len(), left[0].item_url.as_str(), left[0].position), (1, "/c/3", 9.0));
        assert_eq!(db.delete_progress_rows(&[]).unwrap(), 0);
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
        assert_eq!(db.get_history(None, None).unwrap()[0].headers.as_ref(), Some(&expected));
        assert_eq!(db.get_progress_for_media("src::/m/1").unwrap()[0].headers.as_ref(), Some(&expected));

        // …a title that is not in the library keeps the headers it was saved with…
        let own = json!({ "Referer": "https://other.example/" });
        let saved = db.save_progress(progress_input("src::/m/9", "/c/1", Some(own.clone()))).unwrap();
        assert_eq!(serde_json::to_value(&saved).unwrap()["headers"], own);
        let hist = db.get_history(None, None).unwrap();
        let nine = hist.iter().find(|h| h.media_id == "src::/m/9").unwrap();
        assert_eq!(serde_json::to_value(nine).unwrap()["headers"], own);

        // …a later save without headers (sync pull, backup restore) does not wipe them, and
        // malformed headers never reject the save.
        db.save_progress(progress_input("src::/m/9", "/c/1", None)).unwrap();
        db.save_progress(progress_input("src::/m/9", "/c/1", Some(json!("nope")))).unwrap();
        let rows = db.get_progress_for_media("src::/m/9").unwrap();
        assert_eq!(serde_json::to_value(&rows[0]).unwrap()["headers"], own);
        assert!(serde_json::to_value(db.get_progress_for_media("src::/m/3").unwrap()).unwrap().as_array().unwrap().is_empty());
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
            let hist = db.get_history(None, None).unwrap();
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
            db.get_history(None, None).unwrap()[0].headers.as_ref().and_then(|h| h.get("Referer")).map(String::as_str),
            Some("https://site.example/")
        );
    }

    #[test]
    fn v3_category_migration_and_mutations_are_type_scoped() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(SCHEMA).unwrap();
        conn.execute_batch(
            "PRAGMA user_version = 3;
             INSERT INTO library (media_id, source_id, type, url, title, category, added_at, last_updated_at)
             VALUES ('m', 'manga-src', 'manga', 'm-url', 'M', 'Reading', 1, 1),
                    ('a', 'anime-src', 'anime', 'a-url', 'A', 'Reading', 1, 1),
                    ('d', 'manga-src', 'manga', 'd-url', 'D', 'Por defecto', 1, 1);",
        )
        .unwrap();
        let db = Database::from_connection(conn, AppSettings::defaults(String::new())).unwrap();
        let categories = db.list_categories(None).unwrap();
        assert_eq!(categories.len(), 2);
        let anime = &categories[0];
        let manga = &categories[1];
        assert_eq!(manga.media_type, "manga");

        let later = db.create_category("Later", "manga").unwrap();
        assert!(db.reorder_categories("manga", &[later.id, anime.id]).is_err());
        assert_eq!(db.list_categories(Some("manga")).unwrap()[0].id, manga.id);
        let reordered = db.reorder_categories("manga", &[later.id, manga.id]).unwrap();
        assert_eq!(reordered.iter().map(|c| c.id).collect::<Vec<_>>(), [later.id, manga.id]);

        let renamed = db
            .update_category(manga.id, Some("Reading now"), Some(true), None)
            .unwrap();
        assert!(renamed.hidden);
        let category_for = |id: &str| {
            db.get_library()
                .unwrap()
                .into_iter()
                .find(|entry| entry.media_id == id)
                .unwrap()
                .category
        };
        assert_eq!(category_for("m"), "Reading now");
        assert_eq!(category_for("a"), "Reading");
        assert_eq!(db.set_library_category("m", "Later").unwrap().category, "Later");
        db.delete_category(later.id).unwrap();
        assert_eq!(category_for("m"), "Default");
        assert_eq!(category_for("a"), "Reading");
    }

    #[test]
    fn restore_and_export_preserve_categories_timestamps_and_existing_headers() {
        let db = db();
        let source = "mangadex-es";
        let url = "https://mangadex.org/title/example";
        let media_id = format!("{source}::{url}");
        let chapter = "https://mangadex.org/chapter/c1";
        let (manga_source, _) = backup::map_kaniyomi_to_source(source);
        let (anime_source, _) = backup::map_kaniyomi_to_source("animeheaven-en");
        db.add_to_library(
            &serde_json::json!({
                "id": media_id, "sourceId": source, "type": "manga", "url": url,
                "title": "Manga", "headers": {"Referer": "https://mangadex.org/"},
            }),
            None,
        )
        .unwrap();
        db.save_progress(progress_input(
            &media_id,
            chapter,
            Some(serde_json::json!({"X-Test": "keep"})),
        ))
        .unwrap();
        db.save_progress(progress_input(&media_id, "unmentioned", None))
            .unwrap();
        db.with(|c| {
            c.execute(
                "UPDATE progress SET updated_at = 986 WHERE media_id = ?1 AND item_url = ?2",
                params![media_id, chapter],
            )
        })
        .unwrap();
        let parsed = ParsedBackup {
            format: backup::FORMAT_ANIYOMI.into(),
            manga_categories: vec![ParsedBackupCategory {
                name: "Reading".into(),
                order: 42,
                flags: 0,
            }],
            manga: vec![ParsedBackupManga {
                source_id: manga_source,
                title: "Updated".into(),
                url: "/manga/example".into(),
                categories: vec![42],
                chapters: vec![ParsedBackupChapter {
                    url: "/chapter/c1".into(),
                    name: "One".into(),
                    read: true,
                    last_page_read: 12,
                    ..Default::default()
                }],
                history: vec![ParsedBackupHistory {
                    url: "/chapter/c1".into(),
                    last_read: 987,
                    read_duration: 0,
                }],
                ..Default::default()
            }],
            anime: vec![ParsedBackupAnime {
                source_id: anime_source,
                title: "Anime".into(),
                url: "/anime.php?1".into(),
                favorite: false,
                episodes: vec![ParsedBackupEpisode {
                    url: "/gate.php#episode".into(),
                    name: "Episode".into(),
                    last_second_seen: 1250,
                    total_seconds: 60_000,
                    ..Default::default()
                }],
                history: vec![ParsedBackupHistory {
                    url: "/gate.php#episode".into(),
                    last_read: 654,
                    read_duration: 0,
                }],
                ..Default::default()
            }],
            ..Default::default()
        };
        let summary = db.restore_parsed_backup(&parsed).unwrap();
        assert_eq!(
            (summary.manga_count, summary.anime_count, summary.progress_count),
            (1, 0, 2)
        );
        assert_eq!(summary.sources_mapped, 2);
        let library = db.get_library().unwrap();
        assert_eq!(library.len(), 1);
        assert_eq!(library[0].category, "Reading");
        assert!(library[0].headers.as_ref().unwrap().contains_key("Referer"));
        let progress = db.get_progress_for_media(&media_id).unwrap();
        assert_eq!(progress.len(), 2);
        let restored = progress.iter().find(|entry| entry.item_url == chapter).unwrap();
        assert_eq!(
            (restored.completed, restored.position, restored.updated_at),
            (true, 12.0, 987)
        );
        assert_eq!(restored.headers.as_ref().unwrap()["X-Test"], "keep");
        let anime_id = "animeheaven-en::https://animeheaven.me/anime.php?1";
        let anime = db.get_progress_for_media(anime_id).unwrap().remove(0);
        assert_eq!((anime.position, anime.total, anime.updated_at), (1.25, 60.0, 654));

        let mut older = parsed.clone();
        older.manga[0].chapters[0].last_page_read = 1;
        older.manga[0].chapters[0].read = false;
        older.manga[0].history[0].last_read = 900;
        older.anime[0].episodes[0].last_second_seen = 100;
        older.anime[0].episodes[0].total_seconds = 5_000;
        older.anime[0].history[0].last_read = 600;
        db.restore_parsed_backup(&older).unwrap();
        assert_eq!(
            db.get_progress_for_media(&media_id)
                .unwrap()
                .into_iter()
                .find(|entry| entry.item_url == chapter)
                .as_ref(),
            Some(restored)
        );
        assert_eq!(db.get_progress_for_media(anime_id).unwrap(), vec![anime]);

        let snapshot = db.export_to_parsed_backup(RendererData::default(), BackupParts::USUAL).unwrap().0;
        let decoded = backup::decode_backup_bytes(&backup::encode_backup_bytes(&snapshot).unwrap()).unwrap();
        assert_eq!(decoded.format, backup::FORMAT_KANIYOMI);
        assert_eq!(decoded.manga[0].categories, [42]);
        assert_eq!(decoded.manga[0].chapters.len(), 2);
        assert!(!decoded.anime[0].favorite);
        assert_eq!(decoded.anime[0].episodes[0].last_second_seen, 1250);
        db.delete_history_entry(&media_id, Some(chapter)).unwrap();
        db.clear_history(Some("anime")).unwrap();
        assert_eq!(db.get_progress_for_media(&media_id).unwrap().len(), 1);
        assert!(db.get_progress_for_media(anime_id).unwrap().is_empty());
    }

    #[test]
    fn backup_keeps_bridge_ids_and_normalizes_manga_plus_fragment_urls() {
        let original = db();
        let parsed = ParsedBackup {
            format: backup::FORMAT_MIHON.into(),
            manga: vec![ParsedBackupManga {
                source_id: 1286073245950890830,
                url: "#/titles/42".into(),
                title: "MANGA Plus".into(),
                chapters: vec![ParsedBackupChapter {
                    url: "#/viewer/10".into(),
                    read: true,
                    ..Default::default()
                }],
                ..Default::default()
            }],
            ..Default::default()
        };
        original.restore_parsed_backup(&parsed).unwrap();
        let media_id = "mangaplus-es::https://mangaplus.shueisha.co.jp/titles/42";
        assert!(original.is_in_library(media_id).unwrap());
        let progress = original.get_progress_for_media(media_id).unwrap();
        assert_eq!(progress[0].item_url, "https://mangaplus.shueisha.co.jp/viewer/10");

        original
            .add_to_library(
                &json!({
                    "id": "suwayomi:1286073245950890830::22",
                    "sourceId": "suwayomi:1286073245950890830",
                    "type": "manga",
                    "url": "22",
                    "title": "Bridge"
                }),
                None,
            )
            .unwrap();
        let exported = original.export_to_parsed_backup(RendererData::default(), BackupParts::USUAL).unwrap().0;
        let decoded = backup::decode_backup_bytes(&backup::encode_backup_bytes(&exported).unwrap()).unwrap();
        let restored = db();
        restored.restore_parsed_backup(&decoded).unwrap();
        assert!(restored.is_in_library("suwayomi:1286073245950890830::22").unwrap());
        assert!(restored.is_in_library(media_id).unwrap());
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

    // ------------------------------------------------------------ damaged backups

    fn backup_title(url: &str, title: &str, read: &[&str]) -> backup::ParsedBackupManga {
        backup::ParsedBackupManga {
            source_id: 77,
            url: url.into(),
            title: title.into(),
            date_added: 1_000,
            chapters: read
                .iter()
                .enumerate()
                .map(|(i, url)| backup::ParsedBackupChapter {
                    url: (*url).into(),
                    name: format!("Cap {}", i + 1),
                    read: true,
                    last_modified_at: 2_000,
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        }
    }

    fn backup_of(manga: Vec<backup::ParsedBackupManga>) -> ParsedBackup {
        ParsedBackup {
            format: "mihon".into(),
            manga,
            manga_sources: BTreeMap::from([(77, "Dead Scans".to_owned())]),
            manga_categories: vec![ParsedBackupCategory { name: "Leyendo".into(), order: 1, flags: 0 }],
            ..Default::default()
        }
    }

    /// The database refuses the rows that say «bad», as it does with a value out of its rules.
    fn refusing_bad_rows() -> Database {
        let db = db();
        db.with(|c| {
            c.execute_batch(
                "CREATE TRIGGER bad_title BEFORE INSERT ON library WHEN NEW.title LIKE '%bad%' BEGIN SELECT RAISE(ABORT, 'bad title'); END;
                 CREATE TRIGGER bad_item BEFORE INSERT ON progress WHEN NEW.item_url LIKE '%bad%' BEGIN SELECT RAISE(ABORT, 'bad row'); END;",
            )
        })
        .unwrap();
        db
    }

    #[test]
    fn a_damaged_title_is_skipped_and_the_others_are_restored() {
        let db = refusing_bad_rows();
        let mut parsed = backup_of(vec![backup_title("/1", "One", &["/c1"]), backup_title("/2", "bad Two", &["/c1"]), backup_title("/3", "Three", &["/c1", "/c2"])]);
        parsed.manga[2].categories = vec![1];
        let summary = db.restore_parsed_backup(&parsed).unwrap();
        let library = db.get_library().unwrap();
        assert_eq!(library.iter().map(|e| (e.title.as_str(), e.category.as_str())).collect::<BTreeMap<_, _>>(), BTreeMap::from([("One", "Default"), ("Three", "Leyendo")]));
        assert_eq!((summary.manga_count, summary.progress_count), (2, 3));
        assert_eq!((summary.skipped_titles, summary.skipped_items), (1, 0));
        assert_eq!((summary.skipped[0].title.as_str(), summary.skipped[0].source.as_str()), ("bad Two", "Dead Scans"));
        assert!(!summary.skipped[0].reason.contains("trigger") && !summary.skipped[0].reason.contains("bad"), "{:?}", summary.skipped);
        // Not even its progress stays behind.
        assert!(db.get_progress_for_media("backup:77::/2").unwrap().is_empty());
    }

    #[test]
    fn a_damaged_row_is_skipped_and_its_title_is_kept() {
        let db = refusing_bad_rows();
        let mut one = backup_title("/1", "One", &["/c1", "/bad-chapter", "/c3"]);
        one.history = vec![
            ParsedBackupHistory { url: "/bad-history".into(), last_read: 5_000, ..Default::default() },
            ParsedBackupHistory { url: "/c3".into(), last_read: 6_000, ..Default::default() },
        ];
        let summary = db.restore_parsed_backup(&backup_of(vec![one])).unwrap();
        assert_eq!((summary.manga_count, summary.progress_count), (1, 2));
        assert_eq!((summary.skipped_titles, summary.skipped_items), (0, 2));
        assert_eq!(summary.skipped.len(), 1);
        assert_eq!(summary.skipped[0].title, "One");
        let kept: Vec<String> = db.get_progress_for_media("backup:77::/1").unwrap().into_iter().map(|p| p.item_url).collect();
        assert_eq!(kept.len(), 2, "{kept:?}");
        assert_eq!(db.get_library().unwrap()[0].last_updated_at, 6_000);
    }

    /// «Y 2 más» under a list that already had everything: one line can stand for several rows.
    #[test]
    fn the_summary_says_what_was_left_out_and_what_does_not_fit_in_the_list() {
        let db = refusing_bad_rows();
        let lost = |step: &'static str, index| BackupFault { title: "One".into(), step, item: Some(crate::backup::FaultItem { index, ..Default::default() }), ..Default::default() };
        let mut parsed = backup_of(vec![backup_title("/1", "One", &["/c1"])]);
        parsed.faults = vec![lost("chapter", 0), lost("chapter", 1), lost("history", 0), lost("tracking", 0)];
        let summary = db.restore_parsed_backup(&parsed).unwrap();
        assert_eq!((summary.skipped_items, summary.skipped_chapters), (4, 2), "a visit or a link is not a chapter");
        assert_eq!((summary.skipped.len(), summary.skipped_unlisted), (1, 0), "all of them are in that line");

        let many = (0..150).map(|i| backup_title(&format!("/t{i}"), &format!("T {i}"), &["/bad", "/bad-too"])).collect();
        let summary = db.restore_parsed_backup(&backup_of(many)).unwrap();
        assert_eq!((summary.skipped_items, summary.skipped.len(), summary.skipped_unlisted), (300, MAX_SKIPPED, 50));
    }

    #[test]
    fn a_title_without_a_name_takes_the_end_of_its_address_and_the_user_is_told() {
        let db = db();
        db.restore_parsed_backup(&backup_of(vec![backup_title("/manga/known", "Known", &[])])).unwrap();
        let parsed = backup_of(vec![
            backup_title("/manga/soft-1/?token=abc", "", &["/c1"]),
            backup_title("/manga/ma%C3%B1ana.html", " \n", &[]),
            backup_title("/manga/known", "", &[]),
            backup_title("/", "", &[]),
            backup_title("/5", "Five", &[]),
        ]);
        let summary = db.restore_parsed_backup(&parsed).unwrap();
        assert_eq!((summary.manga_count, summary.skipped_titles), (5, 0));
        let mut names: Vec<String> = db.get_library().unwrap().into_iter().map(|e| e.title).collect();
        names.sort();
        assert_eq!(names, ["Five", "Known", "Sin título", "mañana", "soft-1"]);
        assert_eq!(db.get_progress_for_media("backup:77::/manga/soft-1/?token=abc").unwrap()[0].media_title, "soft-1");
        assert_eq!(summary.warnings, ["3 obras no tenían nombre en la copia. Ahora se llaman: «soft-1», «mañana» y «Sin título»"]);
        // The second time they are already here with that name.
        let one = db.restore_parsed_backup(&backup_of(vec![backup_title("/manga/soft-9", "", &[])])).unwrap();
        assert_eq!(one.warnings, ["1 obra no tenía nombre en la copia. Ahora se llama «soft-9»"]);
    }

    #[test]
    fn a_title_that_is_damaged_in_the_backup_stays_as_it_was() {
        let db = refusing_bad_rows();
        db.restore_parsed_backup(&backup_of(vec![backup_title("/1", "One", &["/c1"])])).unwrap();
        let state = |db: &Database| (serde_json::to_value(db.get_library().unwrap()).unwrap(), serde_json::to_value(db.get_progress_for_media("backup:77::/1").unwrap()).unwrap());
        let before = state(&db);
        // Its library row is accepted; what comes after fails.
        db.with(|c| c.execute_batch("CREATE TRIGGER late BEFORE UPDATE ON library WHEN NEW.last_updated_at = 9000 BEGIN SELECT RAISE(ABORT, 'late'); END;")).unwrap();
        let mut again = backup_title("/1", "One, renamed", &["/c1", "/c2"]);
        again.author = Some("Someone".into());
        again.chapters[1].last_modified_at = 9_000;
        let summary = db.restore_parsed_backup(&backup_of(vec![again, backup_title("/9", "Nine", &[])])).unwrap();
        assert_eq!((summary.manga_count, summary.skipped_titles), (1, 1));
        let after = state(&db);
        assert_eq!(after.1, before.1);
        assert_eq!(after.0.as_array().unwrap().iter().find(|e| e["title"] == "One"), before.0.as_array().unwrap().first());
    }

    #[test]
    fn a_full_disk_undoes_the_whole_restore() {
        let dir = tempfile::tempdir().unwrap();
        let db = Database::open(&dir.path().join("k.db"), AppSettings::defaults("/tmp/x".into())).unwrap();
        db.restore_parsed_backup(&backup_of(vec![backup_title("/0", "Zero", &["/c1"])])).unwrap();
        // SQLite answers «database or disk is full» past this many pages.
        db.with(|c| {
            let pages: i64 = c.query_row("PRAGMA page_count", [], |r| r.get(0))?;
            c.query_row(&format!("PRAGMA max_page_count = {}", pages + 4), [], |_| Ok(()))
        })
        .unwrap();
        let many = (1..500).map(|i| backup_title(&format!("/{i}"), &format!("Title {i} {}", "x".repeat(200)), &["/c1", "/c2"])).collect();
        let error = db.restore_parsed_backup(&backup_of(many)).unwrap_err();
        assert!(error.contains("espacio"), "{error}");
        let library = db.get_library().unwrap();
        assert_eq!(library.iter().map(|e| e.title.as_str()).collect::<Vec<_>>(), ["Zero"]);
    }

    #[test]
    fn a_backup_with_every_title_damaged_fails_and_changes_nothing() {
        let db = refusing_bad_rows();
        let error = db.restore_parsed_backup(&backup_of(vec![backup_title("/1", "bad One", &[]), backup_title("/2", "bad Two", &[])])).unwrap_err();
        assert!(error.contains("2 obras"), "{error}");
        assert!(db.get_library().unwrap().is_empty());
        assert!(db.list_categories(None).unwrap().is_empty(), "not even the categories");
    }

    /// `tests/logs-coverage.test.mts` opens the restore dialog with this same file.
    #[test]
    fn the_summary_reaches_the_screen_as_it_expects() {
        let db = refusing_bad_rows();
        let summary = db
            .restore_parsed_backup(&backup_of(vec![backup_title("/1", "One", &["/c1", "/bad"]), backup_title("/2", "bad Two", &[]), backup_title("", "", &[])]))
            .unwrap();
        let expected: Value = serde_json::from_str(include_str!("../../tests/restore-summary.json")).unwrap();
        assert_eq!(serde_json::to_value(&summary).unwrap(), expected);
    }

    #[test]
    fn a_long_history_of_one_type_never_hides_the_other() {
        let db = db();
        // The last anime is older than 600 manga; both have a title with several entries.
        db.with(|c| {
            c.execute_batch(
                "INSERT INTO progress (media_id, item_url, source_id, type, media_title, media_url, item_name, updated_at)
                 VALUES ('s::/old', '/e/1', 's', 'anime', 'T', '/m', 'x', 1), ('s::/last', '/e/2', 's', 'anime', 'T', '/m', 'x', 2),
                        ('s::/last', '/e/3', 's', 'anime', 'T', '/m', 'x', 3), ('s::/603', '/e/604', 's', 'manga', 'T', '/m', 'x', 604);
                 WITH RECURSIVE n(i) AS (SELECT 4 UNION ALL SELECT i + 1 FROM n WHERE i < 603)
                 INSERT INTO progress (media_id, item_url, source_id, type, media_title, media_url, item_name, updated_at)
                 SELECT 's::/' || i, '/e/' || i, 's', 'manga', 'T', '/m', 'x', i FROM n;",
            )
        })
        .unwrap();
        let read = |limit, media_type| {
            let entries = db.get_history(Some(limit), media_type).unwrap();
            entries.into_iter().map(|h| (h.media_type, h.item_url)).collect::<Vec<_>>()
        };
        assert!(read(500, None).iter().all(|(kind, _)| kind == "manga"), "together, the recent ones take every place");
        let anime = |url: &str| ("anime".to_string(), url.to_string());
        assert_eq!(read(500, Some("anime")), [anime("/e/3"), anime("/e/1")], "one per title, newest first");
        assert_eq!(read(1, Some("anime")), [anime("/e/3")]);
        let manga = read(500, Some("manga"));
        assert!(manga.len() == 500 && manga.iter().all(|(kind, _)| kind == "manga"));
        assert_eq!(manga[0].1, "/e/604");
        assert!(db.get_history(None, Some("film")).is_err());
    }

    #[test]
    fn every_progress_row_can_be_read_in_pages() {
        let db = db();
        // More titles than `get_history` gives, none in the library, and one with many chapters.
        db.with(|c| {
            c.execute_batch(
                "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2500)
                 INSERT INTO progress (media_id, item_url, source_id, type, media_title, media_url, item_name, updated_at)
                 SELECT CASE WHEN i > 2300 THEN 's::/long' ELSE 's::/' || i END, '/c/' || i, 's', 'manga', 'T' || i, '/' || i, 'Cap', i FROM n;
                 UPDATE progress SET position = 'broken' WHERE item_url = '/c/1500';",
            )
        })
        .unwrap();
        assert!(db.get_history(Some(5_000), None).map_or(true, |h| h.len() == 1000), "the history screen keeps its own limit");
        let (mut after, mut urls, mut pages, mut unreadable) = (0, std::collections::BTreeSet::new(), 0, Vec::new());
        loop {
            let page = db.get_progress_page(after, None).unwrap();
            pages += 1;
            if pages == 1 {
                // Saved again while the pages are read: neither lost nor repeated.
                db.with(|c| c.execute("UPDATE progress SET updated_at = 9999 WHERE item_url IN ('/c/3', '/c/2400')", [])).unwrap();
            }
            for entry in page.entries {
                assert!(urls.insert(entry.item_url));
            }
            unreadable.extend(page.unreadable);
            match page.next {
                Some(next) => after = next,
                None => break,
            }
        }
        assert_eq!((pages, urls.len()), (3, 2499));
        assert_eq!((unreadable.len(), unreadable[0].media_id.as_str()), (1, "s::/1500"));
        assert!(unreadable[0].error.contains("Invalid column type"), "{}", unreadable[0].error);
        let last = db.get_progress_page(2_000, Some(500)).unwrap();
        assert!(db.get_progress_page(last.next.unwrap(), Some(500)).unwrap().entries.is_empty(), "a full last page is followed by an empty one");
    }

    /// Every fault says which title, source, step and position it was, for the log.
    #[test]
    fn faults_say_where_they_are_in_the_file() {
        let db = refusing_bad_rows();
        let mut parsed = backup_of(vec![backup_title("/1", "One", &["/c1", "/bad"]), backup_title("/3", "bad Three", &[]), backup_title("", "No address", &[])]);
        // The second one of the file could not be read.
        parsed.faults = vec![BackupFault { title_index: 1, title: "Two".into(), source_id: Some(77), step: "decode", error: "truncated".into(), ..Default::default() }];
        let mut seen = Vec::new();
        let summary = db
            .restore_reporting(&parsed, &InstalledSources::new(), true, &mut |f, fatal| seen.push((f.title.clone(), f.title_index, f.step, f.item.as_ref().map(|i| i.index), f.source_id, fatal)))
            .unwrap();
        let at = |title: &str, index, step, item| (title.to_owned(), index, step, item, Some(77), false);
        assert_eq!(
            seen,
            [at("Two", 1, "decode", None), at("One", 0, "chapter", Some(1)), at("bad Three", 2, "library", None), at("No address", 3, "library", None)]
        );
        assert_eq!((summary.skipped_titles, summary.skipped_items, summary.manga_count), (3, 1, 1));
        // Titles first, then the rows.
        let titles: Vec<&str> = summary.skipped.iter().map(|e| e.title.as_str()).collect();
        assert_eq!(titles, ["Two", "bad Three", "No address", "One"]);
        assert_eq!(summary.skipped[3].reason, "1 capítulo con datos dañados");
    }

    // ------------------------------------------------------------ a copy over what is already here

    /// «no se borra nada de lo que ya tienes», row by row.
    #[test]
    fn restored_rows_join_by_the_shared_rule() {
        let vectors: Value = serde_json::from_str(include_str!("../../tests/restore-progress-vectors.json")).unwrap();
        for vector in vectors["rows"].as_array().unwrap() {
            let name = vector[0].as_str().unwrap();
            let row = |i: usize| (vector[i][0].as_f64().unwrap(), vector[i][1].as_f64().unwrap(), vector[i][2].as_bool().unwrap(), vector[i][3].as_i64().unwrap());
            let (here, copy, expected) = (row(1), row(2), row(3));
            let db = db();
            let entry = |(position, total, completed, _): (f64, f64, bool, i64)| ProgressInput { position, total, completed, ..progress_input("animeheaven-en::https://animeheaven.me/a", "https://animeheaven.me/e", None) };
            db.save_progress(SaveProgressInput { progress: entry(here), updated_at: Some(here.3), reset: false, merge: false }).unwrap();
            let (source_id, _) = backup::map_kaniyomi_to_source("animeheaven-en");
            db.restore_parsed_backup(&ParsedBackup {
                format: "aniyomi".into(),
                anime: vec![ParsedBackupAnime {
                    source_id,
                    url: "/a".into(),
                    title: "A".into(),
                    episodes: vec![ParsedBackupEpisode {
                        url: "/e".into(),
                        last_second_seen: copy.0 as i64 * 1000,
                        total_seconds: copy.1 as i64 * 1000,
                        seen: copy.2,
                        last_modified_at: copy.3,
                        ..Default::default()
                    }],
                    history: vec![ParsedBackupHistory { url: "/e".into(), last_read: copy.3, ..Default::default() }],
                    ..Default::default()
                }],
                ..Default::default()
            })
            .unwrap();
            let saved = db.get_progress_for_media("animeheaven-en::https://animeheaven.me/a").unwrap().remove(0);
            assert_eq!((saved.position, saved.total, saved.completed, saved.updated_at), expected, "{name}");

            // The same for a row of a `.json` copy.
            let json = Database::open_in_memory(AppSettings::defaults("/tmp/x".into())).unwrap();
            json.save_progress(SaveProgressInput { progress: entry(here), updated_at: Some(here.3), reset: false, merge: false }).unwrap();
            let saved = json.save_progress(SaveProgressInput { progress: entry(copy), updated_at: Some(copy.3), reset: false, merge: true }).unwrap();
            assert_eq!((saved.position, saved.total, saved.completed, saved.updated_at), expected, "{name} (.json)");
        }
    }

    #[test]
    fn a_second_copy_keeps_what_the_first_one_brought() {
        let db = db();
        let mut first = backup_of(vec![backup_title("/1", "One", &["/c1"]), backup_title("/2", "Two", &[])]);
        first.manga[0].categories = vec![1];
        first.manga[0].author = Some("Author".into());
        first.manga[0].status = 1;
        first.manga[0].thumbnail_url = Some("https://a/1.jpg".into());
        db.restore_parsed_backup(&first).unwrap();
        let id = db.list_categories(Some("manga")).unwrap()[0].id;
        db.update_category(id, None, Some(true), Some(7)).unwrap();

        // Uncategorised, renamed, without details; its chapter opened again later. The other one gets a category.
        let mut second = backup_of(vec![backup_title("/1", "", &["/c1"]), backup_title("/2", "Two", &[])]);
        second.manga_categories = vec![
            ParsedBackupCategory { name: "Leyendo".into(), order: 0, flags: 0 },
            ParsedBackupCategory { name: "Acción".into(), order: 1, flags: 0 },
        ];
        second.manga[0].thumbnail_url = Some(String::new());
        second.manga[0].author = Some(String::new());
        second.manga[0].chapters[0] = ParsedBackupChapter { url: "/c1".into(), last_page_read: 4, last_modified_at: 9_000, ..Default::default() };
        second.manga[1].categories = vec![1];
        db.restore_parsed_backup(&second).unwrap();

        let library: BTreeMap<_, _> = db.get_library().unwrap().into_iter().map(|e| (e.url.clone(), e)).collect();
        let one = &library["/1"];
        assert_eq!((one.title.as_str(), one.category.as_str(), one.added_at), ("One", "Leyendo", 1_000));
        assert_eq!((one.author.as_deref(), one.status.as_deref(), one.thumbnail_url.as_deref()), (Some("Author"), Some("ONGOING"), Some("https://a/1.jpg")));
        assert_eq!(library["/2"].category, "Acción", "one without a category takes that of the copy");
        let chapter = db.get_progress_for_media("backup:77::/1").unwrap().remove(0);
        assert_eq!((chapter.completed, chapter.position, chapter.updated_at, chapter.item_name.as_str()), (true, 4.0, 9_000, "Cap 1"));
        let categories: Vec<_> = db.list_categories(Some("manga")).unwrap().into_iter().map(|c| (c.name, c.sort_order, c.hidden)).collect();
        assert_eq!(categories, [("Leyendo".to_owned(), 7, true), ("Acción".to_owned(), 8, false)], "nor are the categories moved or shown again");
    }

    #[test]
    fn two_named_categories_are_told_and_the_one_here_stays() {
        let db = db();
        let mut first = backup_of(vec![backup_title("/1", "One", &[])]);
        first.manga[0].categories = vec![1];
        db.restore_parsed_backup(&first).unwrap();
        let mut second = backup_of(vec![backup_title("/1", "One", &[]), backup_title("/2", "Two", &[])]);
        second.manga_categories.push(ParsedBackupCategory { name: "Acción".into(), order: 2, flags: 0 });
        second.manga[0].categories = vec![2];
        second.manga[1].categories = vec![2, 1];
        let summary = db.restore_parsed_backup(&second).unwrap();
        let library: BTreeMap<_, _> = db.get_library().unwrap().into_iter().map(|e| (e.url, e.category)).collect();
        assert_eq!((library["/1"].as_str(), library["/2"].as_str()), ("Leyendo", "Acción"));
        assert_eq!(summary.warnings.len(), 2, "{:?}", summary.warnings);
        assert!(summary.warnings[0].contains("1 obra") && summary.warnings[1].contains("1 obra"), "{:?}", summary.warnings);
    }

    #[test]
    fn bookmarks_links_and_repositories_come_with_the_copy() {
        let db = db();
        let mut one = backup_title("/1", "One", &["/c1"]);
        one.chapters[0].bookmark = true;
        // Never opened: the bookmark is all there is.
        one.chapters.push(ParsedBackupChapter { url: "/c9".into(), bookmark: true, ..Default::default() });
        let link = |sync_id: i32, media_id: i64, status: i32, score: f64| ParsedBackupTracking { sync_id, media_id, status, score, title: "One".into(), last_chapter_read: 7.5, total_chapters: 20, ..Default::default() };
        one.tracking = vec![link(2, 30_013, 1, 85.0), link(1, 13, 2, 9.0), link(3, 5, 1, 0.0), link(1, 0, 1, 0.0)];
        let mut read = backup_title("/2", "Only read", &["/c1"]);
        read.favorite = false;
        read.chapters[0].bookmark = true;
        let mut parsed = backup_of(vec![read, one]);
        parsed.anime = vec![ParsedBackupAnime {
            source_id: 88,
            url: "/a".into(),
            title: "Anime".into(),
            episodes: vec![ParsedBackupEpisode { url: "/e1".into(), bookmark: true, ..Default::default() }],
            ..Default::default()
        }];
        let repo = |url: &str, name: &str| ParsedBackupExtensionRepo { url: url.into(), name: name.into(), ..Default::default() };
        parsed.manga_extension_repos = vec![
            repo("https://raw.githubusercontent.com/keiyoushi/extensions/repo", "The one that is here"),
            repo("https://example.org/repo/", "Mine"),
            repo("https://example.net/store/index.pb", ""),
            repo("not an address", "Bad"),
        ];
        let summary = db.restore_parsed_backup(&parsed).unwrap();
        let of = |id: &str, urls: &[&str]| (id.to_owned(), urls.iter().map(|u| (*u).to_owned()).collect::<Vec<_>>());
        // The library goes first: if they do not all fit, the others are left out.
        assert_eq!(summary.bookmarks, [of("backup:77::/1", &["/c1", "/c9"]), of("backup:88::/a", &["/e1"]), of("backup:77::/2", &["/c1"])]);
        assert_eq!(db.get_progress_for_media("backup:77::/1").unwrap().len(), 1, "a bookmark is not reading");
        let links: Vec<_> = summary.tracking.iter().map(|t| (t.provider.as_str(), t.remote_id, t.status.as_deref(), t.score, t.last_progress, t.total_count)).collect();
        assert_eq!(links, [("anilist", 30_013, Some("CURRENT"), Some(8.5), 7.0, Some(20)), ("mal", 13, Some("COMPLETED"), Some(9.0), 7.0, Some(20))]);
        assert_eq!(summary.warnings, ["1 seguimiento es de un servicio que Kaniyomi no tiene"]);
        assert_eq!(summary.repos_count, 2);
        let repos: BTreeMap<_, _> = db.list_external_repos().unwrap().into_iter().map(|r| (r.url, (r.name, r.format))).collect();
        assert_eq!(repos["https://example.org/repo/index.min.json"], ("Mine".to_owned(), "json".to_owned()));
        assert_eq!(repos["https://example.net/store/index.pb"], ("example.net".to_owned(), "pb".to_owned()));
        assert_eq!(repos.len(), DEFAULT_REPOS.len() + 2);
        // Again, nothing is added twice.
        assert_eq!(db.restore_parsed_backup(&parsed).unwrap().repos_count, 0);
    }

    #[test]
    fn a_restore_tells_every_title_it_touched_and_if_the_library_was_empty() {
        let db = refusing_bad_rows();
        let mut read = backup_title("/2", "Only read", &["/c1"]);
        read.favorite = false;
        let mut nothing = backup_title("/3", "Seen and left", &[]);
        nothing.favorite = false;
        let parsed = backup_of(vec![backup_title("/1", "One", &[]), backup_title("/1", "One, twice", &["/c1"]), read, nothing, backup_title("/4", "bad Four", &["/c1"])]);
        let summary = db.restore_parsed_backup(&parsed).unwrap();
        assert_eq!(summary.restored_ids, ["backup:77::/1", "backup:77::/2"]);
        assert!(summary.library_was_empty);
        let again = db.restore_parsed_backup(&parsed).unwrap();
        assert_eq!(again.restored_ids, summary.restored_ids);
        assert!(!again.library_was_empty);
    }

    #[test]
    fn a_title_goes_to_the_extension_this_device_has() {
        let db = db();
        let installed = InstalledSources::from([((false, 77), "apk-manga::org.scans::77".to_owned())]);
        let library = |db: &Database| db.get_library().unwrap().into_iter().map(|e| e.media_id).collect::<std::collections::BTreeSet<_>>();
        // Restored before installing it: it stays there, or its progress would be in two places.
        db.restore_parsed_backup(&backup_of(vec![backup_title("/1", "One", &["/c1"])])).unwrap();
        let both = backup_of(vec![backup_title("/1", "One", &["/c1", "/c2"]), backup_title("/2", "Two", &["/c1"])]);
        let summary = db.restore_backup_with(&both, &installed).unwrap();
        assert_eq!(library(&db), ["apk-manga::org.scans::77::/2", "backup:77::/1"].map(str::to_owned).into());
        assert_eq!(summary.sources_mapped, 1);
        assert_eq!(db.get_progress_for_media("backup:77::/1").unwrap().len(), 2);
        // Added again by hand from the extension: that is the one in use.
        db.add_to_library(&json!({ "id": "apk-manga::org.scans::77::/1", "sourceId": "apk-manga::org.scans::77", "type": "manga", "url": "/1", "title": "One" }), None).unwrap();
        db.restore_backup_with(&both, &installed).unwrap();
        assert_eq!(db.get_progress_for_media("apk-manga::org.scans::77::/1").unwrap().len(), 2);
        assert_eq!(library(&db).len(), 3);
        // An extension of anime does not serve manga.
        let anime = InstalledSources::from([((true, 77), "apk-anime::x::77".to_owned())]);
        db.restore_backup_with(&backup_of(vec![backup_title("/5", "Five", &[])]), &anime).unwrap();
        assert!(library(&db).contains("backup:77::/5"));
    }

    #[test]
    fn exported_copies_carry_the_bookmarks() {
        let db = db();
        db.restore_parsed_backup(&backup_of(vec![backup_title("/1", "One", &["/c1", "/c2"])])).unwrap();
        let bookmarks = HashMap::from([
            ("backup:77::/1".to_owned(), vec!["/c2".to_owned(), "/c9".to_owned()]),
            ("gone::/x".to_owned(), vec!["/c1".to_owned(), "/c2".to_owned()]),
        ]);
        let (copy, unknown) = db.export_to_parsed_backup(RendererData { bookmarks, ..Default::default() }, BackupParts::USUAL).unwrap();
        assert_eq!(unknown, 2);
        let decoded = backup::decode_backup_bytes(&backup::encode_backup_bytes(&copy).unwrap()).unwrap();
        let other = Database::open_in_memory(AppSettings::defaults("/tmp/x".into())).unwrap();
        let summary = other.restore_parsed_backup(&decoded).unwrap();
        assert_eq!(summary.bookmarks, [("backup:77::/1".to_owned(), vec!["/c2".to_owned(), "/c9".to_owned()])]);
        assert_eq!(other.get_progress_for_media("backup:77::/1").unwrap().len(), 2);
    }

    /// Nothing of what the user reads is technical.
    #[test]
    fn a_restore_speaks_to_the_user_in_spanish() {
        let db = db();
        db.with(|c| c.execute_batch("CREATE TRIGGER bad_category BEFORE INSERT ON categories WHEN NEW.name = 'Leyendo' BEGIN SELECT RAISE(ABORT, 'refused'); END;")).unwrap();
        let mut parsed = backup_of(vec![backup_title("/1", "One", &[])]);
        parsed.manga[0].categories = vec![1];
        parsed.warnings = [backup::WarningKind::Source, backup::WarningKind::Source, backup::WarningKind::Repository]
            .map(|kind| backup::BackupWarning { kind, error: "truncated field".into() })
            .to_vec();
        let summary = db.restore_parsed_backup(&parsed).unwrap();
        assert_eq!(summary.warnings, [
            "No se pudieron leer 2 fuentes de la copia",
            "No se pudo leer 1 repositorio de la copia",
            "No se pudo restaurar una categoría: sus obras están en «Por defecto»",
        ]);
        let unknown = rusqlite::Error::SqliteFailure(rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_INTERNAL), Some("internal logic".into()));
        assert_eq!(restore_stopped(&unknown), "La base de datos falló. No se restauró nada");
    }

    /// Mihon keeps `lastModifiedAt` in seconds, and a clock that ran ahead must not block later reading.
    #[test]
    fn restored_dates_are_milliseconds_and_never_in_the_future() {
        let db = db();
        let mut title = backup_title("/1", "One", &["/seconds", "/future"]);
        title.date_added = i64::MAX;
        title.chapters[0].last_modified_at = 1_700_000_000;
        title.chapters[1].last_modified_at = 99_000_000_000_000;
        db.restore_parsed_backup(&backup_of(vec![title])).unwrap();
        let now = now_ms();
        let at: BTreeMap<_, _> = db.get_progress_for_media("backup:77::/1").unwrap().into_iter().map(|p| (p.item_url, p.updated_at)).collect();
        assert_eq!(at["/seconds"], 1_700_000_000_000);
        assert!(at["/future"] <= now && at["/future"] > now - 60_000);
        assert!(db.get_library().unwrap()[0].added_at <= now);
    }

    #[test]
    fn ten_thousand_titles_are_restored_in_a_moment() {
        let db = refusing_bad_rows();
        let title = |i: usize| backup_title(&format!("/{i}"), &if i % 50 == 0 { format!("bad {i}") } else { format!("Title {i}") }, &["/c1", "/c2", "/bad", "/c4"]);
        let parsed = backup_of((0..10_000).map(title).collect());
        let started = std::time::Instant::now();
        let summary = db.restore_reporting(&parsed, &InstalledSources::new(), true, &mut |_, _| {}).unwrap();
        println!("10,000 titles, 40,000 chapters: {:?}", started.elapsed());
        assert_eq!((summary.manga_count, summary.skipped_titles, summary.skipped_items), (9_800, 200, 9_800));
        assert_eq!(summary.skipped.len(), MAX_SKIPPED);
        assert!(started.elapsed() < std::time::Duration::from_secs(20), "{:?}", started.elapsed());
    }

    // ------------------------------------------------------------ what the user picks

    const NOTHING: BackupParts = BackupParts {
        library: false,
        progress: false,
        outside: false,
        bookmarks: false,
        tracking: false,
        categories: false,
        repos: false,
        settings: false,
        source_settings: false,
        logins: false,
    };

    /// A copy with one of each.
    fn full_copy() -> ParsedBackup {
        let mut one = backup_title("/1", "One", &["/c1", "/c2"]);
        one.categories = vec![1];
        one.chapters[1].bookmark = true;
        one.chapters.push(ParsedBackupChapter { url: "/c9".into(), bookmark: true, ..Default::default() });
        one.history = vec![ParsedBackupHistory { url: "/old".into(), last_read: 3_000, ..Default::default() }];
        one.tracking = vec![ParsedBackupTracking { sync_id: 1, media_id: 13, status: 1, ..Default::default() }];
        let mut read = backup_title("/2", "Only read", &["/c1"]);
        read.favorite = false;
        read.chapters[0].bookmark = true;
        let mut parsed = backup_of(vec![read, one]);
        parsed.format = backup::FORMAT_KANIYOMI.into();
        parsed.manga_extension_repos = vec![ParsedBackupExtensionRepo { url: "https://example.org/repo/index.min.json".into(), name: "Mine".into(), ..Default::default() }];
        parsed.settings = Some(json!({ "preferences": { "themeMode": "light" } }));
        parsed.source_settings = Some(json!({ "apk-manga::x::1": { "name": "X", "values": { "lang": "es" } } }));
        parsed.logins = backup::Logins::new(json!({ "mal": { "credentials": { "accessToken": "the-token" } } }));
        parsed
    }

    #[test]
    fn a_repository_comes_back_with_the_very_address_it_had() {
        let from = db();
        let urls = ["https://a.example/index.pb.gz", "https://b.example/store?list=all", "https://c.example/INDEX.JSON", "https://d.example/manga-a.json", "https://d.example/manga-b.json"];
        for url in urls {
            from.add_external_repo(url, url, "manga", crate::repo_parsers::guess_repo_format(url)).unwrap();
        }
        let (copy, _) = from.export_to_parsed_backup(RendererData::default(), BackupParts { repos: true, ..NOTHING }).unwrap();
        let to = db();
        assert_eq!(to.restore_parsed_backup(&copy).unwrap().repos_count, urls.len());
        let all = |db: &Database| db.list_external_repos().unwrap().into_iter().map(|r| (r.url, r.format)).collect::<BTreeMap<_, _>>();
        assert_eq!(all(&to), all(&from));
        assert!(same_repository("https://a.example/repo/index.pb", "https://a.example/repo/index.min.json"));
        // Another app keeps the folder, except when the address already names an index.
        let foreign = |url: &str| repo_index_url(&ParsedBackupExtensionRepo { url: url.into(), ..Default::default() }, false).unwrap();
        assert_eq!(foreign("https://a.example/index.pb.gz"), ("https://a.example/index.pb.gz".into(), "pb"));
        assert_eq!(foreign("https://a.example/repo/"), ("https://a.example/repo/index.min.json".into(), "json"));
    }

    /// What a restore changed: titles with their category, rows of progress, categories, new
    /// repositories, bookmarks and links.
    type Changes = (Vec<(String, String)>, usize, usize, usize, usize, usize);

    fn restore_only(copy: &ParsedBackup, parts: BackupParts) -> (Changes, BackupRestoreSummary) {
        let db = db();
        let summary = db.restore_backup_parts(&mut copy.clone(), parts, &InstalledSources::new()).unwrap();
        let titles = db.get_library().unwrap().into_iter().map(|e| (e.title, e.category)).collect();
        let rows: i64 = db.with(|c| c.query_row("SELECT COUNT(*) FROM progress", [], |r| r.get(0))).unwrap();
        let repos = db.list_external_repos().unwrap().len() - DEFAULT_REPOS.len();
        let bookmarks = summary.bookmarks.iter().map(|(_, urls)| urls.len()).sum();
        ((titles, rows as usize, db.list_categories(None).unwrap().len(), repos, bookmarks, summary.tracking.len()), summary)
    }

    #[test]
    fn a_restore_writes_only_what_was_picked() {
        let copy = full_copy();
        let one = |category: &str| vec![("One".to_owned(), category.to_owned())];
        let library = BackupParts { library: true, ..NOTHING };
        let cases = [
            (NOTHING, (vec![], 0, 0, 0, 0, 0)),
            (library, (one("Default"), 0, 0, 0, 0, 0)),
            (BackupParts { progress: true, ..library }, (one("Default"), 3, 0, 0, 0, 0)),
            (BackupParts { progress: true, outside: true, ..library }, (one("Default"), 4, 0, 0, 0, 0)),
            (BackupParts { bookmarks: true, ..library }, (one("Default"), 0, 0, 0, 2, 0)),
            (BackupParts { tracking: true, ..library }, (one("Default"), 0, 0, 0, 0, 1)),
            (BackupParts { categories: true, ..library }, (one("Leyendo"), 0, 1, 0, 0, 0)),
            (BackupParts { categories: true, ..NOTHING }, (vec![], 0, 1, 0, 0, 0)),
            (BackupParts { repos: true, ..NOTHING }, (vec![], 0, 0, 1, 0, 0)),
            // They need the library, whoever asks.
            (BackupParts { progress: true, outside: true, bookmarks: true, tracking: true, ..NOTHING }, (vec![], 0, 0, 0, 0, 0)),
            (BackupParts::USUAL, (one("Leyendo"), 4, 1, 1, 3, 1)),
        ];
        for (parts, expected) in cases {
            let (changes, summary) = restore_only(&copy, parts);
            assert_eq!(changes, expected, "{parts:?}");
            assert_eq!(summary.restored_ids.is_empty(), !parts.library, "{parts:?}");
            assert_eq!(summary.settings.is_some(), parts.settings);
            assert_eq!(summary.source_settings.is_some(), parts.source_settings);
            assert_eq!(summary.logins, None, "{parts:?}");
        }
        let (changes, summary) = restore_only(&copy, BackupParts { settings: true, source_settings: true, logins: true, ..NOTHING });
        assert_eq!(changes, (vec![], 0, 0, 0, 0, 0));
        assert!(summary.settings.is_some() && summary.source_settings.is_some() && summary.logins.is_some());
        assert!(!format!("{summary:?}").contains("the-token"), "not even in a log");
    }

    /// What is damaged in a part nobody asked for is not worth a notice, nor stops the rest.
    #[test]
    fn the_damage_of_what_was_not_picked_is_not_said() {
        let db = refusing_bad_rows();
        let mut copy = backup_of(vec![backup_title("/1", "bad One", &[])]);
        copy.warnings = vec![backup::BackupWarning { kind: backup::WarningKind::Source, error: "x".into() }];
        copy.faults = vec![BackupFault { step: "decode", title_index: 1, ..Default::default() }];
        let summary = db.restore_backup_parts(&mut copy.clone(), BackupParts { categories: true, ..NOTHING }, &InstalledSources::new()).unwrap();
        assert_eq!((summary.categories_count, summary.skipped_titles, summary.warnings.len()), (1, 0, 0));
        let mut copy = backup_of(vec![backup_title("/1", "One", &["/c1"])]);
        copy.faults = ["chapter", "tracking"].map(|step| BackupFault { step, item: Some(FaultItem::default()), ..Default::default() }).to_vec();
        let summary = db.restore_backup_parts(&mut copy, BackupParts { library: true, tracking: true, ..NOTHING }, &InstalledSources::new()).unwrap();
        assert_eq!((summary.skipped_items, summary.skipped_chapters), (1, 0));
    }

    /// A library with one of each, and what the renderer adds to its copies.
    fn library_to_copy() -> (Database, impl Fn() -> RendererData) {
        let db = db();
        db.restore_parsed_backup(&full_copy()).unwrap();
        let link = |id: &str, provider: &str, media_type: &str, status: &str| RestoredTracking {
            local_media_id: id.into(),
            provider: provider.into(),
            remote_id: 13,
            media_type: media_type.into(),
            title: "One".into(),
            total_count: Some(20),
            last_progress: 7.0,
            status: Some(status.into()),
            score: Some(8.5),
        };
        let renderer = move || RendererData {
            bookmarks: HashMap::from([("backup:77::/1".into(), vec!["/c2".into(), "/c9".into()]), ("backup:77::/2".into(), vec!["/c1".into()])]),
            tracking: vec![link("backup:77::/1", "anilist", "manga", "PLANNING"), link("backup:77::/1", "mal", "manga", "PAUSED")],
            settings: Some(json!({ "preferences": { "themeMode": "light" } })),
            source_settings: Some(json!({ "apk-manga::x::1": { "name": "X", "values": { "lang": "es" } } })),
            logins: Some(json!({ "anilist": { "credentials": { "accessToken": "the-token" } } })),
            source_names: BTreeMap::from([("not-used".into(), "Not used".into())]),
        };
        (db, renderer)
    }

    #[test]
    fn a_copy_has_only_what_was_picked_and_brings_it_back() {
        let (db, renderer) = library_to_copy();
        let copy = |parts| {
            let (parsed, _) = db.export_to_parsed_backup(renderer(), parts).unwrap();
            backup::decode_backup_bytes(&backup::encode_backup_bytes(&parsed).unwrap()).unwrap()
        };
        let library = BackupParts { library: true, ..NOTHING };
        let count = |parts| {
            let c = crate::backup_contents::contents(&copy(parts), &InstalledSources::new());
            assert!(c.created_at.is_some());
            (c.manga, c.outside, c.progress, c.bookmarks, c.tracking, c.categories, c.repos, c.settings, c.source_settings, c.logins.len())
        };
        let repos = DEFAULT_REPOS.len() + 1;
        for (parts, expected) in [
            (library, (1, 0, 0, 0, 0, 0, 0, false, 0, 0)),
            (BackupParts { progress: true, ..library }, (1, 0, 3, 0, 0, 0, 0, false, 0, 0)),
            (BackupParts { progress: true, outside: true, ..library }, (1, 1, 4, 0, 0, 0, 0, false, 0, 0)),
            (BackupParts { bookmarks: true, ..library }, (1, 0, 0, 2, 0, 0, 0, false, 0, 0)),
            (BackupParts { tracking: true, ..library }, (1, 0, 0, 0, 2, 0, 0, false, 0, 0)),
            (BackupParts { categories: true, ..NOTHING }, (0, 0, 0, 0, 0, 1, 0, false, 0, 0)),
            (BackupParts { repos: true, ..NOTHING }, (0, 0, 0, 0, 0, 0, repos, false, 0, 0)),
            (BackupParts { settings: true, ..NOTHING }, (0, 0, 0, 0, 0, 0, 0, true, 0, 0)),
            (BackupParts { source_settings: true, ..NOTHING }, (0, 0, 0, 0, 0, 0, 0, false, 1, 0)),
            (BackupParts { logins: true, ..NOTHING }, (0, 0, 0, 0, 0, 0, 0, false, 0, 1)),
            (BackupParts::USUAL, (1, 1, 4, 3, 2, 1, repos, true, 1, 0)),
        ] {
            assert_eq!(count(parts), expected, "{parts:?}");
        }
        let everything = copy(BackupParts { logins: true, ..BackupParts::USUAL });
        let (changes, summary) = restore_only(&everything, BackupParts { logins: true, ..BackupParts::USUAL });
        assert_eq!(changes, (vec![("One".to_owned(), "Leyendo".to_owned())], 4, 1, 1, 3, 2));
        assert_eq!(summary.logins.unwrap().0["anilist"]["credentials"]["accessToken"], "the-token");
        let links: Vec<_> = summary.tracking.iter().map(|t| (t.provider.as_str(), t.remote_id, t.status.as_deref(), t.score, t.last_progress, t.total_count)).collect();
        assert_eq!(links, [("anilist", 13, Some("PLANNING"), Some(8.5), 7.0, Some(20)), ("mal", 13, Some("PAUSED"), Some(8.5), 7.0, Some(20))]);
        // The name another copy gave to a source that is not here is not lost on the way.
        assert_eq!(everything.manga[0].source_name.as_deref(), Some("Dead Scans"));
        assert_eq!(everything.source_labels, BTreeMap::from([("backup:77".to_owned(), "Dead Scans".to_owned())]));
    }

    #[test]
    fn a_link_to_a_tracker_survives_the_trip() {
        for media_type in ["manga", "anime"] {
            for provider in ["mal", "anilist"] {
                for status in ["CURRENT", "COMPLETED", "PAUSED", "DROPPED", "PLANNING"] {
                    let link = RestoredTracking {
                        local_media_id: "s::/1".into(),
                        provider: provider.into(),
                        remote_id: 5,
                        media_type: media_type.into(),
                        status: Some(status.into()),
                        ..Default::default()
                    };
                    let title = BackupTitle::new("s".into(), "/1".into(), media_type, "", None);
                    assert_eq!(restored_tracking(&title, &exported_tracking(&link).unwrap()), Some(link));
                }
            }
        }
    }
}
