//! Local media & HLS proxy (127.0.0.1 only), built on `axum`, `reqwest`, and `tokio`.
//!
//! WebViews cannot attach arbitrary `Referer` / `Origin` / `User-Agent` headers to `<img>` and
//! `<video>` requests, and many manga/anime CDNs require them. The frontend points media
//! elements at this proxy instead, which replays the request with the exact headers.
//!
//! ```text
//! GET /health                                 → { "ok": true }
//! GET /image?url=<encoded>&headers=<b64>      → image bytes + Content-Type + CORS + Cache-Control
//! GET /apk-image (Android)                    → authenticated image cache filled by the source client
//! GET /stream?url=<encoded>&headers=<b64>     → media bytes with Range / 206 passthrough; HLS
//!                                               playlists (.m3u8 or #EXTM3U bodies) are rewritten
//!                                               so every segment / variant / URI="…" loops back
//!                                               through /stream with the very same headers.
//! POST /fetch   (JSON, + OPTIONS preflight)   → CORS-free HTTP client for WebView-hosted
//!                                               extensions (Android) — see [`fetch`] below.
//! ```
//!
//! Requests to content sites go through [`HostGuard`]. A host in cooldown is not contacted: `/image` and
//! `/stream` answer 429 or 503 with `Retry-After` and `X-Kaniyomi-Cooldown: <until ms>;<reason>`.
//!
//! `headers` is `base64url(JSON.stringify(Record<string,string>))`; standard base64, with or
//! without padding (and with `+` mangled into a space by form decoding) is accepted too.

use std::collections::{BTreeMap, HashMap};
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::body::Body;
use axum::extract::{DefaultBodyLimit, RawQuery, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::Router;
use base64::Engine;
use bytes::{Bytes, BytesMut};
use futures_util::future::{BoxFuture, FutureExt, Shared, WeakShared};
use futures_util::{StreamExt, TryStreamExt};
use regex::Regex;
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use url::Url;

#[cfg(target_os = "android")]
mod apk_images;
#[cfg(target_os = "android")]
pub(crate) use apk_images::ApkImages;

use crate::host_guard::{self, Cooldown, HostGuard, TrafficClass};
use crate::suwayomi::ImageAccess;
pub use crate::models::DEFAULT_PROXY_PORT;
use crate::native_sources::MANGADEX_UA;

pub const DEFAULT_UA: &str =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

/// Milliseconds and reason of the cooldown that stopped a request: `<until>;<reason>`.
const COOLDOWN_HEADER: HeaderName = HeaderName::from_static("x-kaniyomi-cooldown");

/// Hard cap for buffered playlists (real playlists are a few KB to a few MB).
const MAX_PLAYLIST_BYTES: usize = 32 * 1024 * 1024;

const HLS_CONTENT_TYPES: [&str; 6] = [
    "application/vnd.apple.mpegurl",
    "application/x-mpegurl",
    "audio/mpegurl",
    "audio/x-mpegurl",
    "video/mpegurl",
    "video/x-mpegurl",
];

/// Response headers forwarded from upstream for `/stream`.
const STREAM_PASSTHROUGH: [HeaderName; 8] = [
    header::CONTENT_TYPE,
    header::CONTENT_LENGTH,
    header::CONTENT_RANGE,
    header::ACCEPT_RANGES,
    header::LAST_MODIFIED,
    header::ETAG,
    header::CACHE_CONTROL,
    header::EXPIRES,
];

/// Request headers the caller may never override (hop-by-hop / framing / encoding).
const FORBIDDEN_REQUEST_HEADERS: [&str; 10] = [
    "host",
    "content-length",
    "connection",
    "transfer-encoding",
    "keep-alive",
    "upgrade",
    "te",
    "trailer",
    "accept-encoding",
    "expect",
];

// ----------------------------------------------------------------------------- header codec

/// Encodes a header map the same way the frontend does (`base64url`, no padding).
pub fn encode_headers(headers: &BTreeMap<String, String>) -> String {
    if headers.is_empty() {
        return String::new();
    }
    let json = serde_json::to_string(headers).unwrap_or_else(|_| "{}".into());
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(json.as_bytes())
}

/// Decodes `headers=` (base64 or base64url JSON object). Invalid input yields an empty map;
/// header names/values that are not valid HTTP tokens (e.g. containing CR/LF) are dropped.
pub fn decode_headers(raw: Option<&str>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let Some(raw) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return out;
    };
    // Normalise to the standard alphabet without padding: form decoding turns '+' into ' '.
    let normalized: String = raw
        .chars()
        .filter_map(|c| match c {
            ' ' | '-' => Some('+'),
            '_' => Some('/'),
            '=' => None,
            c => Some(c),
        })
        .collect();
    let Ok(bytes) = base64::engine::general_purpose::STANDARD_NO_PAD.decode(normalized.as_bytes())
    else {
        return out;
    };
    let Ok(serde_json::Value::Object(map)) = serde_json::from_slice::<serde_json::Value>(&bytes)
    else {
        return out;
    };
    for (k, v) in map {
        let value = match v {
            serde_json::Value::Null => continue,
            serde_json::Value::String(s) => s,
            other => other.to_string(),
        };
        if HeaderName::from_bytes(k.as_bytes()).is_err() || HeaderValue::from_bytes(value.as_bytes()).is_err() {
            continue;
        }
        out.insert(k, value);
    }
    out
}

pub fn build_proxy_url(proxy_base: &str, kind: &str, target: &str, encoded_headers: &str) -> String {
    let mut s = format!(
        "{}/{kind}?url={}",
        proxy_base.trim_end_matches('/'),
        urlencode(target)
    );
    if !encoded_headers.is_empty() {
        s.push_str("&headers=");
        s.push_str(&urlencode(encoded_headers));
    }
    s
}

fn urlencode(s: &str) -> String {
    url::form_urlencoded::byte_serialize(s.as_bytes()).collect()
}

fn is_http_url(u: &str) -> bool {
    Url::parse(u)
        .map(|p| p.scheme() == "http" || p.scheme() == "https")
        .unwrap_or(false)
}

// ----------------------------------------------------------------------------- HLS

fn uri_attr_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r#"(?i)URI=(?:"([^"]*)"|'([^']*)')"#).expect("valid regex"))
}

/// Rewrites an HLS playlist so every URI goes through the proxy:
///  - plain URI lines (media segments, variant playlists),
///  - `URI="…"` attributes on any tag (`#EXT-X-KEY`, `#EXT-X-MAP`, `#EXT-X-MEDIA`,
///    `#EXT-X-I-FRAME-STREAM-INF`, `#EXT-X-SESSION-KEY`, `#EXT-X-PART`, `#EXT-X-PRELOAD-HINT`, …).
///
/// Relative URIs are resolved against `playlist_url` (the final URL after redirects).
pub fn rewrite_m3u8(
    playlist: &str,
    playlist_url: &Url,
    proxy_base: &str,
    encoded_headers: &str,
) -> String {
    let to_proxy = |raw: &str| -> String {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            return raw.to_string();
        }
        let lower = trimmed.to_ascii_lowercase();
        if lower.starts_with("data:") || lower.starts_with("skd:") || lower.starts_with("blob:") {
            return raw.to_string();
        }
        match playlist_url.join(trimmed) {
            Ok(abs) if abs.scheme() == "http" || abs.scheme() == "https" => {
                build_proxy_url(proxy_base, "stream", abs.as_str(), encoded_headers)
            }
            _ => raw.to_string(),
        }
    };

    let playlist = playlist.strip_prefix('\u{feff}').unwrap_or(playlist);
    playlist
        .split('\n')
        .map(|line| {
            let line = line.strip_suffix('\r').unwrap_or(line);
            let t = line.trim();
            if t.is_empty() {
                return line.to_string();
            }
            if t.starts_with('#') {
                if !t.to_ascii_uppercase().contains("URI=") {
                    return line.to_string();
                }
                return uri_attr_regex()
                    .replace_all(line, |caps: &regex::Captures| {
                        let v = caps
                            .get(1)
                            .or_else(|| caps.get(2))
                            .map(|m| m.as_str())
                            .unwrap_or("");
                        format!("URI=\"{}\"", to_proxy(v))
                    })
                    .into_owned();
            }
            to_proxy(t)
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn starts_with_extm3u(prefix: &[u8]) -> bool {
    let mut p = prefix;
    if p.starts_with(&[0xEF, 0xBB, 0xBF]) {
        p = &p[3..];
    }
    let p = match p.iter().position(|b| !b.is_ascii_whitespace()) {
        Some(i) => &p[i..],
        None => return false,
    };
    p.starts_with(b"#EXTM3U")
}

fn is_hls_by_meta(target: &str, content_type: &str) -> bool {
    let ct = content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    if HLS_CONTENT_TYPES.contains(&ct.as_str()) {
        return true;
    }
    is_hls_by_url(target)
}

fn is_hls_by_url(target: &str) -> bool {
    Url::parse(target)
        .map(|u| {
            let p = u.path().to_ascii_lowercase();
            p.ends_with(".m3u8") || p.ends_with(".m3u")
        })
        .unwrap_or(false)
}

fn guess_image_type(u: &str) -> &'static str {
    let path = Url::parse(u).map(|p| p.path().to_ascii_lowercase()).unwrap_or_default();
    let ext = path.rsplit('.').next().unwrap_or("");
    match ext {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "gif" => "image/gif",
        "avif" => "image/avif",
        "svg" => "image/svg+xml",
        "bmp" => "image/bmp",
        "jxl" => "image/jxl",
        _ => "application/octet-stream",
    }
}

fn guess_media_type(u: &str) -> Option<&'static str> {
    let path = Url::parse(u).map(|p| p.path().to_ascii_lowercase()).unwrap_or_default();
    let ext = path.rsplit('.').next().unwrap_or("");
    Some(match ext {
        "mp4" | "m4v" => "video/mp4",
        "ts" => "video/mp2t",
        "webm" => "video/webm",
        "mkv" => "video/x-matroska",
        "m4s" => "video/iso.segment",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "vtt" => "text/vtt",
        "srt" => "application/x-subrip",
        "ass" | "ssa" => "text/x-ssa",
        "key" => "application/octet-stream",
        _ => return None,
    })
}

// ----------------------------------------------------------------------------- server state

type ImageFlight = Shared<BoxFuture<'static, Reply>>;

struct ProxyState {
    client: reqwest::Client,
    client_no_redirect: reqwest::Client,
    base_url: String,
    data_dir: Option<PathBuf>,
    guard: Arc<HostGuard>,
    /// Images being downloaded, by cache key. A flight ends when nobody waits for it any more.
    flights: Mutex<HashMap<String, WeakShared<BoxFuture<'static, Reply>>>>,
    /// Images that do not exist, so scrolling does not ask for them again and again.
    missing: Mutex<HashMap<String, (Instant, Reply)>>,
}

impl ProxyState {
    fn new(client: reqwest::Client, base_url: String, data_dir: Option<PathBuf>, guard: Arc<HostGuard>) -> Self {
        Self {
            client,
            client_no_redirect: build_no_redirect_client(),
            base_url,
            data_dir,
            guard,
            flights: Mutex::default(),
            missing: Mutex::default(),
        }
    }

    /// Joins the download of an image, or starts it.
    fn image_flight(self: &Arc<Self>, request: ImageRequest) -> ImageFlight {
        let mut flights = self.flights.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(flight) = flights.get(&request.key).and_then(WeakShared::upgrade) {
            return flight;
        }
        flights.retain(|_, flight| flight.upgrade().is_some());
        let key = request.key.clone();
        let state = self.clone();
        let flight = async move { state.fetch_image(request).await }.boxed().shared();
        if let Some(weak) = flight.downgrade() {
            flights.insert(key, weak);
        }
        flight
    }

    fn known_missing(&self, key: &str) -> Option<Reply> {
        let missing = self.missing.lock().unwrap_or_else(|e| e.into_inner());
        let (at, reply) = missing.get(key)?;
        (at.elapsed() < MISSING_IMAGE_TTL).then(|| reply.clone())
    }

    fn remember_missing(&self, key: String, reply: Reply) {
        let mut missing = self.missing.lock().unwrap_or_else(|e| e.into_inner());
        missing.retain(|_, (at, _)| at.elapsed() < MISSING_IMAGE_TTL);
        missing.insert(key, (Instant::now(), reply));
    }
}

pub struct ProxyHandle {
    pub port: u16,
    pub base_url: String,
    shutdown: Option<oneshot::Sender<()>>,
}

impl ProxyHandle {
    pub fn shutdown(&mut self) {
        if let Some(tx) = self.shutdown.take() {
            let _ = tx.send(());
        }
    }
}

impl Drop for ProxyHandle {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Client for content sites. It does not follow redirects to hosts in cooldown nor to anti-bot pages.
pub fn build_client(guard: &Arc<HostGuard>) -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .pool_idle_timeout(Duration::from_secs(60))
        .redirect(host_guard::redirect_policy(guard.clone()))
        .build()
        .expect("reqwest client")
}

fn build_no_redirect_client() -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .pool_idle_timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("reqwest no-redirect client")
}

/// Binds `127.0.0.1:<preferred>` (default 47821) and falls back to an ephemeral port.
/// Must be called from within a Tokio runtime.
pub async fn start(preferred_port: u16) -> std::io::Result<ProxyHandle> {
    start_with_data_dir(preferred_port, None, HostGuard::new(None)).await
}

pub async fn start_with_data_dir(
    preferred_port: u16,
    data_dir: Option<PathBuf>,
    guard: Arc<HostGuard>,
) -> std::io::Result<ProxyHandle> {
    start_with_routes(preferred_port, data_dir, guard, Router::new()).await
}

pub(crate) async fn start_with_routes(
    preferred_port: u16,
    data_dir: Option<PathBuf>,
    guard: Arc<HostGuard>,
    extra_routes: Router,
) -> std::io::Result<ProxyHandle> {
    let port = if preferred_port == 0 { DEFAULT_PROXY_PORT } else { preferred_port };
    let listener = match TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, port))).await {
        Ok(l) => l,
        Err(err) => {
            log::warn!("[proxy] port {port} unavailable ({err}); using an ephemeral port");
            TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))).await?
        }
    };
    let port = listener.local_addr()?.port();
    let base_url = format!("http://127.0.0.1:{port}");
    let state = Arc::new(ProxyState::new(build_client(&guard), base_url.clone(), data_dir, guard));
    let app = router(state).merge(extra_routes);
    let (tx, rx) = oneshot::channel::<()>();
    tokio::spawn(async move {
        let server = axum::serve(listener, app).with_graceful_shutdown(async {
            let _ = rx.await;
        });
        if let Err(err) = server.await {
            log::error!("[proxy] server error: {err}");
        }
    });
    log::info!("[proxy] listening on {base_url}");
    Ok(ProxyHandle {
        port,
        base_url,
        shutdown: Some(tx),
    })
}

fn router(state: Arc<ProxyState>) -> Router {
    Router::new()
        .route("/health", get(health).options(preflight))
        .route("/image", any(image))
        .route("/stream", any(stream))
        .route("/offline-file", get(offline_file).options(preflight))
        .route(
            "/fetch",
            any(fetch).layer(DefaultBodyLimit::max(MAX_FETCH_REQUEST_BYTES)),
        )
        .fallback(|| async { json_error(StatusCode::NOT_FOUND, "Unknown route") })
        .with_state(state)
}

// ----------------------------------------------------------------------------- responses

/// A complete answer that several requests can share.
#[derive(Clone)]
struct Reply {
    status: StatusCode,
    headers: HeaderMap,
    body: Bytes,
}

