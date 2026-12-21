//! SQLite store + last-write-wins merge engine.
//!
//! Layout: one table per synced entity, every row scoped by `user_id`. Each row
//! keeps the entity JSON (`data`), the client timestamp used for LWW
//! (`updated_at`), a tombstone flag (`deleted`) and a server revision (`rev`).
//!
//! `rev` is a *server-side* monotonic clock (unix ms, strictly increasing across
//! writes and cursor reads). Delta sync (`/api/sync/changes?since=`) compares
//! against `rev`, never against client clocks, so a device that pushes an old
//! record late is still picked up by every other device on its next delta.
//! The clock is shared by all users (a cursor from user A is just a timestamp;
//! it never exposes B's rows because every read filters by `user_id`).
//!
//! Social tables (users, sessions, friends, groups, …) live in the same file;
//! their schema and queries are in `social.rs`.

use std::collections::HashSet;
use std::io::Write;
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use flate2::{write::GzEncoder, Compression};
use rusqlite::{params, Connection, OptionalExtension, Transaction};

use crate::models::*;
use crate::social;

/// Client timestamps further than this into the future are clamped to `now + skew`
/// so one device with a broken clock cannot win every conflict forever.
pub const MAX_FUTURE_SKEW_MS: i64 = 5 * 60 * 1000;

/// Owner of all data written with the legacy `KANIYOMI_SYNC_TOKEN` (and of the
/// whole v1 single-user database after migration).
pub const LEGACY_USER_ID: &str = "legacy-default";

/// v1: single-user tables. v2: `user_id` scoping + social tables.
/// v3: profile customisation/privacy columns on `users`, `shared_extensions`
/// and `direct_media_shares` (added idempotently by `social::migrate`).
/// v4: `title_migrations`. Only adds a table, so the v3 server still opens the database.
const SCHEMA_VERSION: i64 = 4;

/// Limits of a migration record, the same as `RECORD_LIMITS` in `src/lib/migrationRecords.ts`.
const RECORD_ID_LEN: usize = 64;
const RECORD_MEDIA_ID_LEN: usize = 2_048;
const RECORD_AFTER_LEN: usize = 64;
const RECORD_LEN: usize = 8_192;
/// What each user can keep. Past any of the two the oldest go: their titles are long removed everywhere,
/// only what a device offline since then had read in them would stay with the old one.
const RECORDS_PER_USER: usize = 5_000;
const RECORD_BYTES_PER_USER: usize = 4 * 1024 * 1024;

const SYNC_SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS library (
    user_id    TEXT NOT NULL,
    media_id   TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted    INTEGER NOT NULL DEFAULT 0,
    rev        INTEGER NOT NULL,
    data       TEXT,
    PRIMARY KEY (user_id, media_id)
);
CREATE INDEX IF NOT EXISTS library_user_rev ON library(user_id, rev);
CREATE TABLE IF NOT EXISTS progress (
    user_id    TEXT NOT NULL,
    media_id   TEXT NOT NULL,
    item_url   TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    rev        INTEGER NOT NULL,
    data       TEXT NOT NULL,
    PRIMARY KEY (user_id, media_id, item_url)
);
CREATE INDEX IF NOT EXISTS progress_user_rev ON progress(user_id, rev);
CREATE INDEX IF NOT EXISTS progress_user_updated ON progress(user_id, updated_at);
CREATE TABLE IF NOT EXISTS external_repos (
    user_id    TEXT NOT NULL,
    id         TEXT NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted    INTEGER NOT NULL DEFAULT 0,
    rev        INTEGER NOT NULL,
    data       TEXT,
    PRIMARY KEY (user_id, id)
);
CREATE INDEX IF NOT EXISTS external_repos_user_rev ON external_repos(user_id, rev);
CREATE TABLE IF NOT EXISTS title_migrations (
    seq     INTEGER PRIMARY KEY,
    user_id TEXT NOT NULL,
    id      TEXT NOT NULL,
    rev     INTEGER NOT NULL,
    data    TEXT NOT NULL,
    UNIQUE (user_id, id)
);
";

/// v1 → v2, step 1: move the single-user tables out of the way.
const MIGRATE_V1_RENAME: &str = "
DROP INDEX IF EXISTS library_rev;
DROP INDEX IF EXISTS progress_rev;
DROP INDEX IF EXISTS external_repos_rev;
ALTER TABLE library RENAME TO library_v1;
ALTER TABLE progress RENAME TO progress_v1;
ALTER TABLE external_repos RENAME TO external_repos_v1;
";

/// v1 → v2, step 2 (after `SYNC_SCHEMA`): everything belongs to the legacy user.
const MIGRATE_V1_COPY: &str = "
INSERT INTO library (user_id, media_id, updated_at, deleted, rev, data)
    SELECT 'legacy-default', media_id, updated_at, deleted, rev, data FROM library_v1;
INSERT INTO progress (user_id, media_id, item_url, updated_at, rev, data)
    SELECT 'legacy-default', media_id, item_url, updated_at, rev, data FROM progress_v1;
INSERT INTO external_repos (user_id, id, updated_at, deleted, rev, data)
    SELECT 'legacy-default', id, updated_at, deleted, rev, data FROM external_repos_v1;
DROP TABLE library_v1;
DROP TABLE progress_v1;
DROP TABLE external_repos_v1;
";

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

struct Inner {
    conn: Connection,
    /// Highest revision handed out (writes) or exposed (cursor reads).
    last_rev: i64,
}

impl Inner {
    /// Revision for a write: strictly greater than anything already handed out.
    fn next_rev(&mut self, now: i64) -> i64 {
        self.last_rev = now.max(self.last_rev + 1);
        self.last_rev
    }

    /// Cursor for a read. Advancing `last_rev` guarantees every later write gets
    /// `rev > cursor`, so `WHERE rev > :since` never misses a same-millisecond write.
    fn cursor(&mut self, now: i64) -> i64 {
        self.last_rev = now.max(self.last_rev);
        self.last_rev
    }
}

pub struct Db {
    inner: Mutex<Inner>,
}

/// A JSON object, ready to be sent.
pub struct JsonBody {
    pub bytes: Vec<u8>,
    pub gzip: bool,
}

/// Collects a JSON object, compressed as it is written.
enum JsonWriter {
    Plain(Vec<u8>),
    Gzip(GzEncoder<Vec<u8>>),
}

impl JsonWriter {
    fn new(gzip: bool) -> Self {
        if gzip { Self::Gzip(GzEncoder::new(Vec::new(), Compression::fast())) } else { Self::Plain(Vec::new()) }
    }

    fn put(&mut self, text: &str) -> Result<()> {
        match self {
            Self::Plain(out) => out.extend_from_slice(text.as_bytes()),
            Self::Gzip(out) => out.write_all(text.as_bytes())?,
        }
        Ok(())
    }

