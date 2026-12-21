//! HTTP handlers for public profiles, shared extensions and direct media
//! shares. Contract: `src/lib/socialClient.ts` + `shared/social-types.ts`.

use axum::extract::{Path, State};
use axum::routing::{delete, get};
use axum::{Extension, Json, Router};
use rusqlite::Connection;
use serde_json::{json, Value};

use crate::api::{blocking, ApiResult, AppState};
use crate::auth::AuthUser;
use crate::community::{self, *};
use crate::db::now_ms;

/// Routes behind `require_user` (an `AuthUser` extension is always present).
pub fn protected_routes() -> Router<AppState> {
    Router::new()
        .route("/api/users/{username}/profile", get(user_profile))
        .route("/api/shared/extensions", get(list_extensions).post(share_extension))
        .route("/api/shared/extensions/{share_id}", delete(delete_extension))
        .route("/api/shared/media", get(list_media).post(share_media))
        .route("/api/shared/media/{share_id}", delete(delete_media))
}

async fn with_db<T: Send + 'static>(
    s: &AppState,
    f: impl FnOnce(&mut Connection) -> anyhow::Result<T> + Send + 'static,
) -> ApiResult<T> {
    let db = s.db.clone();
    blocking(move || db.with_conn(f)).await
}

async fn user_profile(
    State(s): State<AppState>,
    Extension(u): Extension<AuthUser>,
    Path(username): Path<String>,
) -> ApiResult<Json<PublicProfileBundle>> {
    Ok(Json(with_db(&s, move |c| community::public_profile(c, &u, &username)).await?))
}

async fn list_extensions(State(s): State<AppState>, Extension(u): Extension<AuthUser>) -> ApiResult<Json<Vec<SharedExtension>>> {
    Ok(Json(with_db(&s, move |c| community::list_shared_extensions(c, &u.id)).await?))
}

async fn share_extension(
    State(s): State<AppState>,
    Extension(u): Extension<AuthUser>,
    Json(input): Json<ShareExtensionInput>,
) -> ApiResult<Json<SharedExtension>> {
    Ok(Json(with_db(&s, move |c| community::share_extension(c, &u.id, &input, now_ms())).await?))
}

async fn delete_extension(
    State(s): State<AppState>,
    Extension(u): Extension<AuthUser>,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    with_db(&s, move |c| community::delete_shared_extension(c, &u, &id)).await?;
    Ok(Json(json!({ "ok": true })))
}

async fn list_media(State(s): State<AppState>, Extension(u): Extension<AuthUser>) -> ApiResult<Json<MediaInbox>> {
    Ok(Json(with_db(&s, move |c| community::list_media_shares(c, &u.id)).await?))
}

async fn share_media(
    State(s): State<AppState>,
    Extension(u): Extension<AuthUser>,
    Json(input): Json<ShareMediaInput>,
) -> ApiResult<Json<DirectMediaShare>> {
    Ok(Json(with_db(&s, move |c| community::share_media(c, &u.id, &input, now_ms())).await?))
}

