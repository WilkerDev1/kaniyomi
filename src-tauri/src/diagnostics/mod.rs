//! Diagnostic logs: errors and warnings of the whole app (core and renderer), exported from
//! Ajustes → Avanzado as one JSON document a developer can debug from.
//!
//! ```text
//!  tracing / log:: macros ─┐                       ┌─ every 1 s ─┐
//!                          ├─ DiagLayer ─► Store ──┤             ├─► logs/kaniyomi.<UTC hour>[.part].ndjson
//!  renderer (log_diagnostics) ┘   redact, group,   └─ flush_sync ┘
//!                                 rate-limit, cap
//! ```
//!
//! * [`redact`]: allow-listed context, error kinds, fingerprints; [`mask`] finds the secrets.
//! * [`store`]: grouping window, token bucket per group, per-run cap, breadcrumbs, files,
//!   retention (1 or 2 days) and a 20 MB cap.
//! * [`layer`]: the `tracing` layer (span fields are inherited) and the panic hook.
//! * [`export`]: the `kaniyomi-diagnostics` document, streamed from the files.
//! * [`restore`]: what a backup restore could not take, worked out from the parsed backup.

#[cfg(any(test, target_os = "android"))]
pub mod exits;
pub mod export;
pub mod layer;
pub mod mask;
pub mod redact;
pub mod restore;
pub mod store;

use std::collections::hash_map::RandomState;
use std::hash::{BuildHasher, Hasher};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::OnceLock;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use tracing_subscriber::layer::{Context, Filter, SubscriberExt};
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::Layer;

pub use store::{Config, Detail, Entry, ErrorInfo, Level, Now, Store};

static STORE: OnceLock<Store> = OnceLock::new();

/// The log of this launch, once [`init`] ran.
pub fn store() -> Option<&'static Store> {
    STORE.get()
}

fn now() -> i64 {
    crate::models::now_ms()
}

/// Short random id (hex): sessions, runs, traces. Not for secrets.
pub fn new_id(chars: usize) -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut hasher = RandomState::new().build_hasher();
    hasher.write_u64(COUNTER.fetch_add(1, Ordering::Relaxed));
    hasher.write_i64(now());
    hasher.write_u32(std::process::id());
    let mut id = format!("{:016x}", hasher.finish());
    id.truncate(chars.min(16));
    id
}

/// Only our crates below `warn`, and only what the store may keep.
struct DiagFilter;

impl<S> Filter<S> for DiagFilter {
    fn enabled(&self, meta: &tracing::Metadata<'_>, _: &Context<'_, S>) -> bool {
        // `log` records carry their real target in their fields: the layer looks at it.
        *meta.level() <= tracing::Level::DEBUG
            && (meta.target() == "log" || meta.target().starts_with("kaniyomi") || *meta.level() <= tracing::Level::WARN)
    }
    fn max_level_hint(&self) -> Option<tracing::level_filters::LevelFilter> {
        Some(tracing::level_filters::LevelFilter::DEBUG)
    }
}

/// The console (logcat on Android) hides the same secrets as the files: anyone can read it with a
/// cable, and it ends up pasted in reports. `tracing` writes each event at once, as one whole line.
struct MaskedStderr;

impl MaskedStderr {
    fn mask(line: &[u8]) -> String {
        mask::clean_text(&String::from_utf8_lossy(line))
    }
}