impl Reply {
    fn error(status: StatusCode, msg: &str) -> Self {
        let mut headers = HeaderMap::new();
        apply_cors(&mut headers);
        headers.insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json; charset=utf-8"),
        );
        headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
        Self { status, headers, body: serde_json::json!({ "ok": false, "error": msg }).to_string().into() }
    }

    fn cooldown(cooldown: &Cooldown) -> Self {
        let status = StatusCode::from_u16(cooldown.proxy_status()).expect("valid status");
        let mut reply = Self::error(status, &cooldown.to_string());
        apply_cooldown(&mut reply.headers, cooldown);
        reply
    }
}

impl IntoResponse for Reply {
    fn into_response(self) -> Response {
        (self.status, self.headers, Body::from(self.body)).into_response()
    }
}

fn apply_cooldown(headers: &mut HeaderMap, cooldown: &Cooldown) {
    headers.insert(header::RETRY_AFTER, HeaderValue::from(cooldown.retry_after_secs()));
    if let Ok(value) = HeaderValue::from_str(&cooldown.header_value()) {
        headers.insert(COOLDOWN_HEADER, value);
    }
}

fn apply_cors(h: &mut HeaderMap) {
    h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, HeaderValue::from_static("*"));
    h.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, HEAD, OPTIONS"),
    );
    h.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Range, Content-Type, Accept, Origin"),
    );
    h.insert(
        header::ACCESS_CONTROL_EXPOSE_HEADERS,
        HeaderValue::from_static(
            "Content-Length, Content-Range, Accept-Ranges, Content-Type, Retry-After, X-Kaniyomi-Cache, X-Kaniyomi-Cooldown",
        ),
    );
    h.insert(
        HeaderName::from_static("cross-origin-resource-policy"),
        HeaderValue::from_static("cross-origin"),
    );
}

fn json_response(status: StatusCode, body: serde_json::Value) -> Response {
    let mut res = (status, body.to_string()).into_response();
    let h = res.headers_mut();
    apply_cors(h);
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json; charset=utf-8"),
    );
    h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

fn json_error(status: StatusCode, msg: &str) -> Response {
    Reply::error(status, msg).into_response()
}

async fn health() -> Response {
    json_response(StatusCode::OK, serde_json::json!({ "ok": true }))
}

async fn preflight() -> Response {
    let mut res = StatusCode::NO_CONTENT.into_response();
    apply_cors(res.headers_mut());
    res.headers_mut()
        .insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
    res
}

struct ProxyQuery {
    target: String,
    headers: BTreeMap<String, String>,
}

/// Shared validation for /image and /stream. `Err` is a ready-to-send response.
fn parse_request(method: &Method, query: Option<&str>) -> Result<ProxyQuery, Response> {
    if method != Method::GET && method != Method::HEAD {
        return Err(json_error(StatusCode::METHOD_NOT_ALLOWED, "Method not allowed"));
    }
    let mut target = String::new();
    let mut raw_headers: Option<String> = None;
    for (k, v) in url::form_urlencoded::parse(query.unwrap_or("").as_bytes()) {
        match k.as_ref() {
            "url" => target = v.into_owned(),
            "headers" => raw_headers = Some(v.into_owned()),
            _ => {}
        }
    }
    if !is_http_url(&target) {
        return Err(json_error(
            StatusCode::BAD_REQUEST,
            "Query parameter \"url\" must be an absolute http(s) URL",
        ));
    }
    Ok(ProxyQuery {
        target,
        headers: decode_headers(raw_headers.as_deref()),
    })
}

/// For requests that do not bring their own. MangaDex rejects clients that pretend to be a browser.
pub(crate) fn default_user_agent(url: &Url) -> &'static str {
    let mangadex = url.host_str().is_some_and(|host| {
        host == "mangadex.org" || host.ends_with(".mangadex.org") || host.ends_with(".mangadex.network")
    });
    if mangadex {
        MANGADEX_UA
    } else {
        DEFAULT_UA
    }
}

fn upstream_headers(target: &Url, custom: &BTreeMap<String, String>, accept: &str) -> HeaderMap {
    let mut h = HeaderMap::new();
    h.insert(header::USER_AGENT, HeaderValue::from_static(default_user_agent(target)));
    h.insert(header::ACCEPT, HeaderValue::from_str(accept).unwrap_or(HeaderValue::from_static("*/*")));
    h.insert(
        header::ACCEPT_LANGUAGE,
        HeaderValue::from_static("en-US,en;q=0.9,es;q=0.8"),
    );
    for (k, v) in custom {
        let lower = k.to_ascii_lowercase();
        if FORBIDDEN_REQUEST_HEADERS.contains(&lower.as_str()) || lower.starts_with("proxy-") {
            continue;
        }
        if lower == "user-agent" && v.trim().is_empty() {
            continue;
        }
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_bytes(v.as_bytes())) {
            h.insert(name, value);
        }
    }
    h
}

/// The errors of a body do not say whose it was: `target` does.
fn unreachable_site(target: &Url, step: &str, err: &reqwest::Error) {
    let url = err.url().unwrap_or(target);
    let host = url.host_str().unwrap_or_default();
    tracing::warn!(area = "network", event = "proxy.unreachable", url.host = host, url.full = url.as_str(), step, error = err as &dyn std::error::Error, "{host} no respondió");
}

/// The site answered, but not with a picture or a video. The viewer only learns that it did not load,
/// so the cause has to be here. The log groups what repeats by site and reason.
fn unusable(url: &Url, step: &str, reason: &str, got: serde_json::Value) {
    let host = url.host_str().unwrap_or_default();
    tracing::warn!(area = "network", event = "proxy.unusable", url.host = host, url.full = url.as_str(), step, reason, stats = %got, error = reason, "{host} envió algo que no se puede mostrar");
}

fn upstream_error(target: &Url, step: &str, err: &reqwest::Error) -> Reply {
    unreachable_site(target, step, err);
    if err.is_timeout() {
        Reply::error(StatusCode::GATEWAY_TIMEOUT, "Upstream request timed out")
    } else {
        Reply::error(StatusCode::BAD_GATEWAY, &format!("Proxy error: {err}"))
    }
}

fn status_error(s: StatusCode, upstream: &HeaderMap) -> Reply {
    let status = match s.as_u16() {
        404 | 410 | 416 | 429 | 503 => s,
        _ => StatusCode::BAD_GATEWAY,
    };
    let mut reply = Reply::error(
        status,
        &format!(
            "Upstream responded {} {}",
            s.as_u16(),
            s.canonical_reason().unwrap_or("")
        ),
    );
    let kept = match status.as_u16() {
        416 => header::CONTENT_RANGE,
        429 | 503 => header::RETRY_AFTER,
        _ => return reply,
    };
    if let Some(value) = upstream.get(&kept) {
        reply.headers.insert(kept, value.clone());
    }
    reply
}

/// Reports a failed answer to the guard and turns it into ours.
async fn refused(permit: &host_guard::Permit, mut upstream: reqwest::Response) -> Reply {
    let body = host_guard::error_prefix(&mut upstream).await;
    let status = upstream.status();
    // Covers, pages and video: the renderer only learns that an image did not load.
    let host = upstream.url().host_str().unwrap_or_default();
    tracing::warn!(
        area = "network",
        event = "proxy.refused",
        url.host = host,
        url.full = upstream.url().as_str(),
        http.status_code = status.as_u16(),
        error = format!("HTTP {}", status.as_u16()).as_str(),
        "{host} respondió HTTP {}",
        status.as_u16()
    );
    match permit.observe(upstream.url(), status.as_u16(), upstream.headers(), &body) {
        Some(cooldown) => Reply::cooldown(&cooldown),
        None => status_error(status, upstream.headers()),
    }
}

/// An image that an APK extension had to download. `key` is only an address in a cover.
#[cfg(any(test, target_os = "android"))]
fn apk_image_failed(source_id: &str, kind: &str, key: &str, step: &str, error: &str) {
    if Cooldown::parse(error).is_some() {
        return; // the pause has its own entry, and until it ends every image would add one
    }
    let url = Url::parse(key).ok().filter(|_| kind == "cover");
    tracing::warn!(
        area = "extension",
        event = "extension.image_failed",
        source.id = source_id,
        url.host = url.as_ref().and_then(Url::host_str),
        url.full = url.as_ref().map(Url::as_str),
        op = kind,
        step,
        error,
        "Una extensión no pudo cargar una imagen"
    );
}

/// APK images are reached by normal WebView image requests and by Rust's own preloader.
#[cfg(any(test, target_os = "android"))]
fn apk_image_access(headers: &HeaderMap, base: &str, token: &str, expected: &str) -> bool {
    token == expected
        && headers.get(header::HOST).and_then(|v| v.to_str().ok()) == base.strip_prefix("http://")
        && headers.get(header::ORIGIN).map_or(true, |origin| {
            origin == "https://tauri.localhost" || origin == "http://tauri.localhost"
        })
        && headers.get("sec-fetch-dest").map_or(true, |dest| dest == "image")
}

// ----------------------------------------------------------------------------- /image

async fn image(
    State(st): State<Arc<ProxyState>>,
    method: Method,
    RawQuery(query): RawQuery,
) -> Response {
    if method == Method::OPTIONS {
        return preflight().await;
    }
    let q = match parse_request(&method, query.as_deref()) {
        Ok(q) => q,
        Err(res) => return res,
    };
    let accept = q
        .headers
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("accept"))
        .map(|(_, v)| v.clone())
        .unwrap_or_else(|| "image/avif,image/webp,image/apng,image/*,*/*;q=0.8".into());
    let mut req_headers: BTreeMap<_, _> = q
        .headers
        .into_iter()
        .map(|(name, value)| (name.to_ascii_lowercase(), value))
        .collect();
    let xor_key = req_headers.remove("x-kaniyomi-xor-key");
    let xor_mask = match xor_key.as_deref().map(parse_xor_key).transpose() {
        Ok(key) => key,
        Err(error) => return json_error(StatusCode::BAD_REQUEST, &error),
    };
    let Ok(target) = Url::parse(&q.target) else {
        return json_error(StatusCode::BAD_REQUEST, "Invalid image URL");
    };
    // Saved rows have the app version that stored them. The current one goes out, and the cache key
    // does not depend on either.
    if req_headers.get("user-agent").is_some_and(|ua| ua.trim().is_empty() || ua.starts_with("Kaniyomi/")) {
        req_headers.remove("user-agent");
    }
    // The covers, pages and icons of an authenticated Suwayomi need the session token. The URL comes
    // from whoever calls, so no other route of the bridge gets it.
    match crate::suwayomi::image_access(&q.target) {
        ImageAccess::Authorized(auth) => {
            req_headers.insert("authorization".into(), auth);
        }
        ImageAccess::NeedsLogin if !req_headers.contains_key("authorization") => {
            return json_error(StatusCode::UNAUTHORIZED, "Inicia sesión en Comunidad para ver esta imagen");
        }
        _ => {}
    }
    let input = serde_json::to_vec(&(&q.target, &req_headers, &xor_key)).expect("serializable image key");
    let key = format!("{:x}", Sha256::digest(input));
    let cache_path = st.data_dir.as_ref().map(|dir| dir.join("cache").join(format!("{key}.cache")));
    if let Some(path) = &cache_path {
        if let Some(hit) = cached_image(path, &method).await {
            return hit;
        }
    }
    let mut reply = match st.known_missing(&key) {
        Some(reply) => reply,
        None => {
            let headers = upstream_headers(&target, &req_headers, &accept);
            st.image_flight(ImageRequest { key, target, headers, xor_mask, cache_path }).await
        }
    };
    if method == Method::HEAD {
        reply.body = Bytes::new();
    }
    reply.into_response()
}

struct ImageRequest {
    key: String,
    target: Url,
    headers: HeaderMap,
    xor_mask: Option<Vec<u8>>,
    cache_path: Option<PathBuf>,
}

impl ProxyState {
    async fn fetch_image(&self, request: ImageRequest) -> Reply {
        let ImageRequest { key, target, headers, xor_mask, cache_path } = request;
        let permit = match self.guard.acquire(&target, TrafficClass::Image).await {
            Ok(permit) => permit,
            Err(cooldown) => return Reply::cooldown(&cooldown),
        };
        let upstream = self
            .client
            .get(target.clone())
            .headers(headers)
            .header(header::ACCEPT_ENCODING, "identity")
            .timeout(Duration::from_secs(45))
            .send()
            .await;
        let upstream = match upstream {
            Ok(r) => r,
            Err(e) => return upstream_error(&target, "image", &e),
        };
        let status = upstream.status();
        if !status.is_success() {
            let reply = refused(&permit, upstream).await;
            if matches!(status, StatusCode::NOT_FOUND | StatusCode::GONE) {
                self.remember_missing(key, reply.clone());
            }
            return reply;
        }
        if let Some(cooldown) = permit.observe(upstream.url(), status.as_u16(), upstream.headers(), &[]) {
            return Reply::cooldown(&cooldown);
        }
        let answered = upstream.url().clone();
        let encoding = upstream.headers().get(header::CONTENT_ENCODING).and_then(|v| v.to_str().ok()).unwrap_or_default().to_owned();
        let content_type = upstream
            .headers()
            .get(header::CONTENT_TYPE)
            .cloned()
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| HeaderValue::from_static(guess_image_type(target.as_str())));
        let bad_gateway = |msg: &str, bytes: u64| {
            unusable(&answered, "image", msg, serde_json::json!({ "bytes": bytes, "contentType": content_type.to_str().unwrap_or_default(), "encoding": encoding }));
            Reply::error(StatusCode::BAD_GATEWAY, msg)
        };
        let announced = upstream.content_length().unwrap_or(0);
        if content_type
            .to_str()
            .is_ok_and(|ct| matches!(mime_of(ct).as_str(), "text/html" | "application/xhtml+xml"))
        {
            return bad_gateway("Upstream returned HTML instead of an image", announced);
        }
        if upstream
            .headers()
            .get_all(header::CONTENT_ENCODING)
            .iter()
            .any(|value| !value.as_bytes().eq_ignore_ascii_case(b"identity"))
        {
            return bad_gateway("Upstream returned an unsupported image encoding", announced);
        }
        let mut out = image_headers(content_type.clone());
        if let Some(lm) = upstream.headers().get(header::LAST_MODIFIED) {
            out.insert(header::LAST_MODIFIED, lm.clone());
        }
        let mut stream = upstream.bytes_stream();
        let mut bytes = BytesMut::new();
        while let Some(chunk) = stream.next().await {
            let chunk = match chunk {
                Ok(chunk) => chunk,
                Err(err) => return upstream_error(&target, "image-body", &err),
            };
            if bytes.len().saturating_add(chunk.len()) > MAX_IMAGE_BYTES {
                return bad_gateway("Upstream image exceeds the size limit", announced.max((bytes.len() + chunk.len()) as u64));
            }
            bytes.extend_from_slice(&chunk);
        }
        drop(permit);
        if let Some(key) = xor_mask {
            apply_xor_mask(&mut bytes, &key);
        }
        if looks_like_html(&bytes) {
            return bad_gateway("Upstream returned HTML instead of an image", bytes.len() as u64);
        }
        if let Some(path) = cache_path.filter(|_| status == StatusCode::OK) {
            if let Err(err) = store_cached_image(&path, &bytes, &content_type).await {
                log::debug!("[proxy] Could not cache image: {err}");
            }
        }
        set_length(&mut out, bytes.len() as u64);
        Reply { status: StatusCode::OK, headers: out, body: bytes.freeze() }
    }
}

const MISSING_IMAGE_TTL: Duration = Duration::from_secs(60);
pub(crate) const MAX_IMAGE_BYTES: usize = 64 * 1024 * 1024;

