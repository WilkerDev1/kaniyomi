//! HTTP handlers for accounts, profiles, friends, activity, groups and watch
//! parties. Contract: `src/lib/socialClient.ts` + `shared/social-types.ts`.

use axum::extract::{Path, State};
use axum::http::{header, HeaderMap};
use axum::routing::{delete, get, patch, post};
use axum::{Extension, Json, Router};
use rusqlite::Connection;
use serde_json::{json, Value};

use crate::api::{blocking, ApiResult, AppState};
use crate::auth::{self, AuthUser};
use crate::db::now_ms;
use crate::error::{bad_request, forbidden, unauthorized};
use crate::social::{self, *};

/// Routes reachable without a token.
pub fn public_routes() -> Router<AppState> {
    Router::new().route("/api/auth/register", post(register)).route("/api/auth/login", post(login))
}

/// Routes behind `require_user` (an `AuthUser` extension is always present).
pub fn protected_routes() -> Router<AppState> {
    Router::new()
        .route("/api/auth/me", get(me))
        .route("/api/auth/logout", post(logout))
        .route("/api/auth/change-password", post(change_password))
        .route("/api/profile", patch(update_profile))
        .route("/api/admin/invite-code", get(admin_invite_code))
        .route("/api/friends", get(list_friends))
        .route("/api/friends/request", post(request_friend))
        .route("/api/friends/{friendship_id}/accept", post(accept_friend))
        .route("/api/friends/{friendship_id}", delete(remove_friend))
        .route("/api/activity", get(activity))
        .route("/api/groups", get(list_groups).post(create_group))
        .route("/api/groups/join", post(join_group))
        .route("/api/groups/{group_id}", get(group_detail))
        .route("/api/groups/{group_id}/recommendations", post(recommend))
        .route("/api/groups/{group_id}/messages", post(post_message))
        .route("/api/groups/{group_id}/watch-party", post(watch_party))
}

async fn with_db<T: Send + 'static>(
    s: &AppState,
    f: impl FnOnce(&mut Connection) -> anyhow::Result<T> + Send + 'static,
) -> ApiResult<T> {
    let db = s.db.clone();
    blocking(move || db.with_conn(f)).await
}

/// Session label from the client's User-Agent (helps telling devices apart).
fn session_label(headers: &HeaderMap) -> String {
    headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.chars().take(120).collect())
        .unwrap_or_else(|| "api".into())
}

async fn issue_session(s: &AppState, user_id: String, label: String) -> ApiResult<Json<AuthResponse>> {
    let token = auth::generate_token()?;
    let digest = auth::sha256_hex(&token);
    let user = with_db(s, move |c| {
        social::create_session(c, &user_id, &digest, &label, now_ms())?;
        social::profile(c, &user_id, &user_id)
    })
    .await?;
    Ok(Json(AuthResponse { token, user }))
}

// ── Auth & profile ───────────────────────────────────────────────────────────

async fn register(State(s): State<AppState>, headers: HeaderMap, Json(input): Json<RegisterInput>) -> ApiResult<Json<AuthResponse>> {
    let username = validate_username(&input.username)?;
    validate_password(&input.password)?;
    let display_name = validate_display_name(input.display_name.as_deref(), &username)?;
    let invite_ok = input.invite_code.as_deref().is_some_and(|c| auth::invite_matches(c, &s.invite_code));
    // Cheap pre-check so uninvited requests can't make us burn Argon2 CPU.
    // `create_user` re-checks atomically under the DB lock.
    if !invite_ok && with_db(&s, |c| social::registered_user_count(c)).await? > 0 {
        return Err(forbidden("invalid invite code").into());
    }
    let hash = auth::hash_password(input.password).await?;
    let user_id = with_db(&s, move |c| social::create_user(c, &username, &display_name, &hash, invite_ok, now_ms())).await?;
    tracing::info!(user = %user_id, "account registered");
    issue_session(&s, user_id, session_label(&headers)).await
}

