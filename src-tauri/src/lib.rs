//! Kaniyomi Desktop — Rust + Tauri v2 core.
//!
//! Every method of `KaniyomiApi` (shared/types.ts) is a Tauri command below; `bridge.js` is
//! injected as an `initialization_script` and maps `window.kaniyomi.*` onto them, so the React
//! frontend runs unchanged.

#[cfg(any(target_os = "android", test))]
pub mod android;
pub mod db;
// Desktop: persistent bun/node child process. Android: no child processes — a lightweight stub
// with the same API (native extensions run in the WebView runtime + the Rust `/fetch` proxy).
#[cfg(not(target_os = "android"))]
pub mod ext_host;
#[cfg(target_os = "android")]
#[path = "ext_host_android.rs"]
pub mod ext_host;
// Desktop test builds exercise the Android stub too.
#[cfg(all(test, not(target_os = "android")))]
#[path = "ext_host_android.rs"]
mod ext_host_android;
pub mod models;
pub mod proxy;
pub mod repo_parsers;
pub mod suwayomi;
pub mod updater;

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{Emitter, Manager, RunEvent};

use crate::db::Database;
use crate::ext_host::{EventSink, ExtHost, DEFAULT_TIMEOUT};
use crate::models::{
    AppSettings, ExternalRepoConfig, ExternalRepoExtension, LibraryEntry, ProgressEntry, ProgressInput,
    SuwayomiStatus,
};
use crate::suwayomi::{is_suwayomi_source_id, SuwayomiClient};

/// The `window.kaniyomi` bridge, injected before any page script runs.
pub const BRIDGE_JS: &str = include_str!("bridge.js");

type CmdResult<T> = Result<T, String>;

pub struct AppState {
    pub db: Database,
    pub ext_host: Arc<ExtHost>,
    pub suwayomi: SuwayomiClient,
    pub http: reqwest::Client,
    pub proxy_base_url: String,
    pub default_user_dir: PathBuf,
    pub proxy: Mutex<Option<proxy::ProxyHandle>>,
}

impl AppState {
    fn settings(&self) -> CmdResult<AppSettings> {
        self.db.get_settings()
    }

    fn user_dir(&self, settings: &AppSettings) -> PathBuf {
        expand_user_dir(&settings.user_extensions_dir, &self.default_user_dir)
    }
}

/// `~` / empty-string handling for `userExtensionsDir`.
pub fn expand_user_dir(raw: &str, default: &Path) -> PathBuf {
    let raw = raw.trim();
    if raw.is_empty() {
        return default.to_path_buf();
    }
    if raw == "~" || raw.starts_with("~/") || raw.starts_with("~\\") {
        let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" });
        if let Some(home) = home {
            let rest = raw[1..].trim_start_matches(['/', '\\']);
            return if rest.is_empty() { PathBuf::from(home) } else { PathBuf::from(home).join(rest) };
        }
    }
    PathBuf::from(raw)
}

/// Opens an `http(s)` / `mailto` URL with the system handler.
#[cfg(desktop)]
fn system_open_url(url: &str) -> CmdResult<()> {
    open::that_detached(url).map_err(|e| format!("Cannot open URL: {e}"))
}

#[cfg(target_os = "android")]
fn system_open_url(url: &str) -> CmdResult<()> {
    android::open_url(url)
}

#[cfg(target_os = "ios")]
fn system_open_url(url: &str) -> CmdResult<()> {
    Err(format!("Opening external URLs is not supported on iOS yet ({url})"))
}

/// Reveals a folder in the system file manager (desktop only).
#[cfg(desktop)]
fn system_open_folder(dir: &Path) -> CmdResult<()> {
    open::that_detached(dir).map_err(|e| format!("Cannot open {}: {e}", dir.display()))
}

#[cfg(mobile)]
fn system_open_folder(dir: &Path) -> CmdResult<()> {
    Err(format!(
        "En Android no hay un explorador de archivos para esta carpeta: las extensiones viven en el \
         almacenamiento privado de la app ({}). Instálalas desde «Extensiones» o compártelas como archivo.",
        dir.display()
    ))
}

// ============================================================================ App & environment

#[tauri::command]
async fn get_app_info(app: tauri::AppHandle, state: tauri::State<'_, AppState>) -> CmdResult<Value> {
    let settings = state.settings()?;
    Ok(json!({
        "name": app.package_info().name.clone(),
        "version": app.package_info().version.to_string(),
        "platform": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "proxyBaseUrl": state.proxy_base_url,
        "userExtensionsDir": state.user_dir(&settings).to_string_lossy(),
    }))
}

