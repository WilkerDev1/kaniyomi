//! Optional bridge to a local Suwayomi-Server (<https://github.com/Suwayomi/Suwayomi-Server>)
//! through its GraphQL API (`<url>/api/graphql`) — 100% Rust (`reqwest`).
//!
//! When `suwayomiEnabled` is true every installed Suwayomi source is exposed to Kaniyomi as an
//! extra manga source with id `suwayomi:<sourceId>`. Media / chapter URLs for these sources are
//! Suwayomi's numeric ids (as strings); page images are absolute URLs on the Suwayomi server.

use std::sync::{Mutex, RwLock};
use std::time::{Duration, Instant};

use reqwest::Url;
use serde::Deserialize;
use serde_json::{json, Value};

use crate::models::{SuwayomiStatus, DEFAULT_SUWAYOMI_URL};

pub const SUWAYOMI_PREFIX: &str = "suwayomi:";

const MANGA_FIELDS: &str = "id title url realUrl thumbnailUrl author artist description genre status sourceId";

pub fn normalize_base_url(url: &str) -> String {
    let u = if url.trim().is_empty() { DEFAULT_SUWAYOMI_URL } else { url.trim() };
    let u = u.trim_end_matches('/');
    let lower = u.to_ascii_lowercase();
    let u = if lower.ends_with("/api/graphql") { &u[..u.len() - "/api/graphql".len()] } else { u };
    u.trim_end_matches('/').to_string()
}

/// Base URL and bearer token of a configured bridge. Shared with [`crate::aniyomi`].
pub(crate) struct BridgeAuth(RwLock<Option<(Url, String)>>);

impl BridgeAuth {
    pub(crate) const fn new() -> Self {
        Self(RwLock::new(None))
    }

    /// The base is kept without a token too, so that a 401 can be told apart from a site's.
    pub(crate) fn set(&self, base: &str, token: &str) {
        let next = Url::parse(base).ok().map(|base| (base, token.trim().to_owned()));
        *self.0.write().unwrap_or_else(|p| p.into_inner()) = next;
    }

    pub(crate) fn contains(&self, url: &str) -> bool {
        self.token_for(url).is_some()
    }

    /// Whether `url` is inside this bridge and its base is the `path` of a Kaniyomi server.
    pub(crate) fn contains_at(&self, url: &str, path: &str) -> bool {
        let guard = self.0.read().unwrap_or_else(|p| p.into_inner());
        let (Some((base, _)), Ok(url)) = (guard.as_ref(), Url::parse(url)) else {
            return false;
        };
        path_inside(base, &url).is_some() && crate::is_comunidad_bridge_path(base.as_str(), path)
    }

    pub(crate) fn authorization(&self, url: &str) -> Option<String> {
        self.token_for(url).filter(|token| !token.is_empty()).map(|token| format!("Bearer {token}"))
    }

    fn token_for(&self, url: &str) -> Option<String> {
        let guard = self.0.read().unwrap_or_else(|p| p.into_inner());
        let (base, token) = guard.as_ref()?;
        path_inside(base, &Url::parse(url).ok()?).map(|_| token.clone())
    }

    fn image_access(&self, url: &str) -> ImageAccess {
        let guard = self.0.read().unwrap_or_else(|p| p.into_inner());
        let (Some((base, token)), Ok(url)) = (guard.as_ref(), Url::parse(url)) else {
            return ImageAccess::Plain;
        };
        if !path_inside(base, &url).is_some_and(is_image_path) {
            ImageAccess::Plain
        } else if !token.is_empty() {
            ImageAccess::Authorized(format!("Bearer {token}"))
        } else if needs_login(base.as_str(), token) {
            ImageAccess::NeedsLogin
        } else {
            ImageAccess::Plain
        }
    }
}

/// The path of `url` below `base`, or `None` if it is not `base` nor something below it. Both are
/// already parsed, which lowercases the host, drops the default port and resolves `..`, exactly as
/// when the request is sent.
fn path_inside<'a>(base: &Url, url: &'a Url) -> Option<&'a str> {
    let same_origin = base.scheme() == url.scheme()
        && base.host().is_some()
        && base.host() == url.host()
        && base.port_or_known_default() == url.port_or_known_default();
    let rest = url.path().strip_prefix(base.path().trim_end_matches('/'))?;
    (same_origin && (rest.is_empty() || rest.starts_with('/'))).then_some(rest)
}

/// Whether `path`, below the base of a Suwayomi, is one of the images it serves. Its REST API also
/// installs and removes extensions with a plain GET, so nothing else may be asked for as an image.
fn is_image_path(path: &str) -> bool {
    let number = |segment: &str| !segment.is_empty() && segment.bytes().all(|b| b.is_ascii_digit());
    let Some(path) = path.strip_prefix("/api/v1/") else {
        return false;
    };
    match path.split('/').collect::<Vec<_>>()[..] {
        ["manga", manga, "thumbnail"] => number(manga),
        ["manga", manga, "chapter", chapter, "page", page] => number(manga) && number(chapter) && number(page),
        ["extension", "icon", name] => is_plain_file_name(name),
        _ => false,
    }
}