async fn login(State(s): State<AppState>, headers: HeaderMap, Json(input): Json<LoginInput>) -> ApiResult<Json<AuthResponse>> {
    let username = input.username.trim().trim_start_matches('@').to_string();
    let found = with_db(&s, move |c| social::login_lookup(c, &username)).await?;
    let (id, phc) = match found {
        Some((id, phc)) => (Some(id), Some(phc)),
        None => (None, None),
    };
    let ok = auth::verify_password(input.password, phc).await?;
    match (ok, id) {
        (true, Some(id)) => issue_session(&s, id, session_label(&headers)).await,
        _ => Err(unauthorized("invalid username or password").into()),
    }
}

async fn me(State(s): State<AppState>, Extension(u): Extension<AuthUser>) -> ApiResult<Json<UserProfile>> {
    Ok(Json(with_db(&s, move |c| social::profile(c, &u.id, &u.id)).await?))
}

/// The token of the request stops working. `KANIYOMI_SYNC_TOKEN` is not a session, so it stays as it is.
async fn logout(State(s): State<AppState>, headers: HeaderMap) -> ApiResult<Json<Value>> {
    if let Some(digest) = auth::bearer(&headers).map(auth::sha256_hex) {
        with_db(&s, move |c| social::delete_session(c, &digest)).await?;
    }
    Ok(Json(json!({ "ok": true })))
}

async fn update_profile(
    State(s): State<AppState>,
    Extension(u): Extension<AuthUser>,
    Json(patch): Json<ProfilePatch>,
) -> ApiResult<Json<UserProfile>> {
    Ok(Json(with_db(&s, move |c| social::update_profile(c, &u.id, &patch)).await?))
}

/// Verifies `currentPassword` (Argon2id) before storing a new hash. Existing
/// sessions stay valid. A wrong current password is 403, not 401, so clients
/// don't treat it as an expired session.
async fn change_password(
    State(s): State<AppState>,
    Extension(u): Extension<AuthUser>,
    Json(input): Json<ChangePasswordInput>,
) -> ApiResult<Json<Value>> {
    if input.new_password.chars().count() < 6 {
        return Err(bad_request("newPassword must be at least 6 characters").into());
    }
    validate_password(&input.new_password)?;
    let uid = u.id.clone();
    let phc = with_db(&s, move |c| social::password_hash(c, &uid)).await?;
    if !auth::verify_password(input.current_password, phc).await? {
        return Err(forbidden("current password is incorrect").into());
    }
    let hash = auth::hash_password(input.new_password).await?;
    let uid = u.id.clone();
    with_db(&s, move |c| social::set_password_hash(c, &uid, &hash)).await?;
    tracing::info!(user = %u.id, "password changed");
    Ok(Json(json!({ "ok": true })))
}

async fn admin_invite_code(State(s): State<AppState>, Extension(u): Extension<AuthUser>) -> ApiResult<Json<Value>> {
    if !u.is_admin() {
        return Err(forbidden("admin only").into());
    }
    Ok(Json(json!({ "inviteCode": &*s.invite_code })))
}

// ── Friends & activity ───────────────────────────────────────────────────────

async fn list_friends(State(s): State<AppState>, Extension(u): Extension<AuthUser>) -> ApiResult<Json<Vec<FriendRecord>>> {
    Ok(Json(with_db(&s, move |c| social::list_friends(c, &u.id)).await?))
}

async fn request_friend(
    State(s): State<AppState>,
    Extension(u): Extension<AuthUser>,
    Json(input): Json<FriendRequestInput>,
) -> ApiResult<Json<FriendRecord>> {
    Ok(Json(with_db(&s, move |c| social::request_friend(c, &u.id, &input.query, now_ms())).await?))
}

async fn accept_friend(
    State(s): State<AppState>,
    Extension(u): Extension<AuthUser>,
    Path(id): Path<String>,
) -> ApiResult<Json<FriendRecord>> {
    Ok(Json(with_db(&s, move |c| social::accept_friend(c, &u.id, &id, now_ms())).await?))
}

async fn remove_friend(
    State(s): State<AppState>,
    Extension(u): Extension<AuthUser>,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    with_db(&s, move |c| social::remove_friend(c, &u.id, &id)).await?;
    Ok(Json(json!({ "ok": true })))
}

