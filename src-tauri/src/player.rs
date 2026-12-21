//! Native video playback: external `mpv` on desktop, Media3 ExoPlayer (Kotlin plugin) on Android.
//!
//! Desktop: mpv runs in its own window and is followed over its JSON IPC channel (Unix socket /
//! Windows named pipe), so the last position and duration are known when the window closes.
//! Android: the request is forwarded to `KaniyomiPlayerActivity` through the installer plugin.
//!
//! The wire types mirror `NativePlayerCapabilities`, `NativePlayRequest` and `NativePlayResult`
//! in `shared/types.ts`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Runtime};

use crate::models::ProgressInput;

/// Fraction of the video that must be reached for an episode to count as watched.
pub const COMPLETION_THRESHOLD: f64 = 0.85;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePlayerCapabilities {
    pub available: bool,
    /// `mpv`, `exoplayer` or `webview`.
    pub backend: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
}

impl NativePlayerCapabilities {
    /// No native player: the UI keeps using its in-page `<video>` player.
    pub fn webview() -> Self {
        Self { available: false, backend: "webview".into(), version: None }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubtitleTrack {
    pub url: String,
    #[serde(default)]
    pub lang: String,
    #[serde(default)]
    pub label: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePlayRequest {
    pub url: String,
    #[serde(default)]
    pub title: String,
    /// Secondary title line (episode name), not a subtitle track.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitle: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub headers: Option<BTreeMap<String, String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_position_sec: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subtitles: Option<Vec<SubtitleTrack>>,
    /// Raw `mpv.conf` contents (desktop only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mpv_conf: Option<String>,
    /// Raw `input.conf` contents (desktop only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_conf: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hwdec: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_audio_lang: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_subtitle_lang: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub playback_speed: Option<f64>,
    /// What to save when the page that asked is no longer there (see `page.rs`). Absent in incognito.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub if_page_dies: Option<KeptProgress>,
}

/// The episode being watched, without how far it got.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeptProgress {
    pub entry: ProgressInput,
    /// «Marcar como visto al…», in percent.
    pub watched_percent: f64,
}

impl KeptProgress {
    /// The same row `AnimePlayer.tsx` would save. None when nothing was played.
    pub fn progress(self, result: &NativePlayResult) -> Option<ProgressInput> {
        let known = result.duration_sec > 0.0;
        let completed =
            if known { result.position_sec / result.duration_sec >= (self.watched_percent / 100.0).min(0.995) } else { result.completed };
        (result.ok && (known || completed)).then(|| ProgressInput {
            position: result.position_sec.floor(),
            total: result.duration_sec.floor(),
            completed,
            ..self.entry
        })
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativePlayResult {
    pub ok: bool,
    pub position_sec: f64,
    pub duration_sec: f64,
    pub completed: bool,
    pub backend: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// `true` once at least [`COMPLETION_THRESHOLD`] of a video of known length was reached.
pub fn is_completed(position_sec: f64, duration_sec: f64) -> bool {
    duration_sec > 0.0 && position_sec / duration_sec >= COMPLETION_THRESHOLD
}

/// Native player available on this platform.
#[cfg(not(target_os = "android"))]
pub async fn player_capabilities<R: Runtime>(_app: &AppHandle<R>) -> NativePlayerCapabilities {
    tokio::task::spawn_blocking(detect_desktop_capabilities)
        .await
        .unwrap_or_else(|_| NativePlayerCapabilities::webview())
}

/// Plays `req` natively and resolves when the player is closed.
#[cfg(not(target_os = "android"))]
pub async fn play_native<R: Runtime>(
    _app: &AppHandle<R>,
    req: NativePlayRequest,
) -> Result<NativePlayResult, String> {
    play_desktop_mpv(req).await
}

#[cfg(not(target_os = "android"))]
pub use desktop::{detect_desktop_capabilities, play_desktop_mpv};

#[cfg(target_os = "android")]
pub use android::{play_native, player_capabilities};

#[cfg(target_os = "android")]
mod android {
    use kaniyomi_android_installer::{AndroidInstallerExt, PlayVideoRequest, PlayVideoSubtitle};

    use super::*;

    /// Native player available on this platform.
    pub async fn player_capabilities<R: Runtime>(app: &AppHandle<R>) -> NativePlayerCapabilities {
        match app.android_installer().player_capabilities() {
            Ok(c) => NativePlayerCapabilities {
                available: c.available,
                backend: c.backend,
                version: c.version,
            },
            Err(e) => {
                log::warn!("[player] ExoPlayer capabilities unavailable: {e}");
                NativePlayerCapabilities::webview()
            }
        }
    }

    /// Plays `req` natively and resolves when the player is closed.
    pub async fn play_native<R: Runtime>(
        app: &AppHandle<R>,
        req: NativePlayRequest,
    ) -> Result<NativePlayResult, String> {
        let res = app
            .android_installer()
            .play_video(PlayVideoRequest {
                url: req.url,
                title: req.title,
                subtitle: req.subtitle,
                headers: req.headers,
                start_position_sec: req.start_position_sec,
                subtitles: req.subtitles.map(|tracks| {
                    tracks
                        .into_iter()
                        .map(|t| PlayVideoSubtitle { url: t.url, lang: t.lang, label: t.label })
                        .collect()
                }),
                hwdec: req.hwdec,
                preferred_audio_lang: req.preferred_audio_lang,
                preferred_subtitle_lang: req.preferred_subtitle_lang,
                playback_speed: req.playback_speed,
            })
            .await
            .map_err(|e| e.to_string())?;
        Ok(NativePlayResult {
            ok: res.ok,
            position_sec: res.position_sec,
            duration_sec: res.duration_sec,
            completed: res.completed,
            backend: res.backend,
            error: res.error,
        })
    }
}

#[cfg(not(target_os = "android"))]
mod desktop {
    use std::collections::VecDeque;
    use std::ffi::OsString;
    use std::path::{Path, PathBuf};
    use std::process::Stdio;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use serde_json::{json, Value};
    use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};

    use super::*;

    const POLL_INTERVAL: Duration = Duration::from_millis(500);
    const CONNECT_RETRY: Duration = Duration::from_millis(100);
    /// How long to keep draining IPC / output after mpv exits (normally they close at once).
    const DRAIN_TIMEOUT: Duration = Duration::from_millis(500);
    const REQ_TIME_POS: u64 = 1;
    const REQ_DURATION: u64 = 2;
    /// mpv stops a fraction of a second before `duration`; an EOF this close counts as the end.
    const EOF_SNAP_SEC: f64 = 5.0;

    // ---- Detection ---------------------------------------------------------------------------

    fn executable_names() -> &'static [&'static str] {
        if cfg!(windows) {
            &["mpv.exe"]
        } else {
            &["mpv"]
        }
    }

    /// `PATH` first, then the usual install locations (a desktop launcher's `PATH` may be minimal).
    fn search_dirs() -> Vec<PathBuf> {
        let mut dirs: Vec<PathBuf> =
            std::env::var_os("PATH").map(|p| std::env::split_paths(&p).collect()).unwrap_or_default();
        // An empty or relative entry would run whatever is called "mpv" in the working directory.
        dirs.retain(|d| d.is_absolute());

        let from_env = |var: &str, rest: &[&str]| {
            std::env::var_os(var).map(|base| rest.iter().fold(PathBuf::from(base), |p, s| p.join(s)))
        };
        if cfg!(windows) {
            dirs.extend(
                [
                    from_env("ProgramFiles", &["mpv"]),
                    from_env("ProgramFiles", &["MPV Player"]),
                    from_env("ProgramFiles(x86)", &["mpv"]),
                    from_env("LOCALAPPDATA", &["Programs", "mpv"]),
                    from_env("LOCALAPPDATA", &["Microsoft", "WinGet", "Links"]),
                    from_env("USERPROFILE", &["scoop", "shims"]),
                    from_env("USERPROFILE", &["scoop", "apps", "mpv", "current"]),
                    from_env("ChocolateyInstall", &["bin"]),
                ]
                .into_iter()
                .flatten(),
            );
            dirs.push(PathBuf::from(r"C:\mpv"));
        } else {
            dirs.extend(
                ["/usr/bin", "/usr/local/bin", "/opt/mpv/bin", "/opt/homebrew/bin"].map(PathBuf::from),
            );
            dirs.extend(from_env("HOME", &[".local", "bin"]));
            dirs.extend(from_env("HOME", &[".nix-profile", "bin"]));
            dirs.push(PathBuf::from("/run/current-system/sw/bin"));
        }
        dirs
    }

    fn is_executable(path: &Path) -> bool {
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
        }
        #[cfg(not(unix))]
        {
            path.is_file()
        }
    }

    fn find_mpv_in(dirs: &[PathBuf]) -> Option<PathBuf> {
        dirs.iter()
            .flat_map(|d| executable_names().iter().map(move |n| d.join(n)))
            .find(|p| is_executable(p))
    }

    /// `mpv v0.39.0 Copyright …` / `mpv 0.35.1 Copyright …` → `0.39.0`.
    pub(super) fn parse_version(output: &str) -> Option<String> {
        output.lines().find_map(|line| {
            let version = line.trim().strip_prefix("mpv ")?.split_whitespace().next()?;
            let version = version.strip_prefix('v').unwrap_or(version);
            (!version.is_empty()).then(|| version.to_owned())
        })
    }

    /// Looks for mpv in `PATH` and the standard locations, and asks it for its version.
    /// Blocking (spawns `mpv --version`); async callers should use [`super::player_capabilities`].
    pub fn detect_desktop_capabilities() -> NativePlayerCapabilities {
        let Some(program) = find_mpv_in(&search_dirs()) else {
            return NativePlayerCapabilities::webview();
        };
        let mut cmd = std::process::Command::new(&program);
        cmd.arg("--no-config").arg("--version").stdin(Stdio::null());
        apply_clean_env(|key, value| {
            match value {
                Some(v) => cmd.env(key, v),
                None => cmd.env_remove(key),
            };
        });
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        match cmd.output() {
            Ok(out) if out.status.success() => NativePlayerCapabilities {
                available: true,
                backend: "mpv".into(),
                version: parse_version(&String::from_utf8_lossy(&out.stdout)),
            },
            Ok(out) => {
                log::warn!("[player] {} --version failed: {}", program.display(), out.status);
                NativePlayerCapabilities::webview()
            }
            Err(e) => {
                log::warn!("[player] cannot run {}: {e}", program.display());
                NativePlayerCapabilities::webview()
            }
        }
    }

    #[cfg(windows)]
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    // ---- AppImage environment ----------------------------------------------------------------

    /// Drops the `:`-separated entries of `value` that live in the AppImage mount.
    /// `None` means nothing is left and the variable must be unset.
    pub(super) fn strip_appdir(value: &str, appdir: &str) -> Option<String> {
        let kept: Vec<&str> =
            value.split(':').filter(|e| !e.is_empty() && !Path::new(e).starts_with(appdir)).collect();
        (!kept.is_empty()).then(|| kept.join(":"))
    }

    /// Inside an AppImage, `LD_LIBRARY_PATH` & co. point at our bundled libraries, which would
    /// break the system's mpv. Reports every variable that has to change for the child process.
    fn apply_clean_env(mut set: impl FnMut(&str, Option<String>)) {
        let Some(appdir) = std::env::var("APPDIR").ok().filter(|d| d.len() > 1) else {
            return;
        };
        for (key, value) in std::env::vars_os() {
            if let (Some(key), Some(value)) = (key.to_str(), value.to_str()) {
                if value.contains(&appdir) {
                    set(key, strip_appdir(value, &appdir));
                }
            }
        }
    }

    // ---- Session files -----------------------------------------------------------------------

    /// Private per-playback directory (config files + IPC socket), removed on drop.
    pub(super) struct Session {
        pub(super) dir: PathBuf,
        pub(super) ipc: PathBuf,
        pub(super) mpv_conf: Option<PathBuf>,
        pub(super) input_conf: Option<PathBuf>,
    }

    impl Session {
        pub(super) fn create(req: &NativePlayRequest) -> Result<Self, String> {
            static COUNTER: AtomicU32 = AtomicU32::new(0);
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map_or(0, |d| d.subsec_nanos());
            let id = format!(
                "kaniyomi-mpv-{}-{}-{nanos:x}",
                std::process::id(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            );
            let dir = std::env::temp_dir().join(&id);

            // mpv.conf can load scripts, so nobody else may be able to write here: 0700, and
            // `create` fails if the path already exists.
            #[cfg_attr(not(unix), allow(unused_mut))]
            let mut builder = std::fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt;
                builder.mode(0o700);
            }
            builder.create(&dir).map_err(|e| format!("No se pudo crear {}: {e}", dir.display()))?;

            let ipc = if cfg!(windows) {
                PathBuf::from(format!(r"\\.\pipe\{id}"))
            } else {
                dir.join("ipc.sock")
            };
            // Built before writing the files so that a failure below still cleans up.
            let mut session = Self { dir, ipc, mpv_conf: None, input_conf: None };
            session.mpv_conf = session.write("mpv.conf", req.mpv_conf.as_deref())?;
            session.input_conf = session.write("input.conf", req.input_conf.as_deref())?;
            Ok(session)
        }

        fn write(&self, name: &str, contents: Option<&str>) -> Result<Option<PathBuf>, String> {
            let Some(contents) = contents.filter(|c| !c.trim().is_empty()) else {
                return Ok(None);
            };
            let path = self.dir.join(name);
            std::fs::write(&path, contents)
                .map_err(|e| format!("No se pudo escribir {}: {e}", path.display()))?;
            Ok(Some(path))
        }
    }

    impl Drop for Session {
        fn drop(&mut self) {
            if let Err(e) = std::fs::remove_dir_all(&self.dir) {
                log::warn!("[player] cannot remove {}: {e}", self.dir.display());
            }
        }
    }

    // ---- Arguments ---------------------------------------------------------------------------

    /// One line, no control characters (a header or title must not be able to add another).
    fn single_line(s: &str) -> String {
        s.chars().map(|c| if c.is_control() { ' ' } else { c }).collect::<String>().trim().to_owned()
    }

    fn non_empty(s: &Option<String>) -> Option<String> {
        s.as_deref().map(single_line).filter(|s| !s.is_empty())
    }

    /// `--user-agent`, `--referrer` and one `--http-header-fields-append` per remaining header.
    /// The `-append` form takes the value verbatim; the plain option would split it on commas.
    pub(super) fn header_args(headers: &BTreeMap<String, String>) -> Vec<String> {
        let mut args = Vec::new();
        for (name, value) in headers {
            let name = name.trim();
            let value = single_line(value);
            let valid_name = !name.is_empty()
                && name.bytes().all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b));
            if !valid_name || value.is_empty() {
                continue;
            }
            match name.to_ascii_lowercase().as_str() {
                "user-agent" => args.push(format!("--user-agent={value}")),
                "referer" | "referrer" => args.push(format!("--referrer={value}")),
                // Owned by the HTTP client; a fixed value would break seeking or the connection.
                "host" | "range" | "connection" | "content-length" | "accept-encoding" => {}
                _ => args.push(format!("--http-header-fields-append={name}: {value}")),
            }
        }
        args
    }