impl std::io::Write for MaskedStderr {
    fn write(&mut self, line: &[u8]) -> std::io::Result<usize> {
        std::io::stderr().write_all(Self::mask(line).as_bytes())?;
        Ok(line.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        std::io::stderr().flush()
    }
}

/// Starts logging: the subscriber (stderr + diagnostics), `log::` bridged, the panic hook and the
/// flusher. Entries wait in memory until [`attach`] gives them a folder. Call it once, first.
pub fn init() {
    STORE.get_or_init(|| Store::new(env!("CARGO_PKG_VERSION"), &new_id(12)));
    let stderr_level = match std::env::var("KANIYOMI_LOG").as_deref() {
        Ok("debug") => tracing::level_filters::LevelFilter::DEBUG,
        Ok("warn") => tracing::level_filters::LevelFilter::WARN,
        Ok("error") => tracing::level_filters::LevelFilter::ERROR,
        _ => tracing::level_filters::LevelFilter::INFO,
    };
    let stderr = tracing_subscriber::fmt::layer()
        .with_writer(|| MaskedStderr)
        .with_ansi(false)
        .with_target(false)
        .with_filter(stderr_level);
    let _ = tracing_subscriber::registry().with(stderr).with(layer::DiagLayer.with_filter(DiagFilter)).try_init();
    layer::install_panic_hook();
    let _ = std::thread::Builder::new().name("kaniyomi-logs-flush".into()).spawn(|| {
        let mut ticks: u64 = 0;
        loop {
            std::thread::sleep(Duration::from_secs(1));
            let Some(store) = store() else { continue };
            store.tick(Now::read());
            ticks += 1;
            if ticks % 600 == 0 {
                store.prune(Now::read());
            }
        }
    });
}

/// Gives the log its folder (`<app data>/logs`). Logging works without it, in memory.
pub fn attach(data_dir: &Path) {
    if let Some(store) = store() {
        if let Err(e) = store.attach(&data_dir.join("logs"), Now::read()) {
            tracing::warn!(area = "app", event = "logs.unavailable", error = %e, "Diagnostic logs cannot be written");
        }
    }
}

/// Everything pending on disk, and waits for it: exit, background, before an export.
pub fn flush() {
    if let Some(store) = store() {
        store.flush_sync(Now::read());
    }
}

/// Exit: flushes and stops writing.
pub fn shutdown() {
    if let Some(store) = store() {
        store.close(Now::read());
    }
}

// ---------------------------------------------------------------------------------------------
// Renderer entries

/// One entry as `src/lib/diagnostics.ts` sends it. Everything is checked again here.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UiEntry {
    pub ts: Option<i64>,
    pub level: String,
    pub area: String,
    pub event: String,
    pub message: String,
    pub context: Option<Map<String, Value>>,
    pub error: Option<UiError>,
    pub run_id: Option<String>,
    pub trace_id: Option<String>,
    pub breadcrumbs: Vec<store::Crumb>,
    /// Already grouped in the renderer: occurrences, and when the last one was.
    pub count: Option<u64>,
    pub last_ts: Option<i64>,
    pub key: bool,
    pub crash: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct UiError {
    pub kind: Option<String>,
    pub message: String,
    pub chain: Vec<String>,
    pub stack: Option<String>,
}

/// Most entries in one call.
pub const UI_BATCH_MAX: usize = 500;

fn ui_entry(raw: UiEntry, received: i64) -> Option<Entry> {
    let level = Level::parse(&raw.level)?;
    let area = if store::AREAS.contains(&raw.area.as_str()) { raw.area.as_str() } else { "ui" };
    let mut entry = Entry::new(level, area, &raw.event, &raw.message);
    entry.origin = store::Origin::Ui;
    // A clock far off is the renderer's problem, not a reason to reorder the file.
    entry.ts = raw.ts.filter(|ts| (received - ts).abs() < 24 * 3_600_000).unwrap_or(received);
    entry.context = raw.context.as_ref().map(redact::sanitize_context).unwrap_or_default();
    entry.weight = raw.count.unwrap_or(1).clamp(1, 1_000_000_000);
    entry.last_ts = raw.last_ts.filter(|ts| *ts >= entry.ts && *ts <= received + 60_000);
    entry.run_id = raw.run_id.map(|id| store::clean_code(&id, "run"));
    entry.trace_id = raw.trace_id.map(|id| store::clean_code(&id, "trace"));
    entry.key = raw.key;
    entry.crash = raw.crash;
    entry.breadcrumbs = raw
        .breadcrumbs
        .into_iter()
        .rev()
        .take(store::BREADCRUMBS_ATTACHED)
        .rev()
        .map(|c| store::Crumb {
            ts: c.ts,
            category: store::clean_code(&c.category, "ui"),
            message: redact::truncate(&redact::redact_text(&c.message), 200),
            data: redact::sanitize_context(&c.data),
        })
        .collect();
    if let Some(error) = raw.error {
        let message = redact::redact_text(&error.message);
        let status = entry.context.get("http.status_code").and_then(Value::as_u64).map(|s| s as u16);
        let kind = error
            .kind
            .map(|k| store::clean_code(&k, "unknown"))
            .unwrap_or_else(|| redact::classify_error(&message, status).to_owned());
        entry.error = Some(ErrorInfo {
            kind,
            message,
            chain: error.chain.iter().take(redact::MAX_CHAIN).map(|c| redact::redact_text(c)).collect(),
            stack: error.stack.map(|s| redact::redact_stack(&s)),
        });
    }
    Some(entry)
}

/// `log_diagnostics`: entries from the renderer. `flush` when the app goes to the background.
///
/// Each one is read by itself: a malformed entry is counted, and the others stay.
pub fn record_ui(entries: Vec<Value>, flush_now: bool) {
    let Some(store) = store() else { return };
    let at = Now::read();
    let mut refused = entries.len().saturating_sub(UI_BATCH_MAX);
    for raw in entries.into_iter().take(UI_BATCH_MAX) {
        match serde_json::from_value::<UiEntry>(raw).ok().and_then(|raw| ui_entry(raw, at.wall)) {
            Some(entry) => store.record(entry, at),
            None => refused += 1,
        }
    }
    if refused > 0 {
        tracing::warn!(area = "ui", event = "logs.renderer_refused", count = refused as u64, "Entradas de la interfaz que no se pudieron leer");
    }
    if flush_now {
        store.flush_sync(Now::read());
    }
}

// ---------------------------------------------------------------------------------------------
// Settings screen

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    pub enabled: bool,
    pub level: Detail,
    pub retention_days: u8,
    pub bytes: u64,
    pub entries: u64,
    pub files: usize,
    pub oldest_ts: Option<i64>,
    pub newest_ts: Option<i64>,
    pub session_id: String,
    /// Why the log cannot be written now (disk full, no permission); `null` when all is well.
    pub write_error: Option<String>,
    /// Entries of this launch that were lost because of it.
    pub lost_entries: u64,
}