#[tauri::command]
async fn get_settings(state: tauri::State<'_, AppState>) -> CmdResult<AppSettings> {
    state.settings()
}

#[tauri::command]
async fn update_settings(state: tauri::State<'_, AppState>, patch: Value) -> CmdResult<AppSettings> {
    let before = state.settings()?;
    let after = state.db.update_settings(&patch)?;
    suwayomi::set_bridge_auth(&after.suwayomi_url, &after.suwayomi_token);
    if before.user_extensions_dir != after.user_extensions_dir {
        let dir = state.user_dir(&after);
        if let Err(e) = state.ext_host.set_user_dir(dir).await {
            log::warn!("[settings] extension host did not accept the new folder: {e}");
        }
    }
    if before.proxy_port != after.proxy_port {
        log::info!("[settings] proxyPort changed to {} — applies on next launch", after.proxy_port);
    }
    Ok(after)
}

#[tauri::command]
async fn open_external_url(url: String) -> CmdResult<()> {
    let parsed = url::Url::parse(url.trim()).map_err(|_| format!("Invalid URL \"{url}\""))?;
    if !matches!(parsed.scheme(), "http" | "https" | "mailto") {
        return Err(format!("Refusing to open URL with scheme \"{}\"", parsed.scheme()));
    }
    system_open_url(parsed.as_str())
}

#[tauri::command]
async fn open_extensions_folder(state: tauri::State<'_, AppState>) -> CmdResult<()> {
    let dir = state.user_dir(&state.settings()?);
    std::fs::create_dir_all(&dir).map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;
    system_open_folder(&dir)
}

// ============================================================================ Extensions

async fn collect_extensions(state: &AppState, force_suwayomi: bool) -> CmdResult<Vec<Value>> {
    let settings = state.settings()?;
    let states = state.db.get_extension_states()?;
    let native = state
        .ext_host
        .request("listExtensions", json!({}), Duration::from_secs(60))
        .await;

    let mut out: Vec<Value> = Vec::new();
    let native_err = match native {
        Ok(Value::Array(list)) => {
            out.extend(list);
            None
        }
        Ok(other) => Some(format!("Unexpected extension list: {other}")),
        Err(e) => Some(e),
    };

    if settings.suwayomi_enabled {
        match state.suwayomi.list_extension_metas(&settings.suwayomi_url, force_suwayomi).await {
            Ok(list) => out.extend(list),
            Err(e) => log::warn!("[suwayomi] cannot list sources: {e}"),
        }
    }
    if let Some(err) = native_err {
        if out.is_empty() {
            return Err(err);
        }
        log::warn!("[ext-host] {err}");
    }
    for meta in out.iter_mut() {
        let id = meta["id"].as_str().unwrap_or_default().to_string();
        let enabled = states.get(&id).copied().unwrap_or(true);
        meta["enabled"] = Value::Bool(enabled);
    }
    Ok(out)
}

#[tauri::command]
async fn list_extensions(state: tauri::State<'_, AppState>) -> CmdResult<Vec<Value>> {
    collect_extensions(&state, false).await
}

#[tauri::command]
async fn reload_extensions(state: tauri::State<'_, AppState>) -> CmdResult<Vec<Value>> {
    let first = state
        .ext_host
        .request("reloadExtensions", json!({}), DEFAULT_TIMEOUT)
        .await;
    if let Err(e) = first {
        // A wedged / crash-looping host gets a clean restart on explicit reload.
        log::warn!("[ext-host] reload failed ({e}); restarting the host");
        state.ext_host.restart().await;
    }
    collect_extensions(&state, true).await
}

#[tauri::command]
async fn toggle_extension(state: tauri::State<'_, AppState>, id: String, enabled: bool) -> CmdResult<Vec<Value>> {
    if id.trim().is_empty() {
        return Err("Extension id is required".into());
    }
    state.db.set_extension_enabled(&id, enabled)?;
    collect_extensions(&state, false).await
}

#[tauri::command]
async fn get_extension_source_code(state: tauri::State<'_, AppState>, id: String) -> CmdResult<Value> {
    if is_suwayomi_source_id(&id) {
        return Err("Suwayomi sources are compiled Kotlin extensions; there is no local source code to show".into());
    }
    state
        .ext_host
        .request("getExtensionSourceCode", json!({ "id": id }), Duration::from_secs(30))
        .await
}

