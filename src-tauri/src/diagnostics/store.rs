//! The diagnostic log: entries in, grouped and rate-limited, out to hourly NDJSON files.
//!
//! `record` only takes a short lock and pushes; it never touches the disk. A flusher thread calls
//! [`Store::tick`] every second, which emits the groups whose window closed and hands one batch to
//! `tracing-appender`'s non-blocking writer (a channel and a worker thread, lossy when full), which
//! appends it to `logs/kaniyomi.YYYY-MM-DD-HH.ndjson`. [`Store::flush_sync`] drains everything and
//! waits for the worker: panics, exit and the app going to the background.

use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, TryLockError};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tracing_appender::non_blocking::{NonBlocking, NonBlockingBuilder, WorkerGuard};
use tracing_appender::rolling::{RollingFileAppender, Rotation};

use super::redact::{self, MAX_SAMPLES};

pub const FILE_PREFIX: &str = "kaniyomi";
pub const FILE_SUFFIX: &str = "ndjson";
/// Written by a panic that could not reach the normal writer.
pub const CRASH_FILE: &str = "kaniyomi.crash.ndjson";
const CONFIG_FILE: &str = "config.json";

/// All log files together, at most.
pub const SIZE_CAP: u64 = 20 * 1024 * 1024;
/// Identical entries within this window become one, with `count`.
pub const DEDUP_WINDOW_MS: i64 = 5_000;
/// Per fingerprint: this many entries at once, then one every `60 s / BUCKET_PER_MINUTE`.
const BUCKET_CAPACITY: f64 = 5.0;
const BUCKET_PER_MINUTE: f64 = 5.0;
/// Entries of one sync, restore or migration, at most; then one «N entradas omitidas» marker.
pub const RUN_CAP: u64 = 5_000;
pub const BREADCRUMBS_KEPT: usize = 50;
/// Breadcrumbs attached to an error.
pub const BREADCRUMBS_ATTACHED: usize = 20;
/// Entries waiting for the log folder (before `setup`), at most.
const EARLY_CAP: usize = 5_000;
const HOUR_MS: i64 = 3_600_000;
const DAY_MS: i64 = 24 * HOUR_MS;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, Hash)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Error,
    Warn,
    Info,
    Debug,
}

impl Level {
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "error" => Some(Self::Error),
            "warn" | "warning" => Some(Self::Warn),
            "info" => Some(Self::Info),
            "debug" | "trace" => Some(Self::Debug),
            _ => None,
        }
    }
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Error => "error",
            Self::Warn => "warn",
            Self::Info => "info",
            Self::Debug => "debug",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Detail {
    /// Errors, warnings and key information (run summaries, restores, interventions).
    #[default]
    Normal,
    /// Everything, debug included.
    Detailed,
}

/// «Registros de diagnóstico» in Ajustes → Avanzado.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    /// Off: only crashes are kept.
    pub enabled: bool,
    pub level: Detail,
    /// 1 or 2.
    pub retention_days: u8,
}

impl Default for Config {
    fn default() -> Self {
        Self { enabled: true, level: Detail::Normal, retention_days: 2 }
    }
}

