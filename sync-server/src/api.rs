//! HTTP routes.

use std::sync::Arc;
use std::time::{Duration, Instant};

use axum::extract::{DefaultBodyLimit, Path, Query, Request, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{middleware, Extension, Json, Router};
use serde::Deserialize;
use serde_json::json;
use tower_http::compression::CompressionLayer;
use tower_http::cors::{AllowOrigin, CorsLayer};

use crate::aniyomi_proxy::{self, AniyomiProxy};
use crate::auth::{require_session, require_user, AuthMode, AuthUser, Authenticator};
use crate::db::{Db, ImportMode, JsonBody};
use crate::error::HttpError;
use crate::mirror::Mirror;
use crate::models::*;
use crate::community_api;
use crate::social_api;
use crate::suwayomi_proxy::{self, SuwayomiProxy};

pub const SERVICE: &str = "kaniyomi-sync";

/// Version of the sync requests: `?protocol=` in the address, 1 when it is missing. It is not a header because
/// the servers before this one only let the app send three of them.
/// 1: up to Kaniyomi 0.4.2. 2: migration records, uploads in pieces, true removal dates.
pub const SYNC_PROTOCOL: u64 = 2;

#[derive(Clone)]
pub struct AppState {
    pub db: Arc<Db>,
    pub mirror: Arc<Mirror>,
    pub started: Instant,
    /// Server invite code required to register every account after the first.
    pub invite_code: Arc<str>,
    /// Sync requests of an older protocol are refused (426); 0 accepts all. Everything else keeps working.
    pub min_sync_protocol: u64,
}

pub struct RouterOptions {
    pub auth: Arc<AuthMode>,
    pub mirror_requires_auth: bool,
    pub max_body_bytes: usize,
    /// Authenticated bridge to a private Suwayomi-Server (`/suwayomi/api/*`); `None` = disabled.
    pub suwayomi: Option<SuwayomiProxy>,
    /// Authenticated bridge to the private anime APK server (`/aniyomi/api/*`); `None` = disabled.
    pub aniyomi: Option<AniyomiProxy>,
}

/// Permissive CORS so Kaniyomi Desktop (Tauri v2 WebView: `tauri://localhost`,
/// `http://tauri.localhost`; Vite dev: `http://127.0.0.1:5173`) can call the API
/// from JS. Auth is a Bearer header (no cookies), so `*` is safe here.
pub fn cors_layer() -> CorsLayer {
    CorsLayer::new()
        .allow_origin(AllowOrigin::any())
        .allow_methods([Method::GET, Method::POST, Method::PATCH, Method::DELETE, Method::OPTIONS])
        .allow_headers([header::AUTHORIZATION, header::CONTENT_TYPE, header::ACCEPT])
        .expose_headers([header::CONTENT_DISPOSITION])
        .allow_private_network(true)
        .max_age(Duration::from_secs(24 * 60 * 60))
}

pub fn router(state: AppState, opts: RouterOptions) -> Router {
    let authn = Arc::new(Authenticator { mode: (*opts.auth).clone(), db: state.db.clone() });
    let auth_layer = middleware::from_fn_with_state(authn.clone(), require_user);

    // The last layer runs first: an old app is refused before its session and its body are read.
    let sync = Router::new()
        .route("/api/sync/snapshot", get(snapshot))
        .route("/api/sync/push", post(push))
        .route("/api/sync/changes", get(changes))
        .route_layer(auth_layer.clone())
        .route_layer(middleware::from_fn_with_state(state.min_sync_protocol, require_protocol));

    let protected = Router::new()
        .route("/api/backup/export", get(backup_export))
        .route("/api/backup/import", post(backup_import))
        .route("/api/mirror/refresh", post(mirror_refresh))
        .route("/api/mirror/status", get(mirror_status))
        .merge(social_api::protected_routes())
        .merge(community_api::protected_routes())
        .route_layer(auth_layer.clone());

    // Always behind auth, whatever the mirror setting: Suwayomi has no login of its own.
    let suwayomi = opts.suwayomi.map(|p| suwayomi_proxy::routes(p).route_layer(auth_layer.clone()));
    let aniyomi = opts.aniyomi.map(|p| {
        aniyomi_proxy::routes(p).route_layer(middleware::from_fn_with_state(authn, require_session))
    });

    let mut mirror = Router::new().route("/mirror/{name}/{*path}", get(mirror_file));
    if opts.mirror_requires_auth {
        mirror = mirror.route_layer(auth_layer);
    }

    let public = Router::new()
        .route("/", get(root))
        .route("/api/health", get(health))
        .merge(social_api::public_routes());

    Router::new()
        .merge(public)
        .merge(sync)
        .merge(protected)
        .merge(mirror)
        .fallback(|| async { (StatusCode::NOT_FOUND, Json(json!({ "ok": false, "error": "not found" }))) })
        .with_state(state)
        .merge(suwayomi.unwrap_or_default())
        .merge(aniyomi.unwrap_or_default())
        .layer(DefaultBodyLimit::max(opts.max_body_bytes))
        .layer(CompressionLayer::new())
        .layer(cors_layer())
}

#[derive(Debug, Deserialize)]
struct ProtocolQuery {
    protocol: Option<String>,
}

async fn require_protocol(State(min): State<u64>, Query(q): Query<ProtocolQuery>, request: Request, next: Next) -> Response {
    let protocol = q.protocol.and_then(|p| p.parse().ok()).unwrap_or(1);
    if protocol >= min {
        return next.run(request).await;
    }
    tracing::info!(protocol, min, "sync refused: the app has to be updated");
    let body = json!({
        "ok": false,
        // Kaniyomi 0.4.2 shows it as it is.
        "error": "Actualiza Kaniyomi para seguir sincronizando",
        "code": "client_outdated",
        "protocol": protocol,
        "minProtocol": min,
    });
    (StatusCode::UPGRADE_REQUIRED, Json(body)).into_response()
}

/// `HttpError` → its status + `{ ok: false, error }`; anything else → 500
/// (details go to the log, not to the client).
pub struct ApiError(anyhow::Error);

impl<E: Into<anyhow::Error>> From<E> for ApiError {
    fn from(e: E) -> Self {
        ApiError(e.into())
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        if let Some(h) = self.0.downcast_ref::<HttpError>() {
            return (h.status, Json(json!({ "ok": false, "error": h.message }))).into_response();
        }
        tracing::error!(error = %format!("{:#}", self.0), "request failed");
        (StatusCode::INTERNAL_SERVER_ERROR, Json(json!({ "ok": false, "error": "internal error" }))).into_response()
    }
}

pub type ApiResult<T> = Result<T, ApiError>;

pub async fn blocking<T: Send + 'static>(f: impl FnOnce() -> anyhow::Result<T> + Send + 'static) -> ApiResult<T> {
    Ok(tokio::task::spawn_blocking(f).await??)
}