#[tauri::command]
async fn scaffold_extension(state: tauri::State<'_, AppState>, input: Value) -> CmdResult<Value> {
    let mut res = state
        .ext_host
        .request("scaffoldExtension", json!({ "input": input }), Duration::from_secs(60))
        .await?;
    if let Some(ext) = res.get_mut("extension") {
        let id = ext["id"].as_str().unwrap_or_default().to_string();
        let enabled = state.db.get_extension_states()?.get(&id).copied().unwrap_or(true);
        ext["enabled"] = Value::Bool(enabled);
    }
    Ok(res)
}

#[tauri::command]
async fn install_shared_extension(state: tauri::State<'_, AppState>, input: Value) -> CmdResult<Value> {
    let raw_name = input
        .get("fileName")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim();
    let code = input
        .get("code")
        .and_then(Value::as_str)
        .ok_or_else(|| "Extension code is required".to_string())?;
    if code.trim().is_empty() || code.len() > 512 * 1024 {
        return Err("Invalid extension code size".into());
    }
    let clean_stem: String = raw_name
        .trim_end_matches(".ts")
        .trim_end_matches(".js")
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect();
    let safe_stem = clean_stem.trim_matches('-');
    if safe_stem.is_empty() {
        return Err("Invalid extension filename".into());
    }
    let ext_suffix = if raw_name.ends_with(".js") { "js" } else { "ts" };
    let settings = state.settings()?;
    let user_dir = state.user_dir(&settings);
    std::fs::create_dir_all(&user_dir).map_err(|e| format!("Cannot create extensions dir: {e}"))?;
    let target = user_dir.join(format!("{safe_stem}.{ext_suffix}"));
    std::fs::write(&target, code).map_err(|e| format!("Cannot write shared extension: {e}"))?;

    let all = state
        .ext_host
        .request("reloadExtensions", json!({}), DEFAULT_TIMEOUT)
        .await
        .ok();
    let target_str = target.to_string_lossy().into_owned();
    let loaded_ext = all
        .as_ref()
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter()
                .find(|e| e.get("filePath").and_then(Value::as_str) == Some(target_str.as_str()))
                .cloned()
        });
    Ok(json!({
        "filePath": target_str,
        "extension": loaded_ext,
    }))
}

// ============================================================================ Source operations

fn page_or_default(page: Option<f64>) -> i64 {
    page.filter(|p| p.is_finite() && *p >= 1.0).map(|p| p as i64).unwrap_or(1)
}

async fn host_op(state: &AppState, method: &str, params: Value) -> CmdResult<Value> {
    state.ext_host.request(method, params, DEFAULT_TIMEOUT).await
}

#[tauri::command]
async fn get_popular(state: tauri::State<'_, AppState>, source_id: String, page: Option<f64>) -> CmdResult<Value> {
    let page = page_or_default(page);
    if is_suwayomi_source_id(&source_id) {
        let s = state.settings()?;
        return state.suwayomi.fetch_source_manga(&s.suwayomi_url, &source_id, "POPULAR", page, None).await;
    }
    host_op(&state, "getPopular", json!({ "sourceId": source_id, "page": page })).await
}

#[tauri::command]
async fn get_latest(state: tauri::State<'_, AppState>, source_id: String, page: Option<f64>) -> CmdResult<Value> {
    let page = page_or_default(page);
    if is_suwayomi_source_id(&source_id) {
        let s = state.settings()?;
        return state.suwayomi.fetch_source_manga(&s.suwayomi_url, &source_id, "LATEST", page, None).await;
    }
    host_op(&state, "getLatest", json!({ "sourceId": source_id, "page": page })).await
}

#[tauri::command]
async fn search(
    state: tauri::State<'_, AppState>,
    source_id: String,
    query: Option<String>,
    page: Option<f64>,
) -> CmdResult<Value> {
    let page = page_or_default(page);
    let query = query.unwrap_or_default();
    if is_suwayomi_source_id(&source_id) {
        let s = state.settings()?;
        return state
            .suwayomi
            .fetch_source_manga(&s.suwayomi_url, &source_id, "SEARCH", page, Some(&query))
            .await;
    }
    host_op(&state, "search", json!({ "sourceId": source_id, "query": query, "page": page })).await
}

#[tauri::command]
async fn get_details(state: tauri::State<'_, AppState>, source_id: String, media_url: String) -> CmdResult<Value> {
    if is_suwayomi_source_id(&source_id) {
        let s = state.settings()?;
        return state.suwayomi.get_details(&s.suwayomi_url, &source_id, &media_url).await;
    }
    host_op(&state, "getDetails", json!({ "sourceId": source_id, "mediaUrl": media_url })).await
}