async fn activity(State(s): State<AppState>, Extension(u): Extension<AuthUser>) -> ApiResult<Json<Vec<ActivityEvent>>> {
    Ok(Json(with_db(&s, move |c| social::activity_feed(c, &u.id)).await?))
}

// ── Groups ───────────────────────────────────────────────────────────────────

async fn list_groups(State(s): State<AppState>, Extension(u): Extension<AuthUser>) -> ApiResult<Json<Vec<SocialGroup>>> {
    Ok(Json(with_db(&s, move |c| social::list_groups(c, &u.id)).await?))
}

async fn create_group(
    State(s): State<AppState>,
    Extension(u): Extension<AuthUser>,
    Json(input): Json<CreateGroupInput>,
) -> ApiResult<Json<SocialGroup>> {
    Ok(Json(with_db(&s, move |c| social::create_group(c, &u.id, &input, now_ms())).await?))
}

async fn join_group(
    State(s): State<AppState>,
    Extension(u): Extension<AuthUser>,
    Json(input): Json<JoinGroupInput>,
) -> ApiResult<Json<SocialGroup>> {
    Ok(Json(with_db(&s, move |c| social::join_group(c, &u.id, &input.invite_code, now_ms())).await?))
}

async fn group_detail(
    State(s): State<AppState>,
    Extension(u): Extension<AuthUser>,
    Path(group_id): Path<String>,
) -> ApiResult<Json<GroupDetail>> {
    Ok(Json(with_db(&s, move |c| social::group_detail(c, &group_id, &u.id)).await?))
}

async fn recommend(
    State(s): State<AppState>,
    Extension(u): Extension<AuthUser>,
    Path(group_id): Path<String>,
    Json(input): Json<RecommendationInput>,
) -> ApiResult<Json<GroupRecommendation>> {
    Ok(Json(with_db(&s, move |c| social::add_recommendation(c, &u.id, &group_id, &input, now_ms())).await?))
}

async fn post_message(
    State(s): State<AppState>,
    Extension(u): Extension<AuthUser>,
    Path(group_id): Path<String>,
    Json(input): Json<MessageInput>,
) -> ApiResult<Json<GroupMessage>> {
    Ok(Json(with_db(&s, move |c| social::post_message(c, &u.id, &group_id, &input, now_ms())).await?))
}

async fn watch_party(
    State(s): State<AppState>,
    Extension(u): Extension<AuthUser>,
    Path(group_id): Path<String>,
    Json(input): Json<WatchPartyInput>,
) -> ApiResult<Json<WatchPartyState>> {
    Ok(Json(with_db(&s, move |c| social::set_watch_party(c, &u.id, &group_id, &input, now_ms())).await?))
}

#[cfg(test)]
mod tests {
    use crate::api::tests::{app, call_as, INVITE};
    use crate::db::now_ms;
    use crate::db::tests::{lib, prog};
    use axum::http::StatusCode;
    use axum::Router;
    use serde_json::{json, Value};

    const LEGACY: &str = "test-token-123";

    async fn register(app: &Router, username: &str, invite: &str) -> (StatusCode, Value) {
        let body = json!({ "username": username, "displayName": format!("{username} san"), "password": "hunter22", "inviteCode": invite });
        let (st, v, _) = call_as(app, "POST", "/api/auth/register", None, Some(body)).await;
        (st, v)
    }

    async fn token_for(app: &Router, username: &str) -> (String, Value) {
        let (st, v) = register(app, username, INVITE).await;
        assert_eq!(st, StatusCode::OK, "{v}");
        (v["token"].as_str().unwrap().to_string(), v["user"].clone())
    }

