//! Manages the persistent JavaScript extension host (`runtime/ext-host.ts`).
//!
//! * Spawns it with `bun` or `node` (+ the project's `tsx` loader in dev, or the bundled
//!   `runtime/dist/ext-host.mjs` in packaged builds), auto-detecting what is installed on
//!   Linux / Windows (PATH plus the usual install locations GUI apps don't inherit).
//! * Line-delimited JSON-RPC over stdin/stdout; requests are correlated by numeric id, so any
//!   number of commands can be in flight concurrently from any thread.
//! * Lazily (re)starts the process when it is missing or has died, with crash-loop protection.
//! * Shares the cooldowns of `host_guard.rs`, because extensions make their own requests: a
//!   `syncHostCooldowns` message goes first to every new process and again on each change. The host
//!   answers with `hostCooldown` / `hostCleared` events for what it finds out itself.
//! * Graceful shutdown on app exit: `shutdown` message → close stdin → wait → kill.

use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStderr, ChildStdin, Command};
use tokio::sync::{oneshot, Mutex};

use crate::host_guard::HostGuard;

pub type EventSink = Arc<dyn Fn(&str, Value) + Send + Sync>;

type Pending = Arc<StdMutex<HashMap<u64, oneshot::Sender<Result<Value, String>>>>>;

pub const DEFAULT_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Clone, PartialEq)]
pub struct LaunchSpec {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub runtime: &'static str,
    pub script: PathBuf,
}

struct Proc {
    stdin: Mutex<Option<ChildStdin>>,
    child: Arc<Mutex<Child>>,
    pending: Pending,
    alive: Arc<AtomicBool>,
    /// We asked it to end.
    stopping: Arc<AtomicBool>,
}

/// The last lines of its stderr, where it says why it ended.
const TAIL_LINES: usize = 20;
type Tail = Arc<StdMutex<VecDeque<String>>>;

impl Proc {
    fn fail_all(pending: &Pending, msg: &str) {
        let drained: Vec<_> = pending
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .drain()
            .collect();
        for (_, tx) in drained {
            let _ = tx.send(Err(msg.to_string()));
        }
    }
}

pub struct ExtHost {
    root: PathBuf,
    user_dir: StdMutex<PathBuf>,
    proc: Mutex<Option<Arc<Proc>>>,
    next_id: AtomicU64,
    restarts: StdMutex<Vec<Instant>>,
    shutting_down: AtomicBool,
    sink: Option<EventSink>,
    guard: OnceLock<Arc<HostGuard>>,
}

impl ExtHost {
    pub fn new(root: PathBuf, user_dir: PathBuf, sink: Option<EventSink>) -> Self {
        Self {
            root,
            user_dir: StdMutex::new(user_dir),
            proc: Mutex::new(None),
            next_id: AtomicU64::new(1),
            restarts: StdMutex::new(Vec::new()),
            shutting_down: AtomicBool::new(false),
            sink,
            guard: OnceLock::new(),
        }
    }

    /// Whose cooldowns the host has to respect. Only the first call counts.
    pub fn set_guard(&self, guard: Arc<HostGuard>) {
        let _ = self.guard.set(guard);
    }

    /// Tells a running host about the current cooldowns. One that starts later gets them anyway.
    pub async fn sync_host_cooldowns(&self) {
        let proc = self.proc.lock().await.clone();
        if let Some(proc) = proc.filter(|proc| proc.alive.load(Ordering::SeqCst)) {
            self.send_cooldowns(&proc).await;
        }
    }