/// Nothing encoded either: whoever receives it may decode it into a path.
fn is_plain_file_name(segment: &str) -> bool {
    !segment.is_empty() && segment != "." && !segment.contains("..") && !segment.contains(['%', '\\'])
}

/// One slot is enough: the app talks to a single Suwayomi at a time.
static BRIDGE_AUTH: BridgeAuth = BridgeAuth::new();

/// For the tests that set the global bridges, of any module.
#[cfg(test)]
pub(crate) static BRIDGE_TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Registers the Suwayomi at `base` and its bearer token, empty if it needs none.
/// Called at startup and whenever the Suwayomi settings change.
pub fn set_bridge_auth(base: &str, token: &str) {
    BRIDGE_AUTH.set(&normalize_base_url(base), token);
}

/// `Authorization` value for `url`, only when it points inside the configured bridge — the
/// token is never sent to any other host or path. Used for GraphQL calls, health checks and
/// downloads. The image proxy uses [`image_access`].
pub fn bridge_authorization(url: &str) -> Option<String> {
    BRIDGE_AUTH.authorization(url)
}

/// How the image proxy has to ask for a URL.
#[derive(Debug, PartialEq)]
pub enum ImageAccess {
    /// Not an image of the bridge, or the bridge needs no token.
    Plain,
    /// An image of the bridge, with its `Authorization` value.
    Authorized(String),
    /// An image of a Comunidad bridge, which would refuse it without a session.
    NeedsLogin,
}

/// Only Suwayomi has images: the Anime Bridge links to those of the sites.
pub fn image_access(url: &str) -> ImageAccess {
    BRIDGE_AUTH.image_access(url)
}

/// Whether `base` is the Suwayomi of a Kaniyomi server, which answers 401 to everything without a
/// session, and there is none. A Suwayomi of the LAN works without a token.
pub fn needs_login(base: &str, token: &str) -> bool {
    token.trim().is_empty() && crate::is_comunidad_bridge_path(&normalize_base_url(base), "/suwayomi")
}

/// Whether `url` belongs to the configured bridge, with or without a token.
pub fn is_bridge_url(url: &str) -> bool {
    BRIDGE_AUTH.contains(url)
}

pub fn is_comunidad_bridge_url(url: &str) -> bool {
    BRIDGE_AUTH.contains_at(url, "/suwayomi")
}

pub fn is_suwayomi_source_id(id: &str) -> bool {
    id.starts_with(SUWAYOMI_PREFIX)
}

/// Suwayomi `MangaStatus` → Kaniyomi `MediaStatus`.
fn map_status(s: Option<&str>) -> &'static str {
    match s.unwrap_or("") {
        "ONGOING" => "ONGOING",
        "COMPLETED" | "PUBLISHING_FINISHED" => "COMPLETED",
        "LICENSED" => "LICENSED",
        "CANCELLED" => "CANCELLED",
        "ON_HIATUS" | "HIATUS" => "HIATUS",
        _ => "UNKNOWN",
    }
}

#[derive(Debug, Deserialize)]
struct GqlResponse {
    data: Option<Value>,
    errors: Option<Vec<GqlError>>,
}

#[derive(Debug, Deserialize)]
struct GqlError {
    message: String,
}

pub struct SuwayomiClient {
    client: reqwest::Client,
    source_cache: Mutex<Option<(String, Instant, Vec<Value>)>>,
}

impl Default for SuwayomiClient {
    fn default() -> Self {
        Self::new()
    }
}