async fn root() -> Json<serde_json::Value> {
    Json(json!({
        "service": SERVICE,
        "version": env!("CARGO_PKG_VERSION"),
        "endpoints": {
            "health": "GET /api/health",
            "snapshot": "GET /api/sync/snapshot",
            "push": "POST /api/sync/push[?reply=stats]",
            "changes": "GET /api/sync/changes?since=<unix_ms>",
            "backupExport": "GET /api/backup/export",
            "backupImport": "POST /api/backup/import?mode=merge|replace",
            "mirrorRefresh": "POST /api/mirror/refresh",
            "mirrorStatus": "GET /api/mirror/status",
            "register": "POST /api/auth/register",
            "login": "POST /api/auth/login",
            "me": "GET /api/auth/me",
            "logout": "POST /api/auth/logout",
            "profile": "PATCH /api/profile",
            "adminInviteCode": "GET /api/admin/invite-code",
            "friends": "GET /api/friends | POST /api/friends/request | POST /api/friends/{id}/accept | DELETE /api/friends/{id}",
            "activity": "GET /api/activity",
            "groups": "GET|POST /api/groups | POST /api/groups/join | GET /api/groups/{id}",
            "groupActions": "POST /api/groups/{id}/recommendations | /messages | /watch-party",
            "mirrors": [
                "/mirror/keiyoushi/index.pb",
                "/mirror/yuzono-anime/index.min.json",
                "/mirror/custom/index.json"
            ]
        }
    }))
}

