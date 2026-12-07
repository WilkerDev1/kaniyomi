//! Extension repository mirror & cache.
//!
//! * Tracked files (e.g. `keiyoushi/index.pb`) are refreshed periodically with
//!   conditional requests (`If-None-Match` / `If-Modified-Since`) and written
//!   atomically (tmp + rename), so clients always get a complete file even
//!   while GitHub is down.
//! * `apk/…` and `icon/…` under a mirrored repo are fetched lazily on first
//!   request, once for everyone who is waiting, and cached forever (legacy `index.min.json` repos resolve them
//!   relative to the index URL, so pointing a client at the mirror just works).
//! * `custom/index.json` is generated on the fly from `<data>/custom-extensions`
//!   (Kaniyomi TS/JS extensions and `.apk` files) in the Aniyomi
//!   `index.min.json` array format the desktop app already parses.

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant, UNIX_EPOCH};

use anyhow::{bail, Context, Result};
use axum::body::Body;
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::io::AsyncWriteExt;

use crate::db::now_ms;

pub const CUSTOM_NAME: &str = "custom";
const MAX_DOWNLOAD_BYTES: u64 = 256 * 1024 * 1024;
const META_FILE: &str = ".meta.json";
/// How long an APK or icon that could not be fetched is not asked for again.
const FAILED_ASSET_TTL: Duration = Duration::from_secs(60);

#[derive(Debug, Clone, PartialEq)]
pub struct TrackedFile {
    pub path: String,
    /// Optional files (e.g. `repo.json`) may 404 upstream without flagging an error.
    pub required: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MirrorSource {
    pub name: String,
    /// Repo root, no trailing slash.
    pub base_url: String,
    pub files: Vec<TrackedFile>,
}

impl MirrorSource {
    pub fn new(name: &str, base_url: &str, main_file: &str) -> Self {
        Self {
            name: name.into(),
            base_url: base_url.trim_end_matches('/').into(),
            files: vec![
                TrackedFile { path: main_file.into(), required: true },
                TrackedFile { path: "repo.json".into(), required: false },
            ],
        }
    }
    fn tracked(&self, path: &str) -> bool {
        self.files.iter().any(|f| f.path == path)
    }
}

pub fn default_sources() -> Vec<MirrorSource> {
    vec![
        MirrorSource::new("keiyoushi", "https://raw.githubusercontent.com/keiyoushi/extensions/repo", "index.pb"),
        MirrorSource::new("yuzono-anime", "https://raw.githubusercontent.com/yuzono/anime-repo/repo", "index.min.json"),
    ]
}

/// `KANIYOMI_MIRROR_EXTRA="name|https://host/path/index.min.json;other|https://…/index.pb"`
pub fn parse_extra_sources(spec: &str) -> Vec<MirrorSource> {
    spec.split([';', '\n'])
        .filter_map(|item| {
            let (name, url) = item.trim().split_once('|')?;
            let name = name.trim().to_ascii_lowercase();
            let url = url.trim();
            let valid_name = !name.is_empty()
                && name != CUSTOM_NAME
                && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
            if !valid_name || !(url.starts_with("https://") || url.starts_with("http://")) {
                tracing::warn!(item, "ignoring invalid KANIYOMI_MIRROR_EXTRA entry (expected name|url)");
                return None;
            }
            let (base, file) = url.rsplit_once('/')?;
            if file.is_empty() || sanitize_path(file).is_none() {
                return None;
            }
            Some(MirrorSource::new(&name, base, file))
        })
        .collect()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStatus {
    pub path: String,
    pub upstream_url: String,
    pub last_checked_at: Option<i64>,
    pub last_success_at: Option<i64>,
    pub last_changed_at: Option<i64>,
    pub size: Option<u64>,
    pub etag: Option<String>,
    pub last_modified: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone)]
pub struct MirrorConfig {
    pub enabled: bool,
    pub root: PathBuf,
    pub custom_dir: PathBuf,
    pub interval_mins: u64,
    pub cache_assets: bool,
    pub sources: Vec<MirrorSource>,
}

pub struct Mirror {
    cfg: MirrorConfig,
    client: reqwest::Client,
    /// source name → (path → status)
    status: RwLock<BTreeMap<String, BTreeMap<String, FileStatus>>>,
    last_refresh_at: RwLock<Option<i64>>,
    refreshing: tokio::sync::Mutex<()>,
    assets: Arc<AssetFetches>,
}

enum FetchOutcome {
    NotModified,
    Updated { size: u64, etag: Option<String>, last_modified: Option<String> },
    NotFound,
}

impl Mirror {
    pub fn new(cfg: MirrorConfig) -> Result<Self> {
        let client = reqwest::Client::builder()
            .user_agent(concat!("kaniyomi-sync/", env!("CARGO_PKG_VERSION")))
            .connect_timeout(Duration::from_secs(15))
            .timeout(Duration::from_secs(300))
            .build()?;
        std::fs::create_dir_all(&cfg.root).ok();
        std::fs::create_dir_all(&cfg.custom_dir).ok();
        let mut status = BTreeMap::new();
        for s in &cfg.sources {
            let meta: BTreeMap<String, FileStatus> = std::fs::read(cfg.root.join(&s.name).join(META_FILE))
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or_default();
            status.insert(s.name.clone(), meta);
        }
        Ok(Self {
            cfg,
            client,
            status: RwLock::new(status),
            last_refresh_at: RwLock::new(None),
            refreshing: tokio::sync::Mutex::new(()),
            assets: Arc::default(),
        })
    }