fn parse_xor_key(hex_key: &str) -> Result<Vec<u8>, String> {
    if hex_key.is_empty() || hex_key.len() % 2 != 0 || !hex_key.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid image XOR key".into());
    }
    hex_key
        .as_bytes()
        .chunks_exact(2)
        .map(|pair| {
            let digits = std::str::from_utf8(pair).map_err(|err| err.to_string())?;
            u8::from_str_radix(digits, 16).map_err(|err| err.to_string())
        })
        .collect()
}

pub fn xor_decode_bytes(data: &mut [u8], hex_key: &str) -> Result<(), String> {
    apply_xor_mask(data, &parse_xor_key(hex_key)?);
    Ok(())
}

fn apply_xor_mask(data: &mut [u8], key: &[u8]) {
    for (byte, mask) in data.iter_mut().zip(key.iter().copied().cycle()) {
        *byte ^= mask;
    }
}

fn image_headers(content_type: HeaderValue) -> HeaderMap {
    let mut headers = HeaderMap::new();
    apply_cors(&mut headers);
    headers.insert(header::CONTENT_TYPE, content_type);
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=604800, immutable"),
    );
    headers
}

fn set_length(headers: &mut HeaderMap, size: u64) {
    headers.insert(header::CONTENT_LENGTH, HeaderValue::from(size));
}

pub(crate) fn looks_like_html(body: &[u8]) -> bool {
    let prefix = &body[..body.len().min(512)];
    let prefix = String::from_utf8_lossy(prefix).to_ascii_lowercase();
    let prefix = prefix.trim_start_matches('\u{feff}').trim_start();
    ["<!doctype html", "<html", "<head", "<body"]
        .iter()
        .any(|tag| prefix.starts_with(tag))
}

fn file_body(reader: impl AsyncRead + Unpin + Send + 'static, len: u64) -> Body {
    Body::from_stream(futures_util::stream::try_unfold(
        reader.take(len),
        |mut reader| async move {
            let mut buf = BytesMut::with_capacity(64 * 1024);
            let size = reader.read_buf(&mut buf).await?;
            Ok::<_, std::io::Error>((size != 0).then(|| (buf.freeze(), reader)))
        },
    ))
}

const MAX_CACHED_MIME_BYTES: usize = 8 * 1024;

async fn cached_image(path: &Path, method: &Method) -> Option<Response> {
    let mut file = tokio::fs::File::open(path).await.ok()?;
    let file_len = file.metadata().await.ok()?.len();
    let mime_len = file.read_u32().await.ok()? as usize;
    if !(1..=MAX_CACHED_MIME_BYTES).contains(&mime_len) {
        return None;
    }
    let len = file_len.checked_sub(4 + mime_len as u64)?;
    let mut mime = vec![0; mime_len];
    file.read_exact(&mut mime).await.ok()?;
    let content_type = HeaderValue::from_str(std::str::from_utf8(&mime).ok()?).ok()?;
    let mut headers = image_headers(content_type);
    set_length(&mut headers, len);
    headers.insert("x-kaniyomi-cache", HeaderValue::from_static("HIT"));
    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        file_body(file, len)
    };
    Some((headers, body).into_response())
}

async fn store_cached_image(path: &Path, image: &[u8], content_type: &HeaderValue) -> std::io::Result<()> {
    static NEXT_PART: AtomicU64 = AtomicU64::new(0);

    let mime = content_type.to_str().map_err(std::io::Error::other)?;
    if !(1..=MAX_CACHED_MIME_BYTES).contains(&mime.len()) {
        return Err(std::io::Error::other("Invalid cached image MIME length"));
    }
    let parent = path.parent().expect("cache file has parent");
    tokio::fs::create_dir_all(parent).await?;
    let part = path.with_extension(format!(
        "part.{}.{}",
        std::process::id(),
        NEXT_PART.fetch_add(1, Ordering::Relaxed)
    ));
    let mut file = tokio::fs::File::create_new(&part).await?;
    let result = async {
        file.write_u32(mime.len() as u32).await?;
        file.write_all(mime.as_bytes()).await?;
        file.write_all(image).await?;
        file.flush().await?;
        drop(file);
        tokio::fs::rename(&part, path).await
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(&part).await;
    }
    result
}

// ----------------------------------------------------------------------------- /offline-file

fn valid_download_path(path: &str) -> bool {
    !path.contains(['\\', ':', '\0'])
        && path.split('/').all(|component| {
            !matches!(component, "" | "." | "..")
                && !["queue.json", "manifest.json"]
                    .iter()
                    .any(|reserved| component.eq_ignore_ascii_case(reserved))
                && !component.ends_with(".partial")
                && !component.ends_with("_tmp")
                && !component.ends_with(".removed")
        })
}

fn is_offline_media(path: &Path) -> bool {
    let ext = path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    matches!(
        ext.as_str(),
        "jpg" | "jpeg" | "png" | "webp" | "gif" | "avif" | "bmp"
            | "mp4" | "m4v" | "webm" | "mkv" | "ts" | "m4s" | "m3u8" | "m3u"
            | "vtt" | "srt" | "ass" | "ssa" | "key"
    )
}

pub fn offline_file_url(base_url: &str, relpath: &str) -> String {
    format!("{base_url}/offline-file?path={}", urlencode(relpath))
}

fn rewrite_offline_playlist(playlist: &str, relpath: &str) -> String {
    let dir = relpath.rsplit_once('/').map_or("", |(dir, _)| dir);
    let rewrite = |uri: &str| {
        let uri = uri.strip_prefix("./").unwrap_or(uri);
        let path = if dir.is_empty() {
            uri.to_owned()
        } else {
            format!("{dir}/{uri}")
        };
        if valid_download_path(&path) {
            offline_file_url("", &path)
        } else {
            uri.to_string()
        }
    };
    playlist
        .lines()
        .map(|line| {
            let trimmed = line.trim();
            if trimmed.starts_with('#') {
                uri_attr_regex()
                    .replace_all(line, |caps: &regex::Captures| {
                        let uri = caps.get(1).or_else(|| caps.get(2)).map_or("", |m| m.as_str());
                        format!("URI=\"{}\"", rewrite(uri))
                    })
                    .into_owned()
            } else if trimmed.is_empty() {
                line.to_owned()
            } else {
                rewrite(trimmed)
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
        + "\n"
}

fn byte_range(range: &HeaderValue, len: u64) -> Option<(u64, u64)> {
    let (unit, value) = range.to_str().ok()?.split_once('=')?;
    if !unit.eq_ignore_ascii_case("bytes") || len == 0 {
        return None;
    }
    let (start, end) = value.split_once('-')?;
    if start.is_empty() {
        let suffix: u64 = end.parse().ok()?;
        return (suffix > 0).then(|| (len.saturating_sub(suffix), len - 1));
    }
    let start: u64 = start.parse().ok()?;
    let end = if end.is_empty() {
        len - 1
    } else {
        end.parse::<u64>().ok()?.min(len - 1)
    };
    (start <= end).then_some((start, end))
}

async fn offline_file(
    State(st): State<Arc<ProxyState>>,
    method: Method,
    request_headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Response {
    let Some(data_dir) = &st.data_dir else {
        return json_error(StatusCode::NOT_FOUND, "Offline storage is unavailable");
    };
    let Some(relpath) = url::form_urlencoded::parse(query.as_deref().unwrap_or("").as_bytes())
        .find_map(|(key, val)| (key == "path").then(|| val.into_owned()))
    else {
        return json_error(StatusCode::BAD_REQUEST, "Missing download path");
    };
    let forbidden = || json_error(StatusCode::FORBIDDEN, "Download type is not allowed");
    if !is_offline_media(Path::new(&relpath)) {
        return forbidden();
    }
    if !valid_download_path(&relpath) {
        return json_error(StatusCode::BAD_REQUEST, "Invalid download path");
    }
    let not_found = || json_error(StatusCode::NOT_FOUND, "Download not found");
    let Ok(data_root) = tokio::fs::canonicalize(data_dir).await else {
        return not_found();
    };
    let root = data_root.join("downloads");
    let Ok(path) = tokio::fs::canonicalize(root.join(&relpath)).await else {
        return not_found();
    };
    let Ok(canonical_relpath) = path.strip_prefix(&root) else {
        return not_found();
    };
    if !is_offline_media(canonical_relpath) {
        return forbidden();
    }
    if !canonical_relpath
        .to_str()
        .is_some_and(|p| valid_download_path(&p.replace('\\', "/")))
    {
        return not_found();
    }
    let Ok(meta) = tokio::fs::metadata(&path).await else {
        return not_found();
    };
    if !meta.is_file() {
        return not_found();
    }
    let Ok(mut file) = tokio::fs::File::open(&path).await else {
        return not_found();
    };
    let lower = relpath.to_ascii_lowercase();
    let hls = lower.ends_with(".m3u8") || lower.ends_with(".m3u");
    let mut headers = HeaderMap::new();
    apply_cors(&mut headers);
    headers.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));

    let (len, mime, playlist) = if hls {
        let mut playlist = String::new();
        if (&mut file)
            .take(MAX_PLAYLIST_BYTES as u64 + 1)
            .read_to_string(&mut playlist)
            .await
            .is_err()
            || playlist.len() > MAX_PLAYLIST_BYTES
        {
            return json_error(StatusCode::BAD_REQUEST, "Invalid downloaded playlist");
        }
        let rewritten = rewrite_offline_playlist(&playlist, &relpath);
        (rewritten.len() as u64, "application/vnd.apple.mpegurl", Some(rewritten))
    } else {
        let mime_url = format!("http://localhost/{}", urlencode(&relpath));
        (
            meta.len(),
            guess_media_type(&mime_url).unwrap_or_else(|| guess_image_type(&mime_url)),
            None,
        )
    };
    headers.insert(header::CONTENT_TYPE, HeaderValue::from_static(mime));

    let range = request_headers.get(header::RANGE);
    let (start, length, status) = match range {
        Some(range) => match byte_range(range, len) {
            Some((start, end)) => {
                headers.insert(
                    header::CONTENT_RANGE,
                    HeaderValue::from_str(&format!("bytes {start}-{end}/{len}")).unwrap(),
                );
                (start, end - start + 1, StatusCode::PARTIAL_CONTENT)
            }
            None => {
                headers.insert(
                    header::CONTENT_RANGE,
                    HeaderValue::from_str(&format!("bytes */{len}")).unwrap(),
                );
                set_length(&mut headers, 0);
                return (StatusCode::RANGE_NOT_SATISFIABLE, headers, Body::empty()).into_response();
            }
        },
        None => (0, len, StatusCode::OK),
    };
    set_length(&mut headers, length);
    let body = if method == Method::HEAD {
        Body::empty()
    } else if let Some(playlist) = playlist {
        Body::from(Bytes::from(playlist).slice(start as usize..(start + length) as usize))
    } else {
        if file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
            return not_found();
        }
        file_body(file, length)
    };
    (status, headers, body).into_response()
}

// ----------------------------------------------------------------------------- /stream

async fn stream(
    State(st): State<Arc<ProxyState>>,
    method: Method,
    req_headers: HeaderMap,
    RawQuery(query): RawQuery,
) -> Response {
    if method == Method::OPTIONS {
        return preflight().await;
    }
    let q = match parse_request(&method, query.as_deref()) {
        Ok(q) => q,
        Err(res) => return res,
    };
    let Ok(target) = Url::parse(&q.target) else {
        return json_error(StatusCode::BAD_REQUEST, "Invalid media URL");
    };
    let permit = match st.guard.acquire(&target, TrafficClass::Media).await {
        Ok(permit) => permit,
        Err(cooldown) => return Reply::cooldown(&cooldown).into_response(),
    };
    let encoded_headers = encode_headers(&q.headers);
    let looks_like_playlist = is_hls_by_url(&q.target);

    let mut headers = upstream_headers(&target, &q.headers, "*/*");
    // Playlists are always fetched whole (they are rewritten); media keeps Range semantics.
    if !looks_like_playlist {
        if let Some(range) = req_headers.get(header::RANGE) {
            headers.insert(header::RANGE, range.clone());
        }
    }
    let upstream_method = if method == Method::HEAD { reqwest::Method::HEAD } else { reqwest::Method::GET };
    let send = st.client.request(upstream_method, &q.target).headers(headers).send();
    let upstream = match tokio::time::timeout(Duration::from_secs(30), send).await {
        Ok(Ok(r)) => r,
        Ok(Err(e)) => return upstream_error(&target, "stream", &e).into_response(),
        Err(_) => {
            let host = target.host_str().unwrap_or_default();
            tracing::warn!(area = "network", event = "proxy.unreachable", url.host = host, url.full = target.as_str(), step = "stream", error = "Upstream request timed out after 30 s", "{host} no respondió");
            return json_error(StatusCode::GATEWAY_TIMEOUT, "Upstream request timed out");
        }
    };
    let status = upstream.status();
    if !status.is_success() {
        return refused(&permit, upstream).await.into_response();
    }
    if let Some(cooldown) = permit.observe(upstream.url(), status.as_u16(), upstream.headers(), &[]) {
        return Reply::cooldown(&cooldown).into_response();
    }

    let final_url = upstream.url().clone();
    let content_type = upstream
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    if matches!(
        mime_of(&content_type).as_str(),
        "text/html" | "application/xhtml+xml" | "image/svg+xml"
            | "application/javascript" | "text/javascript"
    ) {
        const REASON: &str = "Upstream returned an active document instead of media";
        unusable(&final_url, "stream", REASON, serde_json::json!({ "bytes": upstream.content_length(), "contentType": content_type }));
        return json_error(StatusCode::BAD_GATEWAY, REASON);
    }
    let meta_hls = is_hls_by_meta(final_url.as_str(), &content_type)
        || is_hls_by_meta(&q.target, &content_type);

    // Pass-through headers for the non-playlist case.
    let mut out = HeaderMap::new();
    apply_cors(&mut out);
    for name in STREAM_PASSTHROUGH.iter() {
        if let Some(v) = upstream.headers().get(name) {
            out.insert(name.clone(), v.clone());
        }
    }
    if let Some(enc) = upstream.headers().get(header::CONTENT_ENCODING) {
        out.insert(header::CONTENT_ENCODING, enc.clone());
    }
    if !out.contains_key(header::ACCEPT_RANGES)
        && (status == StatusCode::PARTIAL_CONTENT || out.contains_key(header::CONTENT_RANGE))
    {
        out.insert(header::ACCEPT_RANGES, HeaderValue::from_static("bytes"));
    }
    let ct_missing = content_type.is_empty()
        || content_type.starts_with("application/octet-stream")
        || content_type.starts_with("binary/octet-stream");
    if ct_missing {
        if let Some(guess) = guess_media_type(final_url.as_str()).or_else(|| guess_media_type(&q.target)) {
            out.insert(header::CONTENT_TYPE, HeaderValue::from_static(guess));
        }
    }

    if method == Method::HEAD {
        if meta_hls {
            out.remove(header::CONTENT_LENGTH);
            out.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/vnd.apple.mpegurl; charset=utf-8"),
            );
            out.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
        }
        let mut res = Response::new(Body::empty());
        *res.status_mut() = status;
        *res.headers_mut() = out;
        return res;
    }

    // Peek at the first bytes: catches playlists served with misleading URLs / content types.
    let mut body = upstream.bytes_stream();
    let mut head: Vec<Bytes> = Vec::new();
    let mut head_len = 0usize;
    let mut finished = false;
    while head_len < 32 {
        match body.next().await {
            Some(Ok(chunk)) => {
                head_len += chunk.len();
                head.push(chunk);
            }
            Some(Err(e)) => return upstream_error(&final_url, "stream-body", &e).into_response(),
            None => {
                finished = true;
                break;
            }
        }
    }
    let prefix: Vec<u8> = head.iter().flat_map(|b| b.iter().copied()).take(64).collect();
    let sniff_hls = status != StatusCode::PARTIAL_CONTENT && starts_with_extm3u(&prefix);

    if meta_hls || sniff_hls {
        let mut buf = BytesMut::with_capacity(head_len.max(4096));
        for c in head.drain(..) {
            buf.extend_from_slice(&c);
        }
        if !finished {
            while let Some(chunk) = body.next().await {
                match chunk {
                    Ok(c) => {
                        if buf.len() + c.len() > MAX_PLAYLIST_BYTES {
                            unusable(&final_url, "stream", "Playlist too large", serde_json::json!({ "bytes": buf.len() + c.len(), "contentType": content_type }));
                            return json_error(StatusCode::BAD_GATEWAY, "Playlist too large");
                        }
                        buf.extend_from_slice(&c);
                    }
                    Err(e) => return upstream_error(&final_url, "stream-body", &e).into_response(),
                }
            }
        }
        if starts_with_extm3u(&buf) {
            let text = String::from_utf8_lossy(&buf);
            let rewritten = rewrite_m3u8(&text, &final_url, &st.base_url, &encoded_headers);
            let mut h = HeaderMap::new();
            apply_cors(&mut h);
            h.insert(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/vnd.apple.mpegurl; charset=utf-8"),
            );
            h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
            h.insert(header::CONTENT_LENGTH, HeaderValue::from(rewritten.len()));
            let mut res = Response::new(Body::from(rewritten));
            *res.status_mut() = StatusCode::OK;
            *res.headers_mut() = h;
            return res;
        }
        // Mislabelled (e.g. MP4/TS behind a .m3u8 URL): send the bytes as they are.
        out.insert(header::CONTENT_LENGTH, HeaderValue::from(buf.len()));
        out.remove(header::CONTENT_RANGE);
        let mut res = Response::new(Body::from(buf.freeze()));
        *res.status_mut() = StatusCode::OK;
        *res.headers_mut() = out;
        return res;
    }

    let replay = futures_util::stream::iter(head.into_iter().map(Ok::<Bytes, reqwest::Error>));
    // The answer has already begun, so the player only sees the video stop.
    let full = replay.chain(body.inspect_err(move |e| unreachable_site(&final_url, "stream-body", e)));
    let mut res = Response::new(Body::from_stream(full));
    *res.status_mut() = status;
    *res.headers_mut() = out;
    res
}