    /// `"key":[…],` with one element per row of the query, whose columns `element` turns into JSON.
    fn list(&mut self, conn: &Connection, key: &str, sql: &str, user: &str, since: i64, element: impl Fn(&rusqlite::Row<'_>) -> Result<String>) -> Result<()> {
        self.put(&format!("\"{key}\":["))?;
        let mut stmt = conn.prepare_cached(sql)?;
        let mut rows = stmt.query(params![user, since])?;
        let mut first = true;
        while let Some(r) = rows.next()? {
            if !std::mem::take(&mut first) {
                self.put(",")?;
            }
            self.put(&element(r)?)?;
        }
        self.put("],")
    }

    fn finish(self) -> Result<JsonBody> {
        Ok(match self {
            Self::Plain(bytes) => JsonBody { bytes, gzip: false },
            Self::Gzip(out) => JsonBody { bytes: out.finish()?, gzip: true },
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ImportMode {
    /// LWW merge, same as a push.
    Merge,
    /// The backup becomes the canonical state; library entries / repos that are
    /// not in the backup get tombstoned so other devices drop them too.
    Replace,
}

enum Decision {
    Insert,
    Update,
    Unchanged,
    Stale,
}

/// Shared LWW rule. `existing` = (updated_at, deleted, data).
fn decide(existing: Option<(i64, bool, Option<String>)>, ts: i64, data: &str) -> Decision {
    match existing {
        None => Decision::Insert,
        Some((cur_ts, deleted, cur_data)) => {
            if deleted {
                // Resurrect only if the edit happened after the deletion.
                if ts > cur_ts {
                    Decision::Insert
                } else {
                    Decision::Stale
                }
            } else if ts > cur_ts {
                Decision::Update
            } else if ts == cur_ts {
                if cur_data.as_deref() == Some(data) {
                    Decision::Unchanged
                } else {
                    // Same timestamp, different content: arrival order breaks the tie.
                    Decision::Update
                }
            } else {
                Decision::Stale
            }
        }
    }
}

fn bump(stats: &mut EntityStats, d: &Decision) {
    match d {
        Decision::Insert => stats.inserted += 1,
        Decision::Update => stats.updated += 1,
        Decision::Unchanged => stats.unchanged += 1,
        Decision::Stale => stats.stale += 1,
    }
}

fn table_exists(conn: &Connection, name: &str) -> Result<bool> {
    Ok(conn
        .query_row("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1", [name], |_| Ok(()))
        .optional()?
        .is_some())
}

impl Db {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).ok();
        }
        let conn = Connection::open(path).with_context(|| format!("opening {}", path.display()))?;
        Self::init(conn)
    }

    #[cfg(test)]
    pub fn open_in_memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(mut conn: Connection) -> Result<Self> {
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA busy_timeout = 5000;
             PRAGMA cache_size = -2000;",
        )?;
        let version: i64 = conn.pragma_query_value(None, "user_version", |r| r.get(0))?;
        let migrate_v1 = version < 2 && table_exists(&conn, "library")?;
        let tx = conn.transaction()?;
        if migrate_v1 {
            tx.execute_batch(MIGRATE_V1_RENAME)?;
        }
        tx.execute_batch(SYNC_SCHEMA)?;
        tx.execute_batch(social::SCHEMA)?;
        social::migrate(&tx)?;
        if migrate_v1 {
            tx.execute_batch(MIGRATE_V1_COPY)?;
            tracing::info!("database migrated to multi-user schema v{SCHEMA_VERSION}; existing data now belongs to '{LEGACY_USER_ID}'");
        }
        social::ensure_legacy_user(&tx, now_ms())?;
        tx.pragma_update(None, "user_version", SCHEMA_VERSION)?;
        tx.commit()?;
        let last_rev: i64 = conn.query_row(
            "SELECT MAX(r) FROM (
                 SELECT COALESCE(MAX(rev), 0) AS r FROM library
                 UNION ALL SELECT COALESCE(MAX(rev), 0) FROM progress
                 UNION ALL SELECT COALESCE(MAX(rev), 0) FROM external_repos
                 UNION ALL SELECT COALESCE(MAX(rev), 0) FROM title_migrations)",
            [],
            |r| r.get(0),
        )?;
        Ok(Self { inner: Mutex::new(Inner { conn, last_rev }) })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        // A panic while holding the lock leaves SQLite consistent (transactions
        // roll back on drop), so recovering from poisoning is safe.
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Runs `f` with exclusive access to the connection (social queries).
    pub fn with_conn<T>(&self, f: impl FnOnce(&mut Connection) -> Result<T>) -> Result<T> {
        f(&mut self.lock().conn)
    }

    // ── Reads ────────────────────────────────────────────────────────────

    /// `Snapshot` as JSON.
    pub fn snapshot_json(&self, user: &str, gzip: bool) -> Result<JsonBody> {
        let mut g = self.lock();
        let server_time = g.cursor(now_ms());
        json_since(&g.conn, user, None, server_time, "", gzip)
    }

    /// `Changes` as JSON: everything of `user` whose server revision is newer than `since` (tombstones included).
    pub fn changes_json(&self, user: &str, since: i64, gzip: bool) -> Result<JsonBody> {
        let since = since.max(0);
        let mut g = self.lock();
        let server_time = g.cursor(now_ms());
        let head = format!("\"since\":{since},\"full\":{},", since == 0);
        json_since(&g.conn, user, (since > 0).then_some(since), server_time, &head, gzip)
    }

    pub fn snapshot(&self, user: &str) -> Result<Snapshot> {
        self.snapshot_at(user, now_ms())
    }

    pub fn snapshot_at(&self, user: &str, now: i64) -> Result<Snapshot> {
        let mut g = self.lock();
        let server_time = g.cursor(now);
        let mut s = read_since(&g.conn, user, None)?;
        s.server_time = server_time;
        Ok(s)
    }

    #[cfg(test)]
    pub fn changes_since_at(&self, user: &str, since: i64, now: i64) -> Result<Changes> {
        let since = since.max(0);
        let mut g = self.lock();
        let server_time = g.cursor(now);
        let mut snapshot = read_since(&g.conn, user, if since > 0 { Some(since) } else { None })?;
        snapshot.server_time = server_time;
        Ok(Changes { since, full: since == 0, snapshot })
    }

    pub fn export_backup(&self, user: &str) -> Result<Backup> {
        let s = self.snapshot(user)?;
        Ok(Backup {
            format: BACKUP_FORMAT.into(),
            version: BACKUP_VERSION,
            exported_at: s.server_time,
            server_version: env!("CARGO_PKG_VERSION").into(),
            library: s.library,
            progress: s.progress,
            external_repos: s.external_repos,
            migrations: s.migrations,
        })
    }

    /// Server-wide live row counts (all users) for the startup log.
    pub fn counts(&self) -> Result<(i64, i64, i64)> {
        let g = self.lock();
        let c = |sql: &str| -> Result<i64> { Ok(g.conn.query_row(sql, [], |r| r.get(0))?) };
        Ok((
            c("SELECT COUNT(*) FROM library WHERE deleted = 0")?,
            c("SELECT COUNT(*) FROM progress")?,
            c("SELECT COUNT(*) FROM external_repos WHERE deleted = 0")?,
        ))
    }

    // ── Writes ───────────────────────────────────────────────────────────

    /// LWW merge of a device push. Newly added titles / started or completed
    /// chapters & episodes are also recorded in the user's activity feed.
    /// The answer is `PushResult` as JSON, or only `PushSummary` with `brief`: a large library
    /// arrives in many pushes.
    pub fn push(&self, user: &str, payload: &SyncPush, brief: bool, gzip: bool) -> Result<(MergeStats, JsonBody)> {
        let mut g = self.lock();
        let summary = write_push(&mut g, user, payload, now_ms())?;
        let answer = if brief {
            JsonBody { bytes: serde_json::to_vec(&summary)?, gzip: false }
        } else {
            let head = format!("\"stats\":{},", serde_json::to_string(&summary.stats)?);
            json_since(&g.conn, user, None, summary.server_time, &head, gzip)?
        };
        Ok((summary.stats, answer))
    }

    #[cfg(test)]
    pub fn push_at(&self, user: &str, payload: &SyncPush, now: i64) -> Result<PushResult> {
        let mut g = self.lock();
        let summary = write_push(&mut g, user, payload, now)?;
        let mut snapshot = read_since(&g.conn, user, None)?;
        snapshot.server_time = summary.server_time;
        Ok(PushResult { snapshot, stats: summary.stats })
    }


    pub fn import_backup(&self, user: &str, backup: &Backup, mode: ImportMode) -> Result<PushResult> {
        self.import_backup_at(user, backup, mode, now_ms())
    }

    /// Restores a backup into `user`'s data only. Never generates activity events.
    pub fn import_backup_at(&self, user: &str, backup: &Backup, mode: ImportMode, now: i64) -> Result<PushResult> {
        let mut payload = SyncPush {
            library: backup.library.clone(),
            progress: backup.progress.clone(),
            external_repos: backup.external_repos.clone(),
            migrations: backup.migrations.clone(),
            ..Default::default()
        };
        let mut g = self.lock();
        let rev = g.next_rev(now);
        let tx = g.conn.transaction()?;
        let stats = match mode {
            ImportMode::Merge => merge(&tx, user, &payload, now, rev)?.0,
            ImportMode::Replace => {
                // Live ids that the backup does not contain → tombstones.
                let keep_media: HashSet<&str> = backup.library.iter().map(|e| e.media_id.as_str()).collect();
                let keep_repos: HashSet<&str> = backup.external_repos.iter().map(|e| e.id.as_str()).collect();
                let live_media = live_ids(&tx, "SELECT media_id FROM library WHERE user_id = ?1 AND deleted = 0", user)?;
                let live_repos = live_ids(&tx, "SELECT id FROM external_repos WHERE user_id = ?1 AND deleted = 0", user)?;
                payload.deleted_media_ids = live_media
                    .into_iter()
                    .filter(|id| !keep_media.contains(id.as_str()))
                    .map(|id| TombstoneInput::Full { id, deleted_at: Some(now), removed_at: None })
                    .collect();
                payload.deleted_repo_ids = live_repos
                    .into_iter()
                    .filter(|id| !keep_repos.contains(id.as_str()))
                    .map(|id| TombstoneInput::Full { id, deleted_at: Some(now), removed_at: None })
                    .collect();
                // The backup is authoritative: wipe the rows it covers so LWW cannot
                // reject older backup entries, then merge normally.
                {
                    let mut del_lib = tx.prepare_cached("DELETE FROM library WHERE user_id = ?1 AND media_id = ?2")?;
                    for e in &backup.library {
                        del_lib.execute(params![user, e.media_id])?;
                    }
                    let mut del_rep = tx.prepare_cached("DELETE FROM external_repos WHERE user_id = ?1 AND id = ?2")?;
                    for e in &backup.external_repos {
                        del_rep.execute(params![user, e.id])?;
                    }
                }
                tx.execute("DELETE FROM progress WHERE user_id = ?1", [user])?;
                // A migration made after the copy would take away again the titles it brings back.
                tx.execute("DELETE FROM title_migrations WHERE user_id = ?1", [user])?;
                merge(&tx, user, &payload, now, rev)?.0
            }
        };
        tx.commit()?;
        let server_time = g.cursor(now);
        let mut snapshot = read_since(&g.conn, user, None)?;
        snapshot.server_time = server_time;
        Ok(PushResult { snapshot, stats })
    }
}

fn write_push(g: &mut Inner, user: &str, payload: &SyncPush, now: i64) -> Result<PushSummary> {
    let rev = g.next_rev(now);
    let tx = g.conn.transaction()?;
    let (stats, activity) = merge(&tx, user, payload, now, rev)?;
    social::record_sync_activity(&tx, user, activity, now)?;
    tx.commit()?;
    Ok(PushSummary { stats, server_time: g.cursor(now) })
}

fn live_ids(tx: &Transaction<'_>, sql: &str, user: &str) -> Result<Vec<String>> {
    let mut stmt = tx.prepare(sql)?;
    let ids = stmt.query_map([user], |r| r.get::<_, String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(ids)
}

fn clamp(ts: i64, now: i64, clamped: &mut u64) -> i64 {
    let max = now + MAX_FUTURE_SKEW_MS;
    if ts > max {
        *clamped += 1;
        max
    } else {
        ts
    }
}

/// Something worth showing in the activity feed, detected while merging a push.
#[derive(Debug, Clone, PartialEq)]
pub struct ActivityCandidate {
    pub kind: &'static str,
    pub media_type: MediaType,
    pub media_id: String,
    pub media_title: String,
    pub item_name: Option<String>,
    pub thumbnail_url: Option<String>,
    /// Client timestamp of the underlying change (used for recency + ordering).
    pub ts: i64,
}

fn merge(
    tx: &Transaction<'_>,
    user: &str,
    p: &SyncPush,
    now: i64,
    rev: i64,
) -> Result<(MergeStats, Vec<ActivityCandidate>)> {
    let mut st = MergeStats::default();
    let mut activity = Vec::new();
    merge_migrations(tx, user, &p.migrations, now, rev, &mut st)?;
    let quiet: HashSet<&str> = p.quiet_media_ids.iter().map(String::as_str).collect();

    // Library entries.
    {
        let mut get =
            tx.prepare_cached("SELECT updated_at, deleted, data FROM library WHERE user_id = ?1 AND media_id = ?2")?;
        let mut put = tx.prepare_cached(
            "INSERT INTO library (user_id, media_id, updated_at, deleted, rev, data) VALUES (?1, ?2, ?3, 0, ?4, ?5)
             ON CONFLICT(user_id, media_id) DO UPDATE SET updated_at = ?3, deleted = 0, rev = ?4, data = ?5",
        )?;
        for e in &p.library {
            st.library.received += 1;
            let mut e = e.clone();
            e.last_updated_at = clamp(e.last_updated_at, now, &mut st.clamped_timestamps);
            let data = serde_json::to_string(&e)?;
            let existing = get
                .query_row(params![user, e.media_id], |r| Ok((r.get(0)?, r.get::<_, i64>(1)? != 0, r.get(2)?)))
                .optional()?;
            let d = decide(existing, e.last_updated_at, &data);
            if matches!(d, Decision::Insert | Decision::Update) {
                put.execute(params![user, e.media_id, e.last_updated_at, rev, data])?;
            }
            if matches!(d, Decision::Insert) && !quiet.contains(e.media_id.as_str()) {
                activity.push(ActivityCandidate {
                    kind: "added_library",
                    media_type: e.media_type,
                    media_id: e.media_id.clone(),
                    media_title: e.title.clone(),
                    item_name: None,
                    thumbnail_url: e.thumbnail_url.clone(),
                    ts: if e.added_at > 0 { e.added_at } else { e.last_updated_at },
                });
            }
            bump(&mut st.library, &d);
        }
    }

    // Library tombstones (applied after entries; LWW decides between the two).
    {
        let mut get = tx.prepare_cached("SELECT updated_at, deleted FROM library WHERE user_id = ?1 AND media_id = ?2")?;
        // `data` of a deleted title is its true removal date. A server without it writes NULL there.
        let mut kill = tx.prepare_cached(
            "INSERT INTO library (user_id, media_id, updated_at, deleted, rev, data) VALUES (?1, ?2, ?3, 1, ?4, ?5)
             ON CONFLICT(user_id, media_id) DO UPDATE SET updated_at = ?3, deleted = 1, rev = ?4, data = ?5",
        )?;
        for t in &p.deleted_media_ids {
            let (id, ts) = t.resolve(now);
            let ts = clamp(ts, now, &mut st.clamped_timestamps);
            let removed_at = t.removed_at().map(|at| at.min(ts).to_string());
            let existing: Option<(i64, bool)> =
                get.query_row(params![user, id], |r| Ok((r.get(0)?, r.get::<_, i64>(1)? != 0))).optional()?;
            match existing {
                None => {
                    // Remember the deletion so an older copy elsewhere can't resurrect it.
                    kill.execute(params![user, id, ts, rev, removed_at])?;
                    st.library.deleted += 1;
                }
                Some((cur, false)) if ts >= cur => {
                    kill.execute(params![user, id, ts, rev, removed_at])?;
                    st.library.deleted += 1;
                }
                Some((_, false)) => st.library.stale += 1,
                Some((cur, true)) => {
                    if ts > cur {
                        kill.execute(params![user, id, ts, rev, removed_at])?;
                    }
                    st.library.unchanged += 1;
                }
            }
        }
    }

    // Progress entries.
    {
        let mut get = tx.prepare_cached(
            "SELECT updated_at, 0, data FROM progress WHERE user_id = ?1 AND media_id = ?2 AND item_url = ?3",
        )?;
        let mut any_for_media =
            tx.prepare_cached("SELECT EXISTS(SELECT 1 FROM progress WHERE user_id = ?1 AND media_id = ?2)")?;
        let mut put = tx.prepare_cached(
            "INSERT INTO progress (user_id, media_id, item_url, updated_at, rev, data) VALUES (?1, ?2, ?3, ?4, ?5, ?6)
             ON CONFLICT(user_id, media_id, item_url) DO UPDATE SET updated_at = ?4, rev = ?5, data = ?6",
        )?;
        for e in &p.progress {
            st.progress.received += 1;
            let mut e = e.clone();
            e.updated_at = clamp(e.updated_at, now, &mut st.clamped_timestamps);
            let data = serde_json::to_string(&e)?;
            let existing: Option<(i64, bool, Option<String>)> = get
                .query_row(params![user, e.media_id, e.item_url], |r| {
                    Ok((r.get(0)?, r.get::<_, i64>(1)? != 0, r.get(2)?))
                })
                .optional()?;
            let was_completed = existing
                .as_ref()
                .and_then(|(_, _, d)| d.as_deref())
                .and_then(|d| serde_json::from_str::<serde_json::Value>(d).ok())
                .and_then(|v| v["completed"].as_bool())
                .unwrap_or(false);
            let d = decide(existing, e.updated_at, &data);
            if matches!(d, Decision::Insert | Decision::Update) {
                // Read before a migration or a restore brought it here: friends already know, or it is old.
                let carried = e.extra.get("carriedAt").and_then(serde_json::Value::as_i64).is_some_and(|at| at >= e.updated_at);
                let kind = if carried {
                    None
                } else if e.completed && !was_completed {
                    Some("completed_item")
                } else if matches!(d, Decision::Insert)
                    && !e.completed
                    && !any_for_media.query_row(params![user, e.media_id], |r| r.get::<_, bool>(0))?
                {
                    Some("started")
                } else {
                    None
                };
                put.execute(params![user, e.media_id, e.item_url, e.updated_at, rev, data])?;
                if let Some(kind) = kind {
                    activity.push(ActivityCandidate {
                        kind,
                        media_type: e.media_type,
                        media_id: e.media_id.clone(),
                        media_title: e.media_title.clone(),
                        item_name: Some(e.item_name.clone()),
                        thumbnail_url: e.thumbnail_url.clone(),
                        ts: e.updated_at,
                    });
                }
            }
            bump(&mut st.progress, &d);
        }
    }

    // External repos.
    {
        let mut get =
            tx.prepare_cached("SELECT updated_at, deleted, data FROM external_repos WHERE user_id = ?1 AND id = ?2")?;
        let mut put = tx.prepare_cached(
            "INSERT INTO external_repos (user_id, id, updated_at, deleted, rev, data) VALUES (?1, ?2, ?3, 0, ?4, ?5)
             ON CONFLICT(user_id, id) DO UPDATE SET updated_at = ?3, deleted = 0, rev = ?4, data = ?5",
        )?;
        for e in &p.external_repos {
            st.external_repos.received += 1;
            let mut e = e.clone();
            if let Some(u) = e.updated_at {
                e.updated_at = Some(clamp(u, now, &mut st.clamped_timestamps));
            } else {
                e.added_at = clamp(e.added_at, now, &mut st.clamped_timestamps);
            }
            let ts = e.effective_ts();
            let data = serde_json::to_string(&e)?;
            let existing = get
                .query_row(params![user, e.id], |r| Ok((r.get(0)?, r.get::<_, i64>(1)? != 0, r.get(2)?)))
                .optional()?;
            let d = decide(existing, ts, &data);
            if matches!(d, Decision::Insert | Decision::Update) {
                put.execute(params![user, e.id, ts, rev, data])?;
            }
            bump(&mut st.external_repos, &d);
        }
    }

    // Repo tombstones.
    {
        let mut get = tx.prepare_cached("SELECT updated_at, deleted FROM external_repos WHERE user_id = ?1 AND id = ?2")?;
        let mut kill = tx.prepare_cached(
            "INSERT INTO external_repos (user_id, id, updated_at, deleted, rev, data) VALUES (?1, ?2, ?3, 1, ?4, NULL)
             ON CONFLICT(user_id, id) DO UPDATE SET updated_at = ?3, deleted = 1, rev = ?4, data = NULL",
        )?;
        for t in &p.deleted_repo_ids {
            let (id, ts) = t.resolve(now);
            let ts = clamp(ts, now, &mut st.clamped_timestamps);
            let existing: Option<(i64, bool)> =
                get.query_row(params![user, id], |r| Ok((r.get(0)?, r.get::<_, i64>(1)? != 0))).optional()?;
            match existing {
                None => {
                    kill.execute(params![user, id, ts, rev])?;
                    st.external_repos.deleted += 1;
                }
                Some((cur, false)) if ts >= cur => {
                    kill.execute(params![user, id, ts, rev])?;
                    st.external_repos.deleted += 1;
                }
                Some((_, false)) => st.external_repos.stale += 1,
                Some((cur, true)) => {
                    if ts > cur {
                        kill.execute(params![user, id, ts, rev])?;
                    }
                    st.external_repos.unchanged += 1;
                }
            }
        }
    }

    st.conflicts = st.library.stale + st.progress.stale + st.external_repos.stale;
    Ok((st, activity))
}

/// A record that can be stored, with its date never in the future, or `None`. Its unknown fields stay.
fn valid_migration(record: &serde_json::Value, now: i64, clamped: &mut u64) -> Option<(String, String)> {
    // As JavaScript counts them, so both sides agree on what fits.
    let len = |s: &str| s.encode_utf16().count();
    let text = |v: Option<&serde_json::Value>, max: usize| v?.as_str().filter(|s| !s.is_empty() && len(s) <= max).map(str::to_owned);
    let id = text(record.get("id"), RECORD_ID_LEN)?;
    let from = text(record.get("from"), RECORD_MEDIA_ID_LEN)?;
    let to = text(record.get("to"), RECORD_MEDIA_ID_LEN)?;
    let at = record.get("at")?.as_f64().filter(|at| *at >= 1.0)? as i64;
    if from == to {
        return None;
    }
    if let Some(after) = record.get("after") {
        let after = after.as_array().filter(|a| a.len() <= RECORD_AFTER_LEN)?;
        if after.iter().any(|a| text(Some(a), RECORD_ID_LEN).is_none()) {
            return None;
        }
    }
    let mut record = record.clone();
    record["at"] = clamp(at, now, clamped).into();
    let data = record.to_string();
    (len(&data) <= RECORD_LEN).then_some((id, data))
}

/// Migration records are only added: the first one with an id stays as it is, so sending it again, or from
/// two devices, changes nothing. What they mean together is decided by the apps.
fn merge_migrations(tx: &Transaction<'_>, user: &str, records: &[serde_json::Value], now: i64, rev: i64, st: &mut MergeStats) -> Result<()> {
    let mut put = tx.prepare_cached("INSERT INTO title_migrations (user_id, id, rev, data) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(user_id, id) DO NOTHING")?;
    for record in records {
        st.migrations.received += 1;
        match valid_migration(record, now, &mut st.clamped_timestamps) {
            None => st.migrations.stale += 1,
            Some((id, data)) if put.execute(params![user, id, rev, data])? > 0 => st.migrations.inserted += 1,
            Some(_) => st.migrations.unchanged += 1,
        }
    }
    if st.migrations.inserted > 0 {
        st.migrations.deleted += tx.execute(
            "DELETE FROM title_migrations WHERE seq IN (
                 SELECT seq FROM (
                     SELECT seq, ROW_NUMBER() OVER newest AS n, SUM(LENGTH(CAST(data AS BLOB))) OVER newest AS bytes
                     FROM title_migrations WHERE user_id = ?1 WINDOW newest AS (ORDER BY seq DESC))
                 WHERE n > ?2 OR bytes > ?3)",
            params![user, RECORDS_PER_USER as i64, RECORD_BYTES_PER_USER as i64],
        )? as u64;
    }
    Ok(())
}

/// The same as `read_since` in JSON, after `head` (more members of the object). The stored rows are already
/// JSON and go out as they are, one by one: 100,000 chapters are 50 MB, which must never be in memory at once.
fn json_since(conn: &Connection, user: &str, since: Option<i64>, server_time: i64, head: &str, gzip: bool) -> Result<JsonBody> {
    let since = since.unwrap_or(i64::MIN);
    let mut out = JsonWriter::new(gzip);
    out.put("{")?;
    out.put(head)?;
    let data = |r: &rusqlite::Row<'_>| Ok(r.get::<_, String>(0)?);
    out.list(
        conn,
        "library",
        "SELECT data FROM library WHERE user_id = ?1 AND rev > ?2 AND deleted = 0 AND data IS NOT NULL ORDER BY updated_at DESC, media_id",
        user,
        since,
        data,
    )?;
    out.list(conn, "progress", "SELECT data FROM progress WHERE user_id = ?1 AND rev > ?2 ORDER BY updated_at DESC, media_id, item_url", user, since, data)?;
    out.list(
        conn,
        "externalRepos",
        "SELECT data FROM external_repos WHERE user_id = ?1 AND rev > ?2 AND deleted = 0 AND data IS NOT NULL ORDER BY id",
        user,
        since,
        data,
    )?;
    out.list(
        conn,
        "deletedMediaIds",
        "SELECT media_id, updated_at, data FROM library WHERE user_id = ?1 AND rev > ?2 AND deleted <> 0 ORDER BY updated_at DESC, media_id",
        user,
        since,
        |r| Ok(serde_json::to_string(&media_tombstone(r.get(0)?, r.get(1)?, r.get(2)?))?),
    )?;
    out.list(
        conn,
        "deletedRepoIds",
        "SELECT id, updated_at FROM external_repos WHERE user_id = ?1 AND rev > ?2 AND deleted <> 0 ORDER BY id",
        user,
        since,
        |r| Ok(serde_json::to_string(&RepoTombstone { id: r.get(0)?, deleted_at: r.get(1)? })?),
    )?;
    out.list(conn, "migrations", "SELECT data FROM title_migrations WHERE user_id = ?1 AND rev > ?2 ORDER BY seq", user, since, data)?;
    out.put(&format!("\"serverTime\":{server_time}}}"))?;
    out.finish()
}

fn media_tombstone(media_id: String, deleted_at: i64, data: Option<String>) -> MediaTombstone {
    MediaTombstone { media_id, deleted_at, removed_at: data.and_then(|at| at.parse().ok()) }
}

/// Reads `user`'s rows (optionally only `rev > since`). `None` = full state.
fn read_since(conn: &Connection, user: &str, since: Option<i64>) -> Result<Snapshot> {
    let since = since.unwrap_or(i64::MIN);
    let mut s = Snapshot::default();

    let mut stmt = conn.prepare_cached(
        "SELECT media_id, updated_at, deleted, data FROM library WHERE user_id = ?1 AND rev > ?2
         ORDER BY updated_at DESC, media_id",
    )?;
    let mut rows = stmt.query(params![user, since])?;
    while let Some(r) = rows.next()? {
        let id: String = r.get(0)?;
        let ts: i64 = r.get(1)?;
        if r.get::<_, i64>(2)? != 0 {
            s.deleted_media_ids.push(media_tombstone(id, ts, r.get(3)?));
        } else if let Some(data) = r.get::<_, Option<String>>(3)? {
            s.library.push(serde_json::from_str(&data).with_context(|| format!("library row {id}"))?);
        }
    }

    let mut stmt = conn.prepare_cached(
        "SELECT data FROM progress WHERE user_id = ?1 AND rev > ?2 ORDER BY updated_at DESC, media_id, item_url",
    )?;
    let mut rows = stmt.query(params![user, since])?;
    while let Some(r) = rows.next()? {
        let data: String = r.get(0)?;
        s.progress.push(serde_json::from_str(&data)?);
    }

    let mut stmt = conn.prepare_cached(
        "SELECT id, updated_at, deleted, data FROM external_repos WHERE user_id = ?1 AND rev > ?2 ORDER BY id",
    )?;
    let mut rows = stmt.query(params![user, since])?;
    while let Some(r) = rows.next()? {
        let id: String = r.get(0)?;
        let ts: i64 = r.get(1)?;
        if r.get::<_, i64>(2)? != 0 {
            s.deleted_repo_ids.push(RepoTombstone { id, deleted_at: ts });
        } else if let Some(data) = r.get::<_, Option<String>>(3)? {
            s.external_repos.push(serde_json::from_str(&data)?);
        }
    }

    let mut stmt = conn.prepare_cached("SELECT data FROM title_migrations WHERE user_id = ?1 AND rev > ?2 ORDER BY seq")?;
    let mut rows = stmt.query(params![user, since])?;
    while let Some(r) = rows.next()? {
        s.migrations.push(serde_json::from_str(&r.get::<_, String>(0)?)?);
    }
    Ok(s)
}

// ─────────────────────────────────────────────────────────────────────────────

#[cfg(test)]
pub mod tests {
    use super::*;
    use serde_json::Map;