impl Config {
    pub fn normalized(mut self) -> Self {
        self.retention_days = self.retention_days.clamp(1, 2);
        self
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ErrorInfo {
    pub kind: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub chain: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stack: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Crumb {
    pub ts: i64,
    pub category: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Map::is_empty")]
    pub data: Map<String, Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Origin {
    #[default]
    Core,
    Ui,
}

/// One entry before it is written. Everything in it is already redacted.
#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    pub ts: i64,
    pub level: Level,
    pub area: String,
    pub event: String,
    pub message: String,
    pub context: Map<String, Value>,
    pub error: Option<ErrorInfo>,
    pub run_id: Option<String>,
    pub trace_id: Option<String>,
    pub breadcrumbs: Vec<Crumb>,
    pub origin: Origin,
    /// Kept at the Normal level although it is `info` (summaries, interventions).
    pub key: bool,
    /// Kept even with «Guardar registros» off.
    pub crash: bool,
    /// Occurrences it stands for (the renderer groups too).
    pub weight: u64,
    /// Last occurrence, when it stands for more than one.
    pub last_ts: Option<i64>,
}

impl Entry {
    pub fn new(level: Level, area: &str, event: &str, message: &str) -> Self {
        Self {
            ts: crate::models::now_ms(),
            level,
            area: clean_code(area, "app"),
            event: clean_code(event, "log"),
            message: redact::redact_text(message),
            context: Map::new(),
            error: None,
            run_id: None,
            trace_id: None,
            breadcrumbs: Vec::new(),
            origin: Origin::Core,
            key: false,
            crash: false,
            weight: 1,
            last_ts: None,
        }
    }

    pub fn source_id(&self) -> &str {
        self.context.get("source.id").and_then(Value::as_str).unwrap_or_default()
    }

    pub fn fingerprint(&self) -> String {
        let kind = self.error.as_ref().map_or("", |e| e.kind.as_str());
        let message = self.error.as_ref().map_or(self.message.as_str(), |e| e.message.as_str());
        redact::fingerprint(&self.area, &self.event, kind, message, self.source_id())
    }

    fn is_run_marker(&self) -> bool {
        self.event.starts_with("run.")
    }
}

/// `area` and `event` are short stable codes: lowercase ASCII, digits, `._-`.
pub fn clean_code(raw: &str, fallback: &str) -> String {
    let code: String = raw
        .trim()
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || "._-".contains(c) { c } else { '_' })
        .take(64)
        .collect();
    if code.is_empty() {
        fallback.to_owned()
    } else {
        code
    }
}

pub const AREAS: &[&str] = &[
    "sync", "backup", "restore", "source", "extension", "download", "reader", "player", "tracker", "migration", "network", "ui",
    "app",
];

/// An entry that is grouped with the ones like it until its window closes.
struct Pending {
    entry: Entry,
    fingerprint: String,
    count: u64,
    first_ts: i64,
    last_ts: i64,
    due: i64,
}

struct Bucket {
    tokens: f64,
    at: i64,
}

impl Bucket {
    fn take(&mut self, now: i64) -> bool {
        let elapsed = (now - self.at).max(0) as f64;
        self.tokens = (self.tokens + elapsed * BUCKET_PER_MINUTE / 60_000.0).min(BUCKET_CAPACITY);
        self.at = now;
        if self.tokens >= 1.0 {
            self.tokens -= 1.0;
            true
        } else {
            false
        }
    }
    /// When the next token is there.
    fn next_at(&self) -> i64 {
        self.at + ((1.0 - self.tokens).max(0.0) * 60_000.0 / BUCKET_PER_MINUTE).ceil() as i64
    }
}

#[derive(Default)]
struct RunCount {
    area: String,
    kept: u64,
    dropped: u64,
}

#[derive(Default)]
struct Inner {
    pending: HashMap<String, Pending>,
    buckets: HashMap<String, Bucket>,
    runs: HashMap<String, RunCount>,
    crumbs: VecDeque<Crumb>,
    /// Ready to be written, in order.
    out: Vec<(Entry, Option<Group>)>,
    /// Size of the log folder, kept up to date by pruning and writing.
    bytes: u64,
    /// Entries refused because the folder is full, since the last marker.
    refused_full: u64,
}

struct Group {
    fingerprint: String,
    count: u64,
    first_ts: i64,
    last_ts: i64,
}

struct Sink {
    writer: NonBlocking,
    guard: WorkerGuard,
}

fn open_sink(dir: &Path) -> std::io::Result<Sink> {
    fs::create_dir_all(dir)?;
    let appender = RollingFileAppender::builder()
        .rotation(Rotation::HOURLY)
        .filename_prefix(FILE_PREFIX)
        .filename_suffix(FILE_SUFFIX)
        .build(dir)
        .map_err(std::io::Error::other)?;
    let (writer, guard) = NonBlockingBuilder::default()
        .lossy(true)
        .buffered_lines_limit(1024)
        .thread_name("kaniyomi-logs")
        .finish(appender);
    Ok(Sink { writer, guard })
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

pub struct Store {
    pub session_id: String,
    pub app_version: String,
    config: Mutex<Config>,
    inner: Mutex<Inner>,
    sink: Mutex<Option<Sink>>,
    dir: Mutex<Option<PathBuf>>,
}

impl Store {
    pub fn new(app_version: &str, session_id: &str) -> Self {
        Self {
            session_id: session_id.to_owned(),
            app_version: app_version.to_owned(),
            config: Mutex::new(Config::default()),
            inner: Mutex::new(Inner::default()),
            sink: Mutex::new(None),
            dir: Mutex::new(None),
        }
    }

    pub fn config(&self) -> Config {
        *lock(&self.config)
    }

    pub fn dir(&self) -> Option<PathBuf> {
        lock(&self.dir).clone()
    }

    /// Opens the log folder: reads the settings, prunes, and writes what was waiting.
    pub fn attach(&self, dir: &Path, now: i64) -> std::io::Result<()> {
        fs::create_dir_all(dir)?;
        if let Some(config) = fs::read(dir.join(CONFIG_FILE)).ok().and_then(|raw| serde_json::from_slice::<Config>(&raw).ok()) {
            *lock(&self.config) = config.normalized();
        }
        *lock(&self.dir) = Some(dir.to_owned());
        self.prune(now);
        *lock(&self.sink) = Some(open_sink(dir)?);
        self.tick(now);
        Ok(())
    }

    pub fn set_config(&self, config: Config) -> std::io::Result<Config> {
        let config = config.normalized();
        *lock(&self.config) = config;
        if let Some(dir) = self.dir() {
            fs::write(dir.join(CONFIG_FILE), serde_json::to_vec(&config)?)?;
        }
        Ok(config)
    }

    /// The last breadcrumbs, oldest first.
    pub fn breadcrumbs(&self) -> Vec<Crumb> {
        lock(&self.inner).crumbs.iter().cloned().collect()
    }

    /// Takes an entry. Cheap and never blocks on I/O.
    pub fn record(&self, mut entry: Entry, now: i64) {
        let config = self.config();
        // Run summaries are what the Normal level is for.
        entry.key |= entry.is_run_marker();
        if entry.error.as_ref().is_some_and(|e| e.kind == "cancelled") {
            // A cancellation is not a failure.
            entry.level = Level::Debug;
        }
        let mut guard = lock(&self.inner);
        let inner = &mut *guard;
        if entry.level >= Level::Info && entry.origin == Origin::Core {
            let mut data = Map::new();
            for key in ["source.id", "url.host", "http.status_code", "duration_ms", "code.function"] {
                if let Some(v) = entry.context.get(key) {
                    data.insert(key.to_owned(), v.clone());
                }
            }
            push_crumb(
                &mut inner.crumbs,
                Crumb { ts: entry.ts, category: entry.area.clone(), message: redact::truncate(&entry.message, 200), data },
            );
        }
        let kept = if entry.crash {
            true
        } else if !config.enabled {
            false
        } else {
            match entry.level {
                Level::Error | Level::Warn => true,
                Level::Info => entry.key || config.level == Detail::Detailed,
                Level::Debug => config.level == Detail::Detailed,
            }
        };
        if !kept {
            return;
        }
        if entry.level == Level::Error && entry.breadcrumbs.is_empty() {
            let skip = inner.crumbs.len().saturating_sub(BREADCRUMBS_ATTACHED);
            entry.breadcrumbs = inner.crumbs.iter().skip(skip).cloned().collect();
        }

        // The folder is full: only errors, and crashes always.
        if inner.bytes >= SIZE_CAP && !entry.crash && (entry.level != Level::Error || inner.bytes >= SIZE_CAP + SIZE_CAP / 4) {
            inner.refused_full += 1;
            return;
        }

        if let Some(run_id) = entry.run_id.clone() {
            let run = inner.runs.entry(run_id.clone()).or_insert_with(|| RunCount { area: entry.area.clone(), ..Default::default() });
            if entry.event == "run.end" {
                let RunCount { area, dropped, .. } = inner.runs.remove(&run_id).unwrap_or_default();
                if dropped > 0 {
                    let mut marker = Entry::new(Level::Warn, &area, "run.entries_dropped", &format!("{dropped} entradas omitidas"));
                    marker.ts = entry.ts;
                    marker.run_id = Some(run_id);
                    marker.context.insert("count".into(), json!(dropped));
                    marker.key = true;
                    inner.out.push((marker, None));
                }
            } else if !entry.crash && entry.event != "run.start" {
                if run.kept >= RUN_CAP {
                    run.dropped += 1;
                    return;
                }
                run.kept += 1;
            }
        }

        if entry.crash || entry.is_run_marker() {
            inner.out.push((entry, None));
            return;
        }
        let fingerprint = entry.fingerprint();
        let last_ts = entry.last_ts.unwrap_or(entry.ts).max(entry.ts);
        if let Some(group) = inner.pending.get_mut(&fingerprint) {
            group.count += entry.weight.max(1);
            group.last_ts = group.last_ts.max(last_ts);
            add_sample(&mut group.entry, &entry);
            return;
        }
        add_sample_seed(&mut entry);
        let (ts, count) = (entry.ts, entry.weight.max(1));
        inner.pending.insert(
            fingerprint.clone(),
            Pending { entry, fingerprint, count, first_ts: ts, last_ts, due: now + DEDUP_WINDOW_MS },
        );
        if inner.out.len() + inner.pending.len() > EARLY_CAP * 2 {
            // Nobody is writing (no folder yet): keep the newest.
            let excess = inner.out.len().saturating_sub(EARLY_CAP);
            inner.out.drain(..excess);
        }
    }

    /// Emits the groups whose window closed and writes the batch.
    pub fn tick(&self, now: i64) {
        self.write_batch(now, false);
    }

    /// Emits everything, writes it and waits until it is on disk. Panics, exit, background.
    pub fn flush_sync(&self, now: i64) {
        self.write_batch(now, true);
        let mut sink = lock(&self.sink);
        if let Some(old) = sink.take() {
            // The writer only flushes when its guard is dropped; a new one takes its place.
            *sink = self.dir().and_then(|dir| open_sink(&dir).ok());
            drop(old.writer);
            drop(old.guard);
        }
    }

    /// From the panic hook: never waits for a lock this thread may already be holding.
    pub fn record_crash(&self, entry: Entry, now: i64) {
        let pushed = match self.inner.try_lock() {
            Ok(mut inner) => {
                inner.out.push((entry.clone(), None));
                true
            }
            Err(TryLockError::Poisoned(poisoned)) => {
                poisoned.into_inner().out.push((entry.clone(), None));
                true
            }
            Err(TryLockError::WouldBlock) => false,
        };
        if pushed && self.sink.try_lock().is_ok() {
            self.flush_sync(now);
            return;
        }
        let dir = match self.dir.try_lock() {
            Ok(dir) => dir.clone(),
            Err(_) => None,
        };
        if let (Some(dir), Ok(mut line)) = (dir, serde_json::to_vec(&self.line(&entry, None))) {
            line.push(b'\n');
            let _ = fs::OpenOptions::new().create(true).append(true).open(dir.join(CRASH_FILE)).and_then(|mut f| f.write_all(&line));
        }
    }

    /// Stops writing (exit). What was pending is written first.
    pub fn close(&self, now: i64) {
        self.write_batch(now, true);
        lock(&self.sink).take();
    }

    fn take_ready(&self, now: i64, all: bool) -> Vec<(Entry, Option<Group>)> {
        let mut inner = lock(&self.inner);
        let Inner { pending, buckets, out, refused_full, .. } = &mut *inner;
        let due: Vec<String> = pending.iter().filter(|(_, p)| all || p.due <= now).map(|(k, _)| k.clone()).collect();
        let mut ready = Vec::new();
        for key in due {
            let bucket = buckets.entry(key.clone()).or_insert(Bucket { tokens: BUCKET_CAPACITY, at: now });
            if !all && !bucket.take(now) {
                // Over the rate: keeps counting into the same entry until there is room.
                let next = bucket.next_at().max(now + 1);
                if let Some(p) = pending.get_mut(&key) {
                    p.due = next;
                }
                continue;
            }
            if let Some(p) = pending.remove(&key) {
                ready.push((p.first_ts, p));
            }
        }
        if buckets.len() > 4_096 {
            buckets.retain(|_, b| now - b.at < 10 * 60_000);
        }
        ready.sort_by_key(|(ts, _)| *ts);
        out.extend(ready.into_iter().map(|(_, p)| {
            let group = Group { fingerprint: p.fingerprint, count: p.count, first_ts: p.first_ts, last_ts: p.last_ts };
            (p.entry, Some(group))
        }));
        if *refused_full > 0 && (all || out.len() < 64) {
            let mut marker = Entry::new(Level::Warn, "app", "logs.size_cap", &format!("{refused_full} entradas omitidas: los registros llegaron a su tamaño máximo"));
            marker.ts = now;
            marker.context.insert("count".into(), json!(*refused_full));
            *refused_full = 0;
            out.push((marker, None));
        }
        if lock(&self.sink).is_none() && !all {
            return Vec::new(); // kept until the folder is known
        }
        std::mem::take(out)
    }

    fn write_batch(&self, now: i64, all: bool) {
        let ready = self.take_ready(now, all);
        if ready.is_empty() {
            return;
        }
        let mut buf = Vec::with_capacity(ready.len() * 256);
        for (entry, group) in &ready {
            if serde_json::to_writer(&mut buf, &self.line(entry, group.as_ref())).is_ok() {
                buf.push(b'\n');
            }
        }
        let written = buf.len() as u64;
        let mut sink = lock(&self.sink);
        let ok = match sink.as_mut() {
            Some(sink) => sink.writer.write_all(&buf).is_ok(),
            None => false,
        };
        drop(sink);
        if !ok {
            // Panic before `setup`, or the writer is gone: straight to the crash file if possible.
            if let Some(dir) = self.dir() {
                let _ = fs::OpenOptions::new().create(true).append(true).open(dir.join(CRASH_FILE)).and_then(|mut f| f.write_all(&buf));
            }
        }
        lock(&self.inner).bytes += written;
    }

    /// The JSON line of an entry.
    fn line(&self, entry: &Entry, group: Option<&Group>) -> Value {
        let mut line = Map::new();
        line.insert("ts".into(), json!(entry.ts));
        line.insert("level".into(), json!(entry.level.as_str()));
        line.insert("area".into(), json!(entry.area));
        line.insert("event".into(), json!(entry.event));
        line.insert("message".into(), json!(entry.message));
        if !entry.context.is_empty() {
            line.insert("context".into(), Value::Object(entry.context.clone()));
        }
        if let Some(error) = &entry.error {
            line.insert("error".into(), json!(error));
        }
        if let Some(run_id) = &entry.run_id {
            line.insert("runId".into(), json!(run_id));
        }
        if let Some(trace_id) = &entry.trace_id {
            line.insert("traceId".into(), json!(trace_id));
        }
        line.insert("fingerprint".into(), json!(group.map_or_else(|| entry.fingerprint(), |g| g.fingerprint.clone())));
        if let Some(g) = group.filter(|g| g.count > 1) {
            line.insert("count".into(), json!(g.count));
            line.insert("firstTs".into(), json!(g.first_ts));
            line.insert("lastTs".into(), json!(g.last_ts));
        }
        if !entry.breadcrumbs.is_empty() {
            line.insert("breadcrumbs".into(), json!(entry.breadcrumbs));
        }
        line.insert("origin".into(), json!(entry.origin));
        line.insert("appVersion".into(), json!(self.app_version));
        line.insert("sessionId".into(), json!(self.session_id));
        Value::Object(line)
    }

    /// Deletes files past the retention and, oldest first, beyond the size cap.
    pub fn prune(&self, now: i64) {
        let Some(dir) = self.dir() else { return };
        let retention = self.config().retention_days;
        let current = current_file_name(now);
        let left = prune_dir(&dir, now, retention, SIZE_CAP, &current);
        lock(&self.inner).bytes = left;
    }

    /// Deletes every log file. The settings stay.
    pub fn clear(&self, now: i64) -> std::io::Result<()> {
        {
            let mut inner = lock(&self.inner);
            inner.pending.clear();
            inner.out.clear();
            inner.runs.clear();
            inner.bytes = 0;
            inner.refused_full = 0;
        }
        let old = lock(&self.sink).take();
        drop(old);
        if let Some(dir) = self.dir() {
            for (path, _) in log_files(&dir) {
                fs::remove_file(path)?;
            }
            *lock(&self.sink) = Some(open_sink(&dir)?);
        }
        let _ = now;
        Ok(())
    }
}

fn push_crumb(crumbs: &mut VecDeque<Crumb>, crumb: Crumb) {
    if crumbs.len() >= BREADCRUMBS_KEPT {
        crumbs.pop_front();
    }
    crumbs.push_back(crumb);
}

/// The first entry of a group starts its `samples` with itself, when it is about one title.
fn add_sample_seed(entry: &mut Entry) {
    if entry.level > Level::Warn || entry.context.contains_key("samples") {
        return;
    }
    if let Some(sample) = sample_of(entry) {
        entry.context.insert("samples".into(), Value::Array(vec![sample]));
    }
}

fn sample_of(entry: &Entry) -> Option<Value> {
    let mut sample = Map::new();
    for key in ["media.id", "media.title", "item.url"] {
        if let Some(v) = entry.context.get(key) {
            sample.insert(key.into(), v.clone());
        }
    }
    (!sample.is_empty()).then_some(Value::Object(sample))
}

/// Grouped entries keep which titles they were about, up to [`MAX_SAMPLES`].
fn add_sample(group: &mut Entry, entry: &Entry) {
    let Some(sample) = sample_of(entry) else { return };
    if let Some(Value::Array(samples)) = group.context.get_mut("samples") {
        if samples.len() < MAX_SAMPLES && !samples.contains(&sample) {
            samples.push(sample);
        }
    }
}

// ---------------------------------------------------------------------------------------------
// Files

/// `kaniyomi.2026-12-20-14.ndjson` → start of that hour (UTC), in ms.
pub fn file_hour(name: &str) -> Option<i64> {
    let stamp = name.strip_prefix(FILE_PREFIX)?.strip_prefix('.')?.strip_suffix(FILE_SUFFIX)?.strip_suffix('.')?;
    let mut parts = stamp.split('-').map(|p| p.parse::<i64>().ok());
    let (y, m, d, h) = (parts.next()??, parts.next()??, parts.next()??, parts.next()??);
    if parts.next().is_some() || !(1..=12).contains(&m) || !(1..=31).contains(&d) || !(0..=23).contains(&h) {
        return None;
    }
    Some(days_from_civil(y, m, d) * DAY_MS + h * HOUR_MS)
}

/// Name of the file written at `now`.
pub fn current_file_name(now: i64) -> String {
    let (y, m, d) = civil_from_days(now.div_euclid(DAY_MS));
    let h = now.rem_euclid(DAY_MS) / HOUR_MS;
    format!("{FILE_PREFIX}.{y:04}-{m:02}-{d:02}-{h:02}.{FILE_SUFFIX}")
}

/// Howard Hinnant's `days_from_civil`.
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { yoe + era * 400 + 1 } else { yoe + era * 400 }, m, d)
}

/// Log files of the folder, oldest first, with their size.
pub fn log_files(dir: &Path) -> Vec<(PathBuf, u64)> {
    let Ok(read) = fs::read_dir(dir) else { return Vec::new() };
    let mut files: Vec<(PathBuf, u64)> = read
        .flatten()
        .filter(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            name == CRASH_FILE || file_hour(&name).is_some()
        })
        .filter_map(|e| Some((e.path(), e.metadata().ok()?.len())))
        .collect();
    // The crash file goes with the oldest: it is the first to go when space runs out.
    files.sort_by_key(|(p, _)| {
        let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        (file_hour(&name).unwrap_or(0), name)
    });
    files
}