    fn lang_matches(lang: &str, preferred: &str) -> bool {
        let primary = |s: &str| s.trim().split(['-', '_']).next().unwrap_or("").to_ascii_lowercase();
        !primary(lang).is_empty() && primary(lang) == primary(preferred)
    }

    /// Order matters, the last value wins: preferences, then the user's `mpv.conf` (which may
    /// override them), then what this playback session depends on.
    pub(super) fn build_args(req: &NativePlayRequest, session: &Session) -> Vec<OsString> {
        let mut args: Vec<OsString> = Vec::new();
        let path_arg = |prefix: &str, path: &Path| {
            let mut arg = OsString::from(prefix);
            arg.push(path);
            arg
        };

        let hwdec = non_empty(&req.hwdec).unwrap_or_else(|| "auto-safe".into());
        args.push(format!("--hwdec={hwdec}").into());
        if let Some(speed) = req.playback_speed.filter(|s| (0.01..=100.0).contains(s)) {
            args.push(format!("--speed={speed}").into());
        }
        if let Some(lang) = non_empty(&req.preferred_audio_lang) {
            args.push(format!("--alang={lang}").into());
        }
        let sub_lang = non_empty(&req.preferred_subtitle_lang);
        if let Some(lang) = &sub_lang {
            args.push(format!("--slang={lang}").into());
        }

        if let Some(path) = &session.mpv_conf {
            args.push(path_arg("--include=", path));
        }
        if let Some(path) = &session.input_conf {
            args.push(path_arg("--input-conf=", path));
        }

        args.push("--force-window=yes".into());
        // Without these mpv could outlive the video, or resume from its own saved position.
        args.push("--idle=no".into());
        args.push("--resume-playback=no".into());
        args.push("--input-terminal=no".into());
        args.push("--quiet".into());
        args.push(path_arg("--input-ipc-server=", &session.ipc));

        let title = [Some(single_line(&req.title)), non_empty(&req.subtitle)]
            .into_iter()
            .flatten()
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join(" - ");
        let title = if title.is_empty() { "Kaniyomi".to_owned() } else { title };
        // `--title` expands `${properties}`; `$$` is a literal dollar sign.
        args.push(format!("--title={}", title.replace('$', "$$")).into());
        args.push(format!("--force-media-title={title}").into());

        if let Some(start) = req.start_position_sec.filter(|s| s.is_finite() && *s > 0.0) {
            args.push(format!("--start={start:.3}").into());
        }
        args.extend(header_args(req.headers.as_ref().unwrap_or(&BTreeMap::new())).into_iter().map(Into::into));

        // mpv selects the first external track, so the preferred language goes first.
        let mut subs: Vec<&SubtitleTrack> =
            req.subtitles.iter().flatten().filter(|s| !s.url.trim().is_empty()).collect();
        if let Some(lang) = &sub_lang {
            subs.sort_by_key(|s| !lang_matches(&s.lang, lang));
        }
        args.extend(subs.iter().map(|s| OsString::from(format!("--sub-file={}", s.url.trim()))));

        args.push("--".into());
        args.push(req.url.trim().into());
        args
    }