impl SuwayomiClient {
    pub fn new() -> Self {
        Self {
            client: reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(5))
                .build()
                .expect("reqwest client"),
            source_cache: Mutex::new(None),
        }
    }

    pub async fn gql(&self, base: &str, query: &str, variables: Value, timeout: Duration) -> Result<Value, String> {
        self.gql_as(base, query, variables, timeout, None).await
    }

    /// `token`: explicit bearer for a URL that is not saved yet ("test connection");
    /// otherwise the configured bridge token is used when `base` is the bridge.
    async fn gql_as(
        &self,
        base: &str,
        query: &str,
        variables: Value,
        timeout: Duration,
        token: Option<&str>,
    ) -> Result<Value, String> {
        let base = normalize_base_url(base);
        let endpoint = format!("{base}/api/graphql");
        let authorization = match token.map(str::trim).filter(|t| !t.is_empty()) {
            Some(t) => Some(format!("Bearer {t}")),
            None => bridge_authorization(&endpoint),
        };
        let login_needed = || {
            format!("El puente Suwayomi de {base} exige una sesión de Kaniyomi: inicia sesión en Comunidad con una cuenta de ese servidor")
        };
        if authorization.is_none() && needs_login(&base, "") {
            return Err(login_needed());
        }
        let mut req = self
            .client
            .post(&endpoint)
            .header("Content-Type", "application/json")
            .header("Accept", "application/json");
        if let Some(a) = authorization {
            req = req.header("Authorization", a);
        }
        let res = req
            .json(&json!({ "query": query, "variables": variables }))
            .timeout(timeout)
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    format!("Suwayomi at {base} did not respond within {} ms", timeout.as_millis())
                } else if e.is_connect() {
                    format!("Suwayomi-Server is not running at {base}")
                } else {
                    format!("Suwayomi request failed: {e}")
                }
            })?;
        if res.status() == reqwest::StatusCode::UNAUTHORIZED {
            return Err(if crate::is_comunidad_bridge_path(&base, "/suwayomi") {
                login_needed()
            } else {
                crate::BRIDGE_TOKEN_REJECTED.into()
            });
        }
        if !res.status().is_success() {
            return Err(format!("Suwayomi responded HTTP {}", res.status()));
        }
        let body: GqlResponse = res
            .json()
            .await
            .map_err(|e| format!("Suwayomi returned invalid JSON: {e}"))?;
        if let Some(errs) = body.errors.filter(|e| !e.is_empty()) {
            let msg = errs.into_iter().map(|e| e.message).collect::<Vec<_>>().join("; ");
            return Err(format!("Suwayomi GraphQL error: {msg}"));
        }
        body.data.ok_or_else(|| "Suwayomi GraphQL returned no data".into())
    }

    pub async fn test_connection(&self, base: &str) -> SuwayomiStatus {
        self.test_connection_as(base, None).await
    }

    pub async fn test_connection_as(&self, base: &str, token: Option<&str>) -> SuwayomiStatus {
        let q = "query KaniyomiPing { aboutServer { name version buildType } sources { totalCount } }";
        match self.gql_as(base, q, json!({}), Duration::from_secs(8), token).await {
            Ok(data) => {
                let about = &data["aboutServer"];
                let name = about["name"].as_str().unwrap_or("Suwayomi-Server");
                let version = about["version"].as_str().unwrap_or("?");
                let build = about["buildType"].as_str().filter(|s| !s.is_empty());
                SuwayomiStatus {
                    ok: true,
                    version: Some(match build {
                        Some(b) => format!("{name} {version} ({b})"),
                        None => format!("{name} {version}"),
                    }),
                    source_count: data["sources"]["totalCount"].as_i64(),
                    error: None,
                }
            }
            Err(e) => SuwayomiStatus {
                ok: false,
                error: Some(e),
                ..Default::default()
            },
        }
    }

    fn absolute(base: &str, u: Option<&str>) -> Option<String> {
        let u = u.filter(|s| !s.is_empty())?;
        let norm = normalize_base_url(base);
        // Suwayomi answers root-relative paths (`/api/v1/…`). They are relative to the Suwayomi
        // base, which may itself live under a path (`https://server/suwayomi`), so a plain
        // `Url::join` would drop that prefix.
        if u.starts_with('/') && !u.starts_with("//") {
            return Some(format!("{norm}{u}"));
        }
        let b = format!("{norm}/");
        Some(
            url::Url::parse(&b)
                .and_then(|bu| bu.join(u))
                .map(|x| x.to_string())
                .unwrap_or_else(|_| u.to_string()),
        )
    }

    pub async fn list_sources(&self, base: &str, force: bool) -> Result<Vec<Value>, String> {
        let norm = normalize_base_url(base);
        if !force {
            let cache = self.source_cache.lock().unwrap_or_else(|p| p.into_inner());
            if let Some((b, at, s)) = cache.as_ref() {
                if *b == norm && at.elapsed() < Duration::from_secs(60) {
                    return Ok(s.clone());
                }
            }
        }
        let data = self
            .gql(
                base,
                "query KaniyomiSources { sources { nodes { id name lang displayName iconUrl isNsfw supportsLatest baseUrl } } }",
                json!({}),
                Duration::from_secs(10),
            )
            .await?;
        let nodes = data["sources"]["nodes"].as_array().cloned().unwrap_or_default();
        *self.source_cache.lock().unwrap_or_else(|p| p.into_inner()) = Some((norm, Instant::now(), nodes.clone()));
        Ok(nodes)
    }

    /// Suwayomi sources as Kaniyomi `ExtensionMeta[]`.
    pub async fn list_extension_metas(&self, base: &str, force: bool) -> Result<Vec<Value>, String> {
        let norm = normalize_base_url(base);
        Ok(self
            .list_sources(base, force)
            .await?
            .into_iter()
            .map(|s| {
                let id = match &s["id"] {
                    Value::String(x) => x.clone(),
                    other => other.to_string(),
                };
                let name = s["displayName"].as_str().filter(|x| !x.is_empty()).or(s["name"].as_str()).unwrap_or(&id);
                let mut meta = json!({
                    "id": format!("{SUWAYOMI_PREFIX}{id}"),
                    "name": name,
                    "type": "manga",
                    "lang": s["lang"].as_str().unwrap_or("all"),
                    "version": "suwayomi",
                    "baseUrl": s["baseUrl"].as_str().unwrap_or(""),
                    "description": format!("Provided by Suwayomi-Server ({norm})"),
                    "supportsLatest": s["supportsLatest"].as_bool().unwrap_or(false),
                    "nsfw": s["isNsfw"].as_bool().unwrap_or(false),
                    "isBuiltIn": false,
                    "enabled": true,
                    "sourceOrigin": "suwayomi",
                });
                if let Some(icon) = Self::absolute(base, s["iconUrl"].as_str()) {
                    meta["iconUrl"] = Value::String(icon);
                }
                meta
            })
            .collect())
    }

    fn raw_source_id(source_id: &str) -> &str {
        source_id.strip_prefix(SUWAYOMI_PREFIX).unwrap_or(source_id)
    }

    /// Mihon FilterList of a Suwayomi source, serialized as `SourceFilterList`.
    pub async fn get_source_filters(&self, base: &str, source_id: &str) -> Result<Value, String> {
        let data = self
            .gql(
                base,
                "query KaniyomiFilters($id: LongString!) {
                   source(id: $id) {
                     filters {
                       __typename
                       ... on HeaderFilter { name }
                       ... on SeparatorFilter { name }
                       ... on SelectFilter { name values default }
                       ... on TextFilter { name textDefault: default }
                       ... on CheckBoxFilter { name checkDefault: default }
                       ... on TriStateFilter { name triDefault: default }
                       ... on SortFilter { name values sortDefault: default { index ascending } }
                       ... on GroupFilter {
                         name
                         filters {
                           __typename
                           ... on HeaderFilter { name }
                           ... on SeparatorFilter { name }
                           ... on SelectFilter { name values default }
                           ... on TextFilter { name textDefault: default }
                           ... on CheckBoxFilter { name checkDefault: default }
                           ... on TriStateFilter { name triDefault: default }
                           ... on SortFilter { name values sortDefault: default { index ascending } }
                           ... on GroupFilter { name }
                         }
                       }
                     }
                   }
                 }",
                json!({ "id": Self::raw_source_id(source_id) }),
                Duration::from_secs(20),
            )
            .await?;
        let filters = data["source"]["filters"].as_array().cloned().unwrap_or_default();
        Ok(Value::Array(filters.iter().map(suwayomi_filter_to_json).collect()))
    }

    fn to_media_item(base: &str, source_id: &str, m: &Value) -> Value {
        let url = match &m["id"] {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        let mut item = json!({
            "id": format!("{source_id}::{url}"),
            "sourceId": source_id,
            "type": "manga",
            "url": url,
            "title": m["title"].as_str().unwrap_or(""),
            "genres": m["genre"].as_array().cloned().unwrap_or_default(),
            "status": map_status(m["status"].as_str()),
        });
        if let Some(t) = Self::absolute(base, m["thumbnailUrl"].as_str()) {
            item["thumbnailUrl"] = Value::String(t);
        }
        for (k, src) in [("author", "author"), ("artist", "artist"), ("description", "description")] {
            if let Some(v) = m[src].as_str() {
                item[k] = Value::String(v.to_string());
            }
        }
        item
    }

    fn parse_id(raw: &str, what: &str) -> Result<i64, String> {
        raw.trim()
            .parse::<i64>()
            .map_err(|_| format!("Invalid Suwayomi {what} id \"{raw}\""))
    }

    /// `kind` is `POPULAR`, `LATEST` or `SEARCH`.
    pub async fn fetch_source_manga(
        &self,
        base: &str,
        source_id: &str,
        kind: &str,
        page: i64,
        query: Option<&str>,
        filters: Option<&Value>,
    ) -> Result<Value, String> {
        let q = format!(
            "mutation KaniyomiBrowse($source: LongString!, $type: FetchSourceMangaType!, $page: Int!, $query: String, $filters: [FilterChangeInput!]) {{
               fetchSourceManga(input: {{ source: $source, type: $type, page: $page, query: $query, filters: $filters }}) {{
                 hasNextPage
                 mangas {{ {MANGA_FIELDS} }}
               }}
             }}"
        );
        let data = self
            .gql(
                base,
                &q,
                json!({
                    "source": Self::raw_source_id(source_id),
                    "type": kind,
                    "page": page.max(1),
                    "query": query,
                    "filters": filters.and_then(suwayomi_filter_changes),
                }),
                Duration::from_secs(45),
            )
            .await?;
        let r = &data["fetchSourceManga"];
        let items: Vec<Value> = r["mangas"]
            .as_array()
            .map(|a| a.iter().map(|m| Self::to_media_item(base, source_id, m)).collect())
            .unwrap_or_default();
        Ok(json!({ "items": items, "hasNextPage": r["hasNextPage"].as_bool().unwrap_or(false) }))
    }

    pub async fn get_details(&self, base: &str, source_id: &str, media_url: &str) -> Result<Value, String> {
        let id = Self::parse_id(media_url, "manga")?;
        let q = format!("mutation KaniyomiManga($id: Int!) {{ fetchManga(input: {{ id: $id }}) {{ manga {{ {MANGA_FIELDS} }} }} }}");
        let data = self.gql(base, &q, json!({ "id": id }), Duration::from_secs(45)).await?;
        Ok(Self::to_media_item(base, source_id, &data["fetchManga"]["manga"]))
    }

    pub async fn get_chapters(&self, base: &str, source_id: &str, media_url: &str) -> Result<Value, String> {
        let manga_id = Self::parse_id(media_url, "manga")?;
        let data = self
            .gql(
                base,
                "mutation KaniyomiChapters($mangaId: Int!) {
                   fetchChapters(input: { mangaId: $mangaId }) {
                     chapters { id name url chapterNumber uploadDate scanlator sourceOrder }
                   }
                 }",
                json!({ "mangaId": manga_id }),
                Duration::from_secs(60),
            )
            .await?;
        let mut chapters = data["fetchChapters"]["chapters"].as_array().cloned().unwrap_or_default();
        chapters.sort_by_key(|c| std::cmp::Reverse(c["sourceOrder"].as_i64().unwrap_or(0)));
        Ok(Value::Array(
            chapters
                .iter()
                .map(|c| {
                    let url = match &c["id"] {
                        Value::String(s) => s.clone(),
                        other => other.to_string(),
                    };
                    let mut ch = json!({
                        "id": format!("{source_id}::{media_url}::{url}"),
                        "sourceId": source_id,
                        "mediaUrl": media_url,
                        "url": url,
                        "name": c["name"].as_str().unwrap_or(""),
                        "number": c["chapterNumber"].as_f64().unwrap_or(-1.0),
                    });
                    let upload = match &c["uploadDate"] {
                        Value::String(s) => s.parse::<f64>().ok(),
                        Value::Number(n) => n.as_f64(),
                        _ => None,
                    };
                    if let Some(u) = upload.filter(|u| *u > 0.0) {
                        ch["dateUpload"] = json!(u as i64);
                    }
                    if let Some(s) = c["scanlator"].as_str() {
                        ch["scanlator"] = Value::String(s.into());
                    }
                    ch
                })
                .collect(),
        ))
    }

    pub async fn get_pages(&self, base: &str, chapter_url: &str) -> Result<Value, String> {
        let chapter_id = Self::parse_id(chapter_url, "chapter")?;
        let data = self
            .gql(
                base,
                "mutation KaniyomiPages($chapterId: Int!) { fetchChapterPages(input: { chapterId: $chapterId }) { pages } }",
                json!({ "chapterId": chapter_id }),
                Duration::from_secs(60),
            )
            .await?;
        let pages = data["fetchChapterPages"]["pages"].as_array().cloned().unwrap_or_default();
        Ok(Value::Array(
            pages
                .iter()
                .enumerate()
                .filter_map(|(i, p)| {
                    let p = p.as_str()?;
                    Some(json!({ "index": i, "imageUrl": Self::absolute(base, Some(p)).unwrap_or_else(|| p.to_string()) }))
                })
                .collect(),
        ))
    }

    pub async fn install_extension(&self, base: &str, pkg_name: &str) -> Result<Value, String> {
        // Ensure Suwayomi's catalog is fetched first if needed, then install the APK package.
        let q = "mutation KaniyomiInstall($pkg: String!) { updateExtension(input: { id: $pkg, patch: { install: true } }) { extension { pkgName name isInstalled } } }";
        let first = self
            .gql(base, q, json!({ "pkg": pkg_name }), Duration::from_secs(60))
            .await;
        let data = match first {
            Ok(d) => d,
            Err(_) => {
                let _ = self
                    .gql(
                        base,
                        "mutation KaniyomiFetchExts { fetchExtensions(input: {}) { extensions { pkgName } } }",
                        json!({}),
                        Duration::from_secs(60),
                    )
                    .await;
                self.gql(base, q, json!({ "pkg": pkg_name }), Duration::from_secs(60))
                    .await?
            }
        };
        // Clear cached sources so the newly installed extension shows up immediately.
        if let Ok(mut guard) = self.source_cache.lock() {
            *guard = None;
        }
        let ext = &data["updateExtension"]["extension"];
        let installed = ext["isInstalled"].as_bool().unwrap_or(false);
        let name = ext["name"].as_str().unwrap_or(pkg_name).to_string();
        if installed {
            Ok(json!({ "ok": true, "name": name }))
        } else {
            Ok(json!({ "ok": false, "name": name, "error": "Suwayomi no confirmó la instalación de la extensión." }))
        }
    }
}

