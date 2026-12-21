//! Aniyomi / Mihon / Tachiyomi backups (`.tachibk`, `.proto.gz`) — 100% Rust, no `protoc`.
//!
//! Field numbers mirror the kotlinx.serialization `@ProtoNumber` models of Aniyomi
//! (`eu.kanade.tachiyomi.data.backup.models`, Apache-2.0). Three top-level layouts exist:
//!
//! ```text
//!                         Mihon   Aniyomi (modern)   Aniyomi (legacy)
//! manga                   1       1                  1
//! manga categories        2       2                  2
//! anime                   -       501                3
//! anime categories        -       502                4
//! manga sources           101     101                101
//! anime sources           -       503                103
//! manga extension repos   106     106                108   (legacy 106 = extension APKs!)
//! anime extension repos   -       505                107
//! isLegacy (default true) -       500 = false        -
//! ```
//!
//! App / source preferences, bundled APKs and custom player buttons of those apps have no Kaniyomi
//! equivalent and are skipped. What only Kaniyomi has goes in the fields 7000-7007, which the
//! others skip: see `docs/BACKUP_FORMAT.md`.
//!
//! Things a caller has to know about the data itself:
//!  - `categories` of an entry holds the **`order`** of its categories, not an index or an id.
//!  - Timestamps and history durations are in milliseconds.
//!  - Episode positions (`last_second_seen` / `total_seconds`) are **milliseconds** too, in spite
//!    of their upstream names.
//!  - `url`s are whatever the Android extension stored, usually relative to the site
//!    (`/manga/<id>`), while Kaniyomi's built-in sources use absolute URLs.

use std::collections::BTreeMap;
use std::io::{Read, Write};

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value as Json;

// ---------------------------------------------------------------------------
// Public model
// ---------------------------------------------------------------------------

pub const FORMAT_ANIYOMI: &str = "aniyomi";
pub const FORMAT_MIHON: &str = "mihon";
pub const FORMAT_KANIYOMI: &str = "kaniyomi";

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ParsedBackup {
    /// `"aniyomi"`, `"mihon"` or `"kaniyomi"`.
    pub format: String,
    pub manga: Vec<ParsedBackupManga>,
    pub anime: Vec<ParsedBackupAnime>,
    pub manga_categories: Vec<ParsedBackupCategory>,
    pub anime_categories: Vec<ParsedBackupCategory>,
    /// Source id → display name.
    pub manga_sources: BTreeMap<i64, String>,
    pub anime_sources: BTreeMap<i64, String>,
    pub manga_extension_repos: Vec<ParsedBackupExtensionRepo>,
    pub anime_extension_repos: Vec<ParsedBackupExtensionRepo>,
    // From here on, only in the copies of Kaniyomi.
    /// Epoch milliseconds; 0 when it is not known.
    #[serde(skip)]
    pub created_at: i64,
    /// Settings of the app, as the renderer keeps them.
    #[serde(skip)]
    pub settings: Option<Json>,
    /// `{ <source id>: { name, values } }`, without passwords.
    #[serde(skip)]
    pub source_settings: Option<Json>,
    #[serde(skip)]
    pub logins: Option<Logins>,
    /// Name the user saw of each source, by its Kaniyomi id.
    #[serde(skip)]
    pub source_labels: BTreeMap<String, String>,
    /// It has settings of another app, which mean nothing here.
    #[serde(skip)]
    pub foreign_settings: bool,
    /// Categories, sources and repositories that could not be read (never encoded).
    #[serde(skip)]
    pub warnings: Vec<BackupWarning>,
    /// Titles, and rows inside them, that could not be read.
    #[serde(skip)]
    pub faults: Vec<BackupFault>,
}

impl ParsedBackup {
    /// Position in the file of each title of `manga` or `anime`: those that could not be read are
    /// not in the list, but they count.
    pub fn file_positions(&self, anime: bool) -> impl Iterator<Item = usize> {
        let unreadable: std::collections::HashSet<usize> =
            self.faults.iter().filter(|f| f.anime == anime && f.item.is_none()).map(|f| f.title_index).collect();
        (0..).filter(move |i| !unreadable.contains(i))
    }

    /// Drops everything the user did not pick, before writing a copy or restoring it. Only the
    /// titles that are not in the library are left to the caller: taking them out would move the
    /// [`ParsedBackup::file_positions`] of the others.
    pub fn keep_only(&mut self, parts: BackupParts) {
        let parts = parts.normalized();
        if !parts.library {
            self.manga.clear();
            self.anime.clear();
            self.manga_sources.clear();
            self.anime_sources.clear();
            self.source_labels.clear();
            self.faults.clear();
        }
        self.manga.iter_mut().for_each(|m| keep_of_manga(m, parts));
        self.anime.iter_mut().for_each(|a| keep_of_anime(a, parts));
        self.faults.retain(|f| match f.step {
            _ if f.item.is_none() => true,
            "tracking" => parts.tracking,
            _ => parts.progress,
        });
        if !parts.categories {
            self.manga_categories.clear();
            self.anime_categories.clear();
        }
        if !parts.repos {
            self.manga_extension_repos.clear();
            self.anime_extension_repos.clear();
        }
        self.settings = self.settings.take().filter(|_| parts.settings);
        self.source_settings = self.source_settings.take().filter(|_| parts.source_settings);
        self.logins = self.logins.take().filter(|_| parts.logins);
        self.warnings.retain(|w| match w.kind {
            WarningKind::Category => parts.categories,
            WarningKind::Source => parts.library,
            WarningKind::Repository => parts.repos,
            WarningKind::Settings => parts.settings || parts.source_settings || parts.logins,
        });
    }
}

/// What the user picks to save in a copy, or to recover from one. The renderer has the same in
/// `src/lib/backupParts.ts`.
#[derive(Debug, Clone, Copy, PartialEq, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct BackupParts {
    pub library: bool,
    /// Chapters and episodes with their date: progress and history are the same thing here.
    pub progress: bool,
    /// Titles that were read and are not in the library.
    pub outside: bool,
    pub bookmarks: bool,
    pub tracking: bool,
    pub categories: bool,
    pub repos: bool,
    pub settings: bool,
    pub source_settings: bool,
    pub logins: bool,
}

impl BackupParts {
    /// When nobody picked: all but the logins.
    pub const USUAL: Self = Self {
        library: true,
        progress: true,
        outside: true,
        bookmarks: true,
        tracking: true,
        categories: true,
        repos: true,
        settings: true,
        source_settings: true,
        logins: false,
    };

    /// Without those that need another one that is not picked.
    pub fn normalized(self) -> Self {
        let progress = self.progress && self.library;
        Self {
            progress,
            outside: self.outside && progress,
            bookmarks: self.bookmarks && self.library,
            tracking: self.tracking && self.library,
            ..self
        }
    }
}

/// Accounts of trackers and passwords of sources. Never printed, not even by mistake.
#[derive(Clone, PartialEq, Serialize)]
#[serde(transparent)]
pub struct Logins(pub Json);

impl std::fmt::Debug for Logins {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Logins(…)")
    }
}

const LOGIN_KINDS: [&str; 3] = ["anilist", "mal", "sources"];

impl Logins {
    /// Only of what Kaniyomi knows how to restore. None when there is nothing left.
    pub fn new(value: Json) -> Option<Self> {
        let Json::Object(mut map) = value else { return None };
        map.retain(|kind, v| LOGIN_KINDS.contains(&kind.as_str()) && v.as_object().is_some_and(|o| !o.is_empty()));
        clean(Json::Object(map), false).map(Self)
    }

    /// Which there are, and nothing of them.
    pub fn kinds(&self) -> Vec<String> {
        LOGIN_KINDS.iter().filter(|kind| self.0.get(**kind).is_some()).map(|kind| (*kind).to_owned()).collect()
    }
}

/// Never in a copy, picked or not: the lock of the app, the session of the Kaniyomi account, the
/// keys of this device and cookies.
fn is_forbidden(key: &str) -> bool {
    ["cookie", "applock", "session", "deviceid", "suwayomitoken", "animebridgetoken", "synctoken"].iter().any(|k| key.contains(k))
}

/// Allowed only among the logins.
fn is_secret(key: &str) -> bool {
    ["pass", "pwd", "token", "secret", "apikey", "opds", "contraseña", "contrasena", "clave", "credential"].iter().any(|k| key.contains(k))
}

/// The renderer already leaves these keys out: this is the second lock, both when writing a copy
/// and when reading one. None when it is not an object or nothing is left.
pub fn clean(mut value: Json, without_secrets: bool) -> Option<Json> {
    fn walk(value: &mut Json, without_secrets: bool) {
        match value {
            Json::Object(map) => {
                map.retain(|key, v| {
                    // The id of a source: «secretscans» is no secret.
                    if v.get("values").is_some_and(Json::is_object) {
                        return true;
                    }
                    let key = normalize_name(key);
                    !is_forbidden(&key) && !(without_secrets && is_secret(&key))
                });
                map.values_mut().for_each(|v| walk(v, without_secrets));
            }
            Json::Array(list) => list.iter_mut().for_each(|v| walk(v, without_secrets)),
            _ => {}
        }
    }
    walk(&mut value, without_secrets);
    value.as_object().is_some_and(|map| !map.is_empty()).then_some(value)
}

