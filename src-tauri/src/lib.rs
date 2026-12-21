//! Kaniyomi Desktop — Rust + Tauri v2 core.
//!
//! Every method of `KaniyomiApi` (shared/types.ts) is a Tauri command below; `bridge.js` is
//! injected as an `initialization_script` and maps `window.kaniyomi.*` onto them, so the React
//! frontend runs unchanged.

#[cfg(any(target_os = "android", test))]
pub mod android;
pub mod aniyomi;
pub mod backup;
pub mod backup_contents;
pub mod db;
pub mod diagnostics;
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
pub mod host_guard;
pub mod journal;
pub mod models;
pub mod native_sources;
pub mod page;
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

use crate::aniyomi::{is_aniyomi_bridge_source_id, AniyomiClient};
use crate::db::{CarriedProgress, CarryGuard, Database, SaveProgressInput};
use crate::ext_host::{EventSink, ExtHost, DEFAULT_TIMEOUT};
use crate::host_guard::{ClearMode, Cooldown, CooldownReason, HostGuard, TrafficClass};
use crate::models::{
    AnimeBridgeStatus, AppSettings, BackupCreateResult, BackupRestoreSummary, CategoryEntry, CustomExtensionRecord, ExternalRepoConfig,
    ExternalRepoExtension, LibraryEntry, PingTarget, ProgressEntry, ProgressInput, ProgressPage, SuwayomiStatus,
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
    pub aniyomi: AniyomiClient,
    pub http: reqwest::Client,
    pub guard: Arc<HostGuard>,
    probes: Probes,
    pub proxy_base_url: String,
    pub default_user_dir: PathBuf,
    pub proxy: Mutex<Option<proxy::ProxyHandle>>,
    pub page: Arc<page::PageLife>,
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

/// Whether `url` is the bridge a Kaniyomi server publishes at `expected_path` (`/suwayomi` or
/// `/aniyomi`), which only answers to its accounts. Any other address is a server of the user.
pub(crate) fn is_comunidad_bridge_path(url: &str, expected_path: &str) -> bool {
    url::Url::parse(url.trim()).is_ok_and(|url| url.path().trim_end_matches('/').eq_ignore_ascii_case(expected_path))
}

/// For a 401 of a bridge that is not of a Kaniyomi server, where signing in to Comunidad does not help.
pub(crate) const BRIDGE_TOKEN_REJECTED: &str =
    "El servidor rechazó la autenticación (401). Revisa el token configurado en Ajustes.";

/// The session token for a URL of one of the user's bridges, and only for those.
fn bridge_authorization(url: &str) -> Option<reqwest::header::HeaderValue> {
    let authorization = suwayomi::bridge_authorization(url).or_else(|| aniyomi::bridge_authorization(url))?;
    let mut value = reqwest::header::HeaderValue::from_str(&authorization).ok()?;
    value.set_sensitive(true);
    Some(value)
}

fn set_bridge_auth(settings: &AppSettings) {
    suwayomi::set_bridge_auth(&settings.suwayomi_url, &settings.suwayomi_token);
    aniyomi::set_bridge_auth(&settings.anime_bridge_url, &settings.anime_bridge_token);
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
        "pageRecovered": state.page.recovered(),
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
    set_bridge_auth(&after);
    if own_servers(&before) != own_servers(&after) {
        state.guard.set_own_servers(own_servers(&after));
        state.ext_host.sync_host_cooldowns().await;
    }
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

/// The sources of Suwayomi and of the Anime Bridge. One that is off, or that needs a session there is
/// not, has none and is not asked.
async fn bridge_extensions(
    suwayomi: &SuwayomiClient,
    aniyomi: &AniyomiClient,
    settings: &AppSettings,
    force: bool,
) -> (CmdResult<Vec<Value>>, CmdResult<Vec<Value>>) {
    let manga = async {
        if !settings.suwayomi_enabled || suwayomi::needs_login(&settings.suwayomi_url, &settings.suwayomi_token) {
            return Ok(Vec::new());
        }
        suwayomi.list_extension_metas(&settings.suwayomi_url, force).await
    };
    let anime = async {
        if !settings.anime_bridge_enabled || aniyomi::needs_login(&settings.anime_bridge_url, &settings.anime_bridge_token) {
            return Ok(Vec::new());
        }
        aniyomi.list_extensions(&settings.anime_bridge_url, &settings.anime_bridge_token, force).await
    };
    // At once, so that a server that is down makes the list wait only once.
    tokio::join!(manga, anime)
}

async fn collect_extensions(app: &tauri::AppHandle, state: &AppState, force_bridges: bool) -> CmdResult<Vec<Value>> {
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

    let (manga_bridge, anime_bridge) = bridge_extensions(&state.suwayomi, &state.aniyomi, &settings, force_bridges).await;
    for (name, list) in [("suwayomi", manga_bridge), ("anime-bridge", anime_bridge)] {
        match list {
            Ok(list) => out.extend(list),
            Err(e) => log::warn!("[{name}] cannot list sources: {e}"),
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
    if is_aniyomi_bridge_source_id(&id) {
        return Err("Las fuentes del Puente de Anime son extensiones APK compiladas: no hay código fuente que mostrar".into());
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
    // The extensions of a bridge belong to all the users of the server, so here they are only hidden.
    // `uninstall_anime_bridge_extension` is the one that removes the APK from the server.
    if is_bundled_extension(&id) || is_suwayomi_source_id(&id) || is_aniyomi_bridge_source_id(&id) {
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
    let mut known = state.apk_source_errors.lock().unwrap_or_else(|e| e.into_inner());
    for source in sources.iter().filter(|s| s.error.is_some() && known.get(&s.id) != s.error.as_ref()) {
        tracing::warn!(
            area = "extension",
            event = "extension.load_failed",
            source.id = %source.id,
            extension.name = %source.name,
            extension.pkg = %source.apk_pkg,
            extension.version = %source.version,
            extension.type = %source.media_type,
            error = source.error.as_deref().unwrap_or(""),
            error.stack = source.error_stack.as_deref(),
            "Una extensión instalada no se puede cargar"
        );
    }
    *known = sources
        .iter()
        .filter_map(|source| Some((source.id.clone(), source.error.clone()?)))
        .collect();
    drop(known);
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
#[tracing::instrument(level = "debug", skip_all, fields(area = "source", code.function = "get_popular", source.id = %source_id, trace.id = trace_id.as_deref().unwrap_or("")))]
async fn get_popular(app: tauri::AppHandle, state: tauri::State<'_, AppState>, source_id: String, page: Option<f64>, trace_id: Option<String>) -> CmdResult<Value> {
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
    if is_aniyomi_bridge_source_id(&source_id) {
        let s = state.settings()?;
        return state
            .aniyomi
            .browse(&s.anime_bridge_url, &s.anime_bridge_token, &source_id, aniyomi::Browse::Popular, page)
            .await;
    }
    host_op(&state, "getPopular", json!({ "sourceId": source_id, "page": page })).await
}

#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(area = "source", code.function = "get_latest", source.id = %source_id, trace.id = trace_id.as_deref().unwrap_or("")))]
async fn get_latest(app: tauri::AppHandle, state: tauri::State<'_, AppState>, source_id: String, page: Option<f64>, trace_id: Option<String>) -> CmdResult<Value> {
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
    if is_aniyomi_bridge_source_id(&source_id) {
        let s = state.settings()?;
        return state
            .aniyomi
            .browse(&s.anime_bridge_url, &s.anime_bridge_token, &source_id, aniyomi::Browse::Latest, page)
            .await;
    }
    host_op(&state, "getLatest", json!({ "sourceId": source_id, "page": page })).await
}

#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(area = "source", code.function = "search", source.id = %source_id, trace.id = trace_id.as_deref().unwrap_or("")))]
async fn search(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    source_id: String,
    query: Option<String>,
    page: Option<f64>,
    trace_id: Option<String>,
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
    if is_aniyomi_bridge_source_id(&source_id) {
        let s = state.settings()?;
        return state.aniyomi.search(&s.anime_bridge_url, &s.anime_bridge_token, &source_id, &query, page).await;
    }
    host_op(&state, "search", json!({ "sourceId": source_id, "query": query, "page": page })).await
}

#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(area = "source", code.function = "get_details", source.id = %source_id, trace.id = trace_id.as_deref().unwrap_or("")))]
async fn get_details(app: tauri::AppHandle, state: tauri::State<'_, AppState>, source_id: String, media_url: String, trace_id: Option<String>) -> CmdResult<Value> {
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
    if is_aniyomi_bridge_source_id(&source_id) {
        let s = state.settings()?;
        return state.aniyomi.detail(&s.anime_bridge_url, &s.anime_bridge_token, &source_id, &media_url).await;
    }
    host_op(&state, "getDetails", json!({ "sourceId": source_id, "mediaUrl": media_url })).await
}

#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(area = "source", code.function = "get_chapters_or_episodes", source.id = %source_id, trace.id = trace_id.as_deref().unwrap_or("")))]
async fn get_chapters_or_episodes(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    source_id: String,
    media_url: String,
    trace_id: Option<String>,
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
    if is_aniyomi_bridge_source_id(&source_id) {
        let s = state.settings()?;
        return state.aniyomi.episodes(&s.anime_bridge_url, &s.anime_bridge_token, &source_id, &media_url).await;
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
#[tracing::instrument(level = "debug", skip_all, fields(area = "source", code.function = "get_manga_pages", source.id = %source_id, trace.id = trace_id.as_deref().unwrap_or("")))]
async fn get_manga_pages(app: tauri::AppHandle, state: tauri::State<'_, AppState>, source_id: String, chapter_url: String, trace_id: Option<String>) -> CmdResult<Value> {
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
    if is_aniyomi_bridge_source_id(&source_id) {
        return Err("Las fuentes del Puente de Anime solo tienen anime".into());
    }
    host_op(&state, "getMangaPages", json!({ "sourceId": source_id, "chapterUrl": chapter_url })).await
}

#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(area = "source", code.function = "get_anime_videos", source.id = %source_id, trace.id = trace_id.as_deref().unwrap_or("")))]
async fn get_anime_videos(app: tauri::AppHandle, state: tauri::State<'_, AppState>, source_id: String, episode_url: String, trace_id: Option<String>) -> CmdResult<Value> {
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
    if is_aniyomi_bridge_source_id(&source_id) {
        let s = state.settings()?;
        return state.aniyomi.videos(&s.anime_bridge_url, &s.anime_bridge_token, &source_id, &episode_url).await;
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
        let page = get_popular(app.clone(), state.clone(), source_id.clone(), Some(1.0), None).await?;
        page["items"][0]["url"]
            .as_str()
            .map(String::from)
            .ok_or_else(|| "getPopular() returned no items — provide a targetUrl".to_owned())
    };
    let target = p.target_url.clone().filter(|url| !url.trim().is_empty());
    let result: CmdResult<(Value, Instant)> = async {
        let data = match p.step.as_str() {
            "popular" => get_popular(app.clone(), state.clone(), source_id.clone(), Some(1.0), None).await?,
            "latest" => get_latest(app.clone(), state.clone(), source_id.clone(), Some(1.0), None).await?,
            "search" => {
                let query = p.query.clone().filter(|query| !query.trim().is_empty());
                search(app.clone(), state.clone(), source_id.clone(), query.or_else(|| Some("one piece".into())), Some(1.0), None).await?
            }
            "details" | "chapters" => {
                let url = match target {
                    Some(url) => url,
                    None => first_media().await?,
                };
                let started = Instant::now();
                let data = if p.step == "details" {
                    get_details(app.clone(), state.clone(), source_id.clone(), url, None).await?
                } else {
                    get_chapters_or_episodes(app.clone(), state.clone(), source_id.clone(), url, None).await?
                };
                return Ok((data, started));
            }
            "content" => {
                let url = match target {
                    Some(url) => url,
                    None => {
                        let chapters = get_chapters_or_episodes(app.clone(), state.clone(), source_id.clone(), first_media().await?, None).await?;
                        chapters[0]["url"].as_str().map(String::from).ok_or("No chapters found — provide a targetUrl")?
                    }
                };
                let started = Instant::now();
                let content = if source_id.starts_with("apk-anime::") || is_aniyomi_bridge_source_id(source_id) {
                    get_anime_videos(app.clone(), state.clone(), source_id.clone(), url, None).await?
                } else {
                    get_manga_pages(app.clone(), state.clone(), source_id.clone(), url, None).await?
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
    if is_apk_source_id(&p.source_id) || is_suwayomi_source_id(&p.source_id) || is_aniyomi_bridge_source_id(&p.source_id)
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
    added_at: Option<i64>,
    last_updated_at: Option<i64>,
) -> CmdResult<LibraryEntry> {
    state.db.add_to_library_at(&item, category.as_deref(), added_at, last_updated_at)
}

#[tauri::command]
async fn get_backup_source_names(state: tauri::State<'_, AppState>) -> CmdResult<std::collections::BTreeMap<String, String>> {
    state.db.get_backup_source_names()
}

#[tauri::command]
async fn remove_from_library(state: tauri::State<'_, AppState>, media_id: String) -> CmdResult<()> {
    state.db.remove_from_library(&media_id)
}

#[tauri::command]
async fn clear_library(state: tauri::State<'_, AppState>) -> CmdResult<()> {
    state.db.clear_library()
}

/// One row of a batch: what was saved, or why it was not. One that fails does not stop the others.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct RowResult<T> {
    #[serde(skip_serializing_if = "Option::is_none")]
    saved: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

impl<T> From<CmdResult<T>> for RowResult<T> {
    fn from(result: CmdResult<T>) -> Self {
        match result {
            Ok(saved) => Self { saved: Some(saved), error: None },
            Err(error) => Self { saved: None, error: Some(error) },
        }
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct LibraryRowInput {
    item: Value,
    category: Option<String>,
    added_at: Option<i64>,
    last_updated_at: Option<i64>,
}

#[tauri::command]
async fn add_library_rows(state: tauri::State<'_, AppState>, rows: Vec<LibraryRowInput>) -> CmdResult<Vec<RowResult<LibraryEntry>>> {
    Ok(rows.into_iter().map(|r| state.db.add_to_library_at(&r.item, r.category.as_deref(), r.added_at, r.last_updated_at).into()).collect())
}

#[tauri::command]
async fn is_in_library(state: tauri::State<'_, AppState>, media_id: String) -> CmdResult<bool> {
    state.db.is_in_library(&media_id)
}

#[tauri::command]
async fn get_history(state: tauri::State<'_, AppState>, limit: Option<f64>, r#type: Option<String>) -> CmdResult<Vec<ProgressEntry>> {
    state.db.get_history(limit.filter(|l| l.is_finite()).map(|l| l as i64), r#type.as_deref())
}

#[tauri::command]
async fn get_progress_page(state: tauri::State<'_, AppState>, after: Option<i64>, limit: Option<i64>) -> CmdResult<ProgressPage> {
    state.db.get_progress_page(after.unwrap_or(0), limit)
}

#[tauri::command]
async fn get_progress_for_media(state: tauri::State<'_, AppState>, media_id: String) -> CmdResult<Vec<ProgressEntry>> {
    state.db.get_progress_for_media(&media_id)
}

#[tauri::command]
async fn save_progress(state: tauri::State<'_, AppState>, entry: SaveProgressInput) -> CmdResult<ProgressEntry> {
    state.db.save_progress(entry)
}

/// Each entry is read apart: one with something missing is only its own error.
#[tauri::command]
async fn save_progress_rows(state: tauri::State<'_, AppState>, entries: Vec<Value>) -> CmdResult<Vec<RowResult<ProgressEntry>>> {
    let save = |entry: Value| state.db.save_progress(serde_json::from_value::<SaveProgressInput>(entry).map_err(|e| e.to_string())?);
    Ok(entries.into_iter().map(|entry| save(entry).into()).collect())
}

#[tauri::command]
async fn carry_progress(state: tauri::State<'_, AppState>, entry: ProgressInput, guard: CarryGuard) -> CmdResult<CarriedProgress> {
    state.db.carry_progress(entry, guard)
}

#[tauri::command]
async fn delete_progress_if_unchanged(
    state: tauri::State<'_, AppState>,
    media_id: String,
    item_url: String,
    updated_at: i64,
) -> CmdResult<bool> {
    state.db.delete_progress_if_unchanged(&media_id, &item_url, updated_at)
}

#[tauri::command]
async fn delete_progress_rows(state: tauri::State<'_, AppState>, rows: Vec<(String, String, i64)>) -> CmdResult<usize> {
    state.db.delete_progress_rows(&rows)
}

#[tauri::command]
async fn journal_write(state: tauri::State<'_, AppState>, entries: Vec<journal::JournalEntry>) -> CmdResult<()> {
    state.db.journal_write(&entries)
}

#[tauri::command]
async fn journal_read(state: tauri::State<'_, AppState>, after: i64) -> CmdResult<Vec<journal::JournalEntry>> {
    state.db.journal_read(after)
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
    /// Extensions of this device that can serve the titles of a copy.
    #[serde(default)]
    installed_sources: Vec<InstalledSource>,
    /// What the user picked.
    parts: Option<backup::BackupParts>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InspectBackupInput {
    data_base64: String,
    #[serde(default)]
    installed_sources: Vec<InstalledSource>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstalledSource {
    #[serde(rename = "type")]
    media_type: String,
    /// Id of the Android source: a 64-bit number, as text.
    id: String,
    source_id: String,
}

fn installed_by_id(sources: Vec<InstalledSource>) -> db::InstalledSources {
    sources.into_iter().filter_map(|s| Some(((s.media_type == "anime", s.id.parse().ok()?), s.source_id))).collect()
}

#[derive(Default, Deserialize)]
#[serde(default)]
struct CreateBackupInput {
    #[serde(flatten)]
    renderer: db::RendererData,
    /// What the user picked.
    parts: Option<backup::BackupParts>,
}

/// Why a copy could not be restored: what the log keeps and what the user reads.
struct RestoreFailure {
    error: String,
    message: String,
}

#[tauri::command]
async fn restore_backup(app: tauri::AppHandle, input: RestoreBackupInput, trace_id: Option<String>) -> CmdResult<BackupRestoreSummary> {
    let run_id = diagnostics::new_id(10);
    let span = tracing::info_span!("restore", area = "restore", run.id = %run_id, trace.id = trace_id.as_deref().unwrap_or(""));
    tokio::task::spawn_blocking(move || {
        let _entered = span.enter();
        let started = Instant::now();
        let bytes = input.data_base64.len() as u64 * 3 / 4;
        tracing::info!(area = "restore", event = "run.start", stats = %json!({ "bytes": bytes }), "Restauración iniciada");
        let installed = installed_by_id(input.installed_sources);
        let parts = input.parts.unwrap_or(backup::BackupParts::USUAL);
        let decoded = backup::decode_backup_base64(&input.data_base64)
            .map_err(|error| RestoreFailure { message: backup::user_message(&error), error });
        let restored = decoded.and_then(|mut parsed| {
            parsed.keep_only(parts);
            let audit = diagnostics::restore::audit(&parsed, &installed);
            diagnostics::restore::log_audit(&parsed, &audit);
            let restored = app.state::<AppState>().db.restore_backup_parts(&mut parsed, parts, &installed);
            let summary = restored.map_err(|error| RestoreFailure { message: error.clone(), error })?;
            Ok((summary, audit))
        });
        let duration_ms = started.elapsed().as_millis() as u64;
        match &restored {
            Ok((summary, audit)) => tracing::info!(
                area = "restore",
                event = "run.end",
                outcome = if summary.skipped_titles + summary.skipped_items + summary.warnings.len() + audit.unknown_sources.len() == 0 { "ok" } else { "partial" },
                backup.format = %summary.format,
                duration_ms,
                stats = %json!({
                    "manga": summary.manga_count,
                    "anime": summary.anime_count,
                    "categories": summary.categories_count,
                    "progress": summary.progress_count,
                    "sourcesMapped": summary.sources_mapped,
                    "unknownSources": audit.unknown_sources.len(),
                    "unknownSourceTitles": audit.unknown_sources.values().map(|s| s.titles).sum::<u64>(),
                    "skippedTitles": summary.skipped_titles,
                    "skippedItems": summary.skipped_items,
                    "skippedChapters": summary.skipped_chapters,
                    "warnings": summary.warnings.len(),
                    "itemsWithoutUrl": audit.items_without_url.count,
                    "historyMismatch": audit.orphan_history.count,
                    "categoryMismatch": audit.missing_category_refs.count,
                    "trackers": audit.tracking_entries,
                    "trackersImported": summary.tracking.len(),
                    "bookmarks": summary.bookmarks.iter().map(|(_, urls)| urls.len()).sum::<usize>(),
                    "repositories": summary.repos_count,
                    "libraryWasEmpty": summary.library_was_empty,
                    "notInLibrary": audit.not_in_library,
                    "durationMs": duration_ms,
                }),
                "Restauración terminada"
            ),
            Err(RestoreFailure { error, .. }) => {
                tracing::error!(area = "restore", event = "restore.failed", error = %error, duration_ms, "La restauración falló");
                tracing::info!(area = "restore", event = "run.end", outcome = "failed", duration_ms, stats = %json!({ "durationMs": duration_ms }), "Restauración terminada con error");
            }
        }
        restored.map(|(summary, _)| summary).map_err(|failure| failure.message)
    })
    .await
    .map_err(|error| {
        tracing::error!(area = "restore", event = "restore.failed", error = %error, "La restauración se interrumpió");
        "La restauración se interrumpió por un error de Kaniyomi. No se restauró nada".to_owned()
    })?
}

/// Reads a copy to say what it has. It never touches the database.
#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(area = "restore", code.function = "inspect_backup"))]
async fn inspect_backup(input: InspectBackupInput) -> CmdResult<models::BackupContents> {
    tokio::task::spawn_blocking(move || {
        let parsed = backup::decode_backup_base64(&input.data_base64).map_err(|error| {
            tracing::error!(area = "restore", event = "inspect.failed", error = %error, "No se pudo leer la copia");
            backup::user_message(&error)
        })?;
        Ok(backup_contents::contents(&parsed, &installed_by_id(input.installed_sources)))
    })
    .await
    .map_err(|error| {
        tracing::error!(area = "restore", event = "inspect.failed", error = %error, "La lectura de la copia se interrumpió");
        "No se pudo leer la copia por un error de Kaniyomi".to_owned()
    })?
}

#[tauri::command]
#[tracing::instrument(level = "debug", skip_all, fields(area = "backup", code.function = "create_backup"))]
async fn create_backup(app: tauri::AppHandle, input: Option<CreateBackupInput>) -> CmdResult<BackupCreateResult> {
    tokio::task::spawn_blocking(move || {
        let CreateBackupInput { renderer, parts } = input.unwrap_or_default();
        let parts = parts.unwrap_or(backup::BackupParts::USUAL);
        let (parsed, bookmarks_left_out) = app.state::<AppState>().db.export_to_parsed_backup(renderer, parts)?;
        Ok(BackupCreateResult {
            file_name: format!("kaniyomi-{}.tachibk", models::now_ms()),
            data_base64: backup::encode_backup_base64(&parsed)?,
            manga_count: parsed.manga.iter().filter(|entry| entry.favorite).count(),
            anime_count: parsed.anime.iter().filter(|entry| entry.favorite).count(),
            categories_count: parsed.manga_categories.len() + parsed.anime_categories.len(),
            bookmarks_left_out,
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
async fn clear_downloads(
    state: tauri::State<'_, AppState>,
    status: Option<String>,
    media_id: Option<String>,
    ids: Option<Vec<String>>,
) -> CmdResult<()> {
    state.downloads.clear_matching(status.as_deref(), media_id.as_deref(), ids.as_deref())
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
    state: tauri::State<'_, AppState>,
    mut input: player::NativePlayRequest,
) -> CmdResult<player::NativePlayResult> {
    let (keep, deaths) = (input.if_page_dies.take(), state.page.deaths());
    let result = player::play_native(&app, input).await?;
    // The page saves the progress, unless Android ended its process meanwhile: a film gives it hours.
    if state.page.deaths() != deaths {
        if let Some(entry) = keep.and_then(|keep| keep.progress(&result)) {
            log::info!("[player] the page is gone: its progress is saved here");
            state.db.save_progress(entry)?;
        }
    }
    Ok(result)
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

// ============================================================================ Anime Bridge

#[tauri::command]
async fn test_anime_bridge(
    state: tauri::State<'_, AppState>,
    url: Option<String>,
    token: Option<String>,
) -> CmdResult<AnimeBridgeStatus> {
    let url = match url.filter(|u| !u.trim().is_empty()) {
        Some(u) => u,
        None => state.settings()?.anime_bridge_url,
    };
    Ok(state.aniyomi.test_connection(&url, token.as_deref().unwrap_or_default()).await)
}

const ANIME_BRIDGE_DISABLED: &str = "Activa primero el Puente de Anime";

#[tauri::command]
async fn install_anime_bridge_extension(
    state: tauri::State<'_, AppState>,
    input: aniyomi::InstallRequest,
) -> CmdResult<Value> {
    let result: CmdResult<Vec<Value>> = async {
        let settings = state.settings()?;
        if !settings.anime_bridge_enabled {
            return Err(ANIME_BRIDGE_DISABLED.into());
        }
        validate_apk_pkg(&input.pkg)?;
        parse_apk_url(&input.apk_url)?;
        let mut sources = state
            .aniyomi
            .install_extension(&settings.anime_bridge_url, &settings.anime_bridge_token, &input)
            .await?;
        let states = state.db.get_extension_states()?;
        for meta in &mut sources {
            let enabled = meta["id"].as_str().and_then(|id| states.get(id)).copied().unwrap_or(true);
            meta["enabled"] = Value::Bool(enabled);
        }
        Ok(sources)
    }
    .await;
    Ok(match result {
        Ok(sources) => json!({ "ok": true, "pkg": input.pkg, "sources": sources }),
        Err(error) => json!({ "ok": false, "pkg": input.pkg, "sources": [], "error": error }),
    })
}

#[tauri::command]
async fn uninstall_anime_bridge_extension(state: tauri::State<'_, AppState>, pkg: String) -> CmdResult<()> {
    let settings = state.settings()?;
    if !settings.anime_bridge_enabled {
        return Err(ANIME_BRIDGE_DISABLED.into());
    }
    validate_apk_pkg(&pkg)?;
    state.aniyomi.uninstall_extension(&settings.anime_bridge_url, &settings.anime_bridge_token, &pkg).await
}

// ============================================================================ Source health

/// How long a health check speaks for its host.
const PROBE_TTL: Duration = Duration::from_secs(5 * 60);
/// No connection is more often our own network than the site.
const UNREACHABLE_TTL: Duration = Duration::from_secs(30);
const PROBE_TIMEOUT: Duration = Duration::from_secs(6);
const PROBES_AT_ONCE: usize = 3;
const MANHWAWEB_API: &str = "https://api.manhwaweb.com/";

/// Servers of the user that can be outside their LAN. The default one also hosts the sync service.
fn own_servers(settings: &AppSettings) -> [&str; 3] {
    [&settings.suwayomi_url, &settings.anime_bridge_url, models::DEFAULT_SUWAYOMI_URL]
}

#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct ProbeOutcome {
    status: &'static str,
    latency_ms: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    http_status: Option<u16>,
    message: String,
    checked_at: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    cooldown_until: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cooldown_reason: Option<CooldownReason>,
    #[serde(skip_serializing_if = "Option::is_none")]
    host: Option<String>,
    source: &'static str,
}

impl ProbeOutcome {
    fn new(status: &'static str, host: Option<String>, message: impl Into<String>) -> Self {
        Self {
            status,
            latency_ms: 0,
            http_status: None,
            message: message.into(),
            checked_at: models::now_ms(),
            cooldown_until: None,
            cooldown_reason: None,
            host,
            source: "probe",
        }
    }

    fn paused(status: &'static str, cooldown: &Cooldown) -> Self {
        Self {
            http_status: cooldown.http_status,
            cooldown_until: Some(cooldown.until),
            cooldown_reason: Some(cooldown.reason),
            ..Self::new(status, Some(cooldown.host.clone()), cooldown.message())
        }
    }
}

/// What to ask to know whether a source works.
#[derive(Clone, Debug)]
struct ProbeTarget {
    /// Address of the source, whose cooldown also counts.
    site: url::Url,
    url: url::Url,
    /// An API without a page at its root answers 404 there.
    allow_not_found: bool,
    /// One of the services of the user's server. The others there may work when this one does not.
    is_bridge: bool,
    /// A bridge that would only answer 401, as nobody is signed in. It is not asked.
    needs_login: bool,
}

impl ProbeTarget {
    fn new(base_url: &str) -> Option<Self> {
        let site = url::Url::parse(base_url.trim()).ok().filter(|url| matches!(url.scheme(), "http" | "https"))?;
        let light = match host_guard::normalize_host(&site)?.as_str() {
            "mangadex.org" => Some("https://api.mangadex.org/ping"),
            "manhwaweb.com" => Some(MANHWAWEB_API),
            _ => None,
        };
        Some(Self {
            url: light.map_or_else(|| site.clone(), |url| url.parse().expect("valid URL")),
            allow_not_found: light == Some(MANHWAWEB_API),
            is_bridge: false,
            needs_login: false,
            site,
        })
    }

    /// Suwayomi is the one that talks to the site, so only Suwayomi is asked.
    fn suwayomi(server: &str) -> Option<Self> {
        let server = format!("{}/", suwayomi::normalize_base_url(server));
        Self::new(&server).map(|target| Self { allow_not_found: true, is_bridge: true, ..target })
    }

    /// Like Suwayomi, the Anime Bridge is the one that talks to the site.
    fn anime_bridge(server: &str) -> Option<Self> {
        Self::new(&aniyomi::health_url(server)).map(|target| Self { is_bridge: true, ..target })
    }

    fn host(&self) -> Option<String> {
        host_guard::normalize_host(&self.url)
    }

    /// Targets with the same key share one check.
    fn key(&self) -> Option<String> {
        if self.is_bridge { Some(self.url.to_string()) } else { self.host() }
    }
}

/// Recent health checks by [`ProbeTarget::key`]. Its lock is never held during a request.
#[derive(Default)]
struct Probes(Mutex<ProbeMemory>);

#[derive(Default)]
struct ProbeMemory {
    recent: HashMap<String, (Instant, ProbeOutcome)>,
    /// One check at a time per key, so two at once ask only once.
    turns: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
    /// Times [`Probes::forget`] was called. What was being checked then is not remembered.
    forgotten: u64,
}

impl Probes {
    /// `elsewhere`: cooldowns of the Android extension client.
    async fn check(
        &self,
        client: &reqwest::Client,
        guard: &Arc<HostGuard>,
        targets: &[ProbeTarget],
        elsewhere: &[Cooldown],
    ) -> Vec<ProbeOutcome> {
        use futures_util::StreamExt;

        let paused = |target: &ProbeTarget| {
            if target.needs_login {
                return Some(ProbeOutcome::new("unknown", target.host(), "Inicia sesión en Comunidad para usar esta fuente"));
            }
            [&target.site, &target.url].into_iter().find_map(|url| {
                let key = guard.key_of(url)?;
                let other = elsewhere.iter().find(|cooldown| cooldown.host == key).cloned();
                later(guard.active_host(&key), other).map(|cooldown| ProbeOutcome::paused("cooldown", &cooldown))
            })
        };
        let paused: Vec<_> = targets.iter().map(paused).collect();

        // Languages and sources of one site share its check.
        let mut due = std::collections::BTreeMap::new();
        for (target, paused) in targets.iter().zip(&paused) {
            if let (None, Some(key)) = (paused, target.key()) {
                due.entry(key).or_insert_with(|| target.clone());
            }
        }
        let checked: HashMap<_, _> = futures_util::stream::iter(due)
            .map(|(key, target)| async move {
                let outcome = self.check_one(client, guard, &key, &target).await;
                (key, outcome)
            })
            .buffer_unordered(PROBES_AT_ONCE)
            .collect()
            .await;
        targets
            .iter()
            .zip(paused)
            .map(|(target, paused)| {
                paused
                    .or_else(|| checked.get(&target.key()?).cloned())
                    .unwrap_or_else(|| ProbeOutcome::new("unknown", target.host(), "Sin comprobar"))
            })
            .collect()
    }

    async fn check_one(
        &self,
        client: &reqwest::Client,
        guard: &Arc<HostGuard>,
        key: &str,
        target: &ProbeTarget,
    ) -> ProbeOutcome {
        let turn = {
            let mut memory = self.memory();
            memory.turns.retain(|_, turn| Arc::strong_count(turn) > 1);
            memory.turns.entry(key.to_owned()).or_default().clone()
        };
        let _turn = turn.lock().await;
        let forgotten = {
            let mut memory = self.memory();
            memory.recent.retain(|_, (until, _)| *until > Instant::now());
            if let Some((_, outcome)) = memory.recent.get(key) {
                return outcome.clone();
            }
            memory.forgotten
        };
        let outcome = probe_url(client, guard, target).await;
        if outcome.cooldown_until.is_none() {
            let ttl = if outcome.http_status.is_some() { PROBE_TTL } else { UNREACHABLE_TTL };
            let mut memory = self.memory();
            if memory.forgotten == forgotten {
                memory.recent.insert(key.to_owned(), (Instant::now() + ttl, outcome.clone()));
            }
        }
        outcome
    }

    fn forget(&self, host: Option<&str>) {
        let mut memory = self.memory();
        memory.forgotten += 1;
        memory.recent.retain(|_, (_, outcome)| host.is_some() && outcome.host.as_deref() != host);
    }

    fn memory(&self) -> std::sync::MutexGuard<'_, ProbeMemory> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn later(a: Option<Cooldown>, b: Option<Cooldown>) -> Option<Cooldown> {
    [a, b].into_iter().flatten().max_by_key(|cooldown| cooldown.until)
}

async fn probe_url(client: &reqwest::Client, guard: &Arc<HostGuard>, target: &ProbeTarget) -> ProbeOutcome {
    use reqwest::{header, Method, StatusCode};

    let host = target.host();
    let mut method = Method::HEAD;
    loop {
        let permit = match guard.acquire(&target.url, TrafficClass::Probe).await {
            Ok(permit) => permit,
            Err(cooldown) => return ProbeOutcome::paused("cooldown", &cooldown),
        };
        let mut request = client
            .request(method.clone(), target.url.clone())
            .header(header::USER_AGENT, proxy::default_user_agent(&target.url))
            .header(header::ACCEPT, "text/html,application/json,*/*;q=0.8")
            .timeout(PROBE_TIMEOUT);
        if target.is_bridge {
            if let Some(authorization) = bridge_authorization(target.url.as_str()) {
                request = request.header(header::AUTHORIZATION, authorization);
            }
        }
        let started = Instant::now();
        let mut response = match request.send().await {
            Ok(response) => response,
            Err(error) => {
                let message = if error.is_timeout() { "Tiempo agotado (>6s)" } else { "Sin respuesta / caída" };
                let latency_ms = started.elapsed().as_millis() as u64;
                return ProbeOutcome { latency_ms, ..ProbeOutcome::new("offline", host, message) };
            }
        };
        let latency_ms = started.elapsed().as_millis() as u64;
        let status = response.status();
        let body = if status.is_success() { Vec::new() } else { host_guard::error_prefix(&mut response).await };
        if let Some(cooldown) = permit.observe(response.url(), status.as_u16(), response.headers(), &body) {
            return ProbeOutcome {
                latency_ms,
                http_status: Some(status.as_u16()),
                ..ProbeOutcome::paused("degraded", &cooldown)
            };
        }
        // Only when the server does not know HEAD. Any other answer is already the result.
        if method == Method::HEAD && matches!(status, StatusCode::METHOD_NOT_ALLOWED | StatusCode::NOT_IMPLEMENTED) {
            method = Method::GET;
            continue;
        }
        let cloudflare = response
            .headers()
            .get(header::SERVER)
            .is_some_and(|server| server.as_bytes().to_ascii_lowercase().starts_with(b"cloudflare"));
        let code = status.as_u16();
        let (state, message) = match code {
            200..=399 => ("online", format!("Activa · {latency_ms} ms")),
            404 if target.allow_not_found => ("online", format!("Activa · {latency_ms} ms")),
            403 | 503 if cloudflare => ("degraded", format!("Bloqueo Cloudflare (HTTP {code})")),
            401 | 403 | 405 | 429 => ("degraded", format!("Restringida (HTTP {code})")),
            _ => ("offline", format!("Error HTTP {code}")),
        };
        return ProbeOutcome { latency_ms, http_status: Some(code), ..ProbeOutcome::new(state, host, message) };
    }
}

#[derive(serde::Serialize)]
struct ExtensionHealth {
    id: String,
    #[serde(flatten)]
    outcome: ProbeOutcome,
}

/// Where to check each source, by id.
fn probe_targets(
    extensions: &[Value],
    extra: Vec<PingTarget>,
    disabled: impl Fn(&str) -> bool,
    settings: &AppSettings,
) -> std::collections::BTreeMap<String, Option<ProbeTarget>> {
    let target_of = |id: &str, origin: &Value, base_url: &str| {
        if origin == "suwayomi" || is_suwayomi_source_id(id) {
            let needs_login = suwayomi::needs_login(&settings.suwayomi_url, &settings.suwayomi_token);
            ProbeTarget::suwayomi(&settings.suwayomi_url).map(|target| ProbeTarget { needs_login, ..target })
        } else if origin == aniyomi::ANIYOMI_BRIDGE_ORIGIN || is_aniyomi_bridge_source_id(id) {
            let needs_login = aniyomi::needs_login(&settings.anime_bridge_url, &settings.anime_bridge_token);
            ProbeTarget::anime_bridge(&settings.anime_bridge_url).map(|target| ProbeTarget { needs_login, ..target })
        } else {
            ProbeTarget::new(base_url)
        }
    };
    let mut targets = std::collections::BTreeMap::new();
    for ext in extensions.iter().filter(|meta| meta["enabled"].as_bool().unwrap_or(true)) {
        let Some(id) = ext["id"].as_str() else { continue };
        targets
            .entry(id.to_owned())
            .or_insert_with(|| target_of(id, &ext["sourceOrigin"], ext["baseUrl"].as_str().unwrap_or_default()));
    }
    for PingTarget { id, base_url } in extra {
        if id.is_empty() || disabled(&id) {
            continue;
        }
        if let Some(target) = target_of(&id, &Value::Null, &base_url) {
            targets.entry(id).or_default().get_or_insert(target);
        }
    }
    targets
}

#[tauri::command]
async fn ping_extensions(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    extra_targets: Option<Vec<PingTarget>>,
) -> CmdResult<Vec<ExtensionHealth>> {
    let settings = state.settings()?;
    let states = state.db.get_extension_states()?;
    let all = collect_extensions(&app, &state, false).await.unwrap_or_default();
    let targets = probe_targets(
        &all,
        extra_targets.unwrap_or_default(),
        |id| states.get(id) == Some(&false),
        &settings,
    );
    let known: Vec<_> = targets.values().flatten().cloned().collect();
    let elsewhere = android_cooldowns(&app).await;
    let mut outcomes = state.probes.check(&state.http, &state.guard, &known, &elsewhere).await.into_iter();
    Ok(targets
        .into_iter()
        .map(|(id, target)| ExtensionHealth {
            id,
            outcome: target
                .and_then(|_| outcomes.next())
                .unwrap_or_else(|| ProbeOutcome::new("unknown", None, "Sin URL base")),
        })
        .collect())
}

/// Cooldowns of the HTTP client the APK extensions use.
async fn android_cooldowns(app: &tauri::AppHandle) -> Vec<Cooldown> {
    let list = app.android_installer().host_cooldowns().await.unwrap_or_else(|error| {
        log::warn!("[host-guard] cannot read the Android cooldowns: {error}");
        Vec::new()
    });
    list.into_iter()
        .filter_map(|info| {
            Some(Cooldown {
                host: host_guard::parse_host(&info.host)?,
                until: info.until,
                reason: CooldownReason::parse(&info.reason)?,
                strikes: info.strikes,
                http_status: info.http_status,
                message: info.message,
            })
        })
        .filter(|cooldown| cooldown.until > models::now_ms())
        .collect()
}

/// One cooldown per host: the one that ends later.
fn merge_cooldowns(lists: [Vec<Cooldown>; 2]) -> Vec<Cooldown> {
    let mut by_host = std::collections::BTreeMap::<String, Cooldown>::new();
    for cooldown in lists.into_iter().flatten() {
        let current = by_host.remove(&cooldown.host);
        by_host.extend(later(current, Some(cooldown)).map(|cooldown| (cooldown.host.clone(), cooldown)));
    }
    by_host.into_values().collect()
}

#[tauri::command]
async fn get_host_cooldowns(app: tauri::AppHandle, state: tauri::State<'_, AppState>) -> CmdResult<Vec<Cooldown>> {
    Ok(merge_cooldowns([state.guard.cooldowns(), android_cooldowns(&app).await]))
}

/// Without a host, every cooldown ends.
#[tauri::command]
async fn clear_host_cooldown(
    app: tauri::AppHandle,
    state: tauri::State<'_, AppState>,
    host: Option<String>,
    mode: Option<String>,
) -> CmdResult<()> {
    let (mode, name) = match mode.as_deref() {
        None | Some("trial") => (ClearMode::Trial, "trial"),
        Some("reset") => (ClearMode::Reset, "reset"),
        Some(other) => return Err(format!("Unknown cooldown mode: {other}")),
    };
    let host = match host {
        Some(host) => Some(host_guard::parse_host(&host).ok_or_else(|| format!("Invalid host: {host}"))?),
        None => None,
    };
    state.guard.clear(host.as_deref(), mode);
    state.probes.forget(host.as_deref());
    app.android_installer()
        .clear_host_cooldown(host, Some(name.into()))
        .await
        .map_err(|error| error.to_string())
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

// ============================================================================ Diagnostic logs

#[tauri::command]
async fn log_diagnostics(entries: Vec<serde_json::Value>, flush: Option<bool>) -> CmdResult<()> {
    let flush = flush.unwrap_or(false);
    if flush {
        tokio::task::spawn_blocking(move || diagnostics::record_ui(entries, true)).await.map_err(|e| e.to_string())
    } else {
        diagnostics::record_ui(entries, false);
        Ok(())
    }
}

#[tauri::command]
async fn get_diagnostics_status() -> CmdResult<diagnostics::Status> {
    tokio::task::spawn_blocking(diagnostics::status).await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn set_diagnostics_config(patch: diagnostics::ConfigPatch) -> CmdResult<diagnostics::Status> {
    tokio::task::spawn_blocking(move || diagnostics::set_config(patch)).await.map_err(|e| e.to_string())?
}

#[tauri::command]
async fn clear_diagnostics() -> CmdResult<diagnostics::Status> {
    tokio::task::spawn_blocking(diagnostics::clear).await.map_err(|e| e.to_string())?
}

#[cfg(target_os = "android")]
fn system_property(name: &str) -> String {
    std::process::Command::new("getprop")
        .arg(name)
        .output()
        .ok()
        .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_owned())
        .unwrap_or_default()
}

/// Android: manufacturer and model.
fn device_description() -> Option<String> {
    #[cfg(target_os = "android")]
    {
        Some(format!("{} {}", system_property("ro.product.manufacturer"), system_property("ro.product.model")).trim().to_owned())
            .filter(|d| !d.is_empty())
    }
    #[cfg(not(target_os = "android"))]
    {
        None
    }
}

/// Name and version of the system, for the export.
fn os_description() -> String {
    #[cfg(target_os = "android")]
    {
        format!("Android {} (SDK {})", system_property("ro.build.version.release"), system_property("ro.build.version.sdk"))
    }
    #[cfg(target_os = "linux")]
    {
        std::fs::read_to_string("/etc/os-release")
            .ok()
            .and_then(|text| {
                text.lines()
                    .find_map(|l| l.strip_prefix("PRETTY_NAME="))
                    .map(|v| v.trim_matches('"').to_owned())
            })
            .unwrap_or_else(|| "Linux".to_owned())
    }
    #[cfg(not(any(target_os = "android", target_os = "linux")))]
    {
        std::env::consts::OS.to_owned()
    }
}

/// Android: the last lines this process wrote to logcat (its own pid needs no permission).
fn native_log() -> Option<Vec<String>> {
    #[cfg(target_os = "android")]
    {
        let out = std::process::Command::new("logcat")
            .args(["-d", "-t", "500", "--pid", &std::process::id().to_string()])
            .output()
            .ok()?;
        Some(String::from_utf8_lossy(&out.stdout).lines().map(str::to_owned).collect())
    }
    #[cfg(not(target_os = "android"))]
    {
        None
    }
}

/// What only the running app can tell the export.
struct AppFacts {
    version: String,
    player: serde_json::Value,
    host_cooldowns: Vec<serde_json::Value>,
}

async fn app_facts(app: &tauri::AppHandle) -> AppFacts {
    // A player plugin that does not answer must not keep the user from exporting why.
    let player = tokio::time::timeout(Duration::from_secs(3), player::player_capabilities(app)).await;
    let state = app.state::<AppState>();
    AppFacts {
        version: app.package_info().version.to_string(),
        player: player.map_or(serde_json::Value::Null, |p| serde_json::json!(p)),
        host_cooldowns: state.guard.cooldowns().iter().map(|c| serde_json::json!(c)).collect(),
    }
}

/// The export file, with everything logged until now.
fn diagnostics_document(app: AppFacts, input: &diagnostics::export::ExportInput) -> CmdResult<Vec<u8>> {
    diagnostics::flush();
    let store = diagnostics::store().ok_or("Diagnostic logs are not running")?;
    let files: Vec<PathBuf> = store
        .dir()
        .map(|dir| diagnostics::store::log_files(&dir).into_iter().map(|(path, _)| path).collect())
        .unwrap_or_default();
    if input.format.as_deref() == Some("ndjson") {
        return Ok(diagnostics::export::build_ndjson(&files));
    }
    let meta = diagnostics::export::ExportMeta {
        app_version: app.version,
        session_id: store.session_id.clone(),
        platform: std::env::consts::OS.to_owned(),
        os: os_description(),
        arch: std::env::consts::ARCH.to_owned(),
        now: models::now_ms(),
        native_log: native_log(),
        device: device_description(),
        disk: store.dir().and_then(|dir| downloads::filesystem_space(&dir)),
        player: app.player,
        host_cooldowns: app.host_cooldowns,
        health: store.health(),
    };
    Ok(diagnostics::export::build_json(&files, &meta, input))
}

/// The export as raw bytes (an `ArrayBuffer` in the renderer, which saves it like a backup): no
/// second copy as a JSON string.
#[tauri::command]
async fn export_diagnostics(app: tauri::AppHandle, input: diagnostics::export::ExportInput) -> CmdResult<tauri::ipc::Response> {
    let facts = app_facts(&app).await;
    tokio::task::spawn_blocking(move || diagnostics_document(facts, &input).map(tauri::ipc::Response::new))
        .await
        .map_err(|e| e.to_string())?
}

/// Android: writes the export to `<cacheDir>/exports/` and opens the share sheet, since its
/// webview cannot save files. The user keeps it in Archivos, Drive… or sends it.
#[tauri::command]
async fn share_diagnostics(app: tauri::AppHandle, input: diagnostics::export::ExportInput, file_name: String) -> CmdResult<()> {
    let valid = file_name.starts_with("kaniyomi-logs-")
        && file_name.len() <= 80
        && file_name.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
    if !valid {
        return Err("Invalid export file name".into());
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, input);
        Err("Android only".into())
    }
    #[cfg(target_os = "android")]
    {
        let facts = app_facts(&app).await;
        let cache = app.path().app_cache_dir().map_err(|e| e.to_string())?;
        let authority = android::plugin_fileprovider_authority(&app.config().identifier);
        tokio::task::spawn_blocking(move || {
            let bytes = diagnostics_document(facts, &input)?;
            let dir = cache.join("exports");
            // Only the last export stays: the receiving app copies what it needs.
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).map_err(|e| format!("Could not create the export folder: {e}"))?;
            let path = dir.join(&file_name);
            std::fs::write(&path, bytes).map_err(|e| format!("Could not write the export: {e}"))?;
            android::share_file(&path, &authority, "application/json", "Exportar registros de Kaniyomi")
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

/// Android: its webview cannot save files, so the system picker asks where. False when the user closed it.
#[tauri::command]
async fn save_file(app: tauri::AppHandle, file_name: String, mime: String, data_base64: String) -> CmdResult<bool> {
    use base64::Engine;
    use kaniyomi_android_installer::{AndroidInstallerExt, SaveFileRequest};

    if file_name.trim().is_empty() || file_name.contains(['/', '\\', '\0']) {
        return Err("Invalid file name".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD.decode(data_base64).map_err(|e| format!("Invalid file data: {e}"))?;
    let dir = app.path().app_cache_dir().map_err(|e| e.to_string())?.join("saving");
    let path = dir.join("file");
    let to = path.clone();
    tokio::task::spawn_blocking(move || {
        // What an app closed with the picker open left behind.
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir)?;
        std::fs::write(&to, bytes)
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| format!("Could not prepare the file: {e}"))?;
    let request = SaveFileRequest { path: path.to_string_lossy().into_owned(), name: file_name, mime };
    let result = app.android_installer().save_file(request).await;
    let _ = tokio::fs::remove_file(&path).await;
    result.map(|r| r.saved).map_err(|e| e.to_string())
}

// ============================================================================ bootstrap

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
    diagnostics::attach(&data_dir);
    tracing::info!(
        area = "app",
        event = "app.start",
        key = true,
        "Kaniyomi {} ({} {})",
        app.package_info().version,
        std::env::consts::OS,
        std::env::consts::ARCH
    );
    #[cfg(target_os = "android")]
    {
        let handle = app.handle().clone();
        tauri::async_runtime::spawn(async move {
            match handle.android_installer().process_exits().await {
                Ok(exits) => diagnostics::exits::log(&exits),
                Err(error) => log::warn!("[kaniyomi] cannot read how the app ended: {error}"),
            }
        });
    }
    let page = Arc::new(page::PageLife::default());
    #[cfg(target_os = "android")]
    {
        let (handle, page) = (app.handle().clone(), page.clone());
        tauri::async_runtime::spawn(async move {
            if let Err(error) = handle.android_installer().watch_page_process(move |death| page.died(&death)).await {
                log::warn!("[kaniyomi] the process of the page is not watched: {error}");
            }
        });
    }
    let default_user_dir = data_dir.join("extensions");
    let db = Database::open(
        &data_dir.join("kaniyomi.db"),
        AppSettings::defaults(default_user_dir.to_string_lossy().into_owned()),
    )?;
    let settings = db.get_settings()?;
    set_bridge_auth(&settings);
    let guard = HostGuard::new(Some(&data_dir));
    guard.set_own_servers(own_servers(&settings));
    native_sources::init(guard.clone());

    #[cfg(target_os = "android")]
    let proxy_task = {
        let images = proxy::ApkImages::new(app.handle().clone())?;
        let routes = images.routes();
        app.manage(images);
        proxy::start_with_routes(settings.proxy_port, Some(data_dir.clone()), guard.clone(), routes)
    };
    #[cfg(not(target_os = "android"))]
    let proxy_task = proxy::start_with_data_dir(settings.proxy_port, Some(data_dir.clone()), guard.clone());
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
    let host_guard = guard.clone();
    let sink: EventSink = Arc::new(move |event, mut payload| {
        let name = match event {
            "hostCooldown" => {
                match serde_json::from_value(payload["cooldown"].take()) {
                    Ok(cooldown) => host_guard.import(cooldown),
                    Err(error) => log::warn!("[ext-host] invalid cooldown: {error}"),
                }
                return;
            }
            "hostCleared" => return host_guard.import_cleared(payload["host"].as_str().unwrap_or_default()),
            "extensionsChanged" => "kaniyomi:extensions-changed",
            "ready" => "kaniyomi:ext-host-ready",
            _ => return,
        };
        let _ = handle.emit(name, payload);
    });
    let ext_host = Arc::new(ExtHost::new(root, user_dir, Some(sink)));
    ext_host.set_guard(guard.clone());
    let (handle, host) = (app.handle().clone(), Arc::downgrade(&ext_host));
    guard.set_sink(Arc::new(move |event| {
        let _ = handle.emit("kaniyomi:host-health", event);
        if let Some(host) = host.upgrade() {
            tauri::async_runtime::spawn(async move { host.sync_host_cooldowns().await });
        }
    }));

    let handle = app.handle().clone();
    let downloads_dir = data_dir.join("downloads");
    let dl_sink: downloads::DownloadEventSink = Arc::new(move |event, mut payload| {
        if let Some(path) = payload["localPath"].as_str() {
            payload["localPath"] = json!(relative_download_path(Path::new(path), &downloads_dir));
        }
        let _ = handle.emit(event, payload);
    });
    let http = proxy::build_client(&guard);
    let downloads = Arc::new(downloads::DownloadManager::new(
        data_dir.clone(),
        http.clone(),
        guard.clone(),
        Some(dl_sink),
    ));
    app.manage(AppState {
        db,
        downloads,
        data_dir,
        ext_host: ext_host.clone(),
        suwayomi: SuwayomiClient::new(),
        aniyomi: AniyomiClient::new(),
        http,
        guard,
        probes: Probes::default(),
        proxy_base_url,
        default_user_dir,
        proxy: Mutex::new(Some(proxy_handle)),
        page: page.clone(),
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
        .on_page_load(move |_webview, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Started {
                page.opened();
            }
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
    diagnostics::init();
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
            clear_library,
            add_library_rows,
            is_in_library,
            get_history,
            get_progress_page,
            get_progress_for_media,
            save_progress,
            save_progress_rows,
            carry_progress,
            set_library_category,
            delete_history_entry,
            delete_progress_if_unchanged,
            delete_progress_rows,
            journal_write,
            journal_read,
            clear_history,
            list_categories,
            create_category,
            update_category,
            delete_category,
            reorder_categories,
            restore_backup,
            inspect_backup,
            create_backup,
            list_downloads,
            enqueue_download,
            cancel_download,
            clear_downloads,
            get_backup_source_names,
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
            test_anime_bridge,
            install_anime_bridge_extension,
            uninstall_anime_bridge_extension,
            ping_extensions,
            get_host_cooldowns,
            clear_host_cooldown,
            check_for_updates,
            download_and_install_update,
            log_diagnostics,
            get_diagnostics_status,
            set_diagnostics_config,
            export_diagnostics,
            share_diagnostics,
            save_file,
            clear_diagnostics,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Kaniyomi");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            shutdown(handle);
            diagnostics::shutdown();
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

    /// Serves `routes` as `site.test`; local addresses are never limited. `asked` logs `METHOD path`.
    struct ProbeSite {
        base: String,
        client: reqwest::Client,
        guard: Arc<HostGuard>,
        probes: Probes,
        asked: Arc<Mutex<Vec<String>>>,
    }

    impl ProbeSite {
        async fn new(routes: axum::Router) -> Self {
            let asked = Arc::new(Mutex::new(Vec::new()));
            let log = asked.clone();
            let routes = routes.layer(axum::middleware::from_fn(
                move |request: axum::extract::Request, next: axum::middleware::Next| {
                    log.lock().unwrap().push(format!("{} {}", request.method(), request.uri().path()));
                    next.run(request)
                },
            ));
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let addr = listener.local_addr().unwrap();
            tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
            let guard = HostGuard::new(None);
            let client = reqwest::Client::builder()
                .resolve("site.test", addr)
                .resolve("www.site.test", addr)
                .redirect(host_guard::redirect_policy(guard.clone()))
                .build()
                .unwrap();
            let base = format!("http://site.test:{}", addr.port());
            Self { base, client, guard, probes: Probes::default(), asked }
        }

        async fn check(&self, path: &str) -> ProbeOutcome {
            let target = ProbeTarget::new(&format!("{}{path}", self.base)).unwrap();
            self.probes.check(&self.client, &self.guard, &[target], &[]).await.remove(0)
        }

        fn asked(&self) -> Vec<String> {
            std::mem::take(&mut self.asked.lock().unwrap())
        }
    }

    #[tokio::test]
    async fn probes_use_get_only_when_head_is_not_supported() {
        use axum::{http::StatusCode, routing::any};
        let site = ProbeSite::new(
            axum::Router::new()
                .route("/post-only", axum::routing::post(|| async { "ok" }).get(|| async { "ok" }).head(|| async { StatusCode::METHOD_NOT_ALLOWED }))
                .route("/forbidden", any(|| async { StatusCode::FORBIDDEN }))
                .route("/down", any(|| async { StatusCode::SERVICE_UNAVAILABLE }))
                .route("/slow", any(|| async { std::future::pending::<()>().await })),
        )
        .await;
        for (path, status, requests) in [
            ("/post-only", "online", vec!["HEAD /post-only", "GET /post-only"]),
            ("/forbidden", "degraded", vec!["HEAD /forbidden"]),
            ("/down", "offline", vec!["HEAD /down"]),
            ("/missing", "offline", vec!["HEAD /missing"]),
            ("/slow", "offline", vec!["HEAD /slow"]),
        ] {
            site.probes.forget(None);
            let outcome = site.check(path).await;
            assert_eq!(outcome.status, status, "{path}: {outcome:?}");
            assert_eq!(site.asked(), requests);
        }
        assert!(site.guard.cooldowns().is_empty());
    }

    #[tokio::test]
    async fn probes_are_shared_by_host_and_remembered() {
        let site = ProbeSite::new(axum::Router::new().route("/{lang}", axum::routing::any(|| async { "ok" }))).await;
        let www = site.base.replace("site.test", "www.site.test");
        let targets: Vec<_> = [format!("{}/es", site.base), format!("{}/en", site.base), format!("{www}/fr")]
            .iter()
            .map(|url| ProbeTarget::new(url).unwrap())
            .collect();
        let check = || site.probes.check(&site.client, &site.guard, &targets, &[]);
        let (first, second) = tokio::join!(check(), check());
        assert!(first.iter().chain(&second).all(|outcome| outcome.status == "online"));
        assert_eq!(site.asked().len(), 1);

        // A pause of the Android client counts too, and nothing is sent.
        let paused = Cooldown {
            host: targets[0].host().unwrap(),
            until: models::now_ms() + 60_000,
            reason: CooldownReason::Blocked,
            strikes: 1,
            http_status: None,
            message: None,
        };
        site.probes.forget(None);
        let outcomes = site.probes.check(&site.client, &site.guard, &targets, &[paused]).await;
        assert!(outcomes.iter().all(|outcome| outcome.status == "cooldown"));
        assert!(site.asked().is_empty());
    }

    #[tokio::test]
    async fn a_slow_probe_does_not_hold_back_retry_now() {
        let gate = Arc::new(tokio::sync::Semaphore::new(0));
        let opened = gate.clone();
        let slow = move || async move { drop(opened.acquire().await) };
        let site = ProbeSite::new(axum::Router::new().route("/", axum::routing::any(slow))).await;
        let retry = async {
            while site.asked.lock().unwrap().is_empty() {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            // Not async: it returns while the probe still waits for its answer.
            site.probes.forget(None);
            gate.add_permits(1);
        };
        let (outcome, ()) = tokio::join!(site.check("/"), retry);
        assert_eq!(outcome.status, "online");
        // That answer was from before, so the next check asks again.
        site.check("/").await;
        site.check("/").await;
        assert_eq!(site.asked(), ["HEAD /", "HEAD /"]);
    }

    #[tokio::test]
    async fn an_anti_bot_redirect_is_not_online() {
        use axum::http::{header, StatusCode};
        let site = ProbeSite::new(
            axum::Router::new()
                .route("/", axum::routing::any(|| async { (StatusCode::FOUND, [(header::LOCATION, "/edge/challenge?x=1")]) }))
                .route("/edge/challenge", axum::routing::any(|| async { "verify" })),
        )
        .await;
        let first = site.check("/").await;
        assert_eq!((first.status, first.http_status), ("degraded", Some(302)));
        assert_eq!(first.cooldown_reason, Some(CooldownReason::Challenge));
        let second = site.check("/").await;
        assert_eq!((second.status, second.cooldown_until), ("cooldown", first.cooldown_until));
        let value = serde_json::to_value(&second).unwrap();
        assert_eq!((&value["cooldownReason"], &value["source"]), (&json!("challenge"), &json!("probe")));
        assert_eq!(site.asked(), ["HEAD /"]);
    }

    #[test]
    fn probe_targets_never_reach_the_sites_behind_the_bridges() {
        let extensions = [
            json!({ "id": "suwayomi:1", "sourceOrigin": "suwayomi", "baseUrl": "https://content.test" }),
            json!({ "id": "aniyomi-bridge::1", "sourceOrigin": "aniyomi-bridge", "baseUrl": "https://content.test" }),
            json!({ "id": "md-es", "baseUrl": "https://mangadex.org" }),
            json!({ "id": "mw", "baseUrl": "https://manhwaweb.com" }),
            json!({ "id": "off", "baseUrl": "https://off.test", "enabled": false }),
            json!({ "id": "empty", "baseUrl": "" }),
        ];
        let extra = |id: &str, url: &str| PingTarget { id: id.into(), base_url: url.into() };
        let settings = AppSettings {
            suwayomi_url: "https://mine.test/suwayomi".into(),
            suwayomi_token: "t".into(),
            anime_bridge_url: "https://mine.test/aniyomi/".into(),
            ..AppSettings::defaults(String::new())
        };
        let targets = probe_targets(
            &extensions,
            vec![
                extra("suwayomi:2", "https://content.test"),
                extra("aniyomi-bridge::2", "https://content.test"),
                extra("empty", "https://late.test"),
                extra("disabled", "https://disabled.test"),
                extra("bad", "file:///etc/passwd"),
            ],
            |id| id == "disabled",
            &settings,
        );
        let signed_out: Vec<_> =
            targets.iter().filter(|(_, target)| target.as_ref().is_some_and(|target| target.needs_login)).map(|(id, _)| id.as_str()).collect();
        assert_eq!(signed_out, ["aniyomi-bridge::1", "aniyomi-bridge::2"]);
        let urls: Vec<_> = targets
            .iter()
            .map(|(id, target)| (id.as_str(), target.as_ref().map_or("", |target| target.url.as_str())))
            .collect();
        assert_eq!(
            urls,
            [
                ("aniyomi-bridge::1", "https://mine.test/aniyomi/api/health"),
                ("aniyomi-bridge::2", "https://mine.test/aniyomi/api/health"),
                ("empty", "https://late.test/"),
                ("md-es", "https://api.mangadex.org/ping"),
                ("mw", "https://api.manhwaweb.com/"),
                ("suwayomi:1", "https://mine.test/suwayomi/"),
                ("suwayomi:2", "https://mine.test/suwayomi/"),
            ]
        );
    }

    #[tokio::test]
    async fn each_bridge_of_a_server_has_its_own_check() {
        use axum::{http::StatusCode, routing::any};
        let site = ProbeSite::new(
            axum::Router::new()
                .route("/suwayomi/", any(|| async { StatusCode::NOT_FOUND }))
                .route("/aniyomi/api/health", any(|| async { StatusCode::BAD_GATEWAY })),
        )
        .await;
        let manga = ProbeTarget::suwayomi(&format!("{}/suwayomi", site.base)).unwrap();
        let anime = ProbeTarget::anime_bridge(&format!("{}/aniyomi", site.base)).unwrap();
        let host = anime.host();
        let targets = [manga, anime.clone(), anime];
        let check = || site.probes.check(&site.client, &site.guard, &targets, &[]);
        for _ in 0..2 {
            let statuses: Vec<_> = check().await.iter().map(|outcome| outcome.status).collect();
            assert_eq!(statuses, ["online", "offline", "offline"]);
        }
        assert_eq!(site.asked().len(), 2);
        site.probes.forget(Some("other.test"));
        check().await;
        assert!(site.asked().is_empty());
        site.probes.forget(host.as_deref());
        check().await;
        assert_eq!(site.asked().len(), 2);
    }

    #[test]
    fn only_the_bridges_of_a_kaniyomi_server_need_a_session() {
        for url in ["https://k.test/suwayomi", "https://k.test/suwayomi/", " http://k.test:8787/suwayomi// "] {
            assert!(is_comunidad_bridge_path(url, "/suwayomi"), "{url}");
            assert!(!is_comunidad_bridge_path(url, "/aniyomi"), "{url}");
        }
        for url in ["http://192.168.1.5:4567", "https://k.test/suwayomi-2", "https://k.test/x/suwayomi", "https://suwayomi", "/suwayomi", ""] {
            assert!(!is_comunidad_bridge_path(url, "/suwayomi"), "{url}");
        }
        assert!(suwayomi::needs_login("https://k.test/suwayomi/api/graphql", " ") && suwayomi::needs_login("", ""));
        assert!(aniyomi::needs_login("https://k.test/aniyomi/api/health", "") && aniyomi::needs_login("", ""));
        assert!(!suwayomi::needs_login("https://k.test/suwayomi", "t") && !suwayomi::needs_login("http://192.168.1.5:4567", ""));
        assert!(!aniyomi::needs_login("https://k.test/aniyomi", "t") && !aniyomi::needs_login("http://192.168.1.5:4568", ""));
    }

    #[tokio::test]
    async fn signed_out_bridges_are_never_asked_but_a_lan_server_is() {
        use axum::{http::Uri, Json};
        let _lock = suwayomi::BRIDGE_TEST_LOCK.lock().await;
        let site = ProbeSite::new(axum::Router::new().fallback(|uri: Uri| async move {
            Json(if uri.path().ends_with("/api/graphql") {
                json!({ "data": { "sources": { "nodes": [{ "id": "1", "name": "Manga" }] } } })
            } else {
                json!([{ "id": "aniyomi-bridge::1", "name": "Anime" }])
            })
        }))
        .await;
        // Unlike `site.test`, this one is resolved without the client of the test.
        let base = format!("http://127.0.0.1:{}", site.base.rsplit(':').next().unwrap());
        let settings = |manga: &str, anime: &str, token: &str| {
            let settings = AppSettings {
                suwayomi_url: format!("{base}{manga}"),
                suwayomi_token: token.into(),
                anime_bridge_url: format!("{base}{anime}"),
                anime_bridge_token: token.into(),
                ..AppSettings::defaults(String::new())
            };
            set_bridge_auth(&settings);
            settings
        };
        let (manga, anime) = (SuwayomiClient::new(), AniyomiClient::new());

        for slash in ["", "/"] {
            let signed_out = settings(&format!("/suwayomi{slash}"), &format!("/aniyomi{slash}"), "");
            for force in [false, true] {
                assert_eq!(bridge_extensions(&manga, &anime, &signed_out, force).await, (Ok(vec![]), Ok(vec![])));
            }
            let extra = ["suwayomi:1", "aniyomi-bridge::1"].map(|id| PingTarget { id: id.into(), base_url: String::new() });
            let targets: Vec<_> = probe_targets(&[], extra.into(), |_| false, &signed_out).into_values().flatten().collect();
            let health = site.probes.check(&site.client, &site.guard, &targets, &[]).await;
            assert_eq!(health.len(), 2);
            assert!(health.iter().all(|outcome| outcome.status == "unknown" && outcome.message.contains("Inicia sesión")));
            // Nor by anything else the app asks for, which says what to do.
            let error = manga.get_chapters(&signed_out.suwayomi_url, "suwayomi:1", "7").await.unwrap_err();
            assert!(error.contains("inicia sesión en Comunidad"), "{error}");
            let error = anime.episodes(&signed_out.anime_bridge_url, "", "aniyomi-bridge::1", "/a").await.unwrap_err();
            assert!(error.contains("inicia sesión en Comunidad"), "{error}");
        }
        assert_eq!(site.asked(), [""; 0]);

        for (open, paths) in [
            (settings("", "", ""), ["GET /api/sources", "POST /api/graphql"]),
            (settings("/suwayomi", "/aniyomi", "t"), ["GET /aniyomi/api/sources", "POST /suwayomi/api/graphql"]),
        ] {
            set_bridge_auth(&open);
            let (manga, anime) = bridge_extensions(&manga, &anime, &open, true).await;
            assert_eq!((manga.unwrap().len(), anime.unwrap().len()), (1, 1));
            let mut asked = site.asked();
            asked.sort();
            assert_eq!(asked, paths);
        }
        suwayomi::set_bridge_auth("", "");
        aniyomi::set_bridge_auth("", "");
    }

    #[test]
    fn own_servers_include_both_bridges() {
        let settings = AppSettings {
            suwayomi_url: "https://manga.test/suwayomi".into(),
            anime_bridge_url: "https://anime.test/aniyomi".into(),
            ..AppSettings::defaults(String::new())
        };
        let guard = HostGuard::new(None);
        guard.set_own_servers(own_servers(&settings));
        let mut hosts = guard.own_hosts();
        hosts.sort();
        assert_eq!(hosts, ["anime.test", "kaniyomi.ishiroart.com", "manga.test"]);
    }

    #[test]
    fn cooldowns_of_both_clients_are_merged_by_host() {
        let cooldown = |host: &str, until| Cooldown {
            host: host.into(),
            until,
            reason: CooldownReason::RateLimited,
            strikes: 1,
            http_status: Some(429),
            message: None,
        };
        let merged = merge_cooldowns([
            vec![cooldown("a.test", 10), cooldown("b.test", 30)],
            vec![cooldown("a.test", 20), cooldown("b.test", 5), cooldown("c.test", 1)],
        ]);
        let merged: Vec<_> = merged.iter().map(|cooldown| (cooldown.host.as_str(), cooldown.until)).collect();
        assert_eq!(merged, [("a.test", 20), ("b.test", 30), ("c.test", 1)]);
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
        assert!(proxy::build_client(&HostGuard::new(None)).get(&url).send().await.unwrap().status().is_success());
        assert!(build_apk_client().unwrap().get(&url).send().await.is_err());
    }
}
