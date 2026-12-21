//! Native offline storage. A manifest becomes visible only after all of its files are ready.
//!
//! One chapter or episode at a time per site, from up to five sites at once. Files are collected in
//! `<item>_tmp`: a page that fails keeps the finished ones there, and the next attempt only asks for the
//! rest. While a site is in cooldown its current download goes back to the queue but keeps the turn of
//! the site: the ones behind it would only find the same cooldown.

use std::{
    collections::{BTreeMap, HashMap},
    fs,
    future::Future,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use futures_util::{stream, StreamExt};
use reqwest::{header, Client, Response, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use tokio::{
    io::AsyncWriteExt,
    sync::{mpsc, watch, Semaphore},
};

use crate::host_guard::{self, jitter, Cooldown, HostGuard, Permit, TrafficClass};

const EVENT: &str = "kaniyomi:download-progress";
const MANIFEST: &str = "manifest.json";
const QUEUE: &str = "queue.json";
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
const HTTP_IDLE_TIMEOUT: Duration = Duration::from_secs(45);

const STAGING: &str = "_tmp";
/// Staging directory of older versions, which always started over.
const OLD_STAGING: &str = ".partial";
/// Names of the remote pages a staging directory was made for.
const STAGED_PAGES: &str = "pages.json";

const ACTIVE_SITES: usize = 5;
const ACTIVE_VIDEOS: usize = 3;
const PAGES_AT_ONCE: usize = 2;
const RETRIES: u32 = 3;
/// Doubles with each retry: 2, 4 and 8 seconds.
const RETRY_BASE: Duration = Duration::from_millis(if cfg!(test) { 20 } else { 2_000 });
/// Longest `Retry-After` worth waiting for with the download open.
const MAX_RETRY_WAIT: Duration = Duration::from_secs(5 * 60);
/// Cooldowns in a row that a download ran into without a single new file before giving up.
const MAX_IDLE_COOLDOWNS: u32 = 6;
const MIN_FREE_BYTES: u64 = 200 * 1024 * 1024;

pub type DownloadEventSink = Arc<dyn Fn(&str, Value) + Send + Sync>;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadTask {
    pub id: String,
    pub media_id: String,
    pub source_id: String,
    #[serde(rename = "type")]
    pub media_type: String,
    pub media_title: String,
    pub media_url: String,
    pub item_url: String,
    pub item_name: String,
    pub status: String,
    pub progress: u64,
    pub total: u64,
    pub bytes_downloaded: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub created_at: u64,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StorageStats {
    pub data_dir: String,
    pub cache_bytes: u64,
    pub downloads_bytes: u64,
    pub db_bytes: u64,
    pub available_bytes: u64,
    pub total_bytes: u64,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnqueueDownloadInput {
    pub media_id: String,
    pub source_id: String,
    #[serde(rename = "type")]
    pub media_type: String,
    pub media_title: String,
    pub media_url: String,
    pub item_url: String,
    pub item_name: String,
    pub pages: Option<Vec<MangaPageInput>>,
    pub video_url: Option<String>,
    pub headers: Option<BTreeMap<String, String>>,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MangaPageInput {
    pub index: u64,
    pub image_url: String,
    pub headers: Option<BTreeMap<String, String>>,
}

#[derive(Clone, Deserialize, Serialize)]
struct QueueEntry {
    task: DownloadTask,
    input: Option<EnqueueDownloadInput>,
}

#[derive(Deserialize, Serialize)]
struct Manifest {
    bytes_downloaded: u64,
    total: u64,
    content: OfflineContent,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum OfflineContent {
    Manga { pages: Vec<String> },
    Anime { video: String, assets: Vec<String> },
}

#[derive(Default)]
struct QueueState {
    entries: Vec<QueueEntry>,
    active: HashMap<String, watch::Sender<bool>>,
    load_error: Option<String>,
}

struct Manager {
    root: PathBuf,
    http: Client,
    guard: Arc<HostGuard>,
    state: Mutex<QueueState>,
    slots: Semaphore,
    video_slots: Semaphore,
    /// One permit per site; see [`site_of`].
    sites: Mutex<HashMap<String, Arc<Semaphore>>>,
    events: Option<mpsc::UnboundedSender<DownloadTask>>,
    #[cfg(target_os = "android")]
    app: std::sync::OnceLock<tauri::AppHandle>,
}

pub struct DownloadManager(Arc<Manager>);

impl DownloadManager {
    pub fn new(data_dir: PathBuf, http: Client, guard: Arc<HostGuard>, sink: Option<DownloadEventSink>) -> Self {
        let root = data_dir.join("downloads");
        let mut state = QueueState::default();
        match read_queue(&root) {
            Ok(entries) => state.entries = entries,
            Err(error) => {
                log::error!("Cannot load download queue: {error}");
                state.load_error = Some(error);
            }
        }
        let events = sink.map(|sink| {
            let (tx, mut rx) = mpsc::unbounded_channel();
            spawn(async move {
                while let Some(task) = rx.recv().await {
                    if let Ok(payload) = serde_json::to_value(task) {
                        sink(EVENT, payload);
                    }
                }
            });
            tx
        });
        let manager = Arc::new(Manager {
            root,
            http,
            guard,
            state: Mutex::new(state),
            slots: Semaphore::new(ACTIVE_SITES),
            video_slots: Semaphore::new(ACTIVE_VIDEOS),
            sites: Mutex::default(),
            events,
            #[cfg(target_os = "android")]
            app: std::sync::OnceLock::new(),
        });
        #[cfg(not(target_os = "android"))]
        manager.resume();
        Self(manager)
    }

    #[cfg(target_os = "android")]
    pub(crate) fn resume_android(&self, app: tauri::AppHandle) {
        if self.0.app.set(app).is_ok() {
            self.0.resume();
        }
    }

    pub fn list(&self) -> Vec<DownloadTask> {
        self.0
            .state
            .lock()
            .unwrap()
            .entries
            .iter()
            .map(|entry| entry.task.clone())
            .collect()
    }

    pub fn enqueue(self: &Arc<Self>, input: EnqueueDownloadInput) -> Result<DownloadTask, String> {
        let id = task_id(&input.media_id, &input.item_url);
        let mut state = self.0.state.lock().unwrap();
        check_queue(&state)?;
        let previous = state.entries.iter().position(|entry| entry.task.id == id);
        if let Some(index) = previous {
            let task = &state.entries[index].task;
            if matches!(task.status.as_str(), "queued" | "downloading")
                || (task.status == "completed" && self.0.manifest(task).is_some())
            {
                return Ok(task.clone());
            }
        }
        if state.active.contains_key(&id) {
            return Err("The previous download is still stopping".into());
        }
        validate_input(&input)?;
        let total = input
            .pages
            .as_ref()
            .filter(|_| input.media_type == "manga")
            .map_or(0, |pages| pages.len() as u64);
        let task = DownloadTask {
            id,
            media_id: input.media_id.clone(),
            source_id: input.source_id.clone(),
            media_type: input.media_type.clone(),
            media_title: input.media_title.clone(),
            media_url: input.media_url.clone(),
            item_url: input.item_url.clone(),
            item_name: input.item_name.clone(),
            status: "queued".into(),
            progress: 0,
            total,
            bytes_downloaded: 0,
            local_path: None,
            error: None,
            created_at: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis() as u64,
        };
        let mut entries = state.entries.clone();
        if let Some(index) = previous {
            entries.remove(index);
        }
        #[cfg(target_os = "android")]
        let input = {
            let mut input = input;
            if input.media_type == "manga" && crate::is_apk_source_id(&input.source_id) {
                // The chapter identifies the job. The per-process page URLs stay out of queue.json.
                input.pages = None;
                input.headers = None;
            }
            input
        };
        entries.push(QueueEntry {
            task: task.clone(),
            input: Some(input),
        });
        save_queue(&self.0.root, &entries)?;
        state.entries = entries;
        self.0.emit(&task);
        self.0.schedule(&mut state, &task.id);
        Ok(task)
    }

    pub fn cancel(&self, id: &str) -> Result<(), String> {
        let mut state = self.0.state.lock().unwrap();
        check_queue(&state)?;
        let mut entries = state.entries.clone();
        let entry = entries
            .iter_mut()
            .find(|entry| entry.task.id == id)
            .ok_or("Download not found")?;
        if !matches!(entry.task.status.as_str(), "queued" | "downloading") {
            return Ok(());
        }
        entry.task.status = "paused".into();
        entry.input = None;
        let task = entry.task.clone();
        save_queue(&self.0.root, &entries)?;
        state.entries = entries;
        if let Some(signal) = state.active.get(id) {
            signal.send_replace(true);
        }
        self.0.emit(&task);
        Ok(())
    }

    pub fn clear(&self, status: Option<&str>) -> Result<(), String> {
        self.clear_matching(status, None, None)
    }

    /// [`Self::clear`] limited to the downloads of one title when `media_id` is given.
    /// Removes the tasks (and their files) of `status`; with `media_id` only those of that title, and
    /// with `ids` only those tasks, so a task queued after the list was read is never touched.
    pub fn clear_matching(&self, status: Option<&str>, media_id: Option<&str>, ids: Option<&[String]>) -> Result<(), String> {
        let status = status.unwrap_or("all");
        if !matches!(status, "completed" | "failed" | "all") {
            return Err("Invalid download status filter".into());
        }
        let mut state = self.0.state.lock().unwrap();
        check_queue(&state)?;
        let (removed, kept): (Vec<_>, Vec<_>) = state
            .entries
            .iter()
            .cloned()
            .partition(|entry| {
                (status == "all" || entry.task.status == status)
                    && media_id.map_or(true, |id| entry.task.media_id == id)
                    && ids.map_or(true, |ids| ids.contains(&entry.task.id))
            });
        if removed.is_empty() {
            return Ok(());
        }

        let mut moved = Vec::new();
        let commit = (|| -> Result<(), String> {
            for entry in &removed {
                let dir = self.0.item_dir(&entry.task);
                let trash = side_path(&dir, ".removed");
                if move_if_present(&dir, &trash)? {
                    moved.push((dir, trash));
                }
            }
            save_queue(&self.0.root, &kept)
        })();
        if let Err(error) = commit {
            for (dir, trash) in moved {
                if let Err(error) = fs::rename(trash, dir) {
                    log::error!("Could not restore a download after a failed clear: {error}");
                }
            }
            return Err(error);
        }

        state.entries = kept;
        for entry in removed {
            let task = entry.task;
            if let Some(signal) = state.active.get(&task.id) {
                // It removes its own files when it stops.
                signal.send_replace(true);
            } else {
                remove_dir(&side_path(&self.0.item_dir(&task), STAGING))?;
            }
        }
        for (_, trash) in moved {
            remove_dir(&trash)?;
        }
        Ok(())
    }

    pub fn get_local_pages(&self, media_id: &str, item_url: &str) -> Option<Vec<PathBuf>> {
        let (dir, manifest) = self.0.lookup(media_id, item_url)?;
        match manifest.content {
            OfflineContent::Manga { pages } => {
                Some(pages.into_iter().map(|page| dir.join(page)).collect())
            }
            OfflineContent::Anime { .. } => None,
        }
    }

    pub fn get_local_video(&self, media_id: &str, item_url: &str) -> Option<PathBuf> {
        let (dir, manifest) = self.0.lookup(media_id, item_url)?;
        match manifest.content {
            OfflineContent::Anime { video, .. } => Some(dir.join(video)),
            OfflineContent::Manga { .. } => None,
        }
    }

    pub fn downloaded_media_ids(&self) -> Vec<String> {
        let state = self.0.state.lock().unwrap();
        let mut ids: Vec<_> = state
            .entries
            .iter()
            .filter(|entry| {
                entry.task.status == "completed" && self.0.manifest(&entry.task).is_some()
            })
            .map(|entry| entry.task.media_id.clone())
            .collect();
        ids.sort();
        ids.dedup();
        ids
    }
}

fn spawn(future: impl Future<Output = ()> + Send + 'static) {
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn(future);
    } else {
        tauri::async_runtime::spawn(future);
    }
}

impl Manager {
    fn item_dir(&self, task: &DownloadTask) -> PathBuf {
        self.root
            .join(disk_component(&task.media_id))
            .join(disk_component(&task.item_url))
    }

    fn manifest(&self, task: &DownloadTask) -> Option<Manifest> {
        read_manifest(&self.item_dir(task))
    }

    fn lookup(&self, media_id: &str, item_url: &str) -> Option<(PathBuf, Manifest)> {
        let state = self.state.lock().unwrap();
        let entry = state.entries.iter().find(|entry| {
            entry.task.media_id == media_id
                && entry.task.item_url == item_url
                && entry.task.status == "completed"
        })?;
        Some((self.item_dir(&entry.task), self.manifest(&entry.task)?))
    }

    fn emit(&self, task: &DownloadTask) {
        if let Some(events) = &self.events {
            let _ = events.send(task.clone());
        }
    }

    fn resume(self: &Arc<Self>) {
        let mut state = self.state.lock().unwrap();
        if state.load_error.is_some() {
            return;
        }
        let mut resume = Vec::new();
        let mut changed = false;
        for entry in &mut state.entries {
            let dir = self.item_dir(&entry.task);
            let trash = side_path(&dir, ".removed");
            if trash.exists() && !dir.exists() {
                if let Err(error) = fs::rename(&trash, &dir) {
                    log::error!("Could not restore a staged download: {error}");
                }
            }
            let staging = side_path(&dir, STAGING);
            let cleaned = remove_dir(&side_path(&dir, OLD_STAGING)).and_then(|()| {
                if matches!(entry.task.status.as_str(), "paused" | "completed") {
                    remove_dir(&staging)
                } else {
                    remove_unfinished(&staging)
                }
            });
            match cleaned {
                Ok(()) if entry.task.status == "paused" => {
                    changed |= entry.task.progress != 0 || entry.task.bytes_downloaded != 0;
                    entry.task.progress = 0;
                    entry.task.bytes_downloaded = 0;
                }
                Ok(()) => {}
                Err(error) => log::warn!("Could not clean a partial download: {error}"),
            }
            if !matches!(
                entry.task.status.as_str(),
                "queued" | "downloading" | "completed"
            ) {
                continue;
            }
            let manifest = self.manifest(&entry.task);
            if entry.task.status == "completed" && manifest.is_some() {
                continue;
            }
            changed = true;
            if let Some(manifest) = manifest {
                complete_task(&mut entry.task, &dir, &manifest);
                entry.input = None;
            } else if entry.input.is_some() {
                entry.task.status = "queued".into();
                entry.task.progress = 0;
                entry.task.bytes_downloaded = 0;
                entry.task.total = entry
                    .input
                    .as_ref()
                    .filter(|input| input.media_type == "manga")
                    .and_then(|input| input.pages.as_ref())
                    .map_or(0, |pages| pages.len() as u64);
                resume.push(entry.task.id.clone());
            } else {
                entry.task.status = "failed".into();
                entry.task.local_path = None;
                entry.task.error = Some("Offline files or download source are missing".into());
            }
        }
        self.clean_abandoned(&state);
        if changed {
            self.save_progress(&state);
        }
        for id in resume {
            self.schedule(&mut state, &id);
        }
    }

    /// Deletes the staged removals and partial downloads of tasks that are no longer in the queue.
    fn clean_abandoned(&self, state: &QueueState) {
        // The name of an item ends in a hash, so it is never mistaken for one of these.
        let suffixes = [".removed", STAGING, OLD_STAGING];
        let tracked: std::collections::HashSet<_> = state
            .entries
            .iter()
            .flat_map(|entry| {
                let dir = self.item_dir(&entry.task);
                suffixes.map(|suffix| side_path(&dir, suffix))
            })
            .collect();
        for media in fs::read_dir(&self.root).into_iter().flatten().flatten() {
            if !media.file_type().is_ok_and(|kind| kind.is_dir())
                || !media.file_name().to_string_lossy().starts_with("d-")
            {
                continue;
            }
            for item in fs::read_dir(media.path()).into_iter().flatten().flatten() {
                let name = item.file_name().to_string_lossy().into_owned();
                if item.file_type().is_ok_and(|kind| kind.is_dir())
                    && name.starts_with("d-")
                    && suffixes.iter().any(|suffix| name.ends_with(suffix))
                    && !tracked.contains(&item.path())
                {
                    if let Err(error) = remove_dir(&item.path()) {
                        log::warn!("Could not clean an abandoned download: {error}");
                    }
                }
            }
        }
    }

    fn schedule(self: &Arc<Self>, state: &mut QueueState, id: &str) {
        let Some(entry) = state.entries.iter().find(|entry| entry.task.id == id) else { return };
        // Now, because `clear` can forget the task before it starts.
        let staging = side_path(&self.item_dir(&entry.task), STAGING);
        let (sender, receiver) = watch::channel(false);
        state.active.insert(id.to_owned(), sender);
        let manager = self.clone();
        let id = id.to_owned();
        spawn(async move { manager.run(id, staging, receiver).await });
    }

    fn save_progress(&self, state: &QueueState) {
        if let Err(error) = save_queue(&self.root, &state.entries) {
            log::error!("Could not save download queue: {error}");
        }
    }

    #[cfg(target_os = "android")]
    async fn refresh_apk_pages(&self, mut input: EnqueueDownloadInput) -> Result<EnqueueDownloadInput, String> {
        use tauri::Manager as _;

        if input.media_type == "manga" && crate::is_apk_source_id(&input.source_id) {
            // Page references and their loopback credentials belong to the current process.
            // Resolve at the point of use so queued APK chapters can resume after app restart.
            let app = self.app.get().ok_or("Android download host is not ready")?;
            let state = app.state::<crate::AppState>();
            let pages = crate::apk_manga_pages(app, &state, input.source_id.clone(), input.item_url.clone()).await?;
            input.pages = Some(serde_json::from_value(pages).map_err(|err| err.to_string())?);
            input.headers = None;
            validate_input(&input)?;
        }
        Ok(input)
    }

    #[cfg(target_os = "android")]
    async fn known_elsewhere(&self, input: &EnqueueDownloadInput) -> Vec<Cooldown> {
        match self.app.get() {
            Some(app) if crate::is_apk_source_id(&input.source_id) => crate::android_cooldowns(app).await,
            _ => Vec::new(),
        }
    }

    #[cfg(not(target_os = "android"))]
    async fn known_elsewhere(&self, _input: &EnqueueDownloadInput) -> Vec<Cooldown> {
        Vec::new()
    }

    fn site_slot(&self, site: String) -> Arc<Semaphore> {
        let mut sites = self.sites.lock().unwrap();
        sites.retain(|_, slot| Arc::strong_count(slot) > 1);
        sites.entry(site).or_insert_with(|| Arc::new(Semaphore::new(1))).clone()
    }

    async fn run(&self, id: String, staging: PathBuf, cancel: watch::Receiver<bool>) {
        self.run_attempts(&id, &cancel).await;
        let mut state = self.state.lock().unwrap();
        if !state.entries.iter().any(|entry| entry.task.id == id) {
            // `clear` left this to us. The task cannot be added again while it is in `active`.
            if let Err(error) = remove_dir(&staging) {
                log::warn!("Could not remove partial download: {error}");
            }
        }
        state.active.remove(&id);
    }

    async fn run_attempts(&self, id: &str, cancel: &watch::Receiver<bool>) {
        let (site, is_video) = {
            let state = self.state.lock().unwrap();
            let entry = state.entries.iter().find(|entry| entry.task.id == id);
            let Some(input) = entry.and_then(|entry| entry.input.as_ref()) else {
                drop(state);
                return self.discard(id);
            };
            (site_of(&self.guard, input), input.media_type == "anime")
        };
        let site_slot = self.site_slot(site);
        // Kept during the pauses, unlike the slots other sites also need.
        let turn = wait_or_cancel(cancel, async { site_slot.acquire().await.map_err(|error| error.to_string()) });
        let Ok(_turn) = turn.await else {
            return self.discard(id);
        };
        let finished = Mutex::new(HashMap::new());
        let mut idle_cooldowns = 0;
        while let Some(pause) = self.attempt(id, is_video, cancel, &finished, idle_cooldowns).await {
            if pause.progressed {
                idle_cooldowns = 0;
            } else if pause.asked {
                idle_cooldowns += 1;
            }
            let over = wait_or_cancel(cancel, async {
                pause.wait(&self.guard).await;
                Ok(())
            });
            if over.await.is_err() {
                return self.discard(id);
            }
        }
    }

    /// Runs a queued task until it ends, or until its site needs a pause.
    #[tracing::instrument(name = "download", skip_all, fields(area = "download"))]
    async fn attempt(
        &self,
        id: &str,
        is_video: bool,
        cancel: &watch::Receiver<bool>,
        finished: &Mutex<HashMap<String, Url>>,
        idle_cooldowns: u32,
    ) -> Option<Pause> {
        let permits = wait_or_cancel(cancel, async {
            let closed = |error: tokio::sync::AcquireError| error.to_string();
            let video = match is_video {
                true => Some(self.video_slots.acquire().await.map_err(closed)?),
                false => None,
            };
            Ok((video, self.slots.acquire().await.map_err(closed)?))
        })
        .await;
        let Ok(_permits) = permits else {
            self.discard(id);
            return None;
        };
        let (task, input) = {
            let mut state = self.state.lock().unwrap();
            let entry = state.entries.iter_mut().find(|entry| entry.task.id == id);
            match entry {
                Some(entry) if entry.task.status == "queued" && entry.input.is_some() => {
                    entry.task.status = "downloading".into();
                    entry.task.error = None;
                    let task = entry.task.clone();
                    let input = entry.input.clone().unwrap();
                    self.save_progress(&state);
                    self.emit(&task);
                    (task, input)
                }
                _ => return None,
            }
        };

        let dir = self.item_dir(&task);
        let staging = side_path(&dir, STAGING);
        let job = Job {
            manager: self,
            cancel: cancel.clone(),
            id,
            staging: &staging,
            finished,
            progressed: AtomicBool::new(false),
            asked: AtomicBool::new(false),
            known: self.known_elsewhere(&input).await,
            last_event: Mutex::new(Instant::now()),
        };
        #[cfg(target_os = "android")]
        let result = match wait_or_cancel(&job.cancel, self.refresh_apk_pages(input)).await {
            Ok(input) => {
                if input.media_type == "manga" && crate::is_apk_source_id(&input.source_id) {
                    job.progress(true, |task| task.total = input.pages.as_ref().map_or(0, |pages| pages.len() as u64));
                }
                job.download(input).await
            }
            Err(error) => Err(match Cooldown::parse(&error) {
                Some(cooldown) => job.paused_elsewhere(cooldown),
                None => Failure::Final(error),
            }),
        };
        #[cfg(not(target_os = "android"))]
        let result = job.download(input).await;
        let progressed = job.progressed.load(Ordering::Relaxed);
        let asked = job.asked.load(Ordering::Relaxed);

        let mut state = self.state.lock().unwrap();
        let Some(entry) = state
            .entries
            .iter_mut()
            .find(|entry| entry.task.id == id && entry.task.status == "downloading")
        else {
            drop(state);
            self.discard(id);
            return None;
        };
        let published = match result {
            Err(Failure::Cooldown { cooldown, elsewhere })
                if progressed || !asked || idle_cooldowns + 1 < MAX_IDLE_COOLDOWNS =>
            {
                entry.task.status = "queued".into();
                entry.task.error = Some(cooldown.to_string());
                let waiting = entry.task.clone();
                self.save_progress(&state);
                self.emit(&waiting);
                log_download(&waiting, "download.paused");
                return Some(Pause { cooldown, elsewhere, progressed, asked });
            }
            result => result.map_err(Failure::into_message).and_then(|manifest| {
                remove_dir(&dir)?;
                fs::rename(&staging, &dir).map_err(|error| format!("Cannot publish download: {error}"))?;
                Ok(manifest)
            }),
        };
        match published {
            Ok(manifest) => complete_task(&mut entry.task, &dir, &manifest),
            // The finished pages stay in the staging directory for the next attempt.
            Err(error) => {
                entry.task.status = "failed".into();
                entry.task.error = Some(error);
            }
        }
        entry.input = None;
        let terminal = entry.task.clone();
        self.save_progress(&state);
        self.emit(&terminal);
        drop(state);
        log_download(&terminal, if terminal.status == "failed" { "download.failed" } else { "download.completed" });
        if terminal.status == "failed" {
            if let Err(error) = remove_unfinished(&staging) {
                log::warn!("Could not clean a partial download: {error}");
            }
        }
        None
    }

    /// Removes what a canceled task had downloaded.
    fn discard(&self, id: &str) {
        let mut state = self.state.lock().unwrap();
        let Some(entry) = state
            .entries
            .iter_mut()
            .find(|entry| entry.task.id == id && entry.task.status == "paused")
        else {
            return;
        };
        if let Err(error) = remove_dir(&side_path(&self.item_dir(&entry.task), STAGING)) {
            log::warn!("Could not remove partial download: {error}");
            return;
        }
        if entry.task.progress != 0 || entry.task.bytes_downloaded != 0 || entry.task.error.is_some() {
            entry.task.progress = 0;
            entry.task.bytes_downloaded = 0;
            entry.task.error = None;
            let task = entry.task.clone();
            self.save_progress(&state);
            self.emit(&task);
        }
    }
}

struct Pause {
    cooldown: Cooldown,
    /// Set by the Android extension client, so our guard does not know about it.
    elsewhere: bool,
    progressed: bool,
    /// The site was asked for something. Otherwise the cooldown was already there.
    asked: bool,
}

impl Pause {
    async fn wait(&self, guard: &HostGuard) {
        if !self.elsewhere {
            return guard.wait_for_host(&self.cooldown.host).await;
        }
        loop {
            let left = self.cooldown.until - crate::models::now_ms();
            if left <= 0 {
                return;
            }
            // In steps, because timers stop while a phone sleeps.
            tokio::time::sleep(Duration::from_millis(left.min(15_000) as u64)).await;
        }
    }
}

/// Who serves a download. MangaDex spreads its chapters over many nodes, and what comes through the
/// user's own server or the APK extensions is told apart by its source.
fn site_of(guard: &HostGuard, input: &EnqueueDownloadInput) -> String {
    let first = match input.pages.as_ref().filter(|_| input.media_type == "manga") {
        Some(pages) => pages.first().map(|page| page.image_url.as_str()),
        None => input.video_url.as_deref(),
    };
    match first.and_then(|url| guard.key_of(&Url::parse(url).ok()?)) {
        Some(host) if host.ends_with(".mangadex.network") => "mangadex.org".into(),
        Some(host) => host,
        None => format!("source:{}", input.source_id),
    }
}

/// How a download ended, with the title and the source it belongs to.
fn log_download(task: &DownloadTask, event: &'static str) {
    let (source, media, title) = (task.source_id.as_str(), task.media_id.as_str(), task.media_title.as_str());
    let (url, name) = (task.item_url.as_str(), task.item_name.as_str());
    match &task.error {
        Some(error) if event == "download.failed" => tracing::error!(
            area = "download",
            event,
            source.id = source,
            media.id = media,
            media.title = title,
            item.url = url,
            item.name = name,
            count = task.progress,
            total = task.total,
            error = error.as_str(),
            "Una descarga falló"
        ),
        error => tracing::debug!(
            area = "download",
            event,
            source.id = source,
            media.id = media,
            item.name = name,
            count = task.progress,
            total = task.total,
            reason = error.as_deref(),
            "Descarga: {}",
            task.status
        ),
    }
}

/// Why a file could not be downloaded.
#[derive(Debug)]
enum Failure {
    /// Asking again would give the same answer.
    Final(String),
    Transient { message: String, retry_after: Option<Duration> },
    Cooldown { cooldown: Cooldown, elsewhere: bool },
}

impl Failure {
    fn transient(message: impl Into<String>) -> Self {
        Self::Transient { message: message.into(), retry_after: None }
    }

    fn into_message(self) -> String {
        match self {
            Self::Final(message) | Self::Transient { message, .. } => message,
            Self::Cooldown { cooldown, .. } => cooldown.to_string(),
        }
    }
}

impl From<String> for Failure {
    fn from(message: String) -> Self {
        Self::Final(message)
    }
}

impl From<&str> for Failure {
    fn from(message: &str) -> Self {
        Self::Final(message.into())
    }
}

fn complete_task(task: &mut DownloadTask, dir: &Path, manifest: &Manifest) {
    task.status = "completed".into();
    task.progress = manifest.total;
    task.total = manifest.total;
    task.bytes_downloaded = manifest.bytes_downloaded;
    let path = match &manifest.content {
        OfflineContent::Manga { .. } => dir.to_path_buf(),
        OfflineContent::Anime { video, .. } => dir.join(video),
    };
    task.local_path = Some(path.to_string_lossy().into_owned());
    task.error = None;
}

fn read_manifest(dir: &Path) -> Option<Manifest> {
    let manifest: Manifest = serde_json::from_slice(&fs::read(dir.join(MANIFEST)).ok()?).ok()?;
    let present = |name: &str| {
        let mut components = Path::new(name).components();
        matches!(components.next(), Some(std::path::Component::Normal(_)))
            && components.next().is_none()
            && fs::symlink_metadata(dir.join(name)).is_ok_and(|metadata| metadata.is_file())
    };
    let valid = match &manifest.content {
        OfflineContent::Manga { pages } => {
            !pages.is_empty() && pages.iter().all(|path| present(path))
        }
        OfflineContent::Anime { video, assets } => {
            present(video) && assets.iter().all(|path| present(path))
        }
    };
    valid.then_some(manifest)
}

fn read_queue(root: &Path) -> Result<Vec<QueueEntry>, String> {
    match fs::read(root.join(QUEUE)) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|error| error.to_string()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error.to_string()),
    }
}

fn check_queue(state: &QueueState) -> Result<(), String> {
    match &state.load_error {
        Some(error) => Err(format!("Download queue is unavailable: {error}")),
        None => Ok(()),
    }
}

fn save_queue(root: &Path, entries: &[QueueEntry]) -> Result<(), String> {
    (|| -> io::Result<()> {
        fs::create_dir_all(root)?;
        let temp = root.join("queue.json.tmp");
        let mut options = fs::OpenOptions::new();
        match fs::remove_file(&temp) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp)?;
        serde_json::to_writer(&mut file, entries)?;
        file.flush()?;
        file.sync_all()?;
        drop(file);
        fs::rename(temp, root.join(QUEUE))?;
        #[cfg(unix)]
        if let Err(error) = fs::File::open(root).and_then(|directory| directory.sync_all()) {
            log::warn!("Could not sync the download queue directory: {error}");
        }
        Ok(())
    })()
    .map_err(|error| format!("Cannot save download queue: {error}"))
}

fn task_id(media_id: &str, item_url: &str) -> String {
    let mut hash = Sha256::new();
    hash.update((media_id.len() as u64).to_be_bytes());
    hash.update(media_id);
    hash.update(item_url);
    format!("{:x}", hash.finalize())
}

fn disk_component(value: &str) -> String {
    let slug: String = value
        .chars()
        .take(32)
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '-' || ch == '_' {
                ch
            } else {
                '_'
            }
        })
        .collect();
    let hash = format!("{:x}", Sha256::digest(value.as_bytes()));
    format!("d-{slug}-{}", &hash[..24])
}

