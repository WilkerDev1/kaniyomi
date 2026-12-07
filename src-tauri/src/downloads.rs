//! Native offline storage. A manifest becomes visible only after all of its files are ready.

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

const EVENT: &str = "kaniyomi:download-progress";
const MANIFEST: &str = "manifest.json";
const QUEUE: &str = "queue.json";
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
const HTTP_IDLE_TIMEOUT: Duration = Duration::from_secs(45);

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
    state: Mutex<QueueState>,
    slots: Semaphore,
    events: Option<mpsc::UnboundedSender<DownloadTask>>,
    #[cfg(target_os = "android")]
    app: std::sync::OnceLock<tauri::AppHandle>,
}

pub struct DownloadManager(Arc<Manager>);

impl DownloadManager {
    pub fn new(data_dir: PathBuf, http: Client, sink: Option<DownloadEventSink>) -> Self {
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
            state: Mutex::new(state),
            slots: Semaphore::new(2),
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
            .partition(|entry| status == "all" || entry.task.status == status);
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
                signal.send_replace(true);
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
            match remove_dir(&side_path(&dir, ".partial")) {
                Ok(()) if entry.task.status == "paused" => {
                    changed |= entry.task.progress != 0 || entry.task.bytes_downloaded != 0;
                    entry.task.progress = 0;
                    entry.task.bytes_downloaded = 0;
                }
                Ok(()) => {}
                Err(error) => log::warn!("Could not remove partial download: {error}"),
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
        self.clean_abandoned_removals(&state);
        if changed {
            self.save_progress(&state);
        }
        for id in resume {
            self.schedule(&mut state, &id);
        }
    }

    fn clean_abandoned_removals(&self, state: &QueueState) {
        let tracked: std::collections::HashSet<_> = state
            .entries
            .iter()
            .map(|entry| side_path(&self.item_dir(&entry.task), ".removed"))
            .collect();
        for media in fs::read_dir(&self.root).into_iter().flatten().flatten() {
            if !media.file_type().is_ok_and(|kind| kind.is_dir())
                || !media.file_name().to_string_lossy().starts_with("d-")
            {
                continue;
            }
            for item in fs::read_dir(media.path()).into_iter().flatten().flatten() {
                if item.file_type().is_ok_and(|kind| kind.is_dir())
                    && item.file_name().to_string_lossy().ends_with(".removed")
                    && !tracked.contains(&item.path())
                {
                    if let Err(error) = remove_dir(&item.path()) {
                        log::warn!("Could not clean a staged download removal: {error}");
                    }
                }
            }
        }
    }

    fn schedule(self: &Arc<Self>, state: &mut QueueState, id: &str) {
        let (sender, receiver) = watch::channel(false);
        state.active.insert(id.to_owned(), sender);
        let manager = self.clone();
        let id = id.to_owned();
        spawn(async move { manager.run(id, receiver).await });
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

    async fn run(&self, id: String, cancel: watch::Receiver<bool>) {
        let permit = wait_or_cancel(&cancel, async {
            self.slots
                .acquire()
                .await
                .map_err(|error| error.to_string())
        })
        .await;
        let Ok(_permit) = permit else {
            self.state.lock().unwrap().active.remove(&id);
            return;
        };
        let (task, input) = {
            let mut state = self.state.lock().unwrap();
            let entry = state.entries.iter_mut().find(|entry| entry.task.id == id);
            match entry {
                Some(entry) if entry.task.status == "queued" && entry.input.is_some() => {
                    entry.task.status = "downloading".into();
                    let task = entry.task.clone();
                    let input = entry.input.clone().unwrap();
                    self.save_progress(&state);
                    self.emit(&task);
                    (task, input)
                }
                _ => {
                    state.active.remove(&id);
                    return;
                }
            }
        };

        let dir = self.item_dir(&task);
        let staging = side_path(&dir, ".partial");
        let job = Job {
            manager: self,
            cancel,
            id: &id,
            staging: &staging,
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
            Err(error) => Err(error),
        };
        #[cfg(not(target_os = "android"))]
        let result = job.download(input).await;
        let mut state = self.state.lock().unwrap();
        if let Some(entry) = state
            .entries
            .iter_mut()
            .find(|entry| entry.task.id == id && entry.task.status == "downloading")
        {
            let published = result.and_then(|manifest| {
                remove_dir(&dir)?;
                fs::rename(&staging, &dir)
                    .map_err(|error| format!("Cannot publish download: {error}"))?;
                Ok(manifest)
            });
            match published {
                Ok(manifest) => complete_task(&mut entry.task, &dir, &manifest),
                Err(error) => {
                    entry.task.status = "failed".into();
                    entry.task.error = Some(error);
                }
            }
            entry.input = None;
            let terminal = entry.task.clone();
            self.save_progress(&state);
            self.emit(&terminal);
        }
        match remove_dir(&staging) {
            Ok(()) => {
                if let Some(entry) = state.entries.iter_mut().find(|entry| {
                    entry.task.id == id
                        && entry.task.status == "paused"
                        && (entry.task.progress != 0 || entry.task.bytes_downloaded != 0)
                }) {
                    entry.task.progress = 0;
                    entry.task.bytes_downloaded = 0;
                    let task = entry.task.clone();
                    self.save_progress(&state);
                    self.emit(&task);
                }
            }
            Err(error) => log::warn!("Could not remove partial download: {error}"),
        }
        state.active.remove(&id);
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
    last_event: Mutex<Instant>,
}

impl Job<'_> {
    async fn download(&self, mut input: EnqueueDownloadInput) -> Result<Manifest, String> {
        remove_dir(self.staging)?;
        tokio::fs::create_dir_all(self.staging)
            .await
            .map_err(io_error)?;
        let headers = parse_headers(input.headers.as_ref())?;
        let content = match input.media_type.as_str() {
            "manga" => {
                let mut pages = input.pages.take().ok_or("Download pages are missing")?;
                pages.sort_by_key(|page| page.index);
                let stop = AtomicBool::new(false);
                let mut files = vec![String::new(); pages.len()];
                let pending = pages
                    .into_iter()
                    .enumerate()
                    .take_while(|_| !stop.load(Ordering::Relaxed))
                    .map(|(index, page)| {
                        let headers = headers.clone();
                        async move { (index, self.image(index, page, headers).await) }
                    });
                let mut downloads = stream::iter(pending).buffer_unordered(4);
                let mut failure = None;
                // Wait for pending writes before removing the staging directory.
                while let Some((index, result)) = downloads.next().await {
                    match result {
                        Ok(file) => files[index] = file,
                        Err(error) => {
                            stop.store(true, Ordering::Relaxed);
                            failure.get_or_insert(error);
                        }
                    }
                }
                if let Some(error) = failure {
                    return Err(error);
                }
                OfflineContent::Manga { pages: files }
            }
            "anime" => {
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

    async fn request(&self, url: &Url, headers: &header::HeaderMap) -> Result<Response, String> {
        let mut headers = headers.clone();
        headers.remove(header::RANGE);
        headers.remove(header::HOST);
        headers.insert(
            header::ACCEPT_ENCODING,
            header::HeaderValue::from_static("identity"),
        );
        let response = self
            .network(self.manager.http.get(url.clone()).headers(headers).send())
            .await?;
        if !response.status().is_success()
            || response.status() == reqwest::StatusCode::PARTIAL_CONTENT
        {
            return Err(format!(
                "Unexpected download response: HTTP {}",
                response.status()
            ));
        }
        Ok(response)
    }

    async fn network<T>(
        &self,
        future: impl Future<Output = Result<T, reqwest::Error>>,
    ) -> Result<T, String> {
        wait_or_cancel(&self.cancel, async {
            tokio::time::timeout(HTTP_IDLE_TIMEOUT, future)
                .await
                .map_err(|_| "Download request timed out".to_owned())?
                .map_err(|error| error.without_url().to_string())
        })
        .await
    }

    async fn image(
        &self,
        index: usize,
        page: MangaPageInput,
        mut headers: header::HeaderMap,
    ) -> Result<String, String> {
        headers.extend(parse_headers(page.headers.as_ref())?);
        let xor_key = headers.remove("x-kaniyomi-xor-key");
        let xor_key = xor_key
            .as_ref()
            .map(|key| key.to_str().map_err(|_| "Invalid image XOR key"))
            .transpose()?;
        let mut response = self.request(&http_url(&page.image_url)?, &headers).await?;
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
        self.progress(false, |task| task.progress += 1);
        Ok(name)
    }

    async fn video(
        &self,
        url: &Url,
        headers: &header::HeaderMap,
    ) -> Result<OfflineContent, String> {
        let mut response = self.request(url, headers).await?;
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
            return self.hls(url, response, first, headers).await;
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

    async fn write_response(
        &self,
        name: &str,
        mut response: Response,
        initial: &[u8],
        byte_progress: bool,
    ) -> Result<u64, String> {
        let mut file = tokio::fs::File::create(self.staging.join(name))
            .await
            .map_err(io_error)?;
        file.write_all(initial).await.map_err(io_error)?;
        let mut bytes = initial.len() as u64;
        self.add_bytes(bytes, byte_progress);
        while let Some(chunk) = self.network(response.chunk()).await? {
            file.write_all(&chunk).await.map_err(io_error)?;
            let length = chunk.len() as u64;
            bytes += length;
            self.add_bytes(length, byte_progress);
        }
        if bytes == 0 {
            return Err("Download response was empty".into());
        }
        file.flush().await.map_err(io_error)?;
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
        response: Response,
        first: Vec<u8>,
        headers: &header::HeaderMap,
    ) -> Result<OfflineContent, String> {
        let video = "episode.m3u8".to_owned();
        let mut resources = HlsResources::default();
        let mut assets = Vec::new();
        self.progress(true, |task| task.total = 1);
        self.save_playlist(&video, response, first, &mut resources)
            .await?;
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
            let response = self.request(&url, request_headers).await?;
            match kind {
                HlsKind::Playlist => {
                    self.save_playlist(&name, response, Vec::new(), &mut resources)
                        .await?
                }
                HlsKind::Segment | HlsKind::Key => {
                    let length = self.write_response(&name, response, &[], false).await?;
                    if kind == HlsKind::Key && length != 16 {
                        return Err("Invalid AES-128 HLS key length".into());
                    }
                }
            }
            assets.push(name);
            self.progress(false, |task| task.progress += 1);
        }
        Ok(OfflineContent::Anime { video, assets })
    }

    async fn save_playlist(
        &self,
        name: &str,
        mut response: Response,
        mut bytes: Vec<u8>,
        resources: &mut HlsResources,
    ) -> Result<(), String> {
        let base = response.url().clone();
        while let Some(chunk) = self.network(response.chunk()).await? {
            if bytes.len() + chunk.len() > HLS_PLAYLIST_LIMIT {
                return Err("HLS playlist is too large".into());
            }
            bytes.extend_from_slice(&chunk);
        }
        self.add_bytes(bytes.len() as u64, false);
        let playlist = std::str::from_utf8(&bytes).map_err(|_| "HLS playlist is not UTF-8")?;
        let rewritten = rewrite_playlist(playlist, &base, resources, name == "episode.m3u8")?;
        self.progress(false, |task| task.total = 1 + resources.names.len() as u64);
        tokio::fs::write(self.staging.join(name), rewritten)
            .await
            .map_err(io_error)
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

fn filesystem_space(path: &Path) -> Option<(u64, u64)> {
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
        let reopened = DownloadManager::new(storage.path().into(), Client::new(), None);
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
            DownloadManager::new(storage.path().into(), Client::new(), None)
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
            None,
        ));
        let mut input = manga("first", &base, "/wait");
        input.pages.as_mut().unwrap().push(MangaPageInput {
            index: 1,
            image_url: format!("{base}/page"),
            headers: None,
        });
        let first = manager.enqueue(input).unwrap();
        let second = manager.enqueue(manga("second", &base, "/wait")).unwrap();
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
        assert!(!side_path(&manager.0.item_dir(&first), ".partial").exists());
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
    async fn chapters_fetch_at_most_four_pages_and_emit_intermediate_progress() {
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
        until(|| (started.load(Ordering::Relaxed) >= 4).then_some(())).await;
        tokio::time::sleep(PROGRESS_INTERVAL + Duration::from_millis(10)).await;
        assert_eq!(started.load(Ordering::Relaxed), 4);
        gate.add_permits(2);
        until(|| (started.load(Ordering::Relaxed) == 6).then_some(())).await;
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
                    let manager = Arc::new(DownloadManager::new(storage, Client::new(), None));
                    let permits = manager.0.slots.acquire_many(2).await.unwrap();
                    let interrupted = manager
                        .enqueue(manga("interrupted", &base, "/page"))
                        .unwrap();
                    let queued = manager.enqueue(manga("queued", &base, "/page")).unwrap();
                    let staging = side_path(&manager.0.item_dir(&interrupted), ".partial");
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
        let manager = DownloadManager::new(storage.path().into(), Client::new(), None);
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
            None,
        ));
        let task = manager.enqueue(manga("missing", &base, "/error")).unwrap();
        let failed = status(&manager, &task.id, "failed").await;
        assert!(failed.error.unwrap().contains("403"));
        manager.clear(Some("failed")).unwrap();
        assert!(manager.list().is_empty());
        http.abort();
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