/// Prunes `dir` and returns what is left, in bytes. `current` is never deleted.
pub fn prune_dir(dir: &Path, now: i64, retention_days: u8, cap: u64, current: &str) -> u64 {
    let oldest_kept = now - i64::from(retention_days.clamp(1, 2)) * DAY_MS;
    let mut files = log_files(dir);
    files.retain(|(path, _)| {
        let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let ended = match file_hour(&name) {
            Some(start) => start + HOUR_MS,
            None => modified_ms(path).unwrap_or(now),
        };
        if name != current && ended < oldest_kept {
            return fs::remove_file(path).is_err();
        }
        true
    });
    let mut total: u64 = files.iter().map(|(_, len)| len).sum();
    for (path, len) in &files {
        if total <= cap {
            break;
        }
        if path.file_name().is_some_and(|n| n.to_string_lossy() == current) {
            continue;
        }
        if fs::remove_file(path).is_ok() {
            total -= len;
        }
    }
    total
}

fn modified_ms(path: &Path) -> Option<i64> {
    let modified = fs::metadata(path).ok()?.modified().ok()?;
    Some(modified.duration_since(std::time::UNIX_EPOCH).ok()?.as_millis() as i64)
}

#[cfg(test)]
mod tests {
    use super::*;

    const T0: i64 = 1_798_000_000_000; // 2026-12-23