    pub fn lib(id: &str, title: &str, ts: i64) -> LibraryEntry {
        LibraryEntry {
            media_id: id.into(),
            source_id: "mangadex-en".into(),
            media_type: MediaType::Manga,
            url: format!("/title/{id}"),
            title: title.into(),
            thumbnail_url: None,
            author: None,
            status: Some(MediaStatus::Ongoing),
            category: "Default".into(),
            added_at: 1,
            last_updated_at: ts,
            unread_count: None,
            extra: Map::new(),
        }
    }

    pub fn prog(media: &str, item: &str, pos: f64, ts: i64) -> ProgressEntry {
        ProgressEntry {
            media_id: media.into(),
            source_id: "mangadex-en".into(),
            media_type: MediaType::Manga,
            media_title: "T".into(),
            media_url: "/t".into(),
            thumbnail_url: None,
            item_url: item.into(),
            item_name: "Ch".into(),
            item_number: 1.5,
            position: pos,
            total: 20.0,
            completed: false,
            updated_at: ts,
            extra: Map::new(),
        }
    }

    pub fn repo(id: &str, enabled: bool, added: i64, updated: Option<i64>) -> ExternalRepoConfig {
        ExternalRepoConfig {
            id: id.into(),
            name: "Keiyoushi".into(),
            url: "https://raw.githubusercontent.com/keiyoushi/extensions/repo/index.pb".into(),
            media_type: MediaType::Manga,
            format: RepoFormat::Pb,
            enabled,
            added_at: added,
            updated_at: updated,
            extra: Map::new(),
        }
    }