    async fn send_cooldowns(&self, proc: &Proc) {
        let Some(guard) = self.guard.get() else { return };
        let mut stdin = proc.stdin.lock().await;
        let Some(stdin) = stdin.as_mut() else { return };
        // Read with the pipe taken, so the last message written is also the newest.
        let params = json!({ "cooldowns": guard.export(), "ownHosts": guard.own_hosts() });
        let line = format!("{}\n", json!({ "method": "syncHostCooldowns", "params": params }));
        if let Err(e) = async { stdin.write_all(line.as_bytes()).await?; stdin.flush().await }.await {
            log::warn!("[ext-host] did not accept the host cooldowns: {e}");
        }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn user_dir(&self) -> PathBuf {
        self.user_dir.lock().unwrap_or_else(|p| p.into_inner()).clone()
    }

    /// Updates the user extensions folder (live if the host is running).
    pub async fn set_user_dir(&self, dir: PathBuf) -> Result<(), String> {
        let changed = {
            let mut cur = self.user_dir.lock().unwrap_or_else(|p| p.into_inner());
            let changed = *cur != dir;
            *cur = dir.clone();
            changed
        };
        if changed && self.is_running().await {
            self.request(
                "configure",
                json!({ "userExtensionsDir": dir.to_string_lossy() }),
                Duration::from_secs(30),
            )
            .await?;
        }
        Ok(())
    }

    pub async fn is_running(&self) -> bool {
        self.proc
            .lock()
            .await
            .as_ref()
            .map(|p| p.alive.load(Ordering::SeqCst))
            .unwrap_or(false)
    }

    /// Sends one request and awaits its response.
    pub async fn request(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        // Not the parameters: they carry what the user searches, and logins.
        log::debug!("[ext-host] -> {method} {}", params.get("sourceId").and_then(Value::as_str).unwrap_or_default());
        let mut last_err = String::new();
        // One transparent retry if the process died between spawn and write.
        for attempt in 0..2 {
            let proc = self.ensure_started().await?;
            let id = self.next_id.fetch_add(1, Ordering::SeqCst);
            let (tx, rx) = oneshot::channel();
            proc.pending
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .insert(id, tx);
            let mut line = serde_json::to_string(&json!({ "id": id, "method": method, "params": params }))
                .map_err(|e| format!("Cannot encode request: {e}"))?;
            line.push('\n');

            let write_result = {
                let mut guard = proc.stdin.lock().await;
                match guard.as_mut() {
                    Some(stdin) => match stdin.write_all(line.as_bytes()).await {
                        Ok(()) => stdin.flush().await,
                        Err(e) => Err(e),
                    },
                    None => Err(std::io::Error::new(std::io::ErrorKind::BrokenPipe, "stdin closed")),
                }
            };
            if let Err(e) = write_result {
                proc.pending.lock().unwrap_or_else(|p| p.into_inner()).remove(&id);
                proc.alive.store(false, Ordering::SeqCst);
                last_err = format!("Extension host is not accepting requests: {e}");
                if attempt == 0 {
                    continue;
                }
                return Err(last_err);
            }

            return match tokio::time::timeout(timeout, rx).await {
                Ok(Ok(result)) => result,
                Ok(Err(_)) => Err("Extension host exited before answering".into()),
                Err(_) => {
                    proc.pending.lock().unwrap_or_else(|p| p.into_inner()).remove(&id);
                    Err(format!(
                        "Extension host timed out after {}s running {method}",
                        timeout.as_secs()
                    ))
                }
            };
        }
        Err(last_err)
    }

    async fn ensure_started(&self) -> Result<Arc<Proc>, String> {
        if self.shutting_down.load(Ordering::SeqCst) {
            return Err("Application is shutting down".into());
        }
        let mut guard = self.proc.lock().await;
        if let Some(p) = guard.as_ref() {
            if p.alive.load(Ordering::SeqCst) {
                return Ok(p.clone());
            }
            // Reap the dead child.
            let _ = p.child.lock().await.start_kill();
        }
        {
            let mut r = self.restarts.lock().unwrap_or_else(|p| p.into_inner());
            r.retain(|t| t.elapsed() < Duration::from_secs(60));
            if r.len() >= 5 {
                return Err("The extension host keeps crashing (5 restarts in 60s). Check the logs, then use “Reload extensions”.".into());
            }
            r.push(Instant::now());
        }
        let spec = resolve_launch(&self.root)?;
        let proc = Arc::new(self.spawn(&spec)?);
        self.send_cooldowns(&proc).await;
        *guard = Some(proc.clone());
        Ok(proc)
    }

    fn spawn(&self, spec: &LaunchSpec) -> Result<Proc, String> {
        let user_dir = self.user_dir();
        let mut cmd = Command::new(&spec.program);
        cmd.args(&spec.args)
            .arg("--root")
            .arg(&self.root)
            .arg("--user-dir")
            .arg(&user_dir)
            .current_dir(&self.root)
            .env("KANIYOMI_ROOT", &self.root)
            .env("KANIYOMI_USER_EXTENSIONS_DIR", &user_dir)
            .env("NODE_NO_WARNINGS", "1")
            .env("FORCE_COLOR", "0")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = cmd.spawn().map_err(|e| {
            format!(
                "Cannot start the extension host ({} {}): {e}",
                spec.program.display(),
                spec.args.join(" ")
            )
        })?;
        log::info!(
            "[ext-host] started {} via {} (pid {:?})",
            spec.script.display(),
            spec.runtime,
            child.id()
        );

        let stdin = child.stdin.take();
        let stdout = child.stdout.take().ok_or("extension host has no stdout")?;
        let stderr = child.stderr.take();
        let pending: Pending = Arc::new(StdMutex::new(HashMap::new()));
        let alive = Arc::new(AtomicBool::new(true));
        let stopping = Arc::new(AtomicBool::new(false));
        let child = Arc::new(Mutex::new(child));
        let tail: Tail = Default::default();

        // stderr → log
        let errors = stderr.map(|stderr| tokio::spawn(log_stderr(stderr, tail.clone())));
        // stdout → responses & events
        {
            let (pending, alive, stopping, child) = (pending.clone(), alive.clone(), stopping.clone(), child.clone());
            let (runtime, started) = (spec.runtime, Instant::now());
            let sink = self.sink.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stdout).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    dispatch_line(&line, &pending, sink.as_ref());
                }
                alive.store(false, Ordering::SeqCst);
                let waiting = pending.lock().unwrap_or_else(|p| p.into_inner()).len();
                Proc::fail_all(&pending, "Extension host exited unexpectedly");
                let status = exit_status(&child).await;
                if stopping.load(Ordering::SeqCst) {
                    log::info!("[ext-host] stopped ({status})");
                    return;
                }
                // What it wrote before ending may still be on its way.
                if let Some(errors) = errors {
                    let _ = tokio::time::timeout(Duration::from_millis(500), errors).await;
                }
                let tail = Vec::from(std::mem::take(&mut *tail.lock().unwrap_or_else(|p| p.into_inner()))).join("\n");
                tracing::error!(
                    area = "extension",
                    event = "extension.host_exited",
                    error = %format!("Extension host exited: {status}"),
                    error.stack = %tail,
                    stats = %json!({ "runtime": runtime, "uptimeMs": started.elapsed().as_millis() as u64, "requestsLost": waiting }),
                    "El proceso de las extensiones se cerró solo ({status})"
                );
            });
        }

        Ok(Proc {
            stdin: Mutex::new(stdin),
            child,
            pending,
            alive,
            stopping,
        })
    }

    /// Stops the current process (if any); the next request starts a fresh one.
    pub async fn restart(&self) {
        let old = self.proc.lock().await.take();
        if let Some(p) = old {
            stop_proc(&p).await;
        }
        self.restarts.lock().unwrap_or_else(|p| p.into_inner()).clear();
    }

    /// Graceful shutdown: ask the host to exit, close stdin, wait briefly, then kill.
    pub async fn shutdown(&self) {
        self.shutting_down.store(true, Ordering::SeqCst);
        let old = self.proc.lock().await.take();
        if let Some(p) = old {
            stop_proc(&p).await;
        }
    }
}

