//! Non-chat community features: friend/member public profiles, extension
//! sharing (with friends or a group) and direct manga/anime shares between
//! friends. Wire types mirror `shared/social-types.ts` 1:1 (camelCase).
//!
//! Same conventions as `social.rs`: synchronous functions over the shared
//! SQLite connection, client-facing failures as `error::HttpError`.

use anyhow::Result;
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde::{Deserialize, Serialize};

use crate::auth::{new_id, AuthUser};
use crate::db::LEGACY_USER_ID;
use crate::error::{bad_request, forbidden, not_found};
use crate::models::{LibraryEntry, MediaType};
use crate::social::{
    self, activity_row, group_for_member, insert_activity, media_type_str, opt_text, parse_media_type, text,
    validate_rating, validate_url, ActivityEvent, NewActivity, UserProfile, PROFILE_ACTIVITY_LIMIT,
};

/// Max size of an installable extension's source (`kind = 'native-code'`).
pub const MAX_EXTENSION_CODE_BYTES: usize = 512 * 1024;
/// Max rows returned by the shared-extension and direct-share listings.
pub const SHARE_LIST_LIMIT: i64 = 200;

pub const PROFILE_FORBIDDEN: &str = "Solo amigos o miembros del mismo grupo pueden ver este perfil";

const EXTENSION_KINDS: [&str; 3] = ["native-code", "suwayomi-pkg", "repo-url"];

/// Ids of `?1`'s accepted friends (for use inside `IN (…)`).
const FRIEND_IDS_SQL: &str = "SELECT CASE WHEN requester_id = ?1 THEN addressee_id ELSE requester_id END
     FROM friendships WHERE status = 'accepted' AND (requester_id = ?1 OR addressee_id = ?1)";