    // ---- IPC ---------------------------------------------------------------------------------

    #[derive(Debug, Clone, PartialEq)]
    pub(super) enum IpcMessage {
        TimePos(Option<f64>),
        Duration(Option<f64>),
        EndFile { reason: String, error: Option<String> },
        Other,
    }

    pub(super) fn parse_ipc_line(line: &str) -> IpcMessage {
        let Ok(msg) = serde_json::from_str::<Value>(line) else {
            return IpcMessage::Other;
        };
        if msg["event"] == "end-file" {
            return IpcMessage::EndFile {
                reason: msg["reason"].as_str().unwrap_or_default().to_owned(),
                error: msg["file_error"].as_str().map(str::to_owned),
            };
        }
        // "property unavailable" replies carry no data.
        let data = (msg["error"] == "success")
            .then(|| msg["data"].as_f64())
            .flatten()
            .filter(|v| v.is_finite() && *v >= 0.0);
        match msg["request_id"].as_u64() {
            Some(REQ_TIME_POS) => IpcMessage::TimePos(data),
            Some(REQ_DURATION) => IpcMessage::Duration(data),
            _ => IpcMessage::Other,
        }
    }

    /// What is known about the running video.
    #[derive(Debug, Default, Clone, PartialEq)]
    pub(super) struct Progress {
        pub(super) position: Option<f64>,
        pub(super) duration: Option<f64>,
        pub(super) eof: bool,
        pub(super) error: Option<String>,
    }