    fn source(&self, name: &str) -> Option<&MirrorSource> {
        self.cfg.sources.iter().find(|s| s.name == name)
    }

    fn local_path(&self, source: &str, segments: &[&str]) -> PathBuf {
        let mut p = self.cfg.root.join(source);
        for s in segments {
            p.push(s);
        }
        p
    }

    /// Spawns the periodic refresher (no-op when disabled).
    pub fn spawn_background(self: std::sync::Arc<Self>) {
        if !self.cfg.enabled {
            tracing::info!("mirror disabled (KANIYOMI_MIRROR_ENABLED=false)");
            return;
        }
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(3)).await;
            loop {
                if let Some(report) = self.try_refresh_all().await {
                    tracing::info!(ok = report.ok, files = report.files.len(), "mirror refresh finished");
                }
                if self.cfg.interval_mins == 0 {
                    tracing::info!("KANIYOMI_MIRROR_INTERVAL_MINS=0 → periodic refresh disabled (manual only)");
                    break;
                }
                tokio::time::sleep(Duration::from_secs(self.cfg.interval_mins * 60)).await;
            }
        });
    }

    /// Refreshes every tracked file. `None` if a refresh is already running.
    pub async fn try_refresh_all(&self) -> Option<RefreshReport> {
        let _guard = self.refreshing.try_lock().ok()?;
        let started_at = now_ms();
        let mut files = Vec::new();
        for source in &self.cfg.sources {
            for f in &source.files {
                files.push(self.refresh_file(source, f).await);
            }
            self.save_meta(&source.name).await;
        }
        let finished_at = now_ms();
        *self.last_refresh_at.write().unwrap() = Some(finished_at);
        let ok = files.iter().all(|f| f.error.is_none());
        Some(RefreshReport { ok, started_at, finished_at, files })
    }

    async fn refresh_file(&self, source: &MirrorSource, file: &TrackedFile) -> FileStatus {
        let url = format!("{}/{}", source.base_url, file.path);
        let segments: Vec<&str> = file.path.split('/').collect();
        let dest = self.local_path(&source.name, &segments);
        let mut st = self.file_status(&source.name, &file.path).unwrap_or_default();
        st.path = file.path.clone();
        st.upstream_url = url.clone();
        let now = now_ms();
        st.last_checked_at = Some(now);
        let prev = dest.exists().then(|| st.clone());
        match fetch_to_file(&self.client, &url, &dest, prev.as_ref()).await {
            Ok(FetchOutcome::NotModified) => {
                st.last_success_at = Some(now);
                st.error = None;
            }
            Ok(FetchOutcome::Updated { size, etag, last_modified }) => {
                tracing::info!(source = %source.name, path = %file.path, size, "mirror file updated");
                st.last_success_at = Some(now);
                st.last_changed_at = Some(now);
                st.size = Some(size);
                st.etag = etag;
                st.last_modified = last_modified;
                st.error = None;
            }
            Ok(FetchOutcome::NotFound) => {
                st.error = file.required.then(|| "upstream returned 404".to_string());
                if file.required {
                    tracing::warn!(%url, "mirror upstream 404");
                }
            }
            Err(e) => {
                tracing::warn!(%url, error = %format!("{e:#}"), "mirror refresh failed (keeping cached copy)");
                st.error = Some(format!("{e:#}"));
            }
        }
        self.status.write().unwrap().entry(source.name.clone()).or_default().insert(file.path.clone(), st.clone());
        st
    }

    fn file_status(&self, source: &str, path: &str) -> Option<FileStatus> {
        self.status.read().unwrap().get(source)?.get(path).cloned()
    }

    async fn save_meta(&self, source: &str) {
        let meta = self.status.read().unwrap().get(source).cloned().unwrap_or_default();
        let dir = self.cfg.root.join(source);
        let _ = tokio::fs::create_dir_all(&dir).await;
        if let Ok(bytes) = serde_json::to_vec_pretty(&meta) {
            let _ = write_atomic(&dir.join(META_FILE), &bytes).await;
        }
    }

    pub fn status_json(&self) -> Value {
        let status = self.status.read().unwrap();
        let sources: Vec<Value> = self
            .cfg
            .sources
            .iter()
            .map(|s| {
                let files: Vec<FileStatus> = s
                    .files
                    .iter()
                    .map(|f| {
                        status.get(&s.name).and_then(|m| m.get(&f.path)).cloned().unwrap_or_else(|| FileStatus {
                            path: f.path.clone(),
                            upstream_url: format!("{}/{}", s.base_url, f.path),
                            ..Default::default()
                        })
                    })
                    .collect();
                json!({
                    "name": s.name,
                    "baseUrl": s.base_url,
                    "mirrorUrl": format!("/mirror/{}/{}", s.name, s.files[0].path),
                    "files": files,
                })
            })
            .collect();
        let custom_count = build_custom_index(&self.cfg.custom_dir).len();
        json!({
            "enabled": self.cfg.enabled,
            "intervalMins": self.cfg.interval_mins,
            "cacheAssets": self.cfg.cache_assets,
            "refreshing": self.refreshing.try_lock().is_err(),
            "lastRefreshAt": *self.last_refresh_at.read().unwrap(),
            "sources": sources,
            "custom": {
                "dir": self.cfg.custom_dir,
                "mirrorUrl": "/mirror/custom/index.json",
                "extensions": custom_count,
            },
        })
    }

    // ── Serving ──────────────────────────────────────────────────────────

    pub async fn serve(&self, name: &str, path: &str, req_headers: &HeaderMap) -> Response {
        let Some(segments) = sanitize_path(path) else {
            return error(StatusCode::BAD_REQUEST, "invalid path");
        };
        if name == CUSTOM_NAME {
            return self.serve_custom(&segments, req_headers).await;
        }
        let Some(source) = self.source(name) else {
            return error(StatusCode::NOT_FOUND, "unknown mirror");
        };
        let joined = segments.join("/");
        let local = self.local_path(&source.name, &segments);
        if !local.is_file() {
            if source.tracked(&joined) {
                // Not mirrored yet (first boot / upstream was down): try now.
                let file = source.files.iter().find(|f| f.path == joined).unwrap();
                let st = self.refresh_file(source, file).await;
                self.save_meta(&source.name).await;
                if !local.is_file() {
                    let msg = st.error.unwrap_or_else(|| "not mirrored yet".into());
                    return error(StatusCode::BAD_GATEWAY, &msg);
                }
            } else if self.cfg.cache_assets && segments.len() == 2 && matches!(segments[0], "apk" | "icon") {
                let url = format!("{}/{}", source.base_url, joined);
                if let Err(e) = self.assets.clone().fetch(self.client.clone(), url, local.clone()).await {
                    return error(e.status, &e.message);
                }
            } else {
                return error(StatusCode::NOT_FOUND, "not found");
            }
        }
        let max_age = if source.tracked(&joined) { 300 } else { 86_400 };
        serve_file(&local, &joined, max_age, req_headers).await
    }

    async fn serve_custom(&self, segments: &[&str], req_headers: &HeaderMap) -> Response {
        let dir = &self.cfg.custom_dir;
        match segments {
            ["index.json"] | ["index.min.json"] => {
                let dir = dir.clone();
                let index = tokio::task::spawn_blocking(move || build_custom_index(&dir)).await.unwrap_or_default();
                (
                    [(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"))],
                    Json(Value::Array(index)),
                )
                    .into_response()
            }
            ["apk", file] | [file] if is_extension_file(file) => {
                serve_file(&dir.join(file), file, 60, req_headers).await
            }
            ["icon", file] if file.ends_with(".png") => {
                serve_file(&dir.join("icons").join(file), file, 3600, req_headers).await
            }
            _ => error(StatusCode::NOT_FOUND, "not found"),
        }
    }
}

/// `apk/…` and `icon/…` files being fetched, or that could not be.
///
/// Many clients ask for the same ones at once, when a repo is updated or a
/// catalogue is opened: upstream gets one request for all of them.
#[derive(Default)]
struct AssetFetches {
    /// URL → held while it is being fetched.
    running: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    failed: Mutex<HashMap<String, FailedAsset>>,
}

#[derive(Debug, Clone, PartialEq)]
struct FailedAsset {
    at: Instant,
    status: StatusCode,
    message: String,
}

impl AssetFetches {
    fn recent_failure(&self, url: &str) -> Option<FailedAsset> {
        self.failed.lock().unwrap().get(url).filter(|f| f.at.elapsed() < FAILED_ASSET_TTL).cloned()
    }

    async fn fetch(self: Arc<Self>, client: reqwest::Client, url: String, dest: PathBuf) -> Result<(), FailedAsset> {
        // A task of its own: it must finish even if the client that asked first leaves.
        let task = tokio::spawn(async move {
            let gate = self.running.lock().unwrap().entry(url.clone()).or_default().clone();
            let result = {
                let _running = gate.lock().await;
                if dest.is_file() {
                    Ok(())
                } else if let Some(failure) = self.recent_failure(&url) {
                    Err(failure)
                } else {
                    self.fetch_now(&client, &url, &dest).await
                }
            };
            let mut running = self.running.lock().unwrap();
            // Only the map and this task have it: nobody else is waiting.
            if Arc::strong_count(&gate) == 2 {
                running.remove(&url);
            }
            result
        });
        task.await.unwrap_or_else(|e| {
            Err(FailedAsset { at: Instant::now(), status: StatusCode::INTERNAL_SERVER_ERROR, message: e.to_string() })
        })
    }

    async fn fetch_now(&self, client: &reqwest::Client, url: &str, dest: &Path) -> Result<(), FailedAsset> {
        let (status, message) = match fetch_to_file(client, url, dest, None).await {
            Ok(FetchOutcome::Updated { .. } | FetchOutcome::NotModified) => return Ok(()),
            Ok(FetchOutcome::NotFound) => (StatusCode::NOT_FOUND, "not found upstream".to_string()),
            Err(e) => (StatusCode::BAD_GATEWAY, format!("{e:#}")),
        };
        let failure = FailedAsset { at: Instant::now(), status, message };
        let mut failed = self.failed.lock().unwrap();
        if failed.len() >= 256 {
            failed.retain(|_, f| f.at.elapsed() < FAILED_ASSET_TTL);
        }
        failed.insert(url.to_string(), failure.clone());
        Err(failure)
    }
}

/// Streams `url` to `dest` atomically. JSON payloads are validated first so an
/// HTML error page never replaces a good cached index.
async fn fetch_to_file(client: &reqwest::Client, url: &str, dest: &Path, prev: Option<&FileStatus>) -> Result<FetchOutcome> {
    let mut req = client.get(url);
    if let Some(p) = prev {
        if let Some(etag) = &p.etag {
            req = req.header(header::IF_NONE_MATCH, etag);
        }
        if let Some(lm) = &p.last_modified {
            req = req.header(header::IF_MODIFIED_SINCE, lm);
        }
    }
    let mut resp = req.send().await.with_context(|| format!("GET {url}"))?;
    match resp.status() {
        reqwest::StatusCode::NOT_MODIFIED => return Ok(FetchOutcome::NotModified),
        reqwest::StatusCode::NOT_FOUND => return Ok(FetchOutcome::NotFound),
        s if !s.is_success() => bail!("upstream HTTP {s}"),
        _ => {}
    }
    if resp.content_length().is_some_and(|l| l > MAX_DOWNLOAD_BYTES) {
        bail!("upstream file larger than {MAX_DOWNLOAD_BYTES} bytes");
    }
    let hv = |h: header::HeaderName| resp.headers().get(h).and_then(|v| v.to_str().ok()).map(String::from);
    let etag = hv(header::ETAG);
    let last_modified = hv(header::LAST_MODIFIED);

    if let Some(parent) = dest.parent() {
        tokio::fs::create_dir_all(parent).await?;
    }
    let tmp = tmp_path(dest);
    let mut out = tokio::fs::File::create(&tmp).await?;
    let mut size: u64 = 0;
    let result: Result<()> = async {
        while let Some(chunk) = resp.chunk().await? {
            size += chunk.len() as u64;
            if size > MAX_DOWNLOAD_BYTES {
                bail!("upstream file larger than {MAX_DOWNLOAD_BYTES} bytes");
            }
            out.write_all(&chunk).await?;
        }
        out.flush().await?;
        out.sync_all().await?;
        Ok(())
    }
    .await;
    drop(out);
    if let Err(e) = result {
        let _ = tokio::fs::remove_file(&tmp).await;
        return Err(e);
    }
    if size == 0 {
        let _ = tokio::fs::remove_file(&tmp).await;
        bail!("upstream returned an empty body");
    }
    if dest.extension().is_some_and(|e| e == "json") {
        let bytes = tokio::fs::read(&tmp).await?;
        if serde_json::from_slice::<Value>(&bytes).is_err() {
            let _ = tokio::fs::remove_file(&tmp).await;
            bail!("upstream returned invalid JSON");
        }
    }
    tokio::fs::rename(&tmp, dest).await?;
    Ok(FetchOutcome::Updated { size, etag, last_modified })
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RefreshReport {
    pub ok: bool,
    pub started_at: i64,
    pub finished_at: i64,
    pub files: Vec<FileStatus>,
}

fn error(status: StatusCode, msg: &str) -> Response {
    (status, Json(json!({ "ok": false, "error": msg }))).into_response()
}

fn tmp_path(dest: &Path) -> PathBuf {
    let mut rnd = [0u8; 6];
    let _ = getrandom::fill(&mut rnd);
    let suffix: String = rnd.iter().map(|b| format!("{b:02x}")).collect();
    let name = dest.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    dest.with_file_name(format!(".{name}.{suffix}.tmp"))
}

async fn write_atomic(dest: &Path, bytes: &[u8]) -> std::io::Result<()> {
    let tmp = tmp_path(dest);
    tokio::fs::write(&tmp, bytes).await?;
    tokio::fs::rename(&tmp, dest).await
}

/// Splits a request path into safe segments: no `..`, no hidden files, no empty
/// segments, conservative charset. Returns `None` if anything looks off.
pub fn sanitize_path(path: &str) -> Option<Vec<&str>> {
    let path = path.trim_start_matches('/');
    if path.is_empty() || path.len() > 512 {
        return None;
    }
    let segs: Vec<&str> = path.split('/').collect();
    if segs.len() > 4 {
        return None;
    }
    for s in &segs {
        let ok = !s.is_empty()
            && s.len() <= 255
            && !s.starts_with('.')
            && s.chars().all(|c| c.is_ascii_alphanumeric() || "._-+@~".contains(c));
        if !ok {
            return None;
        }
    }
    Some(segs)
}

fn content_type(path: &str) -> &'static str {
    match path.rsplit('.').next().unwrap_or("") {
        "json" => "application/json",
        "pb" => "application/octet-stream",
        "apk" => "application/vnd.android.package-archive",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "webp" => "image/webp",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "ts" => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

/// Streams a file from disk with ETag / Last-Modified and 304 support.
pub async fn serve_file(path: &Path, name: &str, max_age: u32, req_headers: &HeaderMap) -> Response {
    let Ok(meta) = tokio::fs::metadata(path).await else {
        return error(StatusCode::NOT_FOUND, "not found");
    };
    if !meta.is_file() {
        return error(StatusCode::NOT_FOUND, "not found");
    }
    let mtime = meta.modified().ok();
    let mtime_ms = mtime.and_then(|t| t.duration_since(UNIX_EPOCH).ok()).map(|d| d.as_millis()).unwrap_or(0);
    let etag = format!("\"{:x}-{:x}\"", meta.len(), mtime_ms);
    let cache = format!("public, max-age={max_age}");
    let not_modified = req_headers
        .get(header::IF_NONE_MATCH)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.split(',').any(|t| t.trim() == etag || t.trim() == "*"));
    if not_modified {
        return (StatusCode::NOT_MODIFIED, [(header::ETAG, etag), (header::CACHE_CONTROL, cache)]).into_response();
    }
    let file = match tokio::fs::File::open(path).await {
        Ok(f) => f,
        Err(_) => return error(StatusCode::NOT_FOUND, "not found"),
    };
    let body = Body::from_stream(tokio_util::io::ReaderStream::new(file));
    let mut resp = Response::new(body);
    let h = resp.headers_mut();
    h.insert(header::CONTENT_TYPE, HeaderValue::from_static(content_type(name)));
    h.insert(header::CONTENT_LENGTH, HeaderValue::from(meta.len()));
    h.insert(header::CACHE_CONTROL, HeaderValue::from_str(&cache).unwrap());
    if let Ok(v) = HeaderValue::from_str(&etag) {
        h.insert(header::ETAG, v);
    }
    if let Some(t) = mtime {
        if let Ok(v) = HeaderValue::from_str(&httpdate::fmt_http_date(t)) {
            h.insert(header::LAST_MODIFIED, v);
        }
    }
    resp
}

// ── Custom extensions indexer ───────────────────────────────────────────────

fn is_extension_file(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".d.ts") || lower.starts_with('.') {
        return false;
    }
    [".apk", ".js", ".mjs", ".ts"].iter().any(|ext| lower.ends_with(ext))
}

/// Builds an Aniyomi-style `index.min.json` array from the custom extensions folder.
///
/// * `.ts` / `.js` / `.mjs` Kaniyomi extensions: metadata is read from the class
///   fields (`readonly id = '…'`, `name`, `lang`, `version`, `baseUrl`, …).
///   Files without an `id` (helpers, registries) are skipped.
/// * `.apk`: metadata is guessed from the standard file name
///   (`tachiyomi-en.foo-v1.4.2.apk`, `aniyomi-es.bar-v14.3.apk`).
/// * Optional sidecar `<stem>.json` next to any file overrides/extends fields.
pub fn build_custom_index(dir: &Path) -> Vec<Value> {
    let Ok(rd) = std::fs::read_dir(dir) else { return Vec::new() };
    let mut out: Vec<Value> = Vec::new();
    for entry in rd.flatten() {
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let file = entry.file_name().to_string_lossy().into_owned();
        if !is_extension_file(&file) || sanitize_path(&file).is_none() {
            continue;
        }
        let path = entry.path();
        let lower = file.to_ascii_lowercase();
        let mut obj = if lower.ends_with(".apk") {
            apk_entry(&file)
        } else {
            let Ok(src) = std::fs::read_to_string(&path) else { continue };
            match script_entry(&file, &src) {
                Some(o) => o,
                None => continue,
            }
        };
        obj.insert("size".into(), json!(meta.len()));
        let modified = meta
            .modified()
            .ok()
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        obj.insert("modifiedAt".into(), json!(modified));
        // Sidecar overrides.
        let stem = file.rsplit_once('.').map(|(s, _)| s).unwrap_or(&file);
        if let Ok(bytes) = std::fs::read(dir.join(format!("{stem}.json"))) {
            match serde_json::from_slice::<Value>(&bytes) {
                Ok(Value::Object(over)) => obj.extend(over),
                _ => tracing::warn!(file = %format!("{stem}.json"), "ignoring invalid sidecar JSON"),
            }
        }
        out.push(Value::Object(obj));
    }
    out.sort_by(|a, b| {
        let k = |v: &Value| v.get("name").and_then(Value::as_str).unwrap_or("").to_ascii_lowercase();
        k(a).cmp(&k(b))
    });
    out
}

/// `1.4.190` → 10_400_190-ish monotonic code (major*1e6 + minor*1e3 + patch, clamped).
fn version_code(version: &str) -> i64 {
    let mut parts = version.split(['.', '-', '+']).map(|p| p.parse::<i64>().unwrap_or(0));
    let (a, b, c) = (parts.next().unwrap_or(0), parts.next().unwrap_or(0), parts.next().unwrap_or(0));
    a.clamp(0, 9_999) * 1_000_000 + b.clamp(0, 999) * 1_000 + c.clamp(0, 999)
}

fn apk_entry(file: &str) -> Map<String, Value> {
    let stem = file.strip_suffix(".apk").or_else(|| file.strip_suffix(".APK")).unwrap_or(file);
    // tachiyomi-en.mangadex-v1.4.190  |  aniyomi-es.animeflv-v14.12
    let (kind, rest) = if let Some(r) = stem.strip_prefix("tachiyomi-") {
        ("manga", Some(r))
    } else if let Some(r) = stem.strip_prefix("aniyomi-") {
        ("anime", Some(r))
    } else {
        ("manga", None)
    };
    let mut lang = "all".to_string();
    let mut short = stem.to_string();
    let mut version = "0".to_string();
    if let Some(rest) = rest {
        let (body, ver) = match rest.rsplit_once("-v") {
            Some((b, v)) => (b, v),
            None => (rest, "0"),
        };
        version = ver.to_string();
        if let Some((l, n)) = body.split_once('.') {
            lang = l.to_string();
            short = n.to_string();
        } else {
            short = body.to_string();
        }
    }
    let pkg = match rest {
        Some(_) if kind == "anime" => format!("eu.kanade.tachiyomi.animeextension.{lang}.{short}"),
        Some(_) => format!("eu.kanade.tachiyomi.extension.{lang}.{short}"),
        None => format!("kaniyomi.custom.{}", slug(&short)),
    };
    let prefix = if kind == "anime" { "Aniyomi" } else { "Tachiyomi" };
    let mut o = Map::new();
    o.insert("name".into(), json!(format!("{prefix}: {short}")));
    o.insert("pkg".into(), json!(pkg));
    o.insert("apk".into(), json!(file));
    o.insert("lang".into(), json!(lang));
    o.insert("code".into(), json!(version_code(&version)));
    o.insert("version".into(), json!(version));
    o.insert("nsfw".into(), json!(0));
    o.insert("type".into(), json!(kind));
    o.insert("kind".into(), json!("apk"));
    o.insert("sources".into(), json!([]));
    o
}

fn script_entry(file: &str, src: &str) -> Option<Map<String, Value>> {
    let id = string_field(src, "id")?;
    let name = string_field(src, "name").unwrap_or_else(|| id.clone());
    let lang = string_field(src, "lang").unwrap_or_else(|| "all".into());
    let version = string_field(src, "version").unwrap_or_else(|| "1.0.0".into());
    let base_url = string_field(src, "baseUrl").unwrap_or_default();
    let is_anime = src.contains("KaniyomiAnimeSource")
        || string_field(src, "type").as_deref() == Some("anime");
    let nsfw = bool_field(src, "nsfw").unwrap_or(false);
    let mut o = Map::new();
    o.insert("name".into(), json!(format!("Kaniyomi: {name}")));
    o.insert("pkg".into(), json!(format!("kaniyomi.custom.{}", slug(&id))));
    o.insert("apk".into(), json!(file));
    o.insert("lang".into(), json!(lang));
    o.insert("code".into(), json!(version_code(&version)));
    o.insert("version".into(), json!(version));
    o.insert("nsfw".into(), json!(if nsfw { 1 } else { 0 }));
    o.insert("type".into(), json!(if is_anime { "anime" } else { "manga" }));
    o.insert("kind".into(), json!("script"));
    if let Some(d) = string_field(src, "description") {
        o.insert("description".into(), json!(d));
    }
    o.insert("sources".into(), json!([{ "name": name, "lang": lang, "id": id, "baseUrl": base_url }]));
    Some(o)
}

fn slug(s: &str) -> String {
    s.chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
        .collect::<String>()
        .trim_matches('-')
        .to_string()
}

fn is_ident(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '$'
}

/// Finds `key` as a standalone identifier (not `this.key`) followed by `=` or
/// `: Type =` / `:` and returns the literal right after it.
fn find_assignment<'a>(src: &'a str, key: &str, require_readonly: bool) -> Option<&'a str> {
    for (idx, _) in src.match_indices(key) {
        let before = &src[..idx];
        let prev = before.chars().next_back();
        if prev.is_some_and(|c| is_ident(c) || c == '.') {
            continue;
        }
        if require_readonly && !before.trim_end().ends_with("readonly") {
            continue;
        }
        let after = &src[idx + key.len()..];
        if after.chars().next().is_some_and(is_ident) {
            continue;
        }
        let mut rest = after.trim_start();
        if let Some(r) = rest.strip_prefix('?') {
            rest = r.trim_start();
        }
        if let Some(r) = rest.strip_prefix(':') {
            let r = r.trim_start();
            if r.starts_with(['\'', '"', '`']) || r.starts_with("true") || r.starts_with("false") {
                return Some(r);
            }
            // `: Type = value` — skip the annotation up to `=` on the same line.
            let line_end = r.find(['\n', ';']).unwrap_or(r.len());
            let eq = r[..line_end].find('=')?;
            rest = &r[eq..];
        }
        if let Some(r) = rest.strip_prefix('=') {
            if r.starts_with(['=', '>']) {
                continue;
            }
            return Some(r.trim_start());
        }
    }
    None
}