// ── Wire types ───────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedExtension {
    pub id: String,
    pub user_id: String,
    pub username: String,
    pub display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_id: Option<String>,
    pub ext_id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub media_type: MediaType,
    pub lang: String,
    pub version: String,
    pub base_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pkg_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repo_url: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectMediaShare {
    pub id: String,
    pub from_user_id: String,
    pub from_username: String,
    pub from_display_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from_avatar_url: Option<String>,
    pub to_user_id: String,
    pub to_username: String,
    pub media_type: MediaType,
    pub source_id: String,
    pub media_url: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail_url: Option<String>,
    pub note: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rating: Option<f64>,
    pub created_at: i64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct MediaInbox {
    pub incoming: Vec<DirectMediaShare>,
    pub outgoing: Vec<DirectMediaShare>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicProfileBundle {
    pub profile: UserProfile,
    pub favorites: Vec<LibraryEntry>,
    pub shared_extensions: Vec<SharedExtension>,
    pub recent_activity: Vec<ActivityEvent>,
}

// ── Request bodies ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareExtensionInput {
    pub ext_id: String,
    pub name: String,
    #[serde(rename = "type")]
    pub media_type: MediaType,
    #[serde(default)]
    pub lang: String,
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub description: Option<String>,
    pub kind: String,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub pkg_name: Option<String>,
    #[serde(default)]
    pub repo_url: Option<String>,
    #[serde(default)]
    pub group_id: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareMediaInput {
    #[serde(default)]
    pub to_username: String,
    /// Accepted as a fallback when `toUsername` is empty.
    #[serde(default)]
    pub to_user_id: Option<String>,
    pub media_type: MediaType,
    pub source_id: String,
    pub media_url: String,
    pub title: String,
    #[serde(default)]
    pub thumbnail_url: Option<String>,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub rating: Option<f64>,
}

// ── Relationships ────────────────────────────────────────────────────────────

pub fn are_friends(conn: &Connection, a: &str, b: &str) -> Result<bool> {
    Ok(conn
        .query_row(
            "SELECT 1 FROM friendships WHERE status = 'accepted'
               AND ((requester_id = ?1 AND addressee_id = ?2) OR (requester_id = ?2 AND addressee_id = ?1))",
            params![a, b],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

pub fn share_a_group(conn: &Connection, a: &str, b: &str) -> Result<bool> {
    Ok(conn
        .query_row(
            "SELECT 1 FROM group_members x JOIN group_members y ON x.group_id = y.group_id
             WHERE x.user_id = ?1 AND y.user_id = ?2 LIMIT 1",
            params![a, b],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

/// Accepted friends, or co-members of at least one group.
pub fn are_connected(conn: &Connection, a: &str, b: &str) -> Result<bool> {
    Ok(are_friends(conn, a, b)? || share_a_group(conn, a, b)?)
}

/// `@Name` / `name` → user id (case-insensitive; the legacy user is not discoverable).
pub fn user_id_by_username(conn: &Connection, raw: &str) -> Result<String> {
    let name = raw.trim().trim_start_matches('@').trim();
    if name.is_empty() {
        return Err(bad_request("username is required"));
    }
    conn.query_row("SELECT id FROM users WHERE username = ?1 AND id != ?2", params![name, LEGACY_USER_ID], |r| r.get(0))
        .optional()?
        .ok_or_else(|| not_found("user not found"))
}

// ── Public profiles ──────────────────────────────────────────────────────────

/// Friend / co-member view of `username`. Each section honours the owner's
/// privacy switch unless the viewer is the owner (stats are handled by
/// `social::profile`).
pub fn public_profile(conn: &Connection, viewer: &AuthUser, username: &str) -> Result<PublicProfileBundle> {
    let target = user_id_by_username(conn, username)?;
    let own = viewer.id == target;
    if !own && !viewer.is_admin() && !are_connected(conn, &viewer.id, &target)? {
        return Err(forbidden(PROFILE_FORBIDDEN));
    }
    let profile = social::profile(conn, &target, &viewer.id)?;
    let favorites = if own || profile.share_favorites { social::favorites(conn, &target)? } else { Vec::new() };
    let shared_extensions =
        if own || profile.share_extensions { profile_extensions(conn, &target, &viewer.id)? } else { Vec::new() };
    let recent_activity = if own || profile.share_activity { user_activity(conn, &target)? } else { Vec::new() };
    Ok(PublicProfileBundle { profile, favorites, shared_extensions, recent_activity })
}

fn user_activity(conn: &Connection, user_id: &str) -> Result<Vec<ActivityEvent>> {
    let mut stmt = conn.prepare_cached(
        "SELECT e.id, e.user_id, u.username, u.display_name, u.avatar_url, e.kind, e.media_type, e.media_id,
                e.media_title, e.item_name, e.thumbnail_url, e.note, e.rating, e.created_at
         FROM activity_events e JOIN users u ON u.id = e.user_id
         WHERE e.user_id = ?1
         ORDER BY e.created_at DESC, e.rowid DESC
         LIMIT ?2",
    )?;
    let rows = stmt.query_map(params![user_id, PROFILE_ACTIVITY_LIMIT], activity_row)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

// ── Shared extensions ────────────────────────────────────────────────────────

const EXT_SELECT: &str = "SELECT x.id, x.user_id, COALESCE(u.username, ''), COALESCE(u.display_name, ''), x.group_id,
        x.ext_id, x.name, x.media_type, x.lang, x.version, x.base_url, x.description, x.kind, x.code,
        x.pkg_name, x.repo_url, x.created_at
     FROM shared_extensions x LEFT JOIN users u ON u.id = x.user_id";

fn ext_row(r: &Row<'_>) -> rusqlite::Result<SharedExtension> {
    Ok(SharedExtension {
        id: r.get(0)?,
        user_id: r.get(1)?,
        username: r.get(2)?,
        display_name: r.get(3)?,
        group_id: r.get(4)?,
        ext_id: r.get(5)?,
        name: r.get(6)?,
        media_type: parse_media_type(r.get(7)?).unwrap_or(MediaType::Manga),
        lang: r.get(8)?,
        version: r.get(9)?,
        base_url: r.get(10)?,
        description: r.get(11)?,
        kind: r.get(12)?,
        code: r.get(13)?,
        pkg_name: r.get(14)?,
        repo_url: r.get(15)?,
        created_at: r.get(16)?,
    })
}

fn query_exts(conn: &Connection, filter: &str, p: impl rusqlite::Params) -> Result<Vec<SharedExtension>> {
    let mut stmt =
        conn.prepare_cached(&format!("{EXT_SELECT} WHERE {filter} ORDER BY x.created_at DESC, x.rowid DESC LIMIT ?2"))?;
    let rows = stmt.query_map(p, ext_row)?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Own shares + accepted friends' personal shares (when they share extensions)
/// + anything shared with a group `me` belongs to; newest first.
pub fn list_shared_extensions(conn: &Connection, me: &str) -> Result<Vec<SharedExtension>> {
    query_exts(
        conn,
        &format!(
            "x.user_id = ?1
             OR (x.group_id IS NULL AND u.share_extensions = 1 AND x.user_id IN ({FRIEND_IDS_SQL}))
             OR x.group_id IN (SELECT group_id FROM group_members WHERE user_id = ?1)"
        ),
        params![me, SHARE_LIST_LIMIT],
    )
}

pub fn group_shared_extensions(conn: &Connection, group_id: &str) -> Result<Vec<SharedExtension>> {
    query_exts(conn, "x.group_id = ?1", params![group_id, SHARE_LIST_LIMIT])
}

/// `owner`'s shares as seen by `viewer`: all of them for the owner, otherwise
/// personal shares plus shares in groups the viewer also belongs to.
fn profile_extensions(conn: &Connection, owner: &str, viewer: &str) -> Result<Vec<SharedExtension>> {
    if owner == viewer {
        return query_exts(conn, "x.user_id = ?1", params![owner, SHARE_LIST_LIMIT]);
    }
    query_exts(
        conn,
        "x.user_id = ?1 AND (x.group_id IS NULL OR x.group_id IN (SELECT group_id FROM group_members WHERE user_id = ?3))",
        params![owner, SHARE_LIST_LIMIT, viewer],
    )
}

fn http_url(field: &str, v: Option<&str>) -> Result<Option<String>> {
    let v = opt_text(field, v, 2048)?;
    if let Some(u) = &v {
        let lower = u.to_ascii_lowercase();
        if !(lower.starts_with("https://") || lower.starts_with("http://")) {
            return Err(bad_request(format!("{field} must be an http(s) URL")));
        }
    }
    Ok(v)
}

pub fn share_extension(conn: &mut Connection, me: &str, input: &ShareExtensionInput, now: i64) -> Result<SharedExtension> {
    let kind = input.kind.trim();
    if !EXTENSION_KINDS.contains(&kind) {
        return Err(bad_request("kind must be one of 'native-code', 'suwayomi-pkg', 'repo-url'"));
    }
    let ext_id = text("extId", &input.ext_id, 1, 200)?;
    let name = text("name", &input.name, 1, 200)?;
    let lang = text("lang", &input.lang, 0, 16)?;
    let version = text("version", &input.version, 0, 32)?;
    let base_url = text("baseUrl", &input.base_url, 0, 2048)?;
    let description = opt_text("description", input.description.as_deref(), 2000)?;
    let code = input.code.as_deref().filter(|c| !c.trim().is_empty()).map(str::to_string);
    if code.as_ref().is_some_and(|c| c.len() > MAX_EXTENSION_CODE_BYTES) {
        return Err(bad_request("code must be at most 512 KB"));
    }
    let pkg_name = opt_text("pkgName", input.pkg_name.as_deref(), 300)?;
    let repo_url = http_url("repoUrl", input.repo_url.as_deref())?;
    match kind {
        "native-code" if code.is_none() => return Err(bad_request("code is required for kind 'native-code'")),
        "suwayomi-pkg" if pkg_name.is_none() => return Err(bad_request("pkgName is required for kind 'suwayomi-pkg'")),
        "repo-url" if repo_url.is_none() => return Err(bad_request("repoUrl is required for kind 'repo-url'")),
        _ => {}
    }
    let group_id = input.group_id.as_deref().map(str::trim).filter(|g| !g.is_empty()).map(str::to_string);

    let tx = conn.transaction()?;
    let group_name = match &group_id {
        Some(g) => Some(group_for_member(&tx, g, me)?.name),
        None => None,
    };
    let id = new_id();
    tx.execute(
        "INSERT INTO shared_extensions
             (id, user_id, group_id, ext_id, name, media_type, lang, version, base_url, description, kind, code,
              pkg_name, repo_url, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15)",
        params![
            id,
            me,
            group_id,
            ext_id,
            name,
            media_type_str(input.media_type),
            lang,
            version,
            base_url,
            description,
            kind,
            code,
            pkg_name,
            repo_url,
            now
        ],
    )?;
    insert_activity(
        &tx,
        me,
        &NewActivity {
            kind: "shared_extension",
            media_type: Some(input.media_type),
            media_id: Some(&ext_id),
            media_title: Some(&name),
            item_name: (!version.is_empty()).then_some(version.as_str()),
            note: group_name.as_deref().or(description.as_deref()),
            ..Default::default()
        },
        now,
    )?;
    let ext = tx.query_row(&format!("{EXT_SELECT} WHERE x.id = ?1"), [&id], ext_row)?;
    tx.commit()?;
    Ok(ext)
}

/// The owner or an admin may remove a share.
pub fn delete_shared_extension(conn: &Connection, me: &AuthUser, share_id: &str) -> Result<()> {
    let owner: String = conn
        .query_row("SELECT user_id FROM shared_extensions WHERE id = ?1", [share_id], |r| r.get(0))
        .optional()?
        .ok_or_else(|| not_found("shared extension not found"))?;
    if owner != me.id && !me.is_admin() {
        return Err(forbidden("only the owner or an admin can remove this shared extension"));
    }
    conn.execute("DELETE FROM shared_extensions WHERE id = ?1", [share_id])?;
    Ok(())
}

// ── Direct media shares ──────────────────────────────────────────────────────

const SHARE_SELECT: &str = "SELECT s.id, s.from_user_id, COALESCE(f.username, ''), COALESCE(f.display_name, ''),
        f.avatar_url, s.to_user_id, COALESCE(t.username, ''), s.media_type, s.source_id, s.media_url, s.title,
        s.thumbnail_url, s.note, s.rating, s.created_at
     FROM direct_media_shares s
     LEFT JOIN users f ON f.id = s.from_user_id
     LEFT JOIN users t ON t.id = s.to_user_id";

fn share_row(r: &Row<'_>) -> rusqlite::Result<DirectMediaShare> {
    Ok(DirectMediaShare {
        id: r.get(0)?,
        from_user_id: r.get(1)?,
        from_username: r.get(2)?,
        from_display_name: r.get(3)?,
        from_avatar_url: r.get(4)?,
        to_user_id: r.get(5)?,
        to_username: r.get(6)?,
        media_type: parse_media_type(r.get(7)?).unwrap_or(MediaType::Manga),
        source_id: r.get(8)?,
        media_url: r.get(9)?,
        title: r.get(10)?,
        thumbnail_url: r.get(11)?,
        note: r.get(12)?,
        rating: r.get(13)?,
        created_at: r.get(14)?,
    })
}

pub fn list_media_shares(conn: &Connection, me: &str) -> Result<MediaInbox> {
    let load = |column: &str| -> Result<Vec<DirectMediaShare>> {
        let mut stmt = conn.prepare_cached(&format!(
            "{SHARE_SELECT} WHERE s.{column} = ?1 ORDER BY s.created_at DESC, s.rowid DESC LIMIT ?2"
        ))?;
        let rows = stmt.query_map(params![me, SHARE_LIST_LIMIT], share_row)?;
        Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
    };
    Ok(MediaInbox { incoming: load("to_user_id")?, outgoing: load("from_user_id")? })
}

pub fn share_media(conn: &mut Connection, me: &str, input: &ShareMediaInput, now: i64) -> Result<DirectMediaShare> {
    let source_id = text("sourceId", &input.source_id, 1, 200)?;
    let media_url = validate_url("mediaUrl", &input.media_url, 2048)?;
    let title = text("title", &input.title, 1, 300)?;
    let thumbnail = opt_text("thumbnailUrl", input.thumbnail_url.as_deref(), 2048)?;
    let note = text("note", &input.note, 0, 2000)?;
    let rating = validate_rating(input.rating)?;

    let tx = conn.transaction()?;
    let to = if input.to_username.trim().trim_start_matches('@').trim().is_empty() {
        let id = input.to_user_id.as_deref().map(str::trim).unwrap_or_default();
        if id.is_empty() {
            return Err(bad_request("toUsername is required"));
        }
        tx.query_row("SELECT id FROM users WHERE id = ?1 AND id != ?2", params![id, LEGACY_USER_ID], |r| r.get(0))
            .optional()?
            .ok_or_else(|| not_found("user not found"))?
    } else {
        user_id_by_username(&tx, &input.to_username)?
    };
    if to == me {
        return Err(bad_request("you can't share with yourself"));
    }
    if !are_connected(&tx, me, &to)? {
        return Err(forbidden("you can only share with friends or members of your groups"));
    }
    let id = new_id();
    tx.execute(
        "INSERT INTO direct_media_shares
             (id, from_user_id, to_user_id, media_type, source_id, media_url, title, thumbnail_url, note, rating, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
        params![id, me, to, media_type_str(input.media_type), source_id, media_url, title, thumbnail, note, rating, now],
    )?;
    let share = tx.query_row(&format!("{SHARE_SELECT} WHERE s.id = ?1"), [&id], share_row)?;
    // The personal note stays private between sender and recipient; the feed
    // only says who received it.
    let media_id = format!("{source_id}::{media_url}");
    let recipient = format!("@{}", share.to_username);
    insert_activity(
        &tx,
        me,
        &NewActivity {
            kind: "shared_media",
            media_type: Some(input.media_type),
            media_id: Some(&media_id),
            media_title: Some(&title),
            thumbnail_url: thumbnail.as_deref(),
            note: Some(&recipient),
            rating,
            ..Default::default()
        },
        now,
    )?;
    tx.commit()?;
    Ok(share)
}

/// Sender or recipient may delete a share.
pub fn delete_media_share(conn: &Connection, me: &str, share_id: &str) -> Result<()> {
    let (from, to): (String, String) = conn
        .query_row("SELECT from_user_id, to_user_id FROM direct_media_shares WHERE id = ?1", [share_id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .optional()?
        .ok_or_else(|| not_found("share not found"))?;
    if from != me && to != me {
        return Err(forbidden("only the sender or the recipient can delete this share"));
    }
    conn.execute("DELETE FROM direct_media_shares WHERE id = ?1", [share_id])?;
    Ok(())
}
