//! Authenticated reverse proxy to `kaniyomi-anime-bridge`, the JVM service in
//! `anime-bridge/` that runs Aniyomi (anime) extension APKs for PC clients.
//!
//! Like Suwayomi, the bridge has no accounts and is never published: it only
//! listens on a private Docker network. `ANY /aniyomi/api/…` is forwarded to
//! `ANIYOMI_BRIDGE_URL` with a per-user Bearer session. Extension installations
//! and removals require an admin session. See [`crate::suwayomi_proxy`], whose
//! forwarding code it shares.

use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use axum::extract::{Request, State};
use axum::http::{header, Method, StatusCode};
use axum::response::Response;
use axum::routing::any;
use axum::{Extension, Router};
use percent_encoding::percent_decode_str;

use crate::auth::AuthUser;
use crate::suwayomi_proxy::{climbs, refuse};

/// Public path prefix; the client's bridge URL is `<server>/aniyomi`.
pub const PREFIX: &str = "/aniyomi";
/// Service name and port in `docker-compose.yml`.
pub const DEFAULT_UPSTREAM: &str = "http://kaniyomi-anime-bridge:4568";

#[derive(Clone)]
pub struct AniyomiProxy {
    upstream: Arc<str>,
    client: reqwest::Client,
}

impl AniyomiProxy {
    /// `ANIYOMI_BRIDGE_URL`: a URL, or `true` for [`DEFAULT_UPSTREAM`]. Unset,
    /// empty or `false` leaves the bridge disabled.
    pub fn from_setting(value: Option<&str>) -> Result<Option<Self>> {
        match value.map(str::trim).unwrap_or_default().to_ascii_lowercase().as_str() {
            "" | "0" | "false" | "no" | "off" => Ok(None),
            "1" | "true" | "yes" | "on" => Self::new(DEFAULT_UPSTREAM).map(Some),
            _ => Self::new(value.unwrap_or_default()).map(Some),
        }
    }

    pub fn new(upstream: &str) -> Result<Self> {
        let upstream = upstream.trim().trim_end_matches('/');
        if !(upstream.starts_with("http://") || upstream.starts_with("https://")) {
            bail!("ANIYOMI_BRIDGE_URL must start with http:// or https:// (got '{upstream}')");
        }
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            // Longer than the bridge's own limits, so that its error message gets through.
            .timeout(Duration::from_secs(240))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .context("building the anime bridge proxy HTTP client")?;
        Ok(Self { upstream: upstream.into(), client })
    }

    pub fn upstream(&self) -> &str {
        &self.upstream
    }
}

/// Routes to merge into the main router; the caller adds the auth layer.
pub fn routes(proxy: AniyomiProxy) -> Router {
    Router::new()
        .route(PREFIX, any(forward))
        .route(&format!("{PREFIX}/"), any(forward))
        .route(&format!("{PREFIX}/{{*path}}"), any(forward))
        .with_state(proxy)
}

/// Maps a public request path to the upstream path, or `None` when it is not
/// part of the bridge's API. The bare prefix answers like `/api/health`.
fn upstream_path(public_path: &str) -> Option<&str> {
    match public_path.strip_prefix(PREFIX)? {
        "" | "/" => Some("/api/health"),
        rest if rest.starts_with("/api/") && !climbs(rest) => Some(rest),
        _ => None,
    }
}

fn mutates_extensions(method: &Method, path: &str) -> bool {
    // The upstream percent-decodes individual path segments before dispatch.
    matches!(*method, Method::POST | Method::DELETE)
        && path.split('/').nth(2).is_some_and(|segment| percent_decode_str(segment).eq(b"extensions".iter().copied()))
}

async fn forward(State(proxy): State<AniyomiProxy>, Extension(user): Extension<AuthUser>, req: Request) -> Response {
    if !matches!(*req.method(), Method::GET | Method::HEAD | Method::POST | Method::DELETE) {
        return refuse(StatusCode::METHOD_NOT_ALLOWED, "only GET, HEAD, POST and DELETE are proxied to the anime bridge");
    }
    let Some(path) = upstream_path(req.uri().path()).map(str::to_owned) else {
        return refuse(StatusCode::NOT_FOUND, "only /aniyomi/api/* is available");
    };
    if mutates_extensions(req.method(), &path) && !user.is_admin() {
        return refuse(StatusCode::FORBIDDEN, "only admins can install or uninstall anime extensions");
    }
    relay_bridge(&proxy, &path, req).await
}

