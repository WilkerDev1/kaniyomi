//! Kaniyomi Sync Server — self-hosted multi-user sync, social features
//! (profiles, friends, groups, watch parties) + extension repo mirror.
//!
//! `kaniyomi-sync`             → run the server
//! `kaniyomi-sync healthcheck` → exit 0 if `/api/health` answers 200 (Docker HEALTHCHECK,
//!                               no curl needed in the runtime image)

mod aniyomi_proxy;
mod api;
mod auth;
mod community;
mod community_api;
mod db;
mod error;
mod mirror;
mod models;
mod social;
mod social_api;
mod suwayomi_proxy;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

use anyhow::{Context, Result};
use tracing_subscriber::EnvFilter;

use crate::auth::{AuthMode, TokenSource};
use crate::mirror::{Mirror, MirrorConfig};

fn env_str(key: &str) -> Option<String> {
    std::env::var(key).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

fn env_bool(key: &str, default: bool) -> bool {
    match env_str(key).map(|v| v.to_ascii_lowercase()) {
        Some(v) if ["1", "true", "yes", "on"].contains(&v.as_str()) => true,
        Some(v) if ["0", "false", "no", "off"].contains(&v.as_str()) => false,
        Some(v) => {
            eprintln!("warning: {key}={v} is not a boolean, using default {default}");
            default
        }
        None => default,
    }
}

fn env_u64(key: &str, default: u64) -> u64 {
    env_str(key).and_then(|v| v.parse().ok()).unwrap_or(default)
}

/// Oldest sync protocol accepted; by default, all. Never one newer than this server speaks: it would refuse every app.
fn min_sync_protocol(setting: Option<&str>) -> u64 {
    let Some(value) = setting else { return 0 };
    match value.parse::<u64>() {
        Ok(min) if min <= api::SYNC_PROTOCOL => min,
        Ok(min) => {
            eprintln!("warning: KANIYOMI_MIN_SYNC_PROTOCOL={min} is newer than this server ({}), using {}", api::SYNC_PROTOCOL, api::SYNC_PROTOCOL);
            api::SYNC_PROTOCOL
        }
        Err(_) => {
            eprintln!("warning: KANIYOMI_MIN_SYNC_PROTOCOL={value} is not a number, accepting every version");
            0
        }
    }
}

fn listen_addr() -> Result<SocketAddr> {
    env_str("KANIYOMI_LISTEN")
        .unwrap_or_else(|| "0.0.0.0:8787".into())
        .parse()
        .context("KANIYOMI_LISTEN must look like 0.0.0.0:8787")
}

fn main() -> Result<()> {
    if std::env::args().nth(1).as_deref() == Some("healthcheck") {
        std::process::exit(if healthcheck() { 0 } else { 1 });
    }
    tokio::runtime::Builder::new_multi_thread()
        // Low-RAM friendly: a home server doesn't need one worker per core.
        .worker_threads(env_u64("KANIYOMI_WORKER_THREADS", 2).max(1) as usize)
        .max_blocking_threads(8)
        .enable_all()
        .build()?
        .block_on(run())
}

/// Minimal dependency-free HTTP/1.0 probe against the local server.
fn healthcheck() -> bool {
    use std::io::{Read, Write};
    let Ok(addr) = listen_addr() else { return false };
    let target = SocketAddr::new(
        if addr.ip().is_unspecified() { [127, 0, 0, 1].into() } else { addr.ip() },
        addr.port(),
    );
    let timeout = std::time::Duration::from_secs(3);
    let Ok(mut s) = std::net::TcpStream::connect_timeout(&target, timeout) else { return false };
    let _ = s.set_read_timeout(Some(timeout));
    if s.write_all(b"GET /api/health HTTP/1.0\r\nHost: localhost\r\n\r\n").is_err() {
        return false;
    }
    let mut buf = [0u8; 64];
    let n = s.read(&mut buf).unwrap_or(0);
    let head = String::from_utf8_lossy(&buf[..n]);
    head.starts_with("HTTP/1.1 200") || head.starts_with("HTTP/1.0 200")
}

async fn run() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info,tower_http=warn,hyper=warn")),
        )
        .with_target(false)
        .with_ansi(std::io::IsTerminal::is_terminal(&std::io::stdout()))
        .init();

    let data_dir = PathBuf::from(env_str("KANIYOMI_DATA_DIR").unwrap_or_else(|| "/data".into()));
    std::fs::create_dir_all(&data_dir).with_context(|| format!("creating data dir {}", data_dir.display()))?;
    let probe = data_dir.join(".write-test");
    std::fs::write(&probe, b"ok").with_context(|| {
        format!(
            "data dir {} is not writable by this user. On the host run: \
             sudo chown -R $(id -u):$(id -g) ./data  (or set KANIYOMI_UID/KANIYOMI_GID in .env)",
            data_dir.display()
        )
    })?;
    let _ = std::fs::remove_file(&probe);
    let addr = listen_addr()?;

    // ── Auth ────────────────────────────────────────────────────────────
    let allow_anonymous = env_bool("KANIYOMI_ALLOW_ANONYMOUS", false);
    let (auth_mode, source) = auth::resolve(env_str("KANIYOMI_SYNC_TOKEN"), allow_anonymous, &data_dir)?;
    let token_file = data_dir.join(auth::TOKEN_FILE);
    match (&auth_mode, source) {
        (AuthMode::Token(t), TokenSource::Env) => {
            if allow_anonymous {
                tracing::warn!("KANIYOMI_ALLOW_ANONYMOUS=true ignored because KANIYOMI_SYNC_TOKEN is set");
            }
            if t.len() < 16 {
                tracing::warn!("KANIYOMI_SYNC_TOKEN is short ({} chars); use `openssl rand -hex 32`", t.len());
            }
            tracing::info!("auth: bearer token from KANIYOMI_SYNC_TOKEN");
        }
        (AuthMode::Token(_), TokenSource::File) => {
            tracing::info!("auth: bearer token loaded from {}", token_file.display());
        }
        (AuthMode::Token(t), TokenSource::Generated) => {
            let bar = "═".repeat(78);
            tracing::warn!("{bar}");
            tracing::warn!("KANIYOMI_SYNC_TOKEN is not set → generated a random token (saved to {})", token_file.display());
            tracing::warn!("  Token: {t}");
            tracing::warn!("  Use it in Kaniyomi Desktop/Android as:  Authorization: Bearer <token>");
            tracing::warn!("  Show it again:  docker compose exec kaniyomi-sync cat /data/{}", auth::TOKEN_FILE);
            tracing::warn!("{bar}");
        }
        (AuthMode::Anonymous, _) => {
            tracing::warn!("auth: DISABLED (KANIYOMI_ALLOW_ANONYMOUS=true). Anyone who can reach this port can read/modify your library.");
        }
        _ => {}
    }

    // ── Storage + mirror ────────────────────────────────────────────────
    let db_path = data_dir.join("kaniyomi-sync.db");
    let db = Arc::new(tokio::task::spawn_blocking(move || db::Db::open(&db_path)).await??);
    let (lib, prog, repos) = db.counts()?;
    let users = db.with_conn(|c| social::registered_user_count(c))?;
    tracing::info!(users, library = lib, progress = prog, repos, "database ready");

    // ── Accounts: invite code ───────────────────────────────────────────
    let (invite_code, invite_source) = auth::resolve_invite_code(env_str("KANIYOMI_INVITE_CODE"), &data_dir)?;
    let invite_file = data_dir.join(auth::INVITE_FILE);
    if invite_source == TokenSource::Generated || users == 0 {
        let bar = "═".repeat(78);
        tracing::warn!("{bar}");
        if users == 0 {
            tracing::warn!("No accounts yet: the FIRST user to register (Kaniyomi Desktop → Social) becomes admin, no invite needed.");
        }
        match invite_source {
            TokenSource::Env => tracing::warn!("  Invite code for friends: from KANIYOMI_INVITE_CODE"),
            _ => {
                tracing::warn!("  Invite code for friends: {invite_code}");
                tracing::warn!("  (saved to {}; set KANIYOMI_INVITE_CODE to override)", invite_file.display());
            }
        }
        tracing::warn!("  Show it again:  docker compose exec kaniyomi-sync cat /data/{}", auth::INVITE_FILE);
        tracing::warn!("{bar}");
    } else {
        match invite_source {
            TokenSource::Env => tracing::info!("accounts: invite code from KANIYOMI_INVITE_CODE ({users} registered)"),
            _ => tracing::info!("accounts: invite code loaded from {} ({users} registered)", invite_file.display()),
        }
    }

    let mut sources = mirror::default_sources();
    if let Some(extra) = env_str("KANIYOMI_MIRROR_EXTRA") {
        for s in mirror::parse_extra_sources(&extra) {
            sources.retain(|x| x.name != s.name);
            sources.push(s);
        }
    }
    let mirror_cfg = MirrorConfig {
        enabled: env_bool("KANIYOMI_MIRROR_ENABLED", true),
        root: data_dir.join("mirror"),
        custom_dir: env_str("KANIYOMI_CUSTOM_EXTENSIONS_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| data_dir.join("custom-extensions")),
        interval_mins: env_u64("KANIYOMI_MIRROR_INTERVAL_MINS", 60),
        cache_assets: env_bool("KANIYOMI_MIRROR_CACHE_ASSETS", true),
        sources,
    };
    tracing::info!(
        sources = ?mirror_cfg.sources.iter().map(|s| s.name.as_str()).collect::<Vec<_>>(),
        interval_mins = mirror_cfg.interval_mins,
        custom_dir = %mirror_cfg.custom_dir.display(),
        "mirror configured"
    );
    let mirror = Arc::new(Mirror::new(mirror_cfg)?);
    mirror.clone().spawn_background();

    // ── HTTP ────────────────────────────────────────────────────────────
    let suwayomi = match env_str("KANIYOMI_SUWAYOMI_URL") {
        Some(url) => {
            let proxy = suwayomi_proxy::SuwayomiProxy::new(&url)?;
            tracing::info!(upstream = proxy.upstream(), "suwayomi bridge enabled at /suwayomi (requires a Kaniyomi login)");
            Some(proxy)
        }
        None => {
            tracing::info!("suwayomi bridge disabled (set KANIYOMI_SUWAYOMI_URL to enable /suwayomi)");
            None
        }
    };
    let aniyomi = aniyomi_proxy::AniyomiProxy::from_setting(env_str("ANIYOMI_BRIDGE_URL").as_deref())?;
    match &aniyomi {
        Some(p) => tracing::info!(upstream = p.upstream(), "anime APK bridge enabled at /aniyomi (requires a Kaniyomi login)"),
        None => tracing::info!("anime APK bridge disabled (set ANIYOMI_BRIDGE_URL to enable /aniyomi)"),
    }
    let min_sync_protocol = min_sync_protocol(env_str("KANIYOMI_MIN_SYNC_PROTOCOL").as_deref());
    match min_sync_protocol {
        0 | 1 => tracing::info!("sync: every version of Kaniyomi is accepted (KANIYOMI_MIN_SYNC_PROTOCOL={min_sync_protocol})"),
        min => tracing::warn!("sync: apps with a protocol older than {min} are asked to update (KANIYOMI_MIN_SYNC_PROTOCOL)"),
    }
    let state = api::AppState { db, mirror, started: Instant::now(), invite_code: invite_code.into(), min_sync_protocol };
    let app = api::router(
        state,
        api::RouterOptions {
            auth: Arc::new(auth_mode),
            mirror_requires_auth: env_bool("KANIYOMI_MIRROR_REQUIRE_AUTH", false),
            max_body_bytes: (env_u64("KANIYOMI_MAX_BODY_MB", 32).max(1) * 1024 * 1024) as usize,
            suwayomi,
            aniyomi,
        },
    );

    let listener = tokio::net::TcpListener::bind(addr).await.with_context(|| format!("binding {addr}"))?;
    tracing::info!("kaniyomi-sync v{} listening on http://{addr}", env!("CARGO_PKG_VERSION"));
    axum::serve(listener, app).with_graceful_shutdown(shutdown_signal()).await?;
    tracing::info!("bye");
    Ok(())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        if let Ok(mut s) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            s.recv().await;
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! {
        _ = ctrl_c => {},
        _ = term => {},
    }
    tracing::info!("shutdown signal received, finishing in-flight requests…");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_wrong_minimum_never_locks_everyone_out() {
        let read = |v| min_sync_protocol(v);
        assert_eq!([read(None), read(Some("0")), read(Some("2")), read(Some("99")), read(Some("dos"))], [0, 0, 2, api::SYNC_PROTOCOL, 0]);
    }
}
