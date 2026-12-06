//! Built-in Mihon/Aniyomi-style auto-updater (Linux, Windows, Android).
//!
//! ## Checking (`check_for_updates`)
//!
//! 1. Fetches the update feed — `https://api.github.com/repos/WilkerDev1/kaniyomi/releases/latest`
//!    by default, or `KANIYOMI_UPDATE_URL` (a GitHub-release-shaped JSON *or* a `latest.json`
//!    manifest; handy for testing against a local server). `KANIYOMI_GITHUB_TOKEN` (optional) is
//!    sent to `api.github.com` to lift the anonymous rate limit.
//! 2. A repository without releases (HTTP 404) is "no update", never an error. Network / HTTP
//!    failures are reported in `UpdateInfo.error` instead of throwing.
//! 3. If the release carries a `latest.json` asset it is used to pick the platform package:
//!
//!    ```json
//!    { "version": "0.2.0", "notes": "…", "publishedAt": "2026-12-01T00:00:00Z",
//!      "platforms": {
//!        "linux-x86_64":   { "name": "Kaniyomi_0.2.0_amd64.AppImage", "url": "https://…", "sha256": "…", "signature": "…", "size": 123 },
//!        "windows-x86_64": { … },
//!        "android-arm64":  { … } } }
//!    ```
//!
//!    (`pub_date` is accepted as an alias of `publishedAt`.) Otherwise the asset is chosen from
//!    the release's `assets` list — Linux: `.AppImage` → `kaniyomi-linux-x86_64.tar.gz` → `.deb`
//!    (the portable `.tar.gz` wins when Kaniyomi runs from a portable / `~/.local/bin` install);
//!    Windows: `-setup.exe` → `.exe` → `.msi`; Android: `arm64` `.apk` → `universal` `.apk` → any
//!    `.apk`. GitHub's per-asset `digest` (`sha256:…`) is used as the expected checksum.
//! 4. Versions are compared as SemVer (`v` prefix, missing minor/patch and pre-releases handled).
//!
//! ## Installing (`download_and_install_update`)
//!
//! Streams the asset to a temporary file, emitting `kaniyomi:update-progress` events
//! (`{ stage, downloaded, total, percent, message }`), verifies SHA-256 and the release
//! signature according to the policy below, and then installs:
//!
//! * **Linux** — AppImage (`$APPIMAGE` set): atomic swap of the AppImage + relaunch.
//!   `.tar.gz` / raw binary with a writable executable (portable tree or `~/.local/bin`):
//!   atomic replacement (+ the portable tree's `runtime/`, `extensions/`, … when present) and
//!   relaunch. Anything else (`.deb`, read-only installs): saved to `~/Downloads` and opened.
//! * **Windows** — runs the `.exe` (NSIS) / `.msi` installer detached and exits.
//! * **Android** — stores `kaniyomi-update.apk` in the app cache dir and opens the system
//!   package installer (see `android.rs` for the manifest requirements).
//!
//! Downloads are only accepted from GitHub (`github.com`, `*.githubusercontent.com`), from URLs
//! returned by the last check, from the `KANIYOMI_UPDATE_URL` host or from hosts listed in
//! `KANIYOMI_UPDATE_ALLOWED_HOSTS` (comma separated).
//!
//! ## Ed25519 signatures
//!
//! A configured public key requires a valid signature for official Kaniyomi GitHub releases.
//! For other update sources, a supplied signature is verified when a key is configured.
//! `signature` in `latest.json` is the base64 (or hex) 64-byte Ed25519 signature of either
//!
//! * the **asset bytes** — what `scripts/sign-and-publish-release.sh` produces
//!   (`openssl pkeyutl -sign -rawin -in <asset>`, the `<asset>.sig` files), or
//! * the raw 32-byte **SHA-256 digest** of the asset (cheaper for huge files).
//!
//! **Where the public key goes:** set `KANIYOMI_UPDATE_PUBKEY` *at build time*
//! (`KANIYOMI_UPDATE_PUBKEY=<key> npx tauri build`) to embed it in the binary
//! ([`EMBEDDED_PUBLIC_KEY`]); the same variable at *run time* is only consulted when nothing was
//! embedded (development). The `publicKey` inside `latest.json` is never trusted (anyone able to
//! swap the manifest could swap it too). Accepted key formats: the PEM file
//! (`kaniyomi-ed25519.pub` from `scripts/generate-signing-keys.sh`), base64 DER/SPKI (one line —
//! recommended for env vars), or the raw 32-byte key in base64/hex:
//!
//! ```sh
//! openssl pkey -pubin -in kaniyomi-ed25519.pub -outform DER | base64 -w0   # → KANIYOMI_UPDATE_PUBKEY
//! ```
// Desktop installers (AppImage / tar.gz / NSIS / MSI helpers) are unused on Android & iOS.
#![cfg_attr(mobile, allow(dead_code))]

use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::Engine;
use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;
use url::Url;

pub const RELEASES_API_URL: &str = "https://api.github.com/repos/WilkerDev1/kaniyomi/releases/latest";
pub const RELEASES_PAGE_URL: &str = "https://github.com/WilkerDev1/kaniyomi/releases";
pub const PROGRESS_EVENT: &str = "kaniyomi:update-progress";
pub const UPDATE_URL_ENV: &str = "KANIYOMI_UPDATE_URL";
pub const PUBKEY_ENV: &str = "KANIYOMI_UPDATE_PUBKEY";
pub const ALLOWED_HOSTS_ENV: &str = "KANIYOMI_UPDATE_ALLOWED_HOSTS";
pub const GITHUB_TOKEN_ENV: &str = "KANIYOMI_GITHUB_TOKEN";

/// Default Ed25519 release signing public key (base64 DER/SPKI — safe to ship publicly).
/// Private key lives strictly offline on the maintainer's laptop (`~/.config/kaniyomi-signing/`).
pub const DEFAULT_PUBLIC_KEY: &str = "MCowBQYDK2VwAyEAamTIKf/6rGogvpjJ2/khNmgUKZIveC1QfQeHynrtW/4=";

/// Ed25519 public key embedded at build time (`KANIYOMI_UPDATE_PUBKEY=… tauri build`),
/// defaulting to [`DEFAULT_PUBLIC_KEY`].
pub const EMBEDDED_PUBLIC_KEY: &str = match option_env!("KANIYOMI_UPDATE_PUBKEY") {
    Some(k) => k,
    None => DEFAULT_PUBLIC_KEY,
};

/// Sanity cap for a downloaded package.
const MAX_ASSET_BYTES: u64 = 2 * 1024 * 1024 * 1024;

// ============================================================================ wire types

/// Mirrors `UpdateInfo` in shared/types.ts.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInfo {
    pub available: bool,
    pub current_version: String,
    pub latest_version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub release_name: Option<String>,
    pub release_notes: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub published_at: Option<String>,
    pub html_url: String,
    pub platform: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asset_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asset_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sha256: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub signed: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Stage {
    Downloading,
    Verifying,
    Installing,
    Ready,
    Error,
}

/// Mirrors `UpdateProgressEvent` in shared/types.ts.
#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct UpdateProgress {
    pub stage: Stage,
    pub downloaded: u64,
    pub total: u64,
    pub percent: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

impl UpdateProgress {
    pub fn new(stage: Stage, downloaded: u64, total: u64, message: Option<String>) -> Self {
        Self {
            stage,
            downloaded,
            total,
            percent: percent(downloaded, total),
            message,
        }
    }
}

fn percent(downloaded: u64, total: u64) -> f64 {
    if total == 0 {
        return 0.0;
    }
    let p = (downloaded as f64 / total as f64 * 100.0).min(100.0);
    (p * 10.0).round() / 10.0
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub enum InstallAction {
    Relaunched,
    InstallerLaunched,
    AndroidInstaller,
    DownloadedOnly,
}

/// Mirrors `UpdateInstallResult` in shared/types.ts.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInstallResult {
    pub ok: bool,
    pub action: InstallAction,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_path: Option<String>,
    pub message: String,
}

fn install_result(ok: bool, action: InstallAction, file: Option<&Path>, message: impl Into<String>) -> UpdateInstallResult {
    UpdateInstallResult {
        ok,
        action,
        file_path: file.map(|p| p.to_string_lossy().into_owned()),
        message: message.into(),
    }
}