async fn delete_media(
    State(s): State<AppState>,
    Extension(u): Extension<AuthUser>,
    Path(id): Path<String>,
) -> ApiResult<Json<Value>> {
    with_db(&s, move |c| community::delete_media_share(c, &u.id, &id)).await?;
    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use crate::api::tests::{app, call_as, INVITE};
    use crate::community::{MAX_EXTENSION_CODE_BYTES, PROFILE_FORBIDDEN};
    use crate::db::now_ms;
    use crate::db::tests::lib;
    use axum::http::StatusCode;
    use axum::Router;
    use serde_json::{json, Value};

    async fn token_for(app: &Router, username: &str) -> (String, Value) {
        let body = json!({ "username": username, "password": "hunter22", "inviteCode": INVITE });
        let (st, v, _) = call_as(app, "POST", "/api/auth/register", None, Some(body)).await;
        assert_eq!(st, StatusCode::OK, "{v}");
        (v["token"].as_str().unwrap().to_string(), v["user"].clone())
    }

    async fn befriend(app: &Router, a: &str, b: &str, b_name: &str) {
        let (st, req, _) = call_as(app, "POST", "/api/friends/request", Some(a), Some(json!({ "query": b_name }))).await;
        assert_eq!(st, StatusCode::OK, "{req}");
        let fid = req["friendshipId"].as_str().unwrap();
        let (st, _, _) = call_as(app, "POST", &format!("/api/friends/{fid}/accept"), Some(b), None).await;
        assert_eq!(st, StatusCode::OK);
    }

    async fn group_with(app: &Router, owner: &str, members: &[&str]) -> String {
        let (_, g, _) = call_as(app, "POST", "/api/groups", Some(owner), Some(json!({ "name": "Club" }))).await;
        for m in members {
            let (st, _, _) =
                call_as(app, "POST", "/api/groups/join", Some(m), Some(json!({ "inviteCode": g["inviteCode"] }))).await;
            assert_eq!(st, StatusCode::OK);
        }
        g["id"].as_str().unwrap().to_string()
    }

    fn native_ext(name: &str) -> Value {
        json!({
            "extId": format!("kaniyomi.{name}"), "name": name, "type": "manga", "lang": "es", "version": "1.0.0",
            "baseUrl": "https://example.org", "kind": "native-code", "code": "export default {}"
        })
    }

    fn names(v: &Value) -> Vec<String> {
        v.as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap().to_string()).collect()
    }

    #[tokio::test]
    async fn change_password_verifies_current_and_keeps_sessions() {
        let dir = tempfile::tempdir().unwrap();
        let app = app(dir.path());
        let (alice, _) = token_for(&app, "alice").await;
        let url = "/api/auth/change-password";

        let (st, v, _) = call_as(&app, "POST", url, Some(&alice), Some(json!({ "currentPassword": "wrong!", "newPassword": "newpass1" }))).await;
        assert_eq!((st, v["error"].as_str()), (StatusCode::FORBIDDEN, Some("current password is incorrect")));
        let (st, _, _) = call_as(&app, "POST", url, Some(&alice), Some(json!({ "currentPassword": "hunter22", "newPassword": "12345" }))).await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "too short");
        assert_eq!(call_as(&app, "POST", url, None, Some(json!({ "currentPassword": "hunter22", "newPassword": "newpass1" }))).await.0, StatusCode::UNAUTHORIZED);
        // The legacy user has no password and can't set one this way.
        let (st, _, _) = call_as(&app, "POST", url, Some("test-token-123"), Some(json!({ "currentPassword": "", "newPassword": "newpass1" }))).await;
        assert_eq!(st, StatusCode::FORBIDDEN);

        let (st, v, _) = call_as(&app, "POST", url, Some(&alice), Some(json!({ "currentPassword": "hunter22", "newPassword": "newpass1" }))).await;
        assert_eq!((st, v["ok"].as_bool()), (StatusCode::OK, Some(true)), "{v}");
        let login = |pw: &str| json!({ "username": "alice", "password": pw });
        assert_eq!(call_as(&app, "POST", "/api/auth/login", None, Some(login("hunter22"))).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(call_as(&app, "POST", "/api/auth/login", None, Some(login("newpass1"))).await.0, StatusCode::OK);
        assert_eq!(call_as(&app, "GET", "/api/auth/me", Some(&alice), None).await.0, StatusCode::OK, "session stays valid");
    }

    #[tokio::test]
    async fn signing_out_ends_only_that_session() {
        let dir = tempfile::tempdir().unwrap();
        let app = app(dir.path());
        let (phone, _) = token_for(&app, "alice").await;
        let (bob, _) = token_for(&app, "bob").await;
        let (_, v, _) = call_as(&app, "POST", "/api/auth/login", None, Some(json!({ "username": "alice", "password": "hunter22" }))).await;
        let laptop = v["token"].as_str().unwrap().to_string();

        let logout = |token: Option<String>| {
            let app = app.clone();
            async move { call_as(&app, "POST", "/api/auth/logout", token.as_deref(), None).await }
        };
        let (st, v, _) = logout(Some(phone.clone())).await;
        assert_eq!((st, v["ok"].as_bool()), (StatusCode::OK, Some(true)));
        for (token, expected) in [(&phone, StatusCode::UNAUTHORIZED), (&laptop, StatusCode::OK), (&bob, StatusCode::OK)] {
            for url in ["/api/auth/me", "/api/sync/snapshot"] {
                assert_eq!(call_as(&app, "GET", url, Some(token), None).await.0, expected, "{url}");
            }
        }
        assert_eq!(logout(Some(phone)).await.0, StatusCode::UNAUTHORIZED, "again: nothing left to end");
        assert_eq!(logout(None).await.0, StatusCode::UNAUTHORIZED);
        // The token of the server is not a session: it goes on working.
        assert_eq!(logout(Some("test-token-123".into())).await.0, StatusCode::OK);
        assert_eq!(call_as(&app, "GET", "/api/sync/snapshot", Some("test-token-123"), None).await.0, StatusCode::OK);
    }

    #[tokio::test]
    async fn profile_endpoint_respects_relationships_and_privacy_toggles() {
        let dir = tempfile::tempdir().unwrap();
        let app = app(dir.path());
        let (alice, a) = token_for(&app, "alice").await;
        let (bob, _) = token_for(&app, "bob").await;
        let (carol, _) = token_for(&app, "carol").await;
        let (dave, _) = token_for(&app, "dave").await;
        befriend(&app, &bob, &alice, "@alice").await;
        let gid = group_with(&app, &alice, &[&dave]).await;

        // Profile JSON carries the new fields everywhere.
        let (_, me, _) = call_as(&app, "GET", "/api/auth/me", Some(&alice), None).await;
        assert_eq!(me["bannerColor"], "#ff6a1a");
        assert_eq!((me["shareFavorites"].as_bool(), me["shareStats"].as_bool(), me["shareExtensions"].as_bool()), (Some(true), Some(true), Some(true)));
        let (st, p, _) = call_as(&app, "PATCH", "/api/profile", Some(&alice), Some(json!({ "bannerColor": "#00AAFF", "bio": "Seinen" }))).await;
        assert_eq!((st, p["bannerColor"].as_str()), (StatusCode::OK, Some("#00aaff")));
        assert_eq!(call_as(&app, "PATCH", "/api/profile", Some(&alice), Some(json!({ "bannerColor": "red" }))).await.0, StatusCode::BAD_REQUEST);

        // Alice's library: one favorite + a regular entry; one shared extension; activity.
        let now = now_ms();
        let mut fav = lib("m1", "Berserk", now);
        fav.category = "Favoritos".into();
        call_as(&app, "POST", "/api/sync/push", Some(&alice), Some(json!({ "library": [fav, lib("m2", "Vagabond", now)] }))).await;
        let (st, _, _) = call_as(&app, "POST", "/api/shared/extensions", Some(&alice), Some(native_ext("MiFuente"))).await;
        assert_eq!(st, StatusCode::OK);

        let url = "/api/users/@ALICE/profile";
        for viewer in [&bob, &dave, &alice] {
            let (st, b, _) = call_as(&app, "GET", url, Some(viewer), None).await;
            assert_eq!(st, StatusCode::OK, "{b}");
            assert_eq!(b["profile"]["id"], a["id"]);
            assert_eq!(b["profile"]["bannerColor"], "#00aaff");
            assert_eq!(b["profile"]["stats"]["mangaInLibrary"], 2);
            assert_eq!(b["profile"]["stats"]["favoritesCount"], 1);
            let favs: Vec<_> = b["favorites"].as_array().unwrap().iter().map(|e| e["title"].as_str().unwrap()).collect();
            assert_eq!(favs, ["Berserk"]);
            assert_eq!(names(&b["sharedExtensions"]), ["MiFuente"]);
            assert!(!b["recentActivity"].as_array().unwrap().is_empty());
            assert!(b["recentActivity"].as_array().unwrap().len() <= 15);
        }
        // Strangers are refused; unknown users 404; the legacy admin token may look.
        let (st, v, _) = call_as(&app, "GET", url, Some(&carol), None).await;
        assert_eq!((st, v["error"].as_str()), (StatusCode::FORBIDDEN, Some(PROFILE_FORBIDDEN)));
        assert_eq!(call_as(&app, "GET", "/api/users/ghost/profile", Some(&bob), None).await.0, StatusCode::NOT_FOUND);
        assert_eq!(call_as(&app, "GET", url, Some("test-token-123"), None).await.0, StatusCode::OK);
        assert_eq!(call_as(&app, "GET", url, None, None).await.0, StatusCode::UNAUTHORIZED);

        // Privacy switches off → friends see empty sections and zeroed stats.
        let off = json!({ "shareFavorites": false, "shareStats": false, "shareExtensions": false, "shareActivity": false });
        let (_, p, _) = call_as(&app, "PATCH", "/api/profile", Some(&alice), Some(off)).await;
        assert_eq!((p["shareFavorites"].as_bool(), p["shareStats"].as_bool()), (Some(false), Some(false)));
        let (_, b, _) = call_as(&app, "GET", url, Some(&bob), None).await;
        assert_eq!(b["profile"]["stats"], json!({ "mangaInLibrary": 0, "animeInLibrary": 0, "chaptersCompleted": 0,
            "episodesCompleted": 0, "animeMinutesWatched": 0, "favoritesCount": 0 }));
        for k in ["favorites", "sharedExtensions", "recentActivity"] {
            assert!(b[k].as_array().unwrap().is_empty(), "{k}: {b}");
        }
        // …stats are hidden in friend lists / group members too…
        let (_, friends, _) = call_as(&app, "GET", "/api/friends", Some(&bob), None).await;
        assert_eq!(friends[0]["user"]["stats"]["mangaInLibrary"], 0);
        let (_, d, _) = call_as(&app, "GET", &format!("/api/groups/{gid}"), Some(&dave), None).await;
        assert_eq!(d["members"][0]["user"]["stats"]["mangaInLibrary"], 0);
        // …but the owner still sees everything.
        let (_, b, _) = call_as(&app, "GET", url, Some(&alice), None).await;
        assert_eq!(b["profile"]["stats"]["mangaInLibrary"], 2);
        assert_eq!(b["favorites"].as_array().unwrap().len(), 1);
        assert_eq!(b["sharedExtensions"].as_array().unwrap().len(), 1);
        assert!(!b["recentActivity"].as_array().unwrap().is_empty());

        // Each toggle is independent.
        call_as(&app, "PATCH", "/api/profile", Some(&alice), Some(json!({ "shareFavorites": true }))).await;
        let (_, b, _) = call_as(&app, "GET", url, Some(&bob), None).await;
        assert_eq!(b["favorites"].as_array().unwrap().len(), 1);
        assert!(b["sharedExtensions"].as_array().unwrap().is_empty());
        assert_eq!(b["profile"]["stats"]["mangaInLibrary"], 0);

        // No 'Favoritos' yet → the shelf falls back to the library.
        call_as(&app, "POST", "/api/sync/push", Some(&bob), Some(json!({ "library": [lib("x", "Dorohedoro", now)] }))).await;
        let (_, b, _) = call_as(&app, "GET", "/api/users/bob/profile", Some(&alice), None).await;
        assert_eq!(b["favorites"][0]["title"], "Dorohedoro");
        assert_eq!(b["profile"]["stats"]["favoritesCount"], 0);
    }

    #[tokio::test]
    async fn shared_extensions_visibility_validation_and_deletion() {
        let dir = tempfile::tempdir().unwrap();
        let app = app(dir.path());
        let (alice, _) = token_for(&app, "alice").await; // admin
        let (bob, b) = token_for(&app, "bob").await;
        let (carol, _) = token_for(&app, "carol").await;
        let (dave, _) = token_for(&app, "dave").await;
        befriend(&app, &bob, &carol, "carol").await;
        let gid = group_with(&app, &bob, &[&dave]).await;
        let url = "/api/shared/extensions";

        // Validation.
        let mut bad = native_ext("X");
        bad["kind"] = json!("apk");
        assert_eq!(call_as(&app, "POST", url, Some(&bob), Some(bad)).await.0, StatusCode::BAD_REQUEST);
        let mut no_code = native_ext("X");
        no_code["code"] = json!("  ");
        assert_eq!(call_as(&app, "POST", url, Some(&bob), Some(no_code)).await.0, StatusCode::BAD_REQUEST);
        let mut huge = native_ext("X");
        huge["code"] = json!("a".repeat(MAX_EXTENSION_CODE_BYTES + 1));
        let (st, v, _) = call_as(&app, "POST", url, Some(&bob), Some(huge)).await;
        assert_eq!((st, v["error"].as_str()), (StatusCode::BAD_REQUEST, Some("code must be at most 512 KB")));
        let mut max = native_ext("Max");
        max["code"] = json!("a".repeat(MAX_EXTENSION_CODE_BYTES));
        let (st, max, _) = call_as(&app, "POST", url, Some(&bob), Some(max)).await;
        assert_eq!(st, StatusCode::OK, "exactly 512 KB is fine");
        let bad_repo = json!({ "extId": "r", "name": "R", "type": "anime", "kind": "repo-url", "repoUrl": "ftp://x" });
        assert_eq!(call_as(&app, "POST", url, Some(&bob), Some(bad_repo)).await.0, StatusCode::BAD_REQUEST);
        let no_pkg = json!({ "extId": "p", "name": "P", "type": "manga", "kind": "suwayomi-pkg" });
        assert_eq!(call_as(&app, "POST", url, Some(&bob), Some(no_pkg)).await.0, StatusCode::BAD_REQUEST);
        let mut foreign = native_ext("X");
        foreign["groupId"] = json!(gid);
        assert_eq!(call_as(&app, "POST", url, Some(&carol), Some(foreign)).await.0, StatusCode::FORBIDDEN, "not a member");
        let mut missing = native_ext("X");
        missing["groupId"] = json!("nope");
        assert_eq!(call_as(&app, "POST", url, Some(&bob), Some(missing)).await.0, StatusCode::NOT_FOUND);

        // Personal share (friends) + group share (members).
        let pkg = json!({ "extId": "eu.kanade.es.tmo", "name": "TMO", "type": "manga", "lang": "es", "version": "1.4.2",
            "baseUrl": "https://tmo", "kind": "suwayomi-pkg", "pkgName": "eu.kanade.tachiyomi.extension.es.tmo", "description": "Keiyoushi" });
        let (st, personal, _) = call_as(&app, "POST", url, Some(&bob), Some(pkg)).await;
        assert_eq!(st, StatusCode::OK, "{personal}");
        assert_eq!((personal["username"].as_str(), personal["kind"].as_str(), personal["type"].as_str()), (Some("bob"), Some("suwayomi-pkg"), Some("manga")));
        assert_eq!(personal["pkgName"], "eu.kanade.tachiyomi.extension.es.tmo");
        assert!(personal.get("groupId").is_none() && personal.get("code").is_none());
        let mut grp = json!({ "extId": "yuzono.animeflv", "name": "AnimeFLV", "type": "anime", "lang": "es", "version": "2",
            "baseUrl": "https://animeflv", "kind": "repo-url", "repoUrl": "https://raw.githubusercontent.com/yuzono/repo/index.min.json" });
        grp["groupId"] = json!(gid);
        let (st, group_ext, _) = call_as(&app, "POST", url, Some(&bob), Some(grp)).await;
        assert_eq!((st, group_ext["groupId"].as_str()), (StatusCode::OK, Some(gid.as_str())));

        let (_, l, _) = call_as(&app, "GET", url, Some(&bob), None).await;
        assert_eq!(names(&l), ["AnimeFLV", "TMO", "Max"], "own, newest first");
        let (_, l, _) = call_as(&app, "GET", url, Some(&carol), None).await;
        assert_eq!(names(&l), ["TMO", "Max"], "friend: personal shares only");
        let (_, l, _) = call_as(&app, "GET", url, Some(&dave), None).await;
        assert_eq!(names(&l), ["AnimeFLV"], "group member: group shares only");
        let (_, l, _) = call_as(&app, "GET", url, Some(&alice), None).await;
        assert!(l.as_array().unwrap().is_empty(), "stranger");

        // Group detail lists the group's extensions.
        let (_, d, _) = call_as(&app, "GET", &format!("/api/groups/{gid}"), Some(&dave), None).await;
        assert_eq!(names(&d["sharedExtensions"]), ["AnimeFLV"]);
        assert_eq!(d["sharedExtensions"][0]["repoUrl"], group_ext["repoUrl"]);
        assert!(d.get("messages").is_some(), "legacy field kept");

        // shareExtensions=false hides personal shares from friends, not explicit group shares.
        call_as(&app, "PATCH", "/api/profile", Some(&bob), Some(json!({ "shareExtensions": false }))).await;
        assert!(call_as(&app, "GET", url, Some(&carol), None).await.1.as_array().unwrap().is_empty());
        assert_eq!(names(&call_as(&app, "GET", url, Some(&dave), None).await.1), ["AnimeFLV"]);
        call_as(&app, "PATCH", "/api/profile", Some(&bob), Some(json!({ "shareExtensions": true }))).await;

        // Recorded in the activity feed.
        let (_, feed, _) = call_as(&app, "GET", "/api/activity", Some(&carol), None).await;
        let shared: Vec<_> = feed.as_array().unwrap().iter().filter(|e| e["kind"] == "shared_extension").collect();
        assert_eq!(shared.len(), 3);
        assert_eq!((shared[0]["mediaTitle"].as_str(), shared[0]["note"].as_str()), (Some("AnimeFLV"), Some("Club")));
        assert_eq!(shared[0]["userId"], b["id"]);

        // Deletion: owner or admin only.
        let path = |e: &Value| format!("{url}/{}", e["id"].as_str().unwrap());
        assert_eq!(call_as(&app, "DELETE", &path(&personal), Some(&carol), None).await.0, StatusCode::FORBIDDEN);
        assert_eq!(call_as(&app, "DELETE", &path(&personal), Some(&alice), None).await.0, StatusCode::OK, "admin");
        let (st, v, _) = call_as(&app, "DELETE", &path(&max), Some(&bob), None).await;
        assert_eq!((st, v["ok"].as_bool()), (StatusCode::OK, Some(true)));
        assert_eq!(call_as(&app, "DELETE", &path(&max), Some(&bob), None).await.0, StatusCode::NOT_FOUND);
        assert_eq!(names(&call_as(&app, "GET", url, Some(&bob), None).await.1), ["AnimeFLV"]);
    }

    #[tokio::test]
    async fn direct_media_shares_between_friends() {
        let dir = tempfile::tempdir().unwrap();
        let app = app(dir.path());
        let (alice, a) = token_for(&app, "alice").await;
        let (bob, b) = token_for(&app, "bob").await;
        let (carol, c) = token_for(&app, "carol").await;
        let (dave, _) = token_for(&app, "dave").await;
        befriend(&app, &alice, &bob, "bob").await;
        group_with(&app, &alice, &[&carol]).await;
        let url = "/api/shared/media";
        let share = |to: &str, title: &str| json!({
            "toUsername": to, "mediaType": "anime", "sourceId": "animeflv-es", "mediaUrl": "/anime/frieren",
            "title": title, "thumbnailUrl": "https://img/f.jpg", "note": "Tienes que verla", "rating": 9
        });

        assert_eq!(call_as(&app, "POST", url, Some(&alice), Some(share("@dave", "X"))).await.0, StatusCode::FORBIDDEN, "stranger");
        assert_eq!(call_as(&app, "POST", url, Some(&alice), Some(share("alice", "X"))).await.0, StatusCode::BAD_REQUEST, "self");
        assert_eq!(call_as(&app, "POST", url, Some(&alice), Some(share("@ghost", "X"))).await.0, StatusCode::NOT_FOUND);
        assert_eq!(call_as(&app, "POST", url, Some(&alice), Some(share("", "X"))).await.0, StatusCode::BAD_REQUEST);
        let mut bad = share("bob", "X");
        bad["rating"] = json!(11);
        assert_eq!(call_as(&app, "POST", url, Some(&alice), Some(bad)).await.0, StatusCode::BAD_REQUEST);

        let (st, s1, _) = call_as(&app, "POST", url, Some(&alice), Some(share("@BOB", "Frieren"))).await;
        assert_eq!(st, StatusCode::OK, "{s1}");
        assert_eq!((s1["fromUserId"].as_str(), s1["toUserId"].as_str(), s1["toUsername"].as_str()), (a["id"].as_str(), b["id"].as_str(), Some("bob")));
        assert_eq!((s1["fromUsername"].as_str(), s1["mediaType"].as_str(), s1["rating"].as_f64()), (Some("alice"), Some("anime"), Some(9.0)));
        assert_eq!((s1["note"].as_str(), s1["thumbnailUrl"].as_str()), (Some("Tienes que verla"), Some("https://img/f.jpg")));
        // Group co-member works too, and `toUserId` is accepted as a fallback.
        let mut by_id = share("", "Dandadan");
        by_id["toUserId"] = c["id"].clone();
        by_id["mediaType"] = json!("manga");
        let (st, s2, _) = call_as(&app, "POST", url, Some(&alice), Some(by_id)).await;
        assert_eq!((st, s2["toUsername"].as_str()), (StatusCode::OK, Some("carol")));
        let (_, s3, _) = call_as(&app, "POST", url, Some(&bob), Some(share("alice", "Pluto"))).await;

        let titles = |v: &Value| v.as_array().unwrap().iter().map(|e| e["title"].as_str().unwrap().to_string()).collect::<Vec<_>>();
        let (st, inbox, _) = call_as(&app, "GET", url, Some(&alice), None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(titles(&inbox["incoming"]), ["Pluto"]);
        assert_eq!(titles(&inbox["outgoing"]), ["Dandadan", "Frieren"], "newest first");
        let (_, inbox, _) = call_as(&app, "GET", url, Some(&bob), None).await;
        assert_eq!((titles(&inbox["incoming"]), titles(&inbox["outgoing"])), (vec!["Frieren".to_string()], vec!["Pluto".to_string()]));
        let (_, inbox, _) = call_as(&app, "GET", url, Some(&dave), None).await;
        assert!(inbox["incoming"].as_array().unwrap().is_empty() && inbox["outgoing"].as_array().unwrap().is_empty());

        // Activity: recorded, without leaking the private note.
        let (_, feed, _) = call_as(&app, "GET", "/api/activity", Some(&bob), None).await;
        let ev = feed.as_array().unwrap().iter().find(|e| e["kind"] == "shared_media" && e["userId"] == a["id"]).unwrap().clone();
        assert_eq!((ev["mediaTitle"].as_str(), ev["note"].as_str()), (Some("Dandadan"), Some("@carol")));
        assert!(!feed.to_string().contains("Tienes que verla"));

        // Delete: sender or recipient only.
        let path = |s: &Value| format!("{url}/{}", s["id"].as_str().unwrap());
        assert_eq!(call_as(&app, "DELETE", &path(&s1), Some(&carol), None).await.0, StatusCode::FORBIDDEN);
        let (st, v, _) = call_as(&app, "DELETE", &path(&s1), Some(&bob), None).await;
        assert_eq!((st, v["ok"].as_bool()), (StatusCode::OK, Some(true)), "recipient");
        assert_eq!(call_as(&app, "DELETE", &path(&s1), Some(&alice), None).await.0, StatusCode::NOT_FOUND);
        assert_eq!(call_as(&app, "DELETE", &path(&s3), Some(&bob), None).await.0, StatusCode::OK, "sender");
        let (_, inbox, _) = call_as(&app, "GET", url, Some(&alice), None).await;
        assert!(inbox["incoming"].as_array().unwrap().is_empty());
        assert_eq!(titles(&inbox["outgoing"]), ["Dandadan"]);
    }
}