async fn health(State(s): State<AppState>) -> Json<serde_json::Value> {
    Json(json!({
        "ok": true,
        "service": SERVICE,
        "version": env!("CARGO_PKG_VERSION"),
        "uptimeSecs": s.started.elapsed().as_secs(),
        "syncProtocol": { "current": SYNC_PROTOCOL, "min": s.min_sync_protocol },
    }))
}

/// Whether the answer can go compressed. Every browser accepts it.
fn accepts_gzip(headers: &HeaderMap) -> bool {
    headers.get_all(header::ACCEPT_ENCODING).iter().filter_map(|v| v.to_str().ok()).flat_map(|v| v.split(',')).any(|v| {
        let mut parts = v.split(';').map(str::trim);
        parts.next().is_some_and(|name| name.eq_ignore_ascii_case("gzip")) && !parts.any(|q| matches!(q, "q=0" | "q=0.0"))
    })
}

impl IntoResponse for JsonBody {
    fn into_response(self) -> Response {
        let mut resp = self.bytes.into_response();
        let h = resp.headers_mut();
        h.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
        h.insert(header::VARY, HeaderValue::from_static("accept-encoding"));
        if self.gzip {
            h.insert(header::CONTENT_ENCODING, HeaderValue::from_static("gzip"));
        }
        resp
    }
}

async fn snapshot(State(s): State<AppState>, Extension(u): Extension<AuthUser>, headers: HeaderMap) -> ApiResult<JsonBody> {
    let db = s.db.clone();
    let gzip = accepts_gzip(&headers);
    blocking(move || db.snapshot_json(&u.id, gzip)).await
}

#[derive(Debug, Deserialize)]
struct PushQuery {
    reply: Option<String>,
}

async fn push(
    State(s): State<AppState>,
    Extension(u): Extension<AuthUser>,
    Query(q): Query<PushQuery>,
    headers: HeaderMap,
    Json(payload): Json<SyncPush>,
) -> ApiResult<JsonBody> {
    let db = s.db.clone();
    let device = payload.device_id.clone().unwrap_or_else(|| "-".into());
    let user = u.id.clone();
    let brief = q.reply.as_deref() == Some("stats");
    let gzip = accepts_gzip(&headers);
    let (st, reply) = blocking(move || db.push(&u.id, &payload, brief, gzip)).await?;
    tracing::info!(
        user = %user,
        device = %device,
        library = ?(st.library.inserted, st.library.updated, st.library.deleted, st.library.stale),
        progress = ?(st.progress.inserted, st.progress.updated, st.progress.stale),
        repos = ?(st.external_repos.inserted, st.external_repos.updated, st.external_repos.deleted),
        migrations = ?(st.migrations.inserted, st.migrations.stale),
        conflicts = st.conflicts,
        "sync push merged (inserted, updated, deleted, stale)"
    );
    Ok(reply)
}

#[derive(Debug, Deserialize)]
struct ChangesQuery {
    since: Option<i64>,
}

async fn changes(
    State(s): State<AppState>,
    Extension(u): Extension<AuthUser>,
    Query(q): Query<ChangesQuery>,
    headers: HeaderMap,
) -> ApiResult<JsonBody> {
    let db = s.db.clone();
    let since = q.since.unwrap_or(0);
    let gzip = accepts_gzip(&headers);
    blocking(move || db.changes_json(&u.id, since, gzip)).await
}

async fn backup_export(State(s): State<AppState>, Extension(u): Extension<AuthUser>) -> ApiResult<Response> {
    let db = s.db.clone();
    let backup = blocking(move || db.export_backup(&u.id)).await?;
    let body = serde_json::to_vec_pretty(&backup)?;
    let filename = format!("attachment; filename=\"kaniyomi-backup-{}.json\"", backup.exported_at);
    let mut resp = body.into_response();
    let h = resp.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static("application/json"));
    h.insert(header::CONTENT_DISPOSITION, HeaderValue::from_str(&filename)?);
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    Ok(resp)
}