/// Argument of `downloadAndInstallUpdate` in shared/types.ts.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateInstallInput {
    pub asset_url: String,
    #[serde(default)]
    pub asset_name: Option<String>,
    #[serde(default)]
    pub expected_sha256: Option<String>,
    #[serde(default)]
    pub signature: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct GhRelease {
    #[serde(default)]
    pub tag_name: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub body: Option<String>,
    #[serde(default)]
    pub published_at: Option<String>,
    #[serde(default)]
    pub html_url: Option<String>,
    #[serde(default)]
    pub draft: bool,
    #[serde(default)]
    pub assets: Vec<GhAsset>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct GhAsset {
    pub name: String,
    pub browser_download_url: String,
    #[serde(default)]
    pub size: u64,
    /// `sha256:<hex>` (GitHub computes it for every uploaded asset).
    #[serde(default)]
    pub digest: Option<String>,
}

/// `latest.json` release manifest.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateManifest {
    #[serde(default)]
    pub version: String,
    #[serde(default)]
    pub notes: Option<String>,
    #[serde(default, alias = "pub_date")]
    pub published_at: Option<String>,
    #[serde(default)]
    pub platforms: BTreeMap<String, ManifestPlatform>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct ManifestPlatform {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub sha256: Option<String>,
    #[serde(default)]
    pub signature: Option<String>,
    #[serde(default)]
    pub size: Option<u64>,
}

// ============================================================================ SemVer

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PreId {
    Num(u64),
    Alpha(String),
}

impl Ord for PreId {
    fn cmp(&self, other: &Self) -> Ordering {
        match (self, other) {
            (PreId::Num(a), PreId::Num(b)) => a.cmp(b),
            (PreId::Num(_), PreId::Alpha(_)) => Ordering::Less,
            (PreId::Alpha(_), PreId::Num(_)) => Ordering::Greater,
            (PreId::Alpha(a), PreId::Alpha(b)) => a.cmp(b),
        }
    }
}

impl PartialOrd for PreId {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// Lenient SemVer: `v1.2.3`, `1.2`, `release-1.2.3-rc.1+build.5`, …
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Version {
    pub major: u64,
    pub minor: u64,
    pub patch: u64,
    pub pre: Vec<PreId>,
}

impl Version {
    pub fn parse(raw: &str) -> Option<Self> {
        let s = raw.trim();
        let s = &s[s.find(|c: char| c.is_ascii_digit())?..];
        let s = s.split('+').next().unwrap_or("");
        let (core, pre) = match s.split_once('-') {
            Some((c, p)) => (c, Some(p)),
            None => (s, None),
        };
        let parts: Vec<&str> = core.split('.').collect();
        if parts.len() > 3 {
            return None;
        }
        let mut nums = [0u64; 3];
        for (i, p) in parts.iter().enumerate() {
            if p.is_empty() || !p.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            nums[i] = p.parse().ok()?;
        }
        let mut ids = Vec::new();
        if let Some(pre) = pre {
            for id in pre.split('.') {
                if id.is_empty() {
                    return None;
                }
                ids.push(if id.bytes().all(|b| b.is_ascii_digit()) {
                    PreId::Num(id.parse().ok()?)
                } else {
                    PreId::Alpha(id.to_ascii_lowercase())
                });
            }
        }
        Some(Self {
            major: nums[0],
            minor: nums[1],
            patch: nums[2],
            pre: ids,
        })
    }
}

impl Ord for Version {
    fn cmp(&self, other: &Self) -> Ordering {
        (self.major, self.minor, self.patch)
            .cmp(&(other.major, other.minor, other.patch))
            .then_with(|| match (self.pre.is_empty(), other.pre.is_empty()) {
                (true, true) => Ordering::Equal,
                (true, false) => Ordering::Greater,
                (false, true) => Ordering::Less,
                (false, false) => self.pre.cmp(&other.pre),
            })
    }
}

impl PartialOrd for Version {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

/// `true` when `candidate` is a strictly newer version than `current`.
pub fn is_newer(candidate: &str, current: &str) -> bool {
    match (Version::parse(candidate), Version::parse(current)) {
        (Some(a), Some(b)) => a > b,
        _ => false,
    }
}

/// `v0.2.0` → `0.2.0` (anything before the first digit is a tag prefix).
pub fn normalize_version(tag: &str) -> String {
    let t = tag.trim();
    match t.find(|c: char| c.is_ascii_digit()) {
        Some(i) => t[i..].to_string(),
        None => t.to_string(),
    }
}

// ============================================================================ platform & assets

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Target {
    pub os: &'static str,
    pub arch: &'static str,
}

impl Target {
    pub fn current() -> Self {
        Self {
            os: std::env::consts::OS,
            arch: std::env::consts::ARCH,
        }
    }

    /// `linux-x86_64`, `windows-x86_64`, `android-arm64`, `macos-aarch64`, …
    pub fn key(&self) -> String {
        let arch = match (self.os, self.arch) {
            ("android", "aarch64") => "arm64",
            ("android", "arm") => "armv7",
            (_, a) => a,
        };
        format!("{}-{arch}", self.os)
    }

    fn manifest_keys(&self) -> Vec<String> {
        let mut keys = vec![self.key()];
        let mut push = |k: String| {
            if !keys.contains(&k) {
                keys.push(k);
            }
        };
        push(format!("{}-{}", self.os, self.arch));
        match self.os {
            "android" => {
                push("android-universal".into());
                push("android".into());
            }
            "macos" => push(format!("darwin-{}", self.arch)),
            os => push(os.to_string()),
        }
        keys
    }
}

fn arch_tokens(arch: &str) -> &'static [&'static str] {
    match arch {
        "x86_64" => &["x86_64", "amd64", "x64"],
        "aarch64" => &["aarch64", "arm64"],
        "arm" => &["armv7", "armeabi", "armhf"],
        "x86" => &["i686", "i386"],
        _ => &[],
    }
}

const ALL_ARCH_TOKENS: [&str; 10] = [
    "x86_64", "amd64", "x64", "aarch64", "arm64", "armv7", "armeabi", "armhf", "i686", "i386",
];

fn mentions_own_arch(name: &str, arch: &str) -> bool {
    arch_tokens(arch).iter().any(|t| name.contains(t))
}

fn mentions_foreign_arch(name: &str, arch: &str) -> bool {
    !mentions_own_arch(name, arch) && ALL_ARCH_TOKENS.iter().any(|t| name.contains(t))
}

/// Lower rank = better. `None` = not installable on `target`.
fn asset_rank(name: &str, target: Target, prefer_portable: bool) -> Option<u8> {
    let n = name.to_ascii_lowercase();
    if n.ends_with(".sig") || n.ends_with(".sha256") || n.ends_with(".asc") || n.ends_with(".json") {
        return None;
    }
    match target.os {
        "linux" => {
            if mentions_foreign_arch(&n, target.arch) {
                return None;
            }
            let (appimage, portable) = if prefer_portable { (1, 0) } else { (0, 1) };
            if n.ends_with(".appimage") {
                Some(appimage)
            } else if (n.ends_with(".tar.gz") || n.ends_with(".tgz")) && n.contains("linux") {
                Some(portable)
            } else if n.ends_with(".deb") {
                Some(2)
            } else if n.ends_with(".rpm") {
                Some(3)
            } else {
                None
            }
        }
        "windows" => {
            if mentions_foreign_arch(&n, target.arch) {
                return None;
            }
            if n.ends_with("-setup.exe") || n.ends_with("_setup.exe") {
                Some(0)
            } else if n.ends_with(".exe") {
                Some(1)
            } else if n.ends_with(".msi") {
                Some(2)
            } else {
                None
            }
        }
        "android" => {
            if !n.ends_with(".apk") {
                return None;
            }
            Some(if mentions_own_arch(&n, target.arch) {
                0
            } else if n.contains("universal") {
                1
            } else if mentions_foreign_arch(&n, target.arch) {
                3
            } else {
                2
            })
        }
        "macos" => {
            if mentions_foreign_arch(&n, target.arch) && !n.contains("universal") {
                return None;
            }
            if n.ends_with(".dmg") {
                Some(0)
            } else if n.ends_with(".app.tar.gz") {
                Some(1)
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Picks the best release asset for `target` (stable: the first of equally ranked assets).
pub fn select_asset(assets: &[GhAsset], target: Target, prefer_portable: bool) -> Option<&GhAsset> {
    assets
        .iter()
        .filter_map(|a| asset_rank(&a.name, target, prefer_portable).map(|r| (r, a)))
        .min_by_key(|(r, _)| *r)
        .map(|(_, a)| a)
}

/// Linux: a portable tree (`run-kaniyomi` / `runtime/` next to the binary) or a
/// `~/.local/bin/kaniyomi` install is updated from the `.tar.gz`, not the AppImage.
fn prefer_portable_linux() -> bool {
    if std::env::consts::OS != "linux" || std::env::var_os("APPIMAGE").is_some() {
        return false;
    }
    let Ok(exe) = std::env::current_exe() else {
        return false;
    };
    let exe = exe.canonicalize().unwrap_or(exe);
    let Some(dir) = exe.parent() else {
        return false;
    };
    dir.join("run-kaniyomi").is_file() || dir.join("runtime").is_dir() || dir.ends_with(".local/bin")
}

/// Normalises a checksum (`sha256:ABC…` → `abc…`); `None` unless it is 64 hex digits.
pub fn parse_digest(raw: &str) -> Option<String> {
    let t = raw.trim();
    let t = if t.len() > 7 && t[..7].eq_ignore_ascii_case("sha256:") { &t[7..] } else { t };
    let t = t.trim().to_ascii_lowercase();
    (t.len() == 64 && t.bytes().all(|b| b.is_ascii_hexdigit())).then_some(t)
}

fn file_name_from_url(u: &str) -> String {
    Url::parse(u)
        .ok()
        .and_then(|p| p.path_segments().and_then(|mut s| s.next_back().map(str::to_string)))
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "kaniyomi-update".into())
}

/// Keeps a safe single path component (`[A-Za-z0-9._-]`).
pub fn sanitize_file_name(name: &str) -> String {
    let last = name.rsplit(['/', '\\']).next().unwrap_or("");
    let cleaned: String = last
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') { c } else { '_' })
        .collect();
    let cleaned = cleaned.trim_matches('.').to_string();
    if cleaned.is_empty() {
        "kaniyomi-update".into()
    } else {
        cleaned
    }
}

// ============================================================================ check

fn user_agent() -> String {
    format!("Kaniyomi-Updater/{} (+{RELEASES_PAGE_URL})", env!("CARGO_PKG_VERSION"))
}

/// HTTP client for big downloads: no overall timeout, but stalled connections fail.
pub fn build_client() -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(20))
        .read_timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::limited(10))
        .build()
        .expect("reqwest client")
}

/// `Ok(None)` for HTTP 404 (e.g. a repository without releases yet).
async fn get_json(client: &reqwest::Client, url: &str) -> Result<Option<Value>, String> {
    let mut req = client
        .get(url)
        .header(reqwest::header::USER_AGENT, user_agent())
        .header(reqwest::header::ACCEPT, "application/vnd.github+json, application/json;q=0.9, */*;q=0.1")
        .timeout(Duration::from_secs(20));
    if url.starts_with("https://api.github.com/") {
        if let Some(token) = std::env::var(GITHUB_TOKEN_ENV).ok().filter(|t| !t.trim().is_empty()) {
            req = req.bearer_auth(token.trim());
        }
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("No se pudo consultar el servidor de actualizaciones: {e}"))?;
    let status = resp.status();
    if status == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !status.is_success() {
        let hint = if status == reqwest::StatusCode::FORBIDDEN || status == reqwest::StatusCode::TOO_MANY_REQUESTS {
            " (límite de peticiones de GitHub; inténtalo más tarde)"
        } else {
            ""
        };
        return Err(format!("El servidor de actualizaciones respondió HTTP {}{hint}", status.as_u16()));
    }
    resp.json::<Value>()
        .await
        .map(Some)
        .map_err(|e| format!("Respuesta de actualizaciones inválida: {e}"))
}

/// Checks the default feed (or `KANIYOMI_UPDATE_URL`) for `current_version`. Never fails:
/// problems end up in `UpdateInfo.error`.
pub async fn check_for_updates(client: &reqwest::Client, current_version: &str) -> UpdateInfo {
    let feed = std::env::var(UPDATE_URL_ENV)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| RELEASES_API_URL.to_string());
    check_for_updates_at(client, &feed, current_version, Target::current(), prefer_portable_linux()).await
}

pub async fn check_for_updates_at(
    client: &reqwest::Client,
    feed_url: &str,
    current_version: &str,
    target: Target,
    prefer_portable: bool,
) -> UpdateInfo {
    let current = normalize_version(current_version);
    let mut info = UpdateInfo {
        current_version: current.clone(),
        latest_version: current,
        html_url: RELEASES_PAGE_URL.into(),
        platform: target.key(),
        ..Default::default()
    };
    let feed = match get_json(client, feed_url).await {
        Ok(Some(v)) => v,
        Ok(None) => return info,
        Err(e) => {
            info.error = Some(e);
            return info;
        }
    };
    if feed.get("tag_name").is_some() {
        match serde_json::from_value::<GhRelease>(feed) {
            Ok(rel) => resolve_release(client, rel, info, target, prefer_portable).await,
            Err(e) => {
                info.error = Some(format!("Release de GitHub inválida: {e}"));
                info
            }
        }
    } else if feed.get("version").is_some() && feed.get("platforms").is_some() {
        match serde_json::from_value::<UpdateManifest>(feed) {
            Ok(m) => {
                apply_manifest(&mut info, &m, target);
                finalize(info)
            }
            Err(e) => {
                info.error = Some(format!("latest.json inválido: {e}"));
                info
            }
        }
    } else {
        info.error = Some("Formato de feed de actualizaciones no reconocido".into());
        info
    }
}

async fn resolve_release(
    client: &reqwest::Client,
    rel: GhRelease,
    mut info: UpdateInfo,
    target: Target,
    prefer_portable: bool,
) -> UpdateInfo {
    if rel.draft {
        return info;
    }
    let tag = if rel.tag_name.trim().is_empty() { rel.name.as_deref().unwrap_or("") } else { rel.tag_name.as_str() };
    let latest = normalize_version(tag);
    if !latest.is_empty() {
        info.latest_version = latest;
    }
    info.release_name = rel.name.clone().filter(|n| !n.trim().is_empty());
    info.release_notes = rel.body.clone().unwrap_or_default();
    info.published_at = rel.published_at.clone();
    if let Some(u) = rel.html_url.clone().filter(|u| !u.trim().is_empty()) {
        info.html_url = u;
    }

    let mut from_manifest = false;
    if let Some(asset) = rel.assets.iter().find(|a| a.name.eq_ignore_ascii_case("latest.json")) {
        let manifest = get_json(client, &asset.browser_download_url)
            .await
            .and_then(|v| v.ok_or_else(|| "latest.json no encontrado".to_string()))
            .and_then(|v| serde_json::from_value::<UpdateManifest>(v).map_err(|e| format!("latest.json inválido: {e}")));
        match manifest {
            Ok(m) => from_manifest = apply_manifest(&mut info, &m, target),
            Err(e) => log::warn!("[updater] ignoring latest.json: {e}"),
        }
    }
    if !from_manifest {
        if let Some(a) = select_asset(&rel.assets, target, prefer_portable) {
            info.asset_name = Some(a.name.clone());
            info.asset_url = Some(a.browser_download_url.clone());
            info.size_bytes = (a.size > 0).then_some(a.size);
            info.sha256 = a.digest.as_deref().and_then(parse_digest);
        }
    }
    finalize(info)
}

/// Applies a manifest; `true` when it provided a package for `target`.
fn apply_manifest(info: &mut UpdateInfo, m: &UpdateManifest, target: Target) -> bool {
    let v = normalize_version(&m.version);
    if !v.is_empty() {
        info.latest_version = v;
    }
    if info.release_notes.trim().is_empty() {
        if let Some(n) = m.notes.as_ref().filter(|n| !n.trim().is_empty()) {
            info.release_notes = n.clone();
        }
    }
    if info.published_at.is_none() {
        info.published_at = m.published_at.clone();
    }
    let Some(p) = target
        .manifest_keys()
        .iter()
        .find_map(|k| m.platforms.get(k))
        .filter(|p| !p.url.trim().is_empty())
    else {
        return false;
    };
    info.asset_url = Some(p.url.trim().to_string());
    info.asset_name = Some(
        p.name
            .clone()
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| file_name_from_url(&p.url)),
    );
    info.size_bytes = p.size.filter(|s| *s > 0);
    info.sha256 = p.sha256.as_deref().and_then(parse_digest);
    info.signature = p.signature.clone().filter(|s| !s.trim().is_empty());
    true
}