    pub const NOW: i64 = 1_800_000_000_000;
    /// Test user that owns the data in single-user style tests.
    pub const U: &str = "u1";

    #[test]
    fn snapshot_of_empty_db() {
        let db = Db::open_in_memory().unwrap();
        let s = db.snapshot_at(U, NOW).unwrap();
        assert!(s.library.is_empty() && s.progress.is_empty() && s.external_repos.is_empty());
        assert_eq!(s.server_time, NOW);
    }

    #[test]
    fn push_inserts_then_lww_newer_wins_older_is_stale() {
        let db = Db::open_in_memory().unwrap();
        let r = db
            .push_at(U, &SyncPush { library: vec![lib("a", "v1", 100)], ..Default::default() }, NOW)
            .unwrap();
        assert_eq!(r.stats.library.inserted, 1);
        assert_eq!(r.snapshot.library.len(), 1);

        // Newer edit from device B wins.
        let r = db
            .push_at(U, &SyncPush { library: vec![lib("a", "v2", 200)], ..Default::default() }, NOW + 1)
            .unwrap();
        assert_eq!(r.stats.library.updated, 1);
        assert_eq!(r.snapshot.library[0].title, "v2");

        // Older edit from offline device C loses.
        let r = db
            .push_at(U, &SyncPush { library: vec![lib("a", "old", 150)], ..Default::default() }, NOW + 2)
            .unwrap();
        assert_eq!(r.stats.library.stale, 1);
        assert_eq!(r.stats.conflicts, 1);
        assert_eq!(r.snapshot.library[0].title, "v2");

        // Identical re-push is a no-op.
        let r = db
            .push_at(U, &SyncPush { library: vec![lib("a", "v2", 200)], ..Default::default() }, NOW + 3)
            .unwrap();
        assert_eq!(r.stats.library.unchanged, 1);
    }