    impl Progress {
        pub(super) fn apply(&mut self, msg: IpcMessage) {
            match msg {
                IpcMessage::TimePos(Some(v)) => self.position = Some(v),
                IpcMessage::Duration(Some(v)) => self.duration = Some(v),
                IpcMessage::EndFile { reason, error } => {
                    self.eof = reason == "eof";
                    if reason == "error" {
                        self.error = Some(error.unwrap_or_else(|| "error de reproducción".into()));
                    }
                }
                _ => {}
            }
        }

        /// `start_sec` is reported when nothing was played, so that closing the window while it
        /// is still loading never resets the saved progress.
        pub(super) fn into_result(self, start_sec: f64, exit_error: Option<String>) -> NativePlayResult {
            let duration = self.duration.unwrap_or(0.0);
            let mut position = self.position.unwrap_or(start_sec);
            if self.eof && is_completed(position, duration) && duration - position <= EOF_SNAP_SEC {
                position = duration;
            }
            // mpv's own output is more specific than the IPC's "loading failed".
            let error = exit_error.or(self.error);
            NativePlayResult {
                ok: error.is_none(),
                position_sec: position,
                duration_sec: duration,
                completed: is_completed(position, duration),
                backend: "mpv".into(),
                error,
            }
        }
    }

    #[cfg(unix)]
    async fn connect_ipc(path: &Path) -> tokio::net::UnixStream {
        loop {
            match tokio::net::UnixStream::connect(path).await {
                Ok(stream) => return stream,
                Err(_) => tokio::time::sleep(CONNECT_RETRY).await,
            }
        }
    }