// ----------------------------------------------------------------------------- /fetch
//
// `POST /fetch` lets code running inside the WebView (the Android extension runtime, portable
// extensions) perform arbitrary HTTP requests without CORS, with exact headers:
//
// ```text
// request  { url, method?: "GET"|"POST"|"HEAD"|"PUT"|"PATCH"|"DELETE", headers?: {…},
//            body?: string, bodyEncoding?: "utf8"|"base64", timeoutMs?: number }
// response { ok, status, statusText, url, headers: {…}, setCookies: […], body,
//            bodyEncoding: "utf8"|"base64" }
// ```
//
// * Redirects are followed (max 10); `url` is the final URL.
// * Caller headers (`User-Agent`, `Referer`, `Cookie`, `Content-Type`, …) are sent verbatim;
//   hop-by-hop / framing headers (`host`, `content-length`, `connection`, …) are dropped.
// * Text bodies are returned as UTF-8 (decoded from the response charset when it is not UTF-8),
//   binary bodies (images, archives, protobuf, non-UTF-8 data) as base64. Bodies above 16 MiB
//   are refused rather than buffered.
// * Multiple values of a response header are joined with `", "`. `set-cookie` cannot be joined
//   (`Expires` has a comma) nor set on a browser `Response`, so it is never in `headers`: each
//   value is an element of `setCookies`.
// * An upstream HTTP error (404, 500, …) is still a successful proxy round-trip: HTTP 200 with
//   `ok: false` and the real `status`. Transport failures answer 502 (504 on timeout) with
//   `status: 0` and an `error` string.
// * A host in cooldown is not contacted. It is reported like an upstream 429 / 503, whose headers have
//   `retry-after` and `x-kaniyomi-cooldown` and whose body is the `[cooldown …]` message. The answer
//   that starts a cooldown gets the same headers and body.
// * Browsers attach `Origin` to every cross-origin POST: only the app's own origins
//   (`tauri://localhost`, `http(s)://tauri.localhost`, loopback hosts — the Vite dev server)
//   plus `KANIYOMI_FETCH_ALLOWED_ORIGINS` (comma separated) are accepted, so a random website
//   open in the user's browser cannot use the local proxy to read intranet pages. Requests
//   without `Origin` (native clients, the Node extension host) are allowed.

/// Upper bound for an upstream body buffered by `/fetch`.
pub const MAX_FETCH_BODY_BYTES: usize = 16 * 1024 * 1024;
/// Upper bound for the JSON request (a 16 MiB body in base64 plus the envelope).
const MAX_FETCH_REQUEST_BYTES: usize = 24 * 1024 * 1024;
const DEFAULT_FETCH_TIMEOUT_MS: u64 = 30_000;
const MIN_FETCH_TIMEOUT_MS: u64 = 1_000;
const MAX_FETCH_TIMEOUT_MS: u64 = 120_000;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FetchRequest {
    url: String,
    #[serde(default)]
    method: Option<String>,
    #[serde(default)]
    headers: Option<serde_json::Map<String, serde_json::Value>>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    body_encoding: Option<String>,
    #[serde(default)]
    timeout_ms: Option<f64>,
    #[serde(default)]
    redirect: Option<String>,
}

/// `true` for origins of the app itself (Tauri on Linux/macOS/Windows/Android, Vite dev server)
/// and for anything listed in `KANIYOMI_FETCH_ALLOWED_ORIGINS`.
pub fn origin_is_trusted(origin: &str) -> bool {
    let origin = origin.trim().trim_end_matches('/');
    if origin.is_empty() {
        return false;
    }
    if let Ok(extra) = std::env::var("KANIYOMI_FETCH_ALLOWED_ORIGINS") {
        if extra
            .split(',')
            .map(|o| o.trim().trim_end_matches('/'))
            .any(|o| !o.is_empty() && o.eq_ignore_ascii_case(origin))
        {
            return true;
        }
    }
    let Ok(u) = Url::parse(origin) else {
        return false;
    };
    let local_host = match u.host() {
        Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost") || d.eq_ignore_ascii_case("tauri.localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    };
    match u.scheme() {
        "http" | "https" => local_host,
        "tauri" => u.host_str() == Some("localhost"),
        _ => false,
    }
}

fn apply_fetch_cors(h: &mut HeaderMap) {
    apply_cors(h);
    h.insert(header::ACCESS_CONTROL_ALLOW_METHODS, HeaderValue::from_static("POST, OPTIONS"));
    h.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Content-Type, Accept, Origin, Authorization"),
    );
}

fn fetch_json(status: StatusCode, body: serde_json::Value) -> Response {
    let mut res = json_response(status, body);
    apply_fetch_cors(res.headers_mut());
    res
}

/// Transport-level failure (no upstream response at all).
fn fetch_failure(status: StatusCode, url: &str, msg: &str) -> Response {
    fetch_json(
        status,
        serde_json::json!({
            "ok": false,
            "status": 0,
            "statusText": "",
            "url": url,
            "headers": {},
            "setCookies": [],
            "body": "",
            "bodyEncoding": "utf8",
            "error": msg,
        }),
    )
}

fn fetch_cooldown(
    url: &str,
    status: u16,
    mut headers: BTreeMap<String, String>,
    set_cookies: Vec<String>,
    cooldown: &Cooldown,
) -> Response {
    headers.remove("content-length");
    headers.remove("content-encoding");
    headers.insert("content-type".into(), "text/plain; charset=utf-8".into());
    headers.insert("retry-after".into(), cooldown.retry_after_secs().to_string());
    headers.insert(COOLDOWN_HEADER.as_str().into(), cooldown.header_value());
    let reason = StatusCode::from_u16(status).ok().and_then(|s| s.canonical_reason());
    let mut res = fetch_json(
        StatusCode::OK,
        serde_json::json!({
            "ok": false,
            "status": status,
            "statusText": reason.unwrap_or(""),
            "url": url,
            "headers": headers,
            "setCookies": set_cookies,
            "body": cooldown.to_string(),
            "bodyEncoding": "utf8",
            "error": cooldown.to_string(),
        }),
    );
    apply_cooldown(res.headers_mut(), cooldown);
    res
}

fn fetch_preflight() -> Response {
    let mut res = StatusCode::NO_CONTENT.into_response();
    apply_fetch_cors(res.headers_mut());
    res.headers_mut()
        .insert(header::ACCESS_CONTROL_MAX_AGE, HeaderValue::from_static("86400"));
    res
}

fn mime_of(content_type: &str) -> String {
    content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

fn charset_of(content_type: &str) -> Option<String> {
    content_type.split(';').skip(1).find_map(|p| {
        let (k, v) = p.split_once('=')?;
        k.trim()
            .eq_ignore_ascii_case("charset")
            .then(|| v.trim().trim_matches('"').to_string())
    })
}

fn is_binary_mime(mime: &str) -> bool {
    ["image/", "video/", "audio/", "font/"]
        .iter()
        .any(|p| mime.starts_with(p))
        || matches!(
            mime,
            "application/octet-stream"
                | "binary/octet-stream"
                | "application/pdf"
                | "application/zip"
                | "application/gzip"
                | "application/x-gzip"
                | "application/x-tar"
                | "application/x-7z-compressed"
                | "application/x-rar-compressed"
                | "application/wasm"
                | "application/protobuf"
                | "application/x-protobuf"
                | "application/vnd.android.package-archive"
                | "application/vnd.google.protobuf"
        )
}

/// Chooses how `/fetch` returns a body: UTF-8 text when it is text, base64 otherwise.
pub fn encode_fetch_body(bytes: &[u8], content_type: &str) -> (String, &'static str) {
    let b64 = || base64::engine::general_purpose::STANDARD.encode(bytes);
    if is_binary_mime(&mime_of(content_type)) {
        return (b64(), "base64");
    }
    if let Some(label) = charset_of(content_type) {
        if let Some(enc) = encoding_rs::Encoding::for_label(label.as_bytes()) {
            if enc != encoding_rs::UTF_8 {
                let (text, _, had_errors) = enc.decode(bytes);
                if !had_errors {
                    return (text.into_owned(), "utf8");
                }
            }
        }
    }
    match std::str::from_utf8(bytes) {
        Ok(text) => (text.to_string(), "utf8"),
        Err(_) => (b64(), "base64"),
    }
}

fn fetch_request_headers(raw: Option<serde_json::Map<String, serde_json::Value>>) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for (k, v) in raw.unwrap_or_default() {
        let value = match v {
            serde_json::Value::Null => continue,
            serde_json::Value::String(s) => s,
            other => other.to_string(),
        };
        if HeaderName::from_bytes(k.as_bytes()).is_err() || HeaderValue::from_bytes(value.as_bytes()).is_err() {
            continue;
        }
        out.insert(k, value);
    }
    out
}

/// The `headers` and `setCookies` of a `/fetch` response.
fn response_headers(h: &reqwest::header::HeaderMap) -> (BTreeMap<String, String>, Vec<String>) {
    let mut headers: BTreeMap<String, String> = BTreeMap::new();
    let mut set_cookies = Vec::new();
    for (name, value) in h.iter() {
        let v = String::from_utf8_lossy(value.as_bytes()).into_owned();
        if name == header::SET_COOKIE {
            set_cookies.push(v);
            continue;
        }
        headers
            .entry(name.as_str().to_ascii_lowercase())
            .and_modify(|cur| {
                cur.push_str(", ");
                cur.push_str(&v);
            })
            .or_insert(v);
    }
    (headers, set_cookies)
}