    fn entry(level: Level, event: &str, source: &str, message: &str, ts: i64) -> Entry {
        let mut e = Entry::new(level, "source", event, message);
        e.ts = ts;
        e.context.insert("source.id".into(), json!(source));
        e
    }

    fn lines(dir: &Path) -> Vec<Value> {
        log_files(dir)
            .into_iter()
            .flat_map(|(p, _)| fs::read_to_string(p).unwrap().lines().map(|l| serde_json::from_str(l).unwrap()).collect::<Vec<Value>>())
            .collect()
    }

    fn store(dir: &Path) -> Store {
        let s = Store::new("0.0.0-test", "sess1");
        s.attach(dir, T0).unwrap();
        s
    }

    #[test]
    fn file_names_round_trip_and_follow_the_utc_hour() {
        let name = current_file_name(T0);
        assert_eq!(file_hour(&name), Some(T0 - T0.rem_euclid(HOUR_MS)));
        assert_eq!(current_file_name(0), "kaniyomi.1970-01-01-00.ndjson");
        assert_eq!(file_hour("kaniyomi.2024-02-29-23.ndjson"), Some(days_from_civil(2024, 2, 29) * DAY_MS + 23 * HOUR_MS));
        for bad in ["kaniyomi.2024-13-01-00.ndjson", "other.2024-01-01-00.ndjson", "kaniyomi.ndjson", "config.json"] {
            assert_eq!(file_hour(bad), None, "{bad}");
        }
    }