#[tauri::command]
async fn get_chapters_or_episodes(
    state: tauri::State<'_, AppState>,
    source_id: String,
    media_url: String,
) -> CmdResult<Value> {
    if is_suwayomi_source_id(&source_id) {
        let s = state.settings()?;
        return state.suwayomi.get_chapters(&s.suwayomi_url, &source_id, &media_url).await;
    }
    host_op(&state, "getChaptersOrEpisodes", json!({ "sourceId": source_id, "mediaUrl": media_url })).await
}

#[tauri::command]
async fn get_manga_pages(state: tauri::State<'_, AppState>, source_id: String, chapter_url: String) -> CmdResult<Value> {
    if is_suwayomi_source_id(&source_id) {
        let s = state.settings()?;
        return state.suwayomi.get_pages(&s.suwayomi_url, &chapter_url).await;
    }
    host_op(&state, "getMangaPages", json!({ "sourceId": source_id, "chapterUrl": chapter_url })).await
}

#[tauri::command]
async fn get_anime_videos(state: tauri::State<'_, AppState>, source_id: String, episode_url: String) -> CmdResult<Value> {
    if is_suwayomi_source_id(&source_id) {
        return Err("Suwayomi sources are manga-only".into());
    }
    host_op(&state, "getAnimeVideos", json!({ "sourceId": source_id, "episodeUrl": episode_url })).await
}

// ============================================================================ Extension Studio

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TestParams {
    source_id: String,
    step: String,
    #[serde(default)]
    query: Option<String>,
    #[serde(default)]
    target_url: Option<String>,
}

async fn suwayomi_test(state: &AppState, p: &TestParams) -> Value {
    let s = match state.settings() {
        Ok(s) => s,
        Err(e) => return json!({ "step": p.step, "ok": false, "durationMs": 0, "error": e }),
    };
    let base = s.suwayomi_url.as_str();
    let sw = &state.suwayomi;
    let started = Instant::now();
    let first_media = || async {
        let page = sw.fetch_source_manga(base, &p.source_id, "POPULAR", 1, None).await?;
        page["items"][0]["url"]
            .as_str()
            .map(String::from)
            .ok_or_else(|| "getPopular() returned no items — provide a targetUrl".to_string())
    };
    let target = p.target_url.clone().filter(|t| !t.trim().is_empty());
    let result: Result<(Value, Instant), String> = async {
        match p.step.as_str() {
            "popular" => Ok((sw.fetch_source_manga(base, &p.source_id, "POPULAR", 1, None).await?, started)),
            "latest" => Ok((sw.fetch_source_manga(base, &p.source_id, "LATEST", 1, None).await?, started)),
            "search" => {
                let q = p.query.clone().filter(|q| !q.trim().is_empty()).unwrap_or_else(|| "one piece".into());
                Ok((sw.fetch_source_manga(base, &p.source_id, "SEARCH", 1, Some(&q)).await?, started))
            }
            "details" => {
                let url = match target { Some(t) => t, None => first_media().await? };
                let t0 = Instant::now();
                Ok((sw.get_details(base, &p.source_id, &url).await?, t0))
            }
            "chapters" => {
                let url = match target { Some(t) => t, None => first_media().await? };
                let t0 = Instant::now();
                Ok((sw.get_chapters(base, &p.source_id, &url).await?, t0))
            }
            "content" => {
                let url = match target {
                    Some(t) => t,
                    None => {
                        let ch = sw.get_chapters(base, &p.source_id, &first_media().await?).await?;
                        ch[0]["url"].as_str().map(String::from).ok_or("No chapters found — provide a targetUrl")?
                    }
                };
                let t0 = Instant::now();
                Ok((sw.get_pages(base, &url).await?, t0))
            }
            other => Err(format!("Unknown test step \"{other}\"")),
        }
    }
    .await;
    match result {
        Ok((data, t0)) => json!({ "step": p.step, "ok": true, "durationMs": t0.elapsed().as_millis() as u64, "data": data }),
        Err(e) => json!({ "step": p.step, "ok": false, "durationMs": started.elapsed().as_millis() as u64, "error": e }),
    }
}

#[tauri::command]
async fn run_extension_test(state: tauri::State<'_, AppState>, params: Value) -> CmdResult<Value> {
    let p: TestParams = serde_json::from_value(params.clone()).map_err(|e| format!("Invalid test parameters: {e}"))?;
    if is_suwayomi_source_id(&p.source_id) {
        return Ok(suwayomi_test(&state, &p).await);
    }
    match state
        .ext_host
        .request("runExtensionTest", params, Duration::from_secs(180))
        .await
    {
        Ok(v) => Ok(v),
        Err(e) => Ok(json!({ "step": p.step, "ok": false, "durationMs": 0, "error": e })),
    }
}