fn finalize(mut info: UpdateInfo) -> UpdateInfo {
    info.available = is_newer(&info.latest_version, &info.current_version);
    info.signed = Some(info.signature.is_some() && configured_public_key().is_some());
    if info.available {
        match &info.asset_url {
            Some(u) => remember_offered(u),
            None => {
                info.error = Some(format!(
                    "La versión {} no incluye un paquete para {}; descárgala desde la página de releases.",
                    info.latest_version, info.platform
                ))
            }
        }
    }
    info
}

// ============================================================================ download allowlist

static OFFERED: Mutex<Vec<String>> = Mutex::new(Vec::new());

fn remember_offered(url: &str) {
    let mut list = OFFERED.lock().unwrap_or_else(|p| p.into_inner());
    if !list.iter().any(|u| u == url) {
        list.push(url.to_string());
        if list.len() > 16 {
            list.remove(0);
        }
    }
}

/// Validates an `assetUrl` before downloading it (see the module docs).
pub fn asset_url_allowed(raw: &str) -> Result<Url, String> {
    let raw = raw.trim();
    let url = Url::parse(raw).map_err(|_| format!("URL de actualización inválida: \"{raw}\""))?;
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    let offered = OFFERED
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .iter()
        .any(|u| u == raw);
    if offered && matches!(url.scheme(), "https" | "http") {
        return Ok(url);
    }
    if url.scheme() != "https" {
        return Err("Solo se aceptan descargas de actualizaciones por https".into());
    }
    let github = host == "github.com" || host.ends_with(".github.com") || host.ends_with(".githubusercontent.com");
    let feed_host = std::env::var(UPDATE_URL_ENV)
        .ok()
        .and_then(|f| Url::parse(f.trim()).ok())
        .and_then(|f| f.host_str().map(str::to_ascii_lowercase))
        .is_some_and(|h| h == host);
    let extra = std::env::var(ALLOWED_HOSTS_ENV)
        .map(|v| v.split(',').any(|h| h.trim().eq_ignore_ascii_case(&host)))
        .unwrap_or(false);
    if github || feed_host || extra {
        Ok(url)
    } else {
        Err(format!(
            "Descarga rechazada: «{host}» no es GitHub ni un host de actualizaciones configurado"
        ))
    }
}

// ============================================================================ download & verify

#[derive(Debug, Clone)]
pub struct Downloaded {
    pub path: PathBuf,
    pub size: u64,
    pub sha256: String,
    pub digest: [u8; 32],
}

fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Streams an asset into a unique partial file, hashes it, and renames it to the destination.
pub async fn download_to<F>(
    client: &reqwest::Client,
    url: &str,
    dest: &Path,
    size_hint: Option<u64>,
    progress: &F,
) -> Result<Downloaded, String>
where
    F: Fn(UpdateProgress) + Send + Sync,
{
    if let Some(parent) = dest.parent() {
        tokio::fs::create_dir_all(parent)
            .await
            .map_err(|e| format!("No se pudo crear {}: {e}", parent.display()))?;
    }
    let file_name = dest
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "kaniyomi-update".into());
    let timestamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    let part = dest.with_file_name(format!("{file_name}.part-{}-{timestamp}", std::process::id()));

    let resp = client
        .get(url)
        .header(reqwest::header::USER_AGENT, user_agent())
        .header(reqwest::header::ACCEPT, "application/octet-stream, */*;q=0.5")
        .send()
        .await
        .map_err(|e| format!("Descarga fallida: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("La descarga respondió HTTP {}", resp.status().as_u16()));
    }
    let total = resp.content_length().or(size_hint).unwrap_or(0);
    if total > MAX_ASSET_BYTES {
        return Err("El paquete de actualización es demasiado grande".into());
    }
    let mut file = tokio::fs::File::create_new(&part)
        .await
        .map_err(|e| format!("No se pudo crear {}: {e}", part.display()))?;
    let result = async {
        let mut hasher = Sha256::new();
        let mut downloaded = 0u64;
        let mut last_emit = Instant::now();
        let mut last_pct = 0.0f64;
        progress(UpdateProgress::new(Stage::Downloading, 0, total, Some(format!("Descargando {file_name}…"))));
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.map_err(|e| format!("Descarga interrumpida: {e}"))?;
            downloaded += chunk.len() as u64;
            if downloaded > MAX_ASSET_BYTES {
                return Err("El paquete de actualización es demasiado grande".into());
            }
            hasher.update(&chunk);
            file.write_all(&chunk)
                .await
                .map_err(|e| format!("No se pudo escribir la descarga: {e}"))?;
            let pct = percent(downloaded, total);
            if pct - last_pct >= 1.0 || last_emit.elapsed() >= Duration::from_millis(200) {
                progress(UpdateProgress::new(Stage::Downloading, downloaded, total, None));
                last_pct = pct;
                last_emit = Instant::now();
            }
        }
        file.flush().await.map_err(|e| format!("No se pudo guardar la descarga: {e}"))?;
        file.sync_all().await.map_err(|e| format!("No se pudo guardar la descarga: {e}"))?;
        drop(file);
        tokio::fs::rename(&part, dest)
            .await
            .map_err(|e| format!("No se pudo mover la descarga: {e}"))?;
        let out = hasher.finalize();
        let mut digest = [0u8; 32];
        digest.copy_from_slice(&out);
        let total = if total == 0 { downloaded } else { total };
        progress(UpdateProgress::new(
            Stage::Downloading,
            downloaded,
            total,
            Some("Descarga completa".into()),
        ));
        Ok(Downloaded {
            path: dest.to_path_buf(),
            size: downloaded,
            sha256: to_hex(&digest),
            digest,
        })
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(&part).await;
    }
    result
}

/// `Ok(true)` verified, `Ok(false)` nothing to verify against, `Err` mismatch / malformed.
pub fn verify_sha256(actual_hex: &str, expected: Option<&str>) -> Result<bool, String> {
    let Some(expected) = expected.map(str::trim).filter(|e| !e.is_empty()) else {
        return Ok(false);
    };
    let expected = parse_digest(expected).ok_or_else(|| format!("SHA-256 esperado inválido: \"{expected}\""))?;
    if expected == actual_hex.to_ascii_lowercase() {
        Ok(true)
    } else {
        Err(format!(
            "La suma SHA-256 no coincide (esperada {expected}, obtenida {actual_hex}); la descarga se descartó."
        ))
    }
}

/// The updater public key: embedded at build time, else `KANIYOMI_UPDATE_PUBKEY` at run time.
pub fn configured_public_key() -> Option<String> {
    let embedded = EMBEDDED_PUBLIC_KEY.trim();
    if !embedded.is_empty() {
        return Some(embedded.to_string());
    }
    std::env::var(PUBKEY_ENV)
        .ok()
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
}

/// Hex (even length) or base64 (any alphabet, with or without padding); whitespace ignored.
fn decode_binary(s: &str) -> Option<Vec<u8>> {
    let t: String = s.chars().filter(|c| !c.is_whitespace()).collect();
    if t.is_empty() {
        return None;
    }
    if t.len() % 2 == 0 && t.bytes().all(|b| b.is_ascii_hexdigit()) {
        return (0..t.len() / 2)
            .map(|i| u8::from_str_radix(&t[i * 2..i * 2 + 2], 16).ok())
            .collect();
    }
    use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
    [STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD]
        .iter()
        .find_map(|engine| engine.decode(t.as_bytes()).ok())
}

/// DER prefix of an Ed25519 `SubjectPublicKeyInfo` (RFC 8410), followed by the 32 key bytes.
const ED25519_SPKI_PREFIX: [u8; 12] = [0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00];

/// Accepts a PEM public key, base64 DER/SPKI, or the raw 32-byte key (base64 / hex).
pub fn parse_public_key(raw: &str) -> Option<[u8; 32]> {
    let body: String = if raw.contains("-----BEGIN") {
        raw.lines().filter(|l| !l.trim_start().starts_with("-----")).collect()
    } else {
        raw.to_string()
    };
    let bytes = decode_binary(&body)?;
    let key = match bytes.len() {
        32 => bytes.as_slice(),
        44 if bytes[..12] == ED25519_SPKI_PREFIX => &bytes[12..],
        _ => return None,
    };
    key.try_into().ok()
}

fn verifier(signature: &str, public_key: &str) -> Result<(ed25519_dalek::VerifyingKey, ed25519_dalek::Signature), String> {
    let key = parse_public_key(public_key)
        .ok_or("Clave pública del actualizador inválida (PEM, DER/SPKI en base64 o 32 bytes en base64/hex)")?;
    let vk = ed25519_dalek::VerifyingKey::from_bytes(&key).map_err(|e| format!("Clave pública inválida: {e}"))?;
    let sig = decode_binary(signature)
        .filter(|s| s.len() == 64)
        .ok_or("Firma inválida (se esperan 64 bytes en base64 o hex)")?;
    let sig = ed25519_dalek::Signature::from_slice(&sig).map_err(|e| format!("Firma inválida: {e}"))?;
    Ok((vk, sig))
}

