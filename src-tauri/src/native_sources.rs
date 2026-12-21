//! Built-in manga sources implemented in pure Rust: no Node/Bun host and no WebView involved.
//!
//! | source id                        | upstream                                             |
//! |----------------------------------|------------------------------------------------------|
//! | `mangadex-es`, `mangadex-en`     | MangaDex API v5 (JSON)                               |
//! | `mangaplus-es`, `mangaplus-en`   | MANGA Plus by SHUEISHA, official web API (protobuf)  |
//!
//! This is a port of `extensions/manga/mangadex/mangadex-base.ts` and
//! `extensions/manga/mangaplus-base.ts`. Ids, URLs and JSON shapes (`shared/types.ts`) are the
//! same as the TypeScript sources produce, so library and history rows keep resolving whichever
//! engine served them.
//!
//! The free functions ([`get_popular`], [`search`], …) share one process-wide
//! [`NativeSourceEngine`], which owns the anonymous MANGA Plus session and its 5 minute caches.

use std::collections::{BTreeMap, HashSet};
use std::future::Future;
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use regex::{Captures, Regex};
use serde_json::{json, Value};
use tokio::sync::{Mutex, Semaphore};
use url::Url;

use crate::host_guard::{self, HostGuard, TrafficClass};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

const BROWSER_UA: &str =
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36";

// MangaDex rejects API clients that pretend to be a browser, so it gets an honest app UA.
pub(crate) const MANGADEX_UA: &str =
    concat!("Kaniyomi/", env!("CARGO_PKG_VERSION"), " (desktop manga reader; MangaDex API v5 client)");
const MD_BASE: &str = "https://mangadex.org";
const MD_API: &str = "https://api.mangadex.org";
const MD_COVERS: &str = "https://uploads.mangadex.org/covers";
const MD_PAGE_SIZE: u64 = 20;
/// `/manga` answers HTTP 400 once `offset + limit` goes past this.
const MD_MAX_WINDOW: u64 = 10_000;
/// Maximum page size of `/manga/{id}/feed`.
const MD_FEED_LIMIT: u64 = 500;
const MD_MAX_FEED_REQUESTS: usize = 20;

const MP_BASE: &str = "https://mangaplus.shueisha.co.jp";
const MP_API: &str = "https://jumpg-webapi.tokyo-cdn.com/api";
const MP_PAGE_SIZE: usize = 30;
const MP_CACHE_TTL: Duration = Duration::from_secs(5 * 60);

/// Compiles a literal pattern once and hands out the shared instance.
macro_rules! regex {
    ($pattern:expr) => {{
        static RE: OnceLock<Regex> = OnceLock::new();
        RE.get_or_init(|| Regex::new($pattern).expect("valid regex"))
    }};
}

// ----------------------------------------------------------------------------- registry

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Site {
    MangaDex,
    MangaPlus,
}

#[derive(Debug)]
struct SourceDef {
    id: &'static str,
    name: &'static str,
    site: Site,
    lang: &'static str,
    description: &'static str,
    /// MangaDex `translatedLanguage[]` values.
    md_languages: &'static [&'static str],
}

static SOURCES: [SourceDef; 4] = [
    SourceDef {
        id: "mangadex-es",
        name: "MangaDex (Español)",
        site: Site::MangaDex,
        lang: "es",
        description: "MangaDex vía API oficial v5: capítulos en español (es + es-la), imágenes en alta calidad desde MD@Home.",
        md_languages: &["es", "es-la"],
    },
    SourceDef {
        id: "mangadex-en",
        name: "MangaDex (English)",
        site: Site::MangaDex,
        lang: "en",
        description: "MangaDex via the official API v5: English chapters with full-quality pages from MD@Home.",
        md_languages: &["en"],
    },
    SourceDef {
        id: "mangaplus-es",
        name: "MANGA Plus (Español)",
        site: Site::MangaPlus,
        lang: "es",
        description: "MANGA Plus by SHUEISHA",
        md_languages: &[],
    },
    SourceDef {
        id: "mangaplus-en",
        name: "MANGA Plus (English)",
        site: Site::MangaPlus,
        lang: "en",
        description: "MANGA Plus by SHUEISHA",
        md_languages: &[],
    },
];

fn find_source(source_id: &str) -> Option<&'static SourceDef> {
    SOURCES.iter().find(|s| s.id == source_id)
}

fn source(source_id: &str) -> Result<&'static SourceDef, String> {
    find_source(source_id).ok_or_else(|| format!("\"{source_id}\" is not a native Rust source"))
}

impl SourceDef {
    fn media_id(&self, url: &str) -> String {
        format!("{}::{url}", self.id)
    }

    fn meta(&self) -> Value {
        let (base_url, icon_url) = match self.site {
            Site::MangaDex => (MD_BASE, Some("https://mangadex.org/favicon.ico")),
            Site::MangaPlus => (MP_BASE, None),
        };
        compact(json!({
            "id": self.id,
            "name": self.name,
            "type": "manga",
            "lang": self.lang,
            "version": "1.0.0",
            "baseUrl": base_url,
            "iconUrl": icon_url,
            "description": self.description,
            "supportsLatest": true,
            "nsfw": false,
            "isBuiltIn": true,
            "enabled": true,
            "sourceOrigin": "native",
        }))
    }
}

// ----------------------------------------------------------------------------- public API

/// True when `source_id` is served by this module.
pub fn is_native_rust_source(source_id: &str) -> bool {
    find_source(source_id).is_some()
}

/// `ExtensionMeta[]` of every source in this module.
pub fn list_native_rust_extensions() -> Vec<Value> {
    SOURCES.iter().map(SourceDef::meta).collect()
}

static ENGINE: OnceLock<NativeSourceEngine> = OnceLock::new();

/// Makes the sources share the limits of the rest of the app. Call it before using them.
pub fn init(guard: Arc<HostGuard>) {
    let _ = ENGINE.set(NativeSourceEngine::new(guard));
}

fn engine() -> &'static NativeSourceEngine {
    ENGINE.get_or_init(NativeSourceEngine::default)
}

/// Most popular titles → `MediaPage`. `page` is 1-based.
pub async fn get_popular(http: &reqwest::Client, source_id: &str, page: u32) -> Result<Value, String> {
    engine().get_popular(http, source_id, page).await
}

/// Most recently updated titles → `MediaPage`. `page` is 1-based.
pub async fn get_latest(http: &reqwest::Client, source_id: &str, page: u32) -> Result<Value, String> {
    engine().get_latest(http, source_id, page).await
}

/// Title search → `MediaPage`. MangaDex also accepts a pasted title URL or UUID.
pub async fn search(
    http: &reqwest::Client,
    source_id: &str,
    query: &str,
    page: u32,
    filters: Option<&Value>,
) -> Result<Value, String> {
    engine().search(http, source_id, query, page, filters).await
}

/// Mihon-style FilterList for a native source.
pub fn get_filters(source_id: &str) -> Result<Value, String> {
    let src = source(source_id)?;
    Ok(match src.site {
        Site::MangaDex => md_filter_list(src.lang == "es"),
        Site::MangaPlus => json!([]),
    })
}

/// Full metadata of one title → `MediaItem`.
pub async fn get_details(http: &reqwest::Client, source_id: &str, media_url: &str) -> Result<Value, String> {
    engine().get_details(http, source_id, media_url).await
}

/// Readable chapters, newest first → `ChapterOrEpisode[]`.
pub async fn get_chapters(http: &reqwest::Client, source_id: &str, media_url: &str) -> Result<Value, String> {
    engine().get_chapters(http, source_id, media_url).await
}

/// Pages of one chapter with the headers each needs → `MangaPageImage[]`.
pub async fn get_manga_pages(http: &reqwest::Client, source_id: &str, chapter_url: &str) -> Result<Value, String> {
    engine().get_manga_pages(http, source_id, chapter_url).await
}

// ----------------------------------------------------------------------------- engine

#[derive(Clone)]
struct HomeLists {
    popular: Vec<Value>,
    latest: Vec<Value>,
}

type Cache<T> = Mutex<Option<(Instant, T)>>;

/// MANGA Plus lists of one language.
#[derive(Default)]
struct MangaPlusCache {
    home: Cache<HomeLists>,
    catalog: Cache<Vec<Value>>,
}

/// Returns the cached value or loads it. The lock is held while loading, so concurrent callers
/// share a single request; a failed load is not cached.
async fn cached<T: Clone>(
    cache: &Cache<T>,
    load: impl Future<Output = Result<T, String>>,
) -> Result<T, String> {
    let mut slot = cache.lock().await;
    if let Some((at, value)) = slot.as_ref() {
        if at.elapsed() < MP_CACHE_TTL {
            return Ok(value.clone());
        }
    }
    let value = load.await?;
    *slot = Some((Instant::now(), value.clone()));
    Ok(value)
}

/// Serves the four native sources. Endpoints are fields so tests can target a local server.
pub struct NativeSourceEngine {
    md_api: String,
    mp_api: String,
    /// Anonymous MANGA Plus session, stable for the life of the process.
    mp_session: String,
    mp_es: MangaPlusCache,
    mp_en: MangaPlusCache,
    guard: Arc<HostGuard>,
}

impl Default for NativeSourceEngine {
    fn default() -> Self {
        Self::new(HostGuard::new(None))
    }
}

impl NativeSourceEngine {
    pub fn new(guard: Arc<HostGuard>) -> Self {
        Self::with_endpoints(MD_API, MP_API, guard)
    }

    fn with_endpoints(md_api: &str, mp_api: &str, guard: Arc<HostGuard>) -> Self {
        Self {
            md_api: md_api.to_owned(),
            mp_api: mp_api.to_owned(),
            mp_session: anonymous_session(),
            mp_es: MangaPlusCache::default(),
            mp_en: MangaPlusCache::default(),
            guard,
        }
    }

    pub async fn get_popular(&self, http: &reqwest::Client, source_id: &str, page: u32) -> Result<Value, String> {
        let src = source(source_id)?;
        match src.site {
            Site::MangaDex => self.md_list(http, src, page, &[("order[followedCount]", "desc")]).await,
            Site::MangaPlus => Ok(paginate(&self.mp_home(http, src).await?.popular, page)),
        }
    }

    pub async fn get_latest(&self, http: &reqwest::Client, source_id: &str, page: u32) -> Result<Value, String> {
        let src = source(source_id)?;
        match src.site {
            Site::MangaDex => self.md_list(http, src, page, &[("order[latestUploadedChapter]", "desc")]).await,
            Site::MangaPlus => Ok(paginate(&self.mp_home(http, src).await?.latest, page)),
        }
    }

    pub async fn search(
        &self,
        http: &reqwest::Client,
        source_id: &str,
        query: &str,
        page: u32,
        filters: Option<&Value>,
    ) -> Result<Value, String> {
        let src = source(source_id)?;
        match src.site {
            Site::MangaDex => {
                if let Some(id) = find_uuid(query) {
                    let item = self.md_details(http, src, &id).await?;
                    return Ok(json!({ "items": [item], "hasNextPage": false }));
                }
                let extra = md_search_params(query, filters);
                let borrowed: Vec<(&str, &str)> = extra.iter().map(|(k, v)| (k.as_str(), v.as_str())).collect();
                self.md_list(http, src, page, &borrowed).await
            }
            Site::MangaPlus => {
                let catalog = self.mp_catalog(http, src).await?;
                Ok(paginate(&filter_catalog(&catalog, query), page))
            }
        }
    }

    pub async fn get_details(
        &self,
        http: &reqwest::Client,
        source_id: &str,
        media_url: &str,
    ) -> Result<Value, String> {
        let src = source(source_id)?;
        match src.site {
            Site::MangaDex => self.md_details(http, src, &extract_uuid(media_url)?).await,
            Site::MangaPlus => {
                let body = self.mp_title_detail(http, src, media_url).await?;
                mp_parse_details(src, &body)
            }
        }
    }