async fn fetch(
    State(st): State<Arc<ProxyState>>,
    method: Method,
    req_headers: HeaderMap,
    body: Bytes,
) -> Response {
    let origin_ok = match req_headers.get(header::ORIGIN) {
        None => true,
        Some(v) => v.to_str().map(origin_is_trusted).unwrap_or(false),
    };
    if !origin_ok {
        return fetch_failure(StatusCode::FORBIDDEN, "", "Origin not allowed to use the Kaniyomi fetch proxy");
    }
    if method == Method::OPTIONS {
        return fetch_preflight();
    }
    if method != Method::POST {
        return fetch_failure(StatusCode::METHOD_NOT_ALLOWED, "", "Use POST /fetch with a JSON body");
    }
    let req: FetchRequest = match serde_json::from_slice(&body) {
        Ok(r) => r,
        Err(e) => return fetch_failure(StatusCode::BAD_REQUEST, "", &format!("Invalid JSON body: {e}")),
    };
    let target = req.url.trim().to_string();
    if !is_http_url(&target) {
        return fetch_failure(StatusCode::BAD_REQUEST, &target, "\"url\" must be an absolute http(s) URL");
    }
    let upstream_method = match req.method.as_deref().map(str::trim).filter(|m| !m.is_empty()) {
        None => reqwest::Method::GET,
        Some(m) => match m.to_ascii_uppercase().as_str() {
            "GET" => reqwest::Method::GET,
            "POST" => reqwest::Method::POST,
            "HEAD" => reqwest::Method::HEAD,
            "PUT" => reqwest::Method::PUT,
            "PATCH" => reqwest::Method::PATCH,
            "DELETE" => reqwest::Method::DELETE,
            other => {
                return fetch_failure(StatusCode::BAD_REQUEST, &target, &format!("Unsupported method \"{other}\""))
            }
        },
    };
    let custom = fetch_request_headers(req.headers);
    let accept = custom
        .iter()
        .find(|(k, _)| k.eq_ignore_ascii_case("accept"))
        .map(|(_, v)| v.clone())
        .unwrap_or_else(|| "*/*".into());
    let Ok(target_url) = Url::parse(&target) else {
        return fetch_failure(StatusCode::BAD_REQUEST, &target, "Invalid URL");
    };
    // Extensions choose the URL, the method and the body, so the token of a bridge is never added here.
    let headers = upstream_headers(&target_url, &custom, &accept);
    let payload: Option<Vec<u8>> = match req.body {
        Some(b) if upstream_method != reqwest::Method::GET && upstream_method != reqwest::Method::HEAD => {
            match req.body_encoding.as_deref().map(str::to_ascii_lowercase).as_deref() {
                Some("base64") => match base64::engine::general_purpose::STANDARD.decode(b.trim().as_bytes()) {
                    Ok(bytes) => Some(bytes),
                    Err(e) => {
                        return fetch_failure(StatusCode::BAD_REQUEST, &target, &format!("Invalid base64 body: {e}"))
                    }
                },
                _ => Some(b.into_bytes()),
            }
        }
        _ => None,
    };
    let timeout_ms = req
        .timeout_ms
        .filter(|t| t.is_finite() && *t > 0.0)
        .map(|t| t as u64)
        .unwrap_or(DEFAULT_FETCH_TIMEOUT_MS)
        .clamp(MIN_FETCH_TIMEOUT_MS, MAX_FETCH_TIMEOUT_MS);

    let is_head = upstream_method == reqwest::Method::HEAD;
    let redirect_mode = req
        .redirect
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("follow")
        .to_ascii_lowercase();
    let http_client = match redirect_mode.as_str() {
        "follow" => &st.client,
        "manual" | "error" => &st.client_no_redirect,
        other => {
            return fetch_failure(
                StatusCode::BAD_REQUEST,
                &target,
                &format!("Unsupported redirect mode \"{other}\""),
            )
        }
    };
    let ranged = headers.contains_key(header::RANGE);
    let mut builder = http_client.request(upstream_method, &target).headers(headers);
    if let Some(p) = payload {
        builder = builder.body(p);
    }
    // Extensions also check playlists and videos, where a 403 is an expired link and not a block.
    let class = if ranged || is_hls_by_url(&target) || guess_media_type(&target).is_some() {
        TrafficClass::Media
    } else {
        TrafficClass::Document
    };
    let permit = match st.guard.acquire(&target_url, class).await {
        Ok(permit) => permit,
        Err(cooldown) => return fetch_cooldown(&target, cooldown.proxy_status(), BTreeMap::new(), vec![], &cooldown),
    };
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
    let timed_out = || (StatusCode::GATEWAY_TIMEOUT, format!("Upstream request timed out after {timeout_ms} ms"));
    let sent = match tokio::time::timeout_at(deadline, builder.send()).await {
        Ok(sent) => sent.map_err(|e| (upstream_status(&e), format!("Upstream request failed: {e}"))),
        Err(_) => Err(timed_out()),
    };
    let mut upstream = match sent {
        Ok(upstream) => upstream,
        Err((code, msg)) => return fetch_failure(code, &target, &msg),
    };
    let status = upstream.status();
    let mut failure = None;
    // How much of the body to read. An answer that will be refused still has to be recognised.
    let mut limit = if is_head { 0 } else { MAX_FETCH_BODY_BYTES };
    if redirect_mode == "error" && status.is_redirection() {
        failure = Some((StatusCode::BAD_GATEWAY, format!("Upstream redirected ({status}) with redirect=\"error\"")));
        limit = 0;
    } else if upstream.content_length().is_some_and(|len| len > limit as u64) && !is_head {
        failure = Some((StatusCode::BAD_GATEWAY, too_large_message()));
        limit = if status.is_success() { 0 } else { host_guard::BODY_PREFIX };
    }
    let mut buf = BytesMut::new();
    if limit > 0 {
        loop {
            let error = match tokio::time::timeout_at(deadline, upstream.chunk()).await {
                Ok(Ok(Some(chunk))) if buf.len() + chunk.len() <= limit => {
                    buf.extend_from_slice(&chunk);
                    continue;
                }
                Ok(Ok(Some(chunk))) => {
                    buf.extend_from_slice(&chunk[..limit - buf.len()]);
                    (StatusCode::BAD_GATEWAY, too_large_message())
                }
                Ok(Ok(None)) => break,
                Ok(Err(e)) => (upstream_status(&e), format!("Upstream body failed: {e}")),
                Err(_) => timed_out(),
            };
            failure.get_or_insert(error);
            break;
        }
    }
    // Also when the body failed: a 429 counts all the same.
    let cooldown = permit.observe(upstream.url(), status.as_u16(), upstream.headers(), &buf);
    let final_url = upstream.url().to_string();
    let (resp_headers, set_cookies) = response_headers(upstream.headers());
    if let Some(cooldown) = cooldown {
        // A redirect that was not followed means nothing to whoever asked to follow them.
        let code = if status.is_client_error() || status.is_server_error() || redirect_mode == "manual" {
            status.as_u16()
        } else {
            cooldown.proxy_status()
        };
        return fetch_cooldown(&final_url, code, resp_headers, set_cookies, &cooldown);
    }
    if let Some((code, msg)) = failure {
        return fetch_failure(code, &target, &msg);
    }
    let content_type = upstream.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("");
    let (body, encoding) = encode_fetch_body(&buf, content_type);
    fetch_json(
        StatusCode::OK,
        serde_json::json!({
            "ok": status.is_success(),
            "status": status.as_u16(),
            "statusText": status.canonical_reason().unwrap_or(""),
            "url": final_url,
            "headers": resp_headers,
            "setCookies": set_cookies,
            "body": body,
            "bodyEncoding": encoding,
        }),
    )
}

fn upstream_status(err: &reqwest::Error) -> StatusCode {
    if err.is_timeout() {
        StatusCode::GATEWAY_TIMEOUT
    } else {
        StatusCode::BAD_GATEWAY
    }
}

fn too_large_message() -> String {
    format!("Upstream response exceeds the {} MiB /fetch limit", MAX_FETCH_BODY_BYTES / (1024 * 1024))
}