fn side_path(dir: &Path, suffix: &str) -> PathBuf {
    let mut name = dir.file_name().unwrap_or_default().to_os_string();
    name.push(suffix);
    dir.with_file_name(name)
}

fn move_if_present(from: &Path, to: &Path) -> Result<bool, String> {
    match fs::rename(from, to) {
        Ok(()) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(format!("Cannot move download for removal: {error}")),
    }
}

fn remove_dir(path: &Path) -> Result<(), String> {
    match fs::remove_dir_all(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("Cannot remove download directory: {error}")),
    }
}

/// Deletes the files that were being written when a download stopped.
fn remove_unfinished(staging: &Path) -> Result<(), String> {
    for entry in fs::read_dir(staging).into_iter().flatten().flatten() {
        if entry.file_name().to_string_lossy().ends_with(".tmp") {
            fs::remove_file(entry.path()).map_err(io_error)?;
        }
    }
    Ok(())
}

/// Last part of the path, which does not change when a link is renewed.
fn remote_name(page: &MangaPageInput) -> String {
    Url::parse(&page.image_url)
        .ok()
        .and_then(|url| url.path().rsplit('/').next().map(str::to_owned))
        .unwrap_or_default()
}

/// Keeps the finished pages of an earlier attempt at the same chapter and deletes the rest. Returns the
/// file of each page that is already there.
fn prepare_pages(staging: &Path, pages: &[MangaPageInput]) -> Result<Vec<Option<String>>, String> {
    let names: Vec<_> = pages.iter().map(remote_name).collect();
    let marker = staging.join(STAGED_PAGES);
    let before: Option<Vec<String>> = fs::read(&marker).ok().and_then(|bytes| serde_json::from_slice(&bytes).ok());
    let mut ready = vec![None; pages.len()];
    if before.as_ref() != Some(&names) {
        remove_dir(staging)?;
        fs::create_dir_all(staging).map_err(io_error)?;
        let names = serde_json::to_vec(&names).map_err(|error| error.to_string())?;
        fs::write(marker, names).map_err(io_error)?;
        return Ok(ready);
    }
    for entry in fs::read_dir(staging).map_err(io_error)? {
        let entry = entry.map_err(io_error)?;
        let Ok(name) = entry.file_name().into_string() else { continue };
        if name == STAGED_PAGES {
            continue;
        }
        let index = name
            .split_once('.')
            .filter(|(_, ext)| !ext.contains('.'))
            .and_then(|(index, _)| index.parse::<usize>().ok());
        match index.and_then(|index| ready.get_mut(index)) {
            Some(slot @ None) if entry.metadata().is_ok_and(|file| file.is_file() && file.len() > 0) => {
                *slot = Some(name)
            }
            _ => fs::remove_file(entry.path()).map_err(io_error)?,
        }
    }
    Ok(ready)
}