async fn log_stderr(stderr: ChildStderr, tail: Tail) {
    let mut lines = BufReader::new(stderr).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        // The host writes everything to stderr: only what reads like a failure is a warning.
        let lower = line.to_ascii_lowercase();
        let failure = ["failed", "uncaught", "unhandled", "error", "unavailable", "malformed", "cannot"];
        if line.starts_with("[ext-host]") && failure.iter().any(|word| lower.contains(word)) {
            log::warn!("{line}");
        } else {
            log::info!("{line}");
        }
        let mut tail = tail.lock().unwrap_or_else(|p| p.into_inner());
        if tail.len() == TAIL_LINES {
            tail.pop_front();
        }
        tail.push_back(truncate(&line, 300));
    }
}

/// How the process ended. It closed its output, so it has ended or is about to; the lock is never
/// held for long, because whoever starts the next one needs it.
async fn exit_status(child: &Mutex<Child>) -> String {
    for _ in 0..20 {
        match child.lock().await.try_wait() {
            Ok(Some(status)) => return status.to_string(),
            Ok(None) => {}
            Err(e) => return e.to_string(),
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    "sigue abierto, pero cerró su salida".into()
}

async fn stop_proc(p: &Proc) {
    p.stopping.store(true, Ordering::SeqCst);
    {
        let mut stdin = p.stdin.lock().await;
        if let Some(s) = stdin.as_mut() {
            let _ = s.write_all(b"{\"method\":\"shutdown\"}\n").await;
            let _ = s.flush().await;
        }
        *stdin = None; // EOF → the host exits even if it missed the message
    }
    let mut child = p.child.lock().await;
    match tokio::time::timeout(Duration::from_millis(1500), child.wait()).await {
        Ok(_) => {}
        Err(_) => {
            let _ = child.start_kill();
            let _ = tokio::time::timeout(Duration::from_millis(500), child.wait()).await;
        }
    }
    p.alive.store(false, Ordering::SeqCst);
    Proc::fail_all(&p.pending, "Extension host was stopped");
}

fn truncate(s: &str, max_chars: usize) -> String {
    match s.char_indices().nth(max_chars) {
        Some((i, _)) => format!("{}…", &s[..i]),
        None => s.to_string(),
    }
}

fn dispatch_line(line: &str, pending: &Pending, sink: Option<&EventSink>) {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return;
    }
    let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
        log::info!("[ext-host stdout] {trimmed}");
        return;
    };
    if let Some(id) = msg.get("id").and_then(Value::as_u64) {
        let tx = pending.lock().unwrap_or_else(|p| p.into_inner()).remove(&id);
        if let Some(tx) = tx {
            let result = match msg.get("error") {
                Some(err) if !err.is_null() => Err(err
                    .get("message")
                    .and_then(Value::as_str)
                    .map(String::from)
                    .unwrap_or_else(|| err.to_string())),
                _ => Ok(msg.get("result").cloned().unwrap_or(Value::Null)),
            };
            let _ = tx.send(result);
        }
        return;
    }
    if let Some(event) = msg.get("event").and_then(Value::as_str) {
        if let Some(sink) = sink {
            sink(event, msg.clone());
        }
    }
}

