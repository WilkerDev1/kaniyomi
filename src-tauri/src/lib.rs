//! Kaniyomi Desktop — Rust + Tauri v2 core.
//!
//! Every method of `KaniyomiApi` (shared/types.ts) is a Tauri command below; `bridge.js` is
//! injected as an `initialization_script` and maps `window.kaniyomi.*` onto them, so the React
//! frontend runs unchanged.

#[cfg(any(target_os = "android", test))]
pub mod android;
pub mod backup;
pub mod db;
pub mod downloads;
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
pub mod native_sources;
pub mod player;
pub mod proxy;
pub mod repo_parsers;
pub mod suwayomi;
pub mod updater;

use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use kaniyomi_android_installer::{
    AndroidInstallerExt, ApkSourceCallParams, ApkSourceCallRequest, ApkSourceMeta, InstallApkExtensionRequest,
    SetApkSourcePreferenceRequest,
};
use serde::Deserialize;
use serde_json::{json, Value};
use tauri::{Emitter, Manager, RunEvent};
use tokio::io::AsyncWriteExt;

use crate::db::{Database, SaveProgressInput};
use crate::ext_host::{EventSink, ExtHost, DEFAULT_TIMEOUT};
use crate::models::{
    AppSettings, BackupCreateResult, BackupRestoreSummary, CategoryEntry, CustomExtensionRecord, ExternalRepoConfig,
    ExternalRepoExtension, LibraryEntry, PingTarget, ProgressEntry, SuwayomiStatus,
};
use crate::suwayomi::{is_suwayomi_source_id, SuwayomiClient};

/// The `window.kaniyomi` bridge, injected before any page script runs.
pub const BRIDGE_JS: &str = include_str!("bridge.js");

type CmdResult<T> = Result<T, String>;

pub struct AppState {
    pub db: Database,
    pub downloads: Arc<downloads::DownloadManager>,
    pub data_dir: PathBuf,
    pub ext_host: Arc<ExtHost>,
    pub suwayomi: SuwayomiClient,
    pub http: reqwest::Client,
    pub proxy_base_url: String,
    pub default_user_dir: PathBuf,
    pub proxy: Mutex<Option<proxy::ProxyHandle>>,
    apk_source_errors: Mutex<HashMap<String, String>>,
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
    let info = json!({
        "name": app.package_info().name.clone(),
        "version": app.package_info().version.to_string(),
        "platform": std::env::consts::OS,
        "arch": std::env::consts::ARCH,
        "proxyBaseUrl": state.proxy_base_url,
        "userExtensionsDir": state.user_dir(&settings).to_string_lossy(),
    });
    #[cfg(target_os = "android")]
    let info = {
        let mut info = info;
        info["apkImageToken"] = json!(app.state::<Arc<proxy::ApkImages>>().token());
        info
    };
    Ok(info)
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

async fn collect_extensions(app: &tauri::AppHandle, state: &AppState, force_suwayomi: bool) -> CmdResult<Vec<Value>> {
    let settings = state.settings()?;
    let states = state.db.get_extension_states()?;
    let native = state
        .ext_host
        .request("listExtensions", json!({}), Duration::from_secs(60))
        .await;

    let mut out = native_sources::list_native_rust_extensions();
    let native_err = match native {
        Ok(Value::Array(list)) => {
            out.extend(
                list.into_iter()
                    .filter(|meta| !meta["id"].as_str().is_some_and(native_sources::is_native_rust_source)),
            );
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
    match apk_extension_metas(app, state, &states).await {
        Ok(list) => out.extend(list),
        Err(e) => log::warn!("[apk-extensions] cannot list sources: {e}"),
    }
    if let Some(err) = native_err {
        if out.is_empty() {
            return Err(err);
        }
        log::warn!("[ext-host] {err}");
    }
    for meta in out.iter_mut() {
        let id = meta["id"].as_str().unwrap_or_default();
        let enabled = meta["error"].is_null() && states.get(id).copied().unwrap_or(true);
        meta["enabled"] = Value::Bool(enabled);
    }
    Ok(out)
}

#[tauri::command]
async fn list_extensions(app: tauri::AppHandle, state: tauri::State<'_, AppState>) -> CmdResult<Vec<Value>> {
    collect_extensions(&app, &state, false).await
}

#[tauri::command]
async fn reload_extensions(app: tauri::AppHandle, state: tauri::State<'_, AppState>) -> CmdResult<Vec<Value>> {
    let first = state
        .ext_host
        .request("reloadExtensions", json!({}), DEFAULT_TIMEOUT)
        .await;
    if let Err(e) = first {
        // A wedged / crash-looping host gets a clean restart on explicit reload.
        log::warn!("[ext-host] reload failed ({e}); restarting the host");
        state.ext_host.restart().await;
    }
    collect_extensions(&app, &state, true).await
}

#[tauri::command]
async fn toggle_extension(app: tauri::AppHandle, state: tauri::State<'_, AppState>, id: String, enabled: bool) -> CmdResult<Vec<Value>> {
    if id.trim().is_empty() {
        return Err("Extension id is required".into());
    }
    state.db.set_extension_enabled(&id, enabled)?;
    collect_extensions(&app, &state, false).await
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
    let (stem, ext_suffix) = raw_name
        .rsplit_once('.')
        .filter(|(stem, ext)| {
            !stem.contains(['/', '\\', '\0']) && !stem.contains("..")
                && matches!(ext.to_ascii_lowercase().as_str(), "ts" | "js")
        })
        .ok_or("Extension filename must end in .ts or .js and contain no path segments")?;
    let ext_suffix = ext_suffix.to_ascii_lowercase();
    let clean_stem: String = stem
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '-' })
        .collect();
    let safe_stem = clean_stem.trim_matches(['-', '_']);
    if safe_stem.is_empty() {
        return Err("Invalid extension filename".into());
    }
    let settings = state.settings()?;
    let user_dir = state.user_dir(&settings);
    std::fs::create_dir_all(&user_dir).map_err(|e| format!("Cannot create extensions dir: {e}"))?;
    let target = user_dir.join(format!("{safe_stem}.{ext_suffix}"));
    // The install action follows the trust prompt. Publish the complete file atomically
    // so hot reload cannot import partial code or write through an existing symlink.
    let mut staged = tempfile::NamedTempFile::new_in(&user_dir)
        .map_err(|e| format!("Cannot create shared extension file: {e}"))?;
    staged.write_all(code.as_bytes()).map_err(|e| format!("Cannot write shared extension: {e}"))?;
    staged.persist(&target).map_err(|e| format!("Cannot install shared extension: {}", e.error))?;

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

fn custom_extension_id(code: &str, fallback: &str) -> String {
    static ID_PATTERN: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let pattern = ID_PATTERN.get_or_init(|| {
        regex::Regex::new(r#"(?m)@id\s+([\w.-]+)|\bid\s*(?:=|:)\s*["']([\w.-]+)["']"#)
            .expect("valid extension ID pattern")
    });
    pattern
        .captures(code)
        .and_then(|caps| caps.get(1).or_else(|| caps.get(2)))
        .map_or_else(|| fallback.to_owned(), |id| id.as_str().to_owned())
}

fn custom_extensions(state: &AppState) -> CmdResult<Vec<CustomExtensionRecord>> {
    let dir = state.user_dir(&state.settings()?);
    let states = state.db.get_extension_states()?;
    let entries = match std::fs::read_dir(&dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("Cannot read extensions directory: {error}")),
    };
    let mut records = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| error.to_string())?;
        let file = entry.path();
        if !matches!(file.extension().and_then(|ext| ext.to_str()), Some("js" | "ts" | "mjs"))
            || !entry.file_type().map_err(|error| error.to_string())?.is_file()
        {
            continue;
        }
        let Some(file_name) = file.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        let code = match std::fs::read_to_string(&file) {
            Ok(code) => code,
            Err(error) => {
                log::warn!("[extensions] Cannot read {}: {error}", file.display());
                continue;
            }
        };
        let id = custom_extension_id(
            &code,
            file.file_stem().and_then(|stem| stem.to_str()).unwrap_or(file_name),
        );
        let enabled = states.get(&id).copied().unwrap_or(true);
        records.push(CustomExtensionRecord {
            id,
            file_name: file_name.to_owned(),
            code,
            enabled,
        });
    }
    records.sort_by(|a, b| a.file_name.cmp(&b.file_name));
    Ok(records)
}