fn validate_input(input: &EnqueueDownloadInput) -> Result<(), String> {
    if input.media_id.is_empty() || input.item_url.is_empty() {
        return Err("Media ID and chapter or episode URL are required".into());
    }
    parse_headers(input.headers.as_ref())?;
    match input.media_type.as_str() {
        "manga" => {
            let pages = input
                .pages
                .as_ref()
                .filter(|pages| !pages.is_empty())
                .ok_or("A manga chapter requires at least one page")?;
            for page in pages {
                http_url(&page.image_url)?;
                parse_headers(page.headers.as_ref())?;
            }
            Ok(())
        }
        "anime" => http_url(
            input
                .video_url
                .as_deref()
                .ok_or("An episode requires a video URL")?,
        )
        .map(|_| ()),
        _ => Err("Invalid download media type".into()),
    }
}

fn http_url(value: &str) -> Result<Url, String> {
    let url = Url::parse(value).map_err(|_| "Invalid download URL")?;
    if !matches!(url.scheme(), "http" | "https") || url.host().is_none() {
        return Err("Download URLs must use HTTP or HTTPS".into());
    }
    Ok(url)
}

fn parse_headers(values: Option<&BTreeMap<String, String>>) -> Result<header::HeaderMap, String> {
    let mut headers = header::HeaderMap::new();
    for (name, value) in values.into_iter().flatten() {
        let name = header::HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| "Invalid download header name")?;
        let value =
            header::HeaderValue::from_str(value).map_err(|_| "Invalid download header value")?;
        headers.insert(name, value);
    }
    Ok(headers)
}

async fn wait_or_cancel<T>(
    cancel: &watch::Receiver<bool>,
    future: impl Future<Output = Result<T, String>>,
) -> Result<T, String> {
    let mut cancel = cancel.clone();
    tokio::select! {
        biased;
        _ = cancel.wait_for(|stopped| *stopped) => Err("Download canceled".into()),
        result = future => result,
    }
}

struct Job<'a> {
    manager: &'a Manager,
    cancel: watch::Receiver<bool>,
    id: &'a str,
    staging: &'a Path,
    /// HLS files already complete, kept between the attempts of one run.
    finished: &'a Mutex<HashMap<String, Url>>,
    progressed: AtomicBool,
    /// See [`Pause::asked`].
    asked: AtomicBool,
    /// Cooldowns the Android extension client already had.
    known: Vec<Cooldown>,
    last_event: Mutex<Instant>,
}