    #[tokio::test]
    async fn register_login_me_profile_and_invite_codes() {
        let dir = tempfile::tempdir().unwrap();
        let app = app(dir.path());

        // First user: admin, no invite needed.
        let (st, v) = register(&app, "@Alice", "").await;
        assert_eq!(st, StatusCode::OK, "{v}");
        let alice = v["token"].as_str().unwrap().to_string();
        assert_eq!(alice.len(), 64);
        assert_eq!(v["user"]["username"], "Alice");
        assert_eq!(v["user"]["displayName"], "@Alice san");
        assert_eq!(v["user"]["role"], "admin");
        assert_eq!(v["user"]["shareActivity"], true);
        assert_eq!(v["user"]["stats"]["mangaInLibrary"], 0);
        assert!(v["user"]["friendCode"].as_str().unwrap().len() == 9);
        assert!(v["user"].get("passwordHash").is_none() && v["user"].get("password_hash").is_none());

        // Later users need the invite code (case/hyphen-insensitive).
        assert_eq!(register(&app, "bob", "").await.0, StatusCode::FORBIDDEN);
        assert_eq!(register(&app, "bob", "wrong").await.0, StatusCode::FORBIDDEN);
        let (st, v) = register(&app, "bob", "test invite code").await;
        assert_eq!(st, StatusCode::OK, "{v}");
        assert_eq!(v["user"]["role"], "member");
        let bob = v["token"].as_str().unwrap().to_string();
        assert_eq!(register(&app, "ALICE", INVITE).await.0, StatusCode::CONFLICT);
        assert_eq!(register(&app, "x", INVITE).await.0, StatusCode::BAD_REQUEST);
        let (st, _, _) = call_as(&app, "POST", "/api/auth/register", None,
            Some(json!({ "username": "carol", "password": "123", "inviteCode": INVITE }))).await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "short password");

        // Login (case-insensitive username, leading @ ok) issues a fresh token.
        let (st, v, _) = call_as(&app, "POST", "/api/auth/login", None, Some(json!({ "username": "alice", "password": "hunter22" }))).await;
        assert_eq!(st, StatusCode::OK);
        assert_ne!(v["token"], alice);
        let (st, v, _) = call_as(&app, "POST", "/api/auth/login", None, Some(json!({ "username": "alice", "password": "nope" }))).await;
        assert_eq!((st, v["error"].as_str()), (StatusCode::UNAUTHORIZED, Some("invalid username or password")));
        let (st, _, _) = call_as(&app, "POST", "/api/auth/login", None, Some(json!({ "username": "ghost", "password": "hunter22" }))).await;
        assert_eq!(st, StatusCode::UNAUTHORIZED);
        let (st, _, _) = call_as(&app, "POST", "/api/auth/login", None, Some(json!({ "username": "legacy-default", "password": "" }))).await;
        assert_eq!(st, StatusCode::UNAUTHORIZED);

        // Profile update + validation.
        let (st, v, _) = call_as(&app, "PATCH", "/api/profile", Some(&alice),
            Some(json!({ "displayName": "Alice 🦀", "bio": "Seinen fan", "avatarUrl": "preset:crab-jade", "shareActivity": false }))).await;
        assert_eq!(st, StatusCode::OK, "{v}");
        assert_eq!((v["displayName"].as_str(), v["bio"].as_str(), v["avatarUrl"].as_str(), v["shareActivity"].as_bool()),
            (Some("Alice 🦀"), Some("Seinen fan"), Some("preset:crab-jade"), Some(false)));
        let (st, _, _) = call_as(&app, "PATCH", "/api/profile", Some(&alice), Some(json!({ "avatarUrl": "javascript:alert(1)" }))).await;
        assert_eq!(st, StatusCode::BAD_REQUEST);
        let (_, v, _) = call_as(&app, "PATCH", "/api/profile", Some(&alice), Some(json!({ "avatarUrl": "" }))).await;
        assert!(v.get("avatarUrl").is_none(), "empty clears avatar");