#[tauri::command]
async fn get_installed_custom_extensions(state: tauri::State<'_, AppState>) -> CmdResult<Vec<CustomExtensionRecord>> {
    custom_extensions(&state)
}

fn is_bundled_extension(id: &str) -> bool {
    // Both registries publish the IDs of built-in sources, including WebView-only sources.
    let registry = [
        include_str!("../../extensions/manga/index.ts"),
        include_str!("../../extensions/anime/index.ts"),
    ];
    let registry_key = format!("'{id}':");
    native_sources::is_native_rust_source(id)
        || registry
            .iter()
            .any(|text| text.lines().any(|line| line.trim_start().starts_with(&registry_key)))
}

#[tauri::command]
async fn uninstall_extension(state: tauri::State<'_, AppState>, id: String) -> CmdResult<()> {
    if id.trim().is_empty() {
        return Err("Extension id is required".into());
    }
    if is_bundled_extension(&id) || is_suwayomi_source_id(&id) {
        return state.db.set_extension_enabled(&id, false);
    }
    let dir = state.user_dir(&state.settings()?);
    for record in custom_extensions(&state)?.into_iter().filter(|record| record.id == id) {
        std::fs::remove_file(dir.join(&record.file_name))
            .map_err(|error| format!("Cannot remove extension {}: {error}", record.file_name))?;
    }
    #[cfg(not(target_os = "android"))]
    if let Err(error) = host_op(&state, "reloadExtensions", json!({})).await {
        log::warn!("[ext-host] Reload after uninstall failed: {error}");
        state.ext_host.restart().await;
    }
    Ok(())
}

// ============================================================================ Android APK extensions

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApkExtensionInstallInput {
    apk_url: String,
    pkg: String,
    name: String,
    #[serde(rename = "type")]
    media_type: String,
    lang: Option<String>,
    version: Option<String>,
    icon_url: Option<String>,
}

fn validate_apk_pkg(pkg: &str) -> CmdResult<()> {
    if pkg.is_empty()
        || pkg.contains("..")
        || !pkg.bytes().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'.' | b'_' | b'-'))
    {
        return Err("Invalid Android package name".into());
    }
    Ok(())
}

fn apk_meta(source: ApkSourceMeta, states: &HashMap<String, bool>) -> CmdResult<Value> {
    let enabled = source.error.is_none() && states.get(&source.id).copied().unwrap_or(true);
    let mut meta = serde_json::to_value(source).map_err(|e| e.to_string())?;
    meta["enabled"] = Value::Bool(enabled);
    Ok(meta)
}