impl Job<'_> {
    async fn download(&self, mut input: EnqueueDownloadInput) -> Result<Manifest, Failure> {
        self.check_free_space().await?;
        let headers = parse_headers(input.headers.as_ref())?;
        self.progress(true, |task| {
            task.progress = 0;
            task.bytes_downloaded = 0;
        });
        let content = match input.media_type.as_str() {
            "manga" => {
                let mut pages = input.pages.take().ok_or("Download pages are missing")?;
                pages.sort_by_key(|page| page.index);
                let ready = prepare_pages(self.staging, &pages)?;
                for name in ready.iter().flatten() {
                    let bytes = fs::metadata(self.staging.join(name)).map_or(0, |file| file.len());
                    self.progress(false, |task| {
                        task.progress += 1;
                        task.bytes_downloaded += bytes;
                    });
                }
                let stop = AtomicBool::new(false);
                let pending = pages
                    .into_iter()
                    .enumerate()
                    .filter(|(index, _)| ready[*index].is_none())
                    .take_while(|_| !stop.load(Ordering::Relaxed))
                    .map(|(index, page)| {
                        let headers = headers.clone();
                        async move { (index, self.image(index, page, headers).await) }
                    });
                let mut downloads = stream::iter(pending).buffer_unordered(PAGES_AT_ONCE);
                let mut files = ready.clone();
                let mut failure = None;
                // Let the other page finish: it stays for the next attempt.
                while let Some((index, result)) = downloads.next().await {
                    match result {
                        Ok(file) => files[index] = Some(file),
                        Err(error) => {
                            stop.store(true, Ordering::Relaxed);
                            // A pause resumes later, so it does not hide a page that cannot be downloaded.
                            if !matches!((&failure, &error), (Some(_), Failure::Cooldown { .. })) {
                                failure = Some(error);
                            }
                        }
                    }
                }
                if let Some(error) = failure {
                    return Err(error);
                }
                let files = files.into_iter().collect::<Option<Vec<_>>>().ok_or("Download pages are missing")?;
                fs::remove_file(self.staging.join(STAGED_PAGES)).map_err(io_error)?;
                OfflineContent::Manga { pages: files }
            }
            "anime" => {
                if self.finished.lock().unwrap().is_empty() {
                    remove_dir(self.staging)?;
                }
                tokio::fs::create_dir_all(self.staging).await.map_err(io_error)?;
                self.video(
                    &http_url(input.video_url.as_deref().unwrap_or_default())?,
                    &headers,
                )
                .await?
            }
            _ => return Err("Invalid download media type".into()),
        };
        let manifest = {
            let state = self.manager.state.lock().unwrap();
            let task = &state
                .entries
                .iter()
                .find(|entry| entry.task.id == self.id && entry.task.status == "downloading")
                .ok_or("Download canceled")?
                .task;
            Manifest {
                bytes_downloaded: task.bytes_downloaded,
                total: task.total,
                content,
            }
        };
        let bytes = serde_json::to_vec(&manifest).map_err(|error| error.to_string())?;
        tokio::fs::write(self.staging.join(MANIFEST), bytes)
            .await
            .map_err(io_error)?;
        Ok(manifest)
    }

    fn progress(&self, force_event: bool, update: impl FnOnce(&mut DownloadTask)) {
        let mut state = self.manager.state.lock().unwrap();
        if let Some(entry) = state
            .entries
            .iter_mut()
            .find(|entry| entry.task.id == self.id && entry.task.status == "downloading")
        {
            update(&mut entry.task);
            let mut last = self.last_event.lock().unwrap();
            if force_event || last.elapsed() >= PROGRESS_INTERVAL {
                *last = Instant::now();
                self.manager.emit(&entry.task);
            }
        }
    }

    async fn check_free_space(&self) -> Result<(), Failure> {
        let root = self.manager.root.clone();
        // Unknown on some systems: the download then finds out by itself.
        let space = tokio::task::spawn_blocking(move || filesystem_space(&root)).await.ok().flatten();
        match space {
            Some((available, _)) if available < MIN_FREE_BYTES => {
                Err("No hay espacio suficiente para descargar: hacen falta al menos 200 MB libres.".into())
            }
            _ => Ok(()),
        }
    }

    /// The Android extension client answers the same for a cooldown it just started and for one that kept
    /// it from asking. Only the first was caused by this download.
    fn paused_elsewhere(&self, cooldown: Cooldown) -> Failure {
        let refused = self.known.iter().any(|known| (&known.host, known.until) == (&cooldown.host, cooldown.until));
        if !refused {
            self.asked.store(true, Ordering::Relaxed);
        }
        Failure::Cooldown { cooldown, elsewhere: true }
    }

    /// Runs `attempt` again after a transient failure, waiting longer each time.
    async fn retrying<T, F>(&self, mut attempt: impl FnMut() -> F) -> Result<T, Failure>
    where
        F: Future<Output = Result<T, Failure>>,
    {
        let mut retries = 0;
        loop {
            let (message, retry_after) = match attempt().await {
                Err(Failure::Transient { message, retry_after })
                    if retries < RETRIES && retry_after.unwrap_or_default() <= MAX_RETRY_WAIT =>
                {
                    (message, retry_after)
                }
                result => return result,
            };
            let backoff = RETRY_BASE * 2u32.pow(retries);
            let wait = backoff.max(retry_after.unwrap_or_default()) + jitter(backoff / 2);
            log::debug!("[downloads] retrying in {wait:?}: {message}");
            wait_or_cancel(&self.cancel, async {
                tokio::time::sleep(wait).await;
                Ok(())
            })
            .await?;
            retries += 1;
        }
    }

    /// The permit has to live as long as the response is being read.
    async fn request(&self, url: &Url, headers: &header::HeaderMap) -> Result<(Permit, Response), Failure> {
        let mut headers = headers.clone();
        headers.remove(header::RANGE);
        headers.remove(header::HOST);
        headers.insert(
            header::ACCEPT_ENCODING,
            header::HeaderValue::from_static("identity"),
        );
        if headers.get(header::USER_AGENT).map_or(true, |ua| ua.as_bytes().iter().all(u8::is_ascii_whitespace)) {
            let ua = crate::proxy::default_user_agent(url);
            headers.insert(header::USER_AGENT, header::HeaderValue::from_static(ua));
        }
        // Read at the moment of use: the token may have changed since the task was queued, and it
        // must never be saved with it. Only Suwayomi image routes receive it (never admin/GraphQL
        // routes or Anime Bridge endpoints, because extensions supply page URLs).
        let login_needed = || {
            Failure::from(format!(
                "Tu sesión en {} ha caducado o no has iniciado sesión: entra de nuevo en Comunidad con una cuenta \
                 de ese servidor y vuelve a descargar (HTTP 401)",
                url.host_str().unwrap_or("el servidor")
            ))
        };
        let mut is_suwayomi_image = false;
        match crate::suwayomi::image_access(url.as_str()) {
            crate::suwayomi::ImageAccess::Authorized(auth) => {
                if let Ok(mut value) = header::HeaderValue::from_str(&auth) {
                    value.set_sensitive(true);
                    headers.insert(header::AUTHORIZATION, value);
                    is_suwayomi_image = true;
                }
            }
            crate::suwayomi::ImageAccess::NeedsLogin => return Err(login_needed()),
            crate::suwayomi::ImageAccess::Plain => {}
        }
        let of_comunidad = is_suwayomi_image && crate::suwayomi::is_comunidad_bridge_url(url.as_str());
        let permit = wait_or_cancel(&self.cancel, async {
            Ok(self.manager.guard.acquire(url, TrafficClass::Download).await)
        })
        .await?
        .map_err(|cooldown| Failure::Cooldown { cooldown, elsewhere: false })?;
        let mut response = self
            .network(self.manager.http.get(url.clone()).headers(headers).send())
            .await?;
        let status = response.status();
        let error_page = if status.is_success() {
            Vec::new()
        } else {
            host_guard::error_prefix(&mut response).await
        };
        let cooldown = permit.observe(response.url(), status.as_u16(), response.headers(), &error_page);
        // Our own proxy, reporting a cooldown of the Android extension client.
        if let Some(cooldown) = response
            .headers()
            .contains_key("x-kaniyomi-cooldown")
            .then(|| Cooldown::parse(&String::from_utf8_lossy(&error_page)))
            .flatten()
        {
            return Err(self.paused_elsewhere(cooldown));
        }
        self.asked.store(true, Ordering::Relaxed);
        if let Some(cooldown) = cooldown {
            return Err(Failure::Cooldown { cooldown, elsewhere: false });
        }
        if status.is_success() && status != reqwest::StatusCode::PARTIAL_CONTENT {
            return Ok((permit, response));
        }
        if status == reqwest::StatusCode::UNAUTHORIZED && (is_suwayomi_image || crate::suwayomi::is_bridge_url(url.as_str())) {
            return Err(if of_comunidad || crate::suwayomi::is_comunidad_bridge_url(url.as_str()) {
                login_needed()
            } else {
                crate::BRIDGE_TOKEN_REJECTED.to_owned().into()
            });
        }
        let message = format!("Unexpected download response: HTTP {status}");
        Err(if status.is_server_error() || matches!(status.as_u16(), 408 | 425 | 429) {
            let retry_after = host_guard::retry_after_ms(response.headers(), crate::models::now_ms())
                .map(|ms| Duration::from_millis(ms as u64));
            Failure::Transient { message, retry_after }
        } else {
            Failure::Final(message)
        })
    }

    async fn network<T>(&self, future: impl Future<Output = Result<T, reqwest::Error>>) -> Result<T, Failure> {
        wait_or_cancel(&self.cancel, async {
            Ok(match tokio::time::timeout(HTTP_IDLE_TIMEOUT, future).await {
                Ok(result) => result.map_err(|error| Failure::transient(error.without_url().to_string())),
                Err(_) => Err(Failure::transient("Download request timed out")),
            })
        })
        .await?
    }

    async fn image(
        &self,
        index: usize,
        page: MangaPageInput,
        mut headers: header::HeaderMap,
    ) -> Result<String, Failure> {
        headers.extend(parse_headers(page.headers.as_ref())?);
        let xor_key = headers.remove("x-kaniyomi-xor-key");
        let xor_key = xor_key
            .as_ref()
            .map(|key| key.to_str().map_err(|_| "Invalid image XOR key"))
            .transpose()?;
        let url = http_url(&page.image_url)?;
        let name = self.retrying(|| self.fetch_page(index, &url, &headers, xor_key)).await?;
        self.progressed.store(true, Ordering::Relaxed);
        self.progress(false, |task| task.progress += 1);
        Ok(name)
    }

    async fn fetch_page(
        &self,
        index: usize,
        url: &Url,
        headers: &header::HeaderMap,
        xor_key: Option<&str>,
    ) -> Result<String, Failure> {
        let (_permit, mut response) = self.request(url, headers).await?;
        if matches!(content_type(&response), "text/html" | "application/xhtml+xml") {
            return Err("Download response is not a supported image".into());
        }
        let mut first = Vec::new();
        // Encrypted pages must be decoded before detecting their image format.
        while first.len() < 16 || xor_key.is_some() {
            let Some(chunk) = self.network(response.chunk()).await? else {
                break;
            };
            if first.len().saturating_add(chunk.len()) > crate::proxy::MAX_IMAGE_BYTES {
                return Err("Download image exceeds the size limit".into());
            }
            first.extend_from_slice(&chunk);
        }
        if let Some(key) = xor_key {
            crate::proxy::xor_decode_bytes(&mut first, key)?;
        }
        if crate::proxy::looks_like_html(&first) {
            return Err("Download response is not a supported image".into());
        }
        let ext = image_extension(&response, &first)
            .ok_or("Download response is not a supported image")?;
        let name = format!("{index:04}.{ext}");
        self.write_response(&name, response, &first, false).await?;
        Ok(name)
    }

    async fn video(
        &self,
        url: &Url,
        headers: &header::HeaderMap,
    ) -> Result<OfflineContent, Failure> {
        self.retrying(|| self.fetch_video(url, headers)).await
    }

    async fn fetch_video(&self, url: &Url, headers: &header::HeaderMap) -> Result<OfflineContent, Failure> {
        let (permit, mut response) = self.request(url, headers).await?;
        let mut first = Vec::new();
        while first.len() < 12 {
            let Some(chunk) = self.network(response.chunk()).await? else {
                break;
            };
            first.extend_from_slice(&chunk);
        }
        if first
            .strip_prefix(b"\xef\xbb\xbf")
            .unwrap_or(&first)
            .starts_with(b"#EXTM3U")
            || matches!(
                content_type(&response),
                "application/vnd.apple.mpegurl"
                    | "application/x-mpegurl"
                    | "audio/mpegurl"
                    | "audio/x-mpegurl"
            )
        {
            // Each file was already retried on its own.
            return self.hls(url, permit, response, first, headers).await.map_err(|failure| match failure {
                Failure::Transient { message, .. } => Failure::Final(message),
                failure => failure,
            });
        }
        if matches!(
            content_type(&response),
            "text/html" | "application/json" | "text/plain"
        ) {
            return Err("Download response is not a video".into());
        }
        let length = response.content_length().unwrap_or(0);
        self.progress(true, |task| task.total = length);
        let video = "episode.mp4".to_owned();
        let bytes = self.write_response(&video, response, &first, true).await?;
        self.progress(false, |task| task.total = bytes);
        Ok(OfflineContent::Anime {
            video,
            assets: Vec::new(),
        })
    }

    /// The file gets its name only when it is complete.
    async fn write_response(
        &self,
        name: &str,
        mut response: Response,
        initial: &[u8],
        byte_progress: bool,
    ) -> Result<u64, Failure> {
        let partial = self.staging.join(format!("{name}.tmp"));
        let mut bytes = 0;
        let result = async {
            let mut file = tokio::fs::File::create(&partial).await.map_err(io_error)?;
            file.write_all(initial).await.map_err(io_error)?;
            bytes = initial.len() as u64;
            self.add_bytes(bytes, byte_progress);
            while let Some(chunk) = self.network(response.chunk()).await? {
                file.write_all(&chunk).await.map_err(io_error)?;
                let length = chunk.len() as u64;
                bytes += length;
                self.add_bytes(length, byte_progress);
            }
            if bytes == 0 {
                return Err(Failure::transient("Download response was empty"));
            }
            file.flush().await.map_err(io_error)?;
            drop(file);
            tokio::fs::rename(&partial, self.staging.join(name)).await.map_err(io_error)?;
            Ok(())
        }
        .await;
        if let Err(failure) = result {
            let _ = tokio::fs::remove_file(&partial).await;
            self.progress(false, |task| {
                task.bytes_downloaded = task.bytes_downloaded.saturating_sub(bytes);
                if byte_progress {
                    task.progress = task.progress.saturating_sub(bytes);
                }
            });
            return Err(failure);
        }
        Ok(bytes)
    }

    fn add_bytes(&self, bytes: u64, byte_progress: bool) {
        self.progress(false, |task| {
            task.bytes_downloaded += bytes;
            if byte_progress {
                task.progress += bytes;
            }
        });
    }
}

fn io_error(error: io::Error) -> String {
    format!("Download file operation failed: {error}")
}

fn content_type(response: &Response) -> &str {
    response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
}

fn image_extension(response: &Response, first: &[u8]) -> Option<&'static str> {
    if first.starts_with(b"\xff\xd8\xff") {
        return Some("jpg");
    }
    if first.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("png");
    }
    if first.starts_with(b"GIF87a") || first.starts_with(b"GIF89a") {
        return Some("gif");
    }
    if first.starts_with(b"RIFF") && first.get(8..12) == Some(b"WEBP") {
        return Some("webp");
    }
    match content_type(response) {
        "image/jpeg" | "image/jpg" => Some("jpg"),
        "image/png" => Some("png"),
        "image/gif" => Some("gif"),
        "image/webp" => Some("webp"),
        "image/avif" => Some("avif"),
        "image/bmp" => Some("bmp"),
        "image/tiff" => Some("tiff"),
        "image/svg+xml" => Some("svg"),
        "image/jxl" => Some("jxl"),
        "" | "application/octet-stream" => match url_extension(response.url()) {
            "jpg" | "jpeg" => Some("jpg"),
            "png" => Some("png"),
            "webp" => Some("webp"),
            "avif" => Some("avif"),
            "gif" => Some("gif"),
            "bmp" => Some("bmp"),
            "tif" | "tiff" => Some("tiff"),
            "svg" => Some("svg"),
            "jxl" => Some("jxl"),
            _ => None,
        },
        _ => None,
    }
}

fn url_extension(url: &Url) -> &str {
    url.path()
        .rsplit('/')
        .next()
        .and_then(|part| part.rsplit_once('.'))
        .map_or("", |(_, ext)| ext)
}

const HLS_PLAYLIST_LIMIT: usize = 8 * 1024 * 1024;
const HLS_RESOURCE_LIMIT: usize = 50000;

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum HlsKind {
    Playlist,
    Segment,
    Key,
}

#[derive(Default)]
struct HlsResources {
    names: HashMap<(Url, HlsKind), String>,
    updates: Vec<(Url, HlsKind, String)>,
}

impl HlsResources {
    fn localize(&mut self, base: &Url, uri: &str, kind: HlsKind) -> Result<String, String> {
        if uri.contains("{$") {
            return Err("HLS playlist variables are unsupported".into());
        }
        let url = base.join(uri).map_err(|_| "Invalid HLS resource URL")?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err("HLS resource URLs must use HTTP or HTTPS".into());
        }
        let key = (url.clone(), kind);
        if let Some(name) = self.names.get(&key) {
            return Ok(name.clone());
        }
        let index = self.names.len();
        if index >= HLS_RESOURCE_LIMIT {
            return Err("HLS resource limit exceeded".into());
        }
        let ext = match kind {
            HlsKind::Playlist => "m3u8",
            HlsKind::Key => "key",
            HlsKind::Segment => match url_extension(&url) {
                ext @ ("ts" | "m4s" | "mp4" | "m4a" | "aac" | "mp3" | "vtt" | "webvtt" | "ac3"
                | "ec3") => ext,
                _ => "bin",
            },
        };
        let name = format!("asset-{index:05}.{ext}");
        self.names.insert(key, name.clone());
        self.updates.push((url, kind, name.clone()));
        Ok(name)
    }
}