    pub async fn get_chapters(
        &self,
        http: &reqwest::Client,
        source_id: &str,
        media_url: &str,
    ) -> Result<Value, String> {
        let src = source(source_id)?;
        match src.site {
            Site::MangaDex => self.md_chapters(http, src, &extract_uuid(media_url)?).await,
            Site::MangaPlus => {
                let title_id = mp_resource_id(media_url, "titles")?;
                let body = self.mp_title_detail(http, src, media_url).await?;
                mp_parse_chapters(src, &title_id, &body)
            }
        }
    }

    pub async fn get_manga_pages(
        &self,
        http: &reqwest::Client,
        source_id: &str,
        chapter_url: &str,
    ) -> Result<Value, String> {
        let src = source(source_id)?;
        match src.site {
            Site::MangaDex => {
                let id = extract_uuid(chapter_url)?;
                md_parse_pages(&self.md_json(http, &format!("at-home/server/{id}"), &[]).await?)
            }
            Site::MangaPlus => {
                let chapter_id = mp_resource_id(chapter_url, "viewer")?;
                let params = [
                    ("chapter_id", chapter_id.as_str()),
                    ("split", "no"),
                    ("img_quality", "high"),
                    ("clang", mp_language(src)),
                ];
                mp_parse_pages(src, &self.mp_fetch(http, "manga_viewer_v3", &params).await?)
            }
        }
    }

    // ------------------------------------------------------------------------- MangaDex

    async fn md_json(&self, http: &reqwest::Client, path: &str, params: &[(&str, &str)]) -> Result<Value, String> {
        let url = api_url(&self.md_api, path, params)?;
        let headers = [
            ("User-Agent", MANGADEX_UA),
            ("Referer", "https://mangadex.org/"),
            ("Accept", "application/json"),
        ];
        let body = fetch_bytes(http, &self.guard, url, &headers).await?;
        serde_json::from_slice(&body).map_err(|e| format!("MangaDex returned invalid JSON: {e}"))
    }

    async fn md_list(
        &self,
        http: &reqwest::Client,
        src: &SourceDef,
        page: u32,
        extra: &[(&str, &str)],
    ) -> Result<Value, String> {
        let offset = u64::from(page.max(1) - 1) * MD_PAGE_SIZE;
        if offset + MD_PAGE_SIZE > MD_MAX_WINDOW {
            return Ok(json!({ "items": [], "hasNextPage": false }));
        }
        let (limit, offset_param) = (MD_PAGE_SIZE.to_string(), offset.to_string());
        let mut params = vec![
            ("limit", limit.as_str()),
            ("offset", offset_param.as_str()),
            ("includes[]", "cover_art"),
            ("hasAvailableChapters", "true"),
        ];
        // Erotica / pornographic titles stay out unless the caller asked for a rating.
        if !extra.iter().any(|(k, _)| *k == "contentRating[]") {
            params.push(("contentRating[]", "safe"));
            params.push(("contentRating[]", "suggestive"));
        }
        params.extend(src.md_languages.iter().map(|l| ("availableTranslatedLanguage[]", *l)));
        params.extend_from_slice(extra);
        md_parse_list(src, &self.md_json(http, "manga", &params).await?, offset)
    }

    async fn md_details(&self, http: &reqwest::Client, src: &SourceDef, id: &str) -> Result<Value, String> {
        let params = [
            ("includes[]", "cover_art"),
            ("includes[]", "author"),
            ("includes[]", "artist"),
        ];
        let json = self.md_json(http, &format!("manga/{id}"), &params).await?;
        md_manga_to_item(src, &json["data"]).ok_or_else(|| "MangaDex did not return a title".into())
    }

    async fn md_chapters(&self, http: &reqwest::Client, src: &SourceDef, manga_id: &str) -> Result<Value, String> {
        let limit = MD_FEED_LIMIT.to_string();
        let path = format!("manga/{manga_id}/feed");
        let mut chapters = Vec::new();
        let mut offset = 0u64;
        for _ in 0..MD_MAX_FEED_REQUESTS {
            let offset_param = offset.to_string();
            let mut params = vec![
                ("limit", limit.as_str()),
                ("offset", offset_param.as_str()),
                // The rating belongs to the manga; never hide chapters of a title already open.
                ("contentRating[]", "safe"),
                ("contentRating[]", "suggestive"),
                ("contentRating[]", "erotica"),
                ("contentRating[]", "pornographic"),
                ("includes[]", "scanlation_group"),
                ("order[volume]", "desc"),
                ("order[chapter]", "desc"),
                ("includeFuturePublishAt", "0"),
                ("includeEmptyPages", "0"),
                ("includeExternalUrl", "0"),
            ];
            params.extend(src.md_languages.iter().map(|l| ("translatedLanguage[]", *l)));
            let json = self.md_json(http, &path, &params).await?;
            let data = md_collection(&json)?;
            chapters.extend(data.iter().filter_map(|ch| md_chapter(src, manga_id, ch)));
            offset += data.len() as u64;
            if data.is_empty() || offset >= json["total"].as_u64().unwrap_or(0) {
                break;
            }
        }
        Ok(finish_chapters(chapters))
    }

    // ------------------------------------------------------------------------- MANGA Plus

    async fn mp_fetch(
        &self,
        http: &reqwest::Client,
        endpoint: &str,
        params: &[(&str, &str)],
    ) -> Result<Vec<u8>, String> {
        let mut query = vec![("avif_enable", "no")];
        query.extend_from_slice(params);
        let url = api_url(&self.mp_api, endpoint, &query)?;
        let headers = [
            ("User-Agent", BROWSER_UA),
            ("Referer", "https://mangaplus.shueisha.co.jp/"),
            ("Accept", "application/x-protobuf"),
            ("Origin", MP_BASE),
            ("Session-Token", self.mp_session.as_str()),
        ];
        fetch_bytes(http, &self.guard, url, &headers).await
    }

    fn mp_cache(&self, src: &SourceDef) -> &MangaPlusCache {
        if src.lang == "es" {
            &self.mp_es
        } else {
            &self.mp_en
        }
    }

    async fn mp_home(&self, http: &reqwest::Client, src: &SourceDef) -> Result<HomeLists, String> {
        cached(&self.mp_cache(src).home, async {
            let lang = mp_language(src);
            let body = self.mp_fetch(http, "web/web_homeV4", &[("lang", lang), ("clang", lang)]).await?;
            mp_parse_home(src, &body)
        })
        .await
    }

    async fn mp_catalog(&self, http: &reqwest::Client, src: &SourceDef) -> Result<Vec<Value>, String> {
        cached(&self.mp_cache(src).catalog, async {
            mp_parse_catalog(src, &self.mp_fetch(http, "title_list/allV2", &[]).await?)
        })
        .await
    }

    async fn mp_title_detail(&self, http: &reqwest::Client, src: &SourceDef, url: &str) -> Result<Vec<u8>, String> {
        let title_id = mp_resource_id(url, "titles")?;
        let params = [("title_id", title_id.as_str()), ("clang", mp_language(src))];
        self.mp_fetch(http, "title_detailV4", &params).await
    }
}

// ----------------------------------------------------------------------------- HTTP

fn api_url(base: &str, path: &str, params: &[(&str, &str)]) -> Result<Url, String> {
    let mut url = Url::parse(&format!("{base}/{path}")).map_err(|e| format!("Invalid API URL: {e}"))?;
    if !params.is_empty() {
        url.query_pairs_mut().extend_pairs(params);
    }
    Ok(url)
}

async fn fetch_bytes(
    http: &reqwest::Client,
    guard: &Arc<HostGuard>,
    url: Url,
    headers: &[(&str, &str)],
) -> Result<Vec<u8>, String> {
    let permit = guard.acquire(&url, TrafficClass::Document).await?;
    let mut req = http.get(url.clone()).timeout(REQUEST_TIMEOUT);
    for (name, value) in headers {
        req = req.header(*name, *value);
    }
    let failed = |e: reqwest::Error| {
        let reason = if e.is_timeout() { "timed out".to_owned() } else { e.without_url().to_string() };
        format!("Request to {} failed: {reason}", url.host_str().unwrap_or("the source"))
    };
    let mut res = req.send().await.map_err(failed)?;
    let status = res.status();
    let error_page = if status.is_success() { Vec::new() } else { host_guard::error_prefix(&mut res).await };
    if let Some(cooldown) = permit.observe(res.url(), status.as_u16(), res.headers(), &error_page) {
        return Err(cooldown.into());
    }
    if !status.is_success() {
        return Err(format!(
            "HTTP {} {} for {url}",
            status.as_u16(),
            status.canonical_reason().unwrap_or("")
        ));
    }
    Ok(res.bytes().await.map_err(failed)?.to_vec())
}

/// Random UUID v4, like the `crypto.randomUUID()` of the web client. `RandomState` is seeded by
/// the OS; the token only labels an anonymous session, so it needs uniqueness, not secrecy.
fn anonymous_session() -> String {
    use std::hash::{BuildHasher, Hasher};
    let random = || {
        let mut hasher = std::collections::hash_map::RandomState::new().build_hasher();
        hasher.write_i64(crate::models::now_ms());
        hasher.finish()
    };
    let (hi, lo) = (random(), random());
    format!(
        "{:08x}-{:04x}-4{:03x}-{:04x}-{:012x}",
        hi >> 32,
        (hi >> 16) & 0xffff,
        hi & 0xfff,
        0x8000 | ((lo >> 48) & 0x3fff),
        lo & 0xffff_ffff_ffff
    )
}

// ----------------------------------------------------------------------------- shared helpers

/// Drops `null` members: optional fields are absent in the TypeScript contracts, never null.
fn compact(mut value: Value) -> Value {
    if let Value::Object(map) = &mut value {
        map.retain(|_, v| !v.is_null());
    }
    value
}

fn non_empty(s: String) -> Option<String> {
    (!s.is_empty()).then_some(s)
}

/// Whole numbers serialize as integers (`12`, not `12.0`), exactly like `JSON.stringify`.
fn json_number(n: f64) -> Value {
    if n.fract() == 0.0 && n.abs() < 9e15 {
        json!(n as i64)
    } else {
        json!(n)
    }
}

/// Newest chapter first (number, then upload date), without repeated ids. Oneshots (`-1`) last.
fn finish_chapters(mut chapters: Vec<Value>) -> Value {
    let mut seen = HashSet::new();
    chapters.retain(|c| seen.insert(c["url"].as_str().unwrap_or_default().to_owned()));
    let number = |c: &Value| c["number"].as_f64().unwrap_or(-1.0);
    let date = |c: &Value| c["dateUpload"].as_i64().unwrap_or(0);
    chapters.sort_by(|a, b| number(b).total_cmp(&number(a)).then_with(|| date(b).cmp(&date(a))));
    Value::Array(chapters)
}

/// SDK `parseChapterNumber`: `-1` when the text holds no number.
fn parse_chapter_number(input: &str) -> f64 {
    let text = input.to_lowercase().replace(',', ".");
    let keyword = regex!(
        r"(?:chapter|chap|ch|capitulo|capítulo|cap|episode|episodio|ep|#)\s*\.?\s*([0-9]+(?:\.[0-9]+)?)"
    );
    let parse = |c: Captures| c[1].parse::<f64>().ok();
    if let Some(n) = keyword.captures(&text).and_then(parse) {
        return n;
    }
    // "Vol. 3 - 27" must pick 27, not 3.
    let volume = regex!(r"(?:vol(?:ume|umen)?|tomo|season|temporada|s)\s*\.?\s*[0-9]+(?:\.[0-9]+)?");
    let rest = volume.replace_all(&text, " ");
    regex!(r"([0-9]+(?:\.[0-9]+)?)").captures(&rest).and_then(parse).unwrap_or(-1.0)
}