async fn apk_extension_metas(
    app: &tauri::AppHandle,
    state: &AppState,
    states: &HashMap<String, bool>,
) -> CmdResult<Vec<Value>> {
    let sources = app.android_installer()
        .list_apk_extensions()
        .await
        .map_err(|e| e.to_string())?;
    *state.apk_source_errors.lock().unwrap_or_else(|e| e.into_inner()) = sources
        .iter()
        .filter_map(|source| Some((source.id.clone(), source.error.clone()?)))
        .collect();
    sources.into_iter()
        .map(|source| apk_meta(source, states))
        .collect()
}

const APK_HTTPS_ONLY: &str = "Extension APKs can only be downloaded over HTTPS";

/// The APK runs inside the app, so it never travels in clear text.
fn parse_apk_url(raw: &str) -> CmdResult<url::Url> {
    url::Url::parse(raw)
        .ok()
        .filter(|url| url.scheme() == "https" && url.has_host())
        .ok_or_else(|| APK_HTTPS_ONLY.into())
}

/// `https_only` also covers every redirect, not just the first and last URL.
fn build_apk_client() -> CmdResult<reqwest::Client> {
    reqwest::Client::builder()
        .https_only(true)
        .connect_timeout(Duration::from_secs(20))
        .redirect(reqwest::redirect::Policy::limited(10))
        .build()
        .map_err(|e| e.to_string())
}

/// First stage of `ApkInstallProgress`; the Kotlin plugin reports the next ones. `total` is null when
/// the server does not say how big the APK is.
fn emit_apk_download(app: &tauri::AppHandle, pkg: &str, received: u64, total: Option<u64>) {
    let _ = app.emit(
        "kaniyomi:apk-install-progress",
        json!({ "pkg": pkg, "stage": "download", "received": received, "total": total }),
    );
}

async fn download_extension_apk(app: &tauri::AppHandle, pkg: &str, url: url::Url) -> CmdResult<tempfile::TempPath> {
    const MAX_APK_BYTES: u64 = 64 * 1024 * 1024;
    const TOO_LARGE: &str = "Extension APK exceeds 64 MiB";
    const REPORT_EVERY: Duration = Duration::from_millis(150);

    emit_apk_download(app, pkg, 0, None);
    let mut response = build_apk_client()?
        .get(url)
        .timeout(Duration::from_secs(180))
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|e| format!("Cannot download extension APK: {}", e.without_url()))?;
    if response.url().scheme() != "https" {
        return Err(APK_HTTPS_ONLY.into());
    }
    let total = response.content_length();
    if total.is_some_and(|len| len > MAX_APK_BYTES) {
        return Err(TOO_LARGE.into());
    }

    let cache = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    tokio::fs::create_dir_all(&cache).await.map_err(|e| e.to_string())?;
    let temp = tempfile::Builder::new()
        .prefix("kaniyomi-extension-")
        .suffix(".apk")
        .tempfile_in(&cache)
        .map_err(|e| e.to_string())?;
    let (file, path) = temp.into_parts();
    let mut file = tokio::fs::File::from_std(file);
    let mut bytes_written = 0;
    let mut reported = Instant::now();
    while let Some(chunk) = response.chunk().await.map_err(|e| e.without_url().to_string())? {
        bytes_written += chunk.len() as u64;
        if bytes_written > MAX_APK_BYTES {
            return Err(TOO_LARGE.into());
        }
        file.write_all(&chunk).await.map_err(|e| e.to_string())?;
        if reported.elapsed() >= REPORT_EVERY {
            reported = Instant::now();
            emit_apk_download(app, pkg, bytes_written, total);
        }
    }
    file.flush().await.map_err(|e| e.to_string())?;
    Ok(path)
}

#[tauri::command]
async fn install_apk_extension(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    input: ApkExtensionInstallInput,
) -> CmdResult<Value> {
    let result: CmdResult<Value> = async {
        validate_apk_pkg(&input.pkg)?;
        models::validate_media_type(&input.media_type)?;
        let url = parse_apk_url(&input.apk_url)?;
        if !cfg!(target_os = "android") {
            return Err("Android only".into());
        }

        let path = download_extension_apk(&app, &input.pkg, url).await?;
        let resp = app.android_installer()
            .install_apk_extension(InstallApkExtensionRequest {
                apk_path: path.to_string_lossy().into_owned(),
                pkg: input.pkg,
                name: input.name,
                media_type: input.media_type,
                lang: input.lang,
                version: input.version,
                icon_url: input.icon_url,
            })
            .await;
        // The plugin imports its own copy before returning. TempPath also cleans up on early exit.
        drop(path);
        let resp = resp.map_err(|e| e.to_string())?;
        let mut errors = state.apk_source_errors.lock().unwrap_or_else(|e| e.into_inner());
        for source in &resp.sources {
            errors.remove(&source.id);
        }
        drop(errors);
        let states = state.db.get_extension_states()?;
        let sources = resp.sources.into_iter()
            .map(|source| apk_meta(source, &states))
            .collect::<CmdResult<Vec<_>>>()?;
        Ok(json!({ "ok": true, "installed": resp.installed, "sources": sources }))
    }.await;
    Ok(result.unwrap_or_else(|error| json!({
        "ok": false, "installed": false, "sources": [], "error": error
    })))
}

