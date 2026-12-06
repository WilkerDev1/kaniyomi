//! Local media & HLS proxy (127.0.0.1 only) — 100% Rust (`axum` + `reqwest` + `tokio`).
//!
//! WebViews cannot attach arbitrary `Referer` / `Origin` / `User-Agent` headers to `<img>` and
//! `<video>` requests, and many manga/anime CDNs require them. The frontend points media
//! elements at this proxy instead, which replays the request with the exact headers.
//!
//! ```text
//! GET /health                                 → { "ok": true }
//! GET /image?url=<encoded>&headers=<b64>      → image bytes + Content-Type + CORS + Cache-Control
//! GET /stream?url=<encoded>&headers=<b64>     → media bytes with Range / 206 passthrough; HLS
//!                                               playlists (.m3u8 or #EXTM3U bodies) are rewritten
//!                                               so every segment / variant / URI="…" loops back
//!                                               through /stream with the very same headers.
//! ```
//!
//! `headers` is `base64url(JSON.stringify(Record<string,string>))`; standard base64, with or
//! without padding (and with `+` mangled into a space by form decoding) is accepted too.

use std::collections::BTreeMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use axum::body::Body;
use axum::extract::{RawQuery, State};
use axum::http::{header, HeaderMap, HeaderName, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{any, get};
use axum::Router;
use base64::Engine;
use bytes::{Bytes, BytesMut};
use futures_util::StreamExt;
use regex::Regex;
use std::sync::OnceLock;
use tokio::net::TcpListener;
use tokio::sync::oneshot;
use url::Url;

pub use crate::models::DEFAULT_PROXY_PORT;

pub const DEFAULT_UA: &str =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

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

struct ProxyState {
    client: reqwest::Client,
    base_url: String,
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

pub fn build_client() -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .pool_idle_timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::limited(10))
        .build()
        .expect("reqwest client")
}

/// Binds `127.0.0.1:<preferred>` (default 47821) and falls back to an ephemeral port.
/// Must be called from within a Tokio runtime.
pub async fn start(preferred_port: u16) -> std::io::Result<ProxyHandle> {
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
    let state = Arc::new(ProxyState {
        client: build_client(),
        base_url: base_url.clone(),
    });
    let app = router(state);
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
        .fallback(|| async { json_error(StatusCode::NOT_FOUND, "Unknown route") })
        .with_state(state)
}

// ----------------------------------------------------------------------------- responses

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
        HeaderValue::from_static("Content-Length, Content-Range, Accept-Ranges, Content-Type"),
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
    json_response(status, serde_json::json!({ "ok": false, "error": msg }))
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

fn upstream_headers(custom: &BTreeMap<String, String>, accept: &str) -> HeaderMap {
    let mut h = HeaderMap::new();
    h.insert(header::USER_AGENT, HeaderValue::from_static(DEFAULT_UA));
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
        if let (Ok(name), Ok(value)) = (HeaderName::from_bytes(k.as_bytes()), HeaderValue::from_bytes(v.as_bytes())) {
            h.insert(name, value);
        }
    }
    h
}

fn upstream_error(err: &reqwest::Error) -> Response {
    if err.is_timeout() {
        json_error(StatusCode::GATEWAY_TIMEOUT, "Upstream request timed out")
    } else {
        json_error(StatusCode::BAD_GATEWAY, &format!("Proxy error: {err}"))
    }
}