// ----------------------------------------------------------------------------- runtime discovery

fn exe_names(base: &str) -> Vec<String> {
    if cfg!(windows) {
        vec![format!("{base}.exe"), format!("{base}.cmd"), format!("{base}.bat")]
    } else {
        vec![base.to_string()]
    }
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
}

/// Finds an executable in PATH, then in well-known install locations (desktop launchers often
/// start GUI apps with a minimal PATH that misses ~/.bun/bin, nvm, volta, …).
pub fn find_executable(base: &str) -> Option<PathBuf> {
    let names = exe_names(base);
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            for n in &names {
                let p = dir.join(n);
                if p.is_file() {
                    return Some(p);
                }
            }
        }
    }
    let mut extra: Vec<PathBuf> = Vec::new();
    if let Some(home) = home_dir() {
        extra.push(home.join(".bun").join("bin"));
        extra.push(home.join(".volta").join("bin"));
        extra.push(home.join(".local").join("bin"));
        extra.push(home.join(".local").join("share").join("pnpm"));
        extra.push(home.join(".asdf").join("shims"));
        extra.push(home.join(".local").join("share").join("mise").join("shims"));
        extra.push(home.join("scoop").join("shims"));
        // nvm: newest installed version first
        if let Ok(rd) = std::fs::read_dir(home.join(".nvm").join("versions").join("node")) {
            let mut versions: Vec<PathBuf> = rd.flatten().map(|e| e.path().join("bin")).collect();
            versions.sort();
            versions.reverse();
            extra.extend(versions);
        }
    }
    if cfg!(windows) {
        for var in ["ProgramFiles", "ProgramFiles(x86)"] {
            if let Some(pf) = std::env::var_os(var) {
                extra.push(PathBuf::from(pf).join("nodejs"));
            }
        }
        if let Some(appdata) = std::env::var_os("APPDATA") {
            extra.push(PathBuf::from(appdata).join("npm"));
        }
        if let Some(local) = std::env::var_os("LOCALAPPDATA") {
            extra.push(PathBuf::from(local).join("Programs").join("nodejs"));
        }
    } else {
        extra.push(PathBuf::from("/usr/local/bin"));
        extra.push(PathBuf::from("/usr/bin"));
        extra.push(PathBuf::from("/opt/homebrew/bin"));
    }
    for dir in extra {
        for n in &names {
            let p = dir.join(n);
            if p.is_file() {
                return Some(p);
            }
        }
    }
    None
}