        // Admin-only invite code (legacy token counts as admin).
        let (st, v, _) = call_as(&app, "GET", "/api/admin/invite-code", Some(&alice), None).await;
        assert_eq!((st, v["inviteCode"].as_str()), (StatusCode::OK, Some(INVITE)));
        assert_eq!(call_as(&app, "GET", "/api/admin/invite-code", Some(&bob), None).await.0, StatusCode::FORBIDDEN);
        assert_eq!(call_as(&app, "GET", "/api/admin/invite-code", Some(LEGACY), None).await.0, StatusCode::OK);
        assert_eq!(call_as(&app, "GET", "/api/auth/me", Some("bogus"), None).await.0, StatusCode::UNAUTHORIZED);
    }

    #[tokio::test]
    async fn libraries_never_leak_between_users_and_stats_are_real() {
        let dir = tempfile::tempdir().unwrap();
        let app = app(dir.path());
        let (alice, _) = token_for(&app, "alice").await;
        let (bob, _) = token_for(&app, "bob").await;
        let now = now_ms();

        let mut done = prog("m1", "/c/1", 19.0, now);
        done.completed = true;
        let push = json!({ "library": [lib("m1", "Berserk", now), lib("m2", "Vagabond", now)], "progress": [done] });
        let (st, v, _) = call_as(&app, "POST", "/api/sync/push", Some(&alice), Some(push)).await;
        assert_eq!(st, StatusCode::OK, "{v}");
        // Legacy token = its own user.
        call_as(&app, "POST", "/api/sync/push", Some(LEGACY), Some(json!({ "library": [lib("legacy", "Old", now)] }))).await;

        for (tok, expect) in [(&bob, vec![]), (&LEGACY.to_string(), vec!["Old"])] {
            let (_, snap, _) = call_as(&app, "GET", "/api/sync/snapshot", Some(tok), None).await;
            let titles: Vec<_> = snap["library"].as_array().unwrap().iter().map(|e| e["title"].as_str().unwrap()).collect();
            assert_eq!(titles, expect);
            assert!(snap["progress"].as_array().unwrap().is_empty());
            let (_, delta, _) = call_as(&app, "GET", "/api/sync/changes?since=0", Some(tok), None).await;
            assert_eq!(delta["library"].as_array().unwrap().len(), expect.len());
            let (_, backup, _) = call_as(&app, "GET", "/api/backup/export", Some(tok), None).await;
            assert_eq!(backup["library"].as_array().unwrap().len(), expect.len());
        }
        // Bob deleting / replace-importing doesn't touch Alice.
        call_as(&app, "POST", "/api/sync/push", Some(&bob), Some(json!({ "deletedMediaIds": ["m1"] }))).await;
        call_as(&app, "POST", "/api/backup/import?mode=replace", Some(&bob), Some(json!({ "library": [] }))).await;
        let (_, snap, _) = call_as(&app, "GET", "/api/sync/snapshot", Some(&alice), None).await;
        assert_eq!(snap["library"].as_array().unwrap().len(), 2);
        assert!(snap["deletedMediaIds"].as_array().unwrap().is_empty());

        let (_, me, _) = call_as(&app, "GET", "/api/auth/me", Some(&alice), None).await;
        assert_eq!(me["stats"]["mangaInLibrary"], 2);
        assert_eq!(me["stats"]["chaptersCompleted"], 1);
        assert_eq!(me["currentlyActive"]["title"], "T");
        assert_eq!(me["currentlyActive"]["type"], "manga");
        let (_, me, _) = call_as(&app, "GET", "/api/auth/me", Some(&bob), None).await;
        assert_eq!(me["stats"]["mangaInLibrary"], 0);
        assert!(me.get("currentlyActive").is_none());
    }

    #[tokio::test]
    async fn friends_and_activity_feed() {
        let dir = tempfile::tempdir().unwrap();
        let app = app(dir.path());
        let (alice, a) = token_for(&app, "alice").await;
        let (bob, _) = token_for(&app, "bob").await;
        let (carol, c) = token_for(&app, "carol").await;

        // Bob → Alice by @username; Alice → Carol by friend code (lowercase).
        let (st, req, _) = call_as(&app, "POST", "/api/friends/request", Some(&bob), Some(json!({ "query": "@ALICE" }))).await;
        assert_eq!(st, StatusCode::OK, "{req}");
        assert_eq!((req["status"].as_str(), req["direction"].as_str()), (Some("pending"), Some("outgoing")));
        assert_eq!(req["user"]["id"], a["id"]);
        let fid = req["friendshipId"].as_str().unwrap().to_string();
        let code = c["friendCode"].as_str().unwrap().to_lowercase();
        let (st, _, _) = call_as(&app, "POST", "/api/friends/request", Some(&alice), Some(json!({ "query": code }))).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(call_as(&app, "POST", "/api/friends/request", Some(&alice), Some(json!({ "query": "@nobody" }))).await.0, StatusCode::NOT_FOUND);

        let (_, list, _) = call_as(&app, "GET", "/api/friends", Some(&alice), None).await;
        let list = list.as_array().unwrap();
        assert_eq!(list.len(), 2);
        let incoming = list.iter().find(|f| f["friendshipId"] == fid.as_str()).unwrap();
        assert_eq!((incoming["direction"].as_str(), incoming["user"]["username"].as_str()), (Some("incoming"), Some("bob")));

        // Only the addressee can accept; strangers get 404.
        assert_eq!(call_as(&app, "POST", &format!("/api/friends/{fid}/accept"), Some(&bob), None).await.0, StatusCode::FORBIDDEN);
        assert_eq!(call_as(&app, "POST", &format!("/api/friends/{fid}/accept"), Some(&carol), None).await.0, StatusCode::NOT_FOUND);
        let (st, acc, _) = call_as(&app, "POST", &format!("/api/friends/{fid}/accept"), Some(&alice), None).await;
        assert_eq!((st, acc["status"].as_str()), (StatusCode::OK, Some("accepted")));

        // Activity: Bob syncs a fresh completion + adds a title; Carol (pending only) also syncs.
        let now = now_ms();
        let mut done = prog("m9", "/c/10", 20.0, now);
        done.completed = true;
        done.media_title = "Vinland Saga".into();
        done.item_name = "Chapter 10".into();
        let mut added = lib("m9", "Vinland Saga", now);
        added.added_at = now;
        call_as(&app, "POST", "/api/sync/push", Some(&bob), Some(json!({ "library": [added], "progress": [done.clone()] }))).await;
        // Re-pushing the same completion doesn't duplicate the event.
        call_as(&app, "POST", "/api/sync/push", Some(&bob), Some(json!({ "progress": [done] }))).await;
        let mut secret = lib("secret", "Carol's", now);
        secret.added_at = now;
        call_as(&app, "POST", "/api/sync/push", Some(&carol), Some(json!({ "library": [secret] }))).await;

        let (_, feed, _) = call_as(&app, "GET", "/api/activity", Some(&alice), None).await;
        let feed = feed.as_array().unwrap();
        let kinds: Vec<_> = feed.iter().map(|e| (e["username"].as_str().unwrap(), e["kind"].as_str().unwrap())).collect();
        assert_eq!(kinds.iter().filter(|(_, k)| *k == "completed_item").count(), 1, "{kinds:?}");
        assert!(kinds.contains(&("bob", "added_library")));
        assert!(kinds.iter().all(|(u, _)| *u == "bob"), "carol is not an accepted friend: {kinds:?}");
        let comp = feed.iter().find(|e| e["kind"] == "completed_item").unwrap();
        assert_eq!((comp["mediaTitle"].as_str(), comp["itemName"].as_str(), comp["mediaType"].as_str()),
            (Some("Vinland Saga"), Some("Chapter 10"), Some("manga")));
        assert!(feed.windows(2).all(|w| w[0]["createdAt"].as_i64() >= w[1]["createdAt"].as_i64()), "newest first");

        // Bob stops sharing → hidden from Alice, still visible to himself.
        call_as(&app, "PATCH", "/api/profile", Some(&bob), Some(json!({ "shareActivity": false }))).await;
        let (_, feed, _) = call_as(&app, "GET", "/api/activity", Some(&alice), None).await;
        assert!(feed.as_array().unwrap().is_empty());
        let (_, feed, _) = call_as(&app, "GET", "/api/activity", Some(&bob), None).await;
        assert_eq!(feed.as_array().unwrap().len(), 2);

        // Unfriend.
        let (st, v, _) = call_as(&app, "DELETE", &format!("/api/friends/{fid}"), Some(&bob), None).await;
        assert_eq!((st, v["ok"].as_bool()), (StatusCode::OK, Some(true)));
        assert_eq!(call_as(&app, "DELETE", &format!("/api/friends/{fid}"), Some(&bob), None).await.0, StatusCode::NOT_FOUND);
        let (_, list, _) = call_as(&app, "GET", "/api/friends", Some(&bob), None).await;
        assert!(list.as_array().unwrap().is_empty());
    }

    #[tokio::test]
    async fn groups_recommendations_chat_and_watch_party() {
        let dir = tempfile::tempdir().unwrap();
        let app = app(dir.path());
        let (alice, a) = token_for(&app, "alice").await;
        let (bob, b) = token_for(&app, "bob").await;
        let (eve, _) = token_for(&app, "eve").await;

        let (st, g, _) = call_as(&app, "POST", "/api/groups", Some(&alice), Some(json!({ "name": " Club Seinen ", "description": "Berserk & co" }))).await;
        assert_eq!(st, StatusCode::OK, "{g}");
        assert_eq!((g["name"].as_str(), g["myRole"].as_str(), g["memberCount"].as_i64()), (Some("Club Seinen"), Some("owner"), Some(1)));
        assert_eq!(g["ownerId"], a["id"]);
        let gid = g["id"].as_str().unwrap().to_string();
        let code = g["inviteCode"].as_str().unwrap().to_string();
        assert_eq!(call_as(&app, "POST", "/api/groups", Some(&alice), Some(json!({ "name": "  " }))).await.0, StatusCode::BAD_REQUEST);

        // Non-members are locked out.
        assert_eq!(call_as(&app, "GET", &format!("/api/groups/{gid}"), Some(&bob), None).await.0, StatusCode::FORBIDDEN);
        assert_eq!(call_as(&app, "GET", "/api/groups/nope", Some(&bob), None).await.0, StatusCode::NOT_FOUND);
        assert_eq!(call_as(&app, "POST", &format!("/api/groups/{gid}/messages"), Some(&bob), Some(json!({ "body": "hi" }))).await.0, StatusCode::FORBIDDEN);

        // Join (code is case-insensitive) and idempotent re-join.
        assert_eq!(call_as(&app, "POST", "/api/groups/join", Some(&bob), Some(json!({ "inviteCode": "WRONG-CODE" }))).await.0, StatusCode::NOT_FOUND);
        let (st, j, _) = call_as(&app, "POST", "/api/groups/join", Some(&bob), Some(json!({ "inviteCode": code.to_lowercase() }))).await;
        assert_eq!(st, StatusCode::OK, "{j}");
        assert_eq!((j["myRole"].as_str(), j["memberCount"].as_i64()), (Some("member"), Some(2)));
        let (_, j, _) = call_as(&app, "POST", "/api/groups/join", Some(&bob), Some(json!({ "inviteCode": code }))).await;
        assert_eq!(j["memberCount"], 2);
        let (_, list, _) = call_as(&app, "GET", "/api/groups", Some(&bob), None).await;
        assert_eq!(list.as_array().unwrap().len(), 1);
        let (_, list, _) = call_as(&app, "GET", "/api/groups", Some(&eve), None).await;
        assert!(list.as_array().unwrap().is_empty());

        // Recommendation, chat, watch party.
        let (st, rec, _) = call_as(&app, "POST", &format!("/api/groups/{gid}/recommendations"), Some(&bob), Some(json!({
            "mediaType": "anime", "sourceId": "animeflv-es", "mediaUrl": "/anime/frieren", "title": "Frieren",
            "thumbnailUrl": "https://img/frieren.jpg", "comment": "Obra maestra", "rating": 5
        }))).await;
        assert_eq!(st, StatusCode::OK, "{rec}");
        assert_eq!((rec["username"].as_str(), rec["mediaType"].as_str(), rec["rating"].as_f64()), (Some("bob"), Some("anime"), Some(5.0)));
        assert_eq!(call_as(&app, "POST", &format!("/api/groups/{gid}/recommendations"), Some(&bob), Some(json!({
            "mediaType": "anime", "sourceId": "s", "mediaUrl": "/x", "title": "X", "comment": "", "rating": 99
        }))).await.0, StatusCode::BAD_REQUEST);
        for (tok, body) in [(&alice, "¡Bienvenido!"), (&bob, "Gracias 🦀")] {
            let (st, m, _) = call_as(&app, "POST", &format!("/api/groups/{gid}/messages"), Some(tok), Some(json!({ "body": body }))).await;
            assert_eq!((st, m["body"].as_str()), (StatusCode::OK, Some(body)));
        }
        assert_eq!(call_as(&app, "POST", &format!("/api/groups/{gid}/messages"), Some(&bob), Some(json!({ "body": "   " }))).await.0, StatusCode::BAD_REQUEST);

        let party = json!({
            "groupId": gid, "hostUserId": "ignored", "hostDisplayName": "ignored",
            "sourceId": "animeflv-es", "mediaUrl": "/anime/frieren", "mediaTitle": "Frieren",
            "episodeUrl": "/ver/frieren-1", "episodeName": "Episodio 1", "positionSecs": 125.5, "isPlaying": true, "updatedAt": 0
        });
        let (st, wp, _) = call_as(&app, "POST", &format!("/api/groups/{gid}/watch-party"), Some(&alice), Some(party)).await;
        assert_eq!(st, StatusCode::OK, "{wp}");
        assert_eq!((wp["hostUserId"].as_str(), wp["hostDisplayName"].as_str()), (a["id"].as_str(), Some("alice san")));
        assert_eq!((wp["positionSecs"].as_f64(), wp["isPlaying"].as_bool()), (Some(125.5), Some(true)));
        // Bob takes over and pauses.
        let (_, wp, _) = call_as(&app, "POST", &format!("/api/groups/{gid}/watch-party"), Some(&bob), Some(json!({
            "sourceId": "animeflv-es", "mediaUrl": "/anime/frieren", "mediaTitle": "Frieren",
            "episodeUrl": "/ver/frieren-1", "episodeName": "Episodio 1", "positionSecs": 130, "isPlaying": false
        }))).await;
        assert_eq!((wp["hostUserId"].as_str(), wp["isPlaying"].as_bool()), (b["id"].as_str(), Some(false)));
        assert_eq!(call_as(&app, "POST", &format!("/api/groups/{gid}/watch-party"), Some(&eve), Some(json!({
            "sourceId": "s", "mediaUrl": "/m", "mediaTitle": "M", "episodeUrl": "/e", "episodeName": "E", "positionSecs": 0, "isPlaying": true
        }))).await.0, StatusCode::FORBIDDEN);

        let (st, d, _) = call_as(&app, "GET", &format!("/api/groups/{gid}"), Some(&alice), None).await;
        assert_eq!(st, StatusCode::OK, "{d}");
        assert_eq!(d["group"]["memberCount"], 2);
        let members: Vec<_> = d["members"].as_array().unwrap().iter().map(|m| (m["user"]["username"].as_str().unwrap(), m["role"].as_str().unwrap())).collect();
        assert_eq!(members, [("alice", "owner"), ("bob", "member")]);
        assert_eq!(d["recommendations"][0]["title"], "Frieren");
        let msgs: Vec<_> = d["messages"].as_array().unwrap().iter().map(|m| m["body"].as_str().unwrap()).collect();
        assert_eq!(msgs, ["¡Bienvenido!", "Gracias 🦀"], "chat order");
        assert_eq!(d["messages"][1]["username"], "bob");
        assert_eq!(d["watchParty"]["positionSecs"], 130.0);

        // A fresh group has `watchParty: null`.
        let (_, g2, _) = call_as(&app, "POST", "/api/groups", Some(&eve), Some(json!({ "name": "Solo" }))).await;
        let (_, d2, _) = call_as(&app, "GET", &format!("/api/groups/{}", g2["id"].as_str().unwrap()), Some(&eve), None).await;
        assert!(d2["watchParty"].is_null() && d2.get("watchParty").is_some());

        // Recommendations + joins show up in Bob's own feed.
        let (_, feed, _) = call_as(&app, "GET", "/api/activity", Some(&bob), None).await;
        let kinds: Vec<_> = feed.as_array().unwrap().iter().map(|e| e["kind"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["recommended", "joined_group"]);
        assert_eq!(feed[0]["mediaId"], "animeflv-es::/anime/frieren");
        assert_eq!(feed[0]["rating"], 5.0);
        assert_eq!(feed[1]["note"], "Club Seinen");
    }
}