// ============================================================================ Library & progress

#[tauri::command]
async fn get_library(state: tauri::State<'_, AppState>) -> CmdResult<Vec<LibraryEntry>> {
    state.db.get_library()
}

#[tauri::command]
async fn add_to_library(
    state: tauri::State<'_, AppState>,
    item: Value,
    category: Option<String>,
) -> CmdResult<LibraryEntry> {
    state.db.add_to_library(&item, category.as_deref())
}

#[tauri::command]
async fn remove_from_library(state: tauri::State<'_, AppState>, media_id: String) -> CmdResult<()> {
    state.db.remove_from_library(&media_id)
}

#[tauri::command]
async fn is_in_library(state: tauri::State<'_, AppState>, media_id: String) -> CmdResult<bool> {
    state.db.is_in_library(&media_id)
}

#[tauri::command]
async fn get_history(state: tauri::State<'_, AppState>, limit: Option<f64>) -> CmdResult<Vec<ProgressEntry>> {
    state.db.get_history(limit.filter(|l| l.is_finite()).map(|l| l as i64))
}

#[tauri::command]
async fn get_progress_for_media(state: tauri::State<'_, AppState>, media_id: String) -> CmdResult<Vec<ProgressEntry>> {
    state.db.get_progress_for_media(&media_id)
}

#[tauri::command]
async fn save_progress(state: tauri::State<'_, AppState>, entry: ProgressInput) -> CmdResult<ProgressEntry> {
    state.db.save_progress(entry)
}

// ============================================================================ External repositories

#[tauri::command]
async fn list_external_repos(state: tauri::State<'_, AppState>) -> CmdResult<Vec<ExternalRepoConfig>> {
    state.db.list_external_repos()
}

#[derive(Debug, Deserialize)]
struct AddRepoInput {
    name: String,
    url: String,
    #[serde(rename = "type")]
    media_type: String,
}

#[tauri::command]
async fn add_external_repo(state: tauri::State<'_, AppState>, input: AddRepoInput) -> CmdResult<ExternalRepoConfig> {
    let format = repo_parsers::guess_repo_format(&input.url);
    state.db.add_external_repo(&input.name, &input.url, &input.media_type, format)
}

#[tauri::command]
async fn remove_external_repo(state: tauri::State<'_, AppState>, repo_id: String) -> CmdResult<()> {
    state.db.remove_external_repo(&repo_id)
}

#[tauri::command]
async fn fetch_external_repo_catalog(
    state: tauri::State<'_, AppState>,
    repo_id: String,
) -> CmdResult<Vec<ExternalRepoExtension>> {
    let repo = state
        .db
        .get_external_repo(&repo_id)?
        .ok_or_else(|| format!("Unknown repository \"{repo_id}\""))?;
    let r = repo_parsers::RepoRef {
        id: repo.id,
        name: repo.name,
        url: repo.url,
        media_type: repo.media_type,
    };
    repo_parsers::fetch_repo_catalog(&state.http, &r).await
}

// ============================================================================ Suwayomi

#[tauri::command]
async fn test_suwayomi_connection(
    state: tauri::State<'_, AppState>,
    url: Option<String>,
    token: Option<String>,
) -> CmdResult<SuwayomiStatus> {
    let url = match url.filter(|u| !u.trim().is_empty()) {
        Some(u) => u,
        None => state.settings()?.suwayomi_url,
    };
    Ok(state.suwayomi.test_connection_as(&url, token.as_deref()).await)
}

#[tauri::command]
async fn install_suwayomi_extension(state: tauri::State<'_, AppState>, pkg_name: String) -> CmdResult<Value> {
    let settings = state.settings()?;
    if !settings.suwayomi_enabled {
        return Ok(json!({
            "ok": false,
            "error": "Activa primero el Puente Suwayomi en la pestaña «Puente Suwayomi»."
        }));
    }
    match state
        .suwayomi
        .install_extension(&settings.suwayomi_url, pkg_name.trim())
        .await
    {
        Ok(v) => Ok(v),
        Err(e) => Ok(json!({ "ok": false, "error": e })),
    }
}

#[derive(Clone)]
struct ProbeOutcome {
    status: &'static str,
    latency_ms: u64,
    http_status: Option<u16>,
    message: String,
    checked_at: i64,
}