const BAD_SIGNATURE: &str = "La firma Ed25519 de la actualización no es válida; la descarga se descartó.";

/// Verifies an Ed25519 `signature` of `message` (the asset bytes or its SHA-256 digest).
pub fn verify_signature(message: &[u8], signature: &str, public_key: &str) -> Result<(), String> {
    let (vk, sig) = verifier(signature, public_key)?;
    vk.verify_strict(message, &sig).map_err(|_| BAD_SIGNATURE.to_string())
}

/// Accepts a signature over the SHA-256 digest or over the whole file (release script format).
pub fn verify_package_signature(d: &Downloaded, signature: &str, public_key: &str) -> Result<(), String> {
    let (vk, sig) = verifier(signature, public_key)?;
    if vk.verify_strict(&d.digest, &sig).is_ok() {
        return Ok(());
    }
    let bytes = fs::read(&d.path).map_err(|e| format!("No se pudo leer {} para verificar la firma: {e}", d.path.display()))?;
    vk.verify_strict(&bytes, &sig).map_err(|_| BAD_SIGNATURE.to_string())
}

/// SHA-256 + optional signature policy; returns a human summary of what was verified.
fn verify_download(
    d: &Downloaded,
    expected_sha256: Option<&str>,
    signature: Option<&str>,
    public_key: Option<&str>,
) -> Result<String, String> {
    let sha_ok = verify_sha256(&d.sha256, expected_sha256)?;
    let signature = signature.map(str::trim).filter(|s| !s.is_empty());
    let sig_ok = match (signature, public_key) {
        (Some(sig), Some(key)) => {
            verify_package_signature(d, sig, key)?;
            true
        }
        (Some(_), None) => {
            log::warn!("[updater] release is signed but no public key is configured; signature not checked");
            false
        }
        (None, Some(_)) => {
            log::warn!("[updater] a public key is configured but this release has no signature");
            false
        }
        (None, None) => false,
    };
    Ok(match (sha_ok, sig_ok) {
        (true, true) => "SHA-256 y firma Ed25519 verificadas".into(),
        (true, false) => "SHA-256 verificado".into(),
        (false, true) => "Firma Ed25519 verificada".into(),
        (false, false) => "Sin suma de verificación publicada".into(),
    })
}

// ============================================================================ install helpers

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AssetKind {
    AppImage,
    TarGz,
    Deb,
    Rpm,
    WindowsExe,
    WindowsMsi,
    Apk,
    Dmg,
    RawBinary,
    Other,
}

pub fn classify_asset(name: &str) -> AssetKind {
    let n = name.to_ascii_lowercase();
    if n.ends_with(".appimage") {
        AssetKind::AppImage
    } else if n.ends_with(".tar.gz") || n.ends_with(".tgz") {
        AssetKind::TarGz
    } else if n.ends_with(".deb") {
        AssetKind::Deb
    } else if n.ends_with(".rpm") {
        AssetKind::Rpm
    } else if n.ends_with(".exe") {
        AssetKind::WindowsExe
    } else if n.ends_with(".msi") {
        AssetKind::WindowsMsi
    } else if n.ends_with(".apk") {
        AssetKind::Apk
    } else if n.ends_with(".dmg") {
        AssetKind::Dmg
    } else if !n.contains('.') || n.ends_with(".bin") {
        AssetKind::RawBinary
    } else {
        AssetKind::Other
    }
}

#[cfg(unix)]
fn set_executable(p: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(p, fs::Permissions::from_mode(0o755))
}

#[cfg(not(unix))]
fn set_executable(_p: &Path) -> std::io::Result<()> {
    Ok(())
}

/// Copies `src` next to `target` (`.<name>.kaniyomi-new`, mode 0755) and renames it over
/// `target` — atomic on the same filesystem, and safe for a running executable on Linux.
pub fn atomic_replace(src: &Path, target: &Path) -> std::io::Result<()> {
    let dir = target
        .parent()
        .ok_or_else(|| std::io::Error::new(std::io::ErrorKind::InvalidInput, "target has no parent directory"))?;
    let name = target
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "kaniyomi".into());
    let tmp = dir.join(format!(".{name}.kaniyomi-new"));
    let _ = fs::remove_file(&tmp);
    let res = fs::copy(src, &tmp)
        .and_then(|_| set_executable(&tmp))
        .and_then(|_| fs::rename(&tmp, target));
    if res.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    res
}

pub fn dir_is_writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".kaniyomi-write-test-{}", std::process::id()));
    match fs::OpenOptions::new().write(true).create_new(true).open(&probe) {
        Ok(_) => {
            let _ = fs::remove_file(&probe);
            true
        }
        Err(_) => false,
    }
}

fn downloads_dir() -> PathBuf {
    if let Some(d) = std::env::var_os("XDG_DOWNLOAD_DIR").map(PathBuf::from).filter(|p| p.is_absolute()) {
        return d;
    }
    match std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }) {
        Some(home) => PathBuf::from(home).join("Downloads"),
        None => std::env::temp_dir(),
    }
}

/// Copies the package to `dir/<asset name>` (executable bit for AppImages / raw binaries).
pub fn save_package(src: &Path, asset_name: &str, dir: &Path) -> Result<PathBuf, String> {
    fs::create_dir_all(dir).map_err(|e| format!("No se pudo crear {}: {e}", dir.display()))?;
    let dest = dir.join(sanitize_file_name(asset_name));
    if dest != src {
        fs::copy(src, &dest).map_err(|e| format!("No se pudo guardar {}: {e}", dest.display()))?;
    }
    if matches!(classify_asset(asset_name), AssetKind::AppImage | AssetKind::RawBinary) {
        let _ = set_executable(&dest);
    }
    Ok(dest)
}

/// Unpacks a `.tar.gz` (entries escaping `dest` are skipped by `tar`).
#[cfg(desktop)]
pub fn extract_tar_gz(archive: &Path, dest: &Path) -> Result<(), String> {
    let file = fs::File::open(archive).map_err(|e| format!("No se pudo abrir {}: {e}", archive.display()))?;
    let mut ar = tar::Archive::new(flate2::read::GzDecoder::new(file));
    ar.set_preserve_permissions(true);
    ar.set_overwrite(true);
    ar.unpack(dest).map_err(|e| format!("No se pudo extraer el .tar.gz: {e}"))
}

/// Applies a portable `.tar.gz` update next to `exe` and returns what to relaunch.
///
/// The binary (`kaniyomi` or the current executable's name) always replaces `exe`; when the
/// executable lives in a portable tree (`runtime/` or `run-kaniyomi` beside it) the archive's
/// other top-level entries (`runtime/`, `extensions/`, `run-kaniyomi`, …) are swapped in too.
#[cfg(desktop)]
pub fn apply_tar_update(archive: &Path, exe: &Path) -> Result<PathBuf, String> {
    let dir = exe.parent().ok_or("El ejecutable no tiene carpeta")?;
    let staging = dir.join(".kaniyomi-update-staging");
    let _ = fs::remove_dir_all(&staging);
    fs::create_dir_all(&staging).map_err(|e| format!("No se pudo crear {}: {e}", staging.display()))?;
    let io = |e: std::io::Error| format!("No se pudo aplicar la actualización: {e}");
    let result = (|| -> Result<PathBuf, String> {
        extract_tar_gz(archive, &staging)?;
        // Archives with a single top-level folder are unwrapped.
        let mut root = staging.clone();
        let entries: Vec<PathBuf> = fs::read_dir(&staging).map_err(io)?.flatten().map(|e| e.path()).collect();
        if entries.len() == 1 && entries[0].is_dir() && !entries[0].join("runtime").exists() && entries[0].join("kaniyomi").is_file() {
            root = entries[0].clone();
        }
        let exe_name = exe.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let new_bin = [exe_name.as_str(), "kaniyomi"]
            .iter()
            .filter(|n| !n.is_empty())
            .map(|n| root.join(n))
            .find(|p| p.is_file())
            .ok_or("El .tar.gz no contiene el binario «kaniyomi»")?;
        let portable = dir.join("runtime").is_dir() || dir.join("run-kaniyomi").is_file();
        // Installed Linux desktop layout (~/.local/bin/kaniyomi + ~/.local/share/kaniyomi).
        let share_root = if !portable && dir.file_name().and_then(|n| n.to_str()) == Some("bin") {
            dir.parent()
                .map(|p| p.join("share").join("kaniyomi"))
                .filter(|p| p.join("runtime").is_dir() && dir_is_writable(p))
        } else {
            None
        };
        let resource_target = if portable { Some(dir) } else { share_root.as_deref() };
        if let Some(res_dir) = resource_target {
            for entry in fs::read_dir(&root).map_err(io)?.flatten() {
                let src = entry.path();
                if src == new_bin {
                    continue;
                }
                let name = entry.file_name();
                if !portable && name == "run-kaniyomi" {
                    continue;
                }
                let dst = res_dir.join(&name);
                if src.is_dir() {
                    let old = res_dir.join(format!(".{}.kaniyomi-old", name.to_string_lossy()));
                    let _ = fs::remove_dir_all(&old);
                    if dst.exists() {
                        fs::rename(&dst, &old).map_err(io)?;
                    }
                    fs::rename(&src, &dst).map_err(io)?;
                    let _ = fs::remove_dir_all(&old);
                } else {
                    fs::rename(&src, &dst).map_err(io)?;
                }
            }
        }
        set_executable(&new_bin).map_err(io)?;
        fs::rename(&new_bin, exe).map_err(io)?;
        let launcher = dir.join("run-kaniyomi");
        Ok(if portable && launcher.is_file() { launcher } else { exe.to_path_buf() })
    })();
    let _ = fs::remove_dir_all(&staging);
    result
}

/// `sh -c 'sleep 1; exec "$0"' <target>` in its own process group, so the new version starts
/// after this one has exited (no port / database contention).
#[cfg(unix)]
pub fn relaunch_command(target: &Path) -> std::process::Command {
    use std::os::unix::process::CommandExt;
    let mut cmd = std::process::Command::new("/bin/sh");
    cmd.arg("-c")
        .arg("sleep 1; exec \"$0\"")
        .arg(target)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .process_group(0);
    // Environment injected by the *old* AppImage mount must not leak into the new instance.
    if std::env::var_os("APPDIR").is_some() {
        for var in ["APPDIR", "APPIMAGE", "ARGV0", "OWD", "LD_LIBRARY_PATH"] {
            cmd.env_remove(var);
        }
    }
    cmd
}

#[cfg(not(unix))]
pub fn relaunch_command(target: &Path) -> std::process::Command {
    std::process::Command::new(target)
}

/// Windows installer process (`.exe` NSIS or `msiexec /i <msi>`), detached from this app.
pub fn installer_command(path: &Path) -> Option<std::process::Command> {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    #[allow(unused_mut)]
    let mut cmd = match classify_asset(&name) {
        AssetKind::WindowsMsi => {
            let mut c = std::process::Command::new("msiexec");
            c.arg("/i").arg(path);
            c
        }
        AssetKind::WindowsExe => std::process::Command::new(path),
        _ => return None,
    };
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
    Some(cmd)
}