fn string_field(src: &str, key: &str) -> Option<String> {
    let lit = find_assignment(src, key, true).or_else(|| find_assignment(src, key, false))?;
    let quote = lit.chars().next().filter(|c| matches!(c, '\'' | '"' | '`'))?;
    let mut out = String::new();
    let mut chars = lit[1..].chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' => out.push(chars.next()?),
            c if c == quote => {
                if quote == '`' && out.contains("${") {
                    return None;
                }
                return Some(out);
            }
            '\n' if quote != '`' => return None,
            c => out.push(c),
        }
    }
    None
}

fn bool_field(src: &str, key: &str) -> Option<bool> {
    let lit = find_assignment(src, key, true).or_else(|| find_assignment(src, key, false))?;
    if lit.starts_with("true") {
        Some(true)
    } else if lit.starts_with("false") {
        Some(false)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE_TS: &str = r#"
/**
 * Mangapill (English) — the id = 'not-this' in a comment is ignored only if a readonly exists.
 */
import { KaniyomiMangaSource } from '../../packages/extension-sdk';
export class MangapillEnSource extends KaniyomiMangaSource {
  readonly id = 'mangapill-en';
  readonly name = 'Mangapill';
  readonly lang: string = "en";
  readonly version = '1.2.3';
  readonly baseUrl = 'https://mangapill.com';
  readonly description = 'It\'s fast';
  private get imageHeaders() { return { Referer: `${this.baseUrl}/` }; }
}
"#;

    #[test]
    fn parses_kaniyomi_ts_extension() {
        let o = script_entry("mangapill-en.ts", SAMPLE_TS).unwrap();
        assert_eq!(o["name"], "Kaniyomi: Mangapill");
        assert_eq!(o["pkg"], "kaniyomi.custom.mangapill-en");
        assert_eq!(o["lang"], "en");
        assert_eq!(o["version"], "1.2.3");
        assert_eq!(o["code"], 1_002_003);
        assert_eq!(o["type"], "manga");
        assert_eq!(o["description"], "It's fast");
        assert_eq!(o["sources"][0]["baseUrl"], "https://mangapill.com");
        assert_eq!(o["sources"][0]["id"], "mangapill-en");
        // Files without an id (helpers, index.ts registries) are skipped.
        assert!(script_entry("index.ts", "export * from './a';").is_none());
    }

    #[test]
    fn parses_apk_file_names() {
        let o = apk_entry("tachiyomi-en.mangadex-v1.4.190.apk");
        assert_eq!(o["pkg"], "eu.kanade.tachiyomi.extension.en.mangadex");
        assert_eq!(o["lang"], "en");
        assert_eq!(o["version"], "1.4.190");
        let o = apk_entry("aniyomi-es.animeflv-v14.12.apk");
        assert_eq!(o["pkg"], "eu.kanade.tachiyomi.animeextension.es.animeflv");
        assert_eq!(o["type"], "anime");
        let o = apk_entry("My Thing.apk");
        assert_eq!(o["pkg"], "kaniyomi.custom.my-thing");
    }

    #[test]
    fn custom_index_scans_dir_with_sidecars() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("mangapill-en.ts"), SAMPLE_TS).unwrap();
        std::fs::write(dir.path().join("helpers.ts"), "export const x = 1;").unwrap();
        std::fs::write(dir.path().join("types.d.ts"), "readonly id = 'nope'").unwrap();
        std::fs::write(dir.path().join("aniyomi-es.foo-v1.0.apk"), b"PK").unwrap();
        std::fs::write(dir.path().join("aniyomi-es.foo-v1.0.json"), r#"{"nsfw":1,"name":"Aniyomi: Foo"}"#).unwrap();
        std::fs::write(dir.path().join("README.md"), "hi").unwrap();
        let idx = build_custom_index(dir.path());
        assert_eq!(idx.len(), 2, "{idx:#?}");
        assert_eq!(idx[0]["name"], "Aniyomi: Foo");
        assert_eq!(idx[0]["nsfw"], 1);
        assert_eq!(idx[0]["size"], 2);
        assert_eq!(idx[1]["pkg"], "kaniyomi.custom.mangapill-en");
    }

    #[test]
    fn path_sanitizer_blocks_traversal() {
        assert_eq!(sanitize_path("index.pb"), Some(vec!["index.pb"]));
        assert_eq!(sanitize_path("apk/tachiyomi-en.x-v1.apk"), Some(vec!["apk", "tachiyomi-en.x-v1.apk"]));
        for bad in ["../etc/passwd", "apk/../../x", ".meta.json", "a//b", "", "a/b/c/d/e", "a b", "a\\b", "%2e%2e"] {
            assert_eq!(sanitize_path(bad), None, "{bad}");
        }
    }

    #[test]
    fn extra_sources_parse() {
        let s = parse_extra_sources("mine|https://example.com/repo/index.min.json; bad name|https://x/y.json;custom|https://x/i.json");
        assert_eq!(s.len(), 1);
        assert_eq!(s[0].name, "mine");
        assert_eq!(s[0].base_url, "https://example.com/repo");
        assert_eq!(s[0].files[0].path, "index.min.json");
    }

    #[tokio::test]
    async fn serves_cached_file_with_etag_and_custom_index() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("mirror");
        let custom = dir.path().join("custom-extensions");
        let m = Mirror::new(MirrorConfig {
            enabled: false,
            root: root.clone(),
            custom_dir: custom.clone(),
            interval_mins: 60,
            cache_assets: false,
            sources: default_sources(),
        })
        .unwrap();
        std::fs::create_dir_all(root.join("yuzono-anime")).unwrap();
        std::fs::write(root.join("yuzono-anime/index.min.json"), b"[]").unwrap();

        let r = m.serve("yuzono-anime", "index.min.json", &HeaderMap::new()).await;
        assert_eq!(r.status(), StatusCode::OK);
        assert_eq!(r.headers()[header::CONTENT_TYPE], "application/json");
        let etag = r.headers()[header::ETAG].clone();
        let mut h = HeaderMap::new();
        h.insert(header::IF_NONE_MATCH, etag);
        assert_eq!(m.serve("yuzono-anime", "index.min.json", &h).await.status(), StatusCode::NOT_MODIFIED);

        assert_eq!(m.serve("nope", "index.pb", &HeaderMap::new()).await.status(), StatusCode::NOT_FOUND);
        assert_eq!(m.serve("keiyoushi", "../x", &HeaderMap::new()).await.status(), StatusCode::BAD_REQUEST);
        // Untracked, asset caching off → 404 without touching the network.
        assert_eq!(m.serve("keiyoushi", "apk/x.apk", &HeaderMap::new()).await.status(), StatusCode::NOT_FOUND);

        std::fs::write(custom.join("mangapill-en.ts"), SAMPLE_TS).unwrap();
        let r = m.serve("custom", "index.json", &HeaderMap::new()).await;
        assert_eq!(r.status(), StatusCode::OK);
        let r = m.serve("custom", "apk/mangapill-en.ts", &HeaderMap::new()).await;
        assert_eq!(r.status(), StatusCode::OK);
    }

    /// Fake upstream that counts its requests and takes a while to answer them.
    async fn slow_upstream() -> (String, Arc<Mutex<Vec<String>>>) {
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        let app = axum::Router::new().fallback(move |uri: axum::http::Uri| async move {
            log.lock().unwrap().push(uri.path().to_string());
            tokio::time::sleep(Duration::from_millis(150)).await;
            match uri.path() {
                "/icon/ok.png" => (StatusCode::OK, "PNG"),
                "/icon/down.png" => (StatusCode::SERVICE_UNAVAILABLE, ""),
                _ => (StatusCode::NOT_FOUND, ""),
            }
        });
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        (url, seen)
    }

    fn asset_mirror(dir: &Path, upstream: &str) -> Arc<Mirror> {
        let cfg = MirrorConfig {
            enabled: false,
            root: dir.join("mirror"),
            custom_dir: dir.join("custom"),
            interval_mins: 60,
            cache_assets: true,
            sources: vec![MirrorSource::new("repo", upstream, "index.min.json")],
        };
        Arc::new(Mirror::new(cfg).unwrap())
    }

    async fn serve_many(m: &Arc<Mirror>, path: &'static str, clients: usize) -> Vec<StatusCode> {
        let mut tasks = tokio::task::JoinSet::new();
        for _ in 0..clients {
            let m = m.clone();
            tasks.spawn(async move { m.serve("repo", path, &HeaderMap::new()).await.status() });
        }
        tasks.join_all().await
    }

    #[tokio::test]
    async fn assets_are_fetched_once_for_everyone() {
        let dir = tempfile::tempdir().unwrap();
        let (url, seen) = slow_upstream().await;
        let m = asset_mirror(dir.path(), &url);
        assert_eq!(serve_many(&m, "icon/ok.png", 20).await, [StatusCode::OK; 20]);
        assert_eq!(*seen.lock().unwrap(), ["/icon/ok.png"]);
        assert!(m.assets.running.lock().unwrap().is_empty());
        assert!(m.assets.failed.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn failed_assets_are_not_asked_for_again_for_a_while() {
        let dir = tempfile::tempdir().unwrap();
        let (url, seen) = slow_upstream().await;
        let m = asset_mirror(dir.path(), &url);
        for (path, status) in [("icon/none.png", StatusCode::NOT_FOUND), ("icon/down.png", StatusCode::BAD_GATEWAY)] {
            seen.lock().unwrap().clear();
            assert_eq!(serve_many(&m, path, 10).await, [status; 10]);
            assert_eq!(serve_many(&m, path, 1).await, [status]);
            assert_eq!(seen.lock().unwrap().len(), 1, "{path}");

            let key = format!("{url}/{path}");
            let Some(expired) = Instant::now().checked_sub(FAILED_ASSET_TTL) else { continue };
            m.assets.failed.lock().unwrap().get_mut(&key).unwrap().at = expired;
            serve_many(&m, path, 1).await;
            assert_eq!(seen.lock().unwrap().len(), 2, "{path}");
        }
    }

    #[tokio::test]
    async fn a_fetch_goes_on_when_the_client_leaves() {
        let dir = tempfile::tempdir().unwrap();
        let (url, seen) = slow_upstream().await;
        let m = asset_mirror(dir.path(), &url);
        let headers = HeaderMap::new();
        let left = tokio::time::timeout(Duration::from_millis(50), m.serve("repo", "icon/ok.png", &headers)).await;
        assert!(left.is_err());
        assert_eq!(serve_many(&m, "icon/ok.png", 3).await, [StatusCode::OK; 3]);
        assert_eq!(seen.lock().unwrap().len(), 1);
    }
}