#[derive(Debug, Deserialize)]
struct ImportQuery {
    mode: Option<String>,
}

async fn backup_import(
    State(s): State<AppState>,
    Extension(u): Extension<AuthUser>,
    Query(q): Query<ImportQuery>,
    Json(backup): Json<Backup>,
) -> ApiResult<Response> {
    let mode = match q.mode.as_deref().unwrap_or("merge") {
        "merge" => ImportMode::Merge,
        "replace" => ImportMode::Replace,
        other => {
            return Ok(bad_request(&format!("unknown mode '{other}' (expected merge|replace)")));
        }
    };
    if backup.format != BACKUP_FORMAT {
        return Ok(bad_request(&format!("unsupported backup format '{}'", backup.format)));
    }
    if backup.version > BACKUP_VERSION {
        return Ok(bad_request(&format!(
            "backup version {} is newer than this server supports ({BACKUP_VERSION})",
            backup.version
        )));
    }
    let db = s.db.clone();
    let user = u.id.clone();
    let result = blocking(move || db.import_backup(&u.id, &backup, mode)).await?;
    tracing::info!(user = %user, ?mode, stats = ?result.stats, "backup imported");
    Ok(Json(result).into_response())
}

fn bad_request(msg: &str) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({ "ok": false, "error": msg }))).into_response()
}

async fn mirror_refresh(State(s): State<AppState>) -> Response {
    match s.mirror.try_refresh_all().await {
        Some(report) => Json(report).into_response(),
        None => (
            StatusCode::CONFLICT,
            Json(json!({ "ok": false, "error": "a mirror refresh is already running" })),
        )
            .into_response(),
    }
}

async fn mirror_status(State(s): State<AppState>) -> Json<serde_json::Value> {
    let mirror = s.mirror.clone();
    Json(tokio::task::spawn_blocking(move || mirror.status_json()).await.unwrap_or_default())
}

async fn mirror_file(
    State(s): State<AppState>,
    Path((name, path)): Path<(String, String)>,
    headers: HeaderMap,
) -> Response {
    s.mirror.serve(&name, &path, &headers).await
}

// ─────────────────────────────────────────────────────────────────────────────

#[cfg(test)]
pub mod tests {
    use super::*;
    use crate::db::tests::{lib, prog};
    use crate::mirror::{default_sources, MirrorConfig};
    use axum::body::Body;
    use axum::http::Request;
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    const TOKEN: &str = "test-token-123";
    pub const INVITE: &str = "TEST-INVITE-CODE";

    pub fn app(dir: &std::path::Path) -> Router {
        app_with_aniyomi(dir, None)
    }

    pub fn app_with_aniyomi(dir: &std::path::Path, aniyomi: Option<AniyomiProxy>) -> Router {
        app_with_auth(dir, aniyomi, AuthMode::Token(TOKEN.into()))
    }

    pub fn app_with_auth(dir: &std::path::Path, aniyomi: Option<AniyomiProxy>, auth: AuthMode) -> Router {
        app_with_protocol(dir, aniyomi, auth, 0)
    }

    fn app_with_protocol(dir: &std::path::Path, aniyomi: Option<AniyomiProxy>, auth: AuthMode, min_sync_protocol: u64) -> Router {
        let mirror = Mirror::new(MirrorConfig {
            enabled: false,
            root: dir.join("mirror"),
            custom_dir: dir.join("custom-extensions"),
            interval_mins: 60,
            cache_assets: false,
            sources: default_sources(),
        })
        .unwrap();
        let state = AppState {
            db: Arc::new(Db::open_in_memory().unwrap()),
            mirror: Arc::new(mirror),
            started: Instant::now(),
            invite_code: INVITE.into(),
            min_sync_protocol,
        };
        router(
            state,
            RouterOptions {
                auth: Arc::new(auth),
                mirror_requires_auth: false,
                max_body_bytes: 1024 * 1024,
                suwayomi: None,
                aniyomi,
            },
        )
    }