    #[test]
    fn progress_lww_is_per_media_and_item() {
        let db = Db::open_in_memory().unwrap();
        let p = SyncPush {
            progress: vec![prog("a", "/ch1", 3.0, 100), prog("a", "/ch2", 7.0, 100)],
            ..Default::default()
        };
        assert_eq!(db.push_at(U, &p, NOW).unwrap().stats.progress.inserted, 2);

        let p = SyncPush {
            progress: vec![prog("a", "/ch1", 12.0, 300), prog("a", "/ch2", 1.0, 50)],
            ..Default::default()
        };
        let r = db.push_at(U, &p, NOW + 1).unwrap();
        assert_eq!(r.stats.progress.updated, 1);
        assert_eq!(r.stats.progress.stale, 1);
        let ch1 = r.snapshot.progress.iter().find(|e| e.item_url == "/ch1").unwrap();
        let ch2 = r.snapshot.progress.iter().find(|e| e.item_url == "/ch2").unwrap();
        assert_eq!(ch1.position, 12.0);
        assert_eq!(ch2.position, 7.0);
    }

    #[test]
    fn tombstones_delete_and_block_stale_resurrection() {
        let db = Db::open_in_memory().unwrap();
        db.push_at(U, &SyncPush { library: vec![lib("a", "x", 100), lib("b", "y", 100)], ..Default::default() }, NOW)
            .unwrap();

        let r = db
            .push_at(
                U,
                &SyncPush {
                    deleted_media_ids: vec![TombstoneInput::Full { id: "a".into(), deleted_at: Some(200), removed_at: None }],
                    ..Default::default()
                },
                NOW + 1,
            )
            .unwrap();
        assert_eq!(r.stats.library.deleted, 1);
        assert_eq!(r.snapshot.library.len(), 1);
        assert_eq!(r.snapshot.deleted_media_ids, vec![MediaTombstone { media_id: "a".into(), deleted_at: 200, removed_at: None }]);

        // An offline device still has the old copy → must not come back.
        let r = db
            .push_at(U, &SyncPush { library: vec![lib("a", "x", 150)], ..Default::default() }, NOW + 2)
            .unwrap();
        assert_eq!(r.stats.library.stale, 1);
        assert!(r.snapshot.library.iter().all(|e| e.media_id != "a"));

        // Re-adding it later (newer than the deletion) resurrects it.
        let r = db
            .push_at(U, &SyncPush { library: vec![lib("a", "back", 300)], ..Default::default() }, NOW + 3)
            .unwrap();
        assert_eq!(r.stats.library.inserted, 1);
        assert!(r.snapshot.deleted_media_ids.is_empty());

        // A tombstone older than the live copy is stale.
        let r = db
            .push_at(
                U,
                &SyncPush {
                    deleted_media_ids: vec![TombstoneInput::Full { id: "a".into(), deleted_at: Some(250), removed_at: None }],
                    ..Default::default()
                },
                NOW + 4,
            )
            .unwrap();
        assert_eq!(r.stats.library.stale, 1);
        assert_eq!(r.snapshot.library.len(), 2);

        // Bare-string tombstone = deleted "now".
        let r = db
            .push_at(U, &SyncPush { deleted_media_ids: vec![TombstoneInput::Id("b".into())], ..Default::default() }, NOW + 5)
            .unwrap();
        assert_eq!(r.stats.library.deleted, 1);
        assert!(r.snapshot.deleted_media_ids.iter().any(|t| t.media_id == "b" && t.deleted_at == NOW + 5));
    }

    #[test]
    fn external_repos_lww_and_tombstones() {
        let db = Db::open_in_memory().unwrap();
        db.push_at(U, &SyncPush { external_repos: vec![repo("k", true, 100, None)], ..Default::default() }, NOW)
            .unwrap();
        // Toggle with updatedAt → newer wins.
        let r = db
            .push_at(U, &SyncPush { external_repos: vec![repo("k", false, 100, Some(500))], ..Default::default() }, NOW + 1)
            .unwrap();
        assert_eq!(r.stats.external_repos.updated, 1);
        assert!(!r.snapshot.external_repos[0].enabled);
        // Client without updatedAt (ts = addedAt = 100 < 500) loses.
        let r = db
            .push_at(U, &SyncPush { external_repos: vec![repo("k", true, 100, None)], ..Default::default() }, NOW + 2)
            .unwrap();
        assert_eq!(r.stats.external_repos.stale, 1);
        let r = db
            .push_at(U, &SyncPush { deleted_repo_ids: vec![TombstoneInput::Id("k".into())], ..Default::default() }, NOW + 3)
            .unwrap();
        assert!(r.snapshot.external_repos.is_empty());
        assert_eq!(r.snapshot.deleted_repo_ids.len(), 1);
    }

    #[test]
    fn future_timestamps_are_clamped() {
        let db = Db::open_in_memory().unwrap();
        let r = db
            .push_at(U, &SyncPush { library: vec![lib("a", "x", NOW + 10 * MAX_FUTURE_SKEW_MS)], ..Default::default() }, NOW)
            .unwrap();
        assert_eq!(r.stats.clamped_timestamps, 1);
        assert_eq!(r.snapshot.library[0].last_updated_at, NOW + MAX_FUTURE_SKEW_MS);
    }

    #[test]
    fn delta_sync_returns_only_newer_server_revisions() {
        let db = Db::open_in_memory().unwrap();
        db.push_at(
            U,
            &SyncPush {
                library: vec![lib("a", "x", 100), lib("b", "y", 100)],
                progress: vec![prog("a", "/1", 1.0, 100)],
                ..Default::default()
            },
            NOW,
        )
        .unwrap();

        let full = db.changes_since_at(U, 0, NOW).unwrap();
        assert!(full.full);
        assert_eq!(full.snapshot.library.len(), 2);
        let cursor = full.snapshot.server_time;

        // Nothing new → empty delta.
        let d = db.changes_since_at(U, cursor, NOW).unwrap();
        assert!(d.snapshot.library.is_empty() && d.snapshot.progress.is_empty());

        // Same-millisecond write after the cursor read must still be visible.
        db.push_at(
            U,
            &SyncPush {
                library: vec![lib("b", "y2", 200)],
                // An *old* client timestamp pushed late is still a server-side change.
                progress: vec![prog("c", "/9", 4.0, 5)],
                deleted_media_ids: vec![TombstoneInput::Full { id: "a".into(), deleted_at: Some(300), removed_at: None }],
                ..Default::default()
            },
            NOW,
        )
        .unwrap();
        let d = db.changes_since_at(U, cursor, NOW).unwrap();
        assert!(!d.full);
        assert_eq!(d.snapshot.library.len(), 1);
        assert_eq!(d.snapshot.library[0].title, "y2");
        assert_eq!(d.snapshot.progress.len(), 1);
        assert_eq!(d.snapshot.progress[0].media_id, "c");
        assert_eq!(d.snapshot.deleted_media_ids.len(), 1);
        assert!(d.snapshot.server_time > cursor);

        // Stale pushes don't touch rev → don't show up in deltas.
        let cursor2 = d.snapshot.server_time;
        db.push_at(U, &SyncPush { library: vec![lib("b", "old", 1)], ..Default::default() }, NOW + 10).unwrap();
        let d = db.changes_since_at(U, cursor2, NOW + 10).unwrap();
        assert!(d.snapshot.library.is_empty());
    }