/// Linux install decision. Returns the result and, when the app must restart, what to launch.
#[cfg(desktop)]
fn install_linux(file: &Path, asset_name: &str) -> Result<(UpdateInstallResult, Option<PathBuf>), String> {
    let kind = classify_asset(asset_name);
    if kind == AssetKind::AppImage {
        if let Some(appimage) = std::env::var_os("APPIMAGE").map(PathBuf::from).filter(|p| p.is_file()) {
            match atomic_replace(file, &appimage) {
                Ok(()) => {
                    return Ok((
                        install_result(true, InstallAction::Relaunched, Some(&appimage), "AppImage actualizado; reiniciando Kaniyomi…"),
                        Some(appimage),
                    ))
                }
                Err(e) => log::warn!("[updater] cannot replace {}: {e}", appimage.display()),
            }
        }
    }
    if matches!(kind, AssetKind::TarGz | AssetKind::RawBinary) {
        if let Ok(exe) = std::env::current_exe() {
            let exe = exe.canonicalize().unwrap_or(exe);
            if exe.parent().is_some_and(dir_is_writable) {
                let relaunch = if kind == AssetKind::TarGz {
                    apply_tar_update(file, &exe)?
                } else {
                    atomic_replace(file, &exe).map_err(|e| format!("No se pudo reemplazar {}: {e}", exe.display()))?;
                    exe.clone()
                };
                return Ok((
                    install_result(true, InstallAction::Relaunched, Some(&exe), "Kaniyomi actualizado; reiniciando…"),
                    Some(relaunch),
                ));
            }
        }
    }
    Ok((downloaded_only(file, asset_name)?, None))
}

/// Saves the package to `~/Downloads` and opens it with the system handler (best effort).
#[cfg(desktop)]
fn downloaded_only(file: &Path, asset_name: &str) -> Result<UpdateInstallResult, String> {
    let saved = save_package(file, asset_name, &downloads_dir())?;
    let opens = matches!(
        classify_asset(asset_name),
        AssetKind::Deb | AssetKind::Rpm | AssetKind::Dmg | AssetKind::WindowsMsi | AssetKind::WindowsExe
    );
    if opens {
        if let Err(e) = open::that_detached(&saved) {
            log::warn!("[updater] cannot open {}: {e}", saved.display());
        }
    }
    let _ = fs::remove_file(file);
    Ok(install_result(
        true,
        InstallAction::DownloadedOnly,
        Some(&saved),
        format!("Actualización descargada en {}; ábrela para instalarla.", saved.display()),
    ))
}

// ============================================================================ Tauri glue

fn schedule_exit<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        // Let the command's response reach the frontend first.
        tokio::time::sleep(Duration::from_millis(900)).await;
        app.exit(0);
    });
}

#[cfg(desktop)]
fn install_platform<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    file: &Path,
    asset_name: &str,
) -> Result<UpdateInstallResult, String> {
    match std::env::consts::OS {
        "linux" => {
            let (res, relaunch) = install_linux(file, asset_name)?;
            if let Some(target) = relaunch {
                relaunch_command(&target)
                    .spawn()
                    .map_err(|e| format!("Actualización instalada, pero no se pudo reiniciar (ábrela manualmente): {e}"))?;
                schedule_exit(app);
            }
            Ok(res)
        }
        "windows" => match installer_command(file) {
            Some(mut cmd) => {
                cmd.spawn().map_err(|e| format!("No se pudo iniciar el instalador: {e}"))?;
                schedule_exit(app);
                Ok(install_result(
                    true,
                    InstallAction::InstallerLaunched,
                    Some(file),
                    "Instalador iniciado; Kaniyomi se cerrará para completar la actualización.",
                ))
            }
            None => downloaded_only(file, asset_name),
        },
        _ => downloaded_only(file, asset_name),
    }
}

#[cfg(target_os = "android")]
fn install_platform<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    file: &Path,
    _asset_name: &str,
) -> Result<UpdateInstallResult, String> {
    use kaniyomi_android_installer::AndroidInstallerExt;
    match app.android_installer().install_apk(file.to_string_lossy().into_owned()) {
        Ok(resp) if resp.launched => Ok(install_result(
            true,
            InstallAction::AndroidInstaller,
            Some(file),
            resp.message.unwrap_or_else(|| "Instalador de Android abierto; confirma la actualización.".into()),
        )),
        Ok(resp) if resp.needs_permission => Ok(install_result(
            false,
            InstallAction::AndroidInstaller,
            Some(file),
            resp.message.unwrap_or_else(|| {
                "Activa «Instalar aplicaciones desconocidas» para Kaniyomi y vuelve a pulsar «Actualizar».".into()
            }),
        )),
        Ok(resp) => Ok(install_result(
            false,
            InstallAction::DownloadedOnly,
            Some(file),
            resp.message.unwrap_or_else(|| format!("APK descargado en {}.", file.display())),
        )),
        Err(plugin_err) => {
            log::warn!("[updater] kaniyomi-android-installer failed ({plugin_err}); falling back to JNI");
            let authority = format!("{}.kaniyomi.fileprovider", app.config().identifier);
            Ok(match crate::android::launch_apk_installer(file, &authority) {
                Ok(()) => install_result(
                    true,
                    InstallAction::AndroidInstaller,
                    Some(file),
                    "Instalador de Android abierto; confirma la actualización.",
                ),
                Err(e) => install_result(
                    false,
                    InstallAction::DownloadedOnly,
                    Some(file),
                    format!("APK descargado en {}, pero no se pudo abrir el instalador: {e}", file.display()),
                ),
            })
        }
    }
}

#[cfg(target_os = "ios")]
fn install_platform<R: tauri::Runtime>(
    _app: &tauri::AppHandle<R>,
    _file: &Path,
    _asset_name: &str,
) -> Result<UpdateInstallResult, String> {
    Err("En iOS las actualizaciones llegan por la App Store".into())
}

fn download_dir_for<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf, String> {
    use tauri::Manager;
    if cfg!(target_os = "android") {
        let dir = app
            .path()
            .app_cache_dir()
            .map_err(|e| format!("No se encontró la caché de la app: {e}"))?
            .join("updates");
        fs::create_dir_all(&dir).map_err(|e| format!("No se pudo crear {}: {e}", dir.display()))?;
        Ok(dir)
    } else {
        Ok(std::env::temp_dir().join("kaniyomi-update"))
    }
}

static UPDATE_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

struct UpdateGuard;

impl UpdateGuard {
    fn acquire() -> Result<Self, String> {
        UPDATE_IN_PROGRESS
            .compare_exchange(false, true, AtomicOrdering::Acquire, AtomicOrdering::Relaxed)
            .map_err(|_| "Ya hay una instalación de actualización en curso".to_owned())?;
        Ok(Self)
    }
}

impl Drop for UpdateGuard {
    fn drop(&mut self) {
        UPDATE_IN_PROGRESS.store(false, AtomicOrdering::Release);
    }
}

fn require_official_signature(url: &Url, signature: Option<&str>, public_key: Option<&str>) -> Result<(), String> {
    let official = url.host_str() == Some("github.com")
        && url.path().to_ascii_lowercase().starts_with("/wilkerdev1/kaniyomi/releases/");
    if official && public_key.is_some() && signature.map_or(true, |value| value.trim().is_empty()) {
        return Err("La actualización oficial de Kaniyomi no incluye la firma Ed25519 requerida".into());
    }
    Ok(())
}

/// Backs the `download_and_install_update` command.
pub async fn download_and_install<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    client: reqwest::Client,
    input: UpdateInstallInput,
) -> Result<UpdateInstallResult, String> {
    use tauri::Emitter;
    let _update = UpdateGuard::acquire()?;
    let emitter = {
        let app = app.clone();
        move |p: UpdateProgress| {
            let _ = app.emit(PROGRESS_EVENT, p);
        }
    };
    let result = run_install(&app, &client, &input, &emitter).await;
    if let Err(e) = &result {
        emitter(UpdateProgress::new(Stage::Error, 0, 0, Some(e.clone())));
    }
    result
}

async fn run_install<R, F>(
    app: &tauri::AppHandle<R>,
    client: &reqwest::Client,
    input: &UpdateInstallInput,
    emit: &F,
) -> Result<UpdateInstallResult, String>
where
    R: tauri::Runtime,
    F: Fn(UpdateProgress) + Send + Sync,
{
    let url = asset_url_allowed(&input.asset_url)?;
    let public_key = configured_public_key();
    let signature = input.signature.as_deref();
    require_official_signature(&url, signature, public_key.as_deref())?;
    let asset_name = sanitize_file_name(
        &input
            .asset_name
            .clone()
            .filter(|n| !n.trim().is_empty())
            .unwrap_or_else(|| file_name_from_url(url.as_str())),
    );
    let file_name = if cfg!(target_os = "android") { "kaniyomi-update.apk".to_string() } else { asset_name.clone() };
    let dest = download_dir_for(app)?.join(file_name);
    let downloaded = download_to(client, url.as_str(), &dest, None, emit).await?;

    emit(UpdateProgress::new(Stage::Verifying, downloaded.size, downloaded.size, Some("Verificando…".into())));
    let summary = match verify_download(
        &downloaded,
        input.expected_sha256.as_deref(),
        signature,
        public_key.as_deref(),
    ) {
        Ok(s) => s,
        Err(e) => {
            let _ = fs::remove_file(&downloaded.path);
            return Err(e);
        }
    };
    log::info!("[updater] {} ({} bytes): {summary}", downloaded.path.display(), downloaded.size);

    emit(UpdateProgress::new(Stage::Installing, downloaded.size, downloaded.size, Some(format!("{summary}. Instalando…"))));
    let outcome = install_platform(app, &downloaded.path, &asset_name)?;
    emit(UpdateProgress::new(Stage::Ready, downloaded.size, downloaded.size, Some(outcome.message.clone())));
    Ok(outcome)
}