// ----------------------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::get;

    #[test]
    fn xor_repeats_and_rejects_invalid_keys_without_mutation() {
        let mut bytes = [0, 1, 2, 3, 4];
        for invalid in ["", "1", "gg", "é"] {
            assert!(xor_decode_bytes(&mut bytes, invalid).is_err());
            assert_eq!(bytes, [0, 1, 2, 3, 4]);
        }
        xor_decode_bytes(&mut bytes, "fF01").unwrap();
        assert_eq!(bytes, [255, 0, 253, 2, 251]);
        xor_decode_bytes(&mut bytes, "ff01").unwrap();
        assert_eq!(bytes, [0, 1, 2, 3, 4]);
    }

    #[test]
    fn apk_image_access_requires_the_app_capability_and_an_image_request() {
        let mut headers = HeaderMap::new();
        let base = "http://127.0.0.1:1234";
        headers.insert(header::HOST, HeaderValue::from_static("127.0.0.1:1234"));
        assert!(apk_image_access(&headers, base, "secret", "secret"));
        assert!(!apk_image_access(&headers, base, "wrong", "secret"));
        headers.insert(header::ORIGIN, HeaderValue::from_static("https://outside.example"));
        assert!(!apk_image_access(&headers, base, "secret", "secret"));
        headers.insert(header::ORIGIN, HeaderValue::from_static("https://tauri.localhost"));
        headers.insert("sec-fetch-dest", HeaderValue::from_static("document"));
        assert!(!apk_image_access(&headers, base, "secret", "secret"));
        headers.insert("sec-fetch-dest", HeaderValue::from_static("image"));
        assert!(apk_image_access(&headers, base, "secret", "secret"));
        headers.insert(header::HOST, HeaderValue::from_static("rebinding.example"));
        assert!(!apk_image_access(&headers, base, "secret", "secret"));
    }

    #[tokio::test]
    async fn image_cache_serves_decrypted_bytes_and_isolates_headers() {
        let requests = Arc::new(AtomicU64::new(0));
        let cdn = Router::new()
            .route(
                "/page.webp",
                get({
                    let requests = requests.clone();
                    move |headers: HeaderMap| async move {
                        assert!(!headers.contains_key("x-kaniyomi-xor-key"));
                        requests.fetch_add(1, Ordering::Relaxed);
                        let mut bytes = b"RIFF..........WEBP".to_vec();
                        xor_decode_bytes(&mut bytes, "f0f1").unwrap();
                        ([(header::CONTENT_TYPE, "image/webp")], bytes)
                    }
                }),
            )
            .route(
                "/fake.webp",
                get(|| async {
                    (
                        [(header::CONTENT_TYPE, "application/octet-stream")],
                        b"<!DOCTYPE html>".as_slice(),
                    )
                }),
            )
            .route(
                "/encoded.webp",
                get(|| async {
                    let mut gzip = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
                    std::io::Write::write_all(&mut gzip, b"<!DOCTYPE html>").unwrap();
                    (
                        [(header::CONTENT_TYPE, "application/octet-stream"), (header::CONTENT_ENCODING, "gzip")],
                        gzip.finish().unwrap(),
                    )
                }),
            );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, cdn).await.unwrap() });

        let dir = tempfile::tempdir().unwrap();
        let proxy = start_with_data_dir(0, Some(dir.path().into()), HostGuard::new(None)).await.unwrap();
        let client = reqwest::Client::new();
        let image_url =
            |headers: &str| build_proxy_url(&proxy.base_url, "image", &format!("http://{addr}/page.webp"), headers);
        let first = client
            .get(image_url(&hdrs(&[("X-Kaniyomi-Xor-Key", "f0f1")])))
            .send()
            .await
            .unwrap();
        assert_eq!(first.bytes().await.unwrap().as_ref(), b"RIFF..........WEBP");
        let cached = client
            .get(image_url(&hdrs(&[("x-kaniyomi-xor-key", "f0f1")])))
            .send()
            .await
            .unwrap();
        assert_eq!(cached.headers()["x-kaniyomi-cache"], "HIT");
        assert_eq!(cached.headers()[header::CONTENT_TYPE], "image/webp");
        assert_eq!(cached.bytes().await.unwrap().as_ref(), b"RIFF..........WEBP");
        assert_eq!(requests.load(Ordering::Relaxed), 1);

        for bad_key in ["", "f", "g0"] {
            let response = client
                .get(image_url(&hdrs(&[("X-Kaniyomi-Xor-Key", bad_key)])))
                .send()
                .await
                .unwrap();
            assert_eq!(response.status(), StatusCode::BAD_REQUEST);
        }
        assert_eq!(requests.load(Ordering::Relaxed), 1);

        let other = client
            .get(image_url(&hdrs(&[("X-Kaniyomi-Xor-Key", "0000")])))
            .send()
            .await
            .unwrap();
        assert_ne!(other.bytes().await.unwrap().as_ref(), b"RIFF..........WEBP");
        assert_eq!(requests.load(Ordering::Relaxed), 2);
        let uncached = start(0).await.unwrap();
        for base in [&proxy.base_url, &uncached.base_url] {
            for path in ["fake.webp", "encoded.webp"] {
                let response = client
                    .get(build_proxy_url(base, "image", &format!("http://{addr}/{path}"), ""))
                    .send()
                    .await
                    .unwrap();
                assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
                assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
            }
        }
        let files: Vec<_> = std::fs::read_dir(dir.path().join("cache"))
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect();
        assert_eq!(files.len(), 2);
        for path in files {
            assert_eq!(path.extension().unwrap(), "cache");
            let contents = std::fs::read(path).unwrap();
            assert_eq!(u32::from_be_bytes(contents[..4].try_into().unwrap()), 10);
            assert_eq!(&contents[4..14], b"image/webp");
            assert_eq!(contents.len(), 14 + b"RIFF..........WEBP".len());
        }
    }

    /// Serves `cdn` as `cdn.test`, because local addresses are never limited. Returns its base URL, the
    /// proxy's and the guard.
    async fn guarded_proxy(cdn: Router, dir: Option<PathBuf>) -> (String, String, Arc<HostGuard>) {
        let serve = |app: Router| async move {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            addr
        };
        let cdn = serve(cdn).await;
        let guard = HostGuard::new(None);
        let client = |policy| reqwest::Client::builder().resolve("cdn.test", cdn).redirect(policy).build().unwrap();
        let following = client(host_guard::redirect_policy(guard.clone()));
        let mut state = ProxyState::new(following, "http://127.0.0.1".into(), dir, guard.clone());
        state.client_no_redirect = client(reqwest::redirect::Policy::none());
        let proxy = serve(router(Arc::new(state))).await;
        (format!("http://cdn.test:{}", cdn.port()), format!("http://{proxy}"), guard)
    }

    #[tokio::test]
    async fn images_share_downloads_and_a_site_gets_five_at_once() {
        let (requests, active, most) = <(Arc<AtomicU64>, Arc<AtomicU64>, Arc<AtomicU64>)>::default();
        let cdn = Router::new().route(
            "/{name}",
            get({
                let (requests, most) = (requests.clone(), most.clone());
                move || async move {
                    requests.fetch_add(1, Ordering::SeqCst);
                    most.fetch_max(active.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(150)).await;
                    active.fetch_sub(1, Ordering::SeqCst);
                    ([(header::CONTENT_TYPE, "image/png")], "png")
                }
            }),
        );
        let (cdn, proxy, _) = guarded_proxy(cdn, None).await;
        let client = reqwest::Client::new();
        let get_image = |name: String| {
            let request = client.get(build_proxy_url(&proxy, "image", &format!("{cdn}/{name}"), ""));
            async move { request.send().await.unwrap().text().await.unwrap() }
        };
        let same = futures_util::future::join_all((0..50).map(|_| get_image("cover.png".into()))).await;
        assert!(same.iter().all(|body| body == "png"));
        assert_eq!(requests.load(Ordering::SeqCst), 1);

        futures_util::future::join_all((0..15).map(|n| get_image(format!("{n}.png")))).await;
        assert_eq!(requests.load(Ordering::SeqCst), 16);
        assert_eq!(most.load(Ordering::SeqCst), 5);
    }

    #[tokio::test]
    async fn an_abandoned_image_does_not_block_the_next_request() {
        let requests = Arc::new(AtomicU64::new(0));
        let seen = requests.clone();
        let cdn = Router::new().route(
            "/a.png",
            get(move || async move {
                if seen.fetch_add(1, Ordering::SeqCst) == 0 {
                    std::future::pending::<()>().await;
                }
                ([(header::CONTENT_TYPE, "image/png")], "png")
            }),
        );
        let (cdn, proxy, _) = guarded_proxy(cdn, None).await;
        let url = build_proxy_url(&proxy, "image", &format!("{cdn}/a.png"), "");
        let client = reqwest::Client::new();
        assert!(client.get(&url).timeout(Duration::from_millis(200)).send().await.is_err());
        // The server notices the closed connection a moment later.
        tokio::time::sleep(Duration::from_millis(100)).await;
        let response = client.get(&url).timeout(Duration::from_secs(5)).send().await.unwrap();
        assert_eq!(response.text().await.unwrap(), "png");
    }

    #[tokio::test]
    async fn missing_images_and_cooldowns_are_not_asked_for_again() {
        let requests = Arc::new(AtomicU64::new(0));
        let seen = requests.clone();
        let cdn = Router::new()
            .route("/ok.png", get(|| async { ([(header::CONTENT_TYPE, "image/png")], "png") }))
            .route("/hotlink.png", get(|| async { StatusCode::FORBIDDEN }))
            .route("/expired.m3u8", get(|| async { (StatusCode::FORBIDDEN, [(header::SERVER, "cloudflare")]) }))
            .route(
                "/limited.png",
                get(|| async { (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "120")]) }),
            )
            .layer(axum::middleware::from_fn(move |request: axum::extract::Request, next: axum::middleware::Next| {
                seen.fetch_add(1, Ordering::SeqCst);
                next.run(request)
            }));
        let dir = tempfile::tempdir().unwrap();
        let (cdn, proxy, guard) = guarded_proxy(cdn, Some(dir.path().into())).await;
        let client = reqwest::Client::new();
        let ask = |kind: &str, name: &str| {
            client.get(build_proxy_url(&proxy, kind, &format!("{cdn}/{name}"), "")).send()
        };
        let count = || requests.load(Ordering::SeqCst);

        for _ in 0..3 {
            assert_eq!(ask("image", "gone.png").await.unwrap().status(), 404);
        }
        assert_eq!(count(), 1);
        assert_eq!(ask("image", "ok.png").await.unwrap().status(), 200);
        for _ in 0..4 {
            assert!(!ask("image", "hotlink.png").await.unwrap().status().is_success());
            let playlist = serde_json::json!({ "url": format!("{cdn}/expired.m3u8") });
            assert_eq!(post_fetch(&client, &proxy, playlist).await.1["status"], 403);
        }
        assert!(guard.cooldowns().is_empty());

        let before = count();
        for (kind, name) in [("image", "limited.png"), ("image", "other.png"), ("stream", "video.mp4")] {
            let response = ask(kind, name).await.unwrap();
            assert_eq!(response.status(), 429, "{name}");
            let wait: i64 = response.headers()[header::RETRY_AFTER].to_str().unwrap().parse().unwrap();
            assert!((110..=120).contains(&wait), "{wait}");
            let mark = response.headers()["x-kaniyomi-cooldown"].to_str().unwrap().to_owned();
            assert_eq!(mark, guard.cooldowns()[0].header_value());
            assert!(mark.ends_with(";rate_limited"));
        }
        assert_eq!(count(), before + 1);
        // What is on disk does not need the site.
        let cached = ask("image", "ok.png").await.unwrap();
        assert_eq!((cached.status().as_u16(), &cached.headers()["x-kaniyomi-cache"]), (200, &"HIT".parse().unwrap()));

        let (status, envelope) = post_fetch(&client, &proxy, serde_json::json!({ "url": format!("{cdn}/api") })).await;
        assert_eq!((status, envelope["status"].as_u64()), (200, Some(429)));
        assert_eq!(envelope["ok"], false);
        assert_eq!(envelope["headers"]["x-kaniyomi-cooldown"], guard.cooldowns()[0].header_value());
        assert!(envelope["body"].as_str().unwrap().starts_with("[cooldown host=cdn.test:"), "{envelope}");
        assert_eq!(count(), before + 1);
    }

    #[tokio::test]
    async fn fetch_learns_from_answers_whose_body_fails() {
        let limited = |body: Body| (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "120")], body);
        let first = || futures_util::stream::iter([Ok::<_, std::io::Error>(Bytes::from_static(b"slow down"))]);
        let cdn = Router::new()
            .route("/stalled", get(move || async move {
                limited(Body::from_stream(first().chain(futures_util::stream::pending())))
            }))
            .route("/broken", get(move || async move {
                let cut = futures_util::stream::once(async {
                    // Late enough for the headers to leave first.
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    Err(std::io::Error::other("cut"))
                });
                limited(Body::from_stream(first().chain(cut)))
            }))
            .route("/huge", get(move || async move { limited(Body::from(vec![b'x'; MAX_FETCH_BODY_BYTES + 1])) }))
            .route("/gate", get(|| async { (StatusCode::FOUND, [(header::LOCATION, "/edge/challenge")]) }));
        let (cdn, proxy, guard) = guarded_proxy(cdn, None).await;
        let client = reqwest::Client::new();
        for path in ["stalled", "broken", "huge", "gate"] {
            let ask = serde_json::json!({
                "url": format!("{cdn}/{path}"),
                "timeoutMs": 1000,
                "redirect": if path == "gate" { "error" } else { "follow" },
            });
            let (_, envelope) = post_fetch(&client, &proxy, ask).await;
            assert!(envelope["body"].as_str().unwrap().starts_with("[cooldown host=cdn.test:"), "{path}: {envelope}");
            assert_eq!(guard.cooldowns().len(), 1, "{path}");
            guard.clear(None, host_guard::ClearMode::Reset);
        }
    }

    #[tokio::test]
    async fn anti_bot_redirects_are_not_followed() {
        let challenged = Arc::new(AtomicU64::new(0));
        let seen = challenged.clone();
        let cdn = Router::new()
            .route("/manga", get(|| async { (StatusCode::FOUND, [(header::LOCATION, "/edge/challenge?to=/manga")]) }))
            .route(
                "/edge/challenge",
                get(move || async move {
                    seen.fetch_add(1, Ordering::SeqCst);
                    "verify"
                }),
            );
        let (cdn, proxy, guard) = guarded_proxy(cdn, None).await;
        let client = reqwest::Client::new();
        let (_, envelope) = post_fetch(&client, &proxy, serde_json::json!({ "url": format!("{cdn}/manga") })).await;
        assert!(envelope["body"].as_str().unwrap().contains("reason=challenge]"), "{envelope}");
        assert_eq!(guard.cooldowns().len(), 1);
        assert_eq!(challenged.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn a_user_agent_is_always_sent() {
        let ua = |target: &str, custom: &[(&str, &str)]| {
            let custom = custom.iter().map(|(name, value)| (name.to_string(), value.to_string())).collect();
            upstream_headers(&Url::parse(target).unwrap(), &custom, "*/*")[header::USER_AGENT].clone()
        };
        assert_eq!(ua("https://site.test/a", &[]), DEFAULT_UA);
        assert_eq!(ua("https://site.test/a", &[("User-Agent", "  ")]), DEFAULT_UA);
        assert_eq!(ua("https://site.test/a", &[("user-agent", "Mine/1")]), "Mine/1");
        assert_eq!(ua("https://uploads.mangadex.org/covers/a.jpg", &[]), MANGADEX_UA);
    }

    #[tokio::test]
    async fn only_the_images_of_suwayomi_get_the_bridge_token() {
        let _lock = crate::suwayomi::BRIDGE_TEST_LOCK.lock().await;
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        let log = seen.clone();
        let server = Router::new().fallback(move |headers: HeaderMap| async move {
            let auth = headers.get(header::AUTHORIZATION).map(|value| value.to_str().unwrap().to_owned());
            log.lock().unwrap().push(auth);
            ([(header::CONTENT_TYPE, "image/png")], "\u{89}PNG")
        });
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, server).await.unwrap() });
        let sign_in = |manga: &str, anime: &str| {
            crate::suwayomi::set_bridge_auth(&format!("{origin}/suwayomi"), manga);
            crate::aniyomi::set_bridge_auth(&format!("{origin}/aniyomi"), anime);
        };
        sign_in("manga", "anime");

        let proxy = start(0).await.unwrap();
        let client = reqwest::Client::new();
        let seen = || std::mem::take(&mut *seen.lock().unwrap());
        let image = |path: &str| client.get(build_proxy_url(&proxy.base_url, "image", &format!("{origin}{path}"), "")).send();
        let images = [
            "/suwayomi/api/v1/manga/7/thumbnail",
            "/suwayomi/api/v1/manga/7/thumbnail?fetchedAt=1",
            "/suwayomi/api/v1/manga/7/chapter/12/page/0",
            "/suwayomi/api/v1/extension/icon/tachiyomi-en.foo-v1.4.2.apk",
        ];
        let others = [
            "/suwayomi/api/v1/extension/install/a.b",
            "/suwayomi/api/v1/extension/update/a.b",
            "/suwayomi/api/v1/extension/uninstall/a.b",
            "/suwayomi/api/v1/extension/icon/../uninstall/a.b",
            "/suwayomi/api/v1/extension/icon/%2e%2e/uninstall/a.b",
            "/suwayomi/api/v1/extension/icon/..%2Funinstall%2Fa.b",
            "/suwayomi/api/v1/extension/icon/%252e%252e%252funinstall%252fa.b",
            "/suwayomi/api/v1/extension/icon/..%5Cuninstall",
            "/suwayomi/api/v1/extension/icon/a/b",
            "/suwayomi/api/v1/extension/icon/",
            "/suwayomi/api/v1/manga/7",
            "/suwayomi/api/v1/manga/x/thumbnail",
            "/suwayomi/api/v1/manga//thumbnail",
            "/suwayomi/api/v1/manga/7/thumbnail/",
            "/suwayomi/api/v1/manga/7/chapter/12/page/0/x",
            "/suwayomi/api/graphql?query=mutation",
            "/suwayomi-evil/api/v1/manga/7/thumbnail",
            "/api/v1/manga/7/thumbnail",
            "/aniyomi/api/health",
            "/aniyomi/api/v1/manga/7/thumbnail",
        ];
        for path in images {
            assert!(image(path).await.unwrap().status().is_success(), "{path}");
            assert_eq!(seen(), [Some("Bearer manga".to_owned())], "{path}");
        }
        for path in others {
            assert!(image(path).await.unwrap().status().is_success(), "{path}");
            assert_eq!(seen(), [None], "{path}");
        }

        // Extensions choose what `/fetch` and `/stream` ask for: not even an image gets the token there.
        for path in images.into_iter().chain(others) {
            let target = format!("{origin}{path}");
            let stream = client.get(build_proxy_url(&proxy.base_url, "stream", &target, ""));
            assert!(stream.send().await.unwrap().status().is_success(), "stream {path}");
            for method in ["GET", "POST"] {
                let ask = serde_json::json!({ "url": target, "method": method });
                let (status, envelope) = post_fetch(&client, &proxy.base_url, ask).await;
                assert!(status == 200 && envelope["ok"] == true, "fetch {method} {path}: {envelope}");
            }
            assert_eq!(seen(), [None, None, None], "{path}");
        }
        // What the caller sends itself is kept.
        let own = serde_json::json!({ "url": format!("{origin}/suwayomi/api/graphql"), "headers": { "Authorization": "Bearer own" } });
        post_fetch(&client, &proxy.base_url, own).await;
        assert_eq!(seen(), [Some("Bearer own".to_owned())]);

        // Signed out, a Kaniyomi server would refuse it; a server of the user may not need a token.
        sign_in("", "");
        assert_eq!(image(images[0]).await.unwrap().status(), StatusCode::UNAUTHORIZED);
        assert_eq!(seen(), []);
        crate::suwayomi::set_bridge_auth(&origin, "");
        assert!(image("/api/v1/manga/8/thumbnail").await.unwrap().status().is_success());
        assert_eq!(seen(), [None]);
        crate::suwayomi::set_bridge_auth("", "");
        crate::aniyomi::set_bridge_auth("", "");
    }

    #[tokio::test]
    async fn answers_that_cannot_be_shown_say_why_in_the_log() {
        let _log = crate::diagnostics::capture::start();
        let page = |kind: &'static str, encoding: &'static str| get(move || async move { ([(header::CONTENT_TYPE, kind), (header::CONTENT_ENCODING, encoding)], "<!DOCTYPE html>") });
        let cut = || async {
            // Promises more than it sends.
            let body = futures_util::stream::iter([Ok(Bytes::from(vec![1u8; 100])), Err(std::io::Error::other("cut"))]).then(|chunk| async move {
                if chunk.is_err() {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                chunk
            });
            ([(header::CONTENT_TYPE, "video/mp4")], Body::from_stream(body))
        };
        let cdn = Router::new()
            .route("/page.webp", page("text/html", "identity"))
            .route("/fake.webp", page("image/webp", "identity"))
            .route("/gzip.webp", page("image/webp", "gzip"))
            .route("/cut.webp", get(cut))
            .route("/video", page("text/html", "identity"))
            .route("/cut.mp4", get(cut))
            .route("/list.m3u8", get(|| async { vec![b'#'; MAX_PLAYLIST_BYTES + 1] }));
        let (cdn, proxy, _guard) = guarded_proxy(cdn, None).await;
        let client = reqwest::Client::new();
        for (kind, path) in [("image", "page.webp?token=abcdef123456"), ("image", "fake.webp"), ("image", "gzip.webp"), ("image", "cut.webp"), ("stream", "video"), ("stream", "cut.mp4"), ("stream", "list.m3u8")] {
            let response = client.get(build_proxy_url(&proxy, kind, &format!("{cdn}/{path}"), "")).send().await.unwrap();
            let _ = response.bytes().await;
        }
        use crate::diagnostics::capture;
        let unusable = capture::of("proxy.unusable");
        let got: Vec<_> = unusable.iter().map(|e| (e.context["step"].as_str().unwrap(), e.context["reason"].as_str().unwrap())).collect();
        assert_eq!(
            got,
            [
                ("image", "Upstream returned HTML instead of an image"),
                ("image", "Upstream returned HTML instead of an image"),
                ("image", "Upstream returned an unsupported image encoding"),
                ("stream", "Upstream returned an active document instead of media"),
                ("stream", "Playlist too large"),
            ]
        );
        for entry in &unusable {
            assert_eq!(entry.level, crate::diagnostics::store::Level::Warn, "shown at Normal");
            assert_eq!(entry.context["url.host"], "cdn.test");
            assert_eq!(entry.error.as_ref().unwrap().kind, "media.invalid");
        }
        assert_eq!(unusable[0].context["stats"]["contentType"], "text/html");
        assert!(!format!("{unusable:?}").contains("abcdef123456"));
        let cuts = capture::of("proxy.unreachable");
        assert_eq!(cuts.iter().map(|e| (e.context["step"].as_str().unwrap(), e.context["url.host"].as_str().unwrap())).collect::<Vec<_>>(), [("image-body", "cdn.test"), ("stream-body", "cdn.test")]);
        // The same reason on the same site is one entry with a count.
        assert_eq!(unusable[0].fingerprint(), unusable[1].fingerprint());
        assert_ne!(unusable[0].fingerprint(), unusable[2].fingerprint());
    }

    #[test]
    fn apk_images_that_fail_say_which_source_and_why() {
        let _log = crate::diagnostics::capture::start();
        let source = "apk-manga::a.b::1";
        apk_image_failed(source, "cover", "https://cdn.test/a.jpg?token=abcdef123456", "download", "La extensión falló: HTTP 404");
        apk_image_failed(source, "page", &"a".repeat(64), "read", "The APK source returned an invalid image");
        apk_image_failed(source, "page", &"a".repeat(64), "download", "[cooldown host=a.test until=99999999999999 reason=challenge] Pausa");
        let got = crate::diagnostics::capture::of("extension.image_failed");
        assert_eq!(got.iter().map(|e| e.error.as_ref().unwrap().kind.as_str()).collect::<Vec<_>>(), ["http.4xx", "media.invalid"]);
        assert_eq!((&got[0].context["source.id"], &got[0].context["url.host"]), (&serde_json::json!(source), &serde_json::json!("cdn.test")));
        assert!(!format!("{got:?}").contains("abcdef123456") && !got[1].context.contains_key("url.full"));
    }

    #[tokio::test]
    async fn stream_rejects_active_documents() {
        let documents = [
            "text/html; charset=UTF-8",
            "Application/XHTML+XML",
            "image/svg+xml",
            "application/javascript",
            "text/javascript",
        ];
        let cdn = Router::new().route(
            "/{index}",
            get(move |axum::extract::Path(index): axum::extract::Path<usize>| async move {
                ([(header::CONTENT_TYPE, documents[index])], "active document")
            }),
        );
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, cdn).await.unwrap() });
        let proxy = start(0).await.unwrap();
        let client = reqwest::Client::new();
        for index in 0..documents.len() {
            let url = build_proxy_url(&proxy.base_url, "stream", &format!("http://{addr}/{index}"), "");
            for method in [Method::GET, Method::HEAD] {
                let response = client.request(method, &url).send().await.unwrap();
                assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
                assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
            }
        }
    }

    #[tokio::test]
    async fn offline_files_support_ranges_head_and_jailed_hls() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("downloads");
        std::fs::create_dir_all(root.join("anime/id")).unwrap();
        std::fs::write(root.join("anime/id/video.mp4"), b"0123456789").unwrap();
        std::fs::write(root.join("queue.json"), b"private").unwrap();
        std::fs::write(root.join("anime/id/manifest.json"), b"private").unwrap();
        std::fs::write(dir.path().join("outside.mp4"), b"private").unwrap();
        std::fs::write(
            root.join("anime/id/video.m3u8"),
            "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.key\"\n./segment.ts\n",
        )
        .unwrap();
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dir.path().join("outside.mp4"), root.join("escape.mp4")).unwrap();
            std::os::unix::fs::symlink(root.join("queue.json"), root.join("alias.mp4")).unwrap();
        }
        let proxy = start_with_data_dir(0, Some(dir.path().into()), HostGuard::new(None)).await.unwrap();
        let client = reqwest::Client::new();
        let path = |relative: &str| offline_file_url(&proxy.base_url, relative);
        let url = path("anime/id/video.mp4");

        let range = client
            .get(&url)
            .header(header::RANGE, "bytes=2-5")
            .send()
            .await
            .unwrap();
        assert_eq!(range.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(range.headers()[header::CONTENT_RANGE], "bytes 2-5/10");
        assert_eq!(range.bytes().await.unwrap().as_ref(), b"2345");
        let suffix = client.get(&url).header(header::RANGE, "bytes=-2").send().await.unwrap();
        assert_eq!(suffix.bytes().await.unwrap().as_ref(), b"89");
        let bad = client
            .get(&url)
            .header(header::RANGE, "bytes=10-")
            .send()
            .await
            .unwrap();
        assert_eq!(bad.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(bad.headers()[header::CONTENT_RANGE], "bytes */10");
        let head = client.head(url).send().await.unwrap();
        assert_eq!(head.headers()[header::CONTENT_TYPE], "video/mp4");
        assert_eq!(head.headers()[header::CONTENT_LENGTH], "10");
        assert!(head.bytes().await.unwrap().is_empty());

        for invalid in [
            "../outside.mp4",
            "/outside.mp4",
            "escape.mp4",
        ] {
            assert!(!client.get(path(invalid)).send().await.unwrap().status().is_success());
        }

        for forbidden in [
            "queue.json", "anime/id/manifest.json", "file.tmp", "file.part",
            "file.html", "file.js", "file.svg",
        ] {
            assert_eq!(client.get(path(forbidden)).send().await.unwrap().status(), StatusCode::FORBIDDEN);
        }
        #[cfg(unix)]
        assert_eq!(
            client.get(path("alias.mp4")).send().await.unwrap().status(),
            StatusCode::FORBIDDEN
        );

        let playlist = client
            .get(path("anime/id/video.m3u8"))
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap();
        assert!(playlist.contains(&format!("URI=\"{}\"", offline_file_url("", "anime/id/key.key"))));
        assert!(playlist.contains(&offline_file_url("", "anime/id/segment.ts")));
    }

    #[test]
    fn header_codec_roundtrip_and_variants() {
        let mut h = BTreeMap::new();
        h.insert("Referer".to_string(), "https://site.example/".to_string());
        h.insert("User-Agent".to_string(), "Kani/1.0 (ñ)".to_string());
        let enc = encode_headers(&h);
        assert!(!enc.contains('=') && !enc.contains('+') && !enc.contains('/'));
        assert_eq!(decode_headers(Some(&enc)), h);

        // Standard base64 with padding, where '+' arrived as ' ' after form decoding.
        let json = serde_json::to_string(&h).unwrap();
        let std_b64 = base64::engine::general_purpose::STANDARD.encode(json.as_bytes());
        assert_eq!(decode_headers(Some(&std_b64)), h);
        assert_eq!(decode_headers(Some(&std_b64.replace('+', " "))), h);

        // Empty object, garbage, arrays, CRLF injection.
        assert!(decode_headers(Some("e30")).is_empty());
        assert!(decode_headers(Some("!!!not base64")).is_empty());
        assert!(decode_headers(None).is_empty());
        let arr = base64::engine::general_purpose::STANDARD.encode(b"[1,2]");
        assert!(decode_headers(Some(&arr)).is_empty());
        let evil = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(br#"{"X-Ok":"1","X-Bad":"a\r\nInjected: 1","Bad Name":"x"}"#);
        let d = decode_headers(Some(&evil));
        assert_eq!(d.len(), 1);
        assert_eq!(d.get("X-Ok").map(String::as_str), Some("1"));
    }

    fn proxied_target(line: &str) -> (String, Option<String>) {
        let q = line.split_once('?').expect("query").1;
        let mut url = None;
        let mut headers = None;
        for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
            match k.as_ref() {
                "url" => url = Some(v.into_owned()),
                "headers" => headers = Some(v.into_owned()),
                _ => {}
            }
        }
        (url.expect("url param"), headers)
    }

    #[test]
    fn rewrites_media_playlist() {
        let pl = "#EXTM3U\r\n#EXT-X-VERSION:7\r\n#EXT-X-TARGETDURATION:6\r\n\
#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin?t=1\",IV=0x1234\r\n\
#EXT-X-MAP:URI='init.mp4'\r\n\
#EXTINF:6.0,\r\nseg-0.ts\r\n#EXTINF:6.0,\r\n/abs/seg-1.ts\r\n#EXTINF:6.0,\r\nhttps://cdn2.example/seg-2.ts?sig=a%2Fb\r\n\
#EXT-X-KEY:METHOD=SAMPLE-AES,URI=\"skd://drm-key\"\r\n\
#EXT-X-KEY:METHOD=AES-128,URI=\"data:text/plain;base64,AAAA\"\r\n#EXT-X-ENDLIST\r\n";
        let base = Url::parse("https://cdn.example/hls/720/index.m3u8?token=xyz").unwrap();
        let mut h = BTreeMap::new();
        h.insert("Referer".to_string(), "https://site.example/".to_string());
        let enc = encode_headers(&h);
        let out = rewrite_m3u8(pl, &base, "http://127.0.0.1:47821", &enc);
        let lines: Vec<&str> = out.lines().collect();
        assert_eq!(lines[0], "#EXTM3U");
        assert!(!out.contains('\r'));

        let key_line = lines.iter().find(|l| l.contains("AES-128,URI=\"http")).unwrap();
        let key_uri = key_line.split("URI=\"").nth(1).unwrap().split('"').next().unwrap();
        let (t, hh) = proxied_target(key_uri);
        assert_eq!(t, "https://cdn.example/hls/720/key.bin?t=1");
        assert_eq!(decode_headers(hh.as_deref()), h);
        assert!(key_line.ends_with(",IV=0x1234"));

        let map_line = lines.iter().find(|l| l.starts_with("#EXT-X-MAP")).unwrap();
        assert!(map_line.starts_with("#EXT-X-MAP:URI=\"http://127.0.0.1:47821/stream?url="));
        let (t, _) = proxied_target(map_line.split('"').nth(1).unwrap());
        assert_eq!(t, "https://cdn.example/hls/720/init.mp4");

        let segs: Vec<String> = lines
            .iter()
            .filter(|l| l.starts_with("http://127.0.0.1:47821/stream?"))
            .map(|l| proxied_target(l).0)
            .collect();
        assert_eq!(
            segs,
            vec![
                "https://cdn.example/hls/720/seg-0.ts",
                "https://cdn.example/abs/seg-1.ts",
                "https://cdn2.example/seg-2.ts?sig=a%2Fb",
            ]
        );
        assert!(out.contains("URI=\"skd://drm-key\""));
        assert!(out.contains("URI=\"data:text/plain;base64,AAAA\""));
        assert!(out.contains("#EXT-X-ENDLIST"));
    }

    #[test]
    fn rewrites_master_playlist() {
        let pl = "\u{feff}#EXTM3U\n\
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"aud\",NAME=\"jp\",URI=\"audio/jp.m3u8\"\n\
#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID=\"subs\",NAME=\"es\",uri=\"../subs/es.m3u8\"\n\
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=1280x720,AUDIO=\"aud\"\n720p/index.m3u8\n\
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=100000,URI=\"iframe.m3u8\"\n";
        let base = Url::parse("https://cdn.example/v/master.m3u8").unwrap();
        let out = rewrite_m3u8(pl, &base, "http://127.0.0.1:9", "");
        assert!(out.starts_with("#EXTM3U"));
        let uris: Vec<String> = out
            .lines()
            .flat_map(|l| {
                if l.starts_with('#') {
                    l.split("URI=\"").skip(1).map(|s| s.split('"').next().unwrap().to_string()).collect::<Vec<_>>()
                } else {
                    vec![l.to_string()]
                }
            })
            .filter(|s| s.starts_with("http://127.0.0.1:9/stream?url="))
            .map(|s| proxied_target(&s).0)
            .collect();
        assert_eq!(
            uris,
            vec![
                "https://cdn.example/v/audio/jp.m3u8",
                "https://cdn.example/subs/es.m3u8",
                "https://cdn.example/v/720p/index.m3u8",
                "https://cdn.example/v/iframe.m3u8",
            ]
        );
        assert!(!out.contains("headers="), "empty header map adds no param");
        assert!(out.contains("GROUP-ID=\"aud\""), "other quoted attributes untouched");
    }

    // ------------------------------------------------------------- end-to-end via a fake CDN

    const MP4: &[u8] = b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isomFAKE-MP4-PAYLOAD-0123456789";

    async fn fake_cdn() -> String {
        async fn master() -> Response {
            (
                [(header::CONTENT_TYPE, "application/vnd.apple.mpegurl")],
                "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nlow/index.m3u8\n",
            )
                .into_response()
        }
        async fn disguised(headers: HeaderMap) -> Response {
            if headers.get(header::REFERER).map(|v| v.as_bytes()) != Some(b"https://site.example/") {
                return StatusCode::FORBIDDEN.into_response();
            }
            (
                [(header::CONTENT_TYPE, "text/plain")],
                "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"/k.key\"\n#EXTINF:4,\nseg1.jpg\n#EXT-X-ENDLIST\n",
            )
                .into_response()
        }
        async fn redirect() -> Response {
            (StatusCode::FOUND, [(header::LOCATION, "/hls/real/playlist.m3u8")]).into_response()
        }
        async fn real() -> Response {
            ([(header::CONTENT_TYPE, "application/x-mpegURL")], "#EXTM3U\n#EXTINF:4,\nchunk.ts\n").into_response()
        }
        async fn video(headers: HeaderMap) -> Response {
            let total = MP4.len();
            if let Some(r) = headers.get(header::RANGE).and_then(|v| v.to_str().ok()) {
                let spec = r.trim_start_matches("bytes=");
                let (a, b) = spec.split_once('-').unwrap();
                let start: usize = a.parse().unwrap();
                let end: usize = if b.is_empty() { total - 1 } else { b.parse::<usize>().unwrap().min(total - 1) };
                if start >= total {
                    return (
                        StatusCode::RANGE_NOT_SATISFIABLE,
                        [(header::CONTENT_RANGE, format!("bytes */{total}"))],
                    )
                        .into_response();
                }
                return (
                    StatusCode::PARTIAL_CONTENT,
                    [
                        (header::CONTENT_TYPE, "video/mp4".to_string()),
                        (header::CONTENT_RANGE, format!("bytes {start}-{end}/{total}")),
                        (header::ACCEPT_RANGES, "bytes".to_string()),
                    ],
                    MP4[start..=end].to_vec(),
                )
                    .into_response();
            }
            ([(header::CONTENT_TYPE, "video/mp4"), (header::ACCEPT_RANGES, "bytes")], MP4.to_vec()).into_response()
        }
        async fn img(headers: HeaderMap) -> Response {
            let ok_ref = headers.get(header::REFERER).map(|v| v.as_bytes()) == Some(b"https://manga.example/");
            let ok_ua = headers.get(header::USER_AGENT).map(|v| v.as_bytes()) == Some(b"KaniTest/1");
            if !(ok_ref && ok_ua) {
                return StatusCode::FORBIDDEN.into_response();
            }
            ([(header::CONTENT_TYPE, "image/webp")], b"RIFF\x00\x00\x00\x00WEBPVP8 ".to_vec()).into_response()
        }
        // Anti-bot interstitial: a 200 HTML page served where an image was requested.
        async fn challenge() -> Response {
            ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], "<!doctype html><title>Browser verification</title>").into_response()
        }
        let app = Router::new()
            .route("/img/challenge.jpg", get(challenge))
            .route("/v/master.m3u8", get(master))
            .route("/v/disguised.txt", get(disguised))
            .route("/v/redirect.m3u8", get(redirect))
            .route("/hls/real/playlist.m3u8", get(real))
            .route("/video.mp4", get(video))
            .route("/img/1.webp", get(img));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        format!("http://{addr}")
    }

    fn hdrs(pairs: &[(&str, &str)]) -> String {
        let m: BTreeMap<String, String> = pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect();
        encode_headers(&m)
    }

    #[tokio::test]
    async fn end_to_end_proxy() {
        let cdn = fake_cdn().await;
        let mut proxy = start(0).await.unwrap(); // 0 → tries 47821, falls back to ephemeral
        let base = proxy.base_url.clone();
        let c = reqwest::Client::new();

        // /health
        let r = c.get(format!("{base}/health")).send().await.unwrap();
        assert_eq!(r.status(), 200);
        assert_eq!(r.json::<serde_json::Value>().await.unwrap(), serde_json::json!({ "ok": true }));

        // /image with exact custom headers
        let enc = hdrs(&[("Referer", "https://manga.example/"), ("User-Agent", "KaniTest/1")]);
        let r = c
            .get(build_proxy_url(&base, "image", &format!("{cdn}/img/1.webp"), &enc))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        assert_eq!(r.headers()["access-control-allow-origin"], "*");
        assert_eq!(r.headers()["content-type"], "image/webp");
        assert!(r.headers()["cache-control"].to_str().unwrap().contains("max-age"));
        assert!(r.bytes().await.unwrap().starts_with(b"RIFF"));
        // …and without the headers the CDN refuses → 502 JSON
        let r = c
            .get(build_proxy_url(&base, "image", &format!("{cdn}/img/1.webp"), ""))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 502);
        assert_eq!(r.headers()["cache-control"], "no-store");
        // An HTML page answered with 200 (anti-bot challenge) must never be passed on as a
        // cacheable image: the WebView would replay it for the whole `immutable` week.
        let r = c
            .get(build_proxy_url(&base, "image", &format!("{cdn}/img/challenge.jpg"), ""))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 502);
        assert_eq!(r.headers()["cache-control"], "no-store");
        // The frontend's cache-generation parameter (`&v=N`) is ignored by the proxy.
        let r = c
            .get(format!("{}&v=2", build_proxy_url(&base, "image", &format!("{cdn}/img/1.webp"), &enc)))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        assert_eq!(r.headers()["content-type"], "image/webp");

        // /stream mp4 full + Range passthrough
        let vurl = build_proxy_url(&base, "stream", &format!("{cdn}/video.mp4"), "");
        let r = c.get(&vurl).send().await.unwrap();
        assert_eq!(r.status(), 200);
        assert_eq!(r.headers()["content-type"], "video/mp4");
        assert_eq!(&r.bytes().await.unwrap()[..], MP4);
        let r = c.get(&vurl).header("Range", "bytes=4-11").send().await.unwrap();
        assert_eq!(r.status(), 206);
        assert_eq!(r.headers()["content-range"], format!("bytes 4-11/{}", MP4.len()));
        assert_eq!(r.headers()["accept-ranges"], "bytes");
        assert_eq!(r.headers()["access-control-allow-origin"], "*");
        assert_eq!(&r.bytes().await.unwrap()[..], &MP4[4..=11]);
        let r = c.get(&vurl).header("Range", "bytes=9999-").send().await.unwrap();
        assert_eq!(r.status(), 416);

        // /stream master playlist (by content type)
        let enc = hdrs(&[("Referer", "https://site.example/")]);
        let r = c
            .get(build_proxy_url(&base, "stream", &format!("{cdn}/v/master.m3u8"), &enc))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        assert!(r.headers()["content-type"].to_str().unwrap().starts_with("application/vnd.apple.mpegurl"));
        let body = r.text().await.unwrap();
        let variant = body.lines().find(|l| !l.starts_with('#') && !l.is_empty()).unwrap();
        let (t, h) = proxied_target(variant);
        assert_eq!(t, format!("{cdn}/v/low/index.m3u8"));
        assert_eq!(decode_headers(h.as_deref()).get("Referer").unwrap(), "https://site.example/");

        // /stream playlist disguised as text/plain .txt — detected by #EXTM3U sniffing,
        // and the custom Referer is forwarded (the CDN 403s without it).
        let r = c
            .get(build_proxy_url(&base, "stream", &format!("{cdn}/v/disguised.txt"), &enc))
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 200);
        let body = r.text().await.unwrap();
        assert!(body.contains(&format!("URI=\"{base}/stream?url=")));
        let seg = body.lines().find(|l| l.starts_with(&base)).unwrap();
        assert_eq!(proxied_target(seg).0, format!("{cdn}/v/seg1.jpg"));
        let key = body.split("URI=\"").nth(1).unwrap().split('"').next().unwrap();
        assert_eq!(proxied_target(key).0, format!("{cdn}/k.key"));

        // Redirects: relative URIs resolve against the FINAL playlist URL.
        let r = c
            .get(build_proxy_url(&base, "stream", &format!("{cdn}/v/redirect.m3u8"), ""))
            .send()
            .await
            .unwrap();
        let body = r.text().await.unwrap();
        let seg = body.lines().find(|l| l.starts_with(&base)).unwrap();
        assert_eq!(proxied_target(seg).0, format!("{cdn}/hls/real/chunk.ts"));

        // Validation & CORS preflight
        let r = c.get(format!("{base}/stream?url=file:///etc/passwd")).send().await.unwrap();
        assert_eq!(r.status(), 400);
        let r = c.request(reqwest::Method::OPTIONS, format!("{base}/stream")).send().await.unwrap();
        assert_eq!(r.status(), 204);
        assert_eq!(r.headers()["access-control-allow-origin"], "*");
        let r = c.get(format!("{base}/nope")).send().await.unwrap();
        assert_eq!(r.status(), 404);

        proxy.shutdown();
    }

    // ------------------------------------------------------------- POST /fetch

    #[test]
    fn trusted_origins_for_fetch() {
        for ok in [
            "tauri://localhost",
            "http://tauri.localhost",
            "https://tauri.localhost/",
            "http://127.0.0.1:5173",
            "http://localhost:1420",
            "http://[::1]:8080",
        ] {
            assert!(origin_is_trusted(ok), "{ok} should be trusted");
        }
        for bad in [
            "",
            "null",
            "https://evil.example",
            "http://localhost.evil.example",
            "http://tauri.localhost.evil.example",
            "file://",
            "http://192.168.1.10",
        ] {
            assert!(!origin_is_trusted(bad), "{bad} must be rejected");
        }
    }

    #[test]
    fn fetch_body_encoding_rules() {
        assert_eq!(encode_fetch_body(b"{\"a\":1}", "application/json"), ("{\"a\":1}".to_string(), "utf8"));
        assert_eq!(encode_fetch_body("ñandú".as_bytes(), ""), ("ñandú".to_string(), "utf8"));
        // ISO-8859-1 HTML is transcoded to UTF-8 using the declared charset.
        assert_eq!(
            encode_fetch_body(b"caf\xe9", "text/html; charset=ISO-8859-1"),
            ("café".to_string(), "utf8")
        );
        // Shift_JIS ("日本") → UTF-8.
        assert_eq!(encode_fetch_body(b"\x93\xfa\x96\x7b", "text/plain; charset=\"shift_jis\""), ("日本".to_string(), "utf8"));
        // Binary MIME types are always base64, even if the bytes happen to be valid UTF-8.
        assert_eq!(encode_fetch_body(b"abc", "image/png"), ("YWJj".to_string(), "base64"));
        // Unknown type + invalid UTF-8 → base64.
        assert_eq!(encode_fetch_body(&[0xff, 0x00, 0xfe], ""), ("/wD+".to_string(), "base64"));
    }

    const PNG_BYTES: &[u8] = b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR-binary-\xff\xfe";

    async fn fake_api() -> String {
        async fn echo(method: Method, headers: HeaderMap, body: Bytes) -> Response {
            let h = |n: &str| headers.get(n).and_then(|v| v.to_str().ok()).unwrap_or("").to_string();
            let mut res = axum::Json(serde_json::json!({
                "method": method.as_str(),
                "host": h("host"),
                "ua": h("user-agent"),
                "referer": h("referer"),
                "cookie": h("cookie"),
                "contentType": h("content-type"),
                "xCustom": h("x-custom"),
                "acceptEncoding": h("accept-encoding"),
                "body": String::from_utf8_lossy(&body),
                "bodyLen": body.len(),
            }))
            .into_response();
            res.headers_mut().append(header::SET_COOKIE, HeaderValue::from_static("a=1; Path=/"));
            res.headers_mut().append(header::SET_COOKIE, HeaderValue::from_static("b=2; Expires=Wed, 21 Oct 2037 07:28:00 GMT"));
            res.headers_mut().insert("x-upstream", HeaderValue::from_static("yes"));
            res.headers_mut().append("x-repeated", HeaderValue::from_static("1"));
            res.headers_mut().append("x-repeated", HeaderValue::from_static("2"));
            res
        }
        async fn redirect() -> Response {
            (StatusCode::FOUND, [(header::LOCATION, "/final?x=1")]).into_response()
        }
        async fn final_page() -> Response {
            ([(header::CONTENT_TYPE, "text/html; charset=utf-8")], "<html>destino ✓</html>").into_response()
        }
        async fn png() -> Response {
            ([(header::CONTENT_TYPE, "image/png")], PNG_BYTES.to_vec()).into_response()
        }
        async fn latin1() -> Response {
            ([(header::CONTENT_TYPE, "text/html; charset=iso-8859-1")], b"<p>Se\xf1or</p>".to_vec()).into_response()
        }
        async fn missing() -> Response {
            (StatusCode::NOT_FOUND, [(header::CONTENT_TYPE, "application/json")], "{\"error\":\"nope\"}").into_response()
        }
        async fn huge() -> Response {
            ([(header::CONTENT_TYPE, "application/octet-stream")], vec![7u8; MAX_FETCH_BODY_BYTES + 1]).into_response()
        }
        async fn slow() -> Response {
            tokio::time::sleep(Duration::from_secs(5)).await;
            "late".into_response()
        }
        let app = Router::new()
            .route("/echo", any(echo))
            .route("/redirect", get(redirect))
            .route("/final", get(final_page))
            .route("/img.png", get(png))
            .route("/latin1", get(latin1))
            .route("/missing", get(missing))
            .route("/huge", get(huge))
            .route("/slow", get(slow));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        format!("http://{addr}")
    }

    async fn post_fetch(c: &reqwest::Client, base: &str, body: serde_json::Value) -> (u16, serde_json::Value) {
        let r = c.post(format!("{base}/fetch")).json(&body).send().await.unwrap();
        let status = r.status().as_u16();
        assert_eq!(r.headers()["access-control-allow-origin"], "*");
        (status, r.json().await.unwrap())
    }

    /// The WebView builds a `Response` from `headers`, which throws if any value has a line break.
    #[tokio::test]
    async fn fetch_returns_each_set_cookie_apart_from_the_headers() {
        let api = fake_api().await;
        let mut proxy = start(0).await.unwrap();
        let c = reqwest::Client::new();

        let (_, v) = post_fetch(&c, &proxy.base_url, serde_json::json!({ "url": format!("{api}/echo") })).await;
        let headers = v["headers"].as_object().unwrap();
        assert!(!headers.contains_key("set-cookie"));
        assert!(headers.values().all(|h| HeaderValue::from_str(h.as_str().unwrap()).is_ok()));
        // Repeated values of any other header are still joined.
        assert_eq!(headers["x-repeated"], "1, 2");
        assert_eq!(v["setCookies"].as_array().unwrap().len(), 2);

        let (_, v) = post_fetch(&c, &proxy.base_url, serde_json::json!({ "url": format!("{api}/final") })).await;
        assert_eq!(v["setCookies"], serde_json::json!([]));
        proxy.shutdown();
    }

    #[tokio::test]
    async fn fetch_endpoint_end_to_end() {
        let api = fake_api().await;
        let mut proxy = start(0).await.unwrap();
        let base = proxy.base_url.clone();
        let c = reqwest::Client::new();

        // POST with exact headers + body; forbidden hop-by-hop headers are dropped.
        let (code, v) = post_fetch(
            &c,
            &base,
            serde_json::json!({
                "url": format!("{api}/echo"),
                "method": "post",
                "headers": {
                    "User-Agent": "KaniExt/2.0",
                    "Referer": "https://site.example/",
                    "Cookie": "cf_clearance=abc",
                    "Content-Type": "application/x-www-form-urlencoded",
                    "X-Custom": 42,
                    "Host": "evil.example",
                    "Content-Length": "999",
                    "Accept-Encoding": "gzip",
                    "X-Bad": "a\r\nInjected: 1"
                },
                "body": "q=one+piece&page=1"
            }),
        )
        .await;
        assert_eq!(code, 200);
        assert_eq!(v["ok"], true);
        assert_eq!(v["status"], 200);
        assert_eq!(v["statusText"], "OK");
        assert_eq!(v["bodyEncoding"], "utf8");
        assert_eq!(v["url"], format!("{api}/echo"));
        assert_eq!(v["headers"]["x-upstream"], "yes");
        assert_eq!(
            v["setCookies"],
            serde_json::json!(["a=1; Path=/", "b=2; Expires=Wed, 21 Oct 2037 07:28:00 GMT"])
        );
        let echoed: serde_json::Value = serde_json::from_str(v["body"].as_str().unwrap()).unwrap();
        assert_eq!(echoed["method"], "POST");
        assert_eq!(echoed["ua"], "KaniExt/2.0");
        assert_eq!(echoed["referer"], "https://site.example/");
        assert_eq!(echoed["cookie"], "cf_clearance=abc");
        assert_eq!(echoed["contentType"], "application/x-www-form-urlencoded");
        assert_eq!(echoed["xCustom"], "42");
        assert_eq!(echoed["host"], api.trim_start_matches("http://"));
        assert_eq!(echoed["acceptEncoding"], "");
        assert_eq!(echoed["body"], "q=one+piece&page=1");
        assert_eq!(echoed["bodyLen"], 18);

        // Defaults: GET, the desktop UA, base64 request bodies for binary uploads.
        let (_, v) = post_fetch(&c, &base, serde_json::json!({ "url": format!("{api}/echo") })).await;
        let echoed: serde_json::Value = serde_json::from_str(v["body"].as_str().unwrap()).unwrap();
        assert_eq!(echoed["method"], "GET");
        assert_eq!(echoed["ua"], DEFAULT_UA);
        let (_, v) = post_fetch(
            &c,
            &base,
            serde_json::json!({ "url": format!("{api}/echo"), "method": "PUT", "body": "AAEC/w==", "bodyEncoding": "base64" }),
        )
        .await;
        let echoed: serde_json::Value = serde_json::from_str(v["body"].as_str().unwrap()).unwrap();
        assert_eq!(echoed["method"], "PUT");
        assert_eq!(echoed["bodyLen"], 4);

        // Redirects are followed by default, and redirect="manual" returns the 3xx + Location header.
        let (_, v) = post_fetch(&c, &base, serde_json::json!({ "url": format!("{api}/redirect") })).await;
        assert_eq!(v["status"], 200);
        assert_eq!(v["url"], format!("{api}/final?x=1"));
        assert_eq!(v["body"], "<html>destino ✓</html>");
        assert!(v["headers"]["content-type"].as_str().unwrap().starts_with("text/html"));
        let (code, v) = post_fetch(
            &c,
            &base,
            serde_json::json!({ "url": format!("{api}/redirect"), "redirect": "manual" }),
        )
        .await;
        assert_eq!(code, 200);
        assert_eq!(v["ok"], false);
        assert_eq!(v["status"], 302);
        assert_eq!(v["headers"]["location"], "/final?x=1");

        // Binary → base64 (byte-exact); charset-declared text → transcoded UTF-8.
        let (_, v) = post_fetch(&c, &base, serde_json::json!({ "url": format!("{api}/img.png") })).await;
        assert_eq!(v["bodyEncoding"], "base64");
        let decoded = base64::engine::general_purpose::STANDARD.decode(v["body"].as_str().unwrap()).unwrap();
        assert_eq!(decoded, PNG_BYTES);
        let (_, v) = post_fetch(&c, &base, serde_json::json!({ "url": format!("{api}/latin1") })).await;
        assert_eq!(v["body"], "<p>Señor</p>");
        assert_eq!(v["bodyEncoding"], "utf8");

        // HEAD carries headers only.
        let (_, v) = post_fetch(&c, &base, serde_json::json!({ "url": format!("{api}/img.png"), "method": "HEAD" })).await;
        assert_eq!(v["status"], 200);
        assert_eq!(v["body"], "");
        assert_eq!(v["headers"]["content-type"], "image/png");

        // Upstream HTTP errors are a successful round-trip with ok=false.
        let (code, v) = post_fetch(&c, &base, serde_json::json!({ "url": format!("{api}/missing") })).await;
        assert_eq!(code, 200);
        assert_eq!(v["ok"], false);
        assert_eq!(v["status"], 404);
        assert_eq!(v["statusText"], "Not Found");
        assert_eq!(v["body"], "{\"error\":\"nope\"}");

        // > 16 MiB is refused, timeouts answer 504, dead hosts 502.
        let (code, v) = post_fetch(&c, &base, serde_json::json!({ "url": format!("{api}/huge") })).await;
        assert_eq!(code, 502);
        assert_eq!(v["status"], 0);
        assert!(v["error"].as_str().unwrap().contains("16 MiB"));
        let (code, v) = post_fetch(&c, &base, serde_json::json!({ "url": format!("{api}/slow"), "timeoutMs": 1000 })).await;
        assert_eq!(code, 504);
        assert!(v["error"].as_str().unwrap().contains("timed out"));
        let dead = TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap();
        let (code, v) = post_fetch(&c, &base, serde_json::json!({ "url": format!("http://{dead}/x") })).await;
        assert_eq!(code, 502);
        assert_eq!(v["ok"], false);

        // Validation.
        let (code, _) = post_fetch(&c, &base, serde_json::json!({ "url": "file:///etc/passwd" })).await;
        assert_eq!(code, 400);
        let (code, _) = post_fetch(&c, &base, serde_json::json!({ "url": format!("{api}/echo"), "method": "TRACE" })).await;
        assert_eq!(code, 400);
        let (code, _) = post_fetch(&c, &base, serde_json::json!({ "nope": true })).await;
        assert_eq!(code, 400);
        let r = c.post(format!("{base}/fetch")).body("not json").send().await.unwrap();
        assert_eq!(r.status(), 400);
        let r = c.get(format!("{base}/fetch")).send().await.unwrap();
        assert_eq!(r.status(), 405);

        // CORS preflight advertises POST + Content-Type.
        let r = c
            .request(reqwest::Method::OPTIONS, format!("{base}/fetch"))
            .header("Origin", "http://tauri.localhost")
            .header("Access-Control-Request-Method", "POST")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 204);
        assert_eq!(r.headers()["access-control-allow-origin"], "*");
        assert!(r.headers()["access-control-allow-methods"].to_str().unwrap().contains("POST"));
        assert!(r.headers()["access-control-allow-headers"].to_str().unwrap().contains("Content-Type"));

        // Origins: the app's own WebView origin is accepted, foreign websites are not.
        let body = serde_json::json!({ "url": format!("{api}/echo") });
        let r = c.post(format!("{base}/fetch")).header("Origin", "http://tauri.localhost").json(&body).send().await.unwrap();
        assert_eq!(r.status(), 200);
        let r = c.post(format!("{base}/fetch")).header("Origin", "https://evil.example").json(&body).send().await.unwrap();
        assert_eq!(r.status(), 403);
        let r = c
            .request(reqwest::Method::OPTIONS, format!("{base}/fetch"))
            .header("Origin", "https://evil.example")
            .send()
            .await
            .unwrap();
        assert_eq!(r.status(), 403);

        proxy.shutdown();
    }
}