    #[test]
    fn backup_roundtrip_merge_and_replace() {
        let db = Db::open_in_memory().unwrap();
        db.push_at(
            U,
            &SyncPush {
                library: vec![lib("a", "x", 100), lib("b", "y", 100)],
                progress: vec![prog("a", "/1", 1.0, 100)],
                external_repos: vec![repo("k", true, 1, None)],
                ..Default::default()
            },
            NOW,
        )
        .unwrap();
        let backup = db.export_backup(U).unwrap();
        assert_eq!(backup.format, BACKUP_FORMAT);
        let json = serde_json::to_string(&backup).unwrap();

        // Merge into a fresh server reproduces the same data.
        let other = Db::open_in_memory().unwrap();
        let parsed: Backup = serde_json::from_str(&json).unwrap();
        let r = other.import_backup_at(U, &parsed, ImportMode::Merge, NOW).unwrap();
        assert_eq!(r.stats.library.inserted, 2);
        assert_eq!(r.stats.progress.inserted, 1);
        assert_eq!(r.snapshot.library, db.snapshot(U).unwrap().library);

        // Merge is idempotent.
        let r = other.import_backup_at(U, &parsed, ImportMode::Merge, NOW + 1).unwrap();
        assert_eq!(r.stats.library.unchanged, 2);

        // Replace: newer server edits are overwritten, missing entries tombstoned.
        db.push_at(
            U,
            &SyncPush { library: vec![lib("a", "newer", 900), lib("c", "z", 900)], ..Default::default() },
            NOW + 2,
        )
        .unwrap();
        let r = db.import_backup_at(U, &parsed, ImportMode::Replace, NOW + 3).unwrap();
        let titles: Vec<_> = r.snapshot.library.iter().map(|e| e.title.as_str()).collect();
        assert!(titles.contains(&"x") && titles.contains(&"y") && !titles.contains(&"z"));
        assert!(r.snapshot.deleted_media_ids.iter().any(|t| t.media_id == "c"));
        assert_eq!(r.snapshot.progress.len(), 1);
    }

    #[test]
    fn persists_across_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sync.db");
        {
            let db = Db::open(&path).unwrap();
            db.push_at(U, &SyncPush { library: vec![lib("a", "x", 100)], ..Default::default() }, NOW).unwrap();
        }
        let db = Db::open(&path).unwrap();
        assert_eq!(db.counts().unwrap(), (1, 0, 0));
        // Revision clock resumes from disk, not from zero.
        assert!(db.lock().last_rev >= NOW);
    }

    #[test]
    fn users_are_isolated() {
        let db = Db::open_in_memory().unwrap();
        db.push_at(
            "alice",
            &SyncPush {
                library: vec![lib("a", "Alice's", 100)],
                progress: vec![prog("a", "/1", 3.0, 100)],
                external_repos: vec![repo("k", true, 1, None)],
                ..Default::default()
            },
            NOW,
        )
        .unwrap();
        // Bob pushes the *same* media id with an older timestamp: no conflict, separate rows.
        let r = db
            .push_at("bob", &SyncPush { library: vec![lib("a", "Bob's", 50)], ..Default::default() }, NOW + 1)
            .unwrap();
        assert_eq!(r.stats.library.inserted, 1);
        assert_eq!(r.stats.conflicts, 0);
        assert_eq!(r.snapshot.library[0].title, "Bob's");
        assert!(r.snapshot.progress.is_empty() && r.snapshot.external_repos.is_empty());

        // Bob's tombstone and replace-import never touch Alice.
        db.push_at("bob", &SyncPush { deleted_media_ids: vec![TombstoneInput::Id("a".into())], ..Default::default() }, NOW + 2)
            .unwrap();
        db.import_backup_at("bob", &db.export_backup("bob").unwrap(), ImportMode::Replace, NOW + 3).unwrap();
        let a = db.snapshot_at("alice", NOW + 4).unwrap();
        assert_eq!(a.library.len(), 1);
        assert_eq!(a.library[0].title, "Alice's");
        assert_eq!(a.progress.len(), 1);
        assert_eq!(a.external_repos.len(), 1);
        assert!(a.deleted_media_ids.is_empty());
        // Deltas are scoped too.
        let d = db.changes_since_at("alice", NOW + 1, NOW + 5).unwrap();
        assert!(d.snapshot.library.is_empty() && d.snapshot.deleted_media_ids.is_empty());
        assert!(db.export_backup("carol").unwrap().library.is_empty());
    }

