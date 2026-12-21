//! Multi-user accounts, profiles, friends, activity feed, groups/clubs and
//! watch parties. Wire types mirror `shared/social-types.ts` 1:1 (camelCase).
//!
//! All functions are synchronous and run against the shared SQLite connection
//! (`Db::with_conn`), inside `spawn_blocking`. Client-facing failures are
//! returned as `error::HttpError` so the API layer maps them to 4xx codes.

use std::collections::HashMap;

use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

use crate::auth::{new_id, normalize_code, random_code, AuthUser};
use crate::db::{ActivityCandidate, LEGACY_USER_ID};
use crate::error::{bad_request, conflict, forbidden, not_found};
use crate::models::{LibraryEntry, MediaType, ProgressEntry};

pub const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS users (
    id             TEXT PRIMARY KEY,
    username       TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name   TEXT NOT NULL,
    password_hash  TEXT NOT NULL,
    avatar_url     TEXT,
    bio            TEXT NOT NULL DEFAULT '',
    role           TEXT NOT NULL DEFAULT 'member',
    friend_code    TEXT NOT NULL UNIQUE,
    share_activity INTEGER NOT NULL DEFAULT 1,
    created_at     INTEGER NOT NULL,
    banner_color      TEXT NOT NULL DEFAULT '#ff6a1a',
    share_favorites   INTEGER NOT NULL DEFAULT 1,
    share_stats       INTEGER NOT NULL DEFAULT 1,
    share_extensions  INTEGER NOT NULL DEFAULT 1
);
-- `token` holds the SHA-256 hex digest of the bearer token, never the token itself.
CREATE TABLE IF NOT EXISTS sessions (
    token      TEXT PRIMARY KEY,
    user_id    TEXT NOT NULL,
    label      TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);