fn decode_html_entities(input: &str) -> String {
    regex!(r"(?i)&(#x[0-9a-f]+|#[0-9]+|[a-z]+);")
        .replace_all(input, |caps: &Captures| {
            let code = caps[1].to_ascii_lowercase();
            let decoded = if let Some(hex) = code.strip_prefix("#x") {
                u32::from_str_radix(hex, 16).ok().and_then(char::from_u32)
            } else if let Some(dec) = code.strip_prefix('#') {
                dec.parse().ok().and_then(char::from_u32)
            } else {
                match code.as_str() {
                    "amp" => Some('&'),
                    "lt" => Some('<'),
                    "gt" => Some('>'),
                    "quot" => Some('"'),
                    "apos" => Some('\''),
                    "nbsp" => Some(' '),
                    "hellip" => Some('…'),
                    "mdash" => Some('—'),
                    "ndash" => Some('–'),
                    "rsquo" => Some('’'),
                    "lsquo" => Some('‘'),
                    "rdquo" => Some('”'),
                    "ldquo" => Some('“'),
                    _ => None,
                }
            };
            decoded.map_or_else(|| caps[0].to_owned(), String::from)
        })
        .into_owned()
}

/// SDK `cleanText`: strips tags, decodes entities and normalises whitespace.
fn clean_text(input: &str) -> String {
    let text = regex!(r"(?i)<br\s*/?>").replace_all(input, "\n");
    let text = regex!(r"(?i)</p>").replace_all(&text, "\n\n");
    let text = regex!(r"<[^>]+>").replace_all(&text, "");
    let text = decode_html_entities(&text).replace("\r\n", "\n").replace('\r', "\n");
    let text = regex!(r"[ \t\u{a0}]+").replace_all(&text, " ");
    let lines: Vec<&str> = text.split('\n').map(str::trim).collect();
    regex!(r"\n{3,}").replace_all(&lines.join("\n"), "\n\n").trim().to_owned()
}

/// Epoch milliseconds of an ISO 8601 timestamp such as `2024-01-31T10:00:00+00:00`.
fn parse_iso_millis(input: &str) -> Option<i64> {
    let re = regex!(
        r"^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,3})[0-9]*)?(?:Z|([+-])([0-9]{2}):?([0-9]{2}))$"
    );
    let caps = re.captures(input.trim())?;
    let field = |i: usize| caps.get(i).and_then(|m| m.as_str().parse::<i64>().ok()).unwrap_or(0);
    let (year, month, day) = (field(1), field(2), field(3));
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) {
        return None;
    }
    // Days since 1970-01-01 in the proleptic Gregorian calendar, counting years from March.
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let year_of_era = y.rem_euclid(400);
    let day_of_year = (153 * ((month + 9) % 12) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days = era * 146_097 + day_of_era - 719_468;

    let millis = caps.get(7).map_or(0, |m| format!("{:0<3}", m.as_str()).parse().unwrap_or(0));
    let zone = (field(9) * 60 + field(10)) * 60;
    let zone = if caps.get(8).is_some_and(|m| m.as_str() == "-") { -zone } else { zone };
    let seconds = days * 86_400 + field(4) * 3_600 + field(5) * 60 + field(6) - zone;
    Some(seconds * 1_000 + millis)
}

/// Lowercase, accent-insensitive form used to match titles ("Pokémon" ~ "pokemon"). Covers the
/// precomposed Latin letters of Spanish, English and romanised Japanese plus combining marks.
fn search_key(text: &str) -> String {
    text.to_lowercase()
        .chars()
        .filter(|c| !('\u{300}'..='\u{36f}').contains(c))
        .map(|c| match c {
            'à'..='å' | 'ā' | 'ă' | 'ą' => 'a',
            'ç' | 'ć' | 'č' => 'c',
            'è'..='ë' | 'ē' | 'ĕ' | 'ė' | 'ę' | 'ě' => 'e',
            'ì'..='ï' | 'ĩ' | 'ī' | 'ĭ' | 'į' => 'i',
            'ñ' | 'ń' | 'ň' => 'n',
            'ò'..='ö' | 'ō' | 'ŏ' | 'ő' => 'o',
            'ś' | 'ş' | 'š' => 's',
            'ù'..='ü' | 'ũ' | 'ū' | 'ŭ' | 'ů' | 'ű' => 'u',
            'ý' | 'ÿ' => 'y',
            'ź' | 'ż' | 'ž' => 'z',
            other => other,
        })
        .collect()
}

// ----------------------------------------------------------------------------- MangaDex parsing

fn find_uuid(text: &str) -> Option<String> {
    regex!(r"(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
        .find(text)
        .map(|m| m.as_str().to_ascii_lowercase())
}

/// Accepts `https://mangadex.org/title/<uuid>`, `/chapter/<uuid>` or a bare UUID.
fn extract_uuid(url: &str) -> Result<String, String> {
    find_uuid(url).ok_or_else(|| format!("MangaDex: no UUID found in \"{url}\""))
}

fn md_image_headers() -> Value {
    json!({ "Referer": "https://mangadex.org/", "User-Agent": MANGADEX_UA })
}

fn md_collection(json: &Value) -> Result<&Vec<Value>, String> {
    json["data"].as_array().ok_or_else(|| "MangaDex returned an incomplete response".into())
}

/// Best localized string for the source. Empty maps arrive as `[]`, which simply never matches.
fn md_localized(src: &SourceDef, map: &Value, alt: &Value) -> String {
    let get = |m: &Value, lang: &str| m[lang].as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    let first = |m: &Value| m.as_object()?.values().find_map(Value::as_str).map(str::to_owned);
    let alts = alt.as_array().map(Vec::as_slice).unwrap_or_default();
    src.md_languages
        .iter()
        .chain(&["en", "ja-ro", "ja", "ko-ro", "zh-ro"])
        .find_map(|lang| get(map, lang))
        .or_else(|| src.md_languages.iter().find_map(|lang| alts.iter().find_map(|t| get(t, lang))))
        .or_else(|| first(map))
        .or_else(|| alts.first().and_then(first))
        .unwrap_or_default()
}

/// `attributes.<field>` of every relationship of type `kind`.
fn md_related<'a>(entity: &'a Value, kind: &'a str, field: &'a str) -> impl Iterator<Item = &'a str> {
    entity["relationships"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(move |r| r["type"] == kind)
        .filter_map(move |r| r["attributes"][field].as_str())
        .filter(|s| !s.is_empty())
}

fn md_status(status: &Value) -> &'static str {
    match status.as_str() {
        Some("ongoing") => "ONGOING",
        Some("completed") => "COMPLETED",
        Some("hiatus") => "HIATUS",
        Some("cancelled") => "CANCELLED",
        _ => "UNKNOWN",
    }
}

fn md_manga_to_item(src: &SourceDef, manga: &Value) -> Option<Value> {
    let id = manga["id"].as_str()?;
    let attrs = &manga["attributes"];
    let url = format!("{MD_BASE}/title/{id}");
    let names = |kind: &str| non_empty(md_related(manga, kind, "name").collect::<Vec<_>>().join(", "));
    let genres: Vec<String> = attrs["tags"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|t| md_localized(src, &t["attributes"]["name"], &Value::Null))
        .filter(|g| !g.is_empty())
        .collect();
    // `.512.jpg` is the medium thumbnail MangaDex generates for every cover.
    let cover = md_related(manga, "cover_art", "fileName")
        .next()
        .map(|file| format!("{MD_COVERS}/{id}/{file}.512.jpg"));
    Some(compact(json!({
        "id": src.media_id(&url),
        "sourceId": src.id,
        "type": "manga",
        "url": url,
        "title": clean_text(&md_localized(src, &attrs["title"], &attrs["altTitles"])),
        "thumbnailUrl": cover,
        "author": names("author"),
        "artist": names("artist"),
        "description": non_empty(clean_text(&md_localized(src, &attrs["description"], &Value::Null))),
        "genres": genres,
        "status": md_status(&attrs["status"]),
        "lang": src.lang,
        "headers": md_image_headers(),
    })))
}

fn md_parse_list(src: &SourceDef, json: &Value, offset: u64) -> Result<Value, String> {
    let data = md_collection(json)?;
    let next = offset + data.len() as u64;
    let has_next = !data.is_empty()
        && next < json["total"].as_u64().unwrap_or(0)
        && offset + 2 * MD_PAGE_SIZE <= MD_MAX_WINDOW;
    let items: Vec<Value> = data.iter().filter_map(|m| md_manga_to_item(src, m)).collect();
    Ok(json!({ "items": items, "hasNextPage": has_next }))
}

/// `None` for chapters that have no pages on MangaDex: hosted elsewhere, unavailable or empty.
fn md_chapter(src: &SourceDef, manga_id: &str, chapter: &Value) -> Option<Value> {
    let id = chapter["id"].as_str()?;
    let attrs = &chapter["attributes"];
    let text = |key: &str| attrs[key].as_str().filter(|s| !s.is_empty());
    if text("externalUrl").is_some() || attrs["isUnavailable"] == true || attrs["pages"] == 0 {
        return None;
    }
    let url = format!("{MD_BASE}/chapter/{id}");
    let number = text("chapter");
    let mut name = number.map_or_else(|| "Oneshot".to_owned(), |c| format!("Ch.{c}"));
    if let Some(volume) = text("volume") {
        name = format!("Vol.{volume} {name}");
    }
    if let Some(title) = text("title") {
        name = format!("{name} - {}", clean_text(title));
    }
    let groups: Vec<&str> = md_related(chapter, "scanlation_group", "name").collect();
    Some(compact(json!({
        "id": src.media_id(&url),
        "sourceId": src.id,
        "mediaUrl": format!("{MD_BASE}/title/{manga_id}"),
        "url": url,
        "name": name,
        "number": json_number(number.map_or(-1.0, parse_chapter_number)),
        "dateUpload": text("readableAt").or_else(|| text("publishAt")).and_then(parse_iso_millis),
        "scanlator": non_empty(groups.join(" & ")),
        "lang": text("translatedLanguage"),
    })))
}

fn md_parse_pages(json: &Value) -> Result<Value, String> {
    let chapter = &json["chapter"];
    let (Some(base), Some(hash), Some(files)) =
        (json["baseUrl"].as_str(), chapter["hash"].as_str(), chapter["data"].as_array())
    else {
        return Err("MangaDex did not return an image server for this chapter".into());
    };
    Ok(files
        .iter()
        .filter_map(Value::as_str)
        .enumerate()
        .map(|(index, file)| {
            json!({
                "index": index,
                "imageUrl": format!("{base}/data/{hash}/{file}"),
                "headers": md_image_headers(),
            })
        })
        .collect())
}

// ----------------------------------------------------------------------------- protobuf

#[derive(Debug, Clone, Copy)]
enum Field<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
}

/// Schema-less reader for the scalar and nested-message fields of MANGA Plus's web API.
#[derive(Debug)]
struct ProtoMessage<'a> {
    fields: Vec<(u64, Field<'a>)>,
}

fn read_varint(bytes: &mut &[u8]) -> Result<u64, String> {
    let mut value = 0u64;
    for shift in (0..70).step_by(7) {
        let Some((&byte, rest)) = bytes.split_first() else { break };
        *bytes = rest;
        value |= u64::from(byte & 0x7f) << shift;
        if byte < 0x80 {
            return Ok(value);
        }
    }
    Err("Invalid MANGA Plus protobuf varint".into())
}

fn take<'a>(bytes: &mut &'a [u8], len: u64) -> Result<&'a [u8], String> {
    let len = usize::try_from(len)
        .ok()
        .filter(|len| *len <= bytes.len())
        .ok_or("Truncated MANGA Plus protobuf field")?;
    let (head, rest) = bytes.split_at(len);
    *bytes = rest;
    Ok(head)
}