/// Like [`relay`], plus Range and the public address so local extension streams can be rewritten.
async fn relay_bridge(proxy: &AniyomiProxy, path: &str, req: Request) -> Response {
    let mut url = format!("{}{path}", proxy.upstream);
    if let Some(q) = req.uri().query() {
        url.push('?');
        url.push_str(q);
    }
    let host = req.headers().get(header::HOST).cloned();
    let proto = req
        .headers()
        .get("x-forwarded-proto")
        .cloned()
        .unwrap_or_else(|| header::HeaderValue::from_static("https"));
    let range = req.headers().get(header::RANGE).cloned();
    let mut upstream_req = proxy.client.request(req.method().clone(), &url);
    for name in [
        header::CONTENT_TYPE,
        header::ACCEPT,
        header::IF_NONE_MATCH,
        header::IF_MODIFIED_SINCE,
    ] {
        if let Some(v) = req.headers().get(&name) {
            upstream_req = upstream_req.header(name, v);
        }
    }
    if let Some(range) = range {
        upstream_req = upstream_req.header(header::RANGE, range);
    }
    if let Some(host) = host {
        upstream_req = upstream_req.header("X-Forwarded-Host", host);
    }
    upstream_req = upstream_req.header("X-Forwarded-Proto", proto);
    upstream_req = upstream_req.header("X-Forwarded-Prefix", PREFIX);
    let body = match axum::body::to_bytes(req.into_body(), 1 << 20).await {
        Ok(b) => b,
        Err(_) => return refuse(StatusCode::PAYLOAD_TOO_LARGE, "request body too large for the anime bridge"),
    };
    if !body.is_empty() {
        upstream_req = upstream_req.body(body);
    }
    let upstream = match upstream_req.send().await {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(error = %e, "proxy: anime bridge request failed");
            return if e.is_timeout() {
                refuse(StatusCode::GATEWAY_TIMEOUT, "the anime bridge did not answer in time")
            } else {
                refuse(StatusCode::BAD_GATEWAY, "the anime bridge is not reachable from the sync server")
            };
        }
    };
    let mut resp = Response::builder().status(upstream.status().as_u16());
    for name in [
        header::CONTENT_TYPE,
        header::CACHE_CONTROL,
        header::ETAG,
        header::LAST_MODIFIED,
        header::CONTENT_DISPOSITION,
        header::CONTENT_LENGTH,
        header::CONTENT_RANGE,
        header::ACCEPT_RANGES,
        header::RETRY_AFTER,
        header::HeaderName::from_static("x-kaniyomi-cooldown"),
    ] {
        if let Some(v) = upstream.headers().get(&name) {
            resp = resp.header(name, v);
        }
    }
    resp.body(axum::body::Body::from_stream(upstream.bytes_stream()))
        .unwrap_or_else(|_| refuse(StatusCode::BAD_GATEWAY, "invalid response from the anime bridge"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api::tests::{app, app_with_aniyomi, app_with_auth, call_as, INVITE};
    use crate::auth::AuthMode;
    use axum::body::Bytes;
    use axum::extract::RawQuery;
    use axum::http::{header, HeaderMap, Uri};
    use axum::response::IntoResponse;
    use axum::routing::get;
    use axum::Json;
    use serde_json::{json, Value};

    /// Every API call a client makes, as (method, path, body).
    fn api_calls() -> Vec<(&'static str, &'static str, Option<Value>)> {
        vec![
            ("GET", "/aniyomi", None),
            ("GET", "/aniyomi/", None),
            ("GET", "/aniyomi/api/health", None),
            ("GET", "/aniyomi/api/sources", None),
            ("GET", "/aniyomi/api/extensions", None),
            ("POST", "/aniyomi/api/extensions/install", Some(json!({ "apkUrl": "https://x/a.apk", "pkg": "a.b" }))),
            ("DELETE", "/aniyomi/api/extensions/a.b", None),
            ("GET", "/aniyomi/api/sources/aniyomi-bridge%3A%3A7/search?q=a%20b&page=2", None),
            ("POST", "/aniyomi/api/sources/aniyomi-bridge::7/videos", Some(json!({ "url": "/ep/1" }))),
        ]
    }

    /// Fake bridge: real-looking health and sources; echoes anything else.
    async fn fake_bridge() -> AniyomiProxy {
        async fn echo(method: Method, uri: Uri, RawQuery(q): RawQuery, headers: HeaderMap, body: Bytes) -> impl IntoResponse {
            let echo = json!({
                "method": method.as_str(),
                "path": uri.path(),
                "query": q,
                "body": serde_json::from_slice::<Value>(&body).ok(),
                "contentType": headers.get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()),
                "sawToken": headers.contains_key(header::AUTHORIZATION),
            });
            ([(header::SET_COOKIE, "leak=1")], Json(echo))
        }
        let app = Router::new()
            .route(
                "/api/health",
                get(|| async { Json(json!({ "ok": true, "service": "kaniyomi-anime-bridge", "version": "0.1.0", "sourceCount": 1 })) }),
            )
            .route("/api/sources", get(|| async { Json(json!([{ "id": "aniyomi-bridge::7", "type": "anime" }])) }))
            .route("/api/broken", get(|| async { (StatusCode::BAD_GATEWAY, Json(json!({ "ok": false, "error": "site down" }))) }))
            .route(
                "/api/limited",
                get(|| async {
                    let headers = [("Retry-After", "90"), ("X-Kaniyomi-Cooldown", "5;rate_limited")];
                    (StatusCode::TOO_MANY_REQUESTS, headers, Json(json!({ "ok": false, "error": "espera", "retryAfterSec": 90 })))
                }),
            )
            .fallback(echo);
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        AniyomiProxy::new(&format!("http://{addr}")).unwrap()
    }

    async fn register(app: &Router, username: &str) -> Value {
        let body = json!({ "username": username, "password": "correct horse battery", "inviteCode": INVITE });
        let (status, body, _) = call_as(app, "POST", "/api/auth/register", None, Some(body)).await;
        assert!(status.is_success(), "{status} {body}");
        body
    }

    #[test]
    fn only_api_paths_are_mapped() {
        assert_eq!(upstream_path("/aniyomi"), Some("/api/health"));
        assert_eq!(upstream_path("/aniyomi/"), Some("/api/health"));
        for ok in ["/api/sources", "/api/extensions/eu.kanade.x", "/api/sources/aniyomi-bridge%3A%3A7/popular"] {
            assert_eq!(upstream_path(&format!("/aniyomi{ok}")), Some(ok));
        }
        for bad in ["/aniyomix/api/health", "/aniyomi/apix", "/aniyomi/api/../x", "/aniyomi/api/%2E%2e/x", "/aniyomi/api/a%2Fb"] {
            assert_eq!(upstream_path(bad), None, "{bad}");
        }
    }

    #[test]
    fn setting_enables_and_disables_the_bridge() {
        for off in [None, Some(""), Some("  "), Some("false"), Some("OFF")] {
            assert!(AniyomiProxy::from_setting(off).unwrap().is_none(), "{off:?}");
        }
        assert_eq!(AniyomiProxy::from_setting(Some("true")).unwrap().unwrap().upstream(), DEFAULT_UPSTREAM);
        let custom = AniyomiProxy::from_setting(Some(" http://Bridge:9// ")).unwrap().unwrap();
        assert_eq!(custom.upstream(), "http://Bridge:9");
        assert!(AniyomiProxy::from_setting(Some("bridge:4568")).is_err());
    }

    #[tokio::test]
    async fn every_route_needs_a_session_in_both_sync_modes() {
        const LEGACY: &str = "server-token";
        for mode in [AuthMode::Token(LEGACY.into()), AuthMode::Anonymous] {
            let dir = tempfile::tempdir().unwrap();
            let app = app_with_auth(dir.path(), Some(fake_bridge().await), mode);
            for (method, uri, body) in api_calls() {
                for token in [None, Some("nope"), Some(""), Some(LEGACY)] {
                    let (status, answer, headers) = call_as(&app, method, uri, token, body.clone()).await;
                    assert_eq!(status, StatusCode::UNAUTHORIZED, "{method} {uri} {token:?}");
                    assert_eq!(headers[header::WWW_AUTHENTICATE], "Bearer realm=\"kaniyomi-sync\"");
                    assert_eq!(answer["error"], "unauthorized");
                }
            }
        }
    }

    #[tokio::test]
    async fn only_admin_sessions_can_mutate_extensions_in_anonymous_sync_mode() {
        let dir = tempfile::tempdir().unwrap();
        let app = app_with_auth(dir.path(), Some(fake_bridge().await), AuthMode::Anonymous);
        let admin = register(&app, "ana").await;
        let member = register(&app, "bea").await;
        assert_eq!(admin["user"]["role"], "admin");
        assert_eq!(member["user"]["role"], "member");

        for (method, uri) in [
            ("POST", "/aniyomi/api/extensions/install"),
            ("DELETE", "/aniyomi/api/extensions/foo"),
            ("POST", "/aniyomi/api/%65xtensions/%69nstall/"),
            ("DELETE", "/aniyomi/api/extensio%6es/foo/"),
        ] {
            let body = (method == "POST").then(|| json!({ "apkUrl": "https://x/a.apk", "pkg": "a.b" }));
            assert_eq!(call_as(&app, method, uri, member["token"].as_str(), body.clone()).await.0, StatusCode::FORBIDDEN);
            assert_eq!(call_as(&app, method, uri, admin["token"].as_str(), body).await.0, StatusCode::OK);
        }

        for (method, uri, body) in api_calls().into_iter().filter(|(_, uri, _)| uri.starts_with("/aniyomi/api/sources")) {
            assert_eq!(call_as(&app, method, uri, member["token"].as_str(), body).await.0, StatusCode::OK);
        }
    }

    #[tokio::test]
    async fn a_session_token_reaches_health_and_sources() {
        let dir = tempfile::tempdir().unwrap();
        let app = app_with_aniyomi(dir.path(), Some(fake_bridge().await));
        let session = register(&app, "ana").await;
        let token = session["token"].as_str();
        for uri in ["/aniyomi", "/aniyomi/", "/aniyomi/api/health"] {
            let (status, body, _) = call_as(&app, "GET", uri, token, None).await;
            assert_eq!(status, StatusCode::OK, "{uri}");
            assert_eq!(body["service"], "kaniyomi-anime-bridge");
        }
        let (status, body, _) = call_as(&app, "GET", "/aniyomi/api/sources", token, None).await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body[0]["id"], "aniyomi-bridge::7");
    }

    #[tokio::test]
    async fn preserves_method_path_query_and_body_but_not_credentials() {
        let dir = tempfile::tempdir().unwrap();
        let app = app_with_aniyomi(dir.path(), Some(fake_bridge().await));
        let session = register(&app, "ana").await;
        let token = session["token"].as_str();
        for (method, uri, sent) in api_calls().into_iter().skip(4) {
            let (status, seen, headers) = call_as(&app, method, uri, token, sent.clone()).await;
            assert_eq!(status, StatusCode::OK, "{method} {uri}");
            assert!(headers.get(header::SET_COOKIE).is_none());
            let (path, query) = uri.split_once('?').map_or((uri, None), |(p, q)| (p, Some(q)));
            assert_eq!(seen["method"], method);
            assert_eq!(seen["path"], path.strip_prefix(PREFIX).unwrap());
            assert_eq!(seen["query"].as_str(), query);
            assert_eq!(seen["contentType"].as_str(), sent.is_some().then_some("application/json"));
            assert_eq!(seen["body"], sent.unwrap_or_default());
            assert_eq!(seen["sawToken"], false, "the session token must not reach extension code");
        }

        // The bridge's own errors pass through; unknown paths and methods never reach it.
        let (status, body, _) = call_as(&app, "GET", "/aniyomi/api/broken", token, None).await;
        assert_eq!((status, body["error"].as_str()), (StatusCode::BAD_GATEWAY, Some("site down")));
        let (status, body, headers) = call_as(&app, "GET", "/aniyomi/api/limited", token, None).await;
        assert_eq!((status, body["retryAfterSec"].as_i64()), (StatusCode::TOO_MANY_REQUESTS, Some(90)));
        assert_eq!(headers[header::RETRY_AFTER], "90");
        assert_eq!(headers["x-kaniyomi-cooldown"], "5;rate_limited");
        let (status, _, _) = call_as(&app, "GET", "/aniyomi/other", token, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, _, _) = call_as(&app, "PUT", "/aniyomi/api/sources", token, None).await;
        assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
    }

    #[tokio::test]
    async fn unreachable_or_disabled_bridge_does_not_break_the_server() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dead = AniyomiProxy::new(&format!("http://{}", l.local_addr().unwrap())).unwrap();
        drop(l);
        let dir = tempfile::tempdir().unwrap();
        let down = app_with_aniyomi(dir.path(), Some(dead));
        let session = register(&down, "ana").await;
        let token = session["token"].as_str();
        let (status, body, _) = call_as(&down, "GET", "/aniyomi/api/health", token, None).await;
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert!(body["error"].as_str().unwrap().contains("not reachable"));

        let dir = tempfile::tempdir().unwrap();
        let disabled = app(dir.path());
        let (status, _, _) = call_as(&disabled, "GET", "/aniyomi/api/health", None, None).await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, _, _) = call_as(&disabled, "GET", "/api/health", None, None).await;
        assert_eq!(status, StatusCode::OK);
    }
}