    async fn call(app: &Router, method: &str, uri: &str, auth: bool, body: Option<serde_json::Value>) -> (StatusCode, serde_json::Value, HeaderMap) {
        call_as(app, method, uri, auth.then_some(TOKEN), body).await
    }

    /// Request with an arbitrary bearer token (session token, legacy token or none).
    pub async fn call_as(
        app: &Router,
        method: &str,
        uri: &str,
        token: Option<&str>,
        body: Option<serde_json::Value>,
    ) -> (StatusCode, serde_json::Value, HeaderMap) {
        let mut b = Request::builder().method(method).uri(uri);
        if let Some(t) = token {
            b = b.header(header::AUTHORIZATION, format!("Bearer {t}"));
        }
        let req = match body {
            Some(v) => b.header(header::CONTENT_TYPE, "application/json").body(Body::from(v.to_string())).unwrap(),
            None => b.body(Body::empty()).unwrap(),
        };
        let resp = app.clone().oneshot(req).await.unwrap();
        let status = resp.status();
        let headers = resp.headers().clone();
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        let json = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
        (status, json, headers)
    }

    #[tokio::test]
    async fn cors_allows_tauri_and_vite_origins() {
        let dir = tempfile::tempdir().unwrap();
        let app = app(dir.path());
        for origin in ["http://127.0.0.1:5173", "tauri://localhost", "http://tauri.localhost"] {
            // Preflight is answered by the CORS layer, before auth.
            let req = Request::builder()
                .method("OPTIONS")
                .uri("/api/auth/me")
                .header(header::ORIGIN, origin)
                .header(header::ACCESS_CONTROL_REQUEST_METHOD, "PATCH")
                .header(header::ACCESS_CONTROL_REQUEST_HEADERS, "authorization,content-type")
                .body(Body::empty())
                .unwrap();
            let resp = app.clone().oneshot(req).await.unwrap();
            assert!(resp.status().is_success(), "{origin}: {}", resp.status());
            let h = resp.headers();
            assert_eq!(h[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
            let methods = h[header::ACCESS_CONTROL_ALLOW_METHODS].to_str().unwrap().to_ascii_uppercase();
            for m in ["GET", "POST", "PATCH", "DELETE", "OPTIONS"] {
                assert!(methods.contains(m), "{methods} lacks {m}");
            }
            let allowed = h[header::ACCESS_CONTROL_ALLOW_HEADERS].to_str().unwrap().to_ascii_lowercase();
            assert!(allowed.contains("authorization") && allowed.contains("content-type"), "{allowed}");
        }
        // Actual responses (even 401s) carry the header so JS can read the error.
        let req = Request::builder()
            .uri("/api/auth/me")
            .header(header::ORIGIN, "tauri://localhost")
            .body(Body::empty())
            .unwrap();
        let resp = app.clone().oneshot(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(resp.headers()[header::ACCESS_CONTROL_ALLOW_ORIGIN], "*");
    }

    #[tokio::test]
    async fn health_is_public_and_matches_contract() {
        let dir = tempfile::tempdir().unwrap();
        let app = app(dir.path());
        let (st, body, _) = call(&app, "GET", "/api/health", false, None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(body["ok"], true);
        assert_eq!(body["service"], "kaniyomi-sync");
        assert_eq!(body["version"], env!("CARGO_PKG_VERSION"));
        assert!(body["uptimeSecs"].is_u64());
    }

    /// Each version builds its own image: with a tag left behind, a build would take the name of the one to go back to.
    #[test]
    fn the_image_has_the_tag_of_this_version() {
        let compose = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/docker-compose.yml")).unwrap();
        let image = format!("image: kaniyomi-sync:${{KANIYOMI_SYNC_TAG:-{}}}", env!("CARGO_PKG_VERSION"));
        assert!(compose.contains(&image), "docker-compose.yml must have `{image}`");
    }

    #[tokio::test]
    async fn sync_routes_require_token() {
        let dir = tempfile::tempdir().unwrap();
        let app = app(dir.path());
        for (m, u) in [
            ("GET", "/api/sync/snapshot"),
            ("POST", "/api/sync/push"),
            ("GET", "/api/sync/changes?since=0"),
            ("GET", "/api/backup/export"),
            ("POST", "/api/backup/import"),
            ("POST", "/api/mirror/refresh"),
            ("GET", "/api/mirror/status"),
        ] {
            let (st, body, h) = call(&app, m, u, false, None).await;
            assert_eq!(st, StatusCode::UNAUTHORIZED, "{m} {u}");
            assert_eq!(body["error"], "unauthorized");
            assert!(h.contains_key(header::WWW_AUTHENTICATE));
        }
        // Mirror is public by default so Android/Mihon can add the repo URL.
        let (st, _, _) = call(&app, "GET", "/mirror/custom/index.json", false, None).await;
        assert_eq!(st, StatusCode::OK);
    }

    #[tokio::test]
    async fn push_snapshot_changes_end_to_end() {
        let dir = tempfile::tempdir().unwrap();
        let app = app(dir.path());

        // Device A (desktop) pushes its library and progress.
        let push_a = json!({
            "deviceId": "desktop-linux",
            "library": [lib("m1", "Berserk", 100), lib("m2", "Vagabond", 100)],
            "progress": [prog("m1", "/c/1", 5.0, 100)],
            "externalRepos": [{
                "id": "keiyoushi", "name": "Keiyoushi", "type": "manga", "format": "pb",
                "url": "http://naski:8787/mirror/keiyoushi/index.pb", "enabled": true, "addedAt": 10
            }]
        });
        let (st, body, _) = call(&app, "POST", "/api/sync/push", true, Some(push_a)).await;
        assert_eq!(st, StatusCode::OK, "{body}");
        assert_eq!(body["stats"]["library"]["inserted"], 2);
        assert_eq!(body["library"].as_array().unwrap().len(), 2);
        assert_eq!(body["externalRepos"][0]["format"], "pb");
        let cursor = body["serverTime"].as_i64().unwrap();

        // Device B (Android) reads the snapshot.
        let (st, snap, _) = call(&app, "GET", "/api/sync/snapshot", true, None).await;
        assert_eq!(st, StatusCode::OK);
        for k in ["library", "progress", "externalRepos", "serverTime"] {
            assert!(snap.get(k).is_some(), "snapshot missing {k}");
        }
        assert_eq!(snap["progress"][0]["itemUrl"], "/c/1");

        // Device B removes m2 and reads further; also sends a stale title for m1.
        let push_b = json!({
            "library": [lib("m1", "stale title", 50)],
            "progress": [prog("m1", "/c/1", 9.0, 200)],
            "deletedMediaIds": [{ "mediaId": "m2", "deletedAt": 300 }]
        });
        let (_, body, _) = call(&app, "POST", "/api/sync/push", true, Some(push_b)).await;
        assert_eq!(body["stats"]["conflicts"], 1);
        assert_eq!(body["stats"]["library"]["deleted"], 1);
        assert_eq!(body["stats"]["progress"]["updated"], 1);

        // Device A pulls only what changed since its cursor.
        let (st, delta, _) = call(&app, "GET", &format!("/api/sync/changes?since={cursor}"), true, None).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!(delta["full"], false);
        assert_eq!(delta["library"].as_array().unwrap().len(), 0);
        assert_eq!(delta["progress"][0]["position"], 9.0);
        assert_eq!(delta["deletedMediaIds"][0]["mediaId"], "m2");
        assert!(delta["serverTime"].as_i64().unwrap() > cursor);

        // Malformed payload (types.ts violation) is rejected, not silently stored.
        let (st, _, _) = call(&app, "POST", "/api/sync/push", true, Some(json!({ "library": [{ "mediaId": "x" }] }))).await;
        assert_eq!(st, StatusCode::UNPROCESSABLE_ENTITY);
    }

    #[tokio::test]
    async fn backup_export_import_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let a = app(dir.path());
        call(&a, "POST", "/api/sync/push", true, Some(json!({
            "library": [lib("m1", "Berserk", 100)],
            "progress": [prog("m1", "/c/1", 5.0, 100)]
        })))
        .await;

        let (st, backup, h) = call(&a, "GET", "/api/backup/export", true, None).await;
        assert_eq!(st, StatusCode::OK);
        assert!(h[header::CONTENT_DISPOSITION].to_str().unwrap().contains("kaniyomi-backup-"));
        assert_eq!(backup["format"], "kaniyomi-sync-backup");
        assert_eq!(backup["version"], 1);
        assert_eq!(backup["library"][0]["title"], "Berserk");

        // Restore into a brand-new server.
        let dir2 = tempfile::tempdir().unwrap();
        let b = app(dir2.path());
        let (st, res, _) = call(&b, "POST", "/api/backup/import", true, Some(backup.clone())).await;
        assert_eq!(st, StatusCode::OK, "{res}");
        assert_eq!(res["stats"]["library"]["inserted"], 1);
        assert_eq!(res["stats"]["progress"]["inserted"], 1);
        let (_, snap, _) = call(&b, "GET", "/api/sync/snapshot", true, None).await;
        assert_eq!(snap["library"], backup["library"]);
        assert_eq!(snap["progress"], backup["progress"]);

        // Replace mode + validation.
        let (st, _, _) = call(&b, "POST", "/api/backup/import?mode=replace", true, Some(json!({ "library": [] }))).await;
        assert_eq!(st, StatusCode::OK);
        let (_, snap, _) = call(&b, "GET", "/api/sync/snapshot", true, None).await;
        assert_eq!(snap["library"].as_array().unwrap().len(), 0);
        assert_eq!(snap["deletedMediaIds"][0]["mediaId"], "m1");
        let (st, _, _) = call(&b, "POST", "/api/backup/import?mode=nuke", true, Some(json!({}))).await;
        assert_eq!(st, StatusCode::BAD_REQUEST);
        let (st, _, _) = call(&b, "POST", "/api/backup/import", true, Some(json!({ "format": "tachiyomi-proto" }))).await;
        assert_eq!(st, StatusCode::BAD_REQUEST);
    }

    /// Turned on, only the sync of the old apps stops, before anything is read or written.
    #[tokio::test]
    async fn an_old_app_is_asked_to_update_and_only_its_sync_stops() {
        let dir = tempfile::tempdir().unwrap();
        let app = app_with_protocol(dir.path(), None, AuthMode::Token(TOKEN.into()), SYNC_PROTOCOL);
        let push = json!({ "library": [serde_json::to_value(lib("a", "x", 100)).unwrap()] });
        for (method, uri, body) in [
            ("GET", "/api/sync/snapshot", None),
            ("GET", "/api/sync/snapshot?protocol=1", None),
            ("GET", "/api/sync/snapshot?protocol=x", None),
            ("GET", "/api/sync/changes?since=0", None),
            ("POST", "/api/sync/push", Some(push.clone())),
            // Not even read: a session or a body that are wrong would answer something else.
            ("POST", "/api/sync/push", Some(json!("no es una subida"))),
        ] {
            for auth in [true, false] {
                let (st, answer, _) = call(&app, method, uri, auth, body.clone()).await;
                assert_eq!(st, StatusCode::UPGRADE_REQUIRED, "{method} {uri}");
                assert_eq!((answer["ok"].as_bool(), answer["code"].as_str()), (Some(false), Some("client_outdated")));
                assert_eq!(answer["error"], "Actualiza Kaniyomi para seguir sincronizando");
            }
        }
        // The new app goes on, and finds nothing of what was refused.
        let (st, body, _) = call(&app, "GET", "/api/sync/snapshot?protocol=2", true, None).await;
        assert_eq!((st, body["library"].as_array().unwrap().len()), (StatusCode::OK, 0));
        assert_eq!(call(&app, "POST", "/api/sync/push?protocol=2&reply=stats", true, Some(push)).await.0, StatusCode::OK);
        assert_eq!(call(&app, "GET", "/api/sync/snapshot?protocol=2", false, None).await.0, StatusCode::UNAUTHORIZED);
        // Everything else answers the old one as always.
        for uri in ["/api/health", "/api/auth/me", "/api/friends", "/api/activity", "/api/groups", "/api/mirror/status", "/api/backup/export"] {
            let (st, body, _) = call(&app, "GET", uri, true, None).await;
            assert_ne!(st, StatusCode::UPGRADE_REQUIRED, "{uri}");
            assert!(st.is_success() || uri == "/api/auth/me" || st == StatusCode::FORBIDDEN, "{uri}: {st} {body}");
        }
        let account = json!({ "username": "alice", "password": "una clave larga", "displayName": "Alice" });
        let (st, _, _) = call(&app, "POST", "/api/auth/register", false, Some(account.clone())).await;
        assert!(st.is_success(), "{st}");
        assert!(call(&app, "POST", "/api/auth/login", false, Some(account)).await.0.is_success());
        let (_, body, _) = call(&app, "GET", "/api/health", false, None).await;
        assert_eq!(body["syncProtocol"], json!({ "current": 2, "min": 2 }));
    }

    #[tokio::test]
    async fn migration_records_and_short_replies_over_http() {
        let dir = tempfile::tempdir().unwrap();
        let app = app(dir.path());
        // The minimum is off by default: apps from before the protocol are served, and are told nothing new that breaks them.
        let (st, body, _) = call(&app, "GET", "/api/sync/snapshot", true, None).await;
        assert_eq!((st, &body["migrations"]), (StatusCode::OK, &json!([])));
        let record = json!({ "id": "m", "from": "a::/1", "to": "b::/1", "at": 5 });
        let push = json!({
            "library": [serde_json::to_value(lib("b::/1", "x", 100)).unwrap()],
            "deletedMediaIds": [{ "mediaId": "a::/1", "deletedAt": 9, "removedAt": 5 }],
            "migrations": [record, { "id": "damaged" }],
            "quietMediaIds": ["b::/1"],
        });
        let (st, body, _) = call(&app, "POST", "/api/sync/push?protocol=2&reply=stats", true, Some(push.clone())).await;
        assert_eq!(st, StatusCode::OK);
        assert_eq!((&body["stats"]["migrations"]["inserted"], &body["stats"]["migrations"]["stale"]), (&json!(1), &json!(1)));
        assert!(body.get("library").is_none() && body.get("migrations").is_none() && body["serverTime"].is_i64());
        let (_, body, _) = call(&app, "POST", "/api/sync/push", true, Some(push)).await;
        assert_eq!(body["migrations"], json!([record]));
        assert_eq!(body["deletedMediaIds"], json!([{ "mediaId": "a::/1", "deletedAt": 9, "removedAt": 5 }]));
        assert_eq!(call(&app, "POST", "/api/sync/push", true, Some(json!({ "migrations": "x" }))).await.0, StatusCode::UNPROCESSABLE_ENTITY);
    }

    #[tokio::test]
    async fn a_snapshot_goes_compressed_only_to_who_asks() {
        let dir = tempfile::tempdir().unwrap();
        let app = app(dir.path());
        let push = json!({ "library": [serde_json::to_value(lib("a", "x", 100)).unwrap()] });
        assert_eq!(call(&app, "POST", "/api/sync/push", true, Some(push)).await.0, StatusCode::OK);
        for (accept, gzip) in [("gzip, deflate, br", true), ("br;q=1, GZIP;q=0.5", true), ("gzip;q=0", false), ("identity", false)] {
            let req = Request::builder()
                .uri("/api/sync/snapshot")
                .header(header::AUTHORIZATION, format!("Bearer {TOKEN}"))
                .header(header::ACCEPT_ENCODING, accept)
                .body(Body::empty())
                .unwrap();
            let resp = app.clone().oneshot(req).await.unwrap();
            assert_eq!(resp.headers().get(header::CONTENT_ENCODING).is_some(), gzip, "{accept}");
            assert_eq!(resp.headers()[header::CONTENT_TYPE], "application/json");
            let bytes = resp.into_body().collect().await.unwrap().to_bytes();
            let text = if gzip { std::io::read_to_string(flate2::read::GzDecoder::new(&bytes[..])).unwrap() } else { String::from_utf8(bytes.to_vec()).unwrap() };
            assert_eq!(serde_json::from_str::<serde_json::Value>(&text).unwrap()["library"][0]["mediaId"], "a", "{accept}");
        }
    }
}