impl<'a> ProtoMessage<'a> {
    fn parse(mut bytes: &'a [u8]) -> Result<Self, String> {
        let mut fields = Vec::new();
        while !bytes.is_empty() {
            let tag = read_varint(&mut bytes)?;
            let field = tag >> 3;
            if field == 0 {
                return Err("Invalid MANGA Plus protobuf field".into());
            }
            match tag & 7 {
                0 => fields.push((field, Field::Varint(read_varint(&mut bytes)?))),
                1 => {
                    take(&mut bytes, 8)?;
                }
                2 => {
                    let len = read_varint(&mut bytes)?;
                    fields.push((field, Field::Bytes(take(&mut bytes, len)?)));
                }
                5 => {
                    take(&mut bytes, 4)?;
                }
                other => return Err(format!("Unsupported MANGA Plus protobuf wire type {other}")),
            }
        }
        Ok(Self { fields })
    }

    fn all(&self, field: u64) -> impl Iterator<Item = Field<'a>> + '_ {
        self.fields.iter().filter(move |(n, _)| *n == field).map(|(_, v)| *v)
    }

    /// First varint of `field`; 0 (the proto3 default) when absent.
    fn number(&self, field: u64) -> u64 {
        match self.all(field).next() {
            Some(Field::Varint(n)) => n,
            _ => 0,
        }
    }

    fn text(&self, field: u64) -> String {
        match self.all(field).next() {
            Some(Field::Bytes(b)) => String::from_utf8_lossy(b).into_owned(),
            _ => String::new(),
        }
    }

    fn message(&self, field: u64) -> Result<Option<ProtoMessage<'a>>, String> {
        match self.all(field).next() {
            Some(Field::Bytes(b)) => ProtoMessage::parse(b).map(Some),
            _ => Ok(None),
        }
    }

    fn messages(&self, field: u64) -> Result<Vec<ProtoMessage<'a>>, String> {
        self.all(field)
            .filter_map(|v| match v {
                Field::Bytes(b) => Some(ProtoMessage::parse(b)),
                Field::Varint(_) => None,
            })
            .collect()
    }

    /// Every message reached by following `path` through repeated fields, in wire order.
    fn descend(&self, path: &[u64]) -> Result<Vec<ProtoMessage<'a>>, String> {
        let Some((&first, rest)) = path.split_first() else { return Ok(Vec::new()) };
        let mut level = self.messages(first)?;
        for &field in rest {
            let mut next = Vec::new();
            for message in &level {
                next.extend(message.messages(field)?);
            }
            level = next;
        }
        Ok(level)
    }
}

// ----------------------------------------------------------------------------- MANGA Plus parsing

fn mp_language(src: &SourceDef) -> &'static str {
    if src.lang == "es" {
        "esp"
    } else {
        "eng"
    }
}

/// Response envelope: `1` = success (one view per endpoint), `2` = error with localized popups.
fn mp_view<'a>(src: &SourceDef, body: &'a [u8], view_field: u64) -> Result<ProtoMessage<'a>, String> {
    let response = ProtoMessage::parse(body)?;
    if let Some(error) = response.message(2)? {
        let popup = match error.message(if src.lang == "es" { 3 } else { 2 })? {
            Some(popup) => Some(popup),
            None => error.message(2)?,
        };
        return Err(popup
            .and_then(|p| non_empty(p.text(1)))
            .unwrap_or_else(|| "MANGA Plus could not serve this request".into()));
    }
    let view = match response.message(1)? {
        Some(success) => success.message(view_field)?,
        None => None,
    };
    view.ok_or_else(|| "MANGA Plus returned an incomplete response".into())
}

fn mp_resource_id(url: &str, resource: &str) -> Result<String, String> {
    Url::parse(MP_BASE)
        .and_then(|base| base.join(url))
        .ok()
        .and_then(|u| {
            let id = u.path().strip_prefix('/')?.strip_prefix(resource)?.strip_prefix('/')?.to_owned();
            let id = id.strip_suffix('/').unwrap_or(&id);
            (!id.is_empty() && id.bytes().all(|b| b.is_ascii_digit())).then(|| id.to_owned())
        })
        .ok_or_else(|| format!("Invalid MANGA Plus {resource} URL"))
}

fn mp_title_to_item(src: &SourceDef, title: &ProtoMessage) -> Value {
    let url = format!("{MP_BASE}/titles/{}", title.number(1));
    compact(json!({
        "id": src.media_id(&url),
        "sourceId": src.id,
        "type": "manga",
        "url": url,
        "title": clean_text(&title.text(2)),
        "author": non_empty(clean_text(&title.text(3))),
        "thumbnailUrl": non_empty(title.text(4)).or_else(|| non_empty(title.text(5))),
        "lang": src.lang,
    }))
}

/// Titles published in the source's language, first occurrence only.
fn mp_localized_titles(src: &SourceDef, titles: &[ProtoMessage]) -> Vec<Value> {
    let language = u64::from(src.lang == "es");
    let mut seen = HashSet::new();
    titles
        .iter()
        .filter(|t| t.number(1) != 0 && t.number(7) == language && seen.insert(t.number(1)))
        .map(|t| mp_title_to_item(src, t))
        .collect()
}

fn mp_parse_home(src: &SourceDef, body: &[u8]) -> Result<HomeLists, String> {
    let home = mp_view(src, body, 38)?;
    Ok(HomeLists {
        popular: mp_localized_titles(src, &home.descend(&[3, 2])?),
        // day → title group → release → title
        latest: mp_localized_titles(src, &home.descend(&[2, 2, 3, 1])?),
    })
}

fn mp_parse_catalog(src: &SourceDef, body: &[u8]) -> Result<Vec<Value>, String> {
    Ok(mp_localized_titles(src, &mp_view(src, body, 25)?.descend(&[1, 2])?))
}

const MD_GENRES: &[(&str, &str, &str)] = &[
    ("Action", "Acción", "391b0423-d847-456f-aff0-8b0cfc03066b"),
    ("Adventure", "Aventura", "87cc87cd-a395-47af-b27a-93258283bbc6"),
    ("Comedy", "Comedia", "4d32cc48-9f00-4cca-9b5a-a839f0764984"),
    ("Drama", "Drama", "b9af3a63-f058-46de-a9a0-e0c13906197a"),
    ("Fantasy", "Fantasía", "cdc58593-87dd-415e-bbc0-2ec27bf404cc"),
    ("Horror", "Horror", "cdad7e68-1419-41dd-bdce-27753074a640"),
    ("Mystery", "Misterio", "ee968100-4191-4968-93d3-f82d72be7e46"),
    ("Romance", "Romance", "423e2eae-a7a2-4a8b-ac03-a8351462d71d"),
    ("Sci-Fi", "Ciencia ficción", "256c8bd9-4904-4360-bf4f-508a76d67183"),
    ("Slice of Life", "Recuentos de la vida", "e5301a23-ebd9-49dd-a0cb-2add944c7fe9"),
    ("Sports", "Deportes", "69964a64-2f90-4d33-beeb-f3ed2875eb4c"),
    ("Thriller", "Thriller", "07251805-a27e-4d59-b488-f0bfbec15168"),
];

fn md_filter_list(spanish: bool) -> Value {
    let t = |en: &'static str, es: &'static str| -> &'static str { if spanish { es } else { en } };
    json!([
        { "type": "sort", "name": t("Sort", "Orden"), "values": [t("Relevance", "Relevancia"), t("Latest", "Recientes"), t("Follows", "Seguidores"), t("Rating", "Valoración"), t("Title", "Título")], "state": { "index": 0, "ascending": false } },
        { "type": "select", "name": t("Status", "Estado"), "values": [t("Any", "Cualquiera"), t("Ongoing", "En curso"), t("Completed", "Completado"), t("Hiatus", "En pausa"), t("Cancelled", "Cancelado")], "state": 0 },
        { "type": "select", "name": t("Demographic", "Demografía"), "values": [t("Any", "Cualquiera"), "Shounen", "Shoujo", "Seinen", "Josei"], "state": 0 },
        { "type": "select", "name": t("Content rating", "Clasificación"), "values": [t("Safe + suggestive", "Seguro + sugerente"), t("Safe", "Seguro"), t("Suggestive", "Sugerente"), t("Erotica", "Erótico"), t("Pornographic", "Pornográfico")], "state": 0 },
        { "type": "text", "name": t("Year", "Año"), "state": "" },
        { "type": "group", "name": t("Genres", "Géneros"), "state": MD_GENRES.iter().map(|(en, es, _)| json!({ "type": "tristate", "name": t(en, es), "state": 0 })).collect::<Vec<_>>() },
    ])
}

