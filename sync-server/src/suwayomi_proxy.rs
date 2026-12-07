//! Authenticated reverse proxy to a Suwayomi-Server on the private network.
//!
//! Suwayomi has no accounts of its own, so it must never be published directly.
//! Instead `ANY /suwayomi/api/…` is forwarded to `KANIYOMI_SUWAYOMI_URL`
//! (`http://suwayomi:4567` in the compose stack) and sits behind the same
//! `Authorization: Bearer` check as the rest of the API: any Kaniyomi account
//! (or the legacy sync token) can use the bridge, nobody else can.
//!
//! Only Suwayomi's API is exposed (`/api/graphql` and `/api/v1/…` for covers,
//! pages and icons) — not its WebUI, which stays LAN-only.

use std::sync::Arc;
use std::time::Duration;

use anyhow::{bail, Context, Result};
use axum::body::Body;
use axum::extract::{Request, State};
use axum::http::{header, HeaderName, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::any;
use axum::{Json, Router};
use serde_json::json;

/// Public path prefix; the client's Suwayomi URL is `<server>/suwayomi`.
pub const PREFIX: &str = "/suwayomi";
/// GraphQL bodies are tiny; anything bigger is not a Suwayomi API call.
const MAX_REQUEST_BODY: usize = 4 * 1024 * 1024;

const FORWARDED_REQUEST_HEADERS: [HeaderName; 4] =
    [header::CONTENT_TYPE, header::ACCEPT, header::IF_NONE_MATCH, header::IF_MODIFIED_SINCE];
const FORWARDED_RESPONSE_HEADERS: [HeaderName; 7] = [
    header::CONTENT_TYPE,
    header::CACHE_CONTROL,
    header::ETAG,
    header::LAST_MODIFIED,
    header::CONTENT_DISPOSITION,
    // When a site can be used again, and why not now (`<until ms>;<reason>`).
    header::RETRY_AFTER,
    HeaderName::from_static("x-kaniyomi-cooldown"),
];

#[derive(Clone)]
pub struct SuwayomiProxy {
    upstream: Arc<str>,
    client: reqwest::Client,
}

impl SuwayomiProxy {
    pub fn new(upstream: &str) -> Result<Self> {
        let upstream = upstream.trim().trim_end_matches('/');
        if !(upstream.starts_with("http://") || upstream.starts_with("https://")) {
            bail!("KANIYOMI_SUWAYOMI_URL must start with http:// or https:// (got '{upstream}')");
        }
        let client = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            // Fetching a chapter's page list makes Suwayomi scrape the source, which can be slow.
            .timeout(Duration::from_secs(180))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .context("building the Suwayomi proxy HTTP client")?;
        Ok(Self { upstream: upstream.into(), client })
    }

    pub fn upstream(&self) -> &str {
        &self.upstream
    }
}

/// Routes to merge into the main router; the caller adds the auth layer.
pub fn routes(proxy: SuwayomiProxy) -> Router {
    Router::new()
        .route(PREFIX, any(forward))
        .route(&format!("{PREFIX}/{{*path}}"), any(forward))
        .with_state(proxy)
}

pub(crate) fn refuse(status: StatusCode, error: &str) -> Response {
    (status, Json(json!({ "ok": false, "error": error }))).into_response()
}

/// Maps a public request path to the upstream path, or `None` when it is not
/// part of Suwayomi's API (or tries to climb out of it).
fn upstream_path(public_path: &str) -> Option<&str> {
    let rest = public_path.strip_prefix(PREFIX)?;
    let allowed = rest == "/api/graphql" || rest.starts_with("/api/v1/");
    (allowed && !climbs(rest)).then_some(rest)
}

/// Whether `path` has a `..` or an encoded separator, which would let the URL
/// parser normalise it to somewhere outside the allowed prefix.
pub(crate) fn climbs(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.contains("..") || lower.contains("%2e") || lower.contains("%2f") || lower.contains('\\')
}

async fn forward(State(proxy): State<SuwayomiProxy>, req: Request) -> Response {
    if !matches!(*req.method(), Method::GET | Method::HEAD | Method::POST) {
        return refuse(StatusCode::METHOD_NOT_ALLOWED, "only GET, HEAD and POST are proxied to Suwayomi");
    }
    let Some(path) = upstream_path(req.uri().path()).map(str::to_owned) else {
        return refuse(StatusCode::NOT_FOUND, "only /suwayomi/api/graphql and /suwayomi/api/v1/* are available");
    };
    relay("Suwayomi", &proxy.client, &format!("{}{path}", proxy.upstream), req).await
}

/// Sends `req` to `url` (plus its query string) and streams the answer back.
///
/// Headers are allow-listed in both directions: the caller's Kaniyomi session
/// token must never reach `service`, which runs third-party extension code.
pub(crate) async fn relay(service: &str, client: &reqwest::Client, url: &str, req: Request) -> Response {
    let mut url = url.to_owned();
    if let Some(q) = req.uri().query() {
        url.push('?');
        url.push_str(q);
    }

    let mut upstream_req = client.request(req.method().clone(), &url);
    for name in FORWARDED_REQUEST_HEADERS {
        if let Some(v) = req.headers().get(&name) {
            upstream_req = upstream_req.header(name, v);
        }
    }
    let body = match axum::body::to_bytes(req.into_body(), MAX_REQUEST_BODY).await {
        Ok(b) => b,
        Err(_) => {
            return refuse(StatusCode::PAYLOAD_TOO_LARGE, &format!("request body too large for the {service} bridge"))
        }
    };
    if !body.is_empty() {
        upstream_req = upstream_req.body(body);
    }

    let upstream = match upstream_req.send().await {
        Ok(r) => r,
        Err(e) => {
            tracing::warn!(error = %e, service, "proxy: upstream request failed");
            return if e.is_timeout() {
                refuse(StatusCode::GATEWAY_TIMEOUT, &format!("{service} did not answer in time"))
            } else {
                refuse(StatusCode::BAD_GATEWAY, &format!("{service} is not reachable from the sync server"))
            };
        }
    };

    let mut resp = Response::builder().status(upstream.status().as_u16());
    for name in FORWARDED_RESPONSE_HEADERS {
        if let Some(v) = upstream.headers().get(&name) {
            resp = resp.header(name, v);
        }
    }
    // Streamed, never buffered: pages and covers can be several MB each.
    resp.body(Body::from_stream(upstream.bytes_stream()))
        .unwrap_or_else(|_| refuse(StatusCode::BAD_GATEWAY, &format!("invalid response from {service}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::{require_user, AuthMode, Authenticator};
    use crate::db::Db;
    use axum::body::Bytes;
    use axum::extract::RawQuery;
    use axum::http::Request as HttpRequest;
    use axum::middleware;
    use axum::routing::{get, post};
    use http_body_util::BodyExt;
    use tower::ServiceExt;

    const TOKEN: &str = "test-token";

    #[test]
    fn only_api_paths_are_mapped() {
        assert_eq!(upstream_path("/suwayomi/api/graphql"), Some("/api/graphql"));
        assert_eq!(upstream_path("/suwayomi/api/v1/manga/7/thumbnail"), Some("/api/v1/manga/7/thumbnail"));
        for bad in [
            "/suwayomi",
            "/suwayomi/",
            "/suwayomi/index.html",
            "/suwayomi/api/graphqlx",
            "/suwayomi/api/v1/../../settings",
            "/suwayomi/api/v1/%2e%2e/%2E%2E/settings",
            "/suwayomi/api/v1/a%2Fb",
            "/other/api/graphql",
        ] {
            assert_eq!(upstream_path(bad), None, "{bad}");
        }
    }

    #[test]
    fn rejects_non_http_upstreams() {
        assert!(SuwayomiProxy::new("suwayomi:4567").is_err());
        assert_eq!(SuwayomiProxy::new(" http://suwayomi:4567/// ").unwrap().upstream(), "http://suwayomi:4567");
    }

    /// Fake Suwayomi: echoes GraphQL bodies and serves one "image".
    async fn fake_suwayomi() -> String {
        async fn gql(body: Bytes) -> Json<serde_json::Value> {
            let sent: serde_json::Value = serde_json::from_slice(&body).unwrap();
            Json(json!({ "data": { "echo": sent["query"] } }))
        }
        async fn thumb(RawQuery(q): RawQuery) -> impl IntoResponse {
            (
                [(header::CONTENT_TYPE, "image/png"), (header::SET_COOKIE, "leak=1")],
                format!("PNG:{}", q.unwrap_or_default()),
            )
        }
        let limited = || async { (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "90")], "slow down") };
        let app = Router::new()
            .route("/api/graphql", post(gql))
            .route("/api/v1/manga/7/thumbnail", get(thumb))
            .route("/api/v1/limited", get(limited));
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = l.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        format!("http://{addr}")
    }

    fn app(upstream: &str) -> Router {
        let authn = Arc::new(Authenticator {
            mode: AuthMode::Token(TOKEN.into()),
            db: Arc::new(Db::open_in_memory().unwrap()),
        });
        routes(SuwayomiProxy::new(upstream).unwrap()).route_layer(middleware::from_fn_with_state(authn, require_user))
    }

    async fn call(app: &Router, method: &str, uri: &str, token: Option<&str>, body: &str) -> (StatusCode, header::HeaderMap, String) {
        let mut b = HttpRequest::builder().method(method).uri(uri);
        if let Some(t) = token {
            b = b.header(header::AUTHORIZATION, format!("Bearer {t}"));
        }
        if !body.is_empty() {
            b = b.header(header::CONTENT_TYPE, "application/json");
        }
        let resp = app.clone().oneshot(b.body(Body::from(body.to_string())).unwrap()).await.unwrap();
        let (status, headers) = (resp.status(), resp.headers().clone());
        let bytes = resp.into_body().collect().await.unwrap().to_bytes();
        (status, headers, String::from_utf8_lossy(&bytes).into_owned())
    }

    #[tokio::test]
    async fn forwards_api_calls_only_for_authenticated_users() {
        let upstream = fake_suwayomi().await;
        let app = app(&upstream);
        let q = r#"{"query":"{ aboutServer { name } }"}"#;

        // No token / wrong token: never reaches Suwayomi.
        for token in [None, Some("nope")] {
            let (status, _, _) = call(&app, "POST", "/suwayomi/api/graphql", token, q).await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
            let (status, _, _) = call(&app, "GET", "/suwayomi/api/v1/manga/7/thumbnail", token, "").await;
            assert_eq!(status, StatusCode::UNAUTHORIZED);
        }

        // GraphQL round-trip.
        let (status, headers, body) = call(&app, "POST", "/suwayomi/api/graphql", Some(TOKEN), q).await;
        assert_eq!(status, StatusCode::OK);
        assert!(headers[header::CONTENT_TYPE].to_str().unwrap().starts_with("application/json"));
        assert!(body.contains("aboutServer"), "{body}");

        // Images keep their content type and query string; upstream cookies are not relayed.
        let (status, headers, body) = call(&app, "GET", "/suwayomi/api/v1/manga/7/thumbnail?fetchedAt=9", Some(TOKEN), "").await;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(headers[header::CONTENT_TYPE], "image/png");
        assert!(headers.get(header::SET_COOKIE).is_none());
        assert_eq!(body, "PNG:fetchedAt=9");

        let (status, headers, _) = call(&app, "GET", "/suwayomi/api/v1/limited", Some(TOKEN), "").await;
        assert_eq!((status, headers[header::RETRY_AFTER].to_str().unwrap()), (StatusCode::TOO_MANY_REQUESTS, "90"));

        // Upstream 404s pass through; the WebUI and other paths are never proxied.
        let (status, _, _) = call(&app, "GET", "/suwayomi/api/v1/manga/8/thumbnail", Some(TOKEN), "").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        let (status, _, body) = call(&app, "GET", "/suwayomi/index.html", Some(TOKEN), "").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert!(body.contains("/suwayomi/api/graphql"));
        let (status, _, _) = call(&app, "DELETE", "/suwayomi/api/graphql", Some(TOKEN), "").await;
        assert_eq!(status, StatusCode::METHOD_NOT_ALLOWED);
    }

    #[tokio::test]
    async fn unreachable_upstream_is_a_bad_gateway() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let dead = format!("http://{}", l.local_addr().unwrap());
        drop(l);
        let (status, _, body) = call(&app(&dead), "POST", "/suwayomi/api/graphql", Some(TOKEN), "{}").await;
        assert_eq!(status, StatusCode::BAD_GATEWAY);
        assert!(body.contains("not reachable"));
    }
}