CREATE TABLE IF NOT EXISTS friendships (
    id           TEXT PRIMARY KEY,
    requester_id TEXT NOT NULL,
    addressee_id TEXT NOT NULL,
    status       TEXT NOT NULL DEFAULT 'pending',
    created_at   INTEGER NOT NULL,
    updated_at   INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS friendships_pair
    ON friendships(MIN(requester_id, addressee_id), MAX(requester_id, addressee_id));
CREATE INDEX IF NOT EXISTS friendships_addressee ON friendships(addressee_id);
CREATE TABLE IF NOT EXISTS activity_events (
    id            TEXT PRIMARY KEY,
    user_id       TEXT NOT NULL,
    kind          TEXT NOT NULL,
    media_type    TEXT,
    media_id      TEXT,
    media_title   TEXT,
    item_name     TEXT,
    thumbnail_url TEXT,
    note          TEXT,
    rating        REAL,
    created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS activity_user_created ON activity_events(user_id, created_at);
CREATE TABLE IF NOT EXISTS "groups" (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    invite_code TEXT NOT NULL UNIQUE,
    owner_id    TEXT NOT NULL,
    created_at  INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS group_members (
    group_id  TEXT NOT NULL,
    user_id   TEXT NOT NULL,
    role      TEXT NOT NULL DEFAULT 'member',
    joined_at INTEGER NOT NULL,
    PRIMARY KEY (group_id, user_id)
);
CREATE INDEX IF NOT EXISTS group_members_user ON group_members(user_id);
CREATE TABLE IF NOT EXISTS group_recommendations (
    id            TEXT PRIMARY KEY,
    group_id      TEXT NOT NULL,
    user_id       TEXT NOT NULL,
    media_type    TEXT NOT NULL,
    source_id     TEXT NOT NULL,
    media_url     TEXT NOT NULL,
    title         TEXT NOT NULL,
    thumbnail_url TEXT,
    comment       TEXT NOT NULL DEFAULT '',
    rating        REAL,
    created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS group_recs_group ON group_recommendations(group_id, created_at);
CREATE TABLE IF NOT EXISTS group_messages (
    id         TEXT PRIMARY KEY,
    group_id   TEXT NOT NULL,
    user_id    TEXT NOT NULL,
    body       TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS group_messages_group ON group_messages(group_id, created_at);
CREATE TABLE IF NOT EXISTS watch_parties (
    group_id      TEXT PRIMARY KEY,
    host_user_id  TEXT NOT NULL,
    source_id     TEXT NOT NULL,
    media_url     TEXT NOT NULL,
    media_title   TEXT NOT NULL,
    episode_url   TEXT NOT NULL,
    episode_name  TEXT NOT NULL,
    position_secs REAL NOT NULL DEFAULT 0,
    is_playing    INTEGER NOT NULL DEFAULT 0,
    updated_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS shared_extensions (
    id          TEXT PRIMARY KEY,
    user_id     TEXT NOT NULL,
    group_id    TEXT,
    ext_id      TEXT NOT NULL,
    name        TEXT NOT NULL,
    media_type  TEXT NOT NULL,
    lang        TEXT NOT NULL DEFAULT '',
    version     TEXT NOT NULL DEFAULT '',
    base_url    TEXT NOT NULL DEFAULT '',
    description TEXT,
    kind        TEXT NOT NULL,
    code        TEXT,
    pkg_name    TEXT,
    repo_url    TEXT,
    created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS shared_extensions_user ON shared_extensions(user_id, created_at);
CREATE INDEX IF NOT EXISTS shared_extensions_group ON shared_extensions(group_id, created_at);
CREATE TABLE IF NOT EXISTS direct_media_shares (
    id            TEXT PRIMARY KEY,
    from_user_id  TEXT NOT NULL,
    to_user_id    TEXT NOT NULL,
    media_type    TEXT NOT NULL,
    source_id     TEXT NOT NULL,
    media_url     TEXT NOT NULL,
    title         TEXT NOT NULL,
    thumbnail_url TEXT,
    note          TEXT NOT NULL DEFAULT '',
    rating        INTEGER,
    created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS direct_media_to ON direct_media_shares(to_user_id, created_at);
CREATE INDEX IF NOT EXISTS direct_media_from ON direct_media_shares(from_user_id, created_at);
"#;

/// Columns added to `users` after the v2 schema shipped. `CREATE TABLE IF NOT
/// EXISTS` never alters an existing table, so [`migrate`] adds whichever are
/// missing (checked via `PRAGMA table_info`). Every column has a constant
/// default, so `ALTER TABLE … ADD COLUMN` back-fills existing rows in place.
const USER_COLUMN_MIGRATIONS: &[(&str, &str)] = &[
    ("banner_color", "TEXT NOT NULL DEFAULT '#ff6a1a'"),
    ("share_favorites", "INTEGER NOT NULL DEFAULT 1"),
    ("share_stats", "INTEGER NOT NULL DEFAULT 1"),
    ("share_extensions", "INTEGER NOT NULL DEFAULT 1"),
];

pub const DEFAULT_BANNER_COLOR: &str = "#ff6a1a";

/// Idempotent, data-preserving upgrade of an existing database. Runs on every
/// start (after [`SCHEMA`]), inside the init transaction.
pub fn migrate(conn: &Connection) -> Result<()> {
    let existing: Vec<String> = conn
        .prepare("SELECT name FROM pragma_table_info('users')")?
        .query_map([], |r| r.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    for (name, decl) in USER_COLUMN_MIGRATIONS {
        if !existing.iter().any(|c| c.eq_ignore_ascii_case(name)) {
            conn.execute_batch(&format!("ALTER TABLE users ADD COLUMN {name} {decl}"))?;
            tracing::info!("database migrated: added users.{name}");
        }
    }
    Ok(())
}

/// Sync-derived events older than this (client time) are not announced, so the
/// first sync of a years-old library doesn't flood friends' feeds.
pub const ACTIVITY_RECENT_WINDOW_MS: i64 = 72 * 60 * 60 * 1000;
/// Max feed events of one kind generated by a single push.
pub const ACTIVITY_MAX_PER_KIND_PER_PUSH: usize = 10;
pub const ACTIVITY_FEED_LIMIT: i64 = 50;
/// Events shown on a public profile.
pub const PROFILE_ACTIVITY_LIMIT: i64 = 15;
/// Max entries of the favorites shelf; the uncategorised fallback shows fewer.
pub const PROFILE_FAVORITES_LIMIT: i64 = 60;
pub const PROFILE_FALLBACK_FAVORITES: i64 = 12;
const GROUP_DETAIL_LIMIT: i64 = 100;

// ── Wire types (shared/social-types.ts) ──────────────────────────────────────

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserStats {
    pub manga_in_library: i64,
    pub anime_in_library: i64,
    pub chapters_completed: i64,
    pub episodes_completed: i64,
    pub anime_minutes_watched: i64,
    pub favorites_count: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CurrentlyActive {
    #[serde(rename = "type")]
    pub media_type: MediaType,
    pub title: String,
    pub item_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail_url: Option<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserProfile {
    pub id: String,
    pub username: String,
    pub display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    pub banner_color: String,
    pub bio: String,
    pub role: String,
    pub friend_code: String,
    pub share_activity: bool,
    pub share_favorites: bool,
    pub share_stats: bool,
    pub share_extensions: bool,
    pub stats: UserStats,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub currently_active: Option<CurrentlyActive>,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthResponse {
    pub token: String,
    pub user: UserProfile,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FriendRecord {
    pub friendship_id: String,
    pub status: String,
    pub direction: &'static str,
    pub user: UserProfile,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityEvent {
    pub id: String,
    pub user_id: String,
    pub username: String,
    pub display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_type: Option<MediaType>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub item_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rating: Option<f64>,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SocialGroup {
    pub id: String,
    pub name: String,
    pub description: String,
    pub invite_code: String,
    pub owner_id: String,
    pub member_count: i64,
    pub my_role: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupMember {
    pub user: UserProfile,
    pub role: String,
    pub joined_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupRecommendation {
    pub id: String,
    pub group_id: String,
    pub user_id: String,
    pub username: String,
    pub display_name: String,
    pub media_type: MediaType,
    pub source_id: String,
    pub media_url: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail_url: Option<String>,
    pub comment: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rating: Option<f64>,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupMessage {
    pub id: String,
    pub group_id: String,
    pub user_id: String,
    pub username: String,
    pub display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    pub body: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchPartyState {
    pub group_id: String,
    pub host_user_id: String,
    pub host_display_name: String,
    pub source_id: String,
    pub media_url: String,
    pub media_title: String,
    pub episode_url: String,
    pub episode_name: String,
    pub position_secs: f64,
    pub is_playing: bool,
    pub updated_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GroupDetail {
    pub group: SocialGroup,
    pub members: Vec<GroupMember>,
    pub recommendations: Vec<GroupRecommendation>,
    pub messages: Vec<GroupMessage>,
    pub watch_party: Option<WatchPartyState>,
    /// Extensions shared specifically with this group, newest first.
    pub shared_extensions: Vec<crate::community::SharedExtension>,
}

// ── Request bodies ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RegisterInput {
    pub username: String,
    #[serde(default)]
    pub display_name: Option<String>,
    pub password: String,
    #[serde(default)]
    pub invite_code: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct LoginInput {
    pub username: String,
    pub password: String,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ProfilePatch {
    pub display_name: Option<String>,
    pub bio: Option<String>,
    pub avatar_url: Option<String>,
    pub banner_color: Option<String>,
    pub share_activity: Option<bool>,
    pub share_favorites: Option<bool>,
    pub share_stats: Option<bool>,
    pub share_extensions: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangePasswordInput {
    pub current_password: String,
    pub new_password: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FriendRequestInput {
    pub query: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreateGroupInput {
    pub name: String,
    #[serde(default)]
    pub description: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinGroupInput {
    pub invite_code: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecommendationInput {
    pub media_type: MediaType,
    pub source_id: String,
    pub media_url: String,
    pub title: String,
    #[serde(default)]
    pub thumbnail_url: Option<String>,
    #[serde(default)]
    pub comment: String,
    #[serde(default)]
    pub rating: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MessageInput {
    pub body: String,
}

/// Unknown fields (e.g. a full `WatchPartyState` echoed back by the client) are ignored.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchPartyInput {
    pub source_id: String,
    pub media_url: String,
    pub media_title: String,
    pub episode_url: String,
    #[serde(default)]
    pub episode_name: String,
    #[serde(default)]
    pub position_secs: f64,
    #[serde(default)]
    pub is_playing: bool,
}

// ── Validation ───────────────────────────────────────────────────────────────

/// Trims and checks length in characters.
pub(crate) fn text(field: &str, v: &str, min: usize, max: usize) -> Result<String> {
    let v = v.trim();
    let n = v.chars().count();
    if n < min {
        return Err(bad_request(if min == 1 {
            format!("{field} is required")
        } else {
            format!("{field} must be at least {min} characters")
        }));
    }
    if n > max {
        return Err(bad_request(format!("{field} must be at most {max} characters")));
    }
    Ok(v.to_string())
}

pub(crate) fn opt_text(field: &str, v: Option<&str>, max: usize) -> Result<Option<String>> {
    Ok(match v.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => Some(text(field, s, 1, max)?),
        None => None,
    })
}

pub fn validate_username(raw: &str) -> Result<String> {
    let u = text("username", raw.trim().trim_start_matches('@'), 2, 32)?;
    if !u.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-')) {
        return Err(bad_request("username may only contain letters, numbers, '_', '.' and '-'"));
    }
    if u.eq_ignore_ascii_case(LEGACY_USER_ID) {
        return Err(conflict("username already taken"));
    }
    Ok(u)
}

pub fn validate_password(p: &str) -> Result<()> {
    let n = p.chars().count();
    if n < 6 {
        return Err(bad_request("password must be at least 6 characters"));
    }
    if n > 256 {
        return Err(bad_request("password must be at most 256 characters"));
    }
    Ok(())
}

pub fn validate_display_name(raw: Option<&str>, fallback: &str) -> Result<String> {
    match raw.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => text("displayName", s, 1, 48),
        None => Ok(fallback.to_string()),
    }
}

pub(crate) fn validate_url(field: &str, v: &str, max: usize) -> Result<String> {
    text(field, v, 1, max)
}

/// `preset:<id>` (built-in crab avatars) or an http(s) URL; empty clears it.
fn validate_avatar(v: &str) -> Result<Option<String>> {
    let v = v.trim();
    if v.is_empty() {
        return Ok(None);
    }
    let v = text("avatarUrl", v, 1, 2048)?;
    let lower = v.to_ascii_lowercase();
    if !(lower.starts_with("preset:") || lower.starts_with("https://") || lower.starts_with("http://")) {
        return Err(bad_request("avatarUrl must be a preset:<id> or an http(s) URL"));
    }
    Ok(Some(v))
}

/// `#rgb`, `#rrggbb` or `#rrggbbaa`; empty resets to [`DEFAULT_BANNER_COLOR`].
fn validate_banner_color(v: &str) -> Result<String> {
    let v = v.trim();
    if v.is_empty() {
        return Ok(DEFAULT_BANNER_COLOR.into());
    }
    let hex = v.strip_prefix('#').unwrap_or("");
    if !matches!(hex.len(), 3 | 6 | 8) || !hex.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(bad_request("bannerColor must be a hex color like #ff6a1a"));
    }
    Ok(v.to_ascii_lowercase())
}

pub(crate) fn validate_rating(r: Option<f64>) -> Result<Option<f64>> {
    match r {
        Some(r) if !r.is_finite() || !(0.0..=10.0).contains(&r) => Err(bad_request("rating must be between 0 and 10")),
        r => Ok(r),
    }
}

pub(crate) fn media_type_str(t: MediaType) -> &'static str {
    match t {
        MediaType::Manga => "manga",
        MediaType::Anime => "anime",
    }
}

pub(crate) fn parse_media_type(s: Option<String>) -> Option<MediaType> {
    match s.as_deref() {
        Some("manga") => Some(MediaType::Manga),
        Some("anime") => Some(MediaType::Anime),
        _ => None,
    }
}

/// Random code not yet used in `table.column` (both are compile-time constants).
fn unique_code(conn: &Connection, table: &str, column: &str, groups: usize) -> Result<String> {
    let sql = format!("SELECT 1 FROM {table} WHERE {column} = ?1");
    for _ in 0..16 {
        let code = random_code(groups);
        if conn.query_row(&sql, [&code], |_| Ok(())).optional()?.is_none() {
            return Ok(code);
        }
    }
    anyhow::bail!("could not allocate a unique code for {table}.{column}")
}

// ── Users & sessions ─────────────────────────────────────────────────────────

/// Built-in owner of legacy single-token data. Cannot log in (empty hash).
pub fn ensure_legacy_user(conn: &Connection, now: i64) -> Result<()> {
    let exists = conn.query_row("SELECT 1 FROM users WHERE id = ?1", [LEGACY_USER_ID], |_| Ok(())).optional()?;
    if exists.is_none() {
        let code = unique_code(conn, "users", "friend_code", 2)?;
        conn.execute(
            "INSERT INTO users (id, username, display_name, password_hash, bio, role, friend_code, share_activity, created_at)
             VALUES (?1, ?1, 'Kaniyomi (legacy token)', '', '', 'admin', ?2, 0, ?3)",
            params![LEGACY_USER_ID, code, now],
        )?;
    }
    Ok(())
}

pub fn registered_user_count(conn: &Connection) -> Result<i64> {
    Ok(conn.query_row("SELECT COUNT(*) FROM users WHERE id != ?1", [LEGACY_USER_ID], |r| r.get(0))?)
}

/// Creates an account. The first real account becomes `admin` and needs no
/// invite; later ones need `invite_ok`. Both checks happen under the DB lock.
pub fn create_user(
    conn: &mut Connection,
    username: &str,
    display_name: &str,
    password_hash: &str,
    invite_ok: bool,
    now: i64,
) -> Result<String> {
    let tx = conn.transaction()?;
    let registered = registered_user_count(&tx)?;
    if registered > 0 && !invite_ok {
        return Err(forbidden("invalid invite code"));
    }
    if tx.query_row("SELECT 1 FROM users WHERE username = ?1", [username], |_| Ok(())).optional()?.is_some() {
        return Err(conflict("username already taken"));
    }
    let id = new_id();
    let role = if registered == 0 { "admin" } else { "member" };
    let code = unique_code(&tx, "users", "friend_code", 2)?;
    tx.execute(
        "INSERT INTO users (id, username, display_name, password_hash, bio, role, friend_code, share_activity, created_at)
         VALUES (?1, ?2, ?3, ?4, '', ?5, ?6, 1, ?7)",
        params![id, username, display_name, password_hash, role, code, now],
    )?;
    tx.commit()?;
    Ok(id)
}

/// `(user_id, password_hash)` for a login attempt.
pub fn login_lookup(conn: &Connection, username: &str) -> Result<Option<(String, String)>> {
    Ok(conn
        .query_row(
            "SELECT id, password_hash FROM users WHERE username = ?1 AND id != ?2",
            params![username, LEGACY_USER_ID],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?)
}

/// Current Argon2 PHC string of an account (`None` if the user doesn't exist).
pub fn password_hash(conn: &Connection, user_id: &str) -> Result<Option<String>> {
    Ok(conn.query_row("SELECT password_hash FROM users WHERE id = ?1", [user_id], |r| r.get(0)).optional()?)
}

pub fn set_password_hash(conn: &Connection, user_id: &str, phc: &str) -> Result<()> {
    conn.execute("UPDATE users SET password_hash = ?2 WHERE id = ?1", params![user_id, phc])?;
    Ok(())
}

pub fn create_session(conn: &Connection, user_id: &str, token_digest: &str, label: &str, now: i64) -> Result<()> {
    conn.execute(
        "INSERT INTO sessions (token, user_id, label, created_at) VALUES (?1, ?2, ?3, ?4)",
        params![token_digest, user_id, label, now],
    )?;
    Ok(())
}

/// Only this session: the other devices of the account stay signed in.
pub fn delete_session(conn: &Connection, token_digest: &str) -> Result<()> {
    conn.execute("DELETE FROM sessions WHERE token = ?1", [token_digest])?;
    Ok(())
}

pub fn session_user(conn: &Connection, token_digest: &str) -> Result<Option<AuthUser>> {
    Ok(conn
        .query_row(
            "SELECT u.id, u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?1",
            [token_digest],
            |r| Ok(AuthUser { id: r.get(0)?, role: r.get(1)? }),
        )
        .optional()?)
}

/// Library categories that count as the favorites shelf (`Favoritos`, `Favorites`, …).
const FAVORITE_CATEGORY_SQL: &str = "LOWER(TRIM(json_extract(data, '$.category'))) IN
    ('favoritos', 'favorites', 'favourites', 'favorito', 'favorite', 'favourite', 'favs')";

/// The favorites shelf: entries in a favorites category (most recently
/// updated first), or — for users who never categorised anything as
/// favorites — their top [`PROFILE_FALLBACK_FAVORITES`] library entries, so
/// friends always see a shelf.
pub fn favorites(conn: &Connection, user_id: &str) -> Result<Vec<LibraryEntry>> {
    let load = |filter: &str, limit: i64| -> Result<Vec<LibraryEntry>> {
        let mut stmt = conn.prepare_cached(&format!(
            "SELECT data FROM library WHERE user_id = ?1 AND deleted = 0 AND data IS NOT NULL {filter}
             ORDER BY COALESCE(json_extract(data, '$.lastUpdatedAt'), updated_at) DESC, media_id LIMIT ?2"
        ))?;
        let rows = stmt.query_map(params![user_id, limit], |r| r.get::<_, String>(0))?;
        let mut out = Vec::new();
        for data in rows {
            if let Ok(e) = serde_json::from_str::<LibraryEntry>(&data?) {
                out.push(e);
            }
        }
        Ok(out)
    };
    let favs = load(&format!("AND {FAVORITE_CATEGORY_SQL}"), PROFILE_FAVORITES_LIMIT)?;
    if !favs.is_empty() {
        return Ok(favs);
    }
    load("", PROFILE_FALLBACK_FAVORITES)
}

fn user_stats(conn: &Connection, user_id: &str) -> Result<UserStats> {
    let (manga, anime, favorites): (i64, i64, i64) = conn.query_row(
        &format!("SELECT COALESCE(SUM(json_extract(data, '$.type') = 'manga'), 0),
                COALESCE(SUM(json_extract(data, '$.type') = 'anime'), 0),
                COALESCE(SUM({FAVORITE_CATEGORY_SQL}), 0)
         FROM library WHERE user_id = ?1 AND deleted = 0"),
        [user_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    let (chapters, episodes, anime_secs): (i64, i64, f64) = conn.query_row(
        "SELECT COALESCE(SUM(json_extract(data, '$.type') = 'manga' AND json_extract(data, '$.completed')), 0),
                COALESCE(SUM(json_extract(data, '$.type') = 'anime' AND json_extract(data, '$.completed')), 0),
                COALESCE(SUM(CASE WHEN json_extract(data, '$.type') = 'anime' THEN
                    MAX(0, CASE WHEN json_extract(data, '$.completed')
                        THEN MAX(json_extract(data, '$.total'), json_extract(data, '$.position'))
                        ELSE json_extract(data, '$.position') END)
                    ELSE 0 END), 0.0)
         FROM progress WHERE user_id = ?1",
        [user_id],
        |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
    )?;
    Ok(UserStats {
        manga_in_library: manga,
        anime_in_library: anime,
        chapters_completed: chapters,
        episodes_completed: episodes,
        anime_minutes_watched: (anime_secs / 60.0).floor() as i64,
        favorites_count: favorites,
    })
}

fn current_activity(conn: &Connection, user_id: &str) -> Result<Option<CurrentlyActive>> {
    let data: Option<String> = conn
        .query_row(
            "SELECT data FROM progress WHERE user_id = ?1 ORDER BY updated_at DESC LIMIT 1",
            [user_id],
            |r| r.get(0),
        )
        .optional()?;
    Ok(data.and_then(|d| serde_json::from_str::<ProgressEntry>(&d).ok()).map(|p| CurrentlyActive {
        media_type: p.media_type,
        title: p.media_title,
        item_name: p.item_name,
        thumbnail_url: p.thumbnail_url,
        updated_at: p.updated_at,
    }))
}

/// Full profile with computed stats. Privacy toggles apply to everyone but the
/// user themself: `currentlyActive` needs `shareActivity`, and stats are
/// zeroed unless `shareStats` is on.
pub fn profile(conn: &Connection, user_id: &str, viewer_id: &str) -> Result<UserProfile> {
    let mut p = conn
        .query_row(
            "SELECT id, username, display_name, avatar_url, bio, role, friend_code, share_activity, created_at,
                    banner_color, share_favorites, share_stats, share_extensions
             FROM users WHERE id = ?1",
            [user_id],
            |r| {
                Ok(UserProfile {
                    id: r.get(0)?,
                    username: r.get(1)?,
                    display_name: r.get(2)?,
                    avatar_url: r.get(3)?,
                    banner_color: r.get(9)?,
                    bio: r.get(4)?,
                    role: r.get(5)?,
                    friend_code: r.get(6)?,
                    share_activity: r.get(7)?,
                    share_favorites: r.get(10)?,
                    share_stats: r.get(11)?,
                    share_extensions: r.get(12)?,
                    stats: UserStats::default(),
                    currently_active: None,
                    created_at: r.get(8)?,
                })
            },
        )
        .optional()?
        .ok_or_else(|| not_found("user not found"))?;
    let own = viewer_id == user_id;
    if own || p.share_stats {
        p.stats = user_stats(conn, user_id)?;
    }
    if own || p.share_activity {
        p.currently_active = current_activity(conn, user_id)?;
    }
    Ok(p)
}

/// Validates every field first, then applies all changes in one transaction,
/// so an invalid field never leaves a half-applied patch behind.
pub fn update_profile(conn: &mut Connection, user_id: &str, patch: &ProfilePatch) -> Result<UserProfile> {
    let display_name = patch.display_name.as_deref().map(|d| text("displayName", d, 1, 48)).transpose()?;
    let bio = patch.bio.as_deref().map(|b| text("bio", b, 0, 500)).transpose()?;
    let avatar = patch.avatar_url.as_deref().map(validate_avatar).transpose()?;
    let banner = patch.banner_color.as_deref().map(validate_banner_color).transpose()?;
    let tx = conn.transaction()?;
    if let Some(d) = display_name {
        tx.execute("UPDATE users SET display_name = ?2 WHERE id = ?1", params![user_id, d])?;
    }
    if let Some(b) = bio {
        tx.execute("UPDATE users SET bio = ?2 WHERE id = ?1", params![user_id, b])?;
    }
    if let Some(a) = avatar {
        tx.execute("UPDATE users SET avatar_url = ?2 WHERE id = ?1", params![user_id, a])?;
    }
    if let Some(c) = banner {
        tx.execute("UPDATE users SET banner_color = ?2 WHERE id = ?1", params![user_id, c])?;
    }
    // Column names are compile-time constants.
    for (column, value) in [
        ("share_activity", patch.share_activity),
        ("share_favorites", patch.share_favorites),
        ("share_stats", patch.share_stats),
        ("share_extensions", patch.share_extensions),
    ] {
        if let Some(v) = value {
            tx.execute(&format!("UPDATE users SET {column} = ?2 WHERE id = ?1"), params![user_id, v])?;
        }
    }
    let p = profile(&tx, user_id, user_id)?;
    tx.commit()?;
    Ok(p)
}

// ── Activity ─────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, Default)]
pub struct NewActivity<'a> {
    pub kind: &'a str,
    pub media_type: Option<MediaType>,
    pub media_id: Option<&'a str>,
    pub media_title: Option<&'a str>,
    pub item_name: Option<&'a str>,
    pub thumbnail_url: Option<&'a str>,
    pub note: Option<&'a str>,
    pub rating: Option<f64>,
}

pub fn insert_activity(conn: &Connection, user_id: &str, a: &NewActivity<'_>, at: i64) -> Result<()> {
    conn.execute(
        "INSERT INTO activity_events
             (id, user_id, kind, media_type, media_id, media_title, item_name, thumbnail_url, note, rating, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![
            new_id(),
            user_id,
            a.kind,
            a.media_type.map(media_type_str),
            a.media_id,
            a.media_title,
            a.item_name,
            a.thumbnail_url,
            a.note,
            a.rating,
            at
        ],
    )?;
    Ok(())
}

/// Turns merge-detected changes into feed events: only recent ones, newest
/// first, at most `ACTIVITY_MAX_PER_KIND_PER_PUSH` per kind.
pub fn record_sync_activity(conn: &Connection, user_id: &str, mut cands: Vec<ActivityCandidate>, now: i64) -> Result<()> {
    cands.retain(|c| c.ts >= now - ACTIVITY_RECENT_WINDOW_MS);
    cands.sort_by_key(|c| std::cmp::Reverse(c.ts));
    let mut per_kind: HashMap<&str, usize> = HashMap::new();
    for c in &cands {
        let n = per_kind.entry(c.kind).or_default();
        if *n >= ACTIVITY_MAX_PER_KIND_PER_PUSH {
            continue;
        }
        *n += 1;
        let a = NewActivity {
            kind: c.kind,
            media_type: Some(c.media_type),
            media_id: Some(&c.media_id),
            media_title: Some(&c.media_title),
            item_name: c.item_name.as_deref(),
            thumbnail_url: c.thumbnail_url.as_deref(),
            ..Default::default()
        };
        insert_activity(conn, user_id, &a, c.ts.min(now))?;
    }
    Ok(())
}

pub(crate) fn activity_row(r: &Row<'_>) -> rusqlite::Result<ActivityEvent> {
    Ok(ActivityEvent {
        id: r.get(0)?,
        user_id: r.get(1)?,
        username: r.get(2)?,
        display_name: r.get(3)?,
        avatar_url: r.get(4)?,
        kind: r.get(5)?,
        media_type: parse_media_type(r.get(6)?),
        media_id: r.get(7)?,
        media_title: r.get(8)?,
        item_name: r.get(9)?,
        thumbnail_url: r.get(10)?,
        note: r.get(11)?,
        rating: r.get(12)?,
        created_at: r.get(13)?,
    })
}

/// Own events + accepted friends who share activity, newest first.
pub fn activity_feed(conn: &Connection, user_id: &str) -> Result<Vec<ActivityEvent>> {
    let mut stmt = conn.prepare_cached(
        "SELECT e.id, e.user_id, u.username, u.display_name, u.avatar_url, e.kind, e.media_type, e.media_id,
                e.media_title, e.item_name, e.thumbnail_url, e.note, e.rating, e.created_at
         FROM activity_events e JOIN users u ON u.id = e.user_id
         WHERE e.user_id = ?1
            OR (u.share_activity = 1 AND e.user_id IN (
                SELECT CASE WHEN requester_id = ?1 THEN addressee_id ELSE requester_id END
                FROM friendships
                WHERE status = 'accepted' AND (requester_id = ?1 OR addressee_id = ?1)))
         ORDER BY e.created_at DESC, e.rowid DESC
         LIMIT ?2",
    )?;
    let rows = stmt.query_map(params![user_id, ACTIVITY_FEED_LIMIT], activity_row)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

// ── Friends ──────────────────────────────────────────────────────────────────

struct Friendship {
    id: String,
    requester: String,
    addressee: String,
    status: String,
    created_at: i64,
}

fn friendship_row(r: &Row<'_>) -> rusqlite::Result<Friendship> {
    Ok(Friendship { id: r.get(0)?, requester: r.get(1)?, addressee: r.get(2)?, status: r.get(3)?, created_at: r.get(4)? })
}

const FRIENDSHIP_COLS: &str = "id, requester_id, addressee_id, status, created_at";

fn friend_record(conn: &Connection, f: Friendship, me: &str) -> Result<FriendRecord> {
    let (direction, other) = if f.requester == me { ("outgoing", &f.addressee) } else { ("incoming", &f.requester) };
    Ok(FriendRecord {
        friendship_id: f.id,
        status: f.status,
        direction,
        user: profile(conn, other, me)?,
        created_at: f.created_at,
    })
}

pub fn list_friends(conn: &Connection, me: &str) -> Result<Vec<FriendRecord>> {
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT {FRIENDSHIP_COLS} FROM friendships WHERE requester_id = ?1 OR addressee_id = ?1
         ORDER BY status = 'pending' DESC, updated_at DESC"
    ))?;
    let rows = stmt.query_map([me], friendship_row)?.collect::<rusqlite::Result<Vec<_>>>()?;
    rows.into_iter().map(|f| friend_record(conn, f, me)).collect()
}

/// `@username` or friend code (case/hyphen-insensitive). Re-requesting is
/// idempotent; requesting someone who already asked you accepts their request.
pub fn request_friend(conn: &Connection, me: &str, query: &str, now: i64) -> Result<FriendRecord> {
    let q = query.trim().trim_start_matches('@').trim();
    if q.is_empty() {
        return Err(bad_request("query is required (@username or friend code)"));
    }
    let code = normalize_code(q);
    let target: String = conn
        .query_row(
            "SELECT id FROM users
             WHERE id != ?3 AND (username = ?1 OR (?2 != '' AND REPLACE(friend_code, '-', '') = ?2))
             ORDER BY username = ?1 DESC LIMIT 1",
            params![q, code, LEGACY_USER_ID],
            |r| r.get(0),
        )
        .optional()?
        .ok_or_else(|| not_found("no user with that username or friend code"))?;
    if target == me {
        return Err(bad_request("you can't add yourself as a friend"));
    }
    let existing = conn
        .query_row(
            &format!(
                "SELECT {FRIENDSHIP_COLS} FROM friendships
                 WHERE (requester_id = ?1 AND addressee_id = ?2) OR (requester_id = ?2 AND addressee_id = ?1)"
            ),
            params![me, target],
            friendship_row,
        )
        .optional()?;
    let f = match existing {
        Some(f) if f.status == "accepted" => return Err(conflict("you are already friends")),
        Some(f) if f.status == "blocked" => return Err(forbidden("friend request not allowed")),
        Some(f) if f.requester == me => f,
        Some(mut f) => {
            conn.execute(
                "UPDATE friendships SET status = 'accepted', updated_at = ?2 WHERE id = ?1",
                params![f.id, now],
            )?;
            f.status = "accepted".into();
            f
        }
        None => {
            let id = new_id();
            conn.execute(
                "INSERT INTO friendships (id, requester_id, addressee_id, status, created_at, updated_at)
                 VALUES (?1, ?2, ?3, 'pending', ?4, ?4)",
                params![id, me, target, now],
            )?;
            Friendship { id, requester: me.into(), addressee: target, status: "pending".into(), created_at: now }
        }
    };
    friend_record(conn, f, me)
}

fn my_friendship(conn: &Connection, me: &str, id: &str) -> Result<Friendship> {
    conn.query_row(
        &format!("SELECT {FRIENDSHIP_COLS} FROM friendships WHERE id = ?1 AND (requester_id = ?2 OR addressee_id = ?2)"),
        params![id, me],
        friendship_row,
    )
    .optional()?
    .ok_or_else(|| not_found("friend request not found"))
}

pub fn accept_friend(conn: &Connection, me: &str, id: &str, now: i64) -> Result<FriendRecord> {
    let mut f = my_friendship(conn, me, id)?;
    match f.status.as_str() {
        "accepted" => {}
        "pending" if f.addressee == me => {
            conn.execute("UPDATE friendships SET status = 'accepted', updated_at = ?2 WHERE id = ?1", params![id, now])?;
            f.status = "accepted".into();
        }
        "pending" => return Err(forbidden("only the recipient can accept a friend request")),
        _ => return Err(forbidden("friend request not allowed")),
    }
    friend_record(conn, f, me)
}

/// Removes a friend, cancels an outgoing request or declines an incoming one.
pub fn remove_friend(conn: &Connection, me: &str, id: &str) -> Result<()> {
    my_friendship(conn, me, id)?;
    conn.execute("DELETE FROM friendships WHERE id = ?1", [id])?;
    Ok(())
}

// ── Groups ───────────────────────────────────────────────────────────────────

const GROUP_SELECT: &str = r#"SELECT g.id, g.name, g.description, g.invite_code, g.owner_id, g.created_at,
        (SELECT role FROM group_members WHERE group_id = g.id AND user_id = ?2),
        (SELECT COUNT(*) FROM group_members WHERE group_id = g.id)
     FROM "groups" g"#;

fn group_row(r: &Row<'_>) -> rusqlite::Result<(SocialGroup, bool)> {
    let role: Option<String> = r.get(6)?;
    Ok((
        SocialGroup {
            id: r.get(0)?,
            name: r.get(1)?,
            description: r.get(2)?,
            invite_code: r.get(3)?,
            owner_id: r.get(4)?,
            created_at: r.get(5)?,
            member_count: r.get(7)?,
            my_role: role.clone().unwrap_or_default(),
        },
        role.is_some(),
    ))
}

/// The group, provided `me` is a member (404 if it doesn't exist, 403 if not a member).
pub fn group_for_member(conn: &Connection, group_id: &str, me: &str) -> Result<SocialGroup> {
    let (g, member) = conn
        .query_row(&format!("{GROUP_SELECT} WHERE g.id = ?1"), params![group_id, me], group_row)
        .optional()?
        .ok_or_else(|| not_found("group not found"))?;
    if !member {
        return Err(forbidden("you are not a member of this group"));
    }
    Ok(g)
}

pub fn list_groups(conn: &Connection, me: &str) -> Result<Vec<SocialGroup>> {
    let mut stmt = conn.prepare_cached(&format!(
        "{GROUP_SELECT} JOIN group_members m ON m.group_id = g.id AND m.user_id = ?1 ORDER BY m.joined_at DESC"
    ))?;
    let rows = stmt.query_map(params![me, me], group_row)?;
    Ok(rows.map(|r| r.map(|(g, _)| g)).collect::<rusqlite::Result<Vec<_>>>()?)
}

pub fn create_group(conn: &mut Connection, me: &str, input: &CreateGroupInput, now: i64) -> Result<SocialGroup> {
    let name = text("name", &input.name, 1, 64)?;
    let description = text("description", &input.description, 0, 500)?;
    let tx = conn.transaction()?;
    let id = new_id();
    let code = unique_code(&tx, "\"groups\"", "invite_code", 3)?;
    tx.execute(
        r#"INSERT INTO "groups" (id, name, description, invite_code, owner_id, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)"#,
        params![id, name, description, code, me, now],
    )?;
    tx.execute(
        "INSERT INTO group_members (group_id, user_id, role, joined_at) VALUES (?1, ?2, 'owner', ?3)",
        params![id, me, now],
    )?;
    insert_activity(&tx, me, &NewActivity { kind: "created_group", note: Some(&name), ..Default::default() }, now)?;
    let g = group_for_member(&tx, &id, me)?;
    tx.commit()?;
    Ok(g)
}

/// Joining twice is a no-op that returns the group.
pub fn join_group(conn: &mut Connection, me: &str, invite_code: &str, now: i64) -> Result<SocialGroup> {
    let code = normalize_code(invite_code);
    if code.is_empty() {
        return Err(bad_request("inviteCode is required"));
    }
    let tx = conn.transaction()?;
    let (id, name): (String, String) = tx
        .query_row(
            r#"SELECT id, name FROM "groups" WHERE REPLACE(invite_code, '-', '') = ?1"#,
            [&code],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?
        .ok_or_else(|| not_found("invalid group invite code"))?;
    let inserted = tx.execute(
        "INSERT OR IGNORE INTO group_members (group_id, user_id, role, joined_at) VALUES (?1, ?2, 'member', ?3)",
        params![id, me, now],
    )?;
    if inserted > 0 {
        insert_activity(&tx, me, &NewActivity { kind: "joined_group", note: Some(&name), ..Default::default() }, now)?;
    }
    let g = group_for_member(&tx, &id, me)?;
    tx.commit()?;
    Ok(g)
}

fn watch_party(conn: &Connection, group_id: &str) -> Result<Option<WatchPartyState>> {
    Ok(conn
        .query_row(
            "SELECT w.group_id, w.host_user_id, COALESCE(u.display_name, ''), w.source_id, w.media_url, w.media_title,
                    w.episode_url, w.episode_name, w.position_secs, w.is_playing, w.updated_at
             FROM watch_parties w LEFT JOIN users u ON u.id = w.host_user_id WHERE w.group_id = ?1",
            [group_id],
            |r| {
                Ok(WatchPartyState {
                    group_id: r.get(0)?,
                    host_user_id: r.get(1)?,
                    host_display_name: r.get(2)?,
                    source_id: r.get(3)?,
                    media_url: r.get(4)?,
                    media_title: r.get(5)?,
                    episode_url: r.get(6)?,
                    episode_name: r.get(7)?,
                    position_secs: r.get(8)?,
                    is_playing: r.get(9)?,
                    updated_at: r.get(10)?,
                })
            },
        )
        .optional()?)
}

const REC_SELECT: &str = "SELECT r.id, r.group_id, r.user_id, COALESCE(u.username, ''), COALESCE(u.display_name, ''),
        r.media_type, r.source_id, r.media_url, r.title, r.thumbnail_url, r.comment, r.rating, r.created_at
     FROM group_recommendations r LEFT JOIN users u ON u.id = r.user_id";

fn rec_row(r: &Row<'_>) -> rusqlite::Result<GroupRecommendation> {
    Ok(GroupRecommendation {
        id: r.get(0)?,
        group_id: r.get(1)?,
        user_id: r.get(2)?,
        username: r.get(3)?,
        display_name: r.get(4)?,
        media_type: parse_media_type(r.get(5)?).unwrap_or(MediaType::Manga),
        source_id: r.get(6)?,
        media_url: r.get(7)?,
        title: r.get(8)?,
        thumbnail_url: r.get(9)?,
        comment: r.get(10)?,
        rating: r.get(11)?,
        created_at: r.get(12)?,
    })
}

const MSG_SELECT: &str = "SELECT m.id, m.group_id, m.user_id, COALESCE(u.username, ''), COALESCE(u.display_name, ''),
        u.avatar_url, m.body, m.created_at, m.rowid AS rid
     FROM group_messages m LEFT JOIN users u ON u.id = m.user_id";

fn msg_row(r: &Row<'_>) -> rusqlite::Result<GroupMessage> {
    Ok(GroupMessage {
        id: r.get(0)?,
        group_id: r.get(1)?,
        user_id: r.get(2)?,
        username: r.get(3)?,
        display_name: r.get(4)?,
        avatar_url: r.get(5)?,
        body: r.get(6)?,
        created_at: r.get(7)?,
    })
}

pub fn group_detail(conn: &Connection, group_id: &str, me: &str) -> Result<GroupDetail> {
    let group = group_for_member(conn, group_id, me)?;

    let mut stmt = conn.prepare_cached(
        "SELECT user_id, role, joined_at FROM group_members WHERE group_id = ?1
         ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'mod' THEN 1 ELSE 2 END, joined_at",
    )?;
    let rows = stmt
        .query_map([group_id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, i64>(2)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let members = rows
        .into_iter()
        .map(|(uid, role, joined_at)| Ok(GroupMember { user: profile(conn, &uid, me)?, role, joined_at }))
        .collect::<Result<Vec<_>>>()?;

    let mut stmt = conn.prepare_cached(&format!(
        "{REC_SELECT} WHERE r.group_id = ?1 ORDER BY r.created_at DESC, r.rowid DESC LIMIT ?2"
    ))?;
    let recommendations =
        stmt.query_map(params![group_id, GROUP_DETAIL_LIMIT], rec_row)?.collect::<rusqlite::Result<Vec<_>>>()?;

    // Latest N messages, returned oldest → newest (chat order).
    let mut stmt = conn.prepare_cached(&format!(
        "SELECT * FROM ({MSG_SELECT} WHERE m.group_id = ?1 ORDER BY m.created_at DESC, m.rowid DESC LIMIT ?2)
         ORDER BY created_at ASC, rid ASC"
    ))?;
    let messages =
        stmt.query_map(params![group_id, GROUP_DETAIL_LIMIT], msg_row)?.collect::<rusqlite::Result<Vec<_>>>()?;

    Ok(GroupDetail {
        group,
        members,
        recommendations,
        messages,
        watch_party: watch_party(conn, group_id)?,
        shared_extensions: crate::community::group_shared_extensions(conn, group_id)?,
    })
}

pub fn add_recommendation(
    conn: &mut Connection,
    me: &str,
    group_id: &str,
    input: &RecommendationInput,
    now: i64,
) -> Result<GroupRecommendation> {
    let source_id = text("sourceId", &input.source_id, 1, 200)?;
    let media_url = validate_url("mediaUrl", &input.media_url, 2048)?;
    let title = text("title", &input.title, 1, 300)?;
    let thumbnail = opt_text("thumbnailUrl", input.thumbnail_url.as_deref(), 2048)?;
    let comment = text("comment", &input.comment, 0, 2000)?;
    let rating = validate_rating(input.rating)?;
    let tx = conn.transaction()?;
    let group = group_for_member(&tx, group_id, me)?;
    let id = new_id();
    tx.execute(
        "INSERT INTO group_recommendations
             (id, group_id, user_id, media_type, source_id, media_url, title, thumbnail_url, comment, rating, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![id, group_id, me, media_type_str(input.media_type), source_id, media_url, title, thumbnail, comment, rating, now],
    )?;
    let media_id = format!("{source_id}::{media_url}");
    let note = if comment.is_empty() { group.name.clone() } else { comment.clone() };
    insert_activity(
        &tx,
        me,
        &NewActivity {
            kind: "recommended",
            media_type: Some(input.media_type),
            media_id: Some(&media_id),
            media_title: Some(&title),
            thumbnail_url: thumbnail.as_deref(),
            note: Some(&note),
            rating,
            ..Default::default()
        },
        now,
    )?;
    let rec = tx.query_row(&format!("{REC_SELECT} WHERE r.id = ?1"), [&id], rec_row)?;
    tx.commit()?;
    Ok(rec)
}

pub fn post_message(conn: &Connection, me: &str, group_id: &str, input: &MessageInput, now: i64) -> Result<GroupMessage> {
    let body = text("body", &input.body, 1, 2000)?;
    group_for_member(conn, group_id, me)?;
    let id = new_id();
    conn.execute(
        "INSERT INTO group_messages (id, group_id, user_id, body, created_at) VALUES (?1, ?2, ?3, ?4, ?5)",
        params![id, group_id, me, body, now],
    )?;
    Ok(conn.query_row(&format!("{MSG_SELECT} WHERE m.id = ?1"), [&id], msg_row)?)
}

/// Any member may (re)broadcast the party state; the last broadcaster is the host.
pub fn set_watch_party(
    conn: &Connection,
    me: &str,
    group_id: &str,
    input: &WatchPartyInput,
    now: i64,
) -> Result<WatchPartyState> {
    let source_id = text("sourceId", &input.source_id, 1, 200)?;
    let media_url = validate_url("mediaUrl", &input.media_url, 2048)?;
    let media_title = text("mediaTitle", &input.media_title, 0, 300)?;
    let episode_url = validate_url("episodeUrl", &input.episode_url, 2048)?;
    let episode_name = text("episodeName", &input.episode_name, 0, 300)?;
    let position = if input.position_secs.is_finite() { input.position_secs.max(0.0) } else { 0.0 };
    group_for_member(conn, group_id, me)?;
    conn.execute(
        "INSERT INTO watch_parties
             (group_id, host_user_id, source_id, media_url, media_title, episode_url, episode_name, position_secs, is_playing, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
         ON CONFLICT(group_id) DO UPDATE SET host_user_id = ?2, source_id = ?3, media_url = ?4, media_title = ?5,
             episode_url = ?6, episode_name = ?7, position_secs = ?8, is_playing = ?9, updated_at = ?10",
        params![group_id, me, source_id, media_url, media_title, episode_url, episode_name, position, input.is_playing, now],
    )?;
    watch_party(conn, group_id)?.ok_or_else(|| anyhow::anyhow!("watch party vanished"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::tests::{lib, prog, NOW};
    use crate::db::Db;
    use crate::models::SyncPush;

    fn user(db: &Db, name: &str) -> String {
        db.with_conn(|c| create_user(c, name, name, "x", true, NOW)).unwrap()
    }

    #[test]
    fn first_user_is_admin_then_invite_required() {
        let db = Db::open_in_memory().unwrap();
        db.with_conn(|c| {
            let a = create_user(c, "Alice", "Alice", "h", false, NOW)?;
            assert_eq!(profile(c, &a, &a)?.role, "admin");
            let e = create_user(c, "bob", "Bob", "h", false, NOW).unwrap_err();
            assert_eq!(e.downcast_ref::<crate::error::HttpError>().unwrap().status.as_u16(), 403);
            let b = create_user(c, "bob", "Bob", "h", true, NOW)?;
            assert_eq!(profile(c, &b, &b)?.role, "member");
            let e = create_user(c, "ALICE", "x", "h", true, NOW).unwrap_err();
            assert_eq!(e.downcast_ref::<crate::error::HttpError>().unwrap().status.as_u16(), 409);
            assert_eq!(login_lookup(c, "alice")?.unwrap().0, a);
            assert!(login_lookup(c, LEGACY_USER_ID)?.is_none());
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn stats_and_currently_active_are_computed() {
        let db = Db::open_in_memory().unwrap();
        let a = user(&db, "alice");
        let mut fav = lib("m2", "Fav", NOW);
        fav.category = "Favoritos".into();
        let mut anime = lib("a1", "Frieren", NOW);
        anime.media_type = MediaType::Anime;
        let mut done = prog("m1", "/c/1", 19.0, NOW - 10);
        done.completed = true;
        let mut ep = prog("a1", "/e/1", 1440.0, NOW - 5);
        ep.media_type = MediaType::Anime;
        ep.total = 1440.0;
        ep.completed = true;
        let mut ep2 = prog("a1", "/e/2", 600.0, NOW);
        ep2.media_type = MediaType::Anime;
        ep2.total = 1440.0;
        ep2.media_title = "Frieren".into();
        ep2.item_name = "Episode 2".into();
        db.push_at(
            &a,
            &SyncPush {
                library: vec![lib("m1", "Berserk", NOW), fav, anime],
                progress: vec![done, ep, ep2],
                ..Default::default()
            },
            NOW,
        )
        .unwrap();
        let p = db.with_conn(|c| profile(c, &a, &a)).unwrap();
        assert_eq!(
            p.stats,
            UserStats {
                manga_in_library: 2,
                anime_in_library: 1,
                chapters_completed: 1,
                episodes_completed: 1,
                anime_minutes_watched: 34, // (1440 + 600) / 60
                favorites_count: 1,
            }
        );
        let ca = p.currently_active.unwrap();
        assert_eq!((ca.media_type, ca.title.as_str(), ca.item_name.as_str()), (MediaType::Anime, "Frieren", "Episode 2"));
        // Hidden from others when shareActivity is off.
        let b = user(&db, "bob");
        db.with_conn(|c| update_profile(c, &a, &ProfilePatch { share_activity: Some(false), ..Default::default() }))
            .unwrap();
        assert!(db.with_conn(|c| profile(c, &a, &b)).unwrap().currently_active.is_none());
    }

    #[test]
    fn founding_and_joining_a_group_are_different_events() {
        let db = Db::open_in_memory().unwrap();
        let (a, b) = (user(&db, "alice"), user(&db, "bob"));
        let input = CreateGroupInput { name: "Club Seinen".into(), description: String::new() };
        db.with_conn(|c| {
            let g = create_group(c, &a, &input, NOW)?;
            join_group(c, &b, &g.invite_code, NOW + 1)?;
            // Neither a repeated join nor the owner using their own code adds another event.
            join_group(c, &b, &g.invite_code, NOW + 2)?;
            join_group(c, &a, &g.invite_code, NOW + 3)?;
            for (who, kind) in [(&a, "created_group"), (&b, "joined_group")] {
                let feed = activity_feed(c, who)?;
                let events: Vec<_> = feed.iter().map(|e| (e.kind.as_str(), e.note.as_deref())).collect();
                assert_eq!(events, [(kind, Some("Club Seinen"))]);
            }
            Ok(())
        })
        .unwrap();
    }

    #[test]
    fn favorites_shelf_prefers_favorites_category_then_falls_back() {
        let db = Db::open_in_memory().unwrap();
        let a = user(&db, "alice");
        // No favorites category yet → top 12 most recently updated entries.
        let library: Vec<_> = (0..15).map(|i| lib(&format!("m{i:02}"), &format!("T{i:02}"), NOW + i)).collect();
        db.push_at(&a, &SyncPush { library, ..Default::default() }, NOW + 100).unwrap();
        let shelf = db.with_conn(|c| favorites(c, &a)).unwrap();
        assert_eq!(shelf.len(), PROFILE_FALLBACK_FAVORITES as usize);
        assert_eq!(shelf[0].title, "T14");
        assert_eq!(db.with_conn(|c| profile(c, &a, &a)).unwrap().stats.favorites_count, 0);
        // Once something is in 'Favoritos' / 'favorites', only those show.
        let mut f1 = lib("m03", "T03", NOW + 200);
        f1.category = "Favoritos".into();
        let mut f2 = lib("m07", "T07", NOW + 300);
        f2.category = " FAVORITES ".into();
        db.push_at(&a, &SyncPush { library: vec![f1, f2], ..Default::default() }, NOW + 400).unwrap();
        let shelf: Vec<_> = db.with_conn(|c| favorites(c, &a)).unwrap().into_iter().map(|e| e.title).collect();
        assert_eq!(shelf, ["T07", "T03"]);
        assert_eq!(db.with_conn(|c| profile(c, &a, &a)).unwrap().stats.favorites_count, 2);
    }

    #[test]
    fn profile_patch_validates_everything_before_writing() {
        let db = Db::open_in_memory().unwrap();
        let a = user(&db, "alice");
        let bad = ProfilePatch { display_name: Some("New".into()), banner_color: Some("orange".into()), ..Default::default() };
        assert!(db.with_conn(|c| update_profile(c, &a, &bad)).is_err());
        let p = db.with_conn(|c| profile(c, &a, &a)).unwrap();
        assert_eq!((p.display_name.as_str(), p.banner_color.as_str()), ("alice", DEFAULT_BANNER_COLOR));
        let ok = ProfilePatch {
            banner_color: Some("#1A2B3C".into()),
            share_favorites: Some(false),
            share_stats: Some(false),
            share_extensions: Some(false),
            ..Default::default()
        };
        let p = db.with_conn(|c| update_profile(c, &a, &ok)).unwrap();
        assert_eq!(p.banner_color, "#1a2b3c");
        assert!(!p.share_favorites && !p.share_stats && !p.share_extensions && p.share_activity);
        let reset = ProfilePatch { banner_color: Some(String::new()), ..Default::default() };
        assert_eq!(db.with_conn(|c| update_profile(c, &a, &reset)).unwrap().banner_color, DEFAULT_BANNER_COLOR);
        for bad in ["#12", "#12345", "#gggggg", "123456"] {
            assert!(validate_banner_color(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn sync_activity_is_recent_only_and_capped() {
        let db = Db::open_in_memory().unwrap();
        let a = user(&db, "alice");
        let mut library: Vec<_> = (0..15).map(|i| lib(&format!("m{i}"), "T", NOW)).collect();
        for e in &mut library {
            e.added_at = NOW - 1000;
        }
        let mut old = lib("old", "Ancient", NOW - ACTIVITY_RECENT_WINDOW_MS - 1);
        old.added_at = NOW - ACTIVITY_RECENT_WINDOW_MS - 1;
        library.push(old);
        db.push_at(&a, &SyncPush { library, ..Default::default() }, NOW).unwrap();
        let feed = db.with_conn(|c| activity_feed(c, &a)).unwrap();
        assert_eq!(feed.len(), ACTIVITY_MAX_PER_KIND_PER_PUSH);
        assert!(feed.iter().all(|e| e.kind == "added_library" && e.media_title.as_deref() == Some("T")));
    }

    #[test]
    fn friend_request_by_code_auto_accepts_reverse_request() {
        let db = Db::open_in_memory().unwrap();
        let a = user(&db, "alice");
        let b = user(&db, "bob");
        db.with_conn(|c| {
            let bob_code = profile(c, &b, &b)?.friend_code.to_lowercase().replace('-', "");
            let r = request_friend(c, &a, &bob_code, NOW)?;
            assert_eq!((r.status.as_str(), r.direction), ("pending", "outgoing"));
            // Idempotent.
            assert_eq!(request_friend(c, &a, "@BOB", NOW)?.friendship_id, r.friendship_id);
            // Bob requesting Alice accepts the pending request.
            let r2 = request_friend(c, &b, "@alice", NOW)?;
            assert_eq!((r2.friendship_id.as_str(), r2.status.as_str()), (r.friendship_id.as_str(), "accepted"));
            assert!(request_friend(c, &a, "alice", NOW).is_err(), "self");
            assert!(request_friend(c, &a, LEGACY_USER_ID, NOW).is_err(), "legacy user is not discoverable");
            Ok(())
        })
        .unwrap();
    }
}