async fn probe_url(client: &reqwest::Client, url: &str) -> ProbeOutcome {
    let checked_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let started = std::time::Instant::now();
    let probe_target = if url.contains("mangadex.org") {
        "https://api.mangadex.org/ping".to_string()
    } else if url.contains("manhwaweb.com") {
        "https://api.manhwaweb.com/manhwa/library?buscar=&estado=&tipo=&erotico=&demografia=&order_item=alfabetico&order_dir=desc&page=0".to_string()
    } else {
        url.to_string()
    };
    let ua = if probe_target.contains("mangadex.org") {
        "Kaniyomi/0.1.0 (health check)"
    } else {
        proxy::DEFAULT_UA
    };

    let res = client
        .get(&probe_target)
        .header(reqwest::header::USER_AGENT, ua)
        .header(reqwest::header::ACCEPT, "text/html,application/json,*/*;q=0.8")
        .timeout(std::time::Duration::from_secs(6))
        .send()
        .await;
    let latency_ms = started.elapsed().as_millis() as u64;

    match res {
        Ok(resp) => {
            let code = resp.status().as_u16();
            let cf_mitigated = resp
                .headers()
                .get("cf-mitigated")
                .and_then(|v| v.to_str().ok())
                .map(|v| v.to_ascii_lowercase().contains("challenge"))
                .unwrap_or(false);
            let is_cf_server = resp
                .headers()
                .get(reqwest::header::SERVER)
                .and_then(|v| v.to_str().ok())
                .map(|v| v.to_ascii_lowercase().contains("cloudflare"))
                .unwrap_or(false);

            if cf_mitigated || (is_cf_server && (code == 403 || code == 503)) {
                ProbeOutcome {
                    status: "degraded",
                    latency_ms,
                    http_status: Some(code),
                    message: format!("Bloqueo Cloudflare (HTTP {code})"),
                    checked_at,
                }
            } else if (200..400).contains(&code) {
                ProbeOutcome {
                    status: "online",
                    latency_ms,
                    http_status: Some(code),
                    message: format!("Activa · {latency_ms} ms"),
                    checked_at,
                }
            } else if code == 401 || code == 403 || code == 405 || code == 429 {
                ProbeOutcome {
                    status: "degraded",
                    latency_ms,
                    http_status: Some(code),
                    message: format!("Restringida (HTTP {code})"),
                    checked_at,
                }
            } else {
                ProbeOutcome {
                    status: "offline",
                    latency_ms,
                    http_status: Some(code),
                    message: format!("Error HTTP {code}"),
                    checked_at,
                }
            }
        }
        Err(err) => {
            let msg = if err.is_timeout() {
                "Tiempo agotado (>6s)".to_string()
            } else {
                "Sin respuesta / caída".to_string()
            };
            ProbeOutcome {
                status: "offline",
                latency_ms,
                http_status: None,
                message: msg,
                checked_at,
            }
        }
    }
}

#[tauri::command]
async fn ping_extensions(state: tauri::State<'_, AppState>) -> CmdResult<Vec<Value>> {
    let settings = state.settings()?;
    let all = collect_extensions(&state, false).await.unwrap_or_default();
    let mut items: Vec<(String, String)> = Vec::with_capacity(all.len());

    for ext in all {
        if let Some(id) = ext.get("id").and_then(Value::as_str) {
            let base_url = ext.get("baseUrl").and_then(Value::as_str).unwrap_or("").to_string();
            let target = if base_url.starts_with("http://") || base_url.starts_with("https://") {
                base_url
            } else if ext.get("sourceOrigin").and_then(Value::as_str) == Some("suwayomi") {
                settings.suwayomi_url.clone()
            } else {
                String::new()
            };
            items.push((id.to_string(), target));
        }
    }

    // Deduplicate identical URLs so multi-language sources (e.g. MANGA Plus) are probed once.
    let mut unique_urls: Vec<String> = Vec::new();
    for (_, u) in &items {
        if !u.is_empty() && !unique_urls.contains(u) {
            unique_urls.push(u.clone());
        }
    }

    let mut handles = Vec::with_capacity(unique_urls.len());
    for url in unique_urls {
        let client = state.http.clone();
        handles.push(tokio::spawn(async move {
            let outcome = probe_url(&client, &url).await;
            (url, outcome)
        }));
    }

    let mut by_url = std::collections::HashMap::<String, ProbeOutcome>::new();
    for h in handles {
        if let Ok((url, outcome)) = h.await {
            by_url.insert(url, outcome);
        }
    }

    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);

    let results = items
        .into_iter()
        .map(|(id, url)| {
            if let Some(o) = by_url.get(&url) {
                json!({
                    "id": id,
                    "status": o.status,
                    "latencyMs": o.latency_ms,
                    "httpStatus": o.http_status,
                    "message": o.message,
                    "checkedAt": o.checked_at,
                })
            } else {
                json!({
                    "id": id,
                    "status": "unknown",
                    "latencyMs": 0,
                    "message": "Sin URL base",
                    "checkedAt": now,
                })
            }
        })
        .collect();

    Ok(results)
}