// ============================================================================ tests

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::{header, StatusCode};
    use axum::response::IntoResponse;
    use axum::routing::get;
    use axum::Router;
    use std::sync::Arc;

    const LINUX: Target = Target { os: "linux", arch: "x86_64" };
    const WINDOWS: Target = Target { os: "windows", arch: "x86_64" };
    const ANDROID: Target = Target { os: "android", arch: "aarch64" };

    fn asset(name: &str) -> GhAsset {
        GhAsset {
            name: name.into(),
            browser_download_url: format!("https://github.com/WilkerDev1/kaniyomi/releases/download/v0.2.0/{name}"),
            size: 10,
            digest: None,
        }
    }

    fn pick(names: &[&str], t: Target, portable: bool) -> Option<String> {
        let assets: Vec<GhAsset> = names.iter().map(|n| asset(n)).collect();
        select_asset(&assets, t, portable).map(|a| a.name.clone())
    }

    #[test]
    fn semver_comparison() {
        assert!(is_newer("0.2.0", "0.1.0"));
        assert!(is_newer("v0.2.0", "0.1.0"));
        assert!(is_newer("V1.0.0", "v0.99.99"));
        assert!(is_newer("0.10.0", "0.9.0"), "numeric, not lexical");
        assert!(is_newer("1.2", "1.1.9"), "missing patch = 0");
        assert!(!is_newer("0.1.0", "0.1.0"));
        assert!(!is_newer("v0.1.0", "0.1.0"));
        assert!(!is_newer("0.1.0", "0.2.0"));
        // Pre-releases (SemVer §11).
        assert!(is_newer("1.0.0", "1.0.0-rc.1"));
        assert!(!is_newer("1.0.0-rc.1", "1.0.0"));
        assert!(is_newer("1.0.0-rc.2", "1.0.0-rc.1"));
        assert!(is_newer("1.0.0-rc.10", "1.0.0-rc.9"));
        assert!(is_newer("1.0.0-beta", "1.0.0-alpha.5"));
        assert!(is_newer("1.0.0-alpha.1", "1.0.0-alpha"));
        assert!(is_newer("1.0.0-alpha.beta", "1.0.0-alpha.1"), "alphanumeric > numeric");
        assert!(is_newer("0.2.0-beta.1", "0.1.0"));
        // Build metadata is ignored; tag prefixes are stripped.
        assert!(!is_newer("0.1.0+build.7", "0.1.0"));
        assert!(is_newer("kaniyomi-v0.3.0", "0.2.9"));
        // Garbage never claims to be newer.
        assert!(!is_newer("latest", "0.1.0"));
        assert!(!is_newer("1.2.3.4", "0.1.0"));
        assert!(!is_newer("1..2", "0.1.0"));
        assert_eq!(normalize_version("v0.2.0"), "0.2.0");
        assert_eq!(normalize_version(" 1.0.0-rc.1 "), "1.0.0-rc.1");
        assert_eq!(Version::parse("v2.1").unwrap(), Version { major: 2, minor: 1, patch: 0, pre: vec![] });
    }

    #[test]
    fn selects_linux_assets() {
        let all = [
            "Kaniyomi_0.2.0_amd64.deb",
            "kaniyomi-linux-x86_64.tar.gz",
            "Kaniyomi_0.2.0_amd64.AppImage",
            "Kaniyomi_0.2.0_amd64.AppImage.sig",
            "Kaniyomi_0.2.0_aarch64.AppImage",
            "Kaniyomi_0.2.0_x64-setup.exe",
            "kaniyomi-android-arm64-unsigned.apk",
            "latest.json",
        ];
        assert_eq!(pick(&all, LINUX, false).as_deref(), Some("Kaniyomi_0.2.0_amd64.AppImage"));
        assert_eq!(pick(&all, LINUX, true).as_deref(), Some("kaniyomi-linux-x86_64.tar.gz"), "portable installs prefer the tarball");
        assert_eq!(
            pick(&["Kaniyomi_0.2.0_amd64.deb", "kaniyomi-linux-x86_64.tar.gz"], LINUX, false).as_deref(),
            Some("kaniyomi-linux-x86_64.tar.gz")
        );
        assert_eq!(pick(&["Kaniyomi_0.2.0_amd64.deb", "x.msi"], LINUX, false).as_deref(), Some("Kaniyomi_0.2.0_amd64.deb"));
        assert_eq!(pick(&["Kaniyomi_0.2.0_aarch64.AppImage", "kaniyomi-linux-arm64.tar.gz"], LINUX, false), None);
        assert_eq!(
            pick(&["Kaniyomi_0.2.0_aarch64.AppImage"], Target { os: "linux", arch: "aarch64" }, false).as_deref(),
            Some("Kaniyomi_0.2.0_aarch64.AppImage")
        );
        assert_eq!(pick(&["source.tar.gz", "notes.txt"], LINUX, false), None);
    }

    #[test]
    fn selects_windows_assets() {
        let all = [
            "Kaniyomi_0.2.0_x64_en-US.msi",
            "Kaniyomi_0.2.0_x64-setup.exe.sig",
            "Kaniyomi_0.2.0_x64-setup.exe",
            "Kaniyomi_0.2.0_amd64.AppImage",
        ];
        assert_eq!(pick(&all, WINDOWS, false).as_deref(), Some("Kaniyomi_0.2.0_x64-setup.exe"));
        assert_eq!(
            pick(&["Kaniyomi_0.2.0_x64_en-US.msi", "kaniyomi-portable.exe"], WINDOWS, false).as_deref(),
            Some("kaniyomi-portable.exe")
        );
        assert_eq!(pick(&["Kaniyomi_0.2.0_x64_en-US.msi"], WINDOWS, false).as_deref(), Some("Kaniyomi_0.2.0_x64_en-US.msi"));
        assert_eq!(pick(&["Kaniyomi_0.2.0_arm64-setup.exe"], WINDOWS, false), None);
    }

    #[test]
    fn selects_android_assets() {
        assert_eq!(
            pick(&["kaniyomi-universal.apk", "kaniyomi-android-arm64-unsigned.apk", "kaniyomi-x86_64.apk"], ANDROID, false)
                .as_deref(),
            Some("kaniyomi-android-arm64-unsigned.apk")
        );
        assert_eq!(
            pick(&["kaniyomi-x86_64.apk", "kaniyomi-universal-release.apk", "app.apk"], ANDROID, false).as_deref(),
            Some("kaniyomi-universal-release.apk")
        );
        assert_eq!(pick(&["kaniyomi-x86_64.apk", "app.apk"], ANDROID, false).as_deref(), Some("app.apk"));
        assert_eq!(pick(&["kaniyomi-x86_64.apk"], ANDROID, false).as_deref(), Some("kaniyomi-x86_64.apk"), "any .apk as last resort");
        assert_eq!(pick(&["Kaniyomi_0.2.0_amd64.AppImage"], ANDROID, false), None);
        assert_eq!(ANDROID.key(), "android-arm64");
        assert_eq!(LINUX.key(), "linux-x86_64");
        assert_eq!(WINDOWS.key(), "windows-x86_64");
    }

    #[test]
    fn parses_latest_json_manifest() {
        let m: UpdateManifest = serde_json::from_value(serde_json::json!({
            "version": "v0.2.0",
            "notes": "Novedades",
            "pub_date": "2026-12-01T00:00:00Z",
            "platforms": {
                "linux-x86_64": { "name": "Kaniyomi.AppImage", "url": "https://github.com/a/Kaniyomi.AppImage",
                                  "sha256": "SHA256:ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789",
                                  "signature": "c2ln", "size": 4096 },
                "android-arm64": { "url": "https://github.com/a/kaniyomi-android-arm64.apk" }
            }
        }))
        .unwrap();
        assert_eq!(m.published_at.as_deref(), Some("2026-12-01T00:00:00Z"));

        let mut info = UpdateInfo { current_version: "0.1.0".into(), latest_version: "0.1.0".into(), platform: LINUX.key(), ..Default::default() };
        assert!(apply_manifest(&mut info, &m, LINUX));
        assert_eq!(info.latest_version, "0.2.0");
        assert_eq!(info.release_notes, "Novedades");
        assert_eq!(info.asset_name.as_deref(), Some("Kaniyomi.AppImage"));
        assert_eq!(info.size_bytes, Some(4096));
        assert_eq!(info.sha256.as_deref(), Some("abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789"));
        assert_eq!(info.signature.as_deref(), Some("c2ln"));

        let mut info = UpdateInfo::default();
        assert!(apply_manifest(&mut info, &m, ANDROID));
        assert_eq!(info.asset_name.as_deref(), Some("kaniyomi-android-arm64.apk"), "name derived from the URL");
        assert_eq!(info.sha256, None);

        let mut info = UpdateInfo::default();
        assert!(!apply_manifest(&mut info, &m, WINDOWS), "no windows entry → fall back to assets");

        // camelCase publishedAt works too.
        let m: UpdateManifest = serde_json::from_str(r#"{"version":"1.0.0","publishedAt":"x","platforms":{}}"#).unwrap();
        assert_eq!(m.published_at.as_deref(), Some("x"));
    }

    #[test]
    fn sha256_verification() {
        let hex = "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"; // sha256("test")
        assert_eq!(verify_sha256(hex, Some(hex)), Ok(true));
        assert_eq!(verify_sha256(hex, Some(&format!("sha256:{}", hex.to_uppercase()))), Ok(true));
        assert_eq!(verify_sha256(hex, None), Ok(false));
        assert_eq!(verify_sha256(hex, Some("  ")), Ok(false));
        let err = verify_sha256(hex, Some(&"0".repeat(64))).unwrap_err();
        assert!(err.contains("no coincide"), "{err}");
        assert!(verify_sha256(hex, Some("abc")).is_err(), "malformed expectation is an error");
        assert_eq!(parse_digest("sha256:ABC"), None);
    }

    #[test]
    fn ed25519_signature_verification() {
        use ed25519_dalek::{Signer, SigningKey};
        let b64 = |b: &[u8]| base64::engine::general_purpose::STANDARD.encode(b);
        let sk = SigningKey::from_bytes(&[7u8; 32]);
        let raw = sk.verifying_key().to_bytes();
        let pk_b64 = b64(&raw);
        let pk_hex = to_hex(&raw);
        let spki: Vec<u8> = ED25519_SPKI_PREFIX.iter().chain(raw.iter()).copied().collect();
        let pk_der_b64 = b64(&spki);
        let pk_pem = format!("-----BEGIN PUBLIC KEY-----\n{pk_der_b64}\n-----END PUBLIC KEY-----\n");
        for k in [&pk_b64, &pk_hex, &pk_der_b64, &pk_pem] {
            assert_eq!(parse_public_key(k), Some(raw), "{k}");
        }
        assert_eq!(parse_public_key("short"), None);
        assert_eq!(parse_public_key(&b64(&[1u8; 44])), None, "44 bytes without the Ed25519 SPKI prefix");

        let digest: [u8; 32] = Sha256::digest(b"kaniyomi package").into();
        let sig = b64(&sk.sign(&digest).to_bytes());
        for k in [&pk_b64, &pk_hex, &pk_der_b64, &pk_pem] {
            assert_eq!(verify_signature(&digest, &sig, k), Ok(()));
        }
        let other: [u8; 32] = Sha256::digest(b"tampered").into();
        assert!(verify_signature(&other, &sig, &pk_b64).is_err());
        let wrong_key = b64(&SigningKey::from_bytes(&[8u8; 32]).verifying_key().to_bytes());
        assert!(verify_signature(&digest, &sig, &wrong_key).is_err());
        assert!(verify_signature(&digest, "bm90LWEtc2ln", &pk_b64).is_err());
        assert!(verify_signature(&digest, &sig, "short").is_err());

        // Downloaded packages: digest signatures and whole-file signatures (release script).
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("pkg.AppImage");
        fs::write(&path, b"kaniyomi package").unwrap();
        let d = Downloaded { path, size: 16, sha256: to_hex(&digest), digest };
        assert_eq!(verify_package_signature(&d, &sig, &pk_pem), Ok(()));
        let file_sig = b64(&sk.sign(b"kaniyomi package").to_bytes());
        assert_eq!(verify_package_signature(&d, &file_sig, &pk_pem), Ok(()));
        let bad_sig = b64(&sk.sign(b"another package").to_bytes());
        assert!(verify_package_signature(&d, &bad_sig, &pk_pem).unwrap_err().contains("firma"));
    }

    /// Interop with `scripts/generate-signing-keys.sh` + `sign-and-publish-release.sh`
    /// (`openssl genpkey -algorithm ED25519`, `pkeyutl -sign -rawin`, base64 `.sig`).
    #[test]
    fn verifies_openssl_release_script_signatures() {
        use std::process::Command;
        if Command::new("openssl").arg("version").output().map(|o| !o.status.success()).unwrap_or(true) {
            eprintln!("skipping: openssl not available");
            return;
        }
        let tmp = tempfile::tempdir().unwrap();
        let p = |n: &str| tmp.path().join(n);
        let run = |args: &[&str]| {
            let out = Command::new("openssl").args(args).output().unwrap();
            assert!(out.status.success(), "openssl {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        };
        let s = |p: PathBuf| p.to_string_lossy().into_owned();
        run(&["genpkey", "-algorithm", "ED25519", "-out", &s(p("k.pem"))]);
        run(&["pkey", "-in", &s(p("k.pem")), "-pubout", "-out", &s(p("k.pub"))]);
        run(&["pkey", "-in", &s(p("k.pem")), "-pubout", "-outform", "DER", "-out", &s(p("k.der"))]);
        fs::write(p("Kaniyomi.AppImage"), PACKAGE).unwrap();
        run(&["pkeyutl", "-sign", "-rawin", "-inkey", &s(p("k.pem")), "-in", &s(p("Kaniyomi.AppImage")), "-out", &s(p("sig.bin"))]);
        run(&["base64", "-A", "-in", &s(p("sig.bin")), "-out", &s(p("Kaniyomi.AppImage.sig"))]);

        let pem = fs::read_to_string(p("k.pub")).unwrap();
        let der_b64 = base64::engine::general_purpose::STANDARD.encode(fs::read(p("k.der")).unwrap());
        let sig = fs::read_to_string(p("Kaniyomi.AppImage.sig")).unwrap();
        let digest: [u8; 32] = Sha256::digest(PACKAGE).into();
        let d = Downloaded { path: p("Kaniyomi.AppImage"), size: PACKAGE.len() as u64, sha256: package_sha(), digest };
        assert_eq!(verify_package_signature(&d, sig.trim(), &pem), Ok(()));
        assert_eq!(verify_package_signature(&d, sig.trim(), &der_b64), Ok(()));
        fs::write(p("Kaniyomi.AppImage"), b"tampered").unwrap();
        assert!(verify_package_signature(&d, sig.trim(), &pem).is_err());
    }

    #[test]
    fn download_url_allowlist() {
        assert!(asset_url_allowed("https://github.com/WilkerDev1/kaniyomi/releases/download/v1/a.AppImage").is_ok());
        assert!(asset_url_allowed("https://objects.githubusercontent.com/x/y").is_ok());
        assert!(asset_url_allowed("http://github.com/x").is_err(), "plain http is refused");
        assert!(asset_url_allowed("https://evil.example/kaniyomi.AppImage").is_err());
        assert!(asset_url_allowed("https://github.com.evil.example/a").is_err());
        assert!(asset_url_allowed("not a url").is_err());
        // URLs handed out by the last check (e.g. a CDN from latest.json) are accepted.
        remember_offered("https://cdn.kaniyomi.test/pkg/Kaniyomi.AppImage");
        assert!(asset_url_allowed("https://cdn.kaniyomi.test/pkg/Kaniyomi.AppImage").is_ok());
        assert!(asset_url_allowed("https://cdn.kaniyomi.test/pkg/other").is_err());
    }

    #[test]
    fn wire_format_matches_shared_types() {
        let info = UpdateInfo {
            available: true,
            current_version: "0.1.0".into(),
            latest_version: "0.2.0".into(),
            release_notes: "n".into(),
            html_url: RELEASES_PAGE_URL.into(),
            platform: "linux-x86_64".into(),
            size_bytes: Some(1),
            ..Default::default()
        };
        let v = serde_json::to_value(&info).unwrap();
        for key in ["available", "currentVersion", "latestVersion", "releaseNotes", "htmlUrl", "platform", "sizeBytes"] {
            assert!(v.get(key).is_some(), "missing {key} in {v}");
        }
        assert!(v.get("assetUrl").is_none(), "absent optionals are omitted");
        let p = serde_json::to_value(UpdateProgress::new(Stage::Downloading, 50, 200, None)).unwrap();
        assert_eq!(p, serde_json::json!({ "stage": "downloading", "downloaded": 50, "total": 200, "percent": 25.0 }));
        for (action, wire) in [
            (InstallAction::Relaunched, "relaunched"),
            (InstallAction::InstallerLaunched, "installer-launched"),
            (InstallAction::AndroidInstaller, "android-installer"),
            (InstallAction::DownloadedOnly, "downloaded-only"),
        ] {
            let r = serde_json::to_value(install_result(true, action, Some(Path::new("/tmp/x")), "m")).unwrap();
            assert_eq!(r["action"], wire);
            assert_eq!(r["filePath"], "/tmp/x");
        }
        let input: UpdateInstallInput =
            serde_json::from_str(r#"{"assetUrl":"https://github.com/a","expectedSha256":"ab","signature":"s"}"#).unwrap();
        assert_eq!(input.expected_sha256.as_deref(), Some("ab"));
        assert_eq!(input.asset_name, None);
    }

    #[test]
    fn classifies_and_sanitizes_assets() {
        assert_eq!(classify_asset("Kaniyomi_0.2.0_amd64.AppImage"), AssetKind::AppImage);
        assert_eq!(classify_asset("kaniyomi-linux-x86_64.tar.gz"), AssetKind::TarGz);
        assert_eq!(classify_asset("k.deb"), AssetKind::Deb);
        assert_eq!(classify_asset("K_x64-setup.exe"), AssetKind::WindowsExe);
        assert_eq!(classify_asset("K.msi"), AssetKind::WindowsMsi);
        assert_eq!(classify_asset("k.apk"), AssetKind::Apk);
        assert_eq!(classify_asset("kaniyomi"), AssetKind::RawBinary);
        assert_eq!(classify_asset("notes.txt"), AssetKind::Other);
        assert_eq!(sanitize_file_name("../../etc/passwd"), "passwd");
        assert_eq!(sanitize_file_name("a b?.AppImage"), "a_b_.AppImage");
        assert_eq!(sanitize_file_name(".."), "kaniyomi-update");
        assert_eq!(file_name_from_url("https://x/dl/Kaniyomi.AppImage?sig=1"), "Kaniyomi.AppImage");
        assert!(installer_command(Path::new("/tmp/K_x64-setup.exe")).is_some());
        assert!(installer_command(Path::new("/tmp/K.msi")).is_some());
        assert!(installer_command(Path::new("/tmp/K.deb")).is_none());
    }

    #[cfg(unix)]
    #[test]
    fn atomic_replace_and_portable_tar_update() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();

        // Raw binary swap keeps the path, replaces content, sets 0755.
        let exe = tmp.path().join("bin").join("kaniyomi");
        fs::create_dir_all(exe.parent().unwrap()).unwrap();
        fs::write(&exe, b"old").unwrap();
        let new = tmp.path().join("new-bin");
        fs::write(&new, b"new").unwrap();
        assert!(dir_is_writable(exe.parent().unwrap()));
        atomic_replace(&new, &exe).unwrap();
        assert_eq!(fs::read(&exe).unwrap(), b"new");
        assert_eq!(fs::metadata(&exe).unwrap().permissions().mode() & 0o777, 0o755);
        assert_eq!(fs::read_dir(exe.parent().unwrap()).unwrap().count(), 1, "no temp files left behind");

        // Build a portable archive like .github/workflows/release.yml does (`tar -C dir .`).
        let make_archive = |path: &Path, bin: &[u8], ext: &[u8]| {
            let gz = flate2::write::GzEncoder::new(fs::File::create(path).unwrap(), flate2::Compression::fast());
            let mut b = tar::Builder::new(gz);
            let add = |b: &mut tar::Builder<_>, name: &str, data: &[u8], mode: u32| {
                let mut h = tar::Header::new_gnu();
                h.set_size(data.len() as u64);
                h.set_mode(mode);
                h.set_cksum();
                b.append_data(&mut h, name, data).unwrap();
            };
            add(&mut b, "./kaniyomi", bin, 0o755);
            add(&mut b, "./run-kaniyomi", b"#!/bin/sh\n", 0o755);
            add(&mut b, "./runtime/dist/ext-host.mjs", b"// v2", 0o644);
            add(&mut b, "./extensions/demo.ts", ext, 0o644);
            b.into_inner().unwrap().finish().unwrap();
        };
        let archive = tmp.path().join("kaniyomi-linux-x86_64.tar.gz");
        make_archive(&archive, b"BIN-v2", b"// ext v2");

        // Portable tree: everything is swapped and the launcher is relaunched.
        let root = tmp.path().join("portable");
        fs::create_dir_all(root.join("runtime/dist")).unwrap();
        fs::create_dir_all(root.join("extensions")).unwrap();
        fs::write(root.join("kaniyomi"), b"BIN-v1").unwrap();
        fs::write(root.join("runtime/dist/ext-host.mjs"), b"// v1").unwrap();
        fs::write(root.join("runtime/stale.txt"), b"x").unwrap();
        fs::write(root.join("extensions/demo.ts"), b"// ext v1").unwrap();
        let relaunch = apply_tar_update(&archive, &root.join("kaniyomi")).unwrap();
        assert_eq!(relaunch, root.join("run-kaniyomi"));
        assert_eq!(fs::read(root.join("kaniyomi")).unwrap(), b"BIN-v2");
        assert_eq!(fs::metadata(root.join("kaniyomi")).unwrap().permissions().mode() & 0o777, 0o755);
        assert_eq!(fs::read(root.join("runtime/dist/ext-host.mjs")).unwrap(), b"// v2");
        assert!(!root.join("runtime/stale.txt").exists(), "old runtime dir replaced as a whole");
        assert_eq!(fs::read(root.join("extensions/demo.ts")).unwrap(), b"// ext v2");
        let leftovers: Vec<_> = fs::read_dir(&root)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.starts_with('.'))
            .collect();
        assert!(leftovers.is_empty(), "staging/old dirs cleaned: {leftovers:?}");

        // `~/.local/bin/kaniyomi` style install: only the binary is replaced.
        let local_bin = tmp.path().join("home/.local/bin");
        fs::create_dir_all(&local_bin).unwrap();
        fs::write(local_bin.join("kaniyomi"), b"BIN-v1").unwrap();
        let relaunch = apply_tar_update(&archive, &local_bin.join("kaniyomi")).unwrap();
        assert_eq!(relaunch, local_bin.join("kaniyomi"));
        assert_eq!(fs::read(local_bin.join("kaniyomi")).unwrap(), b"BIN-v2");
        assert!(!local_bin.join("runtime").exists());
        assert_eq!(fs::read_dir(&local_bin).unwrap().count(), 1);

        // Archives without the binary are rejected and leave the install untouched.
        let bad = tmp.path().join("bad.tar.gz");
        {
            let gz = flate2::write::GzEncoder::new(fs::File::create(&bad).unwrap(), flate2::Compression::fast());
            let mut b = tar::Builder::new(gz);
            let mut h = tar::Header::new_gnu();
            h.set_size(1);
            h.set_cksum();
            b.append_data(&mut h, "readme.txt", &b"x"[..]).unwrap();
            b.into_inner().unwrap().finish().unwrap();
        }
        assert!(apply_tar_update(&bad, &local_bin.join("kaniyomi")).unwrap_err().contains("kaniyomi"));
        assert_eq!(fs::read(local_bin.join("kaniyomi")).unwrap(), b"BIN-v2");

        // Downloaded-only target dir.
        let saved = save_package(&archive, "Kaniyomi_0.2.0_amd64.AppImage", &tmp.path().join("Downloads")).unwrap();
        assert_eq!(saved, tmp.path().join("Downloads/Kaniyomi_0.2.0_amd64.AppImage"));
        assert_eq!(fs::metadata(&saved).unwrap().permissions().mode() & 0o111, 0o111);
    }

    // ------------------------------------------------------------- mocked HTTP

    const PACKAGE: &[u8] = b"KANIYOMI-PACKAGE-v0.2.0-0123456789abcdefghijklmnopqrstuvwxyz";

    fn package_sha() -> String {
        to_hex(&Sha256::digest(PACKAGE))
    }

    async fn fake_github(with_manifest: bool) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let b = base.clone();
        let release = move || {
            let mut assets = vec![
                serde_json::json!({ "name": "Kaniyomi_0.2.0_amd64.deb", "browser_download_url": format!("{b}/dl/k.deb"), "size": 5 }),
                serde_json::json!({ "name": "Kaniyomi_0.2.0_amd64.AppImage", "browser_download_url": format!("{b}/dl/pkg"),
                                    "size": PACKAGE.len(), "digest": format!("sha256:{}", package_sha()) }),
                serde_json::json!({ "name": "Kaniyomi_0.2.0_x64-setup.exe", "browser_download_url": format!("{b}/dl/setup.exe"), "size": 7 }),
            ];
            if with_manifest {
                assets.push(serde_json::json!({ "name": "latest.json", "browser_download_url": format!("{b}/dl/latest.json"), "size": 1 }));
            }
            serde_json::json!({
                "tag_name": "v0.2.0",
                "name": "Kaniyomi 0.2.0",
                "body": "## Cambios\n- Actualizador",
                "published_at": "2026-12-01T10:00:00Z",
                "html_url": "https://github.com/WilkerDev1/kaniyomi/releases/tag/v0.2.0",
                "draft": false,
                "assets": assets,
            })
        };
        let b2 = base.clone();
        let manifest = move || {
            serde_json::json!({
                "version": "0.2.0",
                "notes": "from manifest",
                "platforms": {
                    "android-arm64": { "name": "kaniyomi-android-arm64.apk", "url": format!("{b2}/dl/pkg"),
                                       "sha256": package_sha(), "signature": "c2ln", "size": PACKAGE.len() }
                }
            })
        };
        let m2 = manifest.clone();
        let app = Router::new()
            .route("/repos/ok/releases/latest", get(move || async move { axum::Json(release()) }))
            .route("/repos/empty/releases/latest", get(|| async { StatusCode::NOT_FOUND }))
            .route("/repos/broken/releases/latest", get(|| async { StatusCode::INTERNAL_SERVER_ERROR }))
            .route("/manifest", get(move || async move { axum::Json(m2()) }))
            .route("/dl/latest.json", get(move || async move { axum::Json(manifest()) }))
            .route(
                "/dl/pkg",
                get(|| async { ([(header::CONTENT_TYPE, "application/octet-stream")], PACKAGE.to_vec()).into_response() }),
            )
            .route("/dl/missing", get(|| async { StatusCode::NOT_FOUND }));
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        base
    }

    #[tokio::test]
    async fn checks_github_releases_with_and_without_manifest() {
        let c = reqwest::Client::new();
        let base = fake_github(false).await;

        // Asset-list fallback with GitHub's digest as checksum.
        let info = check_for_updates_at(&c, &format!("{base}/repos/ok/releases/latest"), "0.1.0", LINUX, false).await;
        assert!(info.available, "{info:?}");
        assert_eq!(info.current_version, "0.1.0");
        assert_eq!(info.latest_version, "0.2.0");
        assert_eq!(info.release_name.as_deref(), Some("Kaniyomi 0.2.0"));
        assert!(info.release_notes.contains("Actualizador"));
        assert_eq!(info.published_at.as_deref(), Some("2026-12-01T10:00:00Z"));
        assert_eq!(info.html_url, "https://github.com/WilkerDev1/kaniyomi/releases/tag/v0.2.0");
        assert_eq!(info.platform, "linux-x86_64");
        assert_eq!(info.asset_name.as_deref(), Some("Kaniyomi_0.2.0_amd64.AppImage"));
        assert_eq!(info.asset_url, Some(format!("{base}/dl/pkg")));
        assert_eq!(info.size_bytes, Some(PACKAGE.len() as u64));
        assert_eq!(info.sha256, Some(package_sha()));
        assert_eq!(info.error, None);
        // The offered URL becomes downloadable even though it is not on GitHub.
        assert!(asset_url_allowed(&format!("{base}/dl/pkg")).is_ok());

        let info = check_for_updates_at(&c, &format!("{base}/repos/ok/releases/latest"), "0.1.0", WINDOWS, false).await;
        assert_eq!(info.asset_name.as_deref(), Some("Kaniyomi_0.2.0_x64-setup.exe"));
        // Same version → not available.
        let info = check_for_updates_at(&c, &format!("{base}/repos/ok/releases/latest"), "v0.2.0", LINUX, false).await;
        assert!(!info.available);
        assert_eq!(info.latest_version, "0.2.0");
        // Newer release without a package for this platform.
        let info = check_for_updates_at(&c, &format!("{base}/repos/ok/releases/latest"), "0.1.0", ANDROID, false).await;
        assert!(info.available && info.asset_url.is_none());
        assert!(info.error.as_deref().unwrap().contains("android-arm64"));

        // latest.json asset wins for the platforms it lists.
        let base = fake_github(true).await;
        let info = check_for_updates_at(&c, &format!("{base}/repos/ok/releases/latest"), "0.1.0", ANDROID, false).await;
        assert!(info.available);
        assert_eq!(info.asset_name.as_deref(), Some("kaniyomi-android-arm64.apk"));
        assert_eq!(info.signature.as_deref(), Some("c2ln"));
        assert_eq!(info.release_notes, "## Cambios\n- Actualizador", "release body kept over manifest notes");
        let info = check_for_updates_at(&c, &format!("{base}/repos/ok/releases/latest"), "0.1.0", LINUX, false).await;
        assert_eq!(info.asset_name.as_deref(), Some("Kaniyomi_0.2.0_amd64.AppImage"), "falls back to assets");

        // A bare latest.json feed (KANIYOMI_UPDATE_URL=…/latest.json).
        let info = check_for_updates_at(&c, &format!("{base}/manifest"), "0.1.0", ANDROID, false).await;
        assert!(info.available);
        assert_eq!(info.release_notes, "from manifest");
        assert_eq!(info.html_url, RELEASES_PAGE_URL);

        // No releases yet (404) → quiet "no update".
        let info = check_for_updates_at(&c, &format!("{base}/repos/empty/releases/latest"), "0.1.0", LINUX, false).await;
        assert_eq!(
            info,
            UpdateInfo {
                available: false,
                current_version: "0.1.0".into(),
                latest_version: "0.1.0".into(),
                release_notes: String::new(),
                html_url: RELEASES_PAGE_URL.into(),
                platform: "linux-x86_64".into(),
                ..Default::default()
            }
        );
        // Server / network errors are reported, not thrown.
        let info = check_for_updates_at(&c, &format!("{base}/repos/broken/releases/latest"), "0.1.0", LINUX, false).await;
        assert!(!info.available);
        assert!(info.error.as_deref().unwrap().contains("500"));
        let dead = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap();
        let info = check_for_updates_at(&c, &format!("http://{dead}/x"), "0.1.0", LINUX, false).await;
        assert!(info.error.is_some());
    }

    #[test]
    fn official_updates_require_signatures_when_a_key_is_configured() {
        let official = Url::parse("https://github.com/WilkerDev1/kaniyomi/releases/download/v1/a.AppImage").unwrap();
        let local = Url::parse("http://127.0.0.1:1234/WilkerDev1/kaniyomi/releases/download/v1/a.AppImage").unwrap();
        assert!(require_official_signature(&official, None, Some(DEFAULT_PUBLIC_KEY))
            .unwrap_err()
            .contains("firma Ed25519"));
        assert!(require_official_signature(&official, Some(" "), Some(DEFAULT_PUBLIC_KEY)).is_err());
        assert!(require_official_signature(&official, Some("sig"), Some(DEFAULT_PUBLIC_KEY)).is_ok());
        assert!(require_official_signature(&official, None, None).is_ok());
        assert!(require_official_signature(&local, None, Some(DEFAULT_PUBLIC_KEY)).is_ok());
    }

    #[test]
    fn update_guard_releases_the_install_slot_on_drop() {
        let guard = UpdateGuard::acquire().unwrap();
        assert!(UpdateGuard::acquire().is_err());
        drop(guard);
        assert!(UpdateGuard::acquire().is_ok());
    }

    #[tokio::test]
    async fn downloads_with_progress_and_verifies_checksum() {
        let base = fake_github(false).await;
        let c = reqwest::Client::new();
        let tmp = tempfile::tempdir().unwrap();
        let events: Arc<Mutex<Vec<UpdateProgress>>> = Arc::new(Mutex::new(Vec::new()));
        let ev = events.clone();
        let progress = move |p: UpdateProgress| ev.lock().unwrap().push(p);

        let dest = tmp.path().join("nested").join("Kaniyomi.AppImage");
        let d = download_to(&c, &format!("{base}/dl/pkg"), &dest, None, &progress).await.unwrap();
        assert_eq!(fs::read(&dest).unwrap(), PACKAGE);
        assert_eq!(d.size, PACKAGE.len() as u64);
        assert_eq!(d.sha256, package_sha());
        assert_eq!(fs::read_dir(dest.parent().unwrap()).unwrap().count(), 1);

        let evs = events.lock().unwrap().clone();
        assert!(evs.len() >= 2, "{evs:?}");
        assert!(evs.iter().all(|e| e.stage == Stage::Downloading));
        assert_eq!(evs.first().unwrap().downloaded, 0);
        let last = evs.last().unwrap();
        assert_eq!(last.downloaded, PACKAGE.len() as u64);
        assert_eq!(last.total, PACKAGE.len() as u64);
        assert_eq!(last.percent, 100.0);
        assert!(evs.windows(2).all(|w| w[0].downloaded <= w[1].downloaded), "monotonic progress");

        // SHA-256: pass, mismatch, nothing published.
        assert_eq!(verify_download(&d, Some(&package_sha()), None, Some(DEFAULT_PUBLIC_KEY)).unwrap(), "SHA-256 verificado");
        assert!(verify_download(&d, Some(&"a".repeat(64)), None, Some(DEFAULT_PUBLIC_KEY)).unwrap_err().contains("SHA-256"));
        assert!(verify_download(&d, None, None, Some(DEFAULT_PUBLIC_KEY)).is_ok());

        // HTTP errors fail cleanly without leaving partial files behind.
        let err = download_to(&c, &format!("{base}/dl/missing"), &tmp.path().join("x.bin"), None, &progress)
            .await
            .unwrap_err();
        assert!(err.contains("404"), "{err}");
        assert_eq!(fs::read_dir(tmp.path()).unwrap().count(), 1);
    }
}