fn md_search_params(query: &str, filters: Option<&Value>) -> Vec<(String, String)> {
    let mut extra = Vec::new();
    if !query.trim().is_empty() {
        extra.push(("title".into(), query.trim().into()));
    }
    let mut order = if query.trim().is_empty() { "order[followedCount]" } else { "order[relevance]" };
    let mut ascending = false;
    if let Some(list) = filters.and_then(Value::as_array) {
        for filter in list {
            match filter["type"].as_str().unwrap_or("") {
                "sort" => {
                    if let Some(state) = filter["state"].as_object() {
                        order = match state.get("index").and_then(Value::as_i64).unwrap_or(0) {
                            1 => "order[latestUploadedChapter]",
                            2 => "order[followedCount]",
                            3 => "order[rating]",
                            4 => "order[title]",
                            _ => {
                                if query.trim().is_empty() {
                                    "order[followedCount]"
                                } else {
                                    "order[relevance]"
                                }
                            }
                        };
                        ascending = state.get("ascending").and_then(Value::as_bool).unwrap_or(false);
                    }
                }
                "select" => {
                    let state = filter["state"].as_i64().unwrap_or(0);
                    let name = filter["name"].as_str().unwrap_or("");
                    if name == "Status" || name == "Estado" {
                        if let Some(status) = ["", "ongoing", "completed", "hiatus", "cancelled"].get(state as usize).copied().filter(|s| !s.is_empty()) {
                            extra.push(("status[]".into(), status.into()));
                        }
                    } else if name == "Demographic" || name == "Demografía" {
                        if let Some(demo) = ["", "shounen", "shoujo", "seinen", "josei"].get(state as usize).copied().filter(|s| !s.is_empty()) {
                            extra.push(("publicationDemographic[]".into(), demo.into()));
                        }
                    } else if name == "Content rating" || name == "Clasificación" {
                        match state {
                            1 => extra.push(("contentRating[]".into(), "safe".into())),
                            2 => extra.push(("contentRating[]".into(), "suggestive".into())),
                            3 => extra.push(("contentRating[]".into(), "erotica".into())),
                            4 => extra.push(("contentRating[]".into(), "pornographic".into())),
                            _ => {}
                        }
                    }
                }
                "text" => {
                    let year = filter["state"].as_str().unwrap_or("").trim();
                    if year.len() == 4 && year.chars().all(|c| c.is_ascii_digit()) {
                        extra.push(("year".into(), year.into()));
                    }
                }
                "group" => {
                    if let Some(children) = filter["state"].as_array() {
                        for (i, child) in children.iter().enumerate() {
                            let Some((_, _, id)) = MD_GENRES.get(i) else { continue };
                            match child["state"].as_i64().unwrap_or(0) {
                                1 => extra.push(("includedTags[]".into(), (*id).into())),
                                2 => extra.push(("excludedTags[]".into(), (*id).into())),
                                _ => {}
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }
    extra.push((order.into(), if ascending { "asc" } else { "desc" }.into()));
    extra
}

fn filter_catalog(catalog: &[Value], query: &str) -> Vec<Value> {
    let keyword = search_key(query.trim());
    let matches = |item: &Value, key: &str| search_key(item[key].as_str().unwrap_or_default()).contains(&keyword);
    catalog
        .iter()
        .filter(|item| matches(item, "title") || matches(item, "author"))
        .cloned()
        .collect()
}

fn paginate(items: &[Value], page: u32) -> Value {
    let start = (page.max(1) as usize - 1).saturating_mul(MP_PAGE_SIZE).min(items.len());
    let end = start.saturating_add(MP_PAGE_SIZE).min(items.len());
    json!({ "items": &items[start..end], "hasNextPage": end < items.len() })
}

fn mp_parse_details(src: &SourceDef, body: &[u8]) -> Result<Value, String> {
    let detail = mp_view(src, body, 8)?;
    let title = detail.message(1)?.ok_or("MANGA Plus did not return a title")?;
    let genres: Vec<String> = detail
        .messages(31)?
        .iter()
        .map(|tag| clean_text(&tag.text(1)))
        .filter(|g| !g.is_empty())
        .collect();
    let mut item = mp_title_to_item(src, &title);
    if let Some(cover) = non_empty(detail.text(2)) {
        item["thumbnailUrl"] = cover.into();
    }
    if let Some(description) = non_empty(clean_text(&detail.text(3))) {
        item["description"] = description.into();
    }
    item["genres"] = genres.into();
    // Field 6 is the date of the next chapter: only running series have one.
    item["status"] = if detail.number(6) != 0 { "ONGOING" } else { "UNKNOWN" }.into();
    Ok(item)
}

fn mp_parse_chapters(src: &SourceDef, title_id: &str, body: &[u8]) -> Result<Value, String> {
    let detail = mp_view(src, body, 8)?;
    let mut raw = detail.messages(9)?;
    raw.extend(detail.messages(10)?);
    for group in detail.messages(28)? {
        for field in [2, 3, 4] {
            raw.extend(group.messages(field)?);
        }
    }
    raw.extend(detail.messages(38)?);
    raw.extend(detail.descend(&[47, 1])?);

    let media_url = format!("{MP_BASE}/titles/{title_id}");
    let chapters = raw
        .iter()
        // Chapter type 0 is FREE: readable on the web without a subscription or the mobile app.
        .filter(|c| c.number(2) != 0 && c.number(16) == 0)
        .map(|c| {
            let url = format!("{MP_BASE}/viewer/{}", c.number(2));
            let name = clean_text(&c.text(3));
            let subtitle = clean_text(&c.text(4));
            let full_name = match (name.is_empty(), subtitle.is_empty()) {
                (false, false) => format!("{name} · {subtitle}"),
                (true, _) => subtitle,
                (_, true) => name.clone(),
            };
            let date = Some(c.number(6)).filter(|s| *s != 0);
            compact(json!({
                "id": src.media_id(&url),
                "sourceId": src.id,
                "mediaUrl": media_url,
                "url": url,
                "name": full_name,
                "number": json_number(parse_chapter_number(&name)),
                // Seconds today; values already in milliseconds pass through.
                "dateUpload": date.map(|s| if s < 10_000_000_000 { s * 1_000 } else { s }),
                "lang": src.lang,
            }))
        })
        .collect();
    Ok(finish_chapters(chapters))
}

fn mp_parse_pages(src: &SourceDef, body: &[u8]) -> Result<Value, String> {
    let view = mp_view(src, body, 10)?;
    let viewer_token = non_empty(view.text(19));
    let hex_key = regex!(r"^(?:[0-9a-fA-F]{2})+$");
    let mut pages = Vec::new();
    for page in view.messages(1)? {
        // Entries without an image are ads, banners or the "last page" card.
        let Some(image) = page.message(1)? else { continue };
        let Some(image_url) = non_empty(image.text(1)) else { continue };
        // The local `/image` proxy consumes this header to decode the page bytes.
        let xor_key = Some(image.text(5)).filter(|key| hex_key.is_match(key));
        let headers = compact(json!({
            "Origin": MP_BASE,
            "Plus-Vw-Token": viewer_token,
            "Referer": "https://mangaplus.shueisha.co.jp/",
            "User-Agent": BROWSER_UA,
            "X-Kaniyomi-Xor-Key": xor_key,
        }));
        pages.push(json!({ "index": pages.len(), "imageUrl": image_url, "headers": headers }));
    }
    Ok(Value::Array(pages))
}

// ----------------------------------------------------------------------------- prefetch

const PREFETCH_CONCURRENCY: usize = 3;
/// Slightly above the proxy's own upstream timeout, so the proxy is the one that gives up.
const PREFETCH_TIMEOUT: Duration = Duration::from_secs(60);

/// Shared by every call, so quick page turns never multiply the number of downloads.
static PREFETCH_SLOTS: Semaphore = Semaphore::const_new(PREFETCH_CONCURRENCY);

fn prefetch_in_flight() -> &'static StdMutex<HashSet<String>> {
    static IN_FLIGHT: OnceLock<StdMutex<HashSet<String>>> = OnceLock::new();
    IN_FLIGHT.get_or_init(Default::default)
}

/// Marks a proxy URL as being warmed until dropped.
struct PrefetchClaim(String);

impl PrefetchClaim {
    fn new(url: String) -> Option<Self> {
        let mut urls = prefetch_in_flight().lock().unwrap_or_else(|e| e.into_inner());
        // Lazy on purpose: dropping a rejected claim here would lock the set again.
        urls.insert(url.clone()).then(|| Self(url))
    }
}

impl Drop for PrefetchClaim {
    fn drop(&mut self) {
        prefetch_in_flight().lock().unwrap_or_else(|e| e.into_inner()).remove(&self.0);
    }
}

/// `/image` URL spelled like `buildProxyImageUrl` in `src/lib/proxy.ts`, `v` epoch included.
fn prefetch_url(proxy_base_url: &str, image_url: &str, headers: &BTreeMap<String, String>) -> Option<String> {
    if !(image_url.starts_with("http://") || image_url.starts_with("https://")) {
        return None;
    }
    let base = proxy_base_url.trim_end_matches('/');
    #[cfg(target_os = "android")]
    if image_url.strip_prefix(base).is_some_and(|path| path.starts_with("/apk-image?")) {
        return Some(image_url.to_owned());
    }
    let headers = serde_json::to_string(headers).ok()?;
    let headers = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(headers);
    let target: String = url::form_urlencoded::byte_serialize(image_url.as_bytes()).collect();
    Some(format!("{base}/image?url={}&headers={headers}&v=2", target.replace('+', "%20")))
}

async fn warm(http: &reqwest::Client, url: &str) -> Result<(), reqwest::Error> {
    let mut res = http.get(url).timeout(PREFETCH_TIMEOUT).send().await?.error_for_status()?;
    // Drain the body: the proxy can only store a page it finished sending.
    while res.chunk().await?.is_some() {}
    Ok(())
}

async fn run_prefetch(http: reqwest::Client, claims: Vec<PrefetchClaim>) {
    let mut tasks = tokio::task::JoinSet::new();
    for claim in claims {
        // Taken before spawning so pages start downloading in reading order.
        let Ok(slot) = PREFETCH_SLOTS.acquire().await else { return };
        let http = http.clone();
        tasks.spawn(async move {
            let _slot = slot;
            if let Err(err) = warm(&http, &claim.0).await {
                log::debug!("[prefetch] skipped a page: {}", err.without_url());
            }
        });
    }
    while tasks.join_next().await.is_some() {}
}

/// Warms the local proxy's `/image` cache with the first `max_ahead` entries of `pages`, which
/// the caller passes in reading order starting right after the page on screen.
///
/// Returns immediately and never reports errors: a page that fails is fetched again when the
/// reader reaches it. At most three pages download at once, and a page already being warmed is
/// not requested twice. Works from synchronous Tauri commands too (no Tokio context needed).
pub fn spawn_prefetch_pages(
    http: reqwest::Client,
    proxy_base_url: String,
    pages: Vec<(String, BTreeMap<String, String>)>,
    max_ahead: usize,
) {
    let claims: Vec<PrefetchClaim> = pages
        .iter()
        .take(max_ahead)
        .filter_map(|(url, headers)| prefetch_url(&proxy_base_url, url, headers))
        .filter_map(PrefetchClaim::new)
        .collect();
    if claims.is_empty() {
        return;
    }
    if let Ok(runtime) = tokio::runtime::Handle::try_current() {
        runtime.spawn(run_prefetch(http, claims));
        return;
    }
    // Outside Tokio: use a short-lived runtime with its own client, because connections pooled in
    // `http` must not outlive the runtime that drives them.
    let spawned = std::thread::Builder::new().name("page-prefetch".into()).spawn(move || {
        if let Ok(runtime) = tokio::runtime::Builder::new_current_thread().enable_all().build() {
            runtime.block_on(async { run_prefetch(reqwest::Client::new(), claims).await });
        }
    });
    if let Err(err) = spawned {
        log::debug!("[prefetch] could not start: {err}");
    }
}

// ----------------------------------------------------------------------------- tests

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const MANGA: &str = "77bee52c-d2d6-44ad-a33a-1734c1fe696a";
    const CHAPTER: &str = "a54c491c-8e4c-4e97-8873-5b79e59da210";

    fn src(id: &str) -> &'static SourceDef {
        source(id).unwrap()
    }

    // ---- protobuf writer -----------------------------------------------------------------

    fn varint(mut n: u64) -> Vec<u8> {
        let mut out = Vec::new();
        while n >= 0x80 {
            out.push(n as u8 | 0x80);
            n >>= 7;
        }
        out.push(n as u8);
        out
    }

    fn num(field: u64, n: u64) -> Vec<u8> {
        [varint(field << 3), varint(n)].concat()
    }

    fn len(field: u64, body: impl AsRef<[u8]>) -> Vec<u8> {
        let body = body.as_ref();
        [varint(field << 3 | 2), varint(body.len() as u64), body.to_vec()].concat()
    }

    fn success(view_field: u64, view: Vec<u8>) -> Vec<u8> {
        len(1, len(view_field, view))
    }

    fn title(id: u64, name: &str, author: &str, language: u64) -> Vec<u8> {
        [
            num(1, id),
            len(2, name),
            len(3, author),
            len(4, format!("https://cdn.test/{id}.jpg")),
            num(7, language),
        ]
        .concat()
    }

    fn chapter(id: u64, name: &str, subtitle: &str, date: u64, kind: u64) -> Vec<u8> {
        [num(2, id), len(3, name), len(4, subtitle), num(6, date), num(16, kind)].concat()
    }

    // ---- local HTTP server ---------------------------------------------------------------

    /// Answers every request with `handler(raw request head) -> (status, body)`.
    async fn serve<F>(handler: F) -> String
    where
        F: Fn(String) -> (u16, Vec<u8>) + Send + Sync + 'static,
    {
        serve_slowly(Duration::ZERO, handler).await
    }

    async fn serve_slowly<F>(delay: Duration, handler: F) -> String
    where
        F: Fn(String) -> (u16, Vec<u8>) + Send + Sync + 'static,
    {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        let handler = Arc::new(handler);
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let handler = handler.clone();
                tokio::spawn(async move {
                    let mut head = Vec::new();
                    let mut buf = [0u8; 2048];
                    while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                        match socket.read(&mut buf).await {
                            Ok(n) if n > 0 => head.extend_from_slice(&buf[..n]),
                            _ => return,
                        }
                    }
                    let (status, body) = handler(String::from_utf8_lossy(&head).into_owned());
                    tokio::time::sleep(delay).await;
                    let head = format!(
                        "HTTP/1.1 {status} X\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = socket.write_all(&[head.into_bytes(), body].concat()).await;
                });
            }
        });
        base
    }

    fn http() -> reqwest::Client {
        reqwest::Client::builder().no_proxy().build().unwrap()
    }

    /// Decoded query pairs of a raw request head.
    fn query(head: &str) -> Vec<(String, String)> {
        let target = head.split(' ').nth(1).unwrap();
        Url::parse("http://x").unwrap().join(target).unwrap().query_pairs().into_owned().collect()
    }

    fn values<'a>(query: &'a [(String, String)], key: &str) -> Vec<&'a str> {
        query.iter().filter(|(k, _)| k == key).map(|(_, v)| v.as_str()).collect()
    }

    // ---- registry ------------------------------------------------------------------------

    #[test]
    fn registry_lists_the_four_sources_as_extension_meta() {
        let metas = list_native_rust_extensions();
        let ids: Vec<_> = metas.iter().map(|m| m["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["mangadex-es", "mangadex-en", "mangaplus-es", "mangaplus-en"]);
        for meta in &metas {
            assert!(is_native_rust_source(meta["id"].as_str().unwrap()));
            assert_eq!(meta["sourceOrigin"], "native");
            assert_eq!(meta["isBuiltIn"], true);
            assert_eq!(meta["supportsLatest"], true);
            assert_eq!(meta["type"], "manga");
            assert!(meta.as_object().unwrap().values().all(|v| !v.is_null()));
        }
        assert_eq!(metas[0]["iconUrl"], "https://mangadex.org/favicon.ico");
        assert!(metas[2].get("iconUrl").is_none());
        assert!(!is_native_rust_source("mangapill-en"));
        assert!(!is_native_rust_source(""));
    }

    #[tokio::test]
    async fn unknown_source_is_an_error() {
        let err = get_popular(&http(), "nope", 1).await.unwrap_err();
        assert!(err.contains("nope"), "{err}");
    }

    // ---- helpers -------------------------------------------------------------------------

    #[test]
    fn chapter_numbers_match_the_sdk() {
        for (input, expected) in [
            ("Chapter 12.5: The Return", 12.5),
            ("Capítulo 103 - Final", 103.0),
            ("Vol.3 Ch.27", 27.0),
            ("Vol. 3 - 27", 27.0),
            ("Episodio 7", 7.0),
            ("#001", 1.0),
            ("79,2", 79.2),
            ("Oneshot", -1.0),
            ("", -1.0),
        ] {
            assert_eq!(parse_chapter_number(input), expected, "{input}");
        }
        assert_eq!(json_number(12.0).to_string(), "12");
        assert_eq!(json_number(12.5).to_string(), "12.5");
        assert_eq!(json_number(-1.0).to_string(), "-1");
    }

    #[test]
    fn clean_text_matches_the_sdk() {
        assert_eq!(
            clean_text("<p>A&amp;B&#39;s&nbsp; <b>x</b></p><br/><br>\r\n  end&#x2026; &bogus;"),
            "A&B's x\n\nend… &bogus;"
        );
        assert_eq!(clean_text("  \t "), "");
    }

    #[test]
    fn iso_dates_become_epoch_millis() {
        assert_eq!(parse_iso_millis("1970-01-01T00:00:00+00:00"), Some(0));
        assert_eq!(parse_iso_millis("2024-02-29T12:30:15+00:00"), Some(1_709_209_815_000));
        assert_eq!(parse_iso_millis("2024-02-29T12:30:15.5Z"), Some(1_709_209_815_500));
        assert_eq!(parse_iso_millis("2024-02-29T07:30:15-05:00"), Some(1_709_209_815_000));
        assert_eq!(parse_iso_millis("2000-01-01T00:00:00Z"), Some(946_684_800_000));
        assert_eq!(parse_iso_millis("2024-13-01T00:00:00Z"), None);
        assert_eq!(parse_iso_millis("yesterday"), None);
    }

    #[test]
    fn search_key_ignores_case_and_accents() {
        assert_eq!(search_key("POKÉMON Ñandú Shōnen"), "pokemon nandu shonen");
        assert_eq!(search_key("e\u{301}a"), "ea");
    }

    #[test]
    fn anonymous_session_is_a_unique_uuid_v4() {
        let (a, b) = (anonymous_session(), anonymous_session());
        let v4 = Regex::new("^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$").unwrap();
        assert!(v4.is_match(&a) && v4.is_match(&b), "{a} {b}");
        assert_ne!(a, b);
    }

    // ---- MangaDex ------------------------------------------------------------------------

    fn md_manga() -> Value {
        json!({
            "id": MANGA,
            "type": "manga",
            "attributes": {
                "title": { "en": "The &amp; Title" },
                "altTitles": [{ "ja": "題" }, { "es-la": "El Título" }],
                "description": { "en": "English", "es": "Hola<br>mundo" },
                "status": "ongoing",
                "tags": [
                    { "attributes": { "name": { "en": "Action" }, "group": "genre" } },
                    { "attributes": { "name": [], "group": "genre" } }
                ]
            },
            "relationships": [
                { "id": "1", "type": "author", "attributes": { "name": "Ana" } },
                { "id": "2", "type": "author", "attributes": { "name": "Beto" } },
                { "id": "3", "type": "artist" },
                { "id": "4", "type": "cover_art", "attributes": { "fileName": "c.png" } }
            ]
        })
    }

    fn md_feed_entry(id: &str, volume: Value, number: Value, extra: Value) -> Value {
        let mut attributes = json!({
            "title": null, "volume": volume, "chapter": number, "pages": 10,
            "translatedLanguage": "es-la", "externalUrl": null, "isUnavailable": false,
            "publishAt": "2024-01-01T00:00:00+00:00", "readableAt": "2024-01-02T00:00:00+00:00"
        });
        for (key, value) in extra.as_object().unwrap() {
            attributes[key] = value.clone();
        }
        json!({
            "id": id, "type": "chapter", "attributes": attributes,
            "relationships": [
                { "id": "g1", "type": "scanlation_group", "attributes": { "name": "G1" } },
                { "id": "g2", "type": "scanlation_group", "attributes": { "name": "G2" } },
                { "id": "u", "type": "user" }
            ]
        })
    }

    #[test]
    fn mangadex_manga_becomes_a_media_item() {
        let url = format!("https://mangadex.org/title/{MANGA}");
        assert_eq!(
            md_manga_to_item(src("mangadex-es"), &md_manga()).unwrap(),
            json!({
                "id": format!("mangadex-es::{url}"),
                "sourceId": "mangadex-es",
                "type": "manga",
                "url": url,
                // Like the TypeScript source, the main title map wins over localized alt titles.
                "title": "The & Title",
                "thumbnailUrl": format!("https://uploads.mangadex.org/covers/{MANGA}/c.png.512.jpg"),
                "author": "Ana, Beto",
                "description": "Hola\nmundo",
                "genres": ["Action"],
                "status": "ONGOING",
                "lang": "es",
                "headers": { "Referer": "https://mangadex.org/", "User-Agent": MANGADEX_UA }
            })
        );
    }

    #[test]
    fn mangadex_tolerates_sparse_titles() {
        // PHP serializes empty maps as `[]`.
        let manga = json!({
            "id": MANGA,
            "attributes": {
                "title": { "ru": "Р" }, "altTitles": [{ "es-la": "Alterno" }],
                "description": [], "status": null, "tags": []
            },
            "relationships": []
        });
        let es = md_manga_to_item(src("mangadex-es"), &manga).unwrap();
        assert_eq!(es["title"], "Alterno");
        assert_eq!(es["status"], "UNKNOWN");
        assert_eq!(es["genres"], json!([]));
        for absent in ["thumbnailUrl", "author", "artist", "description"] {
            assert!(es.get(absent).is_none(), "{absent}");
        }
        assert_eq!(md_manga_to_item(src("mangadex-en"), &manga).unwrap()["title"], "Р");
        assert!(md_manga_to_item(src("mangadex-en"), &Value::Null).is_none());
    }

    #[test]
    fn mangadex_paging_stops_at_the_total_and_at_the_result_window() {
        let json = json!({ "data": [md_manga()], "total": 50_000 });
        let next = |offset| md_parse_list(src("mangadex-en"), &json, offset).unwrap()["hasNextPage"].clone();
        assert_eq!(next(0), true);
        assert_eq!(next(9_960), true);
        assert_eq!(next(9_980), false);
        let last = json!({ "data": [md_manga()], "total": 21 });
        assert_eq!(md_parse_list(src("mangadex-en"), &last, 20).unwrap()["hasNextPage"], false);
        assert!(md_parse_list(src("mangadex-en"), &json!({ "result": "error" }), 0).is_err());
    }

    #[test]
    fn uuids_are_extracted_from_any_url_form() {
        for input in [
            MANGA.to_uppercase(),
            format!("https://mangadex.org/title/{MANGA}/some-slug"),
            format!("/manga/{MANGA}"),
        ] {
            assert_eq!(extract_uuid(&input).unwrap(), MANGA);
        }
        assert!(extract_uuid("https://mangadex.org/title/1").is_err());
    }

    /// Every language of MangaDex asks from the same address, so they share its pause.
    #[tokio::test]
    async fn a_rate_limit_stops_every_later_request() {
        let requests = Arc::new(AtomicUsize::new(0));
        let seen = requests.clone();
        let base = serve(move |_| {
            seen.fetch_add(1, Ordering::SeqCst);
            (429, Vec::new())
        });
        let base = Url::parse(&base.await).unwrap();
        let addr = std::net::SocketAddr::from(([127, 0, 0, 1], base.port().unwrap()));
        let http = reqwest::Client::builder().resolve("api.test", addr).build().unwrap();
        let guard = HostGuard::new(None);
        let url = Url::parse(&format!("http://api.test:{}/manga", addr.port())).unwrap();
        for _ in 0..3 {
            let error = fetch_bytes(&http, &guard, url.clone(), &[]).await.unwrap_err();
            assert!(error.contains(&format!("[cooldown host=api.test:{} until=", addr.port())), "{error}");
            assert!(error.contains("reason=rate_limited]"), "{error}");
        }
        assert_eq!(requests.load(Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn mangadex_requests_and_responses_end_to_end() {
        let base = serve(|head| {
            let q = query(&head);
            let lower = head.to_lowercase();
            assert!(lower.contains(concat!("user-agent: kaniyomi/", env!("CARGO_PKG_VERSION"), " ")), "{head}");
            assert!(!lower.contains("mozilla"), "{head}");
            let path = head.split([' ', '?']).nth(1).unwrap();
            let body = if path == "/manga" {
                assert_eq!(values(&q, "availableTranslatedLanguage[]"), ["es", "es-la"]);
                assert_eq!(values(&q, "contentRating[]"), ["safe", "suggestive"]);
                assert_eq!(values(&q, "offset"), ["20"]);
                let order = q.iter().find(|(k, _)| k.starts_with("order[")).unwrap().0.clone();
                if order == "order[relevance]" {
                    assert_eq!(values(&q, "title"), ["uno & dos"]);
                }
                let mut manga = md_manga();
                manga["attributes"]["title"] = json!({ "en": order });
                json!({ "result": "ok", "data": [manga], "offset": 20, "total": 99 })
            } else if path == format!("/manga/{MANGA}") {
                assert_eq!(values(&q, "includes[]"), ["cover_art", "author", "artist"]);
                json!({ "result": "ok", "data": md_manga() })
            } else if path == format!("/at-home/server/{CHAPTER}") {
                json!({
                    "result": "ok", "baseUrl": "https://node.mangadex.network",
                    "chapter": { "hash": "h", "data": ["1.png", "2.png"], "dataSaver": ["x.jpg"] }
                })
            } else {
                return (404, b"{}".to_vec());
            };
            (200, body.to_string().into_bytes())
        })
        .await;
        let engine = NativeSourceEngine::with_endpoints(&base, "http://127.0.0.1:9", HostGuard::new(None));
        let (http, id) = (http(), "mangadex-es");

        let popular = engine.get_popular(&http, id, 2).await.unwrap();
        assert_eq!(popular["items"][0]["title"], "order[followedCount]");
        assert_eq!(popular["hasNextPage"], true);
        let latest = engine.get_latest(&http, id, 2).await.unwrap();
        assert_eq!(latest["items"][0]["title"], "order[latestUploadedChapter]");
        let found = engine.search(&http, id, " uno & dos ", 2, None).await.unwrap();
        assert_eq!(found["items"][0]["title"], "order[relevance]");

        let details = engine.get_details(&http, id, &format!("{MD_BASE}/title/{MANGA}")).await.unwrap();
        assert_eq!(details["author"], "Ana, Beto");
        let pasted = engine.search(&http, id, &format!("{MD_BASE}/title/{MANGA}/x"), 1, None).await.unwrap();
        assert_eq!(pasted, json!({ "items": [details], "hasNextPage": false }));

        let pages = engine.get_manga_pages(&http, id, &format!("{MD_BASE}/chapter/{CHAPTER}")).await.unwrap();
        assert_eq!(pages.as_array().unwrap().len(), 2);
        assert_eq!(
            pages[1],
            json!({
                "index": 1,
                "imageUrl": "https://node.mangadex.network/data/h/2.png",
                "headers": { "Referer": "https://mangadex.org/", "User-Agent": MANGADEX_UA }
            })
        );

        let err = engine.get_details(&http, id, CHAPTER).await.unwrap_err();
        assert!(err.starts_with("HTTP 404"), "{err}");
        // Past the 10 000 result window no request is made at all.
        let beyond = engine.get_popular(&http, id, 501).await.unwrap();
        assert_eq!(beyond, json!({ "items": [], "hasNextPage": false }));
    }

    #[tokio::test]
    async fn mangadex_feed_is_paginated_filtered_and_sorted() {
        let base = serve(|head| {
            let q = query(&head);
            assert_eq!(values(&q, "translatedLanguage[]"), ["es", "es-la"]);
            assert_eq!(values(&q, "limit"), ["500"]);
            let data = match values(&q, "offset")[0] {
                "0" => json!([
                    md_feed_entry("c-one", Value::Null, Value::Null, json!({})),
                    // No volume: the API lists it before the whole of volume 2.
                    md_feed_entry("c-3", Value::Null, json!("3"), json!({ "title": "A &amp; B" })),
                    md_feed_entry("c-ext", json!("9"), json!("99"), json!({ "externalUrl": "https://e.test" })),
                    md_feed_entry("c-gone", json!("9"), json!("98"), json!({ "isUnavailable": true })),
                    md_feed_entry("c-empty", json!("9"), json!("97"), json!({ "pages": 0 })),
                ]),
                "5" => json!([
                    md_feed_entry("c-10", json!("2"), json!("10.5"), json!({})),
                    md_feed_entry("c-3", Value::Null, json!("3"), json!({})),
                    md_feed_entry("c-3b", json!("1"), json!("3"), json!({ "readableAt": "2024-05-01T00:00:00+00:00" })),
                ]),
                other => panic!("unexpected offset {other}"),
            };
            (200, json!({ "result": "ok", "data": data, "total": 8 }).to_string().into_bytes())
        })
        .await;
        let engine = NativeSourceEngine::with_endpoints(&base, "http://127.0.0.1:9", HostGuard::new(None));
        let chapters = engine.get_chapters(&http(), "mangadex-es", MANGA).await.unwrap();
        let names: Vec<_> = chapters.as_array().unwrap().iter().map(|c| c["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["Vol.2 Ch.10.5", "Vol.1 Ch.3", "Ch.3 - A & B", "Oneshot"]);
        assert_eq!(
            chapters[2],
            json!({
                "id": "mangadex-es::https://mangadex.org/chapter/c-3",
                "sourceId": "mangadex-es",
                "mediaUrl": format!("https://mangadex.org/title/{MANGA}"),
                "url": "https://mangadex.org/chapter/c-3",
                "name": "Ch.3 - A & B",
                "number": 3,
                "dateUpload": 1_704_153_600_000i64,
                "scanlator": "G1 & G2",
                "lang": "es-la"
            })
        );
        assert_eq!(chapters[3]["number"], -1);
    }

    // ---- protobuf ------------------------------------------------------------------------

    #[test]
    fn protobuf_reads_documented_wire_bytes() {
        // Examples of the protobuf encoding guide: `1: 150`, `2: "testing"`, `3: { 1: 150 }`.
        let bytes = b"\x08\x96\x01\x12\x07testing\x1a\x03\x08\x96\x01";
        let m = ProtoMessage::parse(bytes).unwrap();
        assert_eq!(m.number(1), 150);
        assert_eq!(m.text(2), "testing");
        assert_eq!(m.message(3).unwrap().unwrap().number(1), 150);
        // Absent or mistyped fields fall back to the proto3 defaults.
        assert_eq!((m.number(9), m.number(2)), (0, 0));
        assert_eq!((m.text(9), m.text(1)), (String::new(), String::new()));
        assert!(m.message(9).unwrap().is_none() && m.message(1).unwrap().is_none());
    }

    #[test]
    fn protobuf_skips_fixed_fields_and_keeps_repeated_ones_in_order() {
        let bytes = [
            vec![0x09, 1, 2, 3, 4, 5, 6, 7, 8], // field 1, fixed64
            vec![0x15, 1, 2, 3, 4],             // field 2, fixed32
            len(47, num(1, 1)),
            num(100, u64::MAX),
            len(47, num(1, 2)),
        ]
        .concat();
        let m = ProtoMessage::parse(&bytes).unwrap();
        let ids: Vec<_> = m.messages(47).unwrap().iter().map(|x| x.number(1)).collect();
        assert_eq!(ids, [1, 2]);
        assert_eq!(m.number(100), u64::MAX);
    }

    #[test]
    fn protobuf_rejects_malformed_input() {
        for bytes in [
            &[0x80][..],                                  // unterminated varint
            &[0x08],                                      // tag without value
            &[0x08, 255, 255, 255, 255, 255, 255, 255, 255, 255, 255, 1], // varint over 10 bytes
            &[0x00, 0x01],                                // field number 0
            &[0x12, 0x05, b'a'],                          // truncated bytes
            &[0x12, 255, 255, 255, 255, 255, 255, 255, 255, 255, 1], // absurd length
            &[0x09, 1, 2],                                // truncated fixed64
            &[0x15, 1],                                   // truncated fixed32
            &[0x0b],                                      // deprecated group
        ] {
            assert!(ProtoMessage::parse(bytes).is_err(), "{bytes:?}");
        }
        assert!(ProtoMessage::parse(&[]).unwrap().fields.is_empty());
    }

    // ---- MANGA Plus ----------------------------------------------------------------------

    fn home_body() -> Vec<u8> {
        let ranking = len(
            3,
            [
                len(2, title(1, "Uno", "Ana", 1)),
                len(2, title(2, "Two", "Bob", 0)),
                len(2, title(1, "Uno", "Ana", 1)),
            ]
            .concat(),
        );
        let release = |t: Vec<u8>| len(3, len(1, t));
        let day = len(2, len(2, [release(title(3, "Tres", "Cid", 1)), release(title(2, "Two", "Bob", 0))].concat()));
        success(38, [ranking, day].concat())
    }

    #[test]
    fn mangaplus_home_is_split_by_language() {
        let names = |items: &[Value]| items.iter().map(|i| i["title"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
        let es = mp_parse_home(src("mangaplus-es"), &home_body()).unwrap();
        assert_eq!((names(&es.popular), names(&es.latest)), (vec!["Uno".into()], vec!["Tres".into()]));
        let en = mp_parse_home(src("mangaplus-en"), &home_body()).unwrap();
        assert_eq!((names(&en.popular), names(&en.latest)), (vec!["Two".into()], vec!["Two".into()]));
        assert_eq!(
            es.popular[0],
            json!({
                "id": "mangaplus-es::https://mangaplus.shueisha.co.jp/titles/1",
                "sourceId": "mangaplus-es",
                "type": "manga",
                "url": "https://mangaplus.shueisha.co.jp/titles/1",
                "title": "Uno",
                "author": "Ana",
                "thumbnailUrl": "https://cdn.test/1.jpg",
                "lang": "es"
            })
        );
    }

    #[test]
    fn mangaplus_errors_use_the_localized_popup() {
        let body = len(2, [len(2, len(1, "Not found")), len(3, len(1, "No encontrado"))].concat());
        assert_eq!(mp_view(src("mangaplus-en"), &body, 8).unwrap_err(), "Not found");
        assert_eq!(mp_view(src("mangaplus-es"), &body, 8).unwrap_err(), "No encontrado");
        let english_only = len(2, len(2, len(1, "Not found")));
        assert_eq!(mp_view(src("mangaplus-es"), &english_only, 8).unwrap_err(), "Not found");
        let bare = len(2, num(1, 1));
        assert!(mp_view(src("mangaplus-en"), &bare, 8).unwrap_err().contains("could not serve"));
        assert!(mp_view(src("mangaplus-en"), &success(7, vec![]), 8).unwrap_err().contains("incomplete"));
    }

    #[test]
    fn mangaplus_details_and_chapters() {
        let groups = len(
            28,
            [
                len(2, chapter(101, "#001", "Inicio", 1_700_000_000, 0)),
                len(3, chapter(102, "#002", "De pago", 1_700_000_100, 1)),
                len(4, chapter(103, "#003", "", 1_700_000_200, 0)),
            ]
            .concat(),
        );
        let body = success(
            8,
            [
                len(1, title(7, "Siete", "Eva", 1)),
                len(2, "https://cdn.test/big.jpg"),
                len(3, "Sinopsis"),
                num(6, 1_800_000_000),
                groups,
                len(31, len(1, "Acción")),
                len(31, len(1, "")),
                len(38, chapter(101, "#001", "Inicio", 1_700_000_000, 0)),
                len(47, len(1, chapter(104, "ex", "Extra", 0, 0))),
            ]
            .concat(),
        );
        let es = src("mangaplus-es");
        let item = mp_parse_details(es, &body).unwrap();
        assert_eq!(item["thumbnailUrl"], "https://cdn.test/big.jpg");
        assert_eq!(item["description"], "Sinopsis");
        assert_eq!(item["genres"], json!(["Acción"]));
        assert_eq!(item["status"], "ONGOING");

        let chapters = mp_parse_chapters(es, "7", &body).unwrap();
        let names: Vec<_> = chapters.as_array().unwrap().iter().map(|c| c["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["#003", "#001 · Inicio", "ex · Extra"]);
        assert_eq!(
            chapters[1],
            json!({
                "id": "mangaplus-es::https://mangaplus.shueisha.co.jp/viewer/101",
                "sourceId": "mangaplus-es",
                "mediaUrl": "https://mangaplus.shueisha.co.jp/titles/7",
                "url": "https://mangaplus.shueisha.co.jp/viewer/101",
                "name": "#001 · Inicio",
                "number": 1,
                "dateUpload": 1_700_000_000_000i64,
                "lang": "es"
            })
        );
        assert!(chapters[2].get("dateUpload").is_none());
    }

    #[test]
    fn mangaplus_pages_carry_the_viewer_token_and_xor_key() {
        let page = |url: &str, key: &str| len(1, len(1, [len(1, url), len(5, key)].concat()));
        let body = success(
            10,
            [
                page("https://img.test/1.jpg?a=1", "00ffA1"),
                len(1, len(2, "banner")), // not an image
                page("https://img.test/2.jpg", "not-hex"),
                len(19, "token"),
            ]
            .concat(),
        );
        let pages = mp_parse_pages(src("mangaplus-en"), &body).unwrap();
        assert_eq!(
            pages,
            json!([
                {
                    "index": 0,
                    "imageUrl": "https://img.test/1.jpg?a=1",
                    "headers": {
                        "Origin": MP_BASE, "Plus-Vw-Token": "token", "Referer": format!("{MP_BASE}/"),
                        "User-Agent": BROWSER_UA, "X-Kaniyomi-Xor-Key": "00ffA1"
                    }
                },
                {
                    "index": 1,
                    "imageUrl": "https://img.test/2.jpg",
                    "headers": {
                        "Origin": MP_BASE, "Plus-Vw-Token": "token", "Referer": format!("{MP_BASE}/"),
                        "User-Agent": BROWSER_UA
                    }
                }
            ])
        );
    }

    #[test]
    fn mangaplus_resource_ids() {
        assert_eq!(mp_resource_id("https://mangaplus.shueisha.co.jp/titles/100020", "titles").unwrap(), "100020");
        assert_eq!(mp_resource_id("/viewer/5/?x=1", "viewer").unwrap(), "5");
        for bad in ["/titles/", "/titles/1a", "/titles/1/2", "/viewer/1", "/xtitles/1"] {
            assert!(mp_resource_id(bad, "titles").is_err(), "{bad}");
        }
    }

    #[test]
    fn mangaplus_lists_are_paginated_by_thirty() {
        let items: Vec<Value> = (0..61).map(Value::from).collect();
        let shape = |page| {
            let p = paginate(&items, page);
            (p["items"].as_array().unwrap().len(), p["hasNextPage"].as_bool().unwrap())
        };
        assert_eq!([shape(0), shape(1), shape(2), shape(3), shape(4)], [
            (30, true),
            (30, true),
            (30, true),
            (1, false),
            (0, false)
        ]);
        assert_eq!(shape(u32::MAX), (0, false));
    }

    #[tokio::test]
    async fn mangaplus_lists_are_cached_and_share_one_session() {
        let hits = Arc::new(AtomicUsize::new(0));
        let sessions = Arc::new(StdMutex::new(HashSet::new()));
        let (hits2, sessions2) = (hits.clone(), sessions.clone());
        let base = serve(move |head| {
            let lower = head.to_lowercase();
            assert!(lower.contains("accept: application/x-protobuf"), "{head}");
            assert!(lower.contains("origin: https://mangaplus.shueisha.co.jp"), "{head}");
            let session = lower.lines().find_map(|l| l.strip_prefix("session-token: ")).unwrap();
            sessions2.lock().unwrap().insert(session.to_owned());
            // The first request fails: an error must not be cached.
            if hits2.fetch_add(1, Ordering::SeqCst) == 0 {
                return (500, Vec::new());
            }
            let q = query(&head);
            assert_eq!(values(&q, "avif_enable"), ["no"]);
            if head.starts_with("GET /web/web_homeV4?") {
                assert_eq!((values(&q, "lang"), values(&q, "clang")), (vec!["esp"], vec!["esp"]));
                return (200, home_body());
            }
            assert!(head.starts_with("GET /title_list/allV2?"), "{head}");
            let all = [len(2, title(1, "Pokémon", "Ana", 1)), len(2, title(4, "Otro", "José", 1))].concat();
            (200, success(25, len(1, all)))
        })
        .await;
        let engine = NativeSourceEngine::with_endpoints("http://127.0.0.1:9", &base, HostGuard::new(None));
        let (http, id) = (http(), "mangaplus-es");

        assert!(engine.get_popular(&http, id, 1).await.unwrap_err().starts_with("HTTP 500"));
        let (popular, latest) = tokio::join!(engine.get_popular(&http, id, 1), engine.get_latest(&http, id, 1));
        assert_eq!(popular.unwrap()["items"][0]["title"], "Uno");
        assert_eq!(latest.unwrap()["items"][0]["title"], "Tres");
        assert_eq!(hits.load(Ordering::SeqCst), 2, "concurrent callers share one request");

        assert_eq!(engine.search(&http, id, " pokemon ", 1, None).await.unwrap()["items"][0]["title"], "Pokémon");
        assert_eq!(engine.search(&http, id, "JOSE", 1, None).await.unwrap()["items"][0]["title"], "Otro");
        assert_eq!(engine.search(&http, id, "nada", 1, None).await.unwrap()["items"], json!([]));
        assert_eq!(hits.load(Ordering::SeqCst), 3);
        assert_eq!(sessions.lock().unwrap().len(), 1);
    }

    // ---- prefetch ------------------------------------------------------------------------

    fn page(base: &str, name: &str) -> (String, BTreeMap<String, String>) {
        let headers = BTreeMap::from([("Referer".to_owned(), "https://ñ.test/".to_owned())]);
        (format!("{base}/{name}"), headers)
    }

    async fn wait_until(what: &str, condition: impl Fn() -> bool) {
        for _ in 0..500 {
            if condition() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("timed out waiting until {what}");
    }

    #[test]
    fn prefetch_urls_match_the_frontend_spelling() {
        let headers = BTreeMap::from([("Referer".to_owned(), "https://a.test/".to_owned())]);
        assert_eq!(
            prefetch_url("http://127.0.0.1:1/", "https://a.test/b c.jpg?x=1&y=é", &headers).unwrap(),
            "http://127.0.0.1:1/image?url=https%3A%2F%2Fa.test%2Fb%20c.jpg%3Fx%3D1%26y%3D%C3%A9\
             &headers=eyJSZWZlcmVyIjoiaHR0cHM6Ly9hLnRlc3QvIn0&v=2"
        );
        assert!(prefetch_url("http://127.0.0.1:1", "data:image/png;base64,AA", &headers).is_none());
        assert!(prefetch_url("http://127.0.0.1:1", "", &headers).is_none());
    }

    #[tokio::test]
    async fn prefetch_warms_only_the_pages_ahead_and_survives_errors() {
        let seen = Arc::new(StdMutex::new(Vec::<String>::new()));
        let log = seen.clone();
        let proxy = serve_slowly(Duration::from_millis(100), move |head| {
            let target = values(&query(&head), "url")[0].to_owned();
            let status = if target.ends_with("/0") { 502 } else { 200 };
            log.lock().unwrap().push(target);
            (status, vec![0; 100_000])
        })
        .await;
        let pages: Vec<_> = (0..9).map(|i| page("https://warm.test", &i.to_string())).collect();
        spawn_prefetch_pages(http(), proxy.clone(), pages.clone(), 5);
        // Overlapping request while the first one is still running: nothing is fetched twice.
        spawn_prefetch_pages(http(), proxy.clone(), pages, 5);
        spawn_prefetch_pages(http(), proxy.clone(), Vec::new(), 5);

        wait_until("the pages are warm", || {
            seen.lock().unwrap().len() >= 5
                && !prefetch_in_flight().lock().unwrap().iter().any(|u| u.starts_with(&proxy))
        })
        .await;
        let mut urls = seen.lock().unwrap().clone();
        urls.sort();
        let expected: Vec<String> = (0..5).map(|i| format!("https://warm.test/{i}")).collect();
        assert_eq!(urls, expected);
    }

    #[tokio::test]
    async fn prefetch_downloads_at_most_three_pages_at_once() {
        // The handler runs when a request arrives; a claim is released once its page is done.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy = format!("http://{}", listener.local_addr().unwrap());
        let (open, peak, total) =
            (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
        let (open2, peak2, total2) = (open.clone(), peak.clone(), total.clone());
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let (open, peak, total) = (open2.clone(), peak2.clone(), total2.clone());
                tokio::spawn(async move {
                    let mut buf = [0u8; 4096];
                    let _ = socket.read(&mut buf).await;
                    peak.fetch_max(open.fetch_add(1, Ordering::SeqCst) + 1, Ordering::SeqCst);
                    tokio::time::sleep(Duration::from_millis(50)).await;
                    open.fetch_sub(1, Ordering::SeqCst);
                    total.fetch_add(1, Ordering::SeqCst);
                    let _ = socket
                        .write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 1\r\nconnection: close\r\n\r\nx")
                        .await;
                });
            }
        });
        let pages = (0..10).map(|i| page("https://limit.test", &i.to_string())).collect();
        spawn_prefetch_pages(http(), proxy, pages, usize::MAX);
        wait_until("all pages are served", || total.load(Ordering::SeqCst) == 10).await;
        let peak = peak.load(Ordering::SeqCst);
        assert!((1..=PREFETCH_CONCURRENCY).contains(&peak), "peak {peak}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn prefetch_works_outside_a_tokio_context() {
        let hits = Arc::new(AtomicUsize::new(0));
        let count = hits.clone();
        let proxy = serve(move |_| {
            count.fetch_add(1, Ordering::SeqCst);
            (200, vec![1])
        })
        .await;
        std::thread::spawn(move || spawn_prefetch_pages(http(), proxy, vec![page("https://sync.test", "1")], 3))
            .join()
            .unwrap();
        wait_until("the page is requested", || hits.load(Ordering::SeqCst) == 1).await;
    }

    // ---- live ----------------------------------------------------------------------------

    /// Walks popular → latest → search → details → chapters → pages → first image.
    /// Skip with `KANIYOMI_OFFLINE=1`.
    async fn live_walk(source_id: &str, query: &str) {
        if std::env::var("KANIYOMI_OFFLINE").is_ok() {
            eprintln!("KANIYOMI_OFFLINE set — skipping live test");
            return;
        }
        let http = http();
        let popular = get_popular(&http, source_id, 1).await.unwrap();
        assert!(popular["items"].as_array().unwrap().len() >= 5, "{popular}");
        let latest = get_latest(&http, source_id, 1).await.unwrap();
        assert!(!latest["items"].as_array().unwrap().is_empty());
        let found = search(&http, source_id, query, 1, None).await.unwrap();
        assert!(!found["items"].as_array().unwrap().is_empty(), "no results for {query}");

        // Licensed titles may legitimately have no readable chapters, so try a few.
        for item in latest["items"].as_array().unwrap().iter().take(6) {
            let url = item["url"].as_str().unwrap();
            let chapters = get_chapters(&http, source_id, url).await.unwrap();
            let Some(chapter) = chapters.as_array().unwrap().first() else { continue };
            let details = get_details(&http, source_id, url).await.unwrap();
            assert_eq!(details["id"], item["id"]);
            let pages = get_manga_pages(&http, source_id, chapter["url"].as_str().unwrap()).await.unwrap();
            let first = &pages[0];
            let mut req = http.get(first["imageUrl"].as_str().unwrap()).timeout(REQUEST_TIMEOUT);
            for (name, value) in first["headers"].as_object().unwrap() {
                if name != "X-Kaniyomi-Xor-Key" {
                    req = req.header(name, value.as_str().unwrap());
                }
            }
            let image = req.send().await.unwrap().error_for_status().unwrap().bytes().await.unwrap();
            assert!(image.len() > 1_000);
            eprintln!(
                "{source_id}: {} · {} chapters · {} pages · {} bytes",
                details["title"],
                chapters.as_array().unwrap().len(),
                pages.as_array().unwrap().len(),
                image.len()
            );
            return;
        }
        panic!("{source_id}: no readable chapter in the latest titles");
    }

    #[tokio::test]
    async fn live_mangadex_es() {
        live_walk("mangadex-es", "naruto").await;
    }

    #[tokio::test]
    async fn live_mangadex_en() {
        live_walk("mangadex-en", "spice and wolf").await;
    }

    #[tokio::test]
    async fn live_mangaplus_es() {
        live_walk("mangaplus-es", "one piece").await;
    }

    #[tokio::test]
    async fn live_mangaplus_en() {
        live_walk("mangaplus-en", "one piece").await;
    }
}