    #[cfg(windows)]
    async fn connect_ipc(path: &Path) -> tokio::net::windows::named_pipe::NamedPipeClient {
        loop {
            match tokio::net::windows::named_pipe::ClientOptions::new().open(path) {
                Ok(pipe) => return pipe,
                Err(_) => tokio::time::sleep(CONNECT_RETRY).await,
            }
        }
    }

    /// Polls `time-pos` / `duration` and listens for `end-file` until mpv closes the channel.
    pub(super) async fn follow<S: AsyncRead + AsyncWrite>(stream: S, progress: &Mutex<Progress>) {
        let (reader, mut writer) = tokio::io::split(stream);
        let mut lines = BufReader::new(reader).lines();
        let mut poll = tokio::time::interval(POLL_INTERVAL);
        poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let request = format!(
            "{}\n{}\n",
            json!({ "command": ["get_property", "time-pos"], "request_id": REQ_TIME_POS }),
            json!({ "command": ["get_property", "duration"], "request_id": REQ_DURATION }),
        );
        // mpv may take a while to answer when the network stalls: never queue up requests.
        let mut waiting = false;
        loop {
            tokio::select! {
                line = lines.next_line() => match line {
                    Ok(Some(line)) => {
                        let msg = parse_ipc_line(&line);
                        waiting &= !matches!(msg, IpcMessage::Duration(_));
                        progress.lock().unwrap_or_else(|e| e.into_inner()).apply(msg);
                    }
                    Ok(None) | Err(_) => return,
                },
                _ = poll.tick(), if !waiting => {
                    // A write error means mpv is quitting; what it already sent is still readable.
                    waiting = true;
                    let _ = writer.write_all(request.as_bytes()).await;
                    let _ = writer.flush().await;
                }
            }
        }
    }

    // ---- Playback ----------------------------------------------------------------------------

    /// Keeps the last output lines: they explain a failed start (bad option, unreachable URL…).
    async fn collect_tail(stream: impl AsyncRead + Unpin, tail: Arc<Mutex<VecDeque<String>>>) {
        let mut reader = BufReader::new(stream);
        let mut buf = Vec::new();
        while matches!(reader.read_until(b'\n', &mut buf).await, Ok(n) if n > 0) {
            let line = single_line(&String::from_utf8_lossy(&buf));
            buf.clear();
            // After a failed download mpv tries yt-dlp; its complaints would bury the real error.
            if !line.is_empty() && !line.starts_with("[ytdl_hook]") {
                let mut tail = tail.lock().unwrap_or_else(|e| e.into_inner());
                if tail.len() == 5 {
                    tail.pop_front();
                }
                tail.push_back(line);
            }
        }
    }

    fn validate_url(url: &str) -> Result<(), String> {
        let url = url.trim();
        if url.is_empty() {
            return Err("La URL del vídeo está vacía".into());
        }
        // Extensions provide this URL; mpv also understands schemes that are not plain media.
        let allowed = match url.split_once("://") {
            Some((scheme, _)) => {
                ["http", "https", "file", "rtmp", "rtmps", "rtsp"].contains(&scheme.to_ascii_lowercase().as_str())
            }
            None => Path::new(url).is_absolute(),
        };
        allowed.then_some(()).ok_or_else(|| "La URL del vídeo no es compatible con mpv".into())
    }