impl Job<'_> {
    async fn hls(
        &self,
        requested_url: &Url,
        permit: Permit,
        response: Response,
        first: Vec<u8>,
        headers: &header::HeaderMap,
    ) -> Result<OfflineContent, Failure> {
        let video = "episode.m3u8".to_owned();
        let mut resources = HlsResources::default();
        let mut assets = Vec::new();
        self.progress(true, |task| task.total = 1);
        let (playlist, base) = self.read_playlist(response, first).await?;
        drop(permit);
        self.save_playlist(&video, &playlist, &base, &mut resources).await?;
        self.progress(false, |task| task.progress += 1);
        let mut cross_origin_headers = headers.clone();
        cross_origin_headers.remove(header::AUTHORIZATION);
        cross_origin_headers.remove(header::COOKIE);
        cross_origin_headers.remove(header::PROXY_AUTHORIZATION);
        while let Some((url, kind, name)) = resources.updates.pop() {
            let request_headers = if url.origin() == requested_url.origin() {
                headers
            } else {
                &cross_origin_headers
            };
            if kind == HlsKind::Playlist {
                let (playlist, base) = self
                    .retrying(|| async {
                        let (_permit, response) = self.request(&url, request_headers).await?;
                        self.read_playlist(response, Vec::new()).await
                    })
                    .await?;
                self.save_playlist(&name, &playlist, &base, &mut resources).await?;
            } else if !self.reuse(&name, &url) {
                let length = self
                    .retrying(|| async {
                        let (_permit, response) = self.request(&url, request_headers).await?;
                        self.write_response(&name, response, &[], false).await
                    })
                    .await?;
                if kind == HlsKind::Key && length != 16 {
                    return Err("Invalid AES-128 HLS key length".into());
                }
                self.finished.lock().unwrap().insert(name.clone(), url);
                self.progressed.store(true, Ordering::Relaxed);
            }
            assets.push(name);
            self.progress(false, |task| task.progress += 1);
        }
        Ok(OfflineContent::Anime { video, assets })
    }

    /// Whether the file was completed before a pause.
    fn reuse(&self, name: &str, url: &Url) -> bool {
        if self.finished.lock().unwrap().get(name) != Some(url) {
            return false;
        }
        let Ok(file) = fs::metadata(self.staging.join(name)) else { return false };
        self.add_bytes(file.len(), false);
        true
    }

    async fn read_playlist(&self, mut response: Response, mut bytes: Vec<u8>) -> Result<(String, Url), Failure> {
        while let Some(chunk) = self.network(response.chunk()).await? {
            if bytes.len() + chunk.len() > HLS_PLAYLIST_LIMIT {
                return Err("HLS playlist is too large".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        self.add_bytes(bytes.len() as u64, false);
        let playlist = String::from_utf8(bytes).map_err(|_| "HLS playlist is not UTF-8")?;
        Ok((playlist, response.url().clone()))
    }

    async fn save_playlist(
        &self,
        name: &str,
        playlist: &str,
        base: &Url,
        resources: &mut HlsResources,
    ) -> Result<(), Failure> {
        let rewritten = rewrite_playlist(playlist, base, resources, name == "episode.m3u8")?;
        self.progress(false, |task| task.total = 1 + resources.names.len() as u64);
        Ok(tokio::fs::write(self.staging.join(name), rewritten).await.map_err(io_error)?)
    }
}

fn rewrite_playlist(
    playlist: &str,
    base: &Url,
    resources: &mut HlsResources,
    allow_master: bool,
) -> Result<String, String> {
    let mut lines = playlist
        .trim_start_matches('\u{feff}')
        .lines()
        .map(str::trim);
    if lines.next() != Some("#EXTM3U") {
        return Err("Invalid HLS playlist".into());
    }
    let lines: Vec<_> = lines.filter(|line| !line.is_empty()).collect();
    if lines.iter().any(|line| line.starts_with("#EXT-X-DEFINE:")) {
        return Err("HLS playlist variables are unsupported".into());
    }
    let mut output = String::from("#EXTM3U\n");
    if let Some(index) = lines
        .iter()
        .position(|line| line.starts_with("#EXT-X-STREAM-INF:"))
    {
        if !allow_master {
            return Err("HLS renditions must contain media segments".into());
        }
        let variant = lines[index];
        let uri = lines
            .get(index + 1)
            .filter(|line| !line.starts_with('#'))
            .ok_or("Missing HLS variant URI")?;
        let variant_attrs = hls_attributes(variant);
        for line in &lines {
            if line.starts_with("#EXT-X-MEDIA:") {
                let attrs = hls_attributes(line);
                let rendition_type = attribute(&attrs, "TYPE").unwrap_or_default();
                let group = attribute(&attrs, "GROUP-ID");
                if group.is_some() && attribute(&variant_attrs, rendition_type) == group {
                    append_line(
                        &mut output,
                        &rewrite_hls_uri(line, base, HlsKind::Playlist, resources)?,
                    );
                }
            } else if line.starts_with("#EXT-X-SESSION-KEY:") {
                append_line(&mut output, &rewrite_hls_key(line, base, resources)?);
            } else if is_hls_shared_tag(line) {
                append_line(&mut output, line);
            }
        }
        append_line(&mut output, variant);
        append_line(
            &mut output,
            &resources.localize(base, uri, HlsKind::Playlist)?,
        );
        return Ok(output);
    }
    if !lines.contains(&"#EXT-X-ENDLIST") {
        return Err("Only finished HLS episodes can be downloaded".into());
    }
    if !lines.iter().any(|line| !line.starts_with('#')) {
        return Err("HLS playlist does not contain any segments".into());
    }
    for line in lines {
        let tag = line.split(':').next().unwrap_or_default();
        let local = match tag {
            "#EXT-X-KEY" => rewrite_hls_key(line, base, resources)?,
            "#EXT-X-MAP" => rewrite_hls_uri(line, base, HlsKind::Segment, resources)?,
            // Finished LL-HLS playlists already include the full segments.
            "#EXT-X-PART"
            | "#EXT-X-PART-INF"
            | "#EXT-X-PRELOAD-HINT"
            | "#EXT-X-RENDITION-REPORT"
            | "#EXT-X-SERVER-CONTROL" => continue,
            "#EXT-X-SKIP" => return Err("HLS delta playlists are unsupported".into()),
            _ if !line.starts_with('#') => resources.localize(base, line, HlsKind::Segment)?,
            _ if is_hls_shared_tag(line)
                || matches!(
                    tag,
                    "#EXTINF"
                        | "#EXT-X-TARGETDURATION"
                        | "#EXT-X-MEDIA-SEQUENCE"
                        | "#EXT-X-DISCONTINUITY-SEQUENCE"
                        | "#EXT-X-ENDLIST"
                        | "#EXT-X-PLAYLIST-TYPE"
                        | "#EXT-X-I-FRAMES-ONLY"
                        | "#EXT-X-BYTERANGE"
                        | "#EXT-X-DISCONTINUITY"
                        | "#EXT-X-PROGRAM-DATE-TIME"
                        | "#EXT-X-GAP"
                ) =>
            {
                line.to_owned()
            }
            _ => continue,
        };
        append_line(&mut output, &local);
    }
    Ok(output)
}

fn is_hls_shared_tag(line: &str) -> bool {
    line.starts_with("#EXT-X-VERSION:") || line == "#EXT-X-INDEPENDENT-SEGMENTS"
}

fn append_line(output: &mut String, line: &str) {
    output.push_str(line);
    output.push('\n');
}

fn hls_attributes(line: &str) -> Vec<(&str, &str)> {
    let mut quoted = false;
    line.split_once(':')
        .map_or("", |(_, attrs)| attrs)
        .split(|ch| {
            if ch == '"' {
                quoted = !quoted;
            }
            ch == ',' && !quoted
        })
        .filter_map(|attr| attr.split_once('='))
        .map(|(key, value)| (key.trim(), value.trim()))
        .collect()
}

fn attribute<'a>(attrs: &[(&str, &'a str)], key: &str) -> Option<&'a str> {
    attrs
        .iter()
        .find(|(name, _)| *name == key)
        .map(|(_, value)| value.trim_matches('"'))
}

fn rewrite_hls_key(line: &str, base: &Url, resources: &mut HlsResources) -> Result<String, String> {
    let attrs = hls_attributes(line);
    match attribute(&attrs, "METHOD") {
        Some("NONE") => Ok(line.to_owned()),
        Some("AES-128") if attribute(&attrs, "KEYFORMAT").unwrap_or("identity") == "identity" => {
            if attribute(&attrs, "URI").is_none() {
                return Err("Missing HLS key URI".into());
            }
            rewrite_hls_uri(line, base, HlsKind::Key, resources)
        }
        _ => Err("Unsupported HLS encryption method".into()),
    }
}

fn rewrite_hls_uri(
    line: &str,
    base: &Url,
    kind: HlsKind,
    resources: &mut HlsResources,
) -> Result<String, String> {
    let attrs = hls_attributes(line);
    let Some(uri) = attribute(&attrs, "URI") else {
        return Ok(line.to_owned());
    };
    let local = resources.localize(base, uri, kind)?;
    let (tag, _) = line.split_once(':').ok_or("Invalid HLS URI attribute")?;
    let rewritten = attrs
        .into_iter()
        .map(|(key, value)| {
            if key == "URI" {
                format!("URI=\"{local}\"")
            } else {
                format!("{key}={value}")
            }
        })
        .collect::<Vec<_>>()
        .join(",");
    Ok(format!("{tag}:{rewritten}"))
}

pub fn compute_storage_stats(data_dir: &Path) -> StorageStats {
    let (available_bytes, total_bytes) = filesystem_space(data_dir).unwrap_or_default();
    StorageStats {
        data_dir: data_dir.to_string_lossy().into_owned(),
        cache_bytes: tree_bytes(&data_dir.join("cache")),
        downloads_bytes: tree_bytes(&data_dir.join("downloads")),
        db_bytes: ["kaniyomi.db", "kaniyomi.db-wal", "kaniyomi.db-shm"]
            .iter()
            .map(|file| tree_bytes(&data_dir.join(file)))
            .sum(),
        available_bytes,
        total_bytes,
    }
}

pub fn clear_chapter_cache(data_dir: &Path) -> Result<u64, String> {
    let cache = data_dir.join("cache");
    match fs::symlink_metadata(&cache) {
        Ok(metadata) if metadata.is_dir() => {}
        Ok(_) => return Err("Chapter cache path is not a directory".into()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error.to_string()),
    }
    fs::read_dir(cache)
        .map_err(|error| error.to_string())?
        .try_fold(0u64, |bytes, entry| {
            Ok(bytes + delete_cache_entry(&entry?.path())?)
        })
        .map_err(|error: io::Error| format!("Could not clear chapter cache: {error}"))
}

fn delete_cache_entry(path: &Path) -> io::Result<u64> {
    let result: io::Result<u64> = (|| {
        let metadata = fs::symlink_metadata(path)?;
        if metadata.is_dir() {
            let bytes = fs::read_dir(path)?.try_fold(0u64, |bytes, entry| {
                Ok::<_, io::Error>(bytes + delete_cache_entry(&entry?.path())?)
            })?;
            fs::remove_dir(path)?;
            Ok(bytes)
        } else {
            #[cfg(windows)]
            {
                use std::os::windows::fs::FileTypeExt;
                if metadata.file_type().is_symlink_dir() {
                    fs::remove_dir(path)?;
                    return Ok(0);
                }
            }
            fs::remove_file(path)?;
            Ok(if metadata.is_file() {
                metadata.len()
            } else {
                0
            })
        }
    })();
    match result {
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(0),
        result => result,
    }
}

fn tree_bytes(path: &Path) -> u64 {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return 0;
    };
    if metadata.is_file() {
        return metadata.len();
    }
    if metadata.is_dir() {
        return fs::read_dir(path)
            .into_iter()
            .flatten()
            .flatten()
            .map(|entry| tree_bytes(&entry.path()))
            .sum();
    }
    0
}

/// Available and total bytes of the file system that holds `path`.
pub(crate) fn filesystem_space(path: &Path) -> Option<(u64, u64)> {
    let path = path
        .ancestors()
        .find_map(|ancestor| fs::canonicalize(ancestor).ok())?;
    platform_space(&path)
}

#[cfg(unix)]
fn platform_space(path: &Path) -> Option<(u64, u64)> {
    use std::process::Command;

    // GNU and Android stat provide the actual filesystem block size.
    if let Ok(output) = Command::new("stat")
        .args(["-f", "-c", "%a %b %S"])
        .arg(path)
        .env("LC_ALL", "C")
        .output()
    {
        if output.status.success() {
            let mut numbers = std::str::from_utf8(&output.stdout)
                .ok()?
                .split_whitespace()
                .map(str::parse::<u64>);
            if let (Some(Ok(available)), Some(Ok(total)), Some(Ok(block))) =
                (numbers.next(), numbers.next(), numbers.next())
            {
                return Some((available.checked_mul(block)?, total.checked_mul(block)?));
            }
        }
    }
    let output = Command::new("df")
        .args(["-k", "-P"])
        .arg(path)
        .env("LC_ALL", "C")
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let line = std::str::from_utf8(&output.stdout).ok()?.lines().nth(1)?;
    // Device names can contain spaces. Find the POSIX capacity column,
    // then read the three block counts immediately before it.
    let columns: Vec<_> = line.split_whitespace().collect();
    for counts in columns.windows(4).skip(1) {
        if let [total, used, available, capacity] = counts {
            if capacity
                .strip_suffix('%')
                .and_then(|value| value.parse::<u64>().ok())
                .is_some()
                && used.parse::<u64>().is_ok()
            {
                let total = total.parse::<u64>().ok()?.checked_mul(1024)?;
                let available = available.parse::<i64>().ok()?.max(0) as u64;
                return Some((available.checked_mul(1024)?, total));
            }
        }
    }
    None
}