/// Something of a backup that is not a title and could not be read.
#[derive(Debug, Clone, PartialEq)]
pub struct BackupWarning {
    pub kind: WarningKind,
    /// Technical, for the log.
    pub error: String,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum WarningKind {
    Category,
    Source,
    Repository,
    Settings,
}

/// What the user reads of `warnings`, one line for each kind.
pub fn describe_warnings(warnings: &[BackupWarning]) -> Vec<String> {
    [(WarningKind::Category, "categoría", "categorías"), (WarningKind::Source, "fuente", "fuentes"), (WarningKind::Repository, "repositorio", "repositorios")]
        .into_iter()
        .filter_map(|(kind, one, many)| match warnings.iter().filter(|w| w.kind == kind).count() {
            0 => None,
            1 => Some(format!("No se pudo leer 1 {one} de la copia")),
            n => Some(format!("No se pudieron leer {n} {many} de la copia")),
        })
        .chain(warnings.iter().any(|w| w.kind == WarningKind::Settings).then(|| "No se pudieron leer los ajustes de la copia".to_owned()))
        .collect()
}

/// What the user reads when a decoder of this module fails. Its error is technical, for the log.
pub fn user_message(error: &str) -> String {
    let says = |text: &str| error.contains(text);
    let cause = if says("JSON backups") {
        "Las copias .json de Tachiyomi son de una versión muy antigua y no se pueden restaurar"
    } else if says("larger than") || says("exceeds") {
        "La copia es demasiado grande para restaurarla"
    } else if says("it is empty") {
        "El archivo está vacío"
    } else if says("not an Aniyomi") {
        "Este archivo no es una copia de Aniyomi, Mihon ni Tachiyomi"
    } else if says("gzip data") || says("truncated") {
        "El archivo está incompleto o dañado: puede que la copia o la descarga no terminara"
    } else {
        "Este archivo no es una copia válida o está dañado"
    };
    format!("{cause}. No se cambió nada en tu biblioteca")
}

/// Name for a title the copy does not name: the end of its address, without query nor extension.
/// The renderer does the same with the `.json` ones (`nameFromUrl`).
pub fn name_from_url(url: &str) -> String {
    let path = url.split(['?', '#']).next().unwrap_or_default();
    let last = path.rsplit('/').find(|part| !part.trim().is_empty()).unwrap_or_default();
    let name = crate::diagnostics::mask::percent_decode(last, false);
    let name = name.trim().trim_end_matches(".html").trim_end_matches(".htm").trim();
    if name.is_empty() { "Sin título".into() } else { name.chars().take(120).collect() }
}

/// A title of a backup, or one row of it, that could not be read or restored. Enough to find it in
/// the file.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct BackupFault {
    pub anime: bool,
    /// Position of the title among the manga (or anime) of the file, from 0.
    pub title_index: usize,
    /// Empty when not even that could be read.
    pub title: String,
    pub source_id: Option<i64>,
    pub source_name: Option<String>,
    /// What was being done: `decode`, `library`, `chapter`, `episode`, `history`, `tracking`.
    pub step: &'static str,
    /// The row inside the title; `None` when it is the whole title.
    pub item: Option<FaultItem>,
    /// Technical, for the log.
    pub error: String,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct FaultItem {
    /// Position among the rows of its kind, from 0.
    pub index: usize,
    /// Name or address, when it could be read.
    pub name: String,
}

/// A damaged row, before it is known which title it belongs to.
#[derive(Debug)]
pub struct RowFault {
    pub step: &'static str,
    pub item: FaultItem,
    pub error: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ParsedBackupManga {
    pub source_id: i64,
    pub source_name: Option<String>,
    pub url: String,
    pub title: String,
    pub artist: Option<String>,
    pub author: Option<String>,
    pub description: Option<String>,
    pub genres: Vec<String>,
    /// Raw Tachiyomi status code, see [`map_status`].
    pub status: i32,
    pub thumbnail_url: Option<String>,
    /// Epoch milliseconds.
    pub date_added: i64,
    /// [`ParsedBackupCategory::order`] values of `ParsedBackup::manga_categories`.
    pub categories: Vec<i64>,
    pub chapters: Vec<ParsedBackupChapter>,
    pub history: Vec<ParsedBackupHistory>,
    pub tracking: Vec<ParsedBackupTracking>,
    /// `false` for titles that were read but are not in the library. Defaults to `true`.
    pub favorite: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ParsedBackupAnime {
    pub source_id: i64,
    pub source_name: Option<String>,
    pub url: String,
    pub title: String,
    pub artist: Option<String>,
    pub author: Option<String>,
    pub description: Option<String>,
    pub genres: Vec<String>,
    /// Raw Aniyomi status code, see [`map_status`].
    pub status: i32,
    pub thumbnail_url: Option<String>,
    /// Epoch milliseconds.
    pub date_added: i64,
    /// [`ParsedBackupCategory::order`] values of `ParsedBackup::anime_categories`.
    pub categories: Vec<i64>,
    pub episodes: Vec<ParsedBackupEpisode>,
    pub history: Vec<ParsedBackupAnimeHistory>,
    pub tracking: Vec<ParsedBackupAnimeTracking>,
    /// `false` for titles that were watched but are not in the library. Defaults to `true`.
    pub favorite: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ParsedBackupChapter {
    pub url: String,
    pub name: String,
    pub scanlator: Option<String>,
    pub read: bool,
    pub bookmark: bool,
    /// Zero-based index of the last page read.
    pub last_page_read: i64,
    pub date_fetch: i64,
    pub date_upload: i64,
    /// `f32` on the wire.
    pub chapter_number: f64,
    pub source_order: i64,
    pub last_modified_at: i64,
    pub version: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ParsedBackupEpisode {
    pub url: String,
    pub name: String,
    pub scanlator: Option<String>,
    pub seen: bool,
    pub bookmark: bool,
    /// Playback position in **milliseconds** (upstream name kept).
    pub last_second_seen: i64,
    /// Episode duration in **milliseconds** (upstream name kept).
    pub total_seconds: i64,
    pub date_fetch: i64,
    pub date_upload: i64,
    /// `f32` on the wire.
    pub episode_number: f64,
    pub source_order: i64,
    pub last_modified_at: i64,
    pub version: i64,
    pub fillermark: bool,
    pub summary: Option<String>,
    pub preview_url: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ParsedBackupHistory {
    /// URL of the chapter / episode.
    pub url: String,
    /// Epoch milliseconds.
    pub last_read: i64,
    /// Milliseconds.
    pub read_duration: i64,
}

/// `BackupAnimeHistory` is field-for-field identical to `BackupHistory`.
pub type ParsedBackupAnimeHistory = ParsedBackupHistory;

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ParsedBackupTracking {
    /// Tracker id (1 = MyAnimeList, 2 = AniList, 3 = Kitsu, …).
    pub sync_id: i32,
    pub library_id: i64,
    /// Id of the title on the tracker (the deprecated 32-bit field is merged in).
    pub media_id: i64,
    pub tracking_url: String,
    pub title: String,
    pub last_chapter_read: f64,
    pub total_chapters: i32,
    pub score: f64,
    pub status: i32,
    pub started_reading_date: i64,
    pub finished_reading_date: i64,
    pub private: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ParsedBackupAnimeTracking {
    /// Tracker id (1 = MyAnimeList, 2 = AniList, 3 = Kitsu, …).
    pub sync_id: i32,
    pub library_id: i64,
    /// Id of the title on the tracker (the deprecated 32-bit field is merged in).
    pub media_id: i64,
    pub tracking_url: String,
    pub title: String,
    pub last_episode_seen: f64,
    pub total_episodes: i32,
    pub score: f64,
    pub status: i32,
    pub started_watching_date: i64,
    pub finished_watching_date: i64,
    pub private: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ParsedBackupCategory {
    pub name: String,
    /// Sort position, and the key entries use to reference the category.
    pub order: i64,
    pub flags: i64,
}

/// `BackupExtensionRepos` and its successor `BackupExtensionStore`, which share fields 1–5.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ParsedBackupExtensionRepo {
    /// Repo base URL, or the index URL for newer "extension store" records.
    pub url: String,
    pub name: String,
    pub short_name: Option<String>,
    pub website: String,
    pub signing_key: String,
    pub discord: Option<String>,
    pub is_legacy: Option<bool>,
    pub extension_list_url: Option<String>,
}

// `favorite` defaults to true upstream, so `..Default::default()` must not drop titles from the
// library. That rules out `#[derive(Default)]` for the two entry types.
macro_rules! default_entry {
    ($ty:ident, $items:ident) => {
        impl Default for $ty {
            fn default() -> Self {
                Self {
                    source_id: 0,
                    source_name: None,
                    url: String::new(),
                    title: String::new(),
                    artist: None,
                    author: None,
                    description: None,
                    genres: Vec::new(),
                    status: 0,
                    thumbnail_url: None,
                    date_added: 0,
                    categories: Vec::new(),
                    $items: Vec::new(),
                    history: Vec::new(),
                    tracking: Vec::new(),
                    favorite: true,
                }
            }
        }
    };
}
default_entry!(ParsedBackupManga, chapters);
default_entry!(ParsedBackupAnime, episodes);

macro_rules! entry_pruner {
    ($fn:ident, $ty:ident, $items:ident, $unread:expr) => {
        fn $fn(m: &mut $ty, parts: BackupParts) {
            if !parts.bookmarks {
                m.$items.iter_mut().for_each(|item| item.bookmark = false);
            }
            if !parts.progress {
                // A bookmark needs its chapter, as if it had never been opened.
                m.$items.retain(|item| item.bookmark);
                m.$items.iter_mut().for_each($unread);
                m.history.clear();
            }
            if !parts.tracking {
                m.tracking.clear();
            }
            if !parts.categories {
                m.categories.clear();
            }
        }
    };
}
entry_pruner!(keep_of_manga, ParsedBackupManga, chapters, |c| {
    (c.read, c.last_page_read, c.last_modified_at) = (false, 0, 0);
});
entry_pruner!(keep_of_anime, ParsedBackupAnime, episodes, |e| {
    (e.seen, e.last_second_seen, e.total_seconds, e.last_modified_at) = (false, 0, 0, 0);
});

impl From<ParsedBackupTracking> for ParsedBackupAnimeTracking {
    fn from(t: ParsedBackupTracking) -> Self {
        Self {
            sync_id: t.sync_id,
            library_id: t.library_id,
            media_id: t.media_id,
            tracking_url: t.tracking_url,
            title: t.title,
            last_episode_seen: t.last_chapter_read,
            total_episodes: t.total_chapters,
            score: t.score,
            status: t.status,
            started_watching_date: t.started_reading_date,
            finished_watching_date: t.finished_reading_date,
            private: t.private,
        }
    }
}

impl From<&ParsedBackupAnimeTracking> for ParsedBackupTracking {
    fn from(t: &ParsedBackupAnimeTracking) -> Self {
        Self {
            sync_id: t.sync_id,
            library_id: t.library_id,
            media_id: t.media_id,
            tracking_url: t.tracking_url.clone(),
            title: t.title.clone(),
            last_chapter_read: t.last_episode_seen,
            total_chapters: t.total_episodes,
            score: t.score,
            status: t.status,
            started_reading_date: t.started_watching_date,
            finished_reading_date: t.finished_watching_date,
            private: t.private,
        }
    }
}

// ---------------------------------------------------------------------------
// Protobuf wire format
// ---------------------------------------------------------------------------

type PResult<T> = Result<T, String>;

/// One decoded field. Unlike `repo_parsers::ProtoReader` (trusted repo indexes) this reader is
/// fed arbitrary user files: every length is checked and groups, which kotlinx.serialization
/// never emits, are rejected instead of being skipped recursively.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Value<'a> {
    Varint(u64),
    Fixed64([u8; 8]),
    Bytes(&'a [u8]),
    Fixed32([u8; 4]),
}

impl<'a> Value<'a> {
    /// `int32` / `int64` are two's complement varints, not zig-zag: negative ids take 10 bytes.
    fn int(self, field: &str) -> PResult<i64> {
        match self {
            Value::Varint(v) => Ok(v as i64),
            other => Err(other.mismatch(field, "a varint")),
        }
    }

    fn int32(self, field: &str) -> PResult<i32> {
        Ok(self.int(field)? as i32)
    }

    fn bool(self, field: &str) -> PResult<bool> {
        Ok(self.int(field)? != 0)
    }

    fn float(self, field: &str) -> PResult<f64> {
        let v = match self {
            // Through the shortest decimal form, so 10.1f32 becomes 10.1 and not 10.100000381….
            Value::Fixed32(b) => f32::from_le_bytes(b).to_string().parse().unwrap_or(0.0),
            Value::Fixed64(b) => f64::from_le_bytes(b),
            other => return Err(other.mismatch(field, "a float")),
        };
        // NaN / infinity do not survive JSON.
        Ok(if v.is_finite() { v } else { 0.0 })
    }

    fn bytes(self, field: &str) -> PResult<&'a [u8]> {
        match self {
            Value::Bytes(b) => Ok(b),
            other => Err(other.mismatch(field, "length-delimited")),
        }
    }

    fn string(self, field: &str) -> PResult<String> {
        Ok(String::from_utf8_lossy(self.bytes(field)?).into_owned())
    }

    /// `None` for an empty string, which carries no information in optional metadata.
    fn opt_string(self, field: &str) -> PResult<Option<String>> {
        Ok(Some(self.string(field)?).filter(|s| !s.is_empty()))
    }

    /// Appends a `repeated int64` element, in both its unpacked and packed encodings.
    fn push_ints(self, field: &str, out: &mut Vec<i64>) -> PResult<()> {
        match self {
            Value::Bytes(b) => {
                let mut r = Reader::new(b);
                while !r.eof() {
                    out.push(r.varint()? as i64);
                }
            }
            v => out.push(v.int(field)?),
        }
        Ok(())
    }

    fn mismatch(self, field: &str, expected: &str) -> String {
        let actual = match self {
            Value::Varint(_) => "a varint",
            Value::Fixed64(_) => "fixed64",
            Value::Bytes(_) => "length-delimited",
            Value::Fixed32(_) => "fixed32",
        };
        format!("field \"{field}\" is {actual}, expected {expected}")
    }
}

struct Reader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> Reader<'a> {
    fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    fn eof(&self) -> bool {
        self.pos >= self.buf.len()
    }

    fn varint(&mut self) -> PResult<u64> {
        let start = self.pos;
        let mut result = 0u64;
        for i in 0..10 {
            let Some(&byte) = self.buf.get(self.pos) else {
                return Err(format!("truncated varint at offset {start}"));
            };
            self.pos += 1;
            if i == 9 && byte > 1 {
                break;
            }
            result |= u64::from(byte & 0x7f) << (7 * i);
            if byte & 0x80 == 0 {
                return Ok(result);
            }
        }
        Err(format!("malformed varint at offset {start}"))
    }

    fn take(&mut self, len: u64) -> PResult<&'a [u8]> {
        let rest = &self.buf[self.pos..];
        match usize::try_from(len).ok().and_then(|n| rest.get(..n)) {
            Some(out) => {
                self.pos += out.len();
                Ok(out)
            }
            None => Err(format!(
                "truncated field at offset {} ({len} bytes declared, {} left)",
                self.pos,
                rest.len()
            )),
        }
    }

    fn fixed<const N: usize>(&mut self) -> PResult<[u8; N]> {
        let mut out = [0; N];
        out.copy_from_slice(self.take(N as u64)?);
        Ok(out)
    }

    /// The next `(field number, value)`, or `None` at the end of the message.
    fn next_field(&mut self) -> PResult<Option<(u64, Value<'a>)>> {
        if self.eof() {
            return Ok(None);
        }
        let start = self.pos;
        let key = self.varint()?;
        let value = match key & 7 {
            0 => Value::Varint(self.varint()?),
            1 => Value::Fixed64(self.fixed()?),
            2 => {
                let len = self.varint()?;
                Value::Bytes(self.take(len)?)
            }
            5 => Value::Fixed32(self.fixed()?),
            other => return Err(format!("unsupported wire type {other} at offset {start}")),
        };
        // Field number 0 is invalid Protobuf, but very old Tachiyomi versions did emit it inside
        // their "broken" source / history models. It is simply an unknown field here.
        Ok(Some((key >> 3, value)))
    }
}

/// Protobuf writer following kotlinx.serialization's `encodeDefaults = false`: the plain methods
/// omit default values, the `req_*` ones always write (Kotlin properties without a default make
/// Aniyomi / Mihon reject the whole file when they are missing).
#[derive(Default)]
struct Writer(Vec<u8>);

impl Writer {
    fn varint(&mut self, mut v: u64) {
        while v >= 0x80 {
            self.0.push(v as u8 | 0x80);
            v >>= 7;
        }
        self.0.push(v as u8);
    }

    fn req_int(&mut self, field: u32, v: i64) {
        self.varint(u64::from(field) << 3);
        self.varint(v as u64);
    }

    fn int(&mut self, field: u32, v: i64) {
        if v != 0 {
            self.req_int(field, v);
        }
    }

    fn bool(&mut self, field: u32, v: bool) {
        self.int(field, i64::from(v));
    }

    fn float(&mut self, field: u32, v: f64) {
        let v = v as f32;
        if v != 0.0 && v.is_finite() {
            self.varint(u64::from(field) << 3 | 5);
            self.0.extend_from_slice(&v.to_le_bytes());
        }
    }

    fn bytes(&mut self, field: u32, v: &[u8]) {
        self.varint(u64::from(field) << 3 | 2);
        self.varint(v.len() as u64);
        self.0.extend_from_slice(v);
    }

    fn req_str(&mut self, field: u32, v: &str) {
        self.bytes(field, v.as_bytes());
    }

    fn str(&mut self, field: u32, v: &str) {
        if !v.is_empty() {
            self.req_str(field, v);
        }
    }

    fn opt_str(&mut self, field: u32, v: &Option<String>) {
        self.str(field, v.as_deref().unwrap_or_default());
    }

    fn message(&mut self, field: u32, build: impl FnOnce(&mut Writer)) {
        let mut w = Writer::default();
        build(&mut w);
        self.bytes(field, &w.0);
    }
}

// ---------------------------------------------------------------------------
// Message decoders
// ---------------------------------------------------------------------------

fn required<T>(v: Option<T>, field: &str) -> PResult<T> {
    v.ok_or_else(|| format!("required field \"{field}\" is missing"))
}

fn decode_chapter(buf: &[u8]) -> PResult<ParsedBackupChapter> {
    let mut r = Reader::new(buf);
    let mut c = ParsedBackupChapter::default();
    let mut url = None;
    while let Some((field, v)) = r.next_field()? {
        match field {
            1 => url = Some(v.string("chapter.url")?),
            2 => c.name = v.string("chapter.name")?,
            3 => c.scanlator = v.opt_string("chapter.scanlator")?,
            4 => c.read = v.bool("chapter.read")?,
            5 => c.bookmark = v.bool("chapter.bookmark")?,
            6 => c.last_page_read = v.int("chapter.lastPageRead")?,
            7 => c.date_fetch = v.int("chapter.dateFetch")?,
            8 => c.date_upload = v.int("chapter.dateUpload")?,
            9 => c.chapter_number = v.float("chapter.chapterNumber")?,
            10 => c.source_order = v.int("chapter.sourceOrder")?,
            11 => c.last_modified_at = v.int("chapter.lastModifiedAt")?,
            12 => c.version = v.int("chapter.version")?,
            _ => {}
        }
    }
    c.url = required(url, "chapter.url")?;
    Ok(c)
}

fn decode_episode(buf: &[u8]) -> PResult<ParsedBackupEpisode> {
    let mut r = Reader::new(buf);
    let mut e = ParsedBackupEpisode::default();
    let mut url = None;
    while let Some((field, v)) = r.next_field()? {
        match field {
            1 => url = Some(v.string("episode.url")?),
            2 => e.name = v.string("episode.name")?,
            3 => e.scanlator = v.opt_string("episode.scanlator")?,
            4 => e.seen = v.bool("episode.seen")?,
            5 => e.bookmark = v.bool("episode.bookmark")?,
            6 => e.last_second_seen = v.int("episode.lastSecondSeen")?,
            7 => e.date_fetch = v.int("episode.dateFetch")?,
            8 => e.date_upload = v.int("episode.dateUpload")?,
            9 => e.episode_number = v.float("episode.episodeNumber")?,
            10 => e.source_order = v.int("episode.sourceOrder")?,
            11 => e.last_modified_at = v.int("episode.lastModifiedAt")?,
            12 => e.version = v.int("episode.version")?,
            16 => e.total_seconds = v.int("episode.totalSeconds")?,
            501 => e.fillermark = v.bool("episode.fillermark")?,
            502 => e.summary = v.opt_string("episode.summary")?,
            503 => e.preview_url = v.opt_string("episode.previewUrl")?,
            _ => {}
        }
    }
    e.url = required(url, "episode.url")?;
    Ok(e)
}

fn decode_history(buf: &[u8]) -> PResult<ParsedBackupHistory> {
    let mut r = Reader::new(buf);
    let mut h = ParsedBackupHistory::default();
    let mut url = None;
    while let Some((field, v)) = r.next_field()? {
        match field {
            1 => url = Some(v.string("history.url")?),
            2 => h.last_read = v.int("history.lastRead")?,
            3 => h.read_duration = v.int("history.readDuration")?,
            _ => {}
        }
    }
    h.url = required(url, "history.url")?;
    Ok(h)
}

fn decode_tracking(buf: &[u8]) -> PResult<ParsedBackupTracking> {
    let mut r = Reader::new(buf);
    let mut t = ParsedBackupTracking::default();
    let mut sync_id = None;
    let mut media_id_int = 0;
    while let Some((field, v)) = r.next_field()? {
        match field {
            1 => sync_id = Some(v.int32("tracking.syncId")?),
            2 => t.library_id = v.int("tracking.libraryId")?,
            3 => media_id_int = v.int32("tracking.mediaIdInt")?,
            4 => t.tracking_url = v.string("tracking.trackingUrl")?,
            5 => t.title = v.string("tracking.title")?,
            6 => t.last_chapter_read = v.float("tracking.lastRead")?,
            7 => t.total_chapters = v.int32("tracking.total")?,
            8 => t.score = v.float("tracking.score")?,
            9 => t.status = v.int32("tracking.status")?,
            10 => t.started_reading_date = v.int("tracking.startedDate")?,
            11 => t.finished_reading_date = v.int("tracking.finishedDate")?,
            12 => t.private = v.bool("tracking.private")?,
            100 => t.media_id = v.int("tracking.mediaId")?,
            _ => {}
        }
    }
    t.sync_id = required(sync_id, "tracking.syncId")?;
    if media_id_int != 0 {
        t.media_id = i64::from(media_id_int);
    }
    Ok(t)
}

fn decode_category(buf: &[u8]) -> PResult<ParsedBackupCategory> {
    let mut r = Reader::new(buf);
    let mut c = ParsedBackupCategory::default();
    let mut name = None;
    while let Some((field, v)) = r.next_field()? {
        match field {
            1 => name = Some(v.string("category.name")?),
            2 => c.order = v.int("category.order")?,
            100 => c.flags = v.int("category.flags")?,
            _ => {}
        }
    }
    c.name = required(name, "category.name")?;
    Ok(c)
}

fn decode_source(buf: &[u8]) -> PResult<(i64, String)> {
    let mut r = Reader::new(buf);
    let (mut name, mut id) = (String::new(), None);
    while let Some((field, v)) = r.next_field()? {
        match field {
            1 => name = v.string("source.name")?,
            2 => id = Some(v.int("source.sourceId")?),
            _ => {}
        }
    }
    Ok((required(id, "source.sourceId")?, name))
}

fn decode_extension_repo(buf: &[u8]) -> PResult<ParsedBackupExtensionRepo> {
    let mut r = Reader::new(buf);
    let mut e = ParsedBackupExtensionRepo::default();
    let mut url = None;
    while let Some((field, v)) = r.next_field()? {
        match field {
            1 => url = Some(v.string("repo.url")?),
            2 => e.name = v.string("repo.name")?,
            3 => e.short_name = v.opt_string("repo.shortName")?,
            4 => e.website = v.string("repo.website")?,
            5 => e.signing_key = v.string("repo.signingKey")?,
            6 => e.discord = v.opt_string("repo.discord")?,
            7 => e.is_legacy = Some(v.bool("repo.isLegacy")?),
            8 => e.extension_list_url = v.opt_string("repo.extensionListUrl")?,
            _ => {}
        }
    }
    e.url = required(url, "repo.url")?;
    Ok(e)
}

/// `BackupManga` and `BackupAnime` share every field number Kaniyomi reads; only the type of the
/// items in field 16 differs.
///
/// A damaged row is reported in `faults` and left out; anything else that is wrong fails the title.
macro_rules! entry_decoder {
    ($fn:ident, $ty:ident, $items:ident, $decode_item:ident, $step:literal) => {
        fn $fn(buf: &[u8], faults: &mut Vec<RowFault>) -> PResult<$ty> {
            let mut r = Reader::new(buf);
            let mut m = $ty::default();
            let (mut source, mut url) = (None, None);
            let (mut items, mut history, mut tracking) = (0, 0, 0);
            while let Some((field, v)) = r.next_field()? {
                match field {
                    1 => source = Some(v.int("source")?),
                    2 => url = Some(v.string("url")?),
                    3 => m.title = v.string("title")?,
                    4 => m.artist = v.opt_string("artist")?,
                    5 => m.author = v.opt_string("author")?,
                    6 => m.description = v.opt_string("description")?,
                    7 => m.genres.push(v.string("genre")?),
                    8 => m.status = v.int32("status")?,
                    9 => m.thumbnail_url = v.opt_string("thumbnailUrl")?,
                    13 => m.date_added = v.int("dateAdded")?,
                    16 => m.$items.extend(decode_row($step, &mut items, v, $decode_item, faults)),
                    17 => v.push_ints("categories", &mut m.categories)?,
                    18 => m.tracking.extend(decode_row("tracking", &mut tracking, v, decode_tracking, faults).map(Into::into)),
                    100 => m.favorite = v.bool("favorite")?,
                    104 => m.history.extend(decode_row("history", &mut history, v, decode_history, faults)),
                    _ => {}
                }
            }
            m.source_id = required(source, "source")?;
            m.url = required(url, "url")?;
            Ok(m)
        }
    };
}
entry_decoder!(decode_manga, ParsedBackupManga, chapters, decode_chapter, "chapter");
entry_decoder!(decode_anime, ParsedBackupAnime, episodes, decode_episode, "episode");

fn decode_row<T>(
    step: &'static str,
    index: &mut usize,
    v: Value,
    decode: fn(&[u8]) -> PResult<T>,
    faults: &mut Vec<RowFault>,
) -> Option<T> {
    let at = *index;
    *index += 1;
    match v.bytes(step).and_then(decode) {
        Ok(row) => Some(row),
        Err(error) => {
            // The name (2) of a chapter, or the address (1) of whatever it is.
            let name = match v {
                Value::Bytes(b) => peek(b, 2).or_else(|| peek(b, 1)).unwrap_or_default(),
                _ => String::new(),
            };
            faults.push(RowFault { step, item: FaultItem { index: at, name }, error });
            None
        }
    }
}

/// The fields that can still be read of a damaged message, up to the damage.
fn readable(buf: &[u8]) -> impl Iterator<Item = (u64, Value<'_>)> {
    let mut r = Reader::new(buf);
    std::iter::from_fn(move || r.next_field().ok().flatten())
}

/// A text field of a damaged message.
fn peek(buf: &[u8], field: u64) -> Option<String> {
    readable(buf).filter(|(f, _)| *f == field).find_map(|(_, v)| v.string("").ok()).filter(|s| !s.is_empty())
}

// ---------------------------------------------------------------------------
// Backup decoder
// ---------------------------------------------------------------------------

/// Upper bound for decompressed backups, so a crafted gzip cannot exhaust memory.
const MAX_DECOMPRESSED: u64 = 128 * 1024 * 1024;
const MAX_BASE64_BYTES: usize = 64 * 1024 * 1024;

/// Private field holding `"kaniyomi"` in our own exports. Other apps skip unknown fields.
const FIELD_KANIYOMI_MARKER: u32 = 7000;
const FIELD_CREATED_AT: u32 = 7001;
/// JSON objects from here to 7004.
const FIELD_SETTINGS: u32 = 7002;
const FIELD_SOURCE_SETTINGS: u32 = 7003;
const FIELD_LOGINS: u32 = 7004;
/// Repositories go apart from those of the other apps (106 and 505): they decide which extensions
/// to trust by the signing key, and Kaniyomi does not know it.
const FIELD_MANGA_REPO: u32 = 7005;
const FIELD_ANIME_REPO: u32 = 7006;
const FIELD_SOURCE_LABELS: u32 = 7007;
const FIELD_FIRST_PRIVATE: u64 = FIELD_KANIYOMI_MARKER as u64;
const FIELD_LAST_PRIVATE: u64 = FIELD_SOURCE_LABELS as u64;

/// Every top-level field of any supported layout; a file with none of them is not a backup.
fn is_known_field(field: u64) -> bool {
    matches!(field, 1..=4 | 100..=109 | 500..=506)
}

fn gunzip(raw: &[u8], limit: u64) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    flate2::read::MultiGzDecoder::new(raw)
        .take(limit + 1)
        .read_to_end(&mut out)
        .map_err(|e| format!("Invalid backup file: corrupt gzip data ({e})"))?;
    if out.len() as u64 > limit {
        return Err(format!("Invalid backup file: larger than {} MiB once decompressed", limit >> 20));
    }
    Ok(out)
}

/// Collects entries one by one: a damaged entry becomes a warning instead of losing the backup.
#[derive(Default)]
struct Collector {
    decoded: usize,
    failed: Vec<BackupWarning>,
    faults: Vec<BackupFault>,
    /// Titles of each kind seen so far, readable or not.
    manga: usize,
    anime: usize,
}

impl Collector {
    fn decode<T>(&mut self, kind: WarningKind, v: Value, decode: fn(&[u8]) -> PResult<T>) -> Option<T> {
        match v.bytes("entry").and_then(decode) {
            Ok(item) => {
                self.decoded += 1;
                Some(item)
            }
            Err(error) => {
                self.failed.push(BackupWarning { kind, error });
                None
            }
        }
    }

    /// A title. What can be read of a damaged one goes with the fault, to know which it was.
    fn title<T>(&mut self, anime: bool, v: Value, decode: fn(&[u8], &mut Vec<RowFault>) -> PResult<T>) -> Option<T> {
        let seen = if anime { &mut self.anime } else { &mut self.manga };
        let title_index = *seen;
        *seen += 1;
        let mut rows = Vec::new();
        let decoded = v.bytes("title").and_then(|buf| decode(buf, &mut rows));
        if decoded.is_ok() && rows.is_empty() {
            self.decoded += 1;
            return decoded.ok();
        }
        let buf = v.bytes("title").unwrap_or_default();
        let of_title = BackupFault {
            anime,
            title_index,
            title: peek(buf, 3).unwrap_or_default(),
            source_id: readable(buf).find(|(f, _)| *f == 1).and_then(|(_, v)| v.int("").ok()),
            step: "decode",
            ..Default::default()
        };
        match decoded {
            Ok(title) => {
                self.decoded += 1;
                self.faults.extend(rows.into_iter().map(|r| BackupFault { step: r.step, item: Some(r.item), error: r.error, ..of_title.clone() }));
                Some(title)
            }
            Err(error) => {
                self.faults.push(BackupFault { error, ..of_title });
                None
            }
        }
    }
}

/// Reads the fields that only Kaniyomi writes.
fn decode_private(out: &mut ParsedBackup, c: &mut Collector, field: u32, v: Value) {
    let json = |c: &mut Collector, without_secrets: bool| {
        let read = v.bytes("settings").and_then(|buf| serde_json::from_slice::<Json>(buf).map_err(|e| e.to_string()));
        match read {
            Ok(value) => clean(value, without_secrets),
            Err(error) => {
                c.failed.push(BackupWarning { kind: WarningKind::Settings, error });
                None
            }
        }
    };
    match field {
        FIELD_CREATED_AT => out.created_at = v.int("createdAt").unwrap_or(0).max(0),
        FIELD_SETTINGS => out.settings = json(c, true),
        FIELD_SOURCE_SETTINGS => out.source_settings = json(c, true),
        FIELD_LOGINS => out.logins = json(c, false).and_then(Logins::new),
        FIELD_MANGA_REPO => out.manga_extension_repos.extend(c.decode(WarningKind::Repository, v, decode_extension_repo)),
        FIELD_ANIME_REPO => out.anime_extension_repos.extend(c.decode(WarningKind::Repository, v, decode_extension_repo)),
        // Without them the sources are still there: nothing to tell the user.
        FIELD_SOURCE_LABELS => {
            out.source_labels = v.bytes("labels").ok().and_then(|buf| serde_json::from_slice(buf).ok()).unwrap_or_default();
        }
        _ => {}
    }
}

/// Decodes a backup, gzip-compressed or plain, in any of the layouts described in the module docs.
pub fn decode_backup_bytes(raw: &[u8]) -> Result<ParsedBackup, String> {
    let unzipped;
    let buf = if raw.starts_with(&[0x1f, 0x8b]) {
        unzipped = gunzip(raw, MAX_DECOMPRESSED)?;
        unzipped.as_slice()
    } else {
        raw
    };
    if buf.is_empty() {
        return Err("Invalid backup file: it is empty".into());
    }
    // `{}`, `{"` and `{\n`, the signatures Aniyomi checks (0x7b alone is a legal Protobuf key).
    if [b"{}", b"{\"", b"{\n"].iter().any(|sig| buf.starts_with(*sig)) {
        return Err("Invalid backup file: JSON backups are not supported, use a .tachibk or .proto.gz file".into());
    }

    let mut fields = Vec::new();
    let mut r = Reader::new(buf);
    while let Some(f) = r.next_field().map_err(|e| format!("Invalid backup file: {e}"))? {
        fields.push(f);
    }
    if !fields.iter().any(|(f, _)| is_known_field(*f)) {
        return Err("Invalid backup file: not an Aniyomi, Mihon or Tachiyomi backup".into());
    }

    // Same rule as Aniyomi's `BackupDetector` (`isLegacy` defaults to true and only modern Aniyomi
    // writes it, as false), except that legacy anime without a source list also counts: fields 3
    // and 4 do not exist in the other layouts, so there is nothing to confuse them with.
    let modern = fields.iter().any(|(f, v)| *f == 500 && *v == Value::Varint(0));
    let legacy = !modern && fields.iter().any(|(f, v)| matches!(f, 3 | 4 | 103) && matches!(v, Value::Bytes(_)));
    let marker = Value::Bytes(FORMAT_KANIYOMI.as_bytes());
    let format = if fields.contains(&(u64::from(FIELD_KANIYOMI_MARKER), marker)) {
        FORMAT_KANIYOMI
    } else if legacy || fields.iter().any(|(f, _)| matches!(f, 500..=506)) {
        FORMAT_ANIYOMI
    } else {
        FORMAT_MIHON
    };

    let mut out = ParsedBackup { format: format.into(), ..Default::default() };
    let mut c = Collector::default();
    let ours = format == FORMAT_KANIYOMI;
    for (field, v) in fields {
        match (field, legacy) {
            (FIELD_FIRST_PRIVATE..=FIELD_LAST_PRIVATE, _) if ours => decode_private(&mut out, &mut c, field as u32, v),
            (104 | 105, _) => out.foreign_settings = true,
            (1, _) => out.manga.extend(c.title(false, v, decode_manga)),
            (2, _) => out.manga_categories.extend(c.decode(WarningKind::Category, v, decode_category)),
            (101, _) => out.manga_sources.extend(c.decode(WarningKind::Source, v, decode_source)),
            (3, true) | (501, false) => out.anime.extend(c.title(true, v, decode_anime)),
            (4, true) | (502, false) => out.anime_categories.extend(c.decode(WarningKind::Category, v, decode_category)),
            (103, true) | (503, false) => out.anime_sources.extend(c.decode(WarningKind::Source, v, decode_source)),
            (108, true) | (106, false) => {
                out.manga_extension_repos.extend(c.decode(WarningKind::Repository, v, decode_extension_repo));
            }
            (107, true) | (505, false) => {
                out.anime_extension_repos.extend(c.decode(WarningKind::Repository, v, decode_extension_repo));
            }
            _ => {}
        }
    }
    if c.decoded == 0 {
        if let Some(first) = c.failed.first().map(|w| &w.error).or(c.faults.first().map(|f| &f.error)) {
            return Err(format!("Invalid backup file: nothing in it could be read. {first}"));
        }
    }
    out.warnings = c.failed;
    out.faults = c.faults;

    out.manga_sources.retain(|_, name| !name.trim().is_empty());
    out.anime_sources.retain(|_, name| !name.trim().is_empty());
    for m in &mut out.manga {
        m.source_name = out.manga_sources.get(&m.source_id).cloned();
    }
    for a in &mut out.anime {
        a.source_name = out.anime_sources.get(&a.source_id).cloned();
    }
    for f in &mut out.faults {
        let names = if f.anime { &out.anime_sources } else { &out.manga_sources };
        f.source_name = f.source_id.and_then(|id| names.get(&id).cloned());
    }
    Ok(out)
}

/// [`decode_backup_bytes`] for standard or URL-safe base64, with or without padding, line breaks
/// and a `data:…;base64,` prefix.
pub fn decode_backup_base64(b64: &str) -> Result<ParsedBackup, String> {
    if b64.len() > MAX_BASE64_BYTES {
        return Err("Invalid backup data: base64 input exceeds 64 MiB".into());
    }
    let payload = match b64.trim_start().strip_prefix("data:") {
        Some(rest) => rest.split_once(',').map_or("", |(_, p)| p),
        None => b64,
    };
    let clean: String = payload
        .chars()
        .filter(|c| !c.is_ascii_whitespace() && *c != '=')
        .map(|c| match c {
            '-' => '+',
            '_' => '/',
            c => c,
        })
        .collect();
    let raw = base64::engine::general_purpose::STANDARD_NO_PAD
        .decode(clean)
        .map_err(|e| format!("Invalid backup data: not valid base64 ({e})"))?;
    decode_backup_bytes(&raw)
}

// ---------------------------------------------------------------------------
// Backup encoder
// ---------------------------------------------------------------------------

fn encode_chapter(w: &mut Writer, c: &ParsedBackupChapter) {
    w.req_str(1, &c.url);
    w.req_str(2, &c.name);
    w.opt_str(3, &c.scanlator);
    w.bool(4, c.read);
    w.bool(5, c.bookmark);
    w.int(6, c.last_page_read);
    w.int(7, c.date_fetch);
    w.int(8, c.date_upload);
    w.float(9, c.chapter_number);
    w.int(10, c.source_order);
    w.int(11, c.last_modified_at);
    w.int(12, c.version);
}

fn encode_episode(w: &mut Writer, e: &ParsedBackupEpisode) {
    w.req_str(1, &e.url);
    w.req_str(2, &e.name);
    w.opt_str(3, &e.scanlator);
    w.bool(4, e.seen);
    w.bool(5, e.bookmark);
    w.int(6, e.last_second_seen);
    w.int(16, e.total_seconds);
    w.int(7, e.date_fetch);
    w.int(8, e.date_upload);
    w.float(9, e.episode_number);
    w.int(10, e.source_order);
    w.int(11, e.last_modified_at);
    w.int(12, e.version);
    w.bool(501, e.fillermark);
    w.opt_str(502, &e.summary);
    w.opt_str(503, &e.preview_url);
}

fn encode_history(w: &mut Writer, h: &ParsedBackupHistory) {
    w.req_str(1, &h.url);
    w.req_int(2, h.last_read);
    w.int(3, h.read_duration);
}

fn encode_tracking(w: &mut Writer, t: &ParsedBackupTracking) {
    w.req_int(1, t.sync_id.into());
    w.req_int(2, t.library_id);
    w.str(4, &t.tracking_url);
    w.str(5, &t.title);
    w.float(6, t.last_chapter_read);
    w.int(7, t.total_chapters.into());
    w.float(8, t.score);
    w.int(9, t.status.into());
    w.int(10, t.started_reading_date);
    w.int(11, t.finished_reading_date);
    w.bool(12, t.private);
    w.int(100, t.media_id);
}

fn encode_category(w: &mut Writer, c: &ParsedBackupCategory) {
    w.req_str(1, &c.name);
    w.int(2, c.order);
    w.int(100, c.flags);
}

fn encode_extension_repo(w: &mut Writer, e: &ParsedBackupExtensionRepo) {
    w.req_str(1, &e.url);
    w.req_str(2, &e.name);
    w.opt_str(3, &e.short_name);
    w.req_str(4, &e.website);
    w.req_str(5, &e.signing_key);
    w.opt_str(6, &e.discord);
    if let Some(legacy) = e.is_legacy {
        w.req_int(7, legacy.into());
    }
    w.opt_str(8, &e.extension_list_url);
}

macro_rules! entry_encoder {
    ($fn:ident, $ty:ident, $items:ident, $encode_item:ident, $tracking:expr) => {
        fn $fn(w: &mut Writer, m: &$ty) {
            w.req_int(1, m.source_id);
            w.req_str(2, &m.url);
            w.str(3, &m.title);
            w.opt_str(4, &m.artist);
            w.opt_str(5, &m.author);
            w.opt_str(6, &m.description);
            for g in &m.genres {
                w.req_str(7, g);
            }
            w.int(8, m.status.into());
            w.opt_str(9, &m.thumbnail_url);
            w.int(13, m.date_added);
            for item in &m.$items {
                w.message(16, |w| $encode_item(w, item));
            }
            for c in &m.categories {
                w.req_int(17, *c);
            }
            for t in &m.tracking {
                w.message(18, |w| $tracking(w, t));
            }
            // Defaults to true, so it is `false` that has to be written.
            if !m.favorite {
                w.req_int(100, 0);
            }
            for h in &m.history {
                w.message(104, |w| encode_history(w, h));
            }
        }
    };
}
entry_encoder!(encode_manga, ParsedBackupManga, chapters, encode_chapter, encode_tracking);
entry_encoder!(encode_anime, ParsedBackupAnime, episodes, encode_episode, |w: &mut Writer, t| {
    encode_tracking(w, &ParsedBackupTracking::from(t))
});

/// The source table, completed with the names entries carry themselves.
fn encode_sources<'a>(
    w: &mut Writer,
    field: u32,
    table: &'a BTreeMap<i64, String>,
    entries: impl Iterator<Item = (i64, &'a Option<String>)>,
) {
    let mut names: BTreeMap<i64, &str> =
        entries.filter_map(|(id, name)| Some((id, name.as_deref()?))).collect();
    names.extend(table.iter().map(|(id, name)| (*id, name.as_str())));
    for (id, name) in names {
        w.message(field, |w| {
            w.str(1, name);
            w.req_int(2, id);
        });
    }
}

fn encode_private(w: &mut Writer, b: &ParsedBackup) {
    w.req_str(FIELD_KANIYOMI_MARKER, FORMAT_KANIYOMI);
    w.int(FIELD_CREATED_AT, b.created_at);
    let logins = b.logins.clone().and_then(|l| Logins::new(l.0)).map(|l| l.0);
    let labels = serde_json::to_value(&b.source_labels).ok().filter(|_| !b.source_labels.is_empty());
    for (field, json) in [
        (FIELD_SETTINGS, b.settings.clone().and_then(|v| clean(v, true))),
        (FIELD_SOURCE_SETTINGS, b.source_settings.clone().and_then(|v| clean(v, true))),
        (FIELD_LOGINS, logins),
        (FIELD_SOURCE_LABELS, labels),
    ] {
        if let Some(json) = json {
            w.req_str(field, &json.to_string());
        }
    }
}

fn encode_proto(b: &ParsedBackup) -> Vec<u8> {
    let mut w = Writer::default();
    for m in &b.manga {
        w.message(1, |w| encode_manga(w, m));
    }
    for c in &b.manga_categories {
        w.message(2, |w| encode_category(w, c));
    }
    encode_sources(&mut w, 101, &b.manga_sources, b.manga.iter().map(|m| (m.source_id, &m.source_name)));
    let ours = b.format == FORMAT_KANIYOMI;
    for e in &b.manga_extension_repos {
        w.message(if ours { FIELD_MANGA_REPO } else { 106 }, |w| encode_extension_repo(w, e));
    }

    // A manga-only "mihon" backup stays free of Aniyomi fields.
    let has_anime = !(b.anime.is_empty()
        && b.anime_categories.is_empty()
        && b.anime_sources.is_empty()
        && b.anime_extension_repos.is_empty());
    if b.format != FORMAT_MIHON || has_anime {
        w.req_int(500, 0); // isLegacy = false
        for a in &b.anime {
            w.message(501, |w| encode_anime(w, a));
        }
        for c in &b.anime_categories {
            w.message(502, |w| encode_category(w, c));
        }
        encode_sources(&mut w, 503, &b.anime_sources, b.anime.iter().map(|a| (a.source_id, &a.source_name)));
        for e in &b.anime_extension_repos {
            w.message(if ours { FIELD_ANIME_REPO } else { 505 }, |w| encode_extension_repo(w, e));
        }
    }
    if ours {
        encode_private(&mut w, b);
    }
    w.0
}

/// Encodes a gzip-compressed `.tachibk` that Aniyomi and Mihon can restore (always the modern
/// layout, also for backups decoded from the legacy one). Mihon ignores the anime half.
pub fn encode_backup_bytes(backup: &ParsedBackup) -> Result<Vec<u8>, String> {
    let proto = encode_proto(backup);
    if proto.is_empty() {
        return Err("Nothing to back up".into());
    }
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    gz.write_all(&proto)
        .and_then(|()| gz.finish())
        .map_err(|e| format!("Could not compress the backup: {e}"))
}

/// [`encode_backup_bytes`] as standard padded base64.
pub fn encode_backup_base64(backup: &ParsedBackup) -> Result<String, String> {
    Ok(base64::engine::general_purpose::STANDARD.encode(encode_backup_bytes(backup)?))
}

// ---------------------------------------------------------------------------
// Mapping to Kaniyomi
// ---------------------------------------------------------------------------

/// `SManga` / `SAnime` status code → Kaniyomi `MediaStatus`.
pub fn map_status(code: i32) -> &'static str {
    match code {
        1 => "ONGOING",
        2 | 4 => "COMPLETED", // 4 = PUBLISHING_FINISHED
        3 => "LICENSED",
        5 => "CANCELLED",
        6 => "HIATUS",
        _ => "UNKNOWN",
    }
}

/// Kaniyomi `MediaStatus` → `SManga` / `SAnime` status code, the inverse of [`map_status`].
pub fn map_status_to_code(status: &str) -> i32 {
    match status {
        "ONGOING" => 1,
        "COMPLETED" => 2,
        "LICENSED" => 3,
        "CANCELLED" => 5,
        "HIATUS" => 6,
        _ => 0,
    }
}

/// Prefix of sources Kaniyomi has no built-in extension for: `backup:<numeric source id>`.
pub const BACKUP_SOURCE_PREFIX: &str = "backup:";

struct KnownSource {
    kaniyomi_id: &'static str,
    /// Name of the source in the Android extension, compared through [`normalize_name`].
    name: &'static str,
    /// First 8 bytes of `md5("<lowercase name>/<lang>/<version>")` without the sign bit.
    /// Most IDs come from the Keiyoushi / Yuzono indexes. Miruro and AnimeHeaven use
    /// the version-one source ID formula because neither index lists them.
    id: i64,
    is_anime: bool,
}

const fn known(kaniyomi_id: &'static str, name: &'static str, id: i64, is_anime: bool) -> KnownSource {
    KnownSource { kaniyomi_id, name, id, is_anime }
}

/// The first row of a name wins name-only lookups and the first row of a Kaniyomi id wins exports.
const KNOWN_SOURCES: &[KnownSource] = &[
    known("mangadex-en", "MangaDex", 2499283573021220255, false),
    known("mangadex-es", "MangaDex", 4938773340256184018, false), // es-419
    known("mangadex-es", "MangaDex", 6400665728063187402, false), // es
    known("mangaplus-en", "MANGA Plus by SHUEISHA", 1998944621602463790, false),
    known("mangaplus-es", "MANGA Plus by SHUEISHA", 1286073245950890830, false),
    known("webtoon-en", "Webtoons.com", 2522335540328470744, false),
    known("animeheaven-en", "AnimeHeaven", 8357740258782507555, true),
    known("mangapill-en", "MangaPill", 8448310129093543312, false),
    known("mangakatana-en", "MangaKatana", 3170561626848540385, false),
    known("manhwaweb-es", "ManhwaWeb", 5943212552955476721, false),
    known("animeav1-es", "AnimeAv1", 1563723619853520901, true),
    known("jkanime-es", "Jkanime", 6007374093317538838, true),
    known("tioanime-es", "TioAnime", 3109175441268108091, true),
    known("miruro-en", "Miruro", 3667926178713451431, true),
];

/// Lowercase alphanumerics only: "Manga Pill" = "MangaPill".
fn normalize_name(name: &str) -> String {
    name.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

/// Stable positive id (64-bit FNV-1a without the sign bit) for Kaniyomi sources that have no
/// Android counterpart, such as user extensions.
fn synthetic_source_id(kaniyomi_id: &str) -> i64 {
    let hash = kaniyomi_id
        .bytes()
        .fold(0xcbf2_9ce4_8422_2325u64, |h, b| (h ^ u64::from(b)).wrapping_mul(0x0100_0000_01b3));
    (hash & i64::MAX as u64) as i64
}

/// Android source → Kaniyomi source id, or `backup:<source_id>` when there is no equivalent.
///
/// The numeric id is tried first because it is the only thing that tells the language variants of
/// a multi-language source apart (every MangaDex source is just called "MangaDex"). By name alone
/// MangaDex is `mangadex-en`, unless a suffix like "(ES)" / "(Español)" says otherwise.
pub fn map_source_id_to_kaniyomi(source_id: i64, source_name: Option<&str>, is_anime: bool) -> String {
    let candidates = || KNOWN_SOURCES.iter().filter(|s| s.is_anime == is_anime);
    if let Some(s) = candidates().find(|s| s.id == source_id) {
        return s.kaniyomi_id.into();
    }
    if let Some(name) = source_name.map(str::trim).filter(|n| !n.is_empty()) {
        // Written by `map_kaniyomi_to_source`, where the name is the Kaniyomi id itself.
        if synthetic_source_id(name) == source_id {
            return name.into();
        }
        if let Some(s) = candidates().find(|s| s.kaniyomi_id.eq_ignore_ascii_case(name)) {
            return s.kaniyomi_id.into();
        }
        let (base, suffix) = name.split_once('(').unwrap_or((name, ""));
        let spanish = normalize_name(suffix).starts_with("es");
        let base = normalize_name(base);
        let matches = || candidates().filter(|s| {
            let normalized = normalize_name(s.name);
            normalized == base
                || (s.kaniyomi_id.starts_with("mangaplus-") && base == "mangaplus")
                || (s.kaniyomi_id == "webtoon-en" && matches!(base.as_str(), "webtoon" | "webtoons"))
        });
        let localized = matches().find(|s| spanish && s.kaniyomi_id.ends_with("-es"));
        if let Some(s) = localized.or_else(|| matches().next()) {
            return s.kaniyomi_id.into();
        }
    }
    format!("{BACKUP_SOURCE_PREFIX}{source_id}")
}

/// Kaniyomi source id → `(numeric source id, source name)` for exports. The inverse of
/// [`map_source_id_to_kaniyomi`]; the name is `None` when only the number is known
/// (`backup:<id>`, `suwayomi:<id>`).
pub fn map_kaniyomi_to_source(kaniyomi_id: &str) -> (i64, Option<String>) {
    if let Some(s) = KNOWN_SOURCES.iter().find(|s| s.kaniyomi_id == kaniyomi_id) {
        return (s.id, Some(s.name.into()));
    }
    let numeric = [BACKUP_SOURCE_PREFIX, "suwayomi:"]
        .iter()
        .find_map(|p| kaniyomi_id.strip_prefix(p)?.parse().ok());
    match numeric {
        Some(id) => (id, None),
        None => (synthetic_source_id(kaniyomi_id), Some(kaniyomi_id.into())),
    }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    const NEGATIVE_ID: i64 = -6_912_345_678_901_234_567;

    /// Writes an Aniyomi-style backup whose titles come from sources Kaniyomi has no extension for,
    /// with read chapters and categories: the fixture used to try «Migrar» by hand.
    /// `KANIYOMI_MIGRATION_FIXTURE=/tmp/x.tachibk cargo test write_migration_fixture -- --ignored`
    #[test]
    #[ignore]
    fn write_migration_fixture() {
        let Ok(path) = std::env::var("KANIYOMI_MIGRATION_FIXTURE") else { return };
        const MANGAONI: i64 = 1_203_917_935_502_126_753;
        const LECTOR: i64 = 4_097_111_295_486_074_350;
        const ANIMEFLV: i64 = 7_570_101_320_206_504_111;
        let manga = |source: i64, title: &str, read: i64, partial: Option<i64>, categories: Vec<i64>| {
            let slug: String = title.to_lowercase().chars().map(|c| if c.is_alphanumeric() { c } else { '-' }).collect();
            let mut chapters: Vec<ParsedBackupChapter> = (1..=read)
                .map(|n| ParsedBackupChapter {
                    url: format!("/{slug}/capitulo-{n}"),
                    name: format!("Capítulo {n}"),
                    read: true,
                    chapter_number: n as f64,
                    last_modified_at: 1_700_000_000_000 + n * 60_000,
                    ..Default::default()
                })
                .collect();
            if let Some(page) = partial {
                let n = read + 1;
                chapters.push(ParsedBackupChapter {
                    url: format!("/{slug}/capitulo-{n}"),
                    name: format!("Capítulo {n}"),
                    last_page_read: page,
                    chapter_number: n as f64,
                    last_modified_at: 1_700_000_000_000 + n * 60_000,
                    ..Default::default()
                });
            }
            let history = chapters.iter().map(|c| ParsedBackupHistory { url: c.url.clone(), last_read: c.last_modified_at, read_duration: 0 }).collect();
            ParsedBackupManga {
                source_id: source,
                url: format!("/manga/{slug}"),
                title: title.into(),
                favorite: true,
                date_added: 1_650_000_000_000,
                categories,
                chapters,
                history,
                ..Default::default()
            }
        };
        let mut b = ParsedBackup { format: FORMAT_ANIYOMI.into(), ..Default::default() };
        b.manga_categories = vec![category("Viendo", 0, 0), category("Pendientes", 1, 0)];
        b.anime_categories = vec![category("Viendo", 0, 0)];
        b.manga_sources.insert(MANGAONI, "MangaOni".into());
        b.manga_sources.insert(LECTOR, "Lector Manga".into());
        b.anime_sources.insert(ANIMEFLV, "AnimeFLV".into());
        b.manga.push(manga(MANGAONI, "Super no Ura de Yani Suu Futari", 30, Some(5), vec![0]));
        b.manga.push(manga(MANGAONI, "Sono Bisque Doll wa Koi wo Suru", 20, None, vec![0]));
        b.manga.push(manga(MANGAONI, "Dandadan", 12, Some(3), vec![1]));
        b.manga.push(manga(LECTOR, "Kaguya-sama wa Kokurasetai: Tensai-tachi no Renai Zunousen", 50, None, vec![]));
        b.manga.push(manga(LECTOR, "Chainsaw Man", 10, Some(8), vec![1]));
        b.anime.push(ParsedBackupAnime {
            source_id: ANIMEFLV,
            url: "/anime/sousou-no-frieren".into(),
            title: "Sousou no Frieren".into(),
            favorite: true,
            date_added: 1_650_000_000_000,
            categories: vec![0],
            episodes: (1..=5)
                .map(|n| ParsedBackupEpisode {
                    url: format!("/ver/sousou-no-frieren-{n}"),
                    name: format!("Episodio {n}"),
                    seen: n < 5,
                    last_second_seen: if n < 5 { 0 } else { 600_000 },
                    total_seconds: 1_440_000,
                    episode_number: n as f64,
                    last_modified_at: 1_700_000_000_000 + n * 60_000,
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        });
        std::fs::write(&path, encode_backup_bytes(&b).unwrap()).unwrap();
        assert_eq!(decode_backup_bytes(&std::fs::read(&path).unwrap()).unwrap().manga.len(), 5);
    }

    fn s(v: &str) -> Option<String> {
        Some(v.into())
    }

    fn category(name: &str, order: i64, flags: i64) -> ParsedBackupCategory {
        ParsedBackupCategory { name: name.into(), order, flags }
    }

    fn sample_manga() -> ParsedBackupManga {
        ParsedBackupManga {
            source_id: 2499283573021220255,
            source_name: s("MangaDex"),
            url: "/manga/abc".into(),
            title: "Título ñ 漫画".into(),
            artist: s("Artist"),
            author: s("Author"),
            description: s("Line 1\nLine 2"),
            genres: vec!["Action".into(), "Drama".into()],
            status: 1,
            thumbnail_url: s("https://example.org/c.jpg"),
            date_added: 1_700_000_000_123,
            categories: vec![0, 2],
            chapters: vec![
                ParsedBackupChapter {
                    url: "/chapter/1".into(),
                    name: "Ch. 10.1".into(),
                    scanlator: s("Group"),
                    read: true,
                    bookmark: true,
                    last_page_read: 17,
                    date_fetch: 1_700_000_000_001,
                    date_upload: 1_700_000_000_002,
                    chapter_number: 10.1,
                    source_order: 3,
                    last_modified_at: 1_700_000_000,
                    version: 4,
                },
                ParsedBackupChapter {
                    url: "/chapter/2".into(),
                    name: String::new(),
                    chapter_number: -1.0,
                    ..Default::default()
                },
            ],
            history: vec![ParsedBackupHistory {
                url: "/chapter/1".into(),
                last_read: 1_700_000_005_000,
                read_duration: 60_000,
            }],
            tracking: vec![ParsedBackupTracking {
                sync_id: 2,
                library_id: 99,
                media_id: 5_000_000_000,
                tracking_url: "https://anilist.co/manga/1".into(),
                title: "T".into(),
                last_chapter_read: 10.5,
                total_chapters: 100,
                score: 8.5,
                status: 1,
                started_reading_date: 1_600_000_000_000,
                finished_reading_date: 1_650_000_000_000,
                private: true,
            }],
            favorite: true,
        }
    }

    fn sample_anime() -> ParsedBackupAnime {
        ParsedBackupAnime {
            source_id: NEGATIVE_ID,
            source_name: s("Jkanime"),
            url: "/one-piece/".into(),
            title: "One Piece".into(),
            status: 6,
            categories: vec![1],
            episodes: vec![ParsedBackupEpisode {
                url: "/one-piece/1/".into(),
                name: "Episodio 1".into(),
                scanlator: s("Sub"),
                seen: true,
                bookmark: true,
                last_second_seen: 754_000,
                total_seconds: 1_440_000,
                date_fetch: 1,
                date_upload: 2,
                episode_number: 1.5,
                source_order: 9,
                last_modified_at: 3,
                version: 1,
                fillermark: true,
                summary: s("Sum"),
                preview_url: s("https://example.org/p.jpg"),
            }],
            history: vec![ParsedBackupAnimeHistory {
                url: "/one-piece/1/".into(),
                last_read: 1_700_000_006_000,
                read_duration: 0,
            }],
            tracking: vec![ParsedBackupAnimeTracking {
                sync_id: 1,
                media_id: 21,
                last_episode_seen: 1.0,
                total_episodes: 1000,
                score: 10.0,
                started_watching_date: 7,
                finished_watching_date: 8,
                ..Default::default()
            }],
            favorite: false,
            ..Default::default()
        }
    }

    fn sample_backup() -> ParsedBackup {
        ParsedBackup {
            format: FORMAT_ANIYOMI.into(),
            manga: vec![sample_manga()],
            anime: vec![sample_anime()],
            manga_categories: vec![category("Leyendo", 0, 0), category("Favoritos", 2, 64)],
            anime_categories: vec![category("Viendo", 1, 0)],
            manga_sources: BTreeMap::from([(2499283573021220255, "MangaDex".into())]),
            anime_sources: BTreeMap::from([(NEGATIVE_ID, "Jkanime".into())]),
            manga_extension_repos: vec![ParsedBackupExtensionRepo {
                url: "https://example.org/repo".into(),
                name: "Repo".into(),
                short_name: s("R"),
                website: "https://example.org".into(),
                signing_key: "abcd".into(),
                ..Default::default()
            }],
            anime_extension_repos: vec![ParsedBackupExtensionRepo {
                url: "https://example.org/index.pb".into(),
                name: "Store".into(),
                discord: s("https://discord.gg/x"),
                is_legacy: Some(false),
                extension_list_url: s("https://example.org/list.pb"),
                ..Default::default()
            }],
            ..Default::default()
        }
    }

    fn proto(build: impl FnOnce(&mut Writer)) -> Vec<u8> {
        let mut w = Writer::default();
        build(&mut w);
        w.0
    }

    fn source_record(w: &mut Writer, name: &str, id: i64) {
        w.req_str(1, name);
        w.req_int(2, id);
    }

    #[test]
    fn modern_aniyomi_round_trip() {
        let backup = sample_backup();
        let bytes = encode_backup_bytes(&backup).unwrap();
        assert_eq!(bytes[..2], [0x1f, 0x8b]);
        assert_eq!(decode_backup_bytes(&bytes).unwrap(), backup);

        let b64 = encode_backup_base64(&backup).unwrap();
        assert_eq!(decode_backup_base64(&b64).unwrap(), backup);
    }

    #[test]
    fn plain_protobuf_is_accepted() {
        let backup = sample_backup();
        assert_eq!(decode_backup_bytes(&encode_proto(&backup)).unwrap(), backup);
    }

    #[test]
    fn base64_variants() {
        let backup = sample_backup();
        let b64 = encode_backup_base64(&backup).unwrap();
        let url_safe = b64.trim_end_matches('=').replace('+', "-").replace('/', "_");
        let wrapped = format!("data:application/octet-stream;base64,{}\r\n{}\n", &b64[..40], &b64[40..]);
        for input in [url_safe, wrapped] {
            assert_eq!(decode_backup_base64(&input).unwrap(), backup);
        }
        assert!(decode_backup_base64("¡no!").unwrap_err().contains("base64"));
        assert!(decode_backup_base64("").unwrap_err().contains("empty"));
        // The user reads a plain sentence; the technical one is only for the log.
        let read = |file: &str| user_message(&decode_backup_base64(file).unwrap_err());
        assert_eq!(read(""), "El archivo está vacío. No se cambió nada en tu biblioteca");
        assert_eq!(read("¡no!"), "Este archivo no es una copia válida o está dañado. No se cambió nada en tu biblioteca");
        assert!(read("e30=").contains(".json"));
        assert!(read("MA8=").starts_with("Este archivo no es una copia de"), "{}", read("MA8="));
        assert!(user_message("Invalid backup file: the backup is larger than 128 MiB").contains("grande"));
    }

    #[test]
    fn a_copy_cut_in_the_middle_says_that_nothing_changed() {
        let whole = encode_backup_bytes(&sample_backup()).unwrap();
        let error = decode_backup_bytes(&whole[..whole.len() * 6 / 10]).unwrap_err();
        assert_eq!(user_message(&error), "El archivo está incompleto o dañado: puede que la copia o la descarga no terminara. No se cambió nada en tu biblioteca", "{error}");
    }

    /// Bytes written by hand from the Kotlin models, so a mistake shared by our encoder and
    /// decoder cannot go unnoticed.
    #[test]
    fn decodes_handwritten_wire_bytes() {
        #[rustfmt::skip]
        let bytes = [
            0x0a, 38,                                                       // 1: BackupManga
                0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01, // source = -1
                0x12, 2, b'/', b'm',                                        // url
                0x1a, 1, b'T',                                              // title
                0x82, 0x01, 11,                                             // 16: BackupChapter
                    0x0a, 1, b'c', 0x12, 1, b'n', 0x4d, 0x00, 0x00, 0x20, 0x40, // number = 2.5f
                0x88, 0x01, 0x03,                                           // 17: categories = 3
                0xa0, 0x06, 0x00,                                           // 100: favorite = false
            0xa0, 0x1f, 0x00,                                               // 500: isLegacy = false
            0xda, 0x1f, 12,                                                 // 507: unknown message
                1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
        ];
        let b = decode_backup_bytes(&bytes).unwrap();
        assert_eq!(b.format, "aniyomi");
        let m = &b.manga[0];
        assert_eq!((m.source_id, m.url.as_str(), m.title.as_str()), (-1, "/m", "T"));
        assert_eq!(m.chapters[0].chapter_number, 2.5);
        assert_eq!(m.categories, [3]);
        assert!(!m.favorite);
    }

    #[test]
    fn encoder_always_writes_required_fields_and_is_legacy() {
        let backup = ParsedBackup {
            format: FORMAT_ANIYOMI.into(),
            anime: vec![ParsedBackupAnime {
                history: vec![Default::default()],
                tracking: vec![Default::default()],
                ..Default::default()
            }],
            ..Default::default()
        };
        #[rustfmt::skip]
        let expected = [
            0xa0, 0x1f, 0x00,               // isLegacy = false, explicitly
            0xaa, 0x1f, 18,                 // 501: BackupAnime
                0x08, 0x00, 0x12, 0x00,     // source, url
                0x92, 0x01, 4, 0x08, 0x00, 0x10, 0x00, // tracking: syncId, libraryId
                0xc2, 0x06, 4, 0x0a, 0x00, 0x10, 0x00, // history: url, lastRead
        ];
        assert_eq!(encode_proto(&backup), expected);
    }

    fn legacy_backup(with_sources: bool) -> Vec<u8> {
        proto(|w| {
            w.message(1, |w| encode_manga(w, &sample_manga()));
            w.message(2, |w| encode_category(w, &category("Manga", 0, 0)));
            w.message(3, |w| encode_anime(w, &sample_anime()));
            w.message(4, |w| encode_category(w, &category("Anime", 1, 0)));
            w.message(101, |w| source_record(w, "MangaDex", 2499283573021220255));
            if with_sources {
                w.message(103, |w| source_record(w, "Jkanime", NEGATIVE_ID));
            }
            // Legacy 106 is an extension APK, not a repo.
            w.message(106, |w| {
                w.req_str(1, "eu.kanade.tachiyomi.animeextension.es.jkanime");
                w.bytes(2, &[0xff; 32]);
            });
            w.message(107, |w| encode_extension_repo(w, &sample_backup().anime_extension_repos[0]));
            w.message(108, |w| encode_extension_repo(w, &sample_backup().manga_extension_repos[0]));
        })
    }

    #[test]
    fn legacy_aniyomi_is_detected_and_upgraded() {
        let b = decode_backup_bytes(&legacy_backup(true)).unwrap();
        let expected = ParsedBackup {
            manga_categories: vec![category("Manga", 0, 0)],
            anime_categories: vec![category("Anime", 1, 0)],
            ..sample_backup()
        };
        assert_eq!(b, expected);
        // Re-encoding produces the modern layout with the same contents.
        assert_eq!(decode_backup_bytes(&encode_backup_bytes(&b).unwrap()).unwrap(), b);
    }

    #[test]
    fn legacy_aniyomi_without_anime_sources_keeps_its_anime() {
        let b = decode_backup_bytes(&legacy_backup(false)).unwrap();
        assert_eq!(b.format, "aniyomi");
        assert_eq!(b.anime.len(), 1);
        assert_eq!(b.anime[0].source_name, None);
        assert_eq!(b.manga_extension_repos, sample_backup().manga_extension_repos);
    }

    #[test]
    fn is_legacy_false_wins_over_legacy_fields() {
        let bytes = proto(|w| {
            w.message(103, |w| source_record(w, "Old", 1));
            w.req_int(500, 0);
            w.message(501, |w| encode_anime(w, &sample_anime()));
            w.message(503, |w| source_record(w, "New", NEGATIVE_ID));
        });
        let b = decode_backup_bytes(&bytes).unwrap();
        assert_eq!(b.anime_sources, BTreeMap::from([(NEGATIVE_ID, "New".to_string())]));
        assert_eq!(b.anime[0].source_name.as_deref(), Some("New"));
    }

    #[test]
    fn mihon_manga_only() {
        let sample = sample_backup();
        let mihon = ParsedBackup {
            format: FORMAT_MIHON.into(),
            manga: sample.manga,
            manga_categories: sample.manga_categories,
            manga_sources: sample.manga_sources,
            manga_extension_repos: sample.manga_extension_repos,
            ..Default::default()
        };
        let bytes = proto(|w| {
            w.message(1, |w| encode_manga(w, &mihon.manga[0]));
            mihon.manga_categories.iter().for_each(|c| w.message(2, |w| encode_category(w, c)));
            w.message(101, |w| source_record(w, "MangaDex", 2499283573021220255));
            w.message(106, |w| encode_extension_repo(w, &mihon.manga_extension_repos[0]));
        });
        assert_eq!(decode_backup_bytes(&bytes).unwrap(), mihon);
        assert_eq!(encode_proto(&mihon), bytes, "no Aniyomi fields in a Mihon export");
    }

    #[test]
    fn kaniyomi_exports_are_recognised() {
        let backup = ParsedBackup { format: FORMAT_KANIYOMI.into(), ..sample_backup() };
        assert_eq!(decode_backup_bytes(&encode_backup_bytes(&backup).unwrap()).unwrap(), backup);
    }

    #[test]
    fn unknown_fields_are_skipped_at_every_level() {
        fn junk(w: &mut Writer) {
            w.req_int(900, -1);
            w.bytes(901, &[0xff, 0xff, 0xff]);
            w.float(902, 1.25);
            w.varint(903 << 3 | 1);
            w.0.extend_from_slice(&1.5f64.to_le_bytes());
        }
        let bytes = proto(|w| {
            junk(w);
            w.message(1, |w| {
                junk(w);
                encode_manga(w, &ParsedBackupManga { chapters: vec![], ..sample_manga() });
                w.message(16, |w| {
                    junk(w);
                    encode_chapter(w, &sample_manga().chapters[0]);
                });
                // Old "broken" history model, with an invalid field number 0.
                w.message(102, |w| w.req_str(0, "/chapter/1"));
                w.bytes(112, b"{}");
            });
            w.message(100, |w| {
                w.req_str(0, "Broken source");
                w.req_int(1, 5);
            });
            w.message(104, junk);
            junk(w);
        });
        let b = decode_backup_bytes(&bytes).unwrap();
        assert_eq!(b.format, "mihon");
        assert_eq!(b.warnings, []);
        let mut expected = sample_manga();
        expected.chapters.truncate(1);
        expected.source_name = None;
        assert_eq!(b.manga, [expected]);
    }

    #[test]
    fn signed_source_ids() {
        for id in [i64::MIN, NEGATIVE_ID, -1, 0, 1, i64::MAX] {
            let backup = ParsedBackup {
                format: FORMAT_MIHON.into(),
                manga: vec![ParsedBackupManga { source_id: id, url: "/x".into(), source_name: s("S"), ..Default::default() }],
                ..Default::default()
            };
            // The name only present on the entry ends up in the source table.
            let b = decode_backup_bytes(&encode_backup_bytes(&backup).unwrap()).unwrap();
            assert_eq!(b.manga, backup.manga);
            assert_eq!(b.manga_sources, BTreeMap::from([(id, "S".to_string())]));
        }
    }

    #[test]
    fn packed_categories_and_deprecated_tracker_id() {
        let bytes = proto(|w| {
            w.message(1, |w| {
                w.req_int(1, 1);
                w.req_str(2, "/x");
                w.bytes(17, &[1, 0x80, 0x01]);
                w.req_int(17, 5);
                w.message(18, |w| {
                    w.req_int(1, 2);
                    w.req_int(2, 0);
                    w.req_int(3, 1234);
                });
            })
        });
        let b = decode_backup_bytes(&bytes).unwrap();
        assert_eq!(b.manga[0].categories, [1, 128, 5]);
        assert_eq!(b.manga[0].tracking[0].media_id, 1234);
        assert!(b.manga[0].favorite, "favorite defaults to true");
    }

    #[test]
    fn damaged_entries_are_left_out_and_located() {
        let bytes = proto(|w| {
            w.message(1, |w| w.req_str(3, "No source nor url"));
            w.bytes(1, &[0x0a, 0x50, 0x00]);
            w.message(1, |w| encode_manga(w, &sample_manga()));
        });
        let b = decode_backup_bytes(&bytes).unwrap();
        assert_eq!(b.manga.len(), 1);
        assert_eq!(b.faults.len(), 2, "{:?}", b.faults);
        assert_eq!((b.faults[0].title.as_str(), b.faults[0].title_index, b.faults[0].step), ("No source nor url", 0, "decode"));
        assert_eq!(b.faults[1].title_index, 1);
        assert_eq!(b.file_positions(false).next(), Some(2), "where the good one is in the file");
    }

    /// A chapter that cannot be read used to take its whole title with it.
    #[test]
    fn a_damaged_row_does_not_cost_its_title() {
        let bytes = proto(|w| {
            w.message(1, |w| {
                encode_manga(w, &sample_manga());
                w.message(16, |w| w.req_str(2, "Chapter without url"));
                w.bytes(104, &[0x0a, 0x50, 0x00]);
                w.message(18, |w| w.req_str(5, "tracker without id"));
            });
            w.message(101, |w| {
                w.str(1, "Named");
                w.req_int(2, sample_manga().source_id);
            });
        });
        let b = decode_backup_bytes(&bytes).unwrap();
        let sample = sample_manga();
        assert_eq!((b.manga[0].chapters.len(), b.manga[0].history.len()), (sample.chapters.len(), sample.history.len()));
        let steps: Vec<_> = b.faults.iter().map(|f| (f.step, f.item.as_ref().unwrap().index)).collect();
        assert_eq!(steps, [("chapter", sample.chapters.len()), ("history", sample.history.len()), ("tracking", sample.tracking.len())]);
        let chapter = &b.faults[0];
        assert_eq!((chapter.item.as_ref().unwrap().name.as_str(), chapter.title.as_str()), ("Chapter without url", sample.title.as_str()));
        assert_eq!((chapter.source_id, chapter.source_name.as_deref()), (Some(sample.source_id), Some("Named")));
    }

    #[test]
    fn malformed_input_is_an_error() {
        let full = encode_proto(&sample_backup());
        let gz = encode_backup_bytes(&sample_backup()).unwrap();
        let cases: Vec<(&str, Vec<u8>, &str)> = vec![
            ("empty", vec![], "empty"),
            ("one gzip byte", vec![0x1f], "Invalid backup file"),
            ("gzip magic only", vec![0x1f, 0x8b], "gzip"),
            ("truncated gzip", gz[..gz.len() / 2].to_vec(), "gzip"),
            ("json", b"{\"version\":2}".to_vec(), "JSON"),
            ("text", b"hello world, this is not a backup".to_vec(), "Invalid backup file"),
            ("truncated message", full[..40].to_vec(), "truncated"),
            ("huge length", vec![0x0a, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01], "truncated"),
            ("endless varint", vec![0xff; 16], "malformed varint"),
            ("group", vec![0x0b, 0x0c], "wire type 3"),
            ("only unknown fields", proto(|w| w.req_int(42, 1)), "not an Aniyomi"),
            ("only unreadable entries", proto(|w| w.req_int(1, 1)), "nothing in it could be read"),
        ];
        for (name, bytes, expected) in cases {
            let err = decode_backup_bytes(&bytes).expect_err(name);
            assert!(err.contains(expected), "{name}: {err}");
        }
        assert!(encode_backup_bytes(&ParsedBackup { format: "mihon".into(), ..Default::default() }).is_err());
    }

    /// No prefix or single-byte corruption of a real backup may panic.
    #[test]
    fn corrupted_input_never_panics() {
        let full = encode_proto(&sample_backup());
        for i in 0..full.len() {
            let _ = decode_backup_bytes(&full[..i]);
            for x in [0x01, 0x07, 0x80, 0xff] {
                let mut bad = full.clone();
                bad[i] ^= x;
                let _ = decode_backup_bytes(&bad);
            }
        }
    }

    #[test]
    fn decompressed_size_is_limited() {
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        gz.write_all(&[0; 2048]).unwrap();
        let gz = gz.finish().unwrap();
        assert_eq!(gunzip(&gz, 2048).unwrap().len(), 2048);
        assert!(gunzip(&gz, 2047).unwrap_err().contains("larger than"));
    }

    #[test]
    fn model_survives_json() {
        let backup = sample_backup();
        let json = serde_json::to_value(&backup).unwrap();
        assert_eq!(json["anime"][0]["sourceId"], NEGATIVE_ID);
        assert_eq!(serde_json::from_value::<ParsedBackup>(json).unwrap(), backup);
    }

    #[test]
    fn statuses() {
        let expected = ["UNKNOWN", "ONGOING", "COMPLETED", "LICENSED", "COMPLETED", "CANCELLED", "HIATUS"];
        for (code, status) in expected.into_iter().enumerate() {
            assert_eq!(map_status(code as i32), status);
            assert_eq!(map_status(map_status_to_code(status)), status);
        }
        for code in [-1, 7, 99] {
            assert_eq!(map_status(code), "UNKNOWN");
        }
    }

    #[test]
    fn sources_map_by_id_then_name() {
        let map = map_source_id_to_kaniyomi;
        // MangaDex languages only differ in their id.
        assert_eq!(map(2499283573021220255, Some("MangaDex"), false), "mangadex-en");
        assert_eq!(map(4938773340256184018, Some("MangaDex"), false), "mangadex-es");
        assert_eq!(map(6400665728063187402, None, false), "mangadex-es");
        for (name, is_anime, expected) in [
            ("MangaDex", false, "mangadex-en"),
            ("MangaDex (EN)", false, "mangadex-en"),
            ("MangaDex (Español)", false, "mangadex-es"),
            ("Mangapill", false, "mangapill-en"),
            ("Manga Katana", false, "mangakatana-en"),
            ("ManhwaWeb", false, "manhwaweb-es"),
            ("AnimeAV1", true, "animeav1-es"),
            ("JKAnime", true, "jkanime-es"),
            ("TioAnime", true, "tioanime-es"),
            ("Miruro", true, "miruro-en"),
            ("MANGA Plus by SHUEISHA", false, "mangaplus-en"),
            ("MANGA Plus (Español)", false, "mangaplus-es"),
            ("Webtoons.com", false, "webtoon-en"),
            ("AnimeHeaven", true, "animeheaven-en"),
            // A sibling site and the wrong media type.

            ("TioHentai", true, "backup:7"),
            ("JKAnime", false, "backup:7"),
            (" ", false, "backup:7"),
        ] {
            assert_eq!(map(7, Some(name), is_anime), expected, "{name}");
        }
        assert_eq!(map(NEGATIVE_ID, None, true), format!("backup:{NEGATIVE_ID}"));
    }

    #[test]
    fn exported_sources_map_back() {
        let back = |id: &str, is_anime| {
            let (num, name) = map_kaniyomi_to_source(id);
            map_source_id_to_kaniyomi(num, name.as_deref(), is_anime)
        };
        for known in KNOWN_SOURCES {
            assert_eq!(back(known.kaniyomi_id, known.is_anime), known.kaniyomi_id);
        }
        for id in ["my-custom-source", "backup:-42"] {
            assert_eq!(back(id, false), id);
        }
        assert_eq!(back("backup:1998944621602463790", false), "mangaplus-en");
        assert_eq!(map_kaniyomi_to_source("suwayomi:123"), (123, None));
    }

    // ------------------------------------------------------------ what only Kaniyomi writes

    /// Everything the renderer must never send, as if it had.
    const FORBIDDEN: [&str; 7] = ["pin-hash", "suwayomi-key", "bridge-key", "session-id", "sync-key", "a-cookie", "device-1"];

    fn careless_settings() -> Json {
        serde_json::json!({
            "preferences": { "themeMode": "light", "appLockPin": "pin-hash", "appLockEnabled": true, "syncToken": "sync-key", "deviceId": "device-1" },
            "settings": { "downloadLimit": 3, "suwayomiToken": "suwayomi-key", "animeBridgeToken": "bridge-key", "list": [{ "Cookies": "a-cookie" }] },
            "sessionId": "session-id",
        })
    }

    #[test]
    fn what_must_never_travel_does_not_travel() {
        let source = |values: Json| serde_json::json!({ "apk-manga::org.secretscans::1": { "name": "Secret Scans", "values": values } });
        let values = serde_json::json!({ "lang": "es", "api_key": "a-secret", "smb_pwd": "a-secret", "userPass": "a-secret", "Contraseña": "a-secret", "Cookie": "a-cookie" });
        let mut backup = ParsedBackup {
            format: FORMAT_KANIYOMI.into(),
            settings: Some(careless_settings()),
            source_settings: Some(source(values.clone())),
            logins: Some(Logins(serde_json::json!({
                "anilist": { "credentials": { "accessToken": "a-secret" } },
                "sources": source(values.clone()),
                "kaniyomi": { "password": "session-id" },
                "mal": {},
            }))),
            ..Default::default()
        };
        // Whatever wrote the file: the same with one made elsewhere.
        let text = |b: &ParsedBackup| String::from_utf8_lossy(&encode_proto(b)).into_owned();
        for forbidden in FORBIDDEN {
            assert!(!text(&backup).contains(forbidden), "{forbidden}");
        }
        let decoded = decode_backup_bytes(&encode_proto(&backup)).unwrap();
        assert_eq!(decoded.settings, Some(serde_json::json!({ "preferences": { "themeMode": "light" }, "settings": { "downloadLimit": 3, "list": [{}] } })));
        assert_eq!(decoded.source_settings, Some(source(serde_json::json!({ "lang": "es" }))));
        let logins = decoded.logins.unwrap();
        assert_eq!(logins.kinds(), ["anilist", "sources"]);
        let mut without_cookie = values;
        without_cookie.as_object_mut().unwrap().remove("Cookie");
        assert_eq!(logins.0["sources"], source(without_cookie));

        assert!(text(&backup).contains("a-secret"), "picked, they are there");
        backup.keep_only(BackupParts::USUAL);
        assert!(!text(&backup).contains("a-secret"));
        assert!(decode_backup_bytes(&encode_proto(&backup)).unwrap().logins.is_none());
    }

    #[test]
    fn a_made_up_file_cannot_bring_what_is_forbidden() {
        let bytes = proto(|w| {
            w.req_int(500, 0);
            w.req_str(FIELD_KANIYOMI_MARKER, FORMAT_KANIYOMI);
            w.req_str(FIELD_SETTINGS, &careless_settings().to_string());
            w.req_str(FIELD_LOGINS, r#"{"kaniyomi":{"token":"sync-key"}}"#);
        });
        let decoded = decode_backup_bytes(&bytes).unwrap();
        let settings = decoded.settings.unwrap().to_string();
        assert!(FORBIDDEN.iter().all(|f| !settings.contains(f)), "{settings}");
        assert_eq!(decoded.logins, None);
    }

    /// Kaniyomi does not know the key of its repositories, and the other apps trust by it.
    #[test]
    fn our_repositories_are_not_given_to_the_other_apps() {
        let backup = ParsedBackup { format: FORMAT_KANIYOMI.into(), ..sample_backup() };
        let bytes = encode_proto(&backup);
        let mut r = Reader::new(&bytes);
        let mut fields = std::collections::BTreeSet::new();
        while let Some((field, _)) = r.next_field().unwrap() {
            fields.insert(field);
        }
        assert_eq!(fields.into_iter().collect::<Vec<_>>(), [1, 2, 101, 500, 501, 502, 503, 7000, 7005, 7006]);
        assert_eq!(decode_backup_bytes(&bytes).unwrap(), backup);
    }

    #[test]
    fn damaged_settings_do_not_lose_the_library() {
        let bytes = proto(|w| {
            w.message(1, |w| encode_manga(w, &sample_manga()));
            w.req_str(FIELD_KANIYOMI_MARKER, FORMAT_KANIYOMI);
            w.req_str(FIELD_SETTINGS, "{ broken");
        });
        let decoded = decode_backup_bytes(&bytes).unwrap();
        assert_eq!((decoded.manga.len(), decoded.settings), (1, None));
        assert_eq!(describe_warnings(&decoded.warnings), ["No se pudieron leer los ajustes de la copia"]);
    }

    // One file as each app writes it, by its field numbers (docs/BACKUP_FORMAT.md).

    fn preference(w: &mut Writer) {
        w.req_str(1, "pref_theme_mode_key");
        w.message(2, |w| {
            w.req_str(1, "eu.kanade.tachiyomi.data.backup.models.StringPreferenceValue");
            w.message(2, |w| w.req_str(1, "DARK"));
        });
    }

    fn inspect(bytes: &[u8]) -> crate::models::BackupContents {
        crate::backup_contents::contents(&decode_backup_bytes(bytes).unwrap(), &Default::default())
    }

    fn common(w: &mut Writer) {
        w.message(1, |w| encode_manga(w, &ParsedBackupManga { source_id: 77, url: "/m".into(), title: "M".into(), ..Default::default() }));
        w.message(2, |w| encode_category(w, &category("Leyendo", 0, 0)));
        w.message(101, |w| source_record(w, "Dead Scans", 77));
        w.message(104, preference);
        w.message(105, |w| {
            w.req_str(1, "source_77");
            w.message(2, preference);
        });
        w.message(106, |w| encode_extension_repo(w, &sample_backup().manga_extension_repos[0]));
    }

    #[test]
    fn a_file_of_mihon_says_what_it_has() {
        let found = inspect(&proto(common));
        assert_eq!((found.format.as_str(), found.manga, found.anime, found.categories, found.repos), (FORMAT_MIHON, 1, 0, 1, 1));
        assert!(found.foreign_settings && !found.settings && found.logins.is_empty() && found.source_settings == 0);
        assert_eq!(found.created_at, None);
        assert_eq!((found.sources[0].source_id.as_str(), found.sources[0].name.as_str(), found.sources[0].titles), ("backup:77", "Dead Scans", 1));
    }

    #[test]
    fn a_file_of_aniyomi_says_what_it_has() {
        let found = inspect(&proto(|w| {
            common(w);
            w.req_int(500, 0);
            w.message(501, |w| encode_anime(w, &ParsedBackupAnime { source_id: 88, url: "/a".into(), title: "A".into(), ..Default::default() }));
            w.message(502, |w| encode_category(w, &category("Viendo", 0, 0)));
            // Aniyomi leaves the name empty when it does not have the extension.
            w.message(503, |w| source_record(w, "", 88));
            w.message(504, |w| {
                w.req_str(1, "eu.kanade.tachiyomi.extension.es.x");
                w.bytes(2, &[1, 2, 3]);
            });
            w.message(505, |w| encode_extension_repo(w, &sample_backup().anime_extension_repos[0]));
            w.message(506, |w| w.req_str(1, "Botón"));
        }));
        assert_eq!((found.format.as_str(), found.manga, found.anime, found.categories, found.repos), (FORMAT_ANIYOMI, 1, 1, 2, 2));
        assert_eq!(found.sources.iter().find(|s| s.source_id == "backup:88").unwrap().name, "", "the screen gives it a readable one");
    }

    #[test]
    fn a_file_of_anikku_says_what_it_has() {
        // It keeps the episodes as chapters, and has searches (600) and feeds (610) of its own.
        let found = inspect(&proto(|w| {
            w.req_int(500, 0);
            w.message(501, |w| {
                w.req_int(1, 88);
                w.req_str(2, "/a");
                w.req_str(3, "A");
                w.message(16, |w| encode_chapter(w, &ParsedBackupChapter { url: "/e1".into(), name: "1".into(), read: true, ..Default::default() }));
                w.req_int(600, 4);
                w.req_str(805, "extra");
            });
            w.message(502, |w| {
                encode_category(w, &category("Viendo", 0, 0));
                w.req_int(900, 1);
            });
            w.message(503, |w| source_record(w, "Some Anime", 88));
            w.message(104, preference);
            w.message(600, |w| w.req_str(1, "search"));
            w.message(610, |w| w.req_int(1, 88));
        }));
        assert_eq!((found.format.as_str(), found.manga, found.anime, found.progress, found.categories), (FORMAT_ANIYOMI, 0, 1, 1, 1));
        assert_eq!(found.sources[0].name, "Some Anime");
    }
}
