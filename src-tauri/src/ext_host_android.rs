//! Android (`target_os = "android"`) stand-in for the desktop extension host.
//!
//! Android cannot spawn `bun` / `node` child processes, so there is no out-of-process host:
//! native Kaniyomi extensions run inside the bundled WebView runtime, which reaches the network
//! through the CORS-free Rust `POST /fetch` proxy (`proxy.rs`), and Suwayomi sources are served
//! natively by `suwayomi.rs` over `reqwest`. This module keeps the exact public API of
//! `ext_host.rs` so `lib.rs` compiles unchanged on every target:
//!
//! * `ping` → `{ ok: true, runtime: "android-webview" }` (and a one-off `ready` event);
//! * `listExtensions` / `reloadExtensions` → `[]` (the WebView runtime lists its own);
//! * every other method → a descriptive error the UI can show.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use serde_json::{json, Value};

use crate::host_guard::HostGuard;

pub type EventSink = Arc<dyn Fn(&str, Value) + Send + Sync>;

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(120);

/// Shown when a desktop-only host operation is requested on Android.
pub const ANDROID_HOST_MESSAGE: &str = "En Android las extensiones nativas se ejecutan en el runtime del WebView \
(con el proxy Rust /fetch); el host de procesos bun/node solo existe en escritorio.";

pub struct ExtHost {
    root: PathBuf,
    user_dir: StdMutex<PathBuf>,
    announced: AtomicBool,
    shutting_down: AtomicBool,
    sink: Option<EventSink>,
}

impl ExtHost {
    pub fn new(root: PathBuf, user_dir: PathBuf, sink: Option<EventSink>) -> Self {
        Self {
            root,
            user_dir: StdMutex::new(user_dir),
            announced: AtomicBool::new(false),
            shutting_down: AtomicBool::new(false),
            sink,
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn user_dir(&self) -> PathBuf {
        self.user_dir.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    pub async fn set_user_dir(&self, dir: PathBuf) -> Result<(), String> {
        *self.user_dir.lock().unwrap_or_else(|p| p.into_inner()) = dir;
        Ok(())
    }

    /// Nothing to share: the WebView runtime goes through `/fetch`, which the guard already regulates.
    pub fn set_guard(&self, _guard: Arc<HostGuard>) {}

    pub async fn sync_host_cooldowns(&self) {}

    /// There is never a child process on Android.
    pub async fn is_running(&self) -> bool {
        false
    }

    pub async fn request(&self, method: &str, _params: Value, _timeout: Duration) -> Result<Value, String> {
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err("Application is shutting down".into());
        }
        if !self.announced.swap(true, Ordering::SeqCst) {
            if let Some(sink) = &self.sink {
                sink("ready", json!({ "event": "ready", "runtime": "android-webview" }));
            }
        }
        match method {
            "ping" => Ok(json!({ "ok": true, "runtime": "android-webview" })),
            "listExtensions" | "reloadExtensions" => Ok(json!([])),
            "configure" => Ok(json!({ "ok": true })),
            other => Err(format!("{ANDROID_HOST_MESSAGE} (método «{other}»)")),
        }
    }

    pub async fn restart(&self) {}

    pub async fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn android_stub_behaves_like_an_empty_host() {
        let events = Arc::new(StdMutex::new(Vec::<String>::new()));
        let ev = events.clone();
        let host = ExtHost::new(
            PathBuf::from("/r"),
            PathBuf::from("/u"),
            Some(Arc::new(move |name, _| ev.lock().unwrap().push(name.to_string()))),
        );
        assert_eq!(host.root(), Path::new("/r"));
        host.set_guard(HostGuard::new(None));
        host.sync_host_cooldowns().await;
        assert!(!host.is_running().await);
        let t = DEFAULT_TIMEOUT;
        assert_eq!(host.request("ping", json!({}), t).await.unwrap()["ok"], true);
        assert_eq!(host.request("listExtensions", json!({}), t).await.unwrap(), json!([]));
        assert_eq!(host.request("reloadExtensions", json!({}), t).await.unwrap(), json!([]));
        let err = host.request("getPopular", json!({ "sourceId": "x" }), t).await.unwrap_err();
        assert!(err.contains("WebView") && err.contains("getPopular"), "{err}");
        assert_eq!(events.lock().unwrap().as_slice(), ["ready"], "ready is announced once");
        host.set_user_dir(PathBuf::from("/other")).await.unwrap();
        assert_eq!(host.user_dir(), PathBuf::from("/other"));
        host.restart().await;
        host.shutdown().await;
        assert!(host.request("ping", json!({}), t).await.is_err());
    }
}
