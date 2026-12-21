//! The diagnostic log: entries in, grouped and rate-limited, out to NDJSON files.
//!
//! `record` only takes a short lock and pushes; it never touches the disk. A flusher thread calls
//! [`Store::tick`] every second, which takes the groups whose window closed and appends them to
//! `logs/kaniyomi.YYYY-MM-DD-HH[.part].ndjson`. [`Store::flush_sync`] writes everything at once, on
//! the calling thread: exit, panics and the app going to the background.
//!
//! The file is opened when there is something to write and forgotten after any error, so the log
//! recovers by itself from a full disk or a folder that was deleted. What could not be written
//! waits in memory, up to [`WAITING_CAP`] entries.
//!
//! Locks are always taken in this order: `writer`, then `inner`. Nothing does I/O holding `inner`.

use std::collections::{HashMap, VecDeque};
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock, TryLockError};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::redact::{self, MAX_CONTEXT_BYTES};

pub const FILE_PREFIX: &str = "kaniyomi";
pub const FILE_SUFFIX: &str = "ndjson";
/// Written by a panic that could not reach the normal writer.
pub const CRASH_FILE: &str = "kaniyomi.crash.ndjson";
const CONFIG_FILE: &str = "config.json";

/// All log files together, at most.
pub const SIZE_CAP: u64 = 20 * 1024 * 1024;
/// A file is closed at this size, so that the cap can drop the oldest entries little by little.
pub const PART_CAP: u64 = 2 * 1024 * 1024;
/// Identical entries within this window become one, with `count`.
pub const DEDUP_WINDOW_MS: i64 = 5_000;
/// Per group: this many entries at once, then one every `60 s / BUCKET_PER_MINUTE`.
const BUCKET_CAPACITY: f64 = 5.0;
const BUCKET_PER_MINUTE: f64 = 5.0;
/// Different entries of one sync, restore or migration, at most; then one «N entradas omitidas»
/// marker. Repeated occurrences of an entry that is already there always count.
pub const RUN_CAP: u64 = 5_000;
/// Entries of a run that carry their breadcrumbs, and their stack: after so many, they repeat.
const RUN_CRUMBS: u64 = 50;
const RUN_STACKS: u64 = 500;
pub const BREADCRUMBS_KEPT: usize = 50;
/// Breadcrumbs attached to an error.
pub const BREADCRUMBS_ATTACHED: usize = 20;
/// Entries waiting to be written (before `setup`, or with the disk full), at most.
const WAITING_CAP: usize = 5_000;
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

    /// The same for the same problem in any run or launch.
    pub fn fingerprint(&self) -> String {
        let kind = self.error.as_ref().map_or("", |e| e.kind.as_str());
        let message = self.error.as_ref().map_or(self.message.as_str(), |e| e.message.as_str());
        redact::fingerprint(&self.area, &self.event, kind, message, &self.context)
    }

    fn is_run_marker(&self) -> bool {
        self.event.starts_with("run.")
    }

    /// Only the user's own cancellations; an operation that says it failed did fail.
    fn is_cancellation(&self) -> bool {
        self.error.as_ref().is_some_and(|e| e.kind == "cancelled") && !self.event.ends_with(".failed") && !self.crash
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

/// What time it is: `wall` for people, `mono` for waiting. The clock of a phone can jump hours.
#[derive(Debug, Clone, Copy)]
pub struct Now {
    pub wall: i64,
    pub mono: i64,
}

impl Now {
    pub fn read() -> Self {
        static START: OnceLock<Instant> = OnceLock::new();
        Self { wall: crate::models::now_ms(), mono: START.get_or_init(Instant::now).elapsed().as_millis() as i64 }
    }
}

/// Both clocks at the same time: tests.
impl From<i64> for Now {
    fn from(ms: i64) -> Self {
        Self { wall: ms, mono: ms }
    }
}

/// An entry that is grouped with the ones like it until its window closes.
struct Pending {
    entry: Entry,
    group: Group,
    /// Monotonic.
    due: i64,
}

struct Bucket {
    tokens: f64,
    /// Monotonic.
    at: i64,
}

impl Bucket {
    fn new(now: i64) -> Self {
        Self { tokens: BUCKET_CAPACITY, at: now }
    }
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

type Ready = (Entry, Option<Group>);

#[derive(Default)]
struct Inner {
    /// By run and fingerprint, like `buckets`.
    pending: HashMap<String, Pending>,
    buckets: HashMap<String, Bucket>,
    runs: HashMap<String, RunCount>,
    crumbs: VecDeque<Crumb>,
    /// Ready to be written, in order.
    out: VecDeque<Ready>,
    /// Entries that did not fit in `out`, since the last marker.
    lost: u64,
}

impl Inner {
    /// Beyond the cap the oldest go, but never the markers of a run.
    fn trim(&mut self) -> u64 {
        let excess = self.out.len().saturating_sub(WAITING_CAP);
        if excess == 0 {
            return 0;
        }
        let mut left = excess;
        self.out.retain(|(entry, _)| {
            let goes = left > 0 && !entry.is_run_marker();
            left -= usize::from(goes);
            !goes
        });
        let gone = (excess - left) as u64;
        self.lost += gone;
        gone
    }
}

#[derive(Clone)]
struct Group {
    fingerprint: String,
    count: u64,
    first_ts: i64,
    last_ts: i64,
}

/// The file being written.
struct Open {
    file: File,
    path: PathBuf,
    hour: i64,
    /// Up to here the file is made of whole lines.
    len: u64,
}

impl Open {
    /// The last part of this hour, or the next one when it has no room for `more` bytes.
    fn new(dir: &Path, wall: i64, more: u64) -> std::io::Result<Self> {
        fs::create_dir_all(dir)?;
        let hour = wall.div_euclid(HOUR_MS);
        let last = log_files(dir)
            .into_iter()
            .filter_map(|(path, len)| Some((file_part(&file_name(&path))?, len)))
            .filter(|((start, _), _)| *start == hour * HOUR_MS)
            .max();
        let part = match last {
            Some(((_, part), len)) => part + u32::from(len > 0 && len + more > PART_CAP),
            None => 0,
        };
        let path = dir.join(part_name(wall, part));
        let mut file = OpenOptions::new().create(true).read(true).append(true).open(&path)?;
        let mut len = file.metadata()?.len();
        if len > 0 {
            // A line that a crash or a full disk left half written must not take the next one with it.
            let mut last = [0u8];
            file.seek(SeekFrom::End(-1))?;
            file.read_exact(&mut last)?;
            if last[0] != b'\n' {
                file.write_all(b"\n")?;
                len += 1;
            }
        }
        Ok(Self { file, path, hour, len })
    }

    fn append(&mut self, lines: &[u8]) -> std::io::Result<()> {
        if let Err(e) = self.file.write_all(lines) {
            // Back to the last whole line: these are written again later.
            let _ = self.file.set_len(self.len);
            return Err(e);
        }
        self.len += lines.len() as u64;
        Ok(())
    }
}

#[derive(Default)]
struct Writer {
    open: Option<Open>,
    /// Size of the log folder.
    bytes: u64,
    /// Exit: nothing is written any more.
    closed: bool,
}

impl Writer {
    /// Appends the lines, and says how many are on disk.
    fn write(&mut self, dir: &Path, lines: &[Vec<u8>], wall: i64) -> (usize, std::io::Result<()>) {
        let mut done = 0;
        while done < lines.len() {
            let first = lines[done].len() as u64;
            let usable = self.open.as_ref().is_some_and(|o| {
                o.hour == wall.div_euclid(HOUR_MS) && (o.len == 0 || o.len + first <= PART_CAP) && o.path.exists()
            });
            if !usable {
                self.open = None;
                match Open::new(dir, wall, first) {
                    Ok(open) => self.open = Some(open),
                    Err(e) => return (done, Err(e)),
                }
            }
            let Some(open) = self.open.as_mut() else { break };
            let mut chunk = lines[done].clone();
            let mut taken = 1;
            while let Some(line) = lines.get(done + taken).filter(|l| open.len + (chunk.len() + l.len()) as u64 <= PART_CAP) {
                chunk.extend_from_slice(line);
                taken += 1;
            }
            if let Err(e) = open.append(&chunk) {
                self.open = None;
                return (done, Err(e));
            }
            self.bytes += chunk.len() as u64;
            done += taken;
        }
        (done, Ok(()))
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// For the panic hook: the panicking thread may hold the lock itself, so it cannot wait for long.
fn lock_soon<T>(m: &Mutex<T>) -> Option<MutexGuard<'_, T>> {
    let deadline = Instant::now() + Duration::from_millis(150);
    loop {
        match m.try_lock() {
            Ok(guard) => return Some(guard),
            Err(TryLockError::Poisoned(poisoned)) => return Some(poisoned.into_inner()),
            Err(TryLockError::WouldBlock) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            Err(TryLockError::WouldBlock) => return None,
        }
    }
}

/// Whether the log reaches the disk.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Health {
    /// Why the last write failed; `None` once one works.
    pub error: Option<String>,
    /// Entries of this launch that could not be kept.
    pub lost: u64,
}

pub struct Store {
    pub session_id: String,
    pub app_version: String,
    config: Mutex<Config>,
    inner: Mutex<Inner>,
    writer: Mutex<Writer>,
    dir: Mutex<Option<PathBuf>>,
    health: Mutex<Health>,
}

impl Store {
    pub fn new(app_version: &str, session_id: &str) -> Self {
        Self {
            session_id: session_id.to_owned(),
            app_version: app_version.to_owned(),
            config: Mutex::new(Config::default()),
            inner: Mutex::new(Inner::default()),
            writer: Mutex::new(Writer::default()),
            dir: Mutex::new(None),
            health: Mutex::new(Health::default()),
        }
    }

    pub fn config(&self) -> Config {
        *lock(&self.config)
    }

    pub fn dir(&self) -> Option<PathBuf> {
        lock(&self.dir).clone()
    }

    pub fn health(&self) -> Health {
        lock(&self.health).clone()
    }

    /// Opens the log folder: reads the settings, prunes, and writes what was waiting. After an
    /// error it is tried again with every batch.
    pub fn attach(&self, dir: &Path, now: impl Into<Now>) -> std::io::Result<()> {
        let now = now.into();
        *lock(&self.dir) = Some(dir.to_owned());
        fs::create_dir_all(dir)?;
        if let Some(config) = fs::read(dir.join(CONFIG_FILE)).ok().and_then(|raw| serde_json::from_slice::<Config>(&raw).ok()) {
            *lock(&self.config) = config.normalized();
        }
        self.prune(now);
        self.tick(now);
        Ok(())
    }

    /// Saves the settings, then applies them: what the screen shows is what the next launch reads.
    pub fn set_config(&self, config: Config) -> std::io::Result<Config> {
        let config = config.normalized();
        if let Some(dir) = self.dir() {
            fs::create_dir_all(&dir)?;
            let temp = dir.join(format!("{CONFIG_FILE}.tmp"));
            fs::write(&temp, serde_json::to_vec(&config)?)?;
            if let Err(e) = fs::rename(&temp, dir.join(CONFIG_FILE)) {
                let _ = fs::remove_file(&temp);
                return Err(e);
            }
        }
        *lock(&self.config) = config;
        Ok(config)
    }

    /// The last breadcrumbs, oldest first. For the panic hook: none if the lock is taken.
    pub fn breadcrumbs(&self) -> Vec<Crumb> {
        lock_soon(&self.inner).map(|inner| inner.crumbs.iter().cloned().collect()).unwrap_or_default()
    }

    /// Takes an entry. Cheap and never blocks on I/O.
    pub fn record(&self, mut entry: Entry, now: impl Into<Now>) {
        let now = now.into();
        let config = self.config();
        // Run summaries are what the Normal level is for.
        entry.key |= entry.is_run_marker();
        if entry.is_cancellation() {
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
        if entry.is_run_marker() {
            if entry.event == "run.end" {
                if let Some(marker) = entry.run_id.as_ref().and_then(|id| dropped_marker(id, &inner.runs.remove(id)?, entry.ts)) {
                    inner.out.push_back((marker, None));
                }
            } else if let Some(run_id) = &entry.run_id {
                inner.runs.entry(run_id.clone()).or_insert_with(|| RunCount { area: entry.area.clone(), ..Default::default() });
            }
            inner.out.push_back((entry, None));
            self.trim(inner);
            return;
        }

        let fingerprint = entry.fingerprint();
        // The same problem in two runs is two entries: each run has to be complete by itself.
        let key = format!("{}|{fingerprint}", entry.run_id.as_deref().unwrap_or_default());
        let last_ts = entry.last_ts.unwrap_or(entry.ts).max(entry.ts);
        if let Some(pending) = inner.pending.get_mut(&key) {
            pending.group.count += entry.weight.max(1);
            pending.group.last_ts = pending.group.last_ts.max(last_ts);
            merge_samples(&mut pending.entry, &entry);
            return;
        }
        if entry.level == Level::Error && entry.breadcrumbs.is_empty() {
            let skip = inner.crumbs.len().saturating_sub(BREADCRUMBS_ATTACHED);
            entry.breadcrumbs = inner.crumbs.iter().skip(skip).cloned().collect();
        }
        if let Some(run_id) = entry.run_id.as_ref().filter(|_| !entry.crash) {
            let run = inner.runs.entry(run_id.clone()).or_insert_with(|| RunCount { area: entry.area.clone(), ..Default::default() });
            if run.kept >= RUN_CAP {
                run.dropped += entry.weight.max(1);
                return;
            }
            run.kept += 1;
            if run.kept > RUN_CRUMBS {
                entry.breadcrumbs.clear();
            }
            if let Some(error) = entry.error.as_mut().filter(|_| run.kept > RUN_STACKS) {
                error.stack = None;
            }
        }
        seed_samples(&mut entry);
        let group = Group { fingerprint, count: entry.weight.max(1), first_ts: entry.ts, last_ts };
        let mut due = now.mono + DEDUP_WINDOW_MS;
        if entry.crash {
            // The app may not live to close the window: written now, unless it keeps repeating.
            let bucket = inner.buckets.entry(key.clone()).or_insert_with(|| Bucket::new(now.mono));
            if bucket.take(now.mono) {
                inner.out.push_back((entry, Some(group)));
                self.trim(inner);
                return;
            }
            due = bucket.next_at();
        }
        inner.pending.insert(key, Pending { entry, group, due });
    }

    fn trim(&self, inner: &mut Inner) {
        let gone = inner.trim();
        if gone > 0 {
            if let Some(mut health) = lock_soon(&self.health) {
                health.lost += gone;
            }
        }
    }

    /// Writes the groups whose window closed.
    pub fn tick(&self, now: impl Into<Now>) {
        self.write_batch(&mut lock(&self.writer), now.into(), false);
    }

    /// Writes everything, on this thread: exit, background. What a killed process handed to the
    /// system is safe, so there is no `fsync`.
    pub fn flush_sync(&self, now: impl Into<Now>) {
        self.write_batch(&mut lock(&self.writer), now.into(), true);
    }

    /// From the panic hook: never waits for a lock this thread may already be holding.
    pub fn record_crash(&self, entry: Entry, now: impl Into<Now>) {
        let now = now.into();
        // Both or neither: an entry that stays in memory would be written twice.
        let free = lock_soon(&self.writer).filter(|_| lock_soon(&self.inner).is_some() && lock_soon(&self.config).is_some());
        if let Some(mut writer) = free {
            self.record(entry, now);
            // Not «everything»: a panic that repeats would close its own group each time.
            self.write_batch(&mut writer, now, false);
            return;
        }
        let dir = lock_soon(&self.dir).and_then(|dir| dir.clone());
        if let (Some(dir), Ok(mut line)) = (dir, serde_json::to_vec(&self.line(&entry, None))) {
            line.push(b'\n');
            let path = dir.join(CRASH_FILE);
            let small = fs::metadata(&path).map_or(true, |m| m.len() < PART_CAP);
            if small {
                let _ = OpenOptions::new().create(true).append(true).open(path).and_then(|mut f| f.write_all(&line));
            }
        }
    }

    /// Stops writing (exit). What was pending is written first.
    pub fn close(&self, now: impl Into<Now>) {
        let mut writer = lock(&self.writer);
        self.write_batch(&mut writer, now.into(), true);
        writer.open = None;
        writer.closed = true;
    }

    fn take_ready(&self, now: Now, all: bool) -> VecDeque<Ready> {
        let mut guard = lock(&self.inner);
        let inner = &mut *guard;
        let due: Vec<String> = inner.pending.iter().filter(|(_, p)| all || p.due <= now.mono).map(|(k, _)| k.clone()).collect();
        let mut ready = Vec::new();
        for key in due {
            let bucket = inner.buckets.entry(key.clone()).or_insert_with(|| Bucket::new(now.mono));
            if !all && !bucket.take(now.mono) {
                // Over the rate: keeps counting into the same entry until there is room.
                let next = bucket.next_at().max(now.mono + 1);
                if let Some(p) = inner.pending.get_mut(&key) {
                    p.due = next;
                }
                continue;
            }
            ready.extend(inner.pending.remove(&key));
        }
        if inner.buckets.len() > 4_096 {
            inner.buckets.retain(|_, b| now.mono - b.at < 10 * 60_000);
        }
        ready.sort_by_key(|p| p.group.first_ts);
        inner.out.extend(ready.into_iter().map(|p| (p.entry, Some(p.group))));
        std::mem::take(&mut inner.out)
    }

    fn write_batch(&self, writer: &mut Writer, now: Now, all: bool) {
        let mut ready = self.take_ready(now, all);
        if ready.is_empty() || writer.closed {
            return;
        }
        let Some(dir) = self.dir() else {
            self.put_back(ready); // until `attach`
            return;
        };
        // Told where they are missing: before what comes next.
        let lost = std::mem::take(&mut lock(&self.inner).lost);
        if lost > 0 {
            let mut marker = Entry::new(Level::Warn, "app", "logs.entries_lost", &format!("{lost} entradas perdidas: no se pudieron escribir a tiempo"));
            marker.ts = now.wall;
            marker.context.insert("count".into(), json!(lost));
            ready.push_front((marker, None));
        }
        let lines: Vec<Vec<u8>> = ready
            .iter()
            .map(|(entry, group)| {
                let mut line = serde_json::to_vec(&self.line(entry, group.as_ref())).unwrap_or_default();
                line.push(b'\n');
                line
            })
            .collect();
        let (done, result) = writer.write(&dir, &lines, now.wall);
        if let Err(e) = &result {
            if lost > 0 && done == 0 {
                ready.pop_front();
                lock(&self.inner).lost += lost;
            }
            ready.drain(..done.min(ready.len()));
            self.put_back(ready);
            lock(&self.health).error = Some(redact::redact_text(&e.to_string()));
        } else {
            lock(&self.health).error = None;
        }
        if writer.bytes > SIZE_CAP {
            self.prune_with(writer, now);
        }
    }

    /// Entries that could not be written go back to the front of the queue.
    fn put_back(&self, mut ready: VecDeque<Ready>) {
        let mut inner = lock(&self.inner);
        ready.append(&mut inner.out);
        inner.out = ready;
        self.trim(&mut inner);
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
    pub fn prune(&self, now: impl Into<Now>) {
        self.prune_with(&mut lock(&self.writer), now.into());
    }

    fn prune_with(&self, writer: &mut Writer, now: Now) {
        let Some(dir) = self.dir() else { return };
        let current = writer.open.as_ref().map(|o| file_name(&o.path)).unwrap_or_default();
        writer.bytes = prune_dir(&dir, now.wall, self.config().retention_days, SIZE_CAP, &current);
    }

    /// Deletes every log file and what was waiting. The settings stay, and logging goes on even if
    /// a file could not be deleted.
    pub fn clear(&self, _now: impl Into<Now>) -> std::io::Result<()> {
        let mut writer = lock(&self.writer);
        *lock(&self.inner) = Inner::default();
        *lock(&self.health) = Health::default();
        writer.open = None;
        let mut result = Ok(());
        if let Some(dir) = self.dir() {
            for (path, _) in log_files(&dir) {
                if let Err(e) = fs::remove_file(path) {
                    result = Err(e);
                }
            }
            writer.bytes = log_files(&dir).iter().map(|(_, len)| len).sum();
        }
        result
    }
}

/// «N entradas omitidas», when a run had more than [`RUN_CAP`].
fn dropped_marker(run_id: &str, run: &RunCount, ts: i64) -> Option<Entry> {
    (run.dropped > 0).then(|| {
        let mut marker = Entry::new(Level::Warn, &run.area, "run.entries_dropped", &format!("{} entradas omitidas", run.dropped));
        marker.ts = ts;
        marker.run_id = Some(run_id.to_owned());
        marker.context.insert("count".into(), json!(run.dropped));
        marker.key = true;
        marker
    })
}

fn push_crumb(crumbs: &mut VecDeque<Crumb>, crumb: Crumb) {
    if crumbs.len() >= BREADCRUMBS_KEPT {
        crumbs.pop_front();
    }
    crumbs.push_back(crumb);
}

/// The title or item an entry is about, with what was being done to it.
fn sample_of(entry: &Entry) -> Option<Value> {
    const SUBJECT: &[&str] = &["media.id", "media.title", "item.url", "item.name", "index"];
    if !SUBJECT.iter().any(|k| entry.context.contains_key(*k)) {
        return None;
    }
    let keep = SUBJECT.iter().chain(&["step", "reason"]);
    let sample: Map<String, Value> = keep.filter_map(|k| Some(((*k).to_owned(), entry.context.get(*k)?.clone()))).collect();
    redact::shorten_sample(sample)
}

/// The samples an entry came with, and then itself.
fn samples_of(entry: &Entry) -> Vec<Value> {
    let mut all = match entry.context.get("samples") {
        Some(Value::Array(samples)) => samples.clone(),
        _ => Vec::new(),
    };
    all.extend(sample_of(entry));
    all
}

/// The first entry of a group starts its `samples` with itself, when it is about one title.
fn seed_samples(entry: &mut Entry) {
    if entry.level <= Level::Warn {
        let own = samples_of(entry);
        add_samples(entry, own);
    }
}

/// Grouped entries keep which titles they were about, up to [`redact::max_samples`].
fn merge_samples(group: &mut Entry, entry: &Entry) {
    let full = matches!(group.context.get("samples"), Some(Value::Array(s)) if s.len() >= redact::max_samples(&group.area));
    if !full && group.level <= Level::Warn {
        add_samples(group, samples_of(entry));
    }
}

fn add_samples(entry: &mut Entry, more: Vec<Value>) {
    if more.is_empty() {
        return;
    }
    let mut samples = match entry.context.remove("samples") {
        Some(Value::Array(samples)) => samples,
        _ => Vec::new(),
    };
    let most = redact::max_samples(&entry.area);
    let size = |v: &Value| serde_json::to_string(v).map_or(0, |s| s.len());
    let mut bytes: usize = samples.iter().map(size).sum();
    for sample in more {
        let len = size(&sample);
        if samples.len() < most && !samples.contains(&sample) && (samples.is_empty() || bytes + len <= MAX_CONTEXT_BYTES) {
            bytes += len;
            samples.push(sample);
        }
    }
    entry.context.insert("samples".into(), Value::Array(samples));
}

// ---------------------------------------------------------------------------------------------
// Files

fn file_name(path: &Path) -> String {
    path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

/// `kaniyomi.2026-12-20-14.3.ndjson` → start of that hour (UTC) in ms, and its part.
pub fn file_part(name: &str) -> Option<(i64, u32)> {
    let stamp = name.strip_prefix(FILE_PREFIX)?.strip_prefix('.')?.strip_suffix(FILE_SUFFIX)?.strip_suffix('.')?;
    let (stamp, part) = match stamp.split_once('.') {
        Some((stamp, part)) => (stamp, part.parse().ok()?),
        None => (stamp, 0),
    };
    let mut parts = stamp.split('-').map(|p| p.parse::<i64>().ok());
    let (y, m, d, h) = (parts.next()??, parts.next()??, parts.next()??, parts.next()??);
    if parts.next().is_some() || !(1..=12).contains(&m) || !(1..=31).contains(&d) || !(0..=23).contains(&h) {
        return None;
    }
    Some((days_from_civil(y, m, d) * DAY_MS + h * HOUR_MS, part))
}

/// Name of a file written at `now`. The first part has no number.
fn part_name(now: i64, part: u32) -> String {
    let (y, m, d) = civil_from_days(now.div_euclid(DAY_MS));
    let h = now.rem_euclid(DAY_MS) / HOUR_MS;
    let part = if part == 0 { String::new() } else { format!(".{part}") };
    format!("{FILE_PREFIX}.{y:04}-{m:02}-{d:02}-{h:02}{part}.{FILE_SUFFIX}")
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
            name == CRASH_FILE || file_part(&name).is_some()
        })
        .filter_map(|e| Some((e.path(), e.metadata().ok()?.len())))
        .collect();
    // The crash file goes with the oldest: it is the first to go when space runs out.
    files.sort_by_cached_key(|(p, _)| file_part(&file_name(p)).unwrap_or((0, 0)));
    files
}

/// Prunes `dir` and returns what is left, in bytes. `current` is never deleted.
pub fn prune_dir(dir: &Path, now: i64, retention_days: u8, cap: u64, current: &str) -> u64 {
    let oldest_kept = now - i64::from(retention_days.clamp(1, 2)) * DAY_MS;
    let mut files = log_files(dir);
    files.retain(|(path, _)| {
        let name = file_name(path);
        let ended = match file_part(&name) {
            Some((start, _)) => start + HOUR_MS,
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
        if file_name(path) == current {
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
    use super::redact::MAX_SAMPLES;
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
            .flat_map(|(p, _)| fs::read_to_string(p).unwrap().lines().filter(|l| !l.is_empty()).map(|l| serde_json::from_str(l).unwrap()).collect::<Vec<Value>>())
            .collect()
    }

    fn store(dir: &Path) -> Store {
        let s = Store::new("0.0.0-test", "sess1");
        s.attach(dir, T0).unwrap();
        s
    }

    #[test]
    fn file_names_round_trip_and_follow_the_utc_hour() {
        let name = part_name(T0, 0);
        assert_eq!(file_part(&name), Some((T0 - T0.rem_euclid(HOUR_MS), 0)));
        assert_eq!(file_part(&part_name(T0, 12)), Some((T0 - T0.rem_euclid(HOUR_MS), 12)));
        assert_eq!(part_name(0, 0), "kaniyomi.1970-01-01-00.ndjson");
        assert_eq!(file_part("kaniyomi.2024-02-29-23.ndjson"), Some((days_from_civil(2024, 2, 29) * DAY_MS + 23 * HOUR_MS, 0)));
        for bad in ["kaniyomi.2024-13-01-00.ndjson", "other.2024-01-01-00.ndjson", "kaniyomi.ndjson", "kaniyomi.2024-01-01-00.x.ndjson", "config.json"] {
            assert_eq!(file_part(bad), None, "{bad}");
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
        let at = |hours_ago: i64| part_name(now - hours_ago * HOUR_MS, 0);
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

    fn all(dir: &Path, event: &str) -> Vec<Value> {
        lines(dir).into_iter().filter(|l| l["event"] == event).collect()
    }

    /// D1: failures of different steps, runs or reasons used to become one entry.
    #[test]
    fn unrelated_failures_with_the_same_text_stay_apart() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        for (i, (run, step, reason)) in
            [("r1", "details", ""), ("r1", "chapters", ""), ("r2", "details", ""), ("r1", "details", "empty"), ("r1", "details", "")].into_iter().enumerate()
        {
            let mut e = entry(Level::Error, "sync.entry_failed", "s", "HTTP 500", T0 + i as i64);
            e.run_id = Some(run.into());
            e.context.insert("step".into(), json!(step));
            if !reason.is_empty() {
                e.context.insert("reason".into(), json!(reason));
            }
            s.record(e, T0);
        }
        s.flush_sync(T0 + 10_000);
        let got = lines(dir.path());
        assert_eq!(got.len(), 4, "{got:#?}");
        // Between runs the problem keeps its fingerprint, so the summary can add them up.
        let of = |run: &str| got.iter().find(|l| l["runId"] == run && l["context"]["step"] == "details" && l["context"]["reason"].is_null()).unwrap()["fingerprint"].clone();
        assert_eq!(of("r1"), of("r2"));
    }

    /// D2: «aborted» in a text, or a `*.failed` event, is not a cancellation.
    #[test]
    fn a_failure_is_never_downgraded_to_a_cancellation() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        let mut e = entry(Level::Error, "restore.failed", "s", "Cancelado", T0);
        e.error = Some(ErrorInfo { kind: "cancelled".into(), message: "Cancelado".into(), chain: vec![], stack: None });
        s.record(e, T0);
        s.flush_sync(T0 + 10_000);
        assert_eq!(all(dir.path(), "restore.failed")[0]["level"], "error");
    }

    /// D3: samples that arrive with a grouped entry used to be lost, and so were step and reason.
    #[test]
    fn grouping_merges_the_samples_of_every_entry() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        for i in 0..6 {
            let mut e = entry(Level::Warn, "sync.entry_failed", "s", "HTTP 500", T0 + i);
            e.context.insert("media.title".into(), json!(format!("Title {i}")));
            e.context.insert("step".into(), json!("chapters"));
            e.context.insert("samples".into(), json!([{ "media.title": format!("Inner {i}"), "reason": "why" }, { "media.title": "Shared" }]));
            s.record(e, T0);
        }
        s.flush_sync(T0 + 10_000);
        let got = lines(dir.path());
        let samples = got[0]["context"]["samples"].as_array().unwrap().clone();
        assert_eq!(samples.len(), MAX_SAMPLES, "{samples:?}");
        assert!(samples.contains(&json!({ "media.title": "Inner 3", "reason": "why" })), "{samples:?}");
        assert!(samples.contains(&json!({ "media.title": "Title 2", "step": "chapters" })), "{samples:?}");
        assert_eq!(samples.iter().filter(|s| s["media.title"] == "Shared").count(), 1);
    }

    /// A restore names every title it left out, not only the first ten.
    #[test]
    fn a_restore_keeps_a_hundred_samples_within_the_size() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        for (event, titles, name) in [("restore.few", 24, "Dañada".to_owned()), ("restore.many", 300, "Dañada".to_owned()), ("restore.long", 100, "título larguísimo ".repeat(8))] {
            for i in 0..titles {
                let mut e = entry(Level::Warn, event, "s", "truncated", T0 + i);
                e.area = "restore".into();
                e.context.insert("media.title".into(), json!(format!("{i} {name}")));
                s.record(e, T0 + i);
            }
        }
        s.flush_sync(T0 + 10_000);
        let kept = |event: &str| all(dir.path(), event)[0]["context"]["samples"].clone();
        assert_eq!(kept("restore.few").as_array().unwrap().len(), 24);
        assert_eq!(kept("restore.many").as_array().unwrap().len(), 100);
        let long = kept("restore.long");
        assert!(long.as_array().unwrap().len() < 100 && long.to_string().len() < MAX_CONTEXT_BYTES + 512, "{}", long.to_string().len());
    }

    /// R2: with the folder full, the newest entries were refused, `run.end` too.
    #[test]
    fn a_full_folder_drops_the_oldest_and_keeps_the_end_of_a_run() {
        let dir = tempfile::tempdir().unwrap();
        for hours in 1..=4 {
            fs::write(dir.path().join(part_name(T0 - hours * HOUR_MS, 0)), vec![b'\n'; (SIZE_CAP / 4) as usize]).unwrap();
        }
        let s = store(dir.path());
        let filler = "relleno ".repeat(200);
        for i in 0..600 {
            s.record(entry(Level::Error, &format!("filler{i}"), "s", &filler, T0), T0);
        }
        s.flush_sync(T0);
        let mut end = Entry::new(Level::Info, "sync", "run.end", "Fin");
        end.run_id = Some("r".into());
        end.ts = T0;
        s.record(end, T0);
        s.record(entry(Level::Warn, "last", "s", "last one", T0), T0);
        s.flush_sync(T0 + 1);
        let total: u64 = log_files(dir.path()).iter().map(|(_, len)| len).sum();
        assert!(total <= SIZE_CAP, "{total}");
        let last = lines(dir.path());
        assert!(last.iter().any(|l| l["event"] == "run.end") && last.iter().any(|l| l["event"] == "last"));
        assert!(!dir.path().join(part_name(T0 - 4 * HOUR_MS, 0)).exists(), "the oldest goes first");
    }

    /// R3: one failed `attach` or `clear` stopped the log until the next launch.
    #[test]
    fn the_writer_comes_back_after_a_failure() {
        let dir = tempfile::tempdir().unwrap();
        let logs = dir.path().join("logs");
        fs::write(&logs, b"a file where the folder should be").unwrap();
        let s = Store::new("v", "s");
        assert!(s.attach(&logs, T0).is_err());
        s.record(entry(Level::Error, "early", "s", "x", T0), T0);
        s.flush_sync(T0 + 1);
        fs::remove_file(&logs).unwrap();
        s.record(entry(Level::Error, "later", "s", "y", T0), T0 + 2);
        s.flush_sync(T0 + 3);
        let events: Vec<Value> = lines(&logs).iter().map(|l| l["event"].clone()).collect();
        assert_eq!(events, ["early", "later"]);
    }

    /// M4: a panic that repeats is one problem, not thousands of lines.
    #[test]
    fn identical_panics_are_grouped() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        for i in 0..200 {
            let mut e = Entry::new(Level::Error, "app", "panic", "index out of bounds");
            e.ts = T0 + i;
            e.crash = true;
            s.record_crash(e, T0 + i);
        }
        s.flush_sync(T0 + 1_000);
        let got = all(dir.path(), "panic");
        assert!(got.len() <= 6, "{} lines", got.len());
        assert_eq!(got.iter().map(|l| l["count"].as_u64().unwrap_or(1)).sum::<u64>(), 200);
    }

    /// M5: a line cut by a crash or a full disk must not spoil the next one.
    #[test]
    fn a_half_written_line_does_not_spoil_the_next() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join(part_name(T0, 0)), b"{\"ts\":1,\"lev").unwrap();
        let s = store(dir.path());
        s.record(entry(Level::Error, "next", "s", "x", T0), T0);
        s.flush_sync(T0);
        let raw: String = log_files(dir.path()).iter().map(|(p, _)| fs::read_to_string(p).unwrap()).collect();
        assert!(raw.lines().any(|l| serde_json::from_str::<Value>(l).is_ok_and(|l| l["event"] == "next")), "{raw}");
    }

    /// M6: settings that could not be saved must not stay applied.
    #[test]
    fn settings_that_fail_to_save_are_not_applied() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        fs::create_dir_all(dir.path().join(CONFIG_FILE).join("x")).unwrap();
        assert!(s.set_config(Config { enabled: false, ..Config::default() }).is_err());
        assert!(s.config().enabled);
    }

    /// M2: a clock that jumps back used to leave the groups waiting for hours.
    #[test]
    fn windows_close_whatever_the_wall_clock_does() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        s.record(entry(Level::Error, "e", "s", "x", T0), Now { wall: T0, mono: 1_000 });
        s.tick(Now { wall: T0 - 5 * HOUR_MS, mono: 3_000 });
        assert!(lines(dir.path()).is_empty());
        s.tick(Now { wall: T0 - 5 * HOUR_MS, mono: 1_000 + DEDUP_WINDOW_MS });
        assert_eq!(lines(dir.path()).len(), 1);
    }

    /// M3: a panic inside the log itself must not freeze the app.
    #[test]
    fn a_panic_never_waits_for_its_own_locks() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        let crash = |event: &str| {
            let mut e = Entry::new(Level::Error, "app", event, "boom");
            e.crash = true;
            e
        };
        let started = Instant::now();
        let inner = lock(&s.inner);
        assert!(s.breadcrumbs().is_empty());
        s.record_crash(crash("panic"), T0);
        drop(inner);
        let writer = lock(&s.writer);
        s.record_crash(crash("panic"), T0);
        drop(writer);
        assert!(started.elapsed() < Duration::from_secs(2), "{:?}", started.elapsed());
        s.record_crash(crash("panic"), T0);
        assert_eq!(all(dir.path(), "panic").len(), 3);
    }

    /// M5: a folder that cannot be written shows, keeps what it can, and says what was lost.
    #[test]
    fn write_errors_show_and_what_waited_is_written_later() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        let blocked = dir.path().join(part_name(T0, 0));
        fs::create_dir_all(blocked.join("x")).unwrap();
        s.record(Entry { run_id: Some("r".into()), ..Entry::new(Level::Info, "sync", "run.start", "start") }, T0);
        for i in 0..WAITING_CAP + 9 {
            s.record(entry(Level::Error, &format!("e{i}"), "s", "x", T0 + i as i64), T0);
        }
        s.flush_sync(T0);
        let health = s.health();
        assert!(health.error.is_some());
        assert_eq!(health.lost, 10);
        fs::remove_dir_all(&blocked).unwrap();
        s.flush_sync(T0 + 1);
        assert_eq!(s.health(), Health { error: None, lost: 10 });
        assert_eq!(all(dir.path(), "logs.entries_lost")[0]["context"]["count"], 10);
        assert_eq!(all(dir.path(), "run.start").len(), 1);
        assert_eq!(lines(dir.path()).len(), WAITING_CAP + 1);
    }

    /// `/dev/full` answers «No space left on device» to every write.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_full_disk_is_reported_and_nothing_is_written_twice() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        let full = OpenOptions::new().append(true).open("/dev/full").unwrap();
        lock(&s.writer).open = Some(Open { file: full, path: "/dev/full".into(), hour: T0.div_euclid(HOUR_MS), len: 0 });
        s.record(entry(Level::Error, "e", "s", "x", T0), T0);
        s.flush_sync(T0);
        assert!(s.health().error.unwrap().to_lowercase().contains("no space"));
        s.flush_sync(T0);
        assert_eq!(lines(dir.path()).len(), 1);
        assert_eq!(s.health().error, None);
    }

    /// D1 with R2: thousands of titles, each failing in its own way, still fit.
    #[test]
    fn a_huge_library_of_different_failures_stays_within_the_caps() {
        let dir = tempfile::tempdir().unwrap();
        let s = store(dir.path());
        let run = |mut e: Entry| {
            e.run_id = Some("r1".into());
            e
        };
        s.record(run(Entry::new(Level::Info, "sync", "run.start", "start")), T0);
        for i in 0..8_000i64 {
            // Letters, because numbers are normalised away.
            let name: String = i.to_string().bytes().map(|b| (b - b'0' + b'g') as char).collect();
            let mut e = entry(Level::Error, "sync.entry_failed", &format!("source-{}", i % 300), &format!("Selector {name} not found in the page"), T0 + i);
            e.context.insert("media.title".into(), json!(format!("Título {i} {}", "largo ".repeat(10))));
            e.context.insert("item.url".into(), json!(format!("https://site-{}.com/manga/{i}/{}", i % 300, "slug-".repeat(10))));
            e.context.insert("step".into(), json!("chapters"));
            e.error = Some(ErrorInfo { kind: "parse.html".into(), message: e.message.clone(), chain: vec!["cause".into()], stack: Some("at line\n".repeat(400)) });
            s.record(run(e), T0 + i);
            if i % 1_000 == 0 {
                s.tick(T0 + i);
            }
        }
        s.record(run(Entry::new(Level::Info, "sync", "run.end", "end")), T0 + 9_000);
        s.flush_sync(T0 + 9_001);
        let total: u64 = log_files(dir.path()).iter().map(|(_, len)| len).sum();
        assert!(total < SIZE_CAP * 3 / 4, "{total} bytes");
        assert!(log_files(dir.path()).iter().all(|(_, len)| *len <= PART_CAP));
        let got = lines(dir.path());
        assert_eq!(got.iter().filter(|l| l["event"] == "sync.entry_failed").count() as u64, RUN_CAP);
        assert_eq!(all(dir.path(), "run.entries_dropped")[0]["context"]["count"], 8_000 - RUN_CAP);
        assert_eq!(all(dir.path(), "run.start").len() + all(dir.path(), "run.end").len(), 2);
    }
}