fn status_error(upstream: &reqwest::Response) -> Response {
    let s = upstream.status();
    let status = match s.as_u16() {
        404 => StatusCode::NOT_FOUND,
        416 => StatusCode::RANGE_NOT_SATISFIABLE,
        _ => StatusCode::BAD_GATEWAY,
    };
    let mut res = json_error(
        status,
        &format!(
            "Upstream responded {} {}",
            s.as_u16(),
            s.canonical_reason().unwrap_or("")
        ),
    );
    if status == StatusCode::RANGE_NOT_SATISFIABLE {
        if let Some(cr) = upstream.headers().get(header::CONTENT_RANGE) {
            res.headers_mut().insert(header::CONTENT_RANGE, cr.clone());
        }
    }
    res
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
    let mut req_headers = q.headers.clone();
    if let Ok(parsed) = Url::parse(&q.target) {
        if let Some(host) = parsed.host_str() {
            let h = host.to_ascii_lowercase();
            let has_ua = req_headers.keys().any(|k| k.eq_ignore_ascii_case("user-agent"));
            if !has_ua
                && (h == "mangadex.org"
                    || h.ends_with(".mangadex.org")
                    || h.ends_with(".mangadex.network"))
            {
                req_headers.insert(
                    "User-Agent".into(),
                    "Kaniyomi/0.1.0 (desktop manga reader; MangaDex API v5 client)".into(),
                );
            }
        }
    }
    // Covers and pages served through an authenticated Suwayomi bridge need the session token.
    if let Some(auth) = crate::suwayomi::bridge_authorization(&q.target) {
        req_headers.insert("Authorization".into(), auth);
    }
    let req = st
        .client
        .get(&q.target)
        .headers(upstream_headers(&req_headers, &accept))
        .timeout(Duration::from_secs(45));
    let upstream = match req.send().await {
        Ok(r) => r,
        Err(e) => return upstream_error(&e),
    };
    if !upstream.status().is_success() {
        return status_error(&upstream);
    }
    if let Some(ct) = upstream
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
    {
        if ct.to_ascii_lowercase().starts_with("text/html") {
            return json_error(
                StatusCode::BAD_GATEWAY,
                "Upstream returned HTML instead of an image",
            );
        }
    }
    let mut out = HeaderMap::new();
    apply_cors(&mut out);
    let content_type = upstream
        .headers()
        .get(header::CONTENT_TYPE)
        .cloned()
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| HeaderValue::from_static(guess_image_type(&q.target)));
    out.insert(header::CONTENT_TYPE, content_type);
    out.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("public, max-age=604800, immutable"),
    );
    if upstream.headers().get(header::CONTENT_ENCODING).is_none() {
        if let Some(len) = upstream.headers().get(header::CONTENT_LENGTH) {
            out.insert(header::CONTENT_LENGTH, len.clone());
        }
    } else if let Some(enc) = upstream.headers().get(header::CONTENT_ENCODING) {
        out.insert(header::CONTENT_ENCODING, enc.clone());
    }
    if let Some(lm) = upstream.headers().get(header::LAST_MODIFIED) {
        out.insert(header::LAST_MODIFIED, lm.clone());
    }
    let body = if method == Method::HEAD {
        Body::empty()
    } else {
        Body::from_stream(upstream.bytes_stream())
    };
    let mut res = Response::new(body);
    *res.status_mut() = StatusCode::OK;
    *res.headers_mut() = out;
    res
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
    let encoded_headers = encode_headers(&q.headers);
    let looks_like_playlist = is_hls_by_url(&q.target);

    let mut headers = upstream_headers(&q.headers, "*/*");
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
        Ok(Err(e)) => return upstream_error(&e),
        Err(_) => return json_error(StatusCode::GATEWAY_TIMEOUT, "Upstream request timed out"),
    };
    let status = upstream.status();
    if !status.is_success() {
        return status_error(&upstream);
    }

    let final_url = upstream.url().clone();
    let content_type = upstream
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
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
            Some(Err(e)) => return upstream_error(&e),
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
                            return json_error(StatusCode::BAD_GATEWAY, "Playlist too large");
                        }
                        buf.extend_from_slice(&c);
                    }
                    Err(e) => return upstream_error(&e),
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
    let full = replay.chain(body);
    let mut res = Response::new(Body::from_stream(full));
    *res.status_mut() = status;
    *res.headers_mut() = out;
    res
}

// ----------------------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;
    use axum::routing::get;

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
}