#[cfg(windows)]
fn platform_space(path: &Path) -> Option<(u64, u64)> {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "kernel32")]
    extern "system" {
        fn GetDiskFreeSpaceExW(
            directory: *const u16,
            available: *mut u64,
            total: *mut u64,
            free: *mut u64,
        ) -> i32;
    }

    let directory: Vec<_> = path
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let (mut available, mut total) = (0, 0);
    // The directory is null-terminated and the two outputs are writable u64s.
    let success = unsafe {
        GetDiskFreeSpaceExW(
            directory.as_ptr(),
            &mut available,
            &mut total,
            std::ptr::null_mut(),
        )
    };
    (success != 0).then_some((available, total))
}

#[cfg(not(any(unix, windows)))]
fn platform_space(_path: &Path) -> Option<(u64, u64)> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{http::StatusCode, routing::get, Router};
    use tempfile::tempdir;
    use tokio::task::JoinHandle;

    const JPEG: &[u8] = b"\xff\xd8\xffjpeg";
    const WEBP: &[u8] = b"RIFF0123WEBPwebp";
    const MP4: &[u8] = b"\0\0\0\x18ftypmp42download-test";

    async fn server(routes: Router) -> (String, JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let handle = tokio::spawn(async move { axum::serve(listener, routes).await.unwrap() });
        (base, handle)
    }

    fn manga(item: &str, base: &str, path: &str) -> EnqueueDownloadInput {
        EnqueueDownloadInput {
            media_id: "../manga:a".into(),
            source_id: "test-source".into(),
            media_type: "manga".into(),
            media_title: "Test manga".into(),
            media_url: "/manga/test".into(),
            item_url: item.into(),
            item_name: "Chapter 1".into(),
            pages: Some(vec![MangaPageInput {
                index: 3,
                image_url: format!("{base}{path}"),
                headers: None,
            }]),
            video_url: None,
            headers: None,
        }
    }

    fn anime(item: &str, base: &str, path: &str) -> EnqueueDownloadInput {
        EnqueueDownloadInput {
            media_id: "anime".into(),
            media_type: "anime".into(),
            pages: None,
            video_url: Some(format!("{base}{path}")),
            ..manga(item, base, path)
        }
    }

    async fn until<T>(mut poll: impl FnMut() -> Option<T>) -> T {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Some(result) = poll() {
                    return result;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("download test timed out")
    }

    async fn status(manager: &DownloadManager, id: &str, status: &str) -> DownloadTask {
        until(|| {
            manager
                .list()
                .into_iter()
                .find(|task| task.id == id && task.status == status)
        })
        .await
    }

    #[tokio::test]
    async fn manga_download_reports_events_and_survives_a_restart() {
        let (base, http) = server(Router::new().route("/jpeg", get(|| async { JPEG })).route(
            "/webp",
            get(|headers: header::HeaderMap| async move {
                assert_eq!(headers["referer"], "https://reader.example/chapter");
                assert_eq!(headers["x-source"], "manga");
                assert!(!headers.contains_key("x-kaniyomi-xor-key"));
                let mut encrypted = WEBP.to_vec();
                for (byte, mask) in encrypted.iter_mut().zip([0xa1, 0xff, 0x03].into_iter().cycle()) {
                    *byte ^= mask;
                }
                encrypted
            }),
        ))
        .await;
        let storage = tempdir().unwrap();
        let (events, mut received) = mpsc::unbounded_channel();
        let manager = Arc::new(DownloadManager::new(
            storage.path().into(),
            Client::new(),
            HostGuard::new(None),
            Some(Arc::new(move |event, payload| {
                events.send((event.to_owned(), payload)).unwrap();
            })),
        ));
        let mut input = manga("../../chapter?query=3", &base, "/webp");
        input.headers = Some(BTreeMap::from([
            ("Referer".into(), "https://reader.example".into()),
            ("X-Source".into(), "manga".into()),
        ]));
        let pages = input.pages.as_mut().unwrap();
        pages[0].headers = Some(BTreeMap::from([
            ("referer".into(), "https://reader.example/chapter".into()),
            ("X-Kaniyomi-Xor-Key".into(), "a1ff03".into()),
        ]));
        pages.push(MangaPageInput {
            index: 1,
            image_url: format!("{base}/jpeg"),
            headers: None,
        });

        let queued = manager.enqueue(input.clone()).unwrap();
        assert_eq!(queued.status, "queued");
        assert_eq!(manager.enqueue(input.clone()).unwrap().id, queued.id);
        let finished = status(&manager, &queued.id, "completed").await;
        assert_eq!((finished.progress, finished.total), (2, 2));
        assert_eq!(finished.bytes_downloaded, (JPEG.len() + WEBP.len()) as u64);

        let mut statuses = Vec::new();
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some((name, payload)) = received.recv().await {
                assert_eq!(name, EVENT);
                assert_eq!(payload["id"], queued.id);
                assert_eq!(payload["type"], "manga");
                statuses.push(payload["status"].as_str().unwrap().to_owned());
                if statuses.last().unwrap() == "completed" {
                    break;
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(statuses.first().unwrap(), "queued");
        assert!(statuses.iter().any(|status| status == "downloading"));
        assert_eq!(statuses.last().unwrap(), "completed");

        drop(manager);
        http.abort();
        let reopened = DownloadManager::new(storage.path().into(), Client::new(), HostGuard::new(None), None);
        assert_eq!(reopened.list()[0].status, "completed");
        let paths = reopened
            .get_local_pages(&input.media_id, &input.item_url)
            .unwrap();
        assert!(paths[0].starts_with(storage.path().join("downloads")));
        assert_eq!(paths[0].file_name().unwrap(), "0000.jpg");
        assert_eq!(paths[1].file_name().unwrap(), "0001.webp");
        assert_eq!(fs::read(&paths[0]).unwrap(), JPEG);
        assert_eq!(fs::read(&paths[1]).unwrap(), WEBP);
        assert_eq!(
            reopened.downloaded_media_ids(),
            vec![input.media_id.clone()]
        );
        assert!(reopened
            .get_local_video(&input.media_id, &input.item_url)
            .is_none());
        reopened.clear(Some("failed")).unwrap();
        assert_eq!(reopened.list().len(), 1);
        reopened.clear(Some("completed")).unwrap();
        assert!(reopened.list().is_empty());
        assert!(!paths[0].exists());
        assert!(reopened.downloaded_media_ids().is_empty());
        assert!(
            DownloadManager::new(storage.path().into(), Client::new(), HostGuard::new(None), None)
                .list()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn running_and_waiting_tasks_can_be_canceled() {
        let (base, http) = server(
            Router::new()
                .route("/page", get(|| async { JPEG }))
                .route("/wait", get(|| async { std::future::pending::<StatusCode>().await })),
        )
        .await;
        let storage = tempdir().unwrap();
        let manager = Arc::new(DownloadManager::new(
            storage.path().into(),
            Client::new(),
            HostGuard::new(None),
            None,
        ));
        let mut input = manga("first", &base, "/wait");
        input.pages.as_mut().unwrap().push(MangaPageInput {
            index: 1,
            image_url: format!("{base}/page"),
            headers: None,
        });
        let first = manager.enqueue(input).unwrap();
        let other_site = EnqueueDownloadInput { source_id: "other".into(), ..manga("second", &base, "/wait") };
        let second = manager.enqueue(other_site).unwrap();
        until(|| {
            manager.list().into_iter().find(|task| task.id == first.id && task.progress == 1)
        }).await;
        status(&manager, &second.id, "downloading").await;
        let third = manager.enqueue(manga("third", &base, "/wait")).unwrap();
        assert_eq!(manager.list()[2].status, "queued");
        manager.cancel(&third.id).unwrap();
        manager.cancel(&first.id).unwrap();
        until(|| {
            let state = manager.0.state.lock().unwrap();
            (!state.active.contains_key(&first.id) && !state.active.contains_key(&third.id))
                .then_some(())
        })
        .await;
        assert!(!side_path(&manager.0.item_dir(&first), STAGING).exists());
        let paused = status(&manager, &first.id, "paused").await;
        assert_eq!((paused.progress, paused.bytes_downloaded), (0, 0));
        let persisted = read_queue(&manager.0.root).unwrap().remove(0).task;
        assert_eq!((persisted.progress, persisted.bytes_downloaded), (0, 0));
        let states: Vec<_> = manager.list().into_iter().map(|task| task.status).collect();
        assert_eq!(states, ["paused", "downloading", "paused"]);
        assert!(manager
            .get_local_pages(&first.media_id, &first.item_url)
            .is_none());
        manager.clear(None).unwrap();
        until(|| {
            manager
                .0
                .state
                .lock()
                .unwrap()
                .active
                .is_empty()
                .then_some(())
        })
        .await;
        assert!(manager.list().is_empty());
        http.abort();
    }

    #[tokio::test]
    async fn chapters_fetch_at_most_two_pages_and_emit_intermediate_progress() {
        use std::sync::atomic::AtomicUsize;

        let started = Arc::new(AtomicUsize::new(0));
        let gate = Arc::new(Semaphore::new(0));
        let (base, http) = server(Router::new().route(
            "/page",
            get({
                let started = started.clone();
                let gate = gate.clone();
                move || {
                    let started = started.clone();
                    let gate = gate.clone();
                    async move {
                        started.fetch_add(1, Ordering::Relaxed);
                        gate.acquire().await.unwrap().forget();
                        JPEG
                    }
                }
            }),
        ))
        .await;
        let dir = tempdir().unwrap();
        let (events, mut received) = mpsc::unbounded_channel();
        let manager = Arc::new(DownloadManager::new(
            dir.path().into(),
            Client::new(),
            HostGuard::new(None),
            Some(Arc::new(move |_, payload| {
                let _ = events.send(payload);
            })),
        ));
        let mut input = manga("chapter", &base, "/page");
        input.pages = Some(
            (0..9)
                .map(|index| MangaPageInput {
                    index,
                    image_url: format!("{base}/page?index={index}"),
                    headers: None,
                })
                .collect(),
        );
        let task = manager.enqueue(input).unwrap();
        until(|| (started.load(Ordering::Relaxed) >= 2).then_some(())).await;
        tokio::time::sleep(PROGRESS_INTERVAL + Duration::from_millis(10)).await;
        assert_eq!(started.load(Ordering::Relaxed), 2);
        gate.add_permits(2);
        until(|| (started.load(Ordering::Relaxed) == 4).then_some(())).await;
        tokio::time::timeout(Duration::from_secs(5), async {
            while let Some(payload) = received.recv().await {
                if payload["status"] == "downloading" && payload["bytesDownloaded"] == JPEG.len() {
                    return;
                }
            }
            panic!("progress event channel closed");
        })
        .await
        .unwrap();
        gate.add_permits(7);
        let completed = status(&manager, &task.id, "completed").await;
        assert_eq!((completed.progress, completed.total), (9, 9));
        http.abort();
    }

    #[tokio::test]
    async fn restart_recovers_interrupted_and_queued_tasks() {
        let (base, http) = server(Router::new().route("/page", get(|| async { JPEG }))).await;
        let storage = tempdir().unwrap();
        let root = storage.path().join("downloads");
        let (interrupted_id, queued_id) = std::thread::spawn({
            let storage = storage.path().to_path_buf();
            let base = base.clone();
            move || {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()
                    .unwrap();
                let ids = runtime.block_on(async {
                    let manager = Arc::new(DownloadManager::new(storage, Client::new(), HostGuard::new(None), None));
                    let permits = manager.0.slots.acquire_many(ACTIVE_SITES as u32).await.unwrap();
                    let interrupted = manager
                        .enqueue(manga("interrupted", &base, "/page"))
                        .unwrap();
                    let queued = manager.enqueue(manga("queued", &base, "/page")).unwrap();
                    let staging = side_path(&manager.0.item_dir(&interrupted), STAGING);
                    fs::create_dir_all(&staging).unwrap();
                    fs::write(staging.join("orphan.bin"), b"incomplete").unwrap();
                    // Reproduce the persisted state that would exist at abrupt process exit.
                    let mut state = manager.0.state.lock().unwrap();
                    state.entries[0].task.status = "downloading".into();
                    state.entries[0].task.bytes_downloaded = 100;
                    save_queue(&manager.0.root, &state.entries).unwrap();
                    drop(permits);
                    (interrupted.id, queued.id)
                });
                drop(runtime);
                ids
            }
        })
        .join()
        .unwrap();
        let queue = read_queue(&root).unwrap();
        assert_eq!(queue[0].task.status, "downloading");
        assert_eq!(queue[1].task.status, "queued");
        let manager = DownloadManager::new(storage.path().into(), Client::new(), HostGuard::new(None), None);
        let first = status(&manager, &interrupted_id, "completed").await;
        status(&manager, &queued_id, "completed").await;
        assert_eq!(first.bytes_downloaded, JPEG.len() as u64);
        assert!(!manager.0.item_dir(&first).join("orphan.bin").exists());
        http.abort();
    }

    #[tokio::test]
    async fn anime_downloads_direct_video_and_rewrites_hls_assets() {
        let (base, http) = server(Router::new()
            .route("/movie", get(|| async { MP4 }))
            .route("/master", get(|| async { "#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID=\"aud\",NAME=\"Spanish, Latin America\",URI=\"hls/audio.m3u8\"\n#EXT-X-STREAM-INF:BANDWIDTH=90000,AUDIO=\"aud\"\nhls/video.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nmissing.m3u8\n" }))
            .route("/hls/video.m3u8", get(|| async { "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-KEY:METHOD=AES-128,URI=\"key\"\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:4,\nseg.m4s\n#EXT-X-ENDLIST\n" }))
            .route("/hls/audio.m3u8", get(|| async { "#EXTM3U\n#EXTINF:4,\naudio.aac\n#EXT-X-ENDLIST\n" }))
            .route("/hls/key", get(|| async { "1234567890123456" }))
            .route("/hls/init.mp4", get(|| async { "init" }))
            .route("/hls/seg.m4s", get(|| async { "segment" }))
            .route("/hls/audio.aac", get(|| async { "audio" }))).await;
        let storage = tempdir().unwrap();
        let manager = Arc::new(DownloadManager::new(
            storage.path().into(),
            Client::new(),
            HostGuard::new(None),
            None,
        ));
        let direct = manager.enqueue(anime("mp4", &base, "/movie")).unwrap();
        let hls = manager.enqueue(anime("hls", &base, "/master")).unwrap();
        let direct = status(&manager, &direct.id, "completed").await;
        let hls = status(&manager, &hls.id, "completed").await;
        http.abort();

        let path = manager
            .get_local_video(&direct.media_id, &direct.item_url)
            .unwrap();
        assert_eq!(path.file_name().unwrap(), "episode.mp4");
        assert_eq!(fs::read(path).unwrap(), MP4);
        let path = manager
            .get_local_video(&hls.media_id, &hls.item_url)
            .unwrap();
        assert_eq!(path.file_name().unwrap(), "episode.m3u8");
        let playlist = fs::read_to_string(&path).unwrap();
        assert!(playlist.contains("NAME=\"Spanish, Latin America\""));
        assert!(!playlist.contains("missing.m3u8"));
        let dir = path.parent().unwrap();
        for local in ["asset-00000.m3u8", "asset-00001.m3u8"] {
            let rendition = fs::read_to_string(dir.join(local)).unwrap();
            assert!(rendition.contains("#EXT-X-ENDLIST"));
            assert!(!rendition.contains("http"));
        }
        let manifest = read_manifest(dir).unwrap();
        let OfflineContent::Anime { assets, .. } = manifest.content else {
            panic!("missing HLS assets")
        };
        assert_eq!(assets.len(), 6);
        assert_eq!((hls.progress, hls.total), (7, 7));
    }

    #[tokio::test]
    async fn failures_can_be_cleared() {
        let (base, http) =
            server(Router::new().route("/error", get(|| async { StatusCode::FORBIDDEN }))).await;
        let storage = tempdir().unwrap();
        let manager = Arc::new(DownloadManager::new(
            storage.path().into(),
            Client::new(),
            HostGuard::new(None),
            None,
        ));
        let task = manager.enqueue(manga("missing", &base, "/error")).unwrap();
        let failed = status(&manager, &task.id, "failed").await;
        assert!(failed.error.unwrap().contains("403"));
        let staging = side_path(&manager.0.item_dir(&task), STAGING);
        assert!(staging.exists());
        manager.clear(Some("failed")).unwrap();
        assert!(manager.list().is_empty());
        assert!(!staging.exists());
        http.abort();
    }

    #[tokio::test]
    async fn clearing_by_id_spares_tasks_queued_later() {
        let (base, http) =
            server(Router::new().route("/error", get(|| async { StatusCode::FORBIDDEN }))).await;
        let storage = tempdir().unwrap();
        let manager = Arc::new(DownloadManager::new(
            storage.path().into(),
            Client::new(),
            HostGuard::new(None),
            None,
        ));
        let planned = manager.enqueue(manga("planned", &base, "/error")).unwrap();
        status(&manager, &planned.id, "failed").await;
        // Queued for the same title after the migration read the list.
        let later = manager.enqueue(manga("later", &base, "/error")).unwrap();
        status(&manager, &later.id, "failed").await;
        let media_id = planned.media_id.clone();
        manager.clear_matching(None, Some(&media_id), Some(std::slice::from_ref(&planned.id))).unwrap();
        let left: Vec<String> = manager.list().into_iter().map(|t| t.id).collect();
        assert_eq!(left, vec![later.id.clone()]);
        // An empty list clears nothing.
        manager.clear_matching(None, Some(&media_id), Some(&[])).unwrap();
        assert_eq!(manager.list().len(), 1);
        http.abort();
    }

    #[tokio::test]
    async fn bridge_pages_are_authorized_without_saving_or_leaking_the_token() {
        const TOKEN: &str = "s3cret-session";
        let _lock = crate::suwayomi::BRIDGE_TEST_LOCK.lock().await;
        let seen = Arc::new(Mutex::new(Vec::new()));
        let site = |seen: Arc<Mutex<Vec<_>>>| {
            Router::new().fallback(move |uri: axum::http::Uri, headers: header::HeaderMap| async move {
                let auth = headers.get(header::AUTHORIZATION).map(|value| value.to_str().unwrap().to_owned());
                let refused = uri.path().contains("/api/v1/manga/") && auth.as_deref() != Some("Bearer s3cret-session");
                seen.lock().unwrap().push((uri.path().to_owned(), auth.is_some()));
                if refused { Err(StatusCode::UNAUTHORIZED) } else { Ok(JPEG) }
            })
        };
        let (bridge, _) = server(site(seen.clone())).await;
        let (other, _) = server(site(seen.clone())).await;
        crate::suwayomi::set_bridge_auth(&format!("{bridge}/suwayomi"), TOKEN);

        let storage = tempdir().unwrap();
        let manager = manager_for(storage.path(), Client::new(), HostGuard::new(None));
        let page = |index, image_url| MangaPageInput { index, image_url, headers: None };
        let input = |item: &str| EnqueueDownloadInput {
            pages: Some(vec![
                page(0, format!("{bridge}/suwayomi/api/v1/manga/7/chapter/1/page/0")),
                page(1, format!("{bridge}/suwayomi-evil/1")),
                page(2, format!("{bridge}/suwayomi/../api/2")),
                page(3, format!("{other}/pages/3")),
                page(4, format!("{bridge}/suwayomi/api/v1/extension/install/evil.apk")),
            ]),
            ..manga(item, &bridge, "/")
        };
        let saved = || fs::read_to_string(storage.path().join("downloads").join(QUEUE)).unwrap();
        let task = manager.enqueue(input("works")).unwrap();
        // With the pages still pending, and with the download finished.
        assert!(saved().contains("/suwayomi/api/v1/manga/7") && !saved().contains(TOKEN));
        let done = status(&manager, &task.id, "completed").await;
        assert_eq!((done.progress, done.total), (5, 5));
        assert!(!saved().contains(TOKEN));
        let manifest = fs::read_to_string(manager.0.item_dir(&task).join(MANIFEST)).unwrap();
        assert!(!manifest.contains(TOKEN));
        let mut requests = std::mem::take(&mut *seen.lock().unwrap());
        requests.sort();
        let requests: Vec<_> = requests.iter().map(|(path, auth)| (path.as_str(), *auth)).collect();
        assert_eq!(
            requests,
            [
                ("/api/2", false),
                ("/pages/3", false),
                ("/suwayomi-evil/1", false),
                ("/suwayomi/api/v1/extension/install/evil.apk", false),
                ("/suwayomi/api/v1/manga/7/chapter/1/page/0", true),
            ]
        );

        // An expired session and no session at all say what to do, and are not retried. Without one,
        // the server is not even asked.
        for (item, token, requests) in [("expired", "old", 1), ("signed out", "", 0)] {
            crate::suwayomi::set_bridge_auth(&format!("{bridge}/suwayomi"), token);
            seen.lock().unwrap().clear();
            let one = EnqueueDownloadInput { pages: input(item).pages.map(|pages| pages[..1].to_vec()), ..input(item) };
            let task = manager.enqueue(one).unwrap();
            let error = status(&manager, &task.id, "failed").await.error.unwrap();
            assert!(error.contains("Comunidad") && error.contains("401"), "{error}");
            assert_eq!(seen.lock().unwrap().len(), requests);
        }
        // Signing in to Comunidad does not help with a server of the user.
        crate::suwayomi::set_bridge_auth(&bridge, "old");
        let own = EnqueueDownloadInput {
            pages: Some(vec![page(0, format!("{bridge}/api/v1/manga/7/chapter/1/page/0"))]),
            ..manga("own", &bridge, "/")
        };
        let task = manager.enqueue(own).unwrap();
        let error = status(&manager, &task.id, "failed").await.error.unwrap();
        assert_eq!(error, crate::BRIDGE_TOKEN_REJECTED);
        crate::suwayomi::set_bridge_auth("", "");

        // Anime Bridge links straight to the sites: downloads never send its token to bridge routes.
        crate::aniyomi::set_bridge_auth(&format!("{bridge}/aniyomi"), TOKEN);
        seen.lock().unwrap().clear();
        let task = manager.enqueue(manga("anime bridge", &bridge, "/aniyomi/api/extensions/install")).unwrap();
        status(&manager, &task.id, "completed").await;
        assert_eq!(*seen.lock().unwrap(), [("/aniyomi/api/extensions/install".to_owned(), false)]);
        crate::aniyomi::set_bridge_auth("", "");
    }

    /// Pages `/0` … `/{n-1}` of one chapter, whose links carry a token that changes.
    fn chapter(item: &str, base: &str, pages: u64, token: &str) -> EnqueueDownloadInput {
        let page = |index| MangaPageInput { index, image_url: format!("{base}/{index}?t={token}"), headers: None };
        EnqueueDownloadInput { pages: Some((0..pages).map(page).collect()), ..manga(item, base, "/") }
    }

    /// Answers `answer(page, times it was asked)`.
    async fn pages_server(
        answer: impl Fn(u32, usize) -> axum::response::Response + Clone + Send + Sync + 'static,
    ) -> (String, Arc<Mutex<Vec<u32>>>) {
        let asked = Arc::new(Mutex::new(Vec::new()));
        let log = asked.clone();
        let handler = move |axum::extract::Path(page): axum::extract::Path<u32>| async move {
            let times = {
                let mut log = log.lock().unwrap();
                log.push(page);
                log.iter().filter(|asked| **asked == page).count()
            };
            answer(page, times)
        };
        let (base, _) = server(Router::new().route("/{page}", get(handler))).await;
        (base, asked)
    }

    fn manager_for(dir: &Path, client: Client, guard: Arc<HostGuard>) -> Arc<DownloadManager> {
        Arc::new(DownloadManager::new(dir.into(), client, guard, None))
    }

    #[tokio::test]
    async fn a_failed_page_is_retried_and_a_new_attempt_keeps_the_others() {
        use axum::response::IntoResponse;

        let fixed = Arc::new(AtomicBool::new(false));
        let works = fixed.clone();
        let (base, asked) = pages_server(move |page, times| match page {
            1 if times == 1 => StatusCode::BAD_GATEWAY.into_response(),
            3 if !works.load(Ordering::Relaxed) => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
            _ => JPEG.into_response(),
        })
        .await;
        let count = |page| asked.lock().unwrap().iter().filter(|asked| **asked == page).count();
        let storage = tempdir().unwrap();
        let manager = manager_for(storage.path(), Client::new(), HostGuard::new(None));
        let task = manager.enqueue(chapter("chapter", &base, 4, "old")).unwrap();
        let failed = status(&manager, &task.id, "failed").await;
        assert!(failed.error.unwrap().contains("500"));
        assert_eq!((count(1), count(3)), (2, 1 + RETRIES as usize));
        let staging = side_path(&manager.0.item_dir(&task), STAGING);
        fs::write(staging.join("0003.jpg.tmp"), b"half").unwrap();

        fixed.store(true, Ordering::Relaxed);
        asked.lock().unwrap().clear();
        let task = manager.enqueue(chapter("chapter", &base, 4, "new")).unwrap();
        let done = status(&manager, &task.id, "completed").await;
        assert_eq!(*asked.lock().unwrap(), [3]);
        assert_eq!((done.progress, done.total, done.bytes_downloaded), (4, 4, 4 * JPEG.len() as u64));
        assert_eq!(manager.get_local_pages(&task.media_id, &task.item_url).unwrap().len(), 4);
        assert!(!staging.exists());
        let mut files: Vec<_> = fs::read_dir(manager.0.item_dir(&task))
            .unwrap()
            .map(|file| file.unwrap().file_name().into_string().unwrap())
            .filter(|name| !name.ends_with(".jpg"))
            .collect();
        files.sort();
        assert_eq!(files, ["manifest.json"]);
    }

    #[test]
    fn staged_pages_are_reused_only_for_the_same_chapter() {
        let dir = tempdir().unwrap();
        let staging = dir.path().join("chapter_tmp");
        let pages = |names: &[&str]| -> Vec<_> {
            let page = |(index, name): (usize, &&str)| MangaPageInput {
                index: index as _,
                image_url: format!("https://node.test/token/{name}"),
                headers: None,
            };
            names.iter().enumerate().map(page).collect()
        };
        let chapter = pages(&["a.jpg", "b.jpg", "c.jpg"]);
        assert_eq!(prepare_pages(&staging, &chapter).unwrap(), [None, None, None]);
        for (name, bytes) in [("0000.jpg", "page"), ("0001.jpg", ""), ("0002.jpg.tmp", "half"), ("0009.jpg", "page"), ("x", "?")] {
            fs::write(staging.join(name), bytes).unwrap();
        }
        assert_eq!(prepare_pages(&staging, &chapter).unwrap(), [Some("0000.jpg".to_owned()), None, None]);
        assert_eq!(fs::read_dir(&staging).unwrap().count(), 2);
        assert_eq!(prepare_pages(&staging, &pages(&["a.jpg", "z.jpg", "c.jpg"])).unwrap(), [None, None, None]);
        assert_eq!(fs::read_dir(&staging).unwrap().count(), 1);
    }

    #[tokio::test]
    async fn each_site_downloads_one_chapter_at_a_time() {
        let (base, http) = server(
            Router::new()
                .route("/wait", get(|| async { std::future::pending::<StatusCode>().await }))
                .route("/page", get(|| async { JPEG })),
        )
        .await;
        let storage = tempdir().unwrap();
        let manager = manager_for(storage.path(), Client::new(), HostGuard::new(None));
        let first = manager.enqueue(manga("first", &base, "/wait")).unwrap();
        let second = manager.enqueue(manga("second", &base, "/page")).unwrap();
        status(&manager, &first.id, "downloading").await;
        for site in 0..3 {
            let input = EnqueueDownloadInput { source_id: format!("site-{site}"), ..manga(&format!("{site}"), &base, "/page") };
            let other = manager.enqueue(input).unwrap();
            status(&manager, &other.id, "completed").await;
        }
        assert_eq!(status(&manager, &second.id, "queued").await.progress, 0);
        manager.cancel(&first.id).unwrap();
        status(&manager, &second.id, "completed").await;
        http.abort();
    }

    #[test]
    fn the_site_of_a_download_is_its_host_or_its_source() {
        let guard = HostGuard::new(None);
        for (base, site) in [
            ("https://www.Site.test", "site.test"),
            ("https://abc.mangadex.network", "mangadex.org"),
            ("https://uploads.mangadex.org", "mangadex.org"),
            ("http://127.0.0.1:47821", "source:test-source"),
        ] {
            assert_eq!(site_of(&guard, &manga("a", base, "/1")), site, "{base}");
            assert_eq!(site_of(&guard, &anime("a", base, "/1")), site, "{base}");
        }
    }

    #[tokio::test]
    async fn a_cooldown_pauses_the_chapter_without_losing_pages_or_blocking_others() {
        use axum::response::IntoResponse;

        let (base, asked) = pages_server(|page, times| match page {
            2 if times == 1 => (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "600")]).into_response(),
            _ => JPEG.into_response(),
        })
        .await;
        let port = Url::parse(&base).unwrap().port().unwrap();
        let address = std::net::SocketAddr::from(([127, 0, 0, 1], port));
        let client = Client::builder().resolve("site.test", address).resolve("other.test", address).build().unwrap();
        let guard = HostGuard::new(None);
        let storage = tempdir().unwrap();
        let manager = manager_for(storage.path(), client, guard.clone());

        let task = manager.enqueue(chapter("chapter", &format!("http://site.test:{port}"), 5, "t")).unwrap();
        let waiting = until(|| manager.list().into_iter().find(|task| task.status == "queued" && task.error.is_some())).await;
        assert!(waiting.error.unwrap().starts_with(&format!("[cooldown host=site.test:{port} until=")));
        let other = manager.enqueue(chapter("other", &format!("http://other.test:{port}"), 2, "t")).unwrap();
        status(&manager, &other.id, "completed").await;
        let limited = |asked: &[u32]| asked.iter().filter(|page| **page == 2).count();
        assert_eq!(limited(&asked.lock().unwrap()), 1);

        guard.advance(601_000);
        let done = status(&manager, &task.id, "completed").await;
        assert_eq!((done.progress, done.total, done.error), (5, 5, None));
        let asked = asked.lock().unwrap();
        assert_eq!(limited(&asked), 2);
        // Pages 0 and 1 of both chapters: the finished ones were not asked for again.
        assert_eq!(asked.iter().filter(|page| **page < 2).count(), 4);
    }

    /// Serves the pages of `pages_server` as `site.test`, because local addresses are never limited.
    async fn limited_site(
        answer: impl Fn(u32, usize) -> axum::response::Response + Clone + Send + Sync + 'static,
    ) -> (String, Client, Arc<Mutex<Vec<u32>>>) {
        let (base, asked) = pages_server(answer).await;
        let port = Url::parse(&base).unwrap().port().unwrap();
        let client = Client::builder().resolve("site.test", ([127, 0, 0, 1], port).into()).build().unwrap();
        (format!("http://site.test:{port}"), client, asked)
    }

    fn limited_answer() -> axum::response::Response {
        use axum::response::IntoResponse;
        (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "600")]).into_response()
    }

    #[tokio::test]
    async fn a_long_queue_survives_many_cooldowns_of_its_site() {
        use axum::response::IntoResponse;
        use std::sync::atomic::AtomicUsize;

        const CHAPTERS: usize = 15;
        const PAGES: u64 = 6;
        let requests = Arc::new(AtomicUsize::new(0));
        let seen = requests.clone();
        // One of every five requests, whatever the page.
        let (base, client, asked) = limited_site(move |_, _| match seen.fetch_add(1, Ordering::SeqCst) % 5 {
            3 => limited_answer(),
            _ => JPEG.into_response(),
        })
        .await;
        let guard = HostGuard::new(None);
        let storage = tempdir().unwrap();
        let manager = manager_for(storage.path(), client, guard.clone());
        for chapter_number in 0..CHAPTERS {
            manager.enqueue(chapter(&format!("{chapter_number}"), &base, PAGES, "t")).unwrap();
        }
        let mut pauses = 0;
        tokio::time::timeout(Duration::from_secs(60), async {
            loop {
                guard.forget_pace();
                let tasks = manager.list();
                assert!(tasks.iter().all(|task| task.status != "failed"), "after {pauses} pauses: {tasks:?}");
                if tasks.iter().all(|task| task.status == "completed") {
                    break;
                }
                if !guard.cooldowns().is_empty() && tasks.iter().all(|task| task.status != "downloading") {
                    // Time for the others to try, if they could.
                    tokio::time::sleep(Duration::from_millis(20)).await;
                    let touched = manager.list().iter().filter(|task| task.status == "queued" && task.error.is_some()).count();
                    assert_eq!(touched, 1, "only the chapter whose turn it is knows about the pause");
                    pauses += 1;
                    guard.advance(601_000);
                }
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        })
        .await
        .expect("the queue did not finish");
        assert!(pauses > 2 * MAX_IDLE_COOLDOWNS, "{pauses}");
        // Every page once, plus the refused ones.
        let limited = (0..requests.load(Ordering::SeqCst)).filter(|request| request % 5 == 3).count();
        assert_eq!(asked.lock().unwrap().len(), CHAPTERS * PAGES as usize + limited);
    }

    #[tokio::test]
    async fn only_cooldowns_a_download_runs_into_count_against_it() {
        let (base, client, asked) = limited_site(|_, _| limited_answer()).await;
        let guard = HostGuard::new(None);
        let storage = tempdir().unwrap();
        let manager = manager_for(storage.path(), client, guard.clone());
        let input = chapter("chapter", &base, 2, "t");
        // Someone else, like the reader, ran into it.
        let page = Url::parse(&format!("{base}/0")).unwrap();
        let headers = header::HeaderMap::from_iter([(header::RETRY_AFTER, "600".parse().unwrap())]);
        let permit = guard.acquire(&page, TrafficClass::Image).await.unwrap();
        permit.observe(&page, 429, &headers, b"").unwrap();
        drop(permit);
        let task = manager.enqueue(input).unwrap();
        until(|| manager.list()[0].error.is_some().then_some(())).await;
        assert!(asked.lock().unwrap().is_empty());

        for attempts in 1..=MAX_IDLE_COOLDOWNS as usize {
            assert_eq!(manager.list()[0].status, "queued");
            guard.advance(601_000);
            until(|| (asked.lock().unwrap().len() >= attempts && manager.list()[0].status != "downloading").then_some(())).await;
        }
        assert!(status(&manager, &task.id, "failed").await.error.unwrap().starts_with("[cooldown "));
        assert_eq!(asked.lock().unwrap().len(), MAX_IDLE_COOLDOWNS as usize);
    }

    /// Directories of partial downloads.
    fn staged(manager: &DownloadManager) -> Vec<PathBuf> {
        let dirs = |path: &Path| fs::read_dir(path).into_iter().flatten().flatten().map(|entry| entry.path()).collect::<Vec<_>>();
        let items = dirs(&manager.0.root).iter().flat_map(|media| dirs(media)).collect::<Vec<_>>();
        items.into_iter().filter(|path| path.to_string_lossy().ends_with(STAGING)).collect()
    }

    #[tokio::test]
    async fn clearing_a_download_that_waits_leaves_no_files() {
        use axum::response::IntoResponse;

        let (base, client, _) = limited_site(|page, _| match page {
            0 => JPEG.into_response(),
            _ => limited_answer(),
        })
        .await;
        let storage = tempdir().unwrap();
        let manager = manager_for(storage.path(), client, HostGuard::new(None));
        manager.enqueue(chapter("paused", &base, 3, "t")).unwrap();
        until(|| manager.list()[0].error.is_some().then_some(())).await;
        // Behind it, with pages of an earlier attempt.
        let behind = manager.enqueue(chapter("behind", &base, 3, "t")).unwrap();
        fs::create_dir_all(side_path(&manager.0.item_dir(&behind), STAGING)).unwrap();
        assert_eq!(staged(&manager).len(), 2);
        // Cleared before its task even starts.
        let last = manager.enqueue(chapter("last", &base, 3, "t")).unwrap();
        fs::create_dir_all(side_path(&manager.0.item_dir(&last), STAGING)).unwrap();
        manager.clear(None).unwrap();
        until(|| manager.0.state.lock().unwrap().active.is_empty().then_some(())).await;
        assert_eq!(staged(&manager), Vec::<PathBuf>::new());
        assert!(manager.list().is_empty());
    }

    #[tokio::test]
    async fn a_restart_deletes_partial_downloads_nobody_tracks() {
        use axum::response::IntoResponse;

        let (base, client, asked) = limited_site(|_, times| match times {
            1 => StatusCode::NOT_FOUND.into_response(),
            _ => JPEG.into_response(),
        })
        .await;
        let storage = tempdir().unwrap();
        let manager = manager_for(storage.path(), client.clone(), HostGuard::new(None));
        let failed = manager.enqueue(chapter("failed", &base, 1, "t")).unwrap();
        status(&manager, &failed.id, "failed").await;
        let kept = side_path(&manager.0.item_dir(&failed), STAGING);
        let media = kept.parent().unwrap();
        for orphan in [format!("{}{STAGING}", disk_component("gone")), format!("{}{OLD_STAGING}", disk_component("old"))] {
            fs::create_dir(media.join(&orphan)).unwrap();
            fs::write(media.join(&orphan).join("0000.jpg"), JPEG).unwrap();
        }
        fs::create_dir(media.join("mine_tmp")).unwrap();
        drop(manager);

        let manager = manager_for(storage.path(), client, HostGuard::new(None));
        let mut left: Vec<_> = fs::read_dir(media).unwrap().map(|entry| entry.unwrap().path()).collect();
        left.sort();
        assert_eq!(left, [kept.clone(), media.join("mine_tmp")]);
        assert_eq!((manager.list().len(), asked.lock().unwrap().len()), (1, 1));
    }

    #[tokio::test]
    async fn a_task_waiting_for_a_cooldown_can_be_canceled() {
        use axum::response::IntoResponse;

        let (base, _) = pages_server(|page, _| match page {
            0 => JPEG.into_response(),
            _ => (StatusCode::TOO_MANY_REQUESTS, [(header::RETRY_AFTER, "600")]).into_response(),
        })
        .await;
        let port = Url::parse(&base).unwrap().port().unwrap();
        let client = Client::builder().resolve("site.test", ([127, 0, 0, 1], port).into()).build().unwrap();
        let storage = tempdir().unwrap();
        let manager = manager_for(storage.path(), client, HostGuard::new(None));
        let task = manager.enqueue(chapter("chapter", &format!("http://site.test:{port}"), 3, "t")).unwrap();
        until(|| manager.list()[0].error.is_some().then_some(())).await;
        manager.cancel(&task.id).unwrap();
        until(|| manager.0.state.lock().unwrap().active.is_empty().then_some(())).await;
        assert_eq!(manager.list()[0].status, "paused");
        assert!(!side_path(&manager.0.item_dir(&task), STAGING).exists());
    }

    #[test]
    fn storage_stats_and_cache_clear_count_file_bytes() {
        let dir = tempdir().unwrap();
        fs::create_dir_all(dir.path().join("cache/nested")).unwrap();
        fs::create_dir_all(dir.path().join("downloads")).unwrap();
        for (path, size) in [
            ("cache/a", 3),
            ("cache/nested/b", 4),
            ("downloads/data", 11),
            ("kaniyomi.db", 13),
            ("kaniyomi.db-wal", 5),
            ("kaniyomi.db-shm", 2),
        ] {
            fs::write(dir.path().join(path), vec![0; size]).unwrap();
        }
        #[cfg(unix)]
        std::os::unix::fs::symlink(dir.path().join("downloads"), dir.path().join("cache/link"))
            .unwrap();
        let stats = compute_storage_stats(dir.path());
        assert_eq!(
            (stats.cache_bytes, stats.downloads_bytes, stats.db_bytes),
            (7, 11, 20)
        );
        assert!(stats.available_bytes <= stats.total_bytes);
        #[cfg(any(target_os = "linux", windows))]
        assert!(stats.total_bytes > 0);
        assert_eq!(clear_chapter_cache(dir.path()).unwrap(), 7);
        assert_eq!(clear_chapter_cache(dir.path()).unwrap(), 0);
        assert_eq!(compute_storage_stats(dir.path()).downloads_bytes, 11);
    }
}