fn suwayomi_filter_to_json(filter: &Value) -> Value {
    let name = filter["name"].as_str().unwrap_or("").to_string();
    match filter["__typename"].as_str().unwrap_or("") {
        "HeaderFilter" => json!({ "type": "header", "name": name }),
        "SeparatorFilter" => json!({ "type": "separator", "name": name }),
        "SelectFilter" => json!({
            "type": "select",
            "name": name,
            "values": filter["values"].as_array().cloned().unwrap_or_default(),
            "state": filter["default"].as_i64().unwrap_or(0),
        }),
        "TextFilter" => json!({ "type": "text", "name": name, "state": filter["textDefault"].as_str().unwrap_or("") }),
        "CheckBoxFilter" => json!({ "type": "checkbox", "name": name, "state": filter["checkDefault"].as_bool().unwrap_or(false) }),
        "TriStateFilter" => json!({
            "type": "tristate",
            "name": name,
            "state": match filter["triDefault"].as_str().unwrap_or("IGNORE") {
                "INCLUDE" => 1,
                "EXCLUDE" => 2,
                _ => 0,
            },
        }),
        "SortFilter" => json!({
            "type": "sort",
            "name": name,
            "values": filter["values"].as_array().cloned().unwrap_or_default(),
            "state": filter.get("sortDefault").cloned().filter(|v| !v.is_null()).map(|v| json!({
                "index": v["index"].as_i64().unwrap_or(0),
                "ascending": v["ascending"].as_bool().unwrap_or(true),
            })),
        }),
        "GroupFilter" => json!({
            "type": "group",
            "name": name,
            "state": filter["filters"].as_array().map(|a| a.iter().map(suwayomi_filter_to_json).collect::<Vec<_>>()).unwrap_or_default(),
        }),
        _ => json!({ "type": "header", "name": name }),
    }
}