    #[test]
    fn migrates_v1_single_user_db_to_legacy_user() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("v1.db");
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(
                "CREATE TABLE library (media_id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL,
                     deleted INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL, data TEXT);
                 CREATE INDEX library_rev ON library(rev);
                 CREATE TABLE progress (media_id TEXT NOT NULL, item_url TEXT NOT NULL, updated_at INTEGER NOT NULL,
                     rev INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (media_id, item_url));
                 CREATE INDEX progress_rev ON progress(rev);
                 CREATE TABLE external_repos (id TEXT PRIMARY KEY, updated_at INTEGER NOT NULL,
                     deleted INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL, data TEXT);
                 CREATE INDEX external_repos_rev ON external_repos(rev);
                 PRAGMA user_version = 1;",
            )
            .unwrap();
            let e = serde_json::to_string(&lib("a", "Old", 100)).unwrap();
            let p = serde_json::to_string(&prog("a", "/1", 2.0, 100)).unwrap();
            c.execute("INSERT INTO library VALUES ('a', 100, 0, ?1, ?2)", params![NOW, e]).unwrap();
            c.execute("INSERT INTO library VALUES ('gone', 90, 1, ?1, NULL)", params![NOW]).unwrap();
            c.execute("INSERT INTO progress VALUES ('a', '/1', 100, ?1, ?2)", params![NOW, p]).unwrap();
        }
        let db = Db::open(&path).unwrap();
        let s = db.snapshot_at(LEGACY_USER_ID, NOW + 1).unwrap();
        assert_eq!(s.library[0].title, "Old");
        assert_eq!(s.progress.len(), 1);
        assert_eq!(s.deleted_media_ids[0].media_id, "gone");
        assert!(db.lock().last_rev >= NOW);
        let v: i64 = db.lock().conn.pragma_query_value(None, "user_version", |r| r.get(0)).unwrap();
        assert_eq!(v, SCHEMA_VERSION);
        drop(db);
        // Reopening a v2 database is a no-op.
        let db = Db::open(&path).unwrap();
        assert_eq!(db.snapshot(LEGACY_USER_ID).unwrap().library.len(), 1);
    }

    /// A database created by the previous (v2) release: old `users` table
    /// without the profile/privacy columns and no sharing tables.
    #[test]
    fn migrates_v2_db_adding_profile_columns_and_share_tables() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("v2.db");
        {
            let c = Connection::open(&path).unwrap();
            c.execute_batch(SYNC_SCHEMA).unwrap();
            c.execute_batch(
                "CREATE TABLE users (
                     id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, display_name TEXT NOT NULL,
                     password_hash TEXT NOT NULL, avatar_url TEXT, bio TEXT NOT NULL DEFAULT '',
                     role TEXT NOT NULL DEFAULT 'member', friend_code TEXT NOT NULL UNIQUE,
                     share_activity INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
                 CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL,
                     label TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL);
                 INSERT INTO users VALUES ('u1', 'alice', 'Alice', 'phc', 'preset:crab', 'hola', 'admin', 'AAAA-BBBB', 0, 5);
                 INSERT INTO sessions VALUES ('digest', 'u1', 'old device', 6);
                 PRAGMA user_version = 2;",
            )
            .unwrap();
            let e = serde_json::to_string(&lib("m1", "Berserk", 100)).unwrap();
            c.execute("INSERT INTO library VALUES ('u1', 'm1', 100, 0, ?1, ?2)", params![NOW, e]).unwrap();
        }
        for _ in 0..2 {
            // Second open: migration is a no-op.
            let db = Db::open(&path).unwrap();
            db.with_conn(|c| {
                let cols: Vec<String> = c
                    .prepare("SELECT name FROM pragma_table_info('users')")?
                    .query_map([], |r| r.get(0))?
                    .collect::<rusqlite::Result<_>>()?;
                for col in ["banner_color", "share_favorites", "share_stats", "share_extensions"] {
                    assert_eq!(cols.iter().filter(|c| *c == col).count(), 1, "{col} in {cols:?}");
                }
                assert!(table_exists(c, "shared_extensions")? && table_exists(c, "direct_media_shares")?);
                // Existing account, session and data survive with sane defaults.
                let p = social::profile(c, "u1", "u1")?;
                assert_eq!((p.username.as_str(), p.bio.as_str(), p.avatar_url.as_deref()), ("alice", "hola", Some("preset:crab")));
                assert!(!p.share_activity, "existing values are kept");
                assert_eq!(p.banner_color, social::DEFAULT_BANNER_COLOR);
                assert!(p.share_favorites && p.share_stats && p.share_extensions);
                assert_eq!(p.stats.manga_in_library, 1);
                assert_eq!(social::session_user(c, "digest")?.unwrap().id, "u1");
                assert_eq!(social::login_lookup(c, "ALICE")?.unwrap(), ("u1".to_string(), "phc".to_string()));
                let v: i64 = c.pragma_query_value(None, "user_version", |r| r.get(0))?;
                assert_eq!(v, SCHEMA_VERSION);
                Ok(())
            })
            .unwrap();
            assert_eq!(db.snapshot(LEGACY_USER_ID).unwrap().library.len(), 0);
            assert_eq!(db.snapshot("u1").unwrap().library[0].title, "Berserk");
        }
    }

    #[test]
    fn merge_detects_activity_candidates() {
        let db = Db::open_in_memory().unwrap();
        let mut g = db.lock();
        let tx = g.conn.transaction().unwrap();
        let mut done = prog("a", "/2", 20.0, 200);
        done.completed = true;
        let (_, acts) = merge(
            &tx,
            U,
            &SyncPush { library: vec![lib("a", "x", 100)], progress: vec![prog("a", "/1", 3.0, 100), done.clone()], ..Default::default() },
            NOW,
            1,
        )
        .unwrap();
        let kinds: Vec<_> = acts.iter().map(|a| a.kind).collect();
        assert_eq!(kinds, ["added_library", "started", "completed_item"]);
        // Re-pushing an already completed item (newer ts) is not a new completion.
        done.updated_at = 300;
        let (_, acts) = merge(&tx, U, &SyncPush { progress: vec![done], ..Default::default() }, NOW, 2).unwrap();
        assert!(acts.is_empty());
    }

    fn migration(id: &str, from: &str, to: &str, at: i64) -> serde_json::Value {
        serde_json::json!({ "id": id, "from": from, "to": to, "at": at })
    }
    fn push_migrations(db: &Db, user: &str, migrations: Vec<serde_json::Value>, now: i64) -> PushResult {
        db.push_at(user, &SyncPush { migrations, ..Default::default() }, now).unwrap()
    }
    fn ids(s: &Snapshot) -> Vec<&str> {
        s.migrations.iter().map(|m| m["id"].as_str().unwrap()).collect()
    }

    #[test]
    fn migration_records_are_added_once_and_never_change() {
        let db = Db::open_in_memory().unwrap();
        let mut first = migration("m1", "a::/1", "b::/1", 500);
        first["future"] = serde_json::json!({ "kept": true });
        let r = push_migrations(&db, U, vec![first.clone(), migration("m2", "b::/1", "c::/1", NOW + 10 * MAX_FUTURE_SKEW_MS)], NOW);
        assert_eq!((r.stats.migrations.received, r.stats.migrations.inserted), (2, 2));
        assert_eq!(r.snapshot.migrations[0], first, "fields it does not know survive");
        assert_eq!(r.snapshot.migrations[1]["at"], NOW + MAX_FUTURE_SKEW_MS, "a date in the future is brought back");

        // Sent again, or another one with the same id: the first stays.
        let r = push_migrations(&db, U, vec![first.clone(), migration("m1", "a::/1", "z::/1", 900)], NOW + 1);
        assert_eq!((r.stats.migrations.unchanged, r.stats.migrations.inserted), (2, 0));
        assert_eq!(r.snapshot.migrations[0], first);

        // Only what is new since the cursor.
        let cursor = r.snapshot.server_time;
        push_migrations(&db, U, vec![migration("m3", "x::/1", "y::/1", 5)], NOW + 1);
        assert_eq!(ids(&db.changes_since_at(U, cursor, NOW + 2).unwrap().snapshot), ["m3"]);
    }

    #[test]
    fn a_damaged_record_is_left_out_and_the_rest_of_the_push_goes_on() {
        let db = Db::open_in_memory().unwrap();
        let long = "x".repeat(3_000);
        let mut huge = migration("huge", "a", "b", 1);
        huge["entry"] = serde_json::json!({ "title": "x".repeat(9_000) });
        let mut after = migration("after", "a", "b", 1);
        after["after"] = serde_json::json!(vec!["m"; 65]);
        let mut odd = migration("odd", "a", "b", 1);
        odd["after"] = serde_json::json!([7]);
        let bad = vec![
            serde_json::json!(null),
            serde_json::json!("m"),
            serde_json::json!([]),
            serde_json::json!({ "id": "m", "from": "a", "to": "b" }),
            serde_json::json!({ "id": 7, "from": "a", "to": "b", "at": 1 }),
            migration("", "a", "b", 1),
            migration("same", "a", "a", 1),
            migration("negative", "a", "b", -1),
            migration(&long, "a", "b", 1),
            migration("from", &long, "b", 1),
            huge,
            after,
            odd,
        ];
        let n = bad.len() as u64;
        let mut migrations = bad;
        migrations.push(migration("good", "a", "b", 1));
        let r = db.push_at(U, &SyncPush { migrations, library: vec![lib("a", "x", 100)], ..Default::default() }, NOW).unwrap();
        assert_eq!((r.stats.migrations.stale, r.stats.migrations.inserted, r.stats.conflicts), (n, 1, 0));
        assert_eq!(ids(&r.snapshot), ["good"]);
        assert_eq!(r.snapshot.library.len(), 1);
    }

    #[test]
    fn each_user_keeps_a_bounded_number_of_records() {
        let db = Db::open_in_memory().unwrap();
        push_migrations(&db, "other", vec![migration("theirs", "a", "b", 1)], NOW);
        let many = |from: usize, n: usize| (from..from + n).map(|i| migration(&format!("m{i}"), "a", "b", 1)).collect::<Vec<_>>();
        push_migrations(&db, U, many(0, RECORDS_PER_USER), NOW);
        let r = push_migrations(&db, U, many(RECORDS_PER_USER, 10), NOW + 1);
        assert_eq!((r.snapshot.migrations.len(), r.stats.migrations.deleted), (RECORDS_PER_USER, 10));
        assert_eq!(ids(&r.snapshot)[0], "m10", "the oldest go first");

        let large = |i: usize| {
            let mut m = migration(&format!("large{i}"), "a", "b", 1);
            m["category"] = "ñ".repeat(4_000).into();
            m
        };
        let r = push_migrations(&db, U, (0..1_000).map(large).collect(), NOW + 2);
        let bytes: usize = r.snapshot.migrations.iter().map(|m| m.to_string().len()).sum();
        assert!(bytes <= RECORD_BYTES_PER_USER && r.snapshot.migrations.len() > 400, "{bytes}");
        assert_eq!(ids(&db.snapshot_at("other", NOW + 3).unwrap()), ["theirs"], "nobody else loses any");
    }

    #[test]
    fn migration_records_are_isolated_by_user() {
        let db = Db::open_in_memory().unwrap();
        push_migrations(&db, "alice", vec![migration("m", "a", "b", 1)], NOW);
        // The same id is another record for another user.
        let r = push_migrations(&db, "bob", vec![migration("m", "x", "y", 2)], NOW + 1);
        assert_eq!((r.stats.migrations.inserted, r.snapshot.migrations.len()), (1, 1));
        assert_eq!(r.snapshot.migrations[0]["from"], "x");
        db.import_backup_at("bob", &Backup { migrations: vec![], ..db.export_backup("bob").unwrap() }, ImportMode::Replace, NOW + 2).unwrap();
        assert!(db.snapshot_at("bob", NOW + 3).unwrap().migrations.is_empty());
        assert_eq!(db.snapshot_at("alice", NOW + 3).unwrap().migrations[0]["from"], "a");
        assert_eq!(db.changes_since_at("alice", NOW, NOW + 3).unwrap().snapshot.migrations.len(), 0);
        assert!(db.export_backup("carol").unwrap().migrations.is_empty());
    }

    #[test]
    fn a_backup_carries_the_migration_records() {
        let (db, other) = (Db::open_in_memory().unwrap(), Db::open_in_memory().unwrap());
        push_migrations(&db, U, vec![migration("m", "a", "b", 1)], NOW);
        let copy: Backup = serde_json::from_str(&serde_json::to_string(&db.export_backup(U).unwrap()).unwrap()).unwrap();
        for _ in 0..2 {
            let r = other.import_backup_at(U, &copy, ImportMode::Merge, NOW).unwrap();
            assert_eq!(ids(&r.snapshot), ["m"]);
        }
        // One of a server without them still loads.
        let old: Backup = serde_json::from_str(r#"{"format":"kaniyomi-sync-backup","version":1,"library":[]}"#).unwrap();
        assert!(old.migrations.is_empty());
    }

    #[test]
    fn a_deletion_keeps_the_date_the_user_made_it() {
        let db = Db::open_in_memory().unwrap();
        let gone = |id: &str, at: i64, removed_at| SyncPush { deleted_media_ids: vec![TombstoneInput::Full { id: id.into(), deleted_at: Some(at), removed_at }], ..Default::default() };
        let of = |s: &Snapshot| s.deleted_media_ids.iter().map(|t| (t.deleted_at, t.removed_at)).collect::<Vec<_>>();
        db.push_at(U, &SyncPush { library: vec![lib("a", "x", 500)], ..Default::default() }, NOW).unwrap();
        // It was removed at 300 and read elsewhere at 500: the stamp has to be the last of both.
        let r = db.push_at(U, &gone("a", 500, Some(300)), NOW + 1).unwrap();
        assert_eq!(of(&r.snapshot), [(500, Some(300))]);
        // An older or equal one, or one from an app that does not say it, never leaves a wrong date.
        assert_eq!(of(&db.push_at(U, &gone("a", 500, Some(100)), NOW + 2).unwrap().snapshot), [(500, Some(300))]);
        assert_eq!(of(&db.push_at(U, &gone("a", 600, None), NOW + 3).unwrap().snapshot), [(600, None)]);
        // Never later than the deletion itself. Added again and removed again: the date is the new one.
        db.push_at(U, &SyncPush { library: vec![lib("a", "x", 700)], ..Default::default() }, NOW + 4).unwrap();
        assert_eq!(of(&db.push_at(U, &gone("a", 800, Some(9_000)), NOW + 5).unwrap().snapshot), [(800, Some(800))]);
    }

    #[test]
    fn a_push_can_answer_without_reading_everything_back() {
        let db = Db::open_in_memory().unwrap();
        let (stats, body) = db.push(U, &SyncPush { library: vec![lib("a", "x", 100)], ..Default::default() }, true, true).unwrap();
        assert_eq!((stats.library.inserted, body.gzip), (1, false));
        let json: serde_json::Value = serde_json::from_slice(&body.bytes).unwrap();
        assert!(json.get("library").is_none() && json["serverTime"].as_i64().unwrap() > 0);
        assert_eq!(db.snapshot(U).unwrap().library.len(), 1);
    }

    #[test]
    fn what_is_sent_is_what_is_read() {
        let db = Db::open_in_memory().unwrap();
        let read = |body: JsonBody| -> serde_json::Value {
            let mut text = String::new();
            if body.gzip {
                std::io::Read::read_to_string(&mut flate2::read::GzDecoder::new(&body.bytes[..]), &mut text).unwrap();
            } else {
                text = String::from_utf8(body.bytes).unwrap();
            }
            serde_json::from_str(&text).unwrap()
        };
        let same = |sent: serde_json::Value, mut expected: serde_json::Value| {
            expected["serverTime"] = sent["serverTime"].clone();
            assert_eq!(sent, expected);
        };
        same(read(db.snapshot_json(U, false).unwrap()), serde_json::to_value(db.snapshot(U).unwrap()).unwrap());
        let mut odd = lib("ñ\"\\", "Comillas \" y \n saltos 漫画", 100);
        odd.extra.insert("future".into(), serde_json::json!({ "a": [1, null] }));
        let push = SyncPush {
            library: vec![odd, lib("b", "y", 200)],
            progress: vec![prog("b", "/1", 1.5, 100), prog("b", "/2", 2.0, 300)],
            external_repos: vec![repo("k", true, 1, None), repo("z", true, 1, None)],
            deleted_media_ids: vec![TombstoneInput::Full { id: "gone".into(), deleted_at: Some(9), removed_at: Some(5) }, TombstoneInput::Full { id: "old \"".into(), deleted_at: Some(9), removed_at: None }],
            deleted_repo_ids: vec![TombstoneInput::Id("z".into())],
            migrations: vec![migration("m", "a", "b", 1)],
            ..Default::default()
        };
        let (_, answer) = db.push(U, &push, false, true).unwrap();
        db.push("other", &SyncPush { library: vec![lib("theirs", "x", 1)], ..Default::default() }, true, false).unwrap();
        let mut answer = read(answer);
        assert_eq!(answer["stats"]["library"]["inserted"], 2);
        answer.as_object_mut().unwrap().remove("stats");
        let expected = serde_json::to_value(db.snapshot(U).unwrap()).unwrap();
        assert_eq!((expected["library"].as_array().unwrap().len(), expected["deletedMediaIds"].as_array().unwrap().len()), (2, 2));
        same(answer, expected.clone());
        for gzip in [false, true] {
            same(read(db.snapshot_json(U, gzip).unwrap()), expected.clone());
            let since = expected["serverTime"].as_i64().unwrap();
            db.push(U, &SyncPush { library: vec![lib("new", "y", 200)], ..Default::default() }, true, gzip).unwrap();
            for since in [0, since] {
                same(read(db.changes_json(U, since, gzip).unwrap()), serde_json::to_value(db.changes_since_at(U, since, now_ms()).unwrap()).unwrap());
            }
            db.push(U, &SyncPush { deleted_media_ids: vec![TombstoneInput::Id("new".into())], ..Default::default() }, true, gzip).unwrap();
            with_no_trace_of(&db, "new");
        }
    }

    fn with_no_trace_of(db: &Db, media_id: &str) {
        db.with_conn(|c| Ok(c.execute("DELETE FROM library WHERE media_id = ?1", [media_id])?)).unwrap();
    }

    /// The database of the server in production (v3), with one user's data.
    fn v3_database(path: &Path) {
        let c = Connection::open(path).unwrap();
        c.execute_batch(SYNC_SCHEMA).unwrap();
        c.execute_batch("DROP TABLE title_migrations;").unwrap();
        c.execute_batch(social::SCHEMA).unwrap();
        c.pragma_update(None, "user_version", 3).unwrap();
        let e = serde_json::to_string(&lib("a", "Berserk", 100)).unwrap();
        let p = serde_json::to_string(&prog("a", "/1", 2.0, 100)).unwrap();
        c.execute("INSERT INTO library VALUES ('u1', 'a', 100, 0, ?1, ?2)", params![NOW, e]).unwrap();
        c.execute("INSERT INTO library VALUES ('u1', 'gone', 90, 1, ?1, NULL)", params![NOW]).unwrap();
        c.execute("INSERT INTO progress VALUES ('u1', 'a', '/1', 100, ?1, ?2)", params![NOW, p]).unwrap();
    }

    #[test]
    fn migrates_v3_db_adding_the_records_and_goes_back_to_v3_and_forward_again() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("v3.db");
        v3_database(&path);
        let check = |db: &Db, records: usize| {
            let s = db.snapshot_at(U, NOW + 100).unwrap();
            assert_eq!((s.library[0].title.as_str(), s.progress.len(), s.migrations.len()), ("Berserk", 1, records));
            assert!(s.deleted_media_ids.iter().any(|t| t.media_id == "gone" && t.deleted_at == 90 && t.removed_at.is_none()));
        };
        for _ in 0..2 {
            check(&Db::open(&path).unwrap(), 0);
        }
        {
            let db = Db::open(&path).unwrap();
            push_migrations(&db, U, vec![migration("m", "x", "a", 50)], NOW + 200);
            let gone = SyncPush { deleted_media_ids: vec![TombstoneInput::Full { id: "x".into(), deleted_at: Some(60), removed_at: Some(50) }], ..Default::default() };
            db.push_at(U, &gone, NOW + 201).unwrap();
        }
        {
            // The v3 server: it writes a deletion its way and sets its version.
            let c = Connection::open(&path).unwrap();
            c.execute(
                "INSERT INTO library (user_id, media_id, updated_at, deleted, rev, data) VALUES ('u1', 'x', 70, 1, ?1, NULL)
                 ON CONFLICT(user_id, media_id) DO UPDATE SET updated_at = 70, deleted = 1, rev = ?1, data = NULL",
                params![NOW + 300],
            )
            .unwrap();
            c.pragma_update(None, "user_version", 3).unwrap();
        }
        let db = Db::open(&path).unwrap();
        check(&db, 1);
        let s = db.snapshot_at(U, NOW + 400).unwrap();
        assert!(s.deleted_media_ids.iter().any(|t| t.media_id == "x" && (t.deleted_at, t.removed_at) == (70, None)));
        assert!(db.lock().last_rev >= NOW + 300);
        let v: i64 = db.lock().conn.pragma_query_value(None, "user_version", |r| r.get(0)).unwrap();
        assert_eq!(v, SCHEMA_VERSION);
    }

    #[test]
    fn migrated_and_restored_titles_are_no_news_for_friends() {
        let db = Db::open_in_memory().unwrap();
        let mut g = db.lock();
        let tx = g.conn.transaction().unwrap();
        let mut carried = prog("b", "/1", 20.0, 200);
        carried.completed = true;
        carried.extra.insert("carriedAt".into(), 300.into());
        let push = SyncPush { library: vec![lib("b", "x", 100), lib("c", "y", 100)], progress: vec![carried.clone()], quiet_media_ids: vec!["b".into()], ..Default::default() };
        let (_, acts) = merge(&tx, U, &push, NOW, 1).unwrap();
        assert_eq!(acts.iter().map(|a| (a.kind, a.media_id.as_str())).collect::<Vec<_>>(), [("added_library", "c")]);
        // What is read after the migration is news again.
        let mut read = prog("b", "/2", 20.0, 400);
        read.completed = true;
        read.extra.insert("carriedAt".into(), 300.into());
        let (_, acts) = merge(&tx, U, &SyncPush { progress: vec![read], ..Default::default() }, NOW, 2).unwrap();
        assert_eq!(acts.iter().map(|a| a.kind).collect::<Vec<_>>(), ["completed_item"]);
    }
}