    #[test]
    fn identical_errors_within_the_window_become_one_entry_with_a_count() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        for i in 0..1_000 {
            let mut e = entry(Level::Error, "source.details_failed", "dead-ext", &format!("HTTP 503 for https://a.com/manga/{i}"), T0 + i);
            e.context.insert("media.id".into(), json!(format!("m{i}")));
            s.record(e, T0 + i);
        }
        s.record(entry(Level::Error, "source.details_failed", "other-ext", "HTTP 503", T0 + 10), T0 + 10);
        s.tick(T0 + 1_000); // window still open
        s.flush_sync(T0 + DEDUP_WINDOW_MS + 2_000);
        let got = lines(dir.path());
        assert_eq!(got.len(), 2, "{got:#?}");
        let dead = got.iter().find(|l| l["context"]["source.id"] == "dead-ext").unwrap();
        assert_eq!(dead["count"], 1_000);
        assert_eq!(dead["firstTs"], T0);
        assert_eq!(dead["lastTs"], T0 + 999);
        assert_eq!(dead["context"]["samples"].as_array().unwrap().len(), MAX_SAMPLES);
        assert_eq!(dead["sessionId"], "sess1");
        assert_eq!(dead["appVersion"], "0.0.0-test");
        assert!(dead["fingerprint"].as_str().unwrap().len() == 16);
    }

    #[test]
    fn a_persistent_flood_is_rate_limited_per_fingerprint() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        // One identical error every 100 ms for 10 minutes.
        let mut t = T0;
        while t < T0 + 10 * 60_000 {
            s.record(entry(Level::Warn, "network.failed", "x", "connection reset", t), t);
            if t % 1_000 == 0 {
                s.tick(t);
            }
            t += 100;
        }
        s.flush_sync(t);
        let got = lines(dir.path());
        let total: u64 = got.iter().map(|l| l["count"].as_u64().unwrap_or(1)).sum();
        assert_eq!(total, 6_000, "every occurrence is counted");
        // 5 at once, then 5 a minute.
        assert!(got.len() <= 60, "{} entries", got.len());
    }

    #[test]
    fn a_run_is_capped_and_says_how_much_it_left_out() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        let run = |mut e: Entry| {
            e.run_id = Some("r1".into());
            e
        };
        s.record(run(Entry::new(Level::Info, "sync", "run.start", "start")), T0);
        for i in 0..(RUN_CAP + 250) {
            // All different, so nothing is grouped.
            let e = entry(Level::Warn, &format!("e{i}"), "s", "x", T0 + i as i64);
            s.record(run(e), T0 + i as i64);
        }
        s.record(run(Entry::new(Level::Info, "sync", "run.end", "end")), T0 + 6_000);
        s.flush_sync(T0 + 7_000);
        let got = lines(dir.path());
        let marker = got.iter().find(|l| l["event"] == "run.entries_dropped").unwrap();
        assert_eq!(marker["context"]["count"], 250);
        assert_eq!(marker["message"], "250 entradas omitidas");
        assert_eq!(got.iter().filter(|l| l["runId"] == "r1").count() as u64, RUN_CAP + 3);
    }

    #[test]
    fn levels_follow_the_settings_and_crashes_always_stay() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        s.record(entry(Level::Debug, "d", "s", "debug", T0), T0);
        s.record(entry(Level::Info, "i", "s", "plain info", T0), T0);
        let mut key = entry(Level::Info, "k", "s", "summary", T0);
        key.key = true;
        s.record(key, T0);
        s.set_config(Config { level: Detail::Detailed, ..Config::default() }).unwrap();
        s.record(entry(Level::Debug, "d2", "s", "debug detailed", T0), T0);
        s.set_config(Config { enabled: false, ..Config::default() }).unwrap();
        s.record(entry(Level::Error, "e", "s", "error while off", T0), T0);
        let mut crash = Entry::new(Level::Error, "app", "panic", "boom");
        crash.crash = true;
        s.record(crash, T0);
        s.flush_sync(T0 + 10_000);
        let events: Vec<String> = lines(dir.path()).iter().map(|l| l["event"].as_str().unwrap().to_owned()).collect();
        assert_eq!(events.len(), 3, "{events:?}");
        for e in ["k", "d2", "panic"] {
            assert!(events.contains(&e.to_owned()), "{events:?}");
        }
        // The settings survive a restart.
        let again = Store::new("v", "s2");
        again.attach(dir.path(), T0).unwrap();
        assert!(!again.config().enabled);
    }

    #[test]
    fn errors_carry_the_breadcrumbs_that_led_to_them() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        for i in 0..60 {
            s.record(entry(Level::Debug, "nav", "s", &format!("step {i}"), T0 + i), T0 + i);
        }
        s.record(entry(Level::Error, "boom", "s", "it broke", T0 + 100), T0 + 100);
        s.flush_sync(T0 + 10_000);
        let got = lines(dir.path());
        assert_eq!(got.len(), 1, "debug crumbs are not written at the Normal level");
        let crumbs = got[0]["breadcrumbs"].as_array().unwrap();
        assert_eq!(crumbs.len(), BREADCRUMBS_ATTACHED);
        assert_eq!(crumbs.last().unwrap()["message"], "step 59");
    }

    #[test]
    fn pruning_removes_old_files_then_the_oldest_beyond_the_cap() {
        let dir = tempfile::tempdir().unwrap();
        let now = T0 - T0.rem_euclid(HOUR_MS) + 30 * 60_000;
        let at = |hours_ago: i64| current_file_name(now - hours_ago * HOUR_MS);
        for (hours, size) in [(60, 10), (49, 10), (47, 400), (30, 300), (2, 200), (0, 100)] {
            fs::write(dir.path().join(at(hours)), vec![b'x'; size]).unwrap();
        }
        fs::write(dir.path().join("config.json"), b"{}").unwrap();
        // Two days: the 60 h and 49 h files go (the 49 h one ended 48 h ago).
        let left = prune_dir(dir.path(), now, 2, 10_000, &at(0));
        assert_eq!(left, 1_000);
        let names: Vec<String> = log_files(dir.path()).iter().map(|(p, _)| p.file_name().unwrap().to_string_lossy().into_owned()).collect();
        assert_eq!(names, vec![at(47), at(30), at(2), at(0)]);
        // Size cap: oldest first, never the current file.
        let left = prune_dir(dir.path(), now, 2, 350, &at(0));
        assert_eq!(left, 300);
        assert_eq!(log_files(dir.path()).len(), 2);
        let left = prune_dir(dir.path(), now, 2, 50, &at(0));
        assert_eq!(left, 100, "the current file stays");
        assert!(dir.path().join("config.json").exists());
        // One day.
        fs::write(dir.path().join(at(30)), b"x").unwrap();
        prune_dir(dir.path(), now, 1, 10_000, &at(0));
        assert!(!dir.path().join(at(30)).exists());
    }

    #[test]
    fn clear_removes_the_files_and_logging_goes_on() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        s.record(entry(Level::Error, "a", "s", "first", T0), T0);
        s.flush_sync(T0 + 10_000);
        assert_eq!(lines(dir.path()).len(), 1);
        s.clear(T0).unwrap();
        assert!(lines(dir.path()).is_empty());
        s.record(entry(Level::Error, "b", "s", "second", T0), T0);
        s.flush_sync(T0 + 10_000);
        assert_eq!(lines(dir.path()).len(), 1);
    }

    /// A sync of a huge broken library: the cost per entry has to stay invisible, even unoptimised.
    #[test]
    fn ten_thousand_entries_are_cheap_and_none_is_lost_count_of() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        let started = std::time::Instant::now();
        for i in 0..10_000 {
            let source = format!("source-{}", i % 200);
            s.record(entry(Level::Error, "sync.entry_failed", &source, &format!("HTTP 503 for https://a.com/{i}"), T0 + i / 10), T0 + i / 10);
        }
        let elapsed = started.elapsed();
        s.flush_sync(T0 + 1_000);
        let total: u64 = lines(dir.path()).iter().map(|l| l["count"].as_u64().unwrap_or(1)).sum();
        println!("10,000 entries in {elapsed:?}, {} lines", lines(dir.path()).len());
        assert_eq!(total, 10_000);
        assert!(lines(dir.path()).len() < 1_000);
        assert!(elapsed < std::time::Duration::from_secs(5), "{elapsed:?}");
    }

    #[test]
    fn cancellations_are_debug_only() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        let mut e = entry(Level::Error, "x", "s", "aborted", T0);
        e.error = Some(ErrorInfo { kind: "cancelled".into(), message: "aborted".into(), chain: vec![], stack: None });
        s.record(e, T0);
        s.flush_sync(T0 + 10_000);
        assert!(lines(dir.path()).is_empty());
    }
}