    /// Plays `req` in an mpv window and resolves when it is closed.
    ///
    /// `Err` means mpv could not be launched. A video that fails to play resolves to
    /// `ok: false` with `error` set, and still carries the last known position.
    pub async fn play_desktop_mpv(req: NativePlayRequest) -> Result<NativePlayResult, String> {
        validate_url(&req.url)?;
        let program = find_mpv_in(&search_dirs())
            .ok_or("mpv no está instalado. Instálalo para usar el reproductor nativo.")?;
        play_with(&program, req).await
    }

    pub(super) async fn play_with(program: &Path, req: NativePlayRequest) -> Result<NativePlayResult, String> {
        let session = Session::create(&req)?;
        let start_sec = req.start_position_sec.filter(|s| s.is_finite() && *s > 0.0).unwrap_or(0.0);

        let mut cmd = tokio::process::Command::new(program);
        cmd.args(build_args(&req, &session))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        apply_clean_env(|key, value| {
            match value {
                Some(v) => cmd.env(key, v),
                None => cmd.env_remove(key),
            };
        });
        #[cfg(windows)]
        cmd.creation_flags(CREATE_NO_WINDOW);

        let mut child = cmd.spawn().map_err(|e| format!("No se pudo iniciar mpv: {e}"))?;
        log::info!("[player] mpv started (pid {:?})", child.id());

        let progress = Mutex::new(Progress::default());
        let tail = Arc::new(Mutex::new(VecDeque::new()));
        let (stdout, stderr) = (child.stdout.take(), child.stderr.take());
        let watch = async {
            tokio::join!(
                async { follow(connect_ipc(&session.ipc).await, &progress).await },
                async {
                    if let Some(out) = stdout {
                        collect_tail(out, tail.clone()).await;
                    }
                },
                async {
                    if let Some(err) = stderr {
                        collect_tail(err, tail.clone()).await;
                    }
                },
            );
        };
        tokio::pin!(watch);

        let status = tokio::select! {
            status = child.wait() => {
                // mpv's last messages (`end-file`) may still be in flight.
                let _ = tokio::time::timeout(DRAIN_TIMEOUT, &mut watch).await;
                status
            }
            _ = &mut watch => child.wait().await,
        }
        .map_err(|e| format!("mpv terminó de forma inesperada: {e}"))?;

        // 0: normal exit, 4: quit by a signal or a `quit 4` key binding.
        let exit_error = (!matches!(status.code(), Some(0 | 4))).then(|| {
            let tail = tail.lock().unwrap_or_else(|e| e.into_inner());
            let detail = tail.iter().map(String::as_str).collect::<Vec<_>>().join(" | ");
            if detail.is_empty() {
                format!("mpv terminó con error ({status})")
            } else {
                format!("mpv terminó con error ({status}): {detail}")
            }
        });
        let progress = progress.lock().unwrap_or_else(|e| e.into_inner()).clone();
        Ok(progress.into_result(start_sec, exit_error))
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn session(mpv_conf: bool, input_conf: bool) -> Session {
            let req = NativePlayRequest {
                mpv_conf: mpv_conf.then(|| "volume=50".into()),
                input_conf: input_conf.then(|| "q quit".into()),
                ..Default::default()
            };
            Session::create(&req).unwrap()
        }

        fn args(req: &NativePlayRequest, s: &Session) -> Vec<String> {
            build_args(req, s).into_iter().map(|a| a.into_string().unwrap()).collect()
        }

        fn headers(pairs: &[(&str, &str)]) -> BTreeMap<String, String> {
            pairs.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect()
        }

        #[test]
        fn minimal_request_uses_defaults() {
            let s = session(false, false);
            let a = args(&NativePlayRequest { url: "https://x/v.m3u8".into(), ..Default::default() }, &s);
            assert!(a.contains(&"--force-window=yes".into()));
            assert!(a.contains(&"--hwdec=auto-safe".into()));
            assert!(a.contains(&"--title=Kaniyomi".into()));
            for absent in ["--start", "--speed", "--alang", "--slang", "--include", "--input-conf", "--sub-file"] {
                assert!(!a.iter().any(|x| x.starts_with(absent)), "{absent} in {a:?}");
            }
            assert_eq!(a[a.len() - 2..], ["--", "https://x/v.m3u8"]);
        }

        #[test]
        fn full_request_maps_every_option() {
            let s = session(true, true);
            let req = NativePlayRequest {
                url: "https://x/v.mp4".into(),
                title: "A$AP ${path}".into(),
                subtitle: Some("Episodio\n1".into()),
                headers: Some(headers(&[("User-Agent", "UA"), ("Referer", "https://r/")])),
                start_position_sec: Some(61.5),
                subtitles: Some(vec![
                    SubtitleTrack { url: "https://x/en.vtt".into(), lang: "en".into(), label: "".into() },
                    SubtitleTrack { url: "https://x/es,1.vtt".into(), lang: "es-419".into(), label: "".into() },
                ]),
                hwdec: Some("vaapi".into()),
                preferred_audio_lang: Some("ja".into()),
                preferred_subtitle_lang: Some("es".into()),
                playback_speed: Some(1.25),
                ..Default::default()
            };
            let a = args(&req, &s);
            for expected in [
                "--hwdec=vaapi",
                "--speed=1.25",
                "--alang=ja",
                "--slang=es",
                "--start=61.500",
                "--user-agent=UA",
                "--referrer=https://r/",
                "--title=A$$AP $${path} - Episodio 1",
                "--force-media-title=A$AP ${path} - Episodio 1",
            ] {
                assert!(a.contains(&expected.into()), "{expected} not in {a:?}");
            }
            let subs: Vec<_> = a.iter().filter(|x| x.starts_with("--sub-file=")).collect();
            assert_eq!(subs, ["--sub-file=https://x/es,1.vtt", "--sub-file=https://x/en.vtt"]);

            // mpv.conf overrides preferences but not what the session needs.
            let at = |prefix: &str| a.iter().position(|x| x.starts_with(prefix)).unwrap();
            assert!(at("--hwdec=") < at("--include=") && at("--include=") < at("--input-ipc-server="));
            assert!(a.iter().any(|x| x.starts_with("--input-conf=")));
        }

        #[test]
        fn invalid_numbers_are_ignored() {
            let s = session(false, false);
            for (start, speed) in [(f64::NAN, f64::NAN), (-3.0, 0.0), (0.0, f64::INFINITY)] {
                let req = NativePlayRequest {
                    url: "https://x/v".into(),
                    start_position_sec: Some(start),
                    playback_speed: Some(speed),
                    ..Default::default()
                };
                assert!(!args(&req, &s).iter().any(|a| a.starts_with("--start") || a.starts_with("--speed")));
            }
        }

        #[test]
        fn headers_are_formatted_and_sanitized() {
            let a = header_args(&headers(&[
                ("Accept", "a/b, c/d"),
                ("Cookie", "k=v; z=1"),
                ("Range", "bytes=0-"),
                ("X-Bad", "1\r\nInjected: 2"),
                ("bad name", "x"),
                ("X-Empty", " "),
            ]));
            assert_eq!(
                a,
                [
                    "--http-header-fields-append=Accept: a/b, c/d",
                    "--http-header-fields-append=Cookie: k=v; z=1",
                    "--http-header-fields-append=X-Bad: 1  Injected: 2",
                ]
            );
        }

        #[test]
        fn parses_ipc_messages() {
            let p = parse_ipc_line;
            assert_eq!(p(r#"{"data":12.5,"request_id":1,"error":"success"}"#), IpcMessage::TimePos(Some(12.5)));
            assert_eq!(p(r#"{"data":1440,"request_id":2,"error":"success"}"#), IpcMessage::Duration(Some(1440.0)));
            assert_eq!(p(r#"{"request_id":1,"error":"property unavailable"}"#), IpcMessage::TimePos(None));
            assert_eq!(
                p(r#"{"event":"end-file","reason":"error","playlist_entry_id":1,"file_error":"loading failed"}"#),
                IpcMessage::EndFile { reason: "error".into(), error: Some("loading failed".into()) }
            );
            assert_eq!(p(r#"{"event":"playback-restart"}"#), IpcMessage::Other);
            assert_eq!(p("not json"), IpcMessage::Other);
        }

        #[test]
        fn progress_becomes_a_result() {
            let played = |pos, eof| Progress { position: Some(pos), duration: Some(100.0), eof, error: None };
            let r = played(40.0, false).into_result(0.0, None);
            assert!(r.ok && !r.completed && r.position_sec == 40.0 && r.duration_sec == 100.0);
            assert_eq!(played(99.6, true).into_result(0.0, None).position_sec, 100.0);
            // A stream cut short also ends with "eof": not watched.
            let cut = played(40.0, true).into_result(0.0, None);
            assert!(!cut.completed && cut.position_sec == 40.0);
            // Closed while loading: the saved position survives.
            let r = Progress::default().into_result(300.0, None);
            assert!(r.ok && !r.completed && r.position_sec == 300.0);
            let r = Progress::default().into_result(0.0, Some("boom".into()));
            assert!(!r.ok && r.error.as_deref() == Some("boom"));
        }

        #[test]
        fn parses_versions() {
            assert_eq!(parse_version("mpv v0.39.0 Copyright © 2000\n built on").as_deref(), Some("0.39.0"));
            assert_eq!(parse_version("mpv 0.35.1 Copyright").as_deref(), Some("0.35.1"));
            assert_eq!(parse_version("something else"), None);
        }

        #[test]
        fn strips_appimage_entries() {
            let d = "/tmp/.mount_Kani";
            assert_eq!(strip_appdir("/tmp/.mount_Kani/usr/lib:/usr/lib", d).as_deref(), Some("/usr/lib"));
            assert_eq!(strip_appdir("/tmp/.mount_Kani/usr/lib:", d), None);
        }

        #[test]
        fn only_media_urls_are_accepted() {
            assert!(validate_url("https://x/v.m3u8").is_ok());
            assert!(validate_url("HTTP://127.0.0.1:1/stream").is_ok());
            for bad in ["", "  ", "edl://x", "lavfi://x", "--script=/tmp/x.lua", "relative.mp4"] {
                assert!(validate_url(bad).is_err(), "{bad}");
            }
        }

        #[test]
        fn session_files_are_removed() {
            let s = session(true, false);
            let dir = s.dir.clone();
            assert_eq!(std::fs::read_to_string(s.mpv_conf.as_ref().unwrap()).unwrap(), "volume=50");
            assert!(s.input_conf.is_none());
            drop(s);
            assert!(!dir.exists());
        }

        #[tokio::test]
        async fn follows_a_player_over_ipc() {
            let (ours, theirs) = tokio::io::duplex(4096);
            let progress = Mutex::new(Progress::default());
            let player = async move {
                let (r, mut w) = tokio::io::split(theirs);
                let mut lines = BufReader::new(r).lines();
                for data in [12.0, 24.0] {
                    let req: Value = serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
                    assert_eq!(req["command"], json!(["get_property", "time-pos"]));
                    lines.next_line().await.unwrap().unwrap();
                    let reply = format!(
                        "{}\n{}\n",
                        json!({ "request_id": 1, "error": "success", "data": data }),
                        json!({ "request_id": 2, "error": "success", "data": 24.5 }),
                    );
                    w.write_all(reply.as_bytes()).await.unwrap();
                }
                w.write_all(b"{\"event\":\"end-file\",\"reason\":\"eof\"}\n").await.unwrap();
            };
            tokio::join!(follow(ours, &progress), player);
            let result = progress.into_inner().unwrap().into_result(0.0, None);
            assert!(result.ok && result.completed);
            assert_eq!((result.position_sec, result.duration_sec), (24.5, 24.5));
        }

        #[cfg(unix)]
        #[tokio::test]
        async fn failed_start_reports_the_player_output() {
            use std::os::unix::fs::PermissionsExt;
            let dir = tempfile::tempdir().unwrap();
            let fake = dir.path().join("mpv");
            std::fs::write(&fake, "#!/bin/sh\necho 'Error parsing option foo'\nexit 1\n").unwrap();
            std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
            assert_eq!(find_mpv_in(&[dir.path().to_path_buf()]), Some(fake.clone()));

            let req = NativePlayRequest {
                url: "https://x/v".into(),
                start_position_sec: Some(9.0),
                ..Default::default()
            };
            let r = play_with(&fake, req).await.unwrap();
            assert!(!r.ok && r.error.unwrap().contains("Error parsing option foo"));
            assert_eq!(r.position_sec, 9.0);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn completion_threshold() {
        assert!(is_completed(85.0, 100.0));
        assert!(!is_completed(84.9, 100.0));
        assert!(!is_completed(10.0, 0.0));
    }

    #[test]
    fn the_progress_of_a_page_that_is_gone_is_the_one_it_would_have_saved() {
        let req: NativePlayRequest = serde_json::from_value(serde_json::json!({
            "url": "https://x/v.m3u8",
            "ifPageDies": {
                "entry": { "mediaId": "s::/a", "sourceId": "s", "type": "anime", "mediaTitle": "Serie", "mediaUrl": "/a", "itemUrl": "/a/1", "itemName": "Episodio 1", "itemNumber": 1 },
                "watchedPercent": 80,
            },
        }))
        .unwrap();
        let keep = req.if_page_dies.unwrap();
        let saved = |ok, position_sec, duration_sec, completed| {
            let result = NativePlayResult { ok, position_sec, duration_sec, completed, backend: "exoplayer".into(), error: None };
            keep.clone().progress(&result).map(|p| (p.position, p.total, p.completed))
        };
        assert_eq!(saved(true, 754.9, 1440.5, false), Some((754.0, 1440.0, false)));
        assert_eq!(saved(true, 1160.0, 1440.0, false), Some((1160.0, 1440.0, true)), "the percent of the user rules");
        assert_eq!(saved(true, 0.0, 0.0, false), None, "closed while loading");
        assert_eq!(saved(false, 0.0, 1440.0, false), None, "it did not play");
        let entry = keep.entry.clone();
        assert_eq!((entry.media_type.as_str(), entry.item_url.as_str()), ("anime", "/a/1"));
    }

    #[test]
    fn wire_format_matches_the_typescript_contract() {
        let req: NativePlayRequest = serde_json::from_value(serde_json::json!({
            "url": "https://x/v.m3u8", "title": "T", "startPositionSec": 12,
            "subtitles": [{ "url": "https://x/s.vtt", "lang": "es", "label": "Español" }],
            "mpvConf": "volume=50", "preferredAudioLang": null
        }))
        .unwrap();
        assert_eq!(req.start_position_sec, Some(12.0));
        assert_eq!(req.mpv_conf.as_deref(), Some("volume=50"));
        assert_eq!(req.subtitles.unwrap()[0].label, "Español");
        assert_eq!(
            serde_json::to_value(NativePlayerCapabilities::webview()).unwrap(),
            serde_json::json!({ "available": false, "backend": "webview" })
        );
    }
}