fn suwayomi_filter_changes(filters: &Value) -> Option<Value> {
    let list = filters.as_array()?;
    if list.is_empty() {
        return None;
    }
    let mut changes = Vec::new();
    for (position, filter) in list.iter().enumerate() {
        changes.extend(suwayomi_one_change(position, filter));
    }
    Some(Value::Array(changes))
}

fn suwayomi_one_change(position: usize, filter: &Value) -> Vec<Value> {
    match filter["type"].as_str().unwrap_or("") {
        "select" => vec![json!({ "position": position, "selectState": filter["state"].as_i64().unwrap_or(0) })],
        "text" => vec![json!({ "position": position, "textState": filter["state"].as_str().unwrap_or("") })],
        "checkbox" => vec![json!({ "position": position, "checkBoxState": filter["state"].as_bool().unwrap_or(false) })],
        "tristate" => vec![json!({
            "position": position,
            "triState": match filter["state"].as_i64().unwrap_or(0) {
                1 => "INCLUDE",
                2 => "EXCLUDE",
                _ => "IGNORE",
            },
        })],
        "sort" => {
            if filter["state"].is_null() {
                Vec::new()
            } else {
                vec![json!({
                    "position": position,
                    "sortState": {
                        "index": filter["state"]["index"].as_i64().unwrap_or(0),
                        "ascending": filter["state"]["ascending"].as_bool().unwrap_or(true),
                    },
                })]
            }
        }
        "group" => filter["state"]
            .as_array()
            .map(|children| {
                children
                    .iter()
                    .enumerate()
                    .flat_map(|(i, child)| {
                        suwayomi_one_change(i, child).into_iter().map(move |change| json!({ "position": position, "groupChange": change }))
                    })
                    .collect()
            })
            .unwrap_or_default(),
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{routing::post, Json, Router};

    #[test]
    fn normalizes_urls() {
        assert_eq!(normalize_base_url(""), DEFAULT_SUWAYOMI_URL);
        assert_eq!(normalize_base_url("http://h:1/api/graphql/"), "http://h:1");
        assert_eq!(normalize_base_url(" http://h:1/// "), "http://h:1");
        assert!(is_suwayomi_source_id("suwayomi:123"));
        assert!(!is_suwayomi_source_id("mangadex-en"));
    }

    #[test]
    fn root_relative_paths_keep_the_bridge_prefix() {
        let base = "https://sync.example/suwayomi/";
        assert_eq!(
            SuwayomiClient::absolute(base, Some("/api/v1/manga/7/thumbnail")).as_deref(),
            Some("https://sync.example/suwayomi/api/v1/manga/7/thumbnail")
        );
        assert_eq!(
            SuwayomiClient::absolute("http://h:4567", Some("/api/v1/manga/7/thumbnail")).as_deref(),
            Some("http://h:4567/api/v1/manga/7/thumbnail")
        );
        assert_eq!(
            SuwayomiClient::absolute(base, Some("https://cdn.example/a.jpg")).as_deref(),
            Some("https://cdn.example/a.jpg")
        );
        assert_eq!(SuwayomiClient::absolute(base, Some("")), None);
    }

    #[test]
    fn bridge_urls_are_compared_as_the_client_will_send_them() {
        let bridge = BridgeAuth::new();
        assert!(!bridge.contains("https://sync.example/suwayomi"));
        for base in ["https://sync.example/suwayomi", "https://Sync.Example:443/suwayomi/"] {
            bridge.set(base, "t");
            for inside in [
                "https://sync.example/suwayomi",
                "https://sync.example/suwayomi/",
                "https://sync.example/suwayomi?x=1",
                "https://SYNC.example/suwayomi/api/v1/manga/7/thumbnail",
                "HTTPS://sync.example:443/suwayomi/api/graphql",
                "https://sync.example/api/../suwayomi/api/graphql",
            ] {
                assert_eq!(bridge.authorization(inside).as_deref(), Some("Bearer t"), "{base} {inside}");
            }
            for outside in [
                "https://sync.example/",
                "https://sync.example/api/sync/snapshot",
                "https://sync.example/suwayomi-evil/api/graphql",
                "https://sync.example/suwayomi/../api/sync/snapshot",
                "https://sync.example/suwayomi/%2e%2E/api/sync/snapshot",
                "https://sync.example/suwayomi\\..\\api",
                "https://sync.example/Suwayomi/api/graphql",
                "https://sync.example:8443/suwayomi/api/graphql",
                "http://sync.example/suwayomi/api/graphql",
                "http://sync.example:443/suwayomi/api/graphql",
                "https://sync.example.evil.test/suwayomi/api/graphql",
                "https://sync.example@evil.test/suwayomi/api/graphql",
                "/suwayomi/api/graphql",
                "",
            ] {
                assert_eq!(bridge.authorization(outside), None, "{base} {outside}");
                assert!(!bridge.contains(outside), "{base} {outside}");
            }
        }
        // Without a path, the whole origin is the bridge.
        bridge.set("http://naski:4567", "t");
        assert!(bridge.contains("http://naski:4567/") && bridge.contains("http://NASKI:4567/api/v1/x"));
        assert!(!bridge.contains("http://naski/api/v1/x"));
        // Without a token, it is still known which one it is.
        bridge.set("http://naski:4567", "  ");
        assert_eq!(bridge.authorization("http://naski:4567/api"), None);
        assert!(bridge.contains("http://naski:4567/api"));
        bridge.set("not a url", "t");
        assert!(!bridge.contains("http://naski:4567/api"));
    }

    #[tokio::test]
    async fn bridge_token_is_sent_only_inside_the_bridge() {
        let _lock = BRIDGE_TEST_LOCK.lock().await;
        async fn gql(headers: axum::http::HeaderMap, Json(_): Json<Value>) -> (axum::http::StatusCode, Json<Value>) {
            match headers.get("authorization").and_then(|v| v.to_str().ok()) {
                Some("Bearer s3cret") => (
                    axum::http::StatusCode::OK,
                    Json(json!({ "data": { "aboutServer": { "name": "Suwayomi-Server", "version": "v9" }, "sources": { "totalCount": 3 } } })),
                ),
                _ => (axum::http::StatusCode::UNAUTHORIZED, Json(json!({ "ok": false }))),
            }
        }
        let app = Router::new().route("/suwayomi/api/graphql", post(gql));
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });
        let base = format!("{origin}/suwayomi");
        let client = SuwayomiClient::new();

        // No token configured: the bridge refuses and the error tells the user to log in.
        let st = client.test_connection(&base).await;
        assert!(!st.ok);
        assert!(st.error.unwrap().contains("inicia sesión"));
        // Explicit token for a URL that is not saved yet ("Probar conexión").
        assert!(client.test_connection_as(&base, Some("s3cret")).await.ok);

        set_bridge_auth(&format!("{base}/"), " s3cret ");
        let st = client.test_connection(&base).await;
        assert!(st.ok, "{:?}", st.error);
        assert_eq!(st.source_count, Some(3));
        assert_eq!(bridge_authorization(&format!("{base}/api/v1/manga/7/thumbnail")).as_deref(), Some("Bearer s3cret"));
        // Never outside the bridge: sibling paths, look-alike prefixes, other hosts.
        for other in [
            format!("{origin}/api/sync/snapshot"),
            format!("{base}-evil/api/graphql"),
            "https://uploads.mangadex.org/covers/a.jpg".to_string(),
        ] {
            assert_eq!(bridge_authorization(&other), None, "{other}");
        }
        set_bridge_auth(&base, "");
        assert_eq!(bridge_authorization(&format!("{base}/api/graphql")), None);
    }

    #[tokio::test]
    async fn connection_refused_is_reported() {
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        drop(l);
        let st = SuwayomiClient::new().test_connection(&format!("http://127.0.0.1:{port}")).await;
        assert!(!st.ok);
        assert!(st.error.unwrap().contains("not running"));
    }

    #[tokio::test]
    async fn talks_to_a_fake_graphql_server() {
        async fn gql(Json(body): Json<Value>) -> Json<Value> {
            let q = body["query"].as_str().unwrap_or("");
            if q.contains("KaniyomiPing") {
                Json(json!({ "data": { "aboutServer": { "name": "Suwayomi-Server", "version": "v2.0.1", "buildType": "Stable" }, "sources": { "totalCount": 3 } } }))
            } else if q.contains("KaniyomiSources") {
                Json(json!({ "data": { "sources": { "nodes": [
                    { "id": "2499283573021220255", "name": "MangaDex", "lang": "en", "displayName": "MangaDex (EN)", "iconUrl": "/api/v1/extension/icon/x.png", "isNsfw": false, "supportsLatest": true, "baseUrl": "https://mangadex.org" }
                ] } } }))
            } else if q.contains("KaniyomiBrowse") {
                assert_eq!(body["variables"]["source"], "2499283573021220255");
                Json(json!({ "data": { "fetchSourceManga": { "hasNextPage": true, "mangas": [
                    { "id": 7, "title": "Berserk", "thumbnailUrl": "/api/v1/manga/7/thumbnail", "genre": ["Action"], "status": "ON_HIATUS" }
                ] } } }))
            } else if q.contains("KaniyomiChapters") {
                Json(json!({ "data": { "fetchChapters": { "chapters": [
                    { "id": 1, "name": "Ch 1", "chapterNumber": 1.0, "uploadDate": "1700000000000", "sourceOrder": 1 },
                    { "id": 2, "name": "Ch 2", "chapterNumber": 2.0, "uploadDate": "0", "sourceOrder": 2 }
                ] } } }))
            } else if q.contains("KaniyomiPages") {
                Json(json!({ "data": { "fetchChapterPages": { "pages": ["/api/v1/manga/7/chapter/1/page/0"] } } }))
            } else {
                Json(json!({ "errors": [{ "message": "unknown query" }] }))
            }
        }
        let app = Router::new().route("/api/graphql", post(gql));
        let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", l.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(l, app).await.unwrap() });

        let c = SuwayomiClient::new();
        let st = c.test_connection(&base).await;
        assert!(st.ok, "{:?}", st.error);
        assert_eq!(st.version.as_deref(), Some("Suwayomi-Server v2.0.1 (Stable)"));
        assert_eq!(st.source_count, Some(3));

        let metas = c.list_extension_metas(&base, false).await.unwrap();
        assert_eq!(metas[0]["id"], "suwayomi:2499283573021220255");
        assert_eq!(metas[0]["name"], "MangaDex (EN)");
        assert_eq!(metas[0]["sourceOrigin"], "suwayomi");
        assert_eq!(metas[0]["iconUrl"], format!("{base}/api/v1/extension/icon/x.png"));

        let page = c.fetch_source_manga(&base, "suwayomi:2499283573021220255", "POPULAR", 1, None, None).await.unwrap();
        assert_eq!(page["hasNextPage"], true);
        assert_eq!(page["items"][0]["id"], "suwayomi:2499283573021220255::7");
        assert_eq!(page["items"][0]["status"], "HIATUS");
        assert_eq!(page["items"][0]["thumbnailUrl"], format!("{base}/api/v1/manga/7/thumbnail"));

        let chapters = c.get_chapters(&base, "suwayomi:1", "7").await.unwrap();
        assert_eq!(chapters[0]["name"], "Ch 2", "newest (highest sourceOrder) first");
        assert!(chapters[0].get("dateUpload").is_none());
        assert_eq!(chapters[1]["dateUpload"], 1700000000000i64);

        let pages = c.get_pages(&base, "1").await.unwrap();
        assert_eq!(pages[0]["imageUrl"], format!("{base}/api/v1/manga/7/chapter/1/page/0"));
        assert!(c.get_pages(&base, "abc").await.is_err());
        assert!(c.gql(&base, "query Other { x }", json!({}), Duration::from_secs(2)).await.unwrap_err().contains("unknown query"));
    }
}
