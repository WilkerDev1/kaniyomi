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
use std::path::Path;
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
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
const SCHEMA_VERSION: i64 = 3;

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
                 UNION ALL SELECT COALESCE(MAX(rev), 0) FROM external_repos)",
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

    /// Everything of `user` whose server revision is newer than `since` (tombstones included).
    pub fn changes_since(&self, user: &str, since: i64) -> Result<Changes> {
        self.changes_since_at(user, since, now_ms())
    }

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

    pub fn push(&self, user: &str, payload: &SyncPush) -> Result<PushResult> {
        self.push_at(user, payload, now_ms())
    }

    /// LWW merge of a device push. Newly added titles / started or completed
    /// chapters & episodes are also recorded in the user's activity feed.
    pub fn push_at(&self, user: &str, payload: &SyncPush, now: i64) -> Result<PushResult> {
        let mut g = self.lock();
        let rev = g.next_rev(now);
        let tx = g.conn.transaction()?;
        let (stats, activity) = merge(&tx, user, payload, now, rev)?;
        social::record_sync_activity(&tx, user, activity, now)?;
        tx.commit()?;
        let server_time = g.cursor(now);
        let mut snapshot = read_since(&g.conn, user, None)?;
        snapshot.server_time = server_time;
        Ok(PushResult { snapshot, stats })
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
                    .map(|id| TombstoneInput::Full { id, deleted_at: Some(now) })
                    .collect();
                payload.deleted_repo_ids = live_repos
                    .into_iter()
                    .filter(|id| !keep_repos.contains(id.as_str()))
                    .map(|id| TombstoneInput::Full { id, deleted_at: Some(now) })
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
            if matches!(d, Decision::Insert) {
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
        let mut kill = tx.prepare_cached(
            "INSERT INTO library (user_id, media_id, updated_at, deleted, rev, data) VALUES (?1, ?2, ?3, 1, ?4, NULL)
             ON CONFLICT(user_id, media_id) DO UPDATE SET updated_at = ?3, deleted = 1, rev = ?4, data = NULL",
        )?;
        for t in &p.deleted_media_ids {
            let (id, ts) = t.resolve(now);
            let ts = clamp(ts, now, &mut st.clamped_timestamps);
            let existing: Option<(i64, bool)> =
                get.query_row(params![user, id], |r| Ok((r.get(0)?, r.get::<_, i64>(1)? != 0))).optional()?;
            match existing {
                None => {
                    // Remember the deletion so an older copy elsewhere can't resurrect it.
                    kill.execute(params![user, id, ts, rev])?;
                    st.library.deleted += 1;
                }
                Some((cur, false)) if ts >= cur => {
                    kill.execute(params![user, id, ts, rev])?;
                    st.library.deleted += 1;
                }
                Some((_, false)) => st.library.stale += 1,
                Some((cur, true)) => {
                    if ts > cur {
                        kill.execute(params![user, id, ts, rev])?;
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
                let kind = if e.completed && !was_completed {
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
            s.deleted_media_ids.push(MediaTombstone { media_id: id, deleted_at: ts });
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
                    deleted_media_ids: vec![TombstoneInput::Full { id: "a".into(), deleted_at: Some(200) }],
                    ..Default::default()
                },
                NOW + 1,
            )
            .unwrap();
        assert_eq!(r.stats.library.deleted, 1);
        assert_eq!(r.snapshot.library.len(), 1);
        assert_eq!(r.snapshot.deleted_media_ids, vec![MediaTombstone { media_id: "a".into(), deleted_at: 200 }]);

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
                    deleted_media_ids: vec![TombstoneInput::Full { id: "a".into(), deleted_at: Some(250) }],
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
                deleted_media_ids: vec![TombstoneInput::Full { id: "a".into(), deleted_at: Some(300) }],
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
}