// ============================================================================ Auto-updater

#[tauri::command]
async fn check_for_updates(app: tauri::AppHandle, state: tauri::State<'_, AppState>) -> CmdResult<updater::UpdateInfo> {
    let current = app.package_info().version.to_string();
    Ok(updater::check_for_updates(&state.http, &current).await)
}

#[tauri::command]
async fn download_and_install_update(
    app: tauri::AppHandle,
    input: updater::UpdateInstallInput,
) -> CmdResult<updater::UpdateInstallResult> {
    updater::download_and_install(app, updater::build_client(), input).await
}

// ============================================================================ bootstrap

struct StderrLogger;

impl log::Log for StderrLogger {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        metadata.level() <= log::max_level()
    }
    fn log(&self, record: &log::Record) {
        if self.enabled(record.metadata()) {
            eprintln!("[{}] {}", record.level(), record.args());
        }
    }
    fn flush(&self) {}
}

static LOGGER: StderrLogger = StderrLogger;

fn init_logging() {
    if log::set_logger(&LOGGER).is_ok() {
        let level = match std::env::var("KANIYOMI_LOG").as_deref() {
            Ok("debug") => log::LevelFilter::Debug,
            Ok("warn") => log::LevelFilter::Warn,
            Ok("error") => log::LevelFilter::Error,
            _ => log::LevelFilter::Info,
        };
        log::set_max_level(level);
    }
}