fn first_ts(line: &[u8]) -> Option<i64> {
    serde_json::from_slice::<Value>(line).ok()?.get("ts")?.as_i64()
}

pub fn status() -> Status {
    let Some(store) = store() else {
        let config = Config::default();
        return Status {
            enabled: config.enabled,
            level: config.level,
            retention_days: config.retention_days,
            bytes: 0,
            entries: 0,
            files: 0,
            oldest_ts: None,
            newest_ts: None,
            session_id: String::new(),
            write_error: None,
            lost_entries: 0,
        };
    };
    store.tick(Now::read());
    let health = store.health();
    let config = store.config();
    let files = store.dir().map(|d| store::log_files(&d)).unwrap_or_default();
    let mut entries = 0;
    let mut oldest = None;
    let mut newest = None;
    for (path, _) in &files {
        let Ok(raw) = std::fs::read(path) else { continue };
        let lines: Vec<&[u8]> = raw.split(|b| *b == b'\n').filter(|l| !l.is_empty()).collect();
        entries += lines.len() as u64;
        let first = lines.first().and_then(|l| first_ts(l));
        let last = lines.last().and_then(|l| first_ts(l));
        oldest = match (oldest, first) {
            (Some(a), Some(b)) => Some(i64::min(a, b)),
            (a, b) => a.or(b),
        };
        newest = match (newest, last) {
            (Some(a), Some(b)) => Some(i64::max(a, b)),
            (a, b) => a.or(b),
        };
    }
    Status {
        enabled: config.enabled,
        level: config.level,
        retention_days: config.retention_days,
        bytes: files.iter().map(|(_, len)| len).sum(),
        entries,
        files: files.len(),
        oldest_ts: oldest,
        newest_ts: newest,
        session_id: store.session_id.clone(),
        write_error: health.error,
        lost_entries: health.lost,
    }
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ConfigPatch {
    pub enabled: Option<bool>,
    pub level: Option<Detail>,
    pub retention_days: Option<u8>,
}

pub fn set_config(patch: ConfigPatch) -> Result<Status, String> {
    let store = store().ok_or("Diagnostic logs are not running")?;
    let current = store.config();
    let next = Config {
        enabled: patch.enabled.unwrap_or(current.enabled),
        level: patch.level.unwrap_or(current.level),
        retention_days: patch.retention_days.unwrap_or(current.retention_days),
    };
    store.set_config(next).map_err(|e| format!("Could not save the log settings: {e}"))?;
    if next.retention_days < current.retention_days {
        store.prune(Now::read());
    }
    Ok(status())
}

pub fn clear() -> Result<Status, String> {
    let store = store().ok_or("Diagnostic logs are not running")?;
    store.clear(Now::read()).map_err(|e| format!("Could not delete the logs: {e}"))?;
    Ok(status())
}

/// What a test leaves in the log. Only what happens on its own thread, tasks of a single-threaded
/// runtime included.
#[cfg(test)]
pub(crate) mod capture {
    use super::{layer::DiagLayer, store::Entry};
    use std::cell::RefCell;
    use tracing_subscriber::prelude::*;

    thread_local!(static SEEN: RefCell<Vec<Entry>> = const { RefCell::new(Vec::new()) });

    pub fn start() -> tracing::subscriber::DefaultGuard {
        SEEN.with_borrow_mut(Vec::clear);
        tracing::subscriber::set_default(tracing_subscriber::registry().with(DiagLayer))
    }

    pub fn keep(entry: &Entry) {
        SEEN.with_borrow_mut(|seen| seen.push(entry.clone()));
    }

    pub fn all() -> Vec<Entry> {
        SEEN.with_borrow(Vec::clone)
    }

    pub fn of(event: &str) -> Vec<Entry> {
        all().into_iter().filter(|e| e.event == event).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_console_masks_what_the_files_mask() {
        let line = b"2026-12-21T02:39:32Z  WARN img.test no respondi\xc3\xb3 area=\"network\" event=\"proxy.unreachable\" url.full=\"https://img.test/a/22.jpg?token=SECRET-22&w=300\" detail=\"Authorization: Bearer abc.def.ghi\"\n";
        let got = MaskedStderr::mask(line);
        for secret in ["SECRET-22", "abc.def.ghi"] {
            assert!(!got.contains(secret), "{got}");
        }
        for kept in ["no respondió", "event=\"proxy.unreachable\"", "https://img.test/a/22.jpg", "w=300"] {
            assert!(got.contains(kept), "{kept} in {got}");
        }
        assert!(got.ends_with('\n'), "each event keeps its own line");
    }

    fn lines(dir: &Path) -> Vec<Value> {
        store::log_files(dir)
            .into_iter()
            .flat_map(|(p, _)| std::fs::read_to_string(p).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect::<Vec<Value>>())
            .collect()
    }

    /// The one test that owns the global logger: tracing spans, `log::` records, renderer entries
    /// and a panic all end up in the files, with their context.
    #[test]
    fn the_global_pipeline_records_spans_log_records_renderer_entries_and_panics() {
        let dir = tempfile::tempdir().unwrap();
        init();
        attach(dir.path());
        let logs = dir.path().join("logs");

        let span = tracing::info_span!("restore", area = "restore", run.id = "run-test", trace.id = "trace-test");
        span.in_scope(|| {
            tracing::warn!(event = "restore.unknown_source", source.id = "backup:1", count = 3u64, "Fuente desconocida (token=abc)");
            for index in 0..2 {
                restore::log_fault(
                    &crate::backup::BackupFault {
                        title: "One".into(),
                        source_id: Some(77),
                        source_name: Some("Dead Scans".into()),
                        step: "chapter",
                        item: Some(crate::backup::FaultItem { index, name: format!("Cap {index}") }),
                        error: "required field \"chapter.url\" is missing".into(),
                        ..Default::default()
                    },
                    false,
                );
            }
        });
        log::warn!("[ext-host] the extension host stopped");
        record_ui(
            vec![serde_json::json!(["not an entry"]), serde_json::json!({
                "level": "error", "area": "sync", "event": "sync.entry_failed", "message": "HTTP 500",
                "context": { "media.id": "m1", "cookie": "x" }, "count": 7, "traceId": "t-ui",
                "error": { "kind": "http.5xx", "message": "HTTP 500 Authorization: Bearer abcdefghijk" }
            })],
            false,
        );
        let _ = std::panic::catch_unwind(|| panic!("diag-smoke-panic"));
        flush();

        let got = lines(&logs);
        let restore = got.iter().find(|l| l["event"] == "restore.unknown_source" && l["runId"] == "run-test").expect("span event");
        assert_eq!(restore["runId"], "run-test");
        assert_eq!(restore["traceId"], "trace-test");
        assert_eq!(restore["area"], "restore");
        assert_eq!(restore["context"]["source.id"], "backup:1");
        assert!(!restore["message"].as_str().unwrap().contains("abc"));

        // D4: which title, source, step and position broke it.
        let skipped = got.iter().find(|l| l["event"] == "restore.item_skipped" && l["runId"] == "run-test").expect("skipped row");
        assert_eq!((&skipped["count"], &skipped["error"]["kind"]), (&serde_json::json!(2), &serde_json::json!("backup.malformed")));
        assert_eq!(skipped["context"]["source.id"], "backup:77");
        let samples = &skipped["context"]["samples"];
        assert_eq!(samples[1], serde_json::json!({ "media.title": "One", "item.name": "Cap 1", "index": 1, "step": "chapter" }));

        let bridged = got.iter().find(|l| l["message"].as_str().is_some_and(|m| m.contains("extension host stopped"))).expect("log:: record");
        assert_eq!(bridged["area"], "extension");
        assert_eq!(bridged["level"], "warn");

        let ui = got.iter().find(|l| l["event"] == "sync.entry_failed").expect("renderer entry");
        assert_eq!(ui["origin"], "ui");
        assert_eq!(ui["count"], 7);
        assert_eq!(ui["traceId"], "t-ui");
        assert_eq!(ui["error"]["kind"], "http.5xx");
        assert!(ui["context"].get("cookie").is_none());
        assert!(!ui.to_string().contains("abcdefghijk"));

        // R1: one malformed entry does not take the batch with it.
        assert_eq!(got.iter().find(|l| l["event"] == "logs.renderer_refused").expect("refused")["context"]["count"], 1);

        let panic = got.iter().find(|l| l["event"] == "panic").expect("panic entry");
        assert!(panic["message"].as_str().unwrap().contains("diag-smoke-panic"));
        assert!(panic["context"]["code.function"].as_str().unwrap().contains("mod.rs"));
        assert!(panic["error"]["stack"].as_str().is_some_and(|s| !s.is_empty()));
        assert_eq!(panic["sessionId"], store().unwrap().session_id.as_str());
    }
}