#[tauri::command]
async fn uninstall_apk_extension(app: tauri::AppHandle, pkg: String) -> CmdResult<()> {
    validate_apk_pkg(&pkg)?;
    app.android_installer().uninstall_apk_extension(pkg).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn list_apk_extensions(app: tauri::AppHandle, state: tauri::State<'_, AppState>) -> CmdResult<Vec<Value>> {
    apk_extension_metas(&app, &state, &state.db.get_extension_states()?).await
}

const NO_SOURCE_PREFERENCES: &str = "Solo las extensiones APK tienen ajustes propios";

/// Also for disabled sources: their settings may be what they need to work.
#[tauri::command]
async fn get_source_preferences(app: tauri::AppHandle, source_id: String, refresh: Option<bool>) -> CmdResult<Value> {
    if !is_apk_source_id(&source_id) {
        return Err(NO_SOURCE_PREFERENCES.into());
    }
    app.android_installer()
        .get_apk_source_preferences(source_id, refresh.unwrap_or(false))
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_source_preference(app: tauri::AppHandle, source_id: String, id: String, value: Value) -> CmdResult<Value> {
    if !is_apk_source_id(&source_id) {
        return Err(NO_SOURCE_PREFERENCES.into());
    }
    let change = app.android_installer()
        .set_apk_source_preference(SetApkSourcePreferenceRequest { source_id, id, value })
        .await
        .map_err(|e| e.to_string())?;
    serde_json::to_value(change).map_err(|e| e.to_string())
}

#[tauri::command]
async fn minimize_android_app(app: tauri::AppHandle) -> CmdResult<()> {
    app.android_installer().minimize_app().map_err(|e| e.to_string())
}

/// `dark`: the page paints a dark color behind the status and navigation bars.
#[tauri::command]
async fn set_system_bars(app: tauri::AppHandle, dark: bool) -> CmdResult<()> {
    app.android_installer().set_system_bars(dark).map_err(|e| e.to_string())
}

// ============================================================================ Source operations

fn page_or_default(page: Option<f64>) -> u32 {
    page.filter(|p| p.is_finite() && *p >= 1.0)
        .map(|p| p as u32)
        .unwrap_or(1)
}

async fn host_op(state: &AppState, method: &str, params: Value) -> CmdResult<Value> {
    state.ext_host.request(method, params, DEFAULT_TIMEOUT).await
}

fn is_apk_source_id(id: &str) -> bool {
    id.starts_with("apk-anime::") || id.starts_with("apk-manga::")
}

async fn apk_source_call(
    app: &tauri::AppHandle,
    state: &AppState,
    source_id: String,
    action: &str,
    params: ApkSourceCallParams,
) -> CmdResult<Value> {
    if state.db.get_extension_states()?.get(&source_id) == Some(&false) {
        return Err("APK extension source is disabled".into());
    }
    if let Some(error) = state.apk_source_errors.lock().unwrap_or_else(|e| e.into_inner()).get(&source_id) {
        return Err(error.clone());
    }
    app.android_installer()
        .apk_source_call(ApkSourceCallRequest { source_id, action: action.into(), params })
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_popular(app: tauri::AppHandle, state: tauri::State<'_, AppState>, source_id: String, page: Option<f64>) -> CmdResult<Value> {
    let page = page_or_default(page);
    if is_apk_source_id(&source_id) {
        let params = ApkSourceCallParams { page: Some(page), ..Default::default() };
        return apk_source_call(&app, &state, source_id, "popular", params).await;
    }
    if native_sources::is_native_rust_source(&source_id) {
        return native_sources::get_popular(&state.http, &source_id, page).await;
    }
    if is_suwayomi_source_id(&source_id) {
        let s = state.settings()?;
        return state
            .suwayomi
            .fetch_source_manga(&s.suwayomi_url, &source_id, "POPULAR", i64::from(page), None)
            .await;
    }
    host_op(&state, "getPopular", json!({ "sourceId": source_id, "page": page })).await
}

#[tauri::command]
async fn get_latest(app: tauri::AppHandle, state: tauri::State<'_, AppState>, source_id: String, page: Option<f64>) -> CmdResult<Value> {
    let page = page_or_default(page);
    if is_apk_source_id(&source_id) {
        let params = ApkSourceCallParams { page: Some(page), ..Default::default() };
        return apk_source_call(&app, &state, source_id, "latest", params).await;
    }
    if native_sources::is_native_rust_source(&source_id) {
        return native_sources::get_latest(&state.http, &source_id, page).await;
    }
    if is_suwayomi_source_id(&source_id) {
        let s = state.settings()?;
        return state
            .suwayomi
            .fetch_source_manga(&s.suwayomi_url, &source_id, "LATEST", i64::from(page), None)
            .await;
    }
    host_op(&state, "getLatest", json!({ "sourceId": source_id, "page": page })).await
}

#[tauri::command]
async fn search(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    source_id: String,
    query: Option<String>,
    page: Option<f64>,
) -> CmdResult<Value> {
    let page = page_or_default(page);
    let query = query.unwrap_or_default();
    if is_apk_source_id(&source_id) {
        let params = ApkSourceCallParams { page: Some(page), query: Some(query), ..Default::default() };
        return apk_source_call(&app, &state, source_id, "search", params).await;
    }
    if native_sources::is_native_rust_source(&source_id) {
        return native_sources::search(&state.http, &source_id, &query, page).await;
    }
    if is_suwayomi_source_id(&source_id) {
        let s = state.settings()?;
        return state
            .suwayomi
            .fetch_source_manga(&s.suwayomi_url, &source_id, "SEARCH", i64::from(page), Some(&query))
            .await;
    }
    host_op(&state, "search", json!({ "sourceId": source_id, "query": query, "page": page })).await
}

#[tauri::command]
async fn get_details(app: tauri::AppHandle, state: tauri::State<'_, AppState>, source_id: String, media_url: String) -> CmdResult<Value> {
    if is_apk_source_id(&source_id) {
        let params = ApkSourceCallParams { media_url: Some(media_url), ..Default::default() };
        return apk_source_call(&app, &state, source_id, "details", params).await;
    }
    if native_sources::is_native_rust_source(&source_id) {
        return native_sources::get_details(&state.http, &source_id, &media_url).await;
    }
    if is_suwayomi_source_id(&source_id) {
        let s = state.settings()?;
        return state.suwayomi.get_details(&s.suwayomi_url, &source_id, &media_url).await;
    }
    host_op(&state, "getDetails", json!({ "sourceId": source_id, "mediaUrl": media_url })).await
}

#[tauri::command]
async fn get_chapters_or_episodes(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    source_id: String,
    media_url: String,
) -> CmdResult<Value> {
    if is_apk_source_id(&source_id) {
        let params = ApkSourceCallParams { media_url: Some(media_url), ..Default::default() };
        return apk_source_call(&app, &state, source_id, "chapters", params).await;
    }
    if native_sources::is_native_rust_source(&source_id) {
        return native_sources::get_chapters(&state.http, &source_id, &media_url).await;
    }
    if is_suwayomi_source_id(&source_id) {
        let s = state.settings()?;
        return state.suwayomi.get_chapters(&s.suwayomi_url, &source_id, &media_url).await;
    }
    host_op(&state, "getChaptersOrEpisodes", json!({ "sourceId": source_id, "mediaUrl": media_url })).await
}

fn relative_download_path(path: &Path, root: &Path) -> Option<String> {
    path.strip_prefix(root)
        .ok()?
        .to_str()
        .map(|path| path.replace('\\', "/"))
}

fn offline_url(state: &AppState, path: &Path) -> Option<String> {
    let relpath = relative_download_path(path, &state.data_dir.join("downloads"))?;
    Some(proxy::offline_file_url(&state.proxy_base_url, &relpath))
}

fn matching_downloads(state: &AppState, source_id: &str, item_url: &str) -> Vec<downloads::DownloadTask> {
    state
        .downloads
        .list()
        .into_iter()
        .filter(|task| task.source_id == source_id && task.item_url == item_url && task.status == "completed")
        .collect()
}

fn prefetch_manga_pages(state: &AppState, pages: &Value) {
    let prefetch = pages
        .as_array()
        .into_iter()
        .flatten()
        .take(3)
        .filter_map(|page| {
            Some((
                page["imageUrl"].as_str()?.to_owned(),
                models::headers_from_value(&page["headers"]).unwrap_or_default(),
            ))
        })
        .collect();
    native_sources::spawn_prefetch_pages(state.http.clone(), state.proxy_base_url.clone(), prefetch, 3);
}

async fn apk_manga_pages(
    app: &tauri::AppHandle,
    state: &AppState,
    source_id: String,
    chapter_url: String,
) -> CmdResult<Value> {
    let params = ApkSourceCallParams { chapter_url: Some(chapter_url), ..Default::default() };
    let pages = apk_source_call(app, state, source_id.clone(), "pages", params).await?;
    #[cfg(target_os = "android")]
    let pages = {
        let mut pages = pages;
        let images = app.state::<Arc<proxy::ApkImages>>();
        if let Some(rows) = pages.as_array_mut() {
            for page in rows {
                if let Some(key) = page.as_object_mut().and_then(|row| row.remove("apkImageKey")) {
                    let key = key.as_str().ok_or("Invalid APK page key")?;
                    page["imageUrl"] = json!(images.page_url(&state.proxy_base_url, &source_id, key));
                }
            }
        }
        pages
    };
    Ok(pages)
}

#[tauri::command]
async fn get_manga_pages(app: tauri::AppHandle, state: tauri::State<'_, AppState>, source_id: String, chapter_url: String) -> CmdResult<Value> {
    for task in matching_downloads(&state, &source_id, &chapter_url) {
        if let Some(pages) = state.downloads.get_local_pages(&task.media_id, &chapter_url) {
            let pages: Option<Vec<_>> = pages
                .iter()
                .enumerate()
                .map(|(index, path)| offline_url(&state, path).map(|url| json!({ "index": index, "imageUrl": url })))
                .collect();
            if let Some(pages) = pages {
                return Ok(json!(pages));
            }
        }
    }
    if is_apk_source_id(&source_id) {
        let pages = apk_manga_pages(&app, &state, source_id, chapter_url).await?;
        prefetch_manga_pages(&state, &pages);
        return Ok(pages);
    }
    if native_sources::is_native_rust_source(&source_id) {
        let pages = native_sources::get_manga_pages(&state.http, &source_id, &chapter_url).await?;
        prefetch_manga_pages(&state, &pages);
        return Ok(pages);
    }
    if is_suwayomi_source_id(&source_id) {
        let s = state.settings()?;
        return state.suwayomi.get_pages(&s.suwayomi_url, &chapter_url).await;
    }
    host_op(&state, "getMangaPages", json!({ "sourceId": source_id, "chapterUrl": chapter_url })).await
}

#[tauri::command]
async fn get_anime_videos(app: tauri::AppHandle, state: tauri::State<'_, AppState>, source_id: String, episode_url: String) -> CmdResult<Value> {
    for task in matching_downloads(&state, &source_id, &episode_url) {
        if let Some(path) = state.downloads.get_local_video(&task.media_id, &episode_url) {
            if let Some(url) = offline_url(&state, &path) {
                let is_hls = path.extension().is_some_and(|ext| ext == "m3u8");
                return Ok(json!([{ "url": url, "quality": "Offline", "server": "Offline", "isHls": is_hls }]));
            }
        }
    }
    if is_apk_source_id(&source_id) {
        let params = ApkSourceCallParams { episode_url: Some(episode_url), ..Default::default() };
        return apk_source_call(&app, &state, source_id, "videos", params).await;
    }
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

async fn backend_source_test(app: tauri::AppHandle, state: tauri::State<'_, AppState>, p: &TestParams) -> Value {
    let started = Instant::now();
    let source_id = &p.source_id;
    let first_media = || async {
        let page = get_popular(app.clone(), state.clone(), source_id.clone(), Some(1.0)).await?;
        page["items"][0]["url"]
            .as_str()
            .map(String::from)
            .ok_or_else(|| "getPopular() returned no items — provide a targetUrl".to_owned())
    };
    let target = p.target_url.clone().filter(|url| !url.trim().is_empty());
    let result: CmdResult<(Value, Instant)> = async {
        let data = match p.step.as_str() {
            "popular" => get_popular(app.clone(), state.clone(), source_id.clone(), Some(1.0)).await?,
            "latest" => get_latest(app.clone(), state.clone(), source_id.clone(), Some(1.0)).await?,
            "search" => {
                let query = p.query.clone().filter(|query| !query.trim().is_empty());
                search(app.clone(), state.clone(), source_id.clone(), query.or_else(|| Some("one piece".into())), Some(1.0)).await?
            }
            "details" | "chapters" => {
                let url = match target {
                    Some(url) => url,
                    None => first_media().await?,
                };
                let started = Instant::now();
                let data = if p.step == "details" {
                    get_details(app.clone(), state.clone(), source_id.clone(), url).await?
                } else {
                    get_chapters_or_episodes(app.clone(), state.clone(), source_id.clone(), url).await?
                };
                return Ok((data, started));
            }
            "content" => {
                let url = match target {
                    Some(url) => url,
                    None => {
                        let chapters = get_chapters_or_episodes(app.clone(), state.clone(), source_id.clone(), first_media().await?).await?;
                        chapters[0]["url"].as_str().map(String::from).ok_or("No chapters found — provide a targetUrl")?
                    }
                };
                let started = Instant::now();
                let content = if source_id.starts_with("apk-anime::") {
                    get_anime_videos(app.clone(), state.clone(), source_id.clone(), url).await?
                } else {
                    get_manga_pages(app.clone(), state.clone(), source_id.clone(), url).await?
                };
                return Ok((content, started));
            }
            other => return Err(format!("Unknown test step \"{other}\"")),
        };
        Ok((data, started))
    }.await;
    match result {
        Ok((data, started)) => json!({ "step": p.step, "ok": true, "durationMs": started.elapsed().as_millis() as u64, "data": data }),
        Err(error) => json!({ "step": p.step, "ok": false, "durationMs": started.elapsed().as_millis() as u64, "error": error }),
    }
}

#[tauri::command]
async fn run_extension_test(app: tauri::AppHandle, state: tauri::State<'_, AppState>, params: Value) -> CmdResult<Value> {
    let p: TestParams = serde_json::from_value(params.clone()).map_err(|e| format!("Invalid test parameters: {e}"))?;
    if is_apk_source_id(&p.source_id) || is_suwayomi_source_id(&p.source_id)
        || native_sources::is_native_rust_source(&p.source_id)
    {
        return Ok(backend_source_test(app, state, &p).await);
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
async fn save_progress(state: tauri::State<'_, AppState>, entry: SaveProgressInput) -> CmdResult<ProgressEntry> {
    state.db.save_progress(entry)
}

#[tauri::command]
async fn set_library_category(
    state: tauri::State<'_, AppState>,
    media_id: String,
    category: String,
) -> CmdResult<LibraryEntry> {
    state.db.set_library_category(&media_id, &category)
}

#[tauri::command]
async fn delete_history_entry(
    state: tauri::State<'_, AppState>,
    media_id: String,
    item_url: Option<String>,
) -> CmdResult<()> {
    state.db.delete_history_entry(&media_id, item_url.as_deref())
}

#[tauri::command]
async fn clear_history(state: tauri::State<'_, AppState>, r#type: Option<String>) -> CmdResult<()> {
    state.db.clear_history(r#type.as_deref())
}

#[tauri::command]
async fn list_categories(state: tauri::State<'_, AppState>, r#type: Option<String>) -> CmdResult<Vec<CategoryEntry>> {
    state.db.list_categories(r#type.as_deref())
}

#[derive(Deserialize)]
struct CreateCategoryInput {
    name: String,
    #[serde(rename = "type")]
    media_type: String,
}

#[tauri::command]
async fn create_category(state: tauri::State<'_, AppState>, input: CreateCategoryInput) -> CmdResult<CategoryEntry> {
    state.db.create_category(&input.name, &input.media_type)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpdateCategoryInput {
    id: i64,
    name: Option<String>,
    hidden: Option<bool>,
    sort_order: Option<i64>,
}

#[tauri::command]
async fn update_category(state: tauri::State<'_, AppState>, input: UpdateCategoryInput) -> CmdResult<CategoryEntry> {
    state
        .db
        .update_category(input.id, input.name.as_deref(), input.hidden, input.sort_order)
}

#[tauri::command]
async fn delete_category(state: tauri::State<'_, AppState>, id: i64) -> CmdResult<()> {
    state.db.delete_category(id)
}

#[tauri::command]
async fn reorder_categories(
    state: tauri::State<'_, AppState>,
    r#type: String,
    ordered_ids: Vec<i64>,
) -> CmdResult<Vec<CategoryEntry>> {
    state.db.reorder_categories(&r#type, &ordered_ids)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RestoreBackupInput {
    data_base64: String,
}

#[tauri::command]
async fn restore_backup(app: tauri::AppHandle, input: RestoreBackupInput) -> CmdResult<BackupRestoreSummary> {
    tokio::task::spawn_blocking(move || {
        let parsed = backup::decode_backup_base64(&input.data_base64)?;
        app.state::<AppState>().db.restore_parsed_backup(&parsed)
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn create_backup(app: tauri::AppHandle) -> CmdResult<BackupCreateResult> {
    tokio::task::spawn_blocking(move || {
        let parsed = app.state::<AppState>().db.export_to_parsed_backup()?;
        Ok(BackupCreateResult {
            file_name: format!("kaniyomi-{}.tachibk", models::now_ms()),
            data_base64: backup::encode_backup_base64(&parsed)?,
            manga_count: parsed.manga.iter().filter(|entry| entry.favorite).count(),
            anime_count: parsed.anime.iter().filter(|entry| entry.favorite).count(),
            categories_count: parsed.manga_categories.len() + parsed.anime_categories.len(),
        })
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
async fn list_downloads(state: tauri::State<'_, AppState>) -> CmdResult<Vec<downloads::DownloadTask>> {
    let mut tasks = state.downloads.list();
    let root = state.data_dir.join("downloads");
    for task in &mut tasks {
        task.local_path = task
            .local_path
            .as_deref()
            .and_then(|path| relative_download_path(Path::new(path), &root));
    }
    Ok(tasks)
}

#[tauri::command]
async fn enqueue_download(
    state: tauri::State<'_, AppState>,
    input: downloads::EnqueueDownloadInput,
) -> CmdResult<downloads::DownloadTask> {
    let mut task = state.downloads.enqueue(input)?;
    let root = state.data_dir.join("downloads");
    task.local_path = task
        .local_path
        .as_deref()
        .and_then(|path| relative_download_path(Path::new(path), &root));
    Ok(task)
}

#[tauri::command]
async fn cancel_download(state: tauri::State<'_, AppState>, id: String) -> CmdResult<()> {
    state.downloads.cancel(&id)
}

#[tauri::command]
async fn clear_downloads(state: tauri::State<'_, AppState>, status: Option<String>) -> CmdResult<()> {
    state.downloads.clear(status.as_deref())
}

#[tauri::command]
async fn get_storage_stats(state: tauri::State<'_, AppState>) -> CmdResult<downloads::StorageStats> {
    let data_dir = state.data_dir.clone();
    tokio::task::spawn_blocking(move || downloads::compute_storage_stats(&data_dir))
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
async fn clear_chapter_cache(state: tauri::State<'_, AppState>) -> CmdResult<Value> {
    let data_dir = state.data_dir.clone();
    let freed_bytes = tokio::task::spawn_blocking(move || downloads::clear_chapter_cache(&data_dir))
        .await
        .map_err(|error| error.to_string())??;
    Ok(json!({ "freedBytes": freed_bytes }))
}

#[tauri::command]
async fn get_player_capabilities(app: tauri::AppHandle) -> CmdResult<player::NativePlayerCapabilities> {
    Ok(player::player_capabilities(&app).await)
}

#[tauri::command]
async fn play_native_video(
    app: tauri::AppHandle,
    input: player::NativePlayRequest,
) -> CmdResult<player::NativePlayResult> {
    player::play_native(&app, input).await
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

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ProbeOutcome {
    status: &'static str,
    latency_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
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
    let host = url::Url::parse(url)
        .ok()
        .and_then(|url| url.host_str().map(str::to_owned));
    let probe_target = if matches!(host.as_deref(), Some("mangadex.org" | "www.mangadex.org")) {
        "https://api.mangadex.org/ping".to_string()
    } else if matches!(host.as_deref(), Some("manhwaweb.com" | "www.manhwaweb.com")) {
        "https://api.manhwaweb.com/manhwa/library?buscar=&estado=&tipo=&erotico=&demografia=&order_item=alfabetico&order_dir=desc&page=0".to_string()
    } else {
        url.to_string()
    };
    let ua = if probe_target == "https://api.mangadex.org/ping" {
        "Kaniyomi/0.3.0 (health check)"
    } else {
        proxy::DEFAULT_UA
    };

    let request = |method, timeout| {
        client
            .request(method, &probe_target)
            .header(reqwest::header::USER_AGENT, ua)
            .header(reqwest::header::ACCEPT, "text/html,application/json,*/*;q=0.8")
            .timeout(timeout)
    };
    let mut res = request(reqwest::Method::HEAD, Duration::from_secs(3)).send().await;
    if !res
        .as_ref()
        .is_ok_and(|response| response.status().is_success() || response.status().is_redirection())
    {
        if let Some(remaining) = Duration::from_secs(6).checked_sub(started.elapsed()) {
            res = request(reqwest::Method::GET, remaining).send().await;
        }
    }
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

#[derive(serde::Serialize)]
struct ExtensionHealth {
    id: String,
    #[serde(flatten)]
    outcome: ProbeOutcome,
}

#[tauri::command]
async fn ping_extensions(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    extra_targets: Option<Vec<PingTarget>>,
) -> CmdResult<Vec<ExtensionHealth>> {
    let settings = state.settings()?;
    let disabled = state.db.get_extension_states()?;
    let all = collect_extensions(&app, &state, false).await.unwrap_or_default();
    let mut targets = std::collections::BTreeMap::new();
    let http_url = |url: &str| url::Url::parse(url).is_ok_and(|url| matches!(url.scheme(), "http" | "https"));
    for ext in all.into_iter().filter(|meta| meta["enabled"].as_bool().unwrap_or(true)) {
        let Some(id) = ext["id"].as_str() else { continue };
        let base_url = ext["baseUrl"].as_str().unwrap_or_default();
        let target = if http_url(base_url) {
            base_url
        } else if ext["sourceOrigin"].as_str() == Some("suwayomi") && http_url(&settings.suwayomi_url) {
            &settings.suwayomi_url
        } else {
            ""
        };
        targets.entry(id.to_owned()).or_insert_with(|| target.to_owned());
    }
    for target in extra_targets.into_iter().flatten() {
        if target.id.is_empty() || !http_url(&target.base_url) || disabled.get(&target.id) == Some(&false) {
            continue;
        }
        let url = targets.entry(target.id).or_default();
        if url.is_empty() {
            *url = target.base_url;
        }
    }

    // Several language variants can share one server. Probe each URL once.
    let urls: std::collections::BTreeSet<_> = targets.values().filter(|url| !url.is_empty()).collect();
    let probes = futures_util::future::join_all(urls.into_iter().map(|url| {
        let client = &state.http;
        async move { (url, probe_url(client, url).await) }
    }))
    .await;
    let by_url: std::collections::HashMap<_, _> = probes.into_iter().collect();
    let now = models::now_ms();
    Ok(targets
        .iter()
        .map(|(id, url)| ExtensionHealth {
            id: id.clone(),
            outcome: by_url.get(url).cloned().unwrap_or_else(|| ProbeOutcome {
                status: "unknown",
                latency_ms: 0,
                http_status: None,
                message: "Sin URL base".into(),
                checked_at: now,
            }),
        })
        .collect())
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

    #[cfg(target_os = "android")]
    let proxy_task = {
        let images = proxy::ApkImages::new(app.handle().clone())?;
        let routes = images.routes();
        app.manage(images);
        proxy::start_with_routes(settings.proxy_port, Some(data_dir.clone()), routes)
    };
    #[cfg(not(target_os = "android"))]
    let proxy_task = proxy::start_with_data_dir(settings.proxy_port, Some(data_dir.clone()));
    let proxy_handle = tauri::async_runtime::block_on(proxy_task)?;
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

    let handle = app.handle().clone();
    let downloads_dir = data_dir.join("downloads");
    let dl_sink: downloads::DownloadEventSink = Arc::new(move |event, mut payload| {
        if let Some(path) = payload["localPath"].as_str() {
            payload["localPath"] = json!(relative_download_path(Path::new(path), &downloads_dir));
        }
        let _ = handle.emit(event, payload);
    });
    let http = proxy::build_client();
    let downloads = Arc::new(downloads::DownloadManager::new(
        data_dir.clone(),
        http.clone(),
        Some(dl_sink),
    ));
    app.manage(AppState {
        db,
        downloads,
        data_dir,
        ext_host: ext_host.clone(),
        suwayomi: SuwayomiClient::new(),
        http,
        proxy_base_url,
        default_user_dir,
        proxy: Mutex::new(Some(proxy_handle)),
        apk_source_errors: Mutex::new(HashMap::new()),
    });

    #[cfg(target_os = "android")]
    app.state::<AppState>().downloads.resume_android(app.handle().clone());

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
            set_library_category,
            delete_history_entry,
            clear_history,
            list_categories,
            create_category,
            update_category,
            delete_category,
            reorder_categories,
            restore_backup,
            create_backup,
            list_downloads,
            enqueue_download,
            cancel_download,
            clear_downloads,
            get_storage_stats,
            clear_chapter_cache,
            get_player_capabilities,
            play_native_video,
            get_installed_custom_extensions,
            uninstall_extension,
            install_apk_extension,
            uninstall_apk_extension,
            list_apk_extensions,
            get_source_preferences,
            set_source_preference,
            minimize_android_app,
            set_system_bars,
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
        let bridge_methods = regex::Regex::new(r"(?m)^ {4}[a-zA-Z]+: function").unwrap();
        assert_eq!(bridge_methods.find_iter(BRIDGE_JS).count(), methods.len());
        let handler_block = lib
            .split("generate_handler![")
            .nth(1)
            .unwrap()
            .split("])")
            .next()
            .unwrap();
        assert_eq!(
            handler_block.split(',').filter(|name| !name.trim().is_empty()).count(),
            methods.len()
        );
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

    #[test]
    fn extension_apks_require_https() {
        assert!(parse_apk_url("https://raw.githubusercontent.com/keiyoushi/extensions/repo/apk/a.apk").is_ok());
        assert!(parse_apk_url("HTTPS://example.com/a.apk").is_ok());
        for url in ["http://example.com/a.apk", "http://127.0.0.1/a.apk", "file:///a.apk", "ftp://example.com/a.apk", "https://", "a.apk", ""] {
            assert_eq!(parse_apk_url(url).unwrap_err(), APK_HTTPS_ONLY, "{url}");
        }
    }

    #[tokio::test]
    async fn extension_apk_client_refuses_cleartext() {
        // A server that would answer, so only the HTTPS rule can make the request fail.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/a.apk", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let router = axum::Router::new().route("/a.apk", axum::routing::get(|| async { "apk" }));
            axum::serve(listener, router).await.unwrap();
        });
        assert!(proxy::build_client().get(&url).send().await.unwrap().status().is_success());
        assert!(build_apk_client().unwrap().get(&url).send().await.is_err());
    }
}