/// Directory containing `runtime/`, `extensions/`, `packages/`: the repo in dev, the bundled
/// resources in packaged builds. `KANIYOMI_ROOT` overrides both.
fn resolve_root(app: &tauri::App) -> PathBuf {
    if let Some(env) = std::env::var_os("KANIYOMI_ROOT") {
        return PathBuf::from(env);
    }
    let has_runtime = |p: &Path| p.join("runtime").is_dir();
    if cfg!(debug_assertions) {
        if let Some(dev) = Path::new(env!("CARGO_MANIFEST_DIR")).parent() {
            if has_runtime(dev) {
                return dev.to_path_buf();
            }
        }
    }
    if let Ok(res) = app.path().resource_dir() {
        if has_runtime(&res) {
            return res;
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(exe_dir) = exe.parent() {
            // Portable layout: binary and runtime/ side-by-side.
            if has_runtime(exe_dir) {
                return exe_dir.to_path_buf();
            }
            // Standard user/system prefix layout: ~/.local/bin/kaniyomi -> ~/.local/share/kaniyomi
            if let Some(prefix) = exe_dir.parent() {
                let share = prefix.join("share").join("kaniyomi");
                if has_runtime(&share) {
                    return share;
                }
            }
        }
    }
    if let Some(dev) = Path::new(env!("CARGO_MANIFEST_DIR")).parent() {
        if has_runtime(dev) {
            return dev.to_path_buf();
        }
    }
    std::env::current_exe()
        .ok()
        .and_then(|e| e.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."))
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let data_dir = app.path().app_data_dir()?;
    std::fs::create_dir_all(&data_dir)?;
    let default_user_dir = data_dir.join("extensions");
    let db = Database::open(
        &data_dir.join("kaniyomi.db"),
        AppSettings::defaults(default_user_dir.to_string_lossy().into_owned()),
    )?;
    let settings = db.get_settings()?;
    suwayomi::set_bridge_auth(&settings.suwayomi_url, &settings.suwayomi_token);

    let proxy_handle = tauri::async_runtime::block_on(proxy::start(settings.proxy_port))?;
    let proxy_base_url = proxy_handle.base_url.clone();

    let root = resolve_root(app);
    let user_dir = expand_user_dir(&settings.user_extensions_dir, &default_user_dir);
    let _ = std::fs::create_dir_all(&user_dir);
    log::info!(
        "[kaniyomi] data={} root={} userExtensions={} proxy={}",
        data_dir.display(),
        root.display(),
        user_dir.display(),
        proxy_base_url
    );

    let handle = app.handle().clone();
    let sink: EventSink = Arc::new(move |event, payload| {
        let name = match event {
            "extensionsChanged" => "kaniyomi:extensions-changed",
            "ready" => "kaniyomi:ext-host-ready",
            _ => return,
        };
        let _ = handle.emit(name, payload);
    });
    let ext_host = Arc::new(ExtHost::new(root, user_dir, Some(sink)));

    app.manage(AppState {
        db,
        ext_host: ext_host.clone(),
        suwayomi: SuwayomiClient::new(),
        http: proxy::build_client(),
        proxy_base_url,
        default_user_dir,
        proxy: Mutex::new(Some(proxy_handle)),
    });

    // Warm up the extension host so the first listExtensions() is instant.
    tauri::async_runtime::spawn(async move {
        if let Err(e) = ext_host.request("ping", json!({}), Duration::from_secs(60)).await {
            log::error!("[ext-host] failed to start: {e}");
        }
    });

    // The main window is declared in tauri.conf.json with `create: false` and built here so the
    // `window.kaniyomi` bridge is injected before the frontend's own scripts.
    let window_cfg = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .cloned()
        .unwrap_or_default();
    tauri::WebviewWindowBuilder::from_config(app.handle(), &window_cfg)?
        .initialization_script(BRIDGE_JS)
        .on_page_load(|_webview, payload| {
            log::debug!("[webview] {:?} {}", payload.event(), payload.url());
        })
        .build()?;
    Ok(())
}

fn shutdown(app: &tauri::AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        tauri::async_runtime::block_on(state.ext_host.shutdown());
        if let Some(mut p) = state.proxy.lock().unwrap_or_else(|p| p.into_inner()).take() {
            p.shutdown();
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    init_logging();
    let app = tauri::Builder::default()
        .plugin(kaniyomi_android_installer::init())
        .setup(setup)
        .invoke_handler(tauri::generate_handler![
            get_app_info,
            get_settings,
            update_settings,
            open_external_url,
            open_extensions_folder,
            list_extensions,
            reload_extensions,
            toggle_extension,
            get_extension_source_code,
            scaffold_extension,
            install_shared_extension,
            get_popular,
            get_latest,
            search,
            get_details,
            get_chapters_or_episodes,
            get_manga_pages,
            get_anime_videos,
            run_extension_test,
            get_library,
            add_to_library,
            remove_from_library,
            is_in_library,
            get_history,
            get_progress_for_media,
            save_progress,
            list_external_repos,
            add_external_repo,
            remove_external_repo,
            fetch_external_repo_catalog,
            test_suwayomi_connection,
            install_suwayomi_extension,
            ping_extensions,
            check_for_updates,
            download_and_install_update,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Kaniyomi");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            shutdown(handle);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Every `KaniyomiApi` method in shared/types.ts must be mapped in bridge.js and the
    /// command it invokes must be registered in `generate_handler!` above.
    #[test]
    fn bridge_covers_every_kaniyomi_api_method() {
        let types = std::fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/../shared/types.ts")).unwrap();
        let lib = include_str!("lib.rs");
        let body = types.split("export interface KaniyomiApi {").nth(1).unwrap().split("\n}\n").next().unwrap();
        let re = regex::Regex::new(r"(?m)^\s{2}([a-zA-Z]+)\(").unwrap();
        let methods: Vec<String> = re.captures_iter(body).map(|c| c[1].to_string()).collect();
        assert!(methods.len() >= 30, "parsed only {} methods", methods.len());
        let handler_block = lib.split("generate_handler![").nth(1).unwrap().split("])").next().unwrap();
        for m in &methods {
            assert!(BRIDGE_JS.contains(&format!("    {m}: function")), "bridge.js is missing {m}");
            // camelCase → snake_case command name
            let mut snake = String::new();
            for ch in m.chars() {
                if ch.is_ascii_uppercase() {
                    snake.push('_');
                    snake.push(ch.to_ascii_lowercase());
                } else {
                    snake.push(ch);
                }
            }
            assert!(BRIDGE_JS.contains(&format!("invoke('{snake}'")), "bridge.js does not invoke {snake}");
            assert!(
                handler_block.split(',').any(|s| s.trim() == snake),
                "command {snake} is not registered"
            );
        }
    }

    #[test]
    fn expands_user_dirs() {
        let d = Path::new("/data/ext");
        assert_eq!(expand_user_dir("", d), d);
        assert_eq!(expand_user_dir("  ", d), d);
        assert_eq!(expand_user_dir("/x/y", d), PathBuf::from("/x/y"));
        if let Some(home) = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }) {
            assert_eq!(expand_user_dir("~/.config/k", d), PathBuf::from(home).join(".config/k"));
        }
    }
}