fn file_url(p: &Path) -> String {
    url::Url::from_file_path(p)
        .map(|u| u.to_string())
        .unwrap_or_else(|_| p.to_string_lossy().into_owned())
}

/// Picks the JS runtime + script. Order:
///  1. `KANIYOMI_JS_RUNTIME` (path to bun or node) if set;
///  2. source mode (`runtime/ext-host.ts`, needs `node_modules` next to it — i.e. dev):
///     bun → node + local tsx loader → tsx in PATH;
///  3. bundled mode (`runtime/dist/ext-host.mjs`, packaged builds): bun → node.
pub fn resolve_launch(root: &Path) -> Result<LaunchSpec, String> {
    let ts = root.join("runtime").join("ext-host.ts");
    let bundled = root.join("runtime").join("dist").join("ext-host.mjs");
    let tsx_loader = root.join("node_modules").join("tsx").join("dist").join("loader.mjs");
    let source_mode = ts.is_file() && root.join("node_modules").is_dir();

    let forced = std::env::var_os("KANIYOMI_JS_RUNTIME").map(PathBuf::from);
    let bundled_node = exe_names("node")
        .into_iter()
        .map(|n| root.join("runtime").join("bin").join(n))
        .find(|p| p.is_file());
    let (bun, node) = match &forced {
        Some(p) => {
            let name = p.file_name().map(|n| n.to_string_lossy().to_lowercase()).unwrap_or_default();
            if name.contains("bun") {
                (Some(p.clone()), None)
            } else {
                (None, Some(p.clone()))
            }
        }
        None => (find_executable("bun"), find_executable("node").or_else(|| bundled_node.clone())),
    };

    let bun_spec = |program: PathBuf, script: &Path| LaunchSpec {
        program,
        args: vec!["--no-install".into(), script.to_string_lossy().into_owned()],
        runtime: "bun",
        script: script.to_path_buf(),
    };

    if source_mode {
        if let Some(b) = bun.clone() {
            return Ok(bun_spec(b, &ts));
        }
        if let Some(n) = node.clone() {
            if tsx_loader.is_file() {
                return Ok(LaunchSpec {
                    program: n,
                    args: vec![
                        "--import".into(),
                        file_url(&tsx_loader),
                        ts.to_string_lossy().into_owned(),
                    ],
                    runtime: "node+tsx",
                    script: ts.clone(),
                });
            }
        }
        if forced.is_none() {
            if let Some(tsx) = find_executable("tsx") {
                return Ok(LaunchSpec {
                    program: tsx,
                    args: vec![ts.to_string_lossy().into_owned()],
                    runtime: "tsx",
                    script: ts.clone(),
                });
            }
        }
    }
    if bundled.is_file() {
        if let Some(b) = bun {
            return Ok(bun_spec(b, &bundled));
        }
        if let Some(n) = node {
            return Ok(LaunchSpec {
                program: n,
                args: vec![bundled.to_string_lossy().into_owned()],
                runtime: "node",
                script: bundled.clone(),
            });
        }
    }
    if !ts.is_file() && !bundled.is_file() {
        return Err(format!(
            "Extension host script not found under {} (expected runtime/ext-host.ts or runtime/dist/ext-host.mjs)",
            root.display()
        ));
    }
    Err("No JavaScript runtime found for extensions. Install Bun (https://bun.sh) or Node.js 22+ (https://nodejs.org) and restart Kaniyomi.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project_root() -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR")).parent().unwrap().to_path_buf()
    }

    #[test]
    fn dispatches_responses_and_events() {
        let pending: Pending = Arc::new(StdMutex::new(HashMap::new()));
        let (tx1, mut rx1) = oneshot::channel();
        let (tx2, mut rx2) = oneshot::channel();
        pending.lock().unwrap().insert(1, tx1);
        pending.lock().unwrap().insert(2, tx2);
        let events = Arc::new(StdMutex::new(Vec::<String>::new()));
        let ev = events.clone();
        let sink: EventSink = Arc::new(move |name, _| ev.lock().unwrap().push(name.to_string()));
        dispatch_line(r#"{"id":2,"error":{"message":"boom"}}"#, &pending, Some(&sink));
        dispatch_line(r#"{"id":1,"result":{"ok":true}}"#, &pending, Some(&sink));
        dispatch_line(r#"{"event":"extensionsChanged"}"#, &pending, Some(&sink));
        dispatch_line("not json", &pending, Some(&sink));
        assert_eq!(rx1.try_recv().unwrap().unwrap(), json!({ "ok": true }));
        assert_eq!(rx2.try_recv().unwrap().unwrap_err(), "boom");
        assert_eq!(events.lock().unwrap().as_slice(), ["extensionsChanged"]);
        assert!(pending.lock().unwrap().is_empty());
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_host_that_ends_alone_says_how_and_its_last_words() {
        let _log = crate::diagnostics::capture::start();
        let dir = tempfile::tempdir().unwrap();
        let host = ExtHost::new(dir.path().into(), dir.path().into(), None);
        let spec = |script: &str| LaunchSpec { program: "/bin/sh".into(), args: vec!["-c".into(), script.into()], runtime: "sh", script: "x".into() };
        let ended = |n: usize| async move {
            for _ in 0..100 {
                if crate::diagnostics::capture::of("extension.host_exited").len() >= n {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            crate::diagnostics::capture::of("extension.host_exited")
        };

        let proc = Arc::new(host.spawn(&spec("read line; for i in $(seq 30); do echo \"line $i\" >&2; done; echo 'token=abcdef123456 FATAL ERROR: heap out of memory' >&2; exit 134")).unwrap());
        *host.proc.lock().await = Some(proc);
        let error = host.request("search", json!({ "sourceId": "echo", "query": "búsqueda privada" }), Duration::from_secs(5)).await.unwrap_err();
        assert!(error.contains("exited"), "{error}");
        let got = ended(1).await;
        let entry = &got[0];
        assert_eq!((entry.level, entry.area.as_str()), (crate::diagnostics::store::Level::Error, "extension"));
        let error = entry.error.as_ref().unwrap();
        assert_eq!((error.kind.as_str(), error.message.as_str()), ("extension.crash", "Extension host exited: exit status: 134"));
        let stack = error.stack.as_deref().unwrap();
        assert_eq!(stack.lines().count(), TAIL_LINES);
        assert!(stack.starts_with("line 12\n") && stack.contains("heap out of memory") && !stack.contains("abcdef123456"), "{stack}");
        assert_eq!(entry.context["stats"]["requestsLost"], 1);
        // L4: what the user searched is nowhere.
        assert!(!format!("{:?}", crate::diagnostics::capture::all()).contains("privada"));

        // One that we stop is not a failure.
        *host.proc.lock().await = Some(Arc::new(host.spawn(&spec("read line; exit 0")).unwrap()));
        host.shutdown().await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(ended(1).await.len(), 1);
    }

    #[test]
    fn resolves_a_runtime_for_the_dev_tree() {
        let root = project_root();
        match resolve_launch(&root) {
            Ok(spec) => {
                assert!(spec.program.is_file());
                assert!(spec.script.ends_with("ext-host.ts") || spec.script.ends_with("ext-host.mjs"));
            }
            Err(e) => eprintln!("no JS runtime on this machine: {e}"),
        }
        assert!(resolve_launch(Path::new("/definitely/not/here")).is_err());
    }

    /// Spawns the real host (bun or node+tsx), scaffolds + hot-loads a user extension, runs it,
    /// checks concurrent request correlation, crash recovery and graceful shutdown.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn real_extension_host_roundtrip() {
        let root = project_root();
        if resolve_launch(&root).is_err() {
            eprintln!("skipping: no bun/node available");
            return;
        }
        let user_dir = tempfile::tempdir().unwrap();
        let events = Arc::new(StdMutex::new(Vec::<String>::new()));
        let ev = events.clone();
        let host = ExtHost::new(
            root,
            user_dir.path().to_path_buf(),
            Some(Arc::new(move |name, _| ev.lock().unwrap().push(name.to_string()))),
        );
        let t = Duration::from_secs(60);
        let guard = HostGuard::new(None);
        let paused = "[cooldown host=paused.test until=99999999999999 reason=challenge] Pausa";
        guard.import(crate::host_guard::Cooldown::parse(paused).unwrap());
        host.set_guard(guard.clone());

        let ping = host.request("ping", json!({}), t).await.unwrap();
        assert_eq!(ping["ok"], true);

        let list = host.request("listExtensions", json!({}), t).await.unwrap();
        let list = list.as_array().unwrap();
        eprintln!("built-in extensions: {}", list.len());
        for meta in list {
            assert!(meta["id"].is_string() && meta["name"].is_string());
            assert!(meta["type"] == "manga" || meta["type"] == "anime");
            assert_eq!(meta["isBuiltIn"], true);
        }

        // Scaffold → the new file is loaded through the virtual SDK module.
        let scaffold = host
            .request(
                "scaffoldExtension",
                json!({ "input": { "name": "Prueba Rust", "id": "prueba-rust-es", "type": "anime", "lang": "es", "baseUrl": "https://example.com" } }),
                t,
            )
            .await
            .unwrap();
        assert_eq!(scaffold["extension"]["id"], "prueba-rust-es");
        assert_eq!(scaffold["extension"]["type"], "anime");
        let file = PathBuf::from(scaffold["filePath"].as_str().unwrap());
        assert!(file.is_file());
        let code = host
            .request("getExtensionSourceCode", json!({ "id": "prueba-rust-es" }), t)
            .await
            .unwrap();
        assert!(code["code"].as_str().unwrap().contains("@kaniyomi/extension-sdk"));

        // A hand-written user extension + concurrent calls correlated by id.
        std::fs::write(
            user_dir.path().join("echo.mjs"),
            r#"export default (sdk) => new (class extends sdk.KaniyomiMangaSource {
  id = 'echo'; name = 'Echo'; lang = 'en'; version = '1'; baseUrl = 'https://echo.example';
  async getPopular(page) { await new Promise(r => setTimeout(r, 50 * (5 - page))); return { items: [{ page, url: '/m/' + page }], hasNextPage: page < 5 }; }
  async getLatest() { return { items: [], hasNextPage: false }; }
  async search(q, page) { return { items: [{ q, page }], hasNextPage: false }; }
  async getDetails(u) { await this.fetchText(u); return { url: u }; }
  async getChaptersOrEpisodes(u) { return [{ url: u + '/c1' }]; }
  async getPageList(u) { throw new Error('no pages for ' + u); }
})();
"#,
        )
        .unwrap();
        let reloaded = host.request("reloadExtensions", json!({}), t).await.unwrap();
        assert!(reloaded.as_array().unwrap().iter().any(|m| m["id"] == "echo"));
        let futs: Vec<_> = (1..=4)
            .map(|p| host.request("getPopular", json!({ "sourceId": "echo", "page": p }), t))
            .collect();
        let results = futures_util::future::join_all(futs).await;
        for (i, r) in results.into_iter().enumerate() {
            assert_eq!(r.unwrap()["items"][0]["page"], (i + 1) as i64);
        }
        let err = host
            .request("getMangaPages", json!({ "sourceId": "echo", "chapterUrl": "/x" }), t)
            .await
            .unwrap_err();
        assert_eq!(err, "no pages for /x");

        // The process knew the cooldowns from the start, and hears when one ends.
        let details = || host.request("getDetails", json!({ "sourceId": "echo", "mediaUrl": "http://paused.test/" }), t);
        let err = details().await.unwrap_err();
        assert!(err.starts_with("[cooldown host=paused.test until="), "{err}");
        guard.clear(None, crate::host_guard::ClearMode::Reset);
        host.sync_host_cooldowns().await;
        let err = details().await.unwrap_err();
        assert!(!err.contains("[cooldown"), "{err}");
        let test = host
            .request("runExtensionTest", json!({ "sourceId": "echo", "step": "chapters" }), t)
            .await
            .unwrap();
        assert_eq!(test["ok"], true, "{test}");
        assert_eq!(test["step"], "chapters");
        assert_eq!(test["data"][0]["url"], "/m/1/c1");

        // Hot reload of an edited file.
        std::fs::write(
            user_dir.path().join("echo2.mjs"),
            "import { KaniyomiAnimeSource } from '@kaniyomi/extension-sdk';\n\
             export class Echo2 extends KaniyomiAnimeSource { id = 'echo2'; name = 'Echo 2'; lang = 'all'; version = '1'; baseUrl = 'https://e2';\n\
             async getPopular() { return { items: [], hasNextPage: false }; } async getLatest() { return this.getPopular(); }\n\
             async search() { return this.getPopular(); } async getDetails() { return {}; } async getChaptersOrEpisodes() { return []; }\n\
             async getVideoList() { return [{ url: 'https://e2/v.m3u8', quality: '720p', isHls: true }]; } }\n",
        )
        .unwrap();
        let mut found = false;
        for _ in 0..40 {
            tokio::time::sleep(Duration::from_millis(150)).await;
            let l = host.request("listExtensions", json!({}), t).await.unwrap();
            if l.as_array().unwrap().iter().any(|m| m["id"] == "echo2") {
                found = true;
                break;
            }
        }
        assert!(found, "hot reload did not pick up echo2.mjs");
        assert!(events.lock().unwrap().iter().any(|e| e == "extensionsChanged"));

        // Crash recovery: kill the process; the next request transparently respawns it.
        {
            let guard = host.proc.lock().await;
            let p = guard.as_ref().unwrap().clone();
            drop(guard);
            p.child.lock().await.start_kill().unwrap();
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        let ping = host.request("ping", json!({}), t).await.unwrap();
        assert_eq!(ping["ok"], true);

        host.shutdown().await;
        assert!(!host.is_running().await);
        assert!(host.request("ping", json!({}), t).await.is_err());
    }
}
