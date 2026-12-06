//! External extension repository parsers — 100% Rust.
//!
//!  - Mihon "index v2" stores (`index.pb`, served gzip-compressed by Keiyoushi) decoded with a
//!    dependency-free Protobuf wire-format reader. Field numbers mirror Mihon's
//!    `NetworkExtensionStore` (kotlinx.serialization `@ProtoNumber`) and were verified against the
//!    real bytes of <https://raw.githubusercontent.com/keiyoushi/extensions/repo/index.pb>
//!    (`protoc --decode_raw`):
//!
//!    ```text
//!    NetworkExtensionStore { 1 name, 2 badgeLabel, 3 signingKey, 4 Contact contact,
//!                            5 iconUrl, 101 ExtensionList extensionList, 102 extensionListUrl }
//!    Contact               { 1 website, 2 discord }
//!    ExtensionList         { 1 repeated Extension extensions }
//!    Extension             { 1 name, 2 packageName, 3 Resources resources, 4 extensionLib,
//!                            5 int64 versionCode, 6 versionName, 7 enum ContentWarning,
//!                            8 repeated Source sources }
//!    Resources             { 1 apkUrl, 2 iconUrl, 501 jarUrl (Keiyoushi addition) }
//!    Source                { 1 int64 id, 2 name, 3 language, 4 homeUrl, 5 repeated mirrorUrls,
//!                            7 message }
//!    ContentWarning        { 0 UNSPECIFIED, 1 SAFE, 2 MIXED, 3 NSFW }
//!    ```
//!
//!  - Tachiyomi/Aniyomi legacy `index.min.json` arrays (e.g. the Yuzono anime repo).
//!  - JSON flavour of the Mihon store, and legacy `repo.json` pointing at `index_v2`.

use std::io::Read;
use std::time::Duration;

use serde_json::Value;

use crate::models::{ExternalRepoExtension, RepoSource};

// ---------------------------------------------------------------------------
// Protobuf wire-format reader
// ---------------------------------------------------------------------------

pub mod wire {
    pub const VARINT: u8 = 0;
    pub const I64: u8 = 1;
    pub const LEN: u8 = 2;
    pub const SGROUP: u8 = 3;
    pub const EGROUP: u8 = 4;
    pub const I32: u8 = 5;
}

#[derive(Debug)]
pub struct DecodeError(pub String);

impl std::fmt::Display for DecodeError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "index.pb decode error: {}", self.0)
    }
}

impl std::error::Error for DecodeError {}

type PResult<T> = Result<T, DecodeError>;

fn derr<T>(msg: impl Into<String>) -> PResult<T> {
    Err(DecodeError(msg.into()))
}

pub struct ProtoReader<'a> {
    buf: &'a [u8],
    pos: usize,
}

impl<'a> ProtoReader<'a> {
    pub fn new(buf: &'a [u8]) -> Self {
        Self { buf, pos: 0 }
    }

    pub fn eof(&self) -> bool {
        self.pos >= self.buf.len()
    }

    pub fn varint(&mut self) -> PResult<u64> {
        let mut result: u64 = 0;
        for i in 0..10 {
            let Some(&byte) = self.buf.get(self.pos) else {
                return derr(format!("truncated varint at offset {}", self.pos));
            };
            self.pos += 1;
            if i == 9 && byte > 1 {
                return derr("varint overflows 64 bits");
            }
            result |= u64::from(byte & 0x7f) << (7 * i);
            if byte & 0x80 == 0 {
                return Ok(result);
            }
        }
        derr("malformed varint (more than 10 bytes)")
    }

    /// Protobuf `int64` (two's complement, NOT zig-zag) — Kotlin `Long`.
    pub fn int64(&mut self) -> PResult<i64> {
        Ok(self.varint()? as i64)
    }

    pub fn tag(&mut self) -> PResult<(u32, u8)> {
        let key = self.varint()?;
        let field = (key >> 3) as u32;
        let wire = (key & 7) as u8;
        if field == 0 {
            return derr(format!("invalid field number 0 at offset {}", self.pos));
        }
        Ok((field, wire))
    }

    pub fn bytes(&mut self) -> PResult<&'a [u8]> {
        let len = self.varint()? as usize;
        let start = self.pos;
        let Some(stop) = start.checked_add(len).filter(|s| *s <= self.buf.len()) else {
            return derr(format!("length-delimited field overruns buffer ({len} bytes at {start})"));
        };
        self.pos = stop;
        Ok(&self.buf[start..stop])
    }

    pub fn string(&mut self) -> PResult<String> {
        Ok(String::from_utf8_lossy(self.bytes()?).into_owned())
    }

    pub fn message(&mut self) -> PResult<ProtoReader<'a>> {
        Ok(ProtoReader::new(self.bytes()?))
    }

    fn advance(&mut self, n: usize) -> PResult<()> {
        if self.pos + n > self.buf.len() {
            return derr("truncated fixed-width field");
        }
        self.pos += n;
        Ok(())
    }

    pub fn skip(&mut self, wire_type: u8, field: u32) -> PResult<()> {
        match wire_type {
            wire::VARINT => self.varint().map(|_| ()),
            wire::I64 => self.advance(8),
            wire::LEN => {
                let n = self.varint()? as usize;
                self.advance(n)
            }
            wire::I32 => self.advance(4),
            wire::SGROUP => loop {
                let (f, w) = self.tag()?;
                if w == wire::EGROUP {
                    if f != field {
                        return derr("mismatched end-group tag");
                    }
                    return Ok(());
                }
                self.skip(w, f)?;
            },
            other => derr(format!("unsupported wire type {other} at offset {}", self.pos)),
        }
    }
}

fn expect_wire(name: &str, actual: u8, expected: u8) -> PResult<()> {
    if actual != expected {
        return derr(format!("field \"{name}\" has wire type {actual}, expected {expected}"));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Mihon NetworkExtensionStore model
// ---------------------------------------------------------------------------

pub const CONTENT_WARNING_NSFW: u64 = 3;

#[derive(Debug, Clone, Default, PartialEq)]
pub struct PbSource {
    pub id: i64,
    pub name: String,
    pub language: String,
    pub home_url: String,
    pub mirror_urls: Vec<String>,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct PbExtension {
    pub name: String,
    pub package_name: String,
    pub apk_url: String,
    pub icon_url: String,
    pub jar_url: Option<String>,
    pub extension_lib: String,
    pub version_code: i64,
    pub version_name: String,
    pub content_warning: u64,
    pub sources: Vec<PbSource>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct PbExtensionStore {
    pub name: String,
    pub badge_label: String,
    pub signing_key: String,
    pub website: String,
    pub discord: Option<String>,
    pub icon_url: Option<String>,
    pub extensions: Vec<PbExtension>,
    pub extension_list_url: Option<String>,
}

fn decode_source(mut r: ProtoReader) -> PResult<PbSource> {
    let mut s = PbSource::default();
    while !r.eof() {
        let (field, w) = r.tag()?;
        match field {
            1 => {
                expect_wire("Source.id", w, wire::VARINT)?;
                s.id = r.int64()?;
            }
            2 => {
                expect_wire("Source.name", w, wire::LEN)?;
                s.name = r.string()?;
            }
            3 => {
                expect_wire("Source.language", w, wire::LEN)?;
                s.language = r.string()?;
            }
            4 => {
                expect_wire("Source.homeUrl", w, wire::LEN)?;
                s.home_url = r.string()?;
            }
            5 => {
                expect_wire("Source.mirrorUrls", w, wire::LEN)?;
                s.mirror_urls.push(r.string()?);
            }
            7 if w == wire::LEN => s.message = Some(r.string()?),
            _ => r.skip(w, field)?,
        }
    }
    Ok(s)
}

fn decode_extension(mut r: ProtoReader) -> PResult<PbExtension> {
    let mut e = PbExtension::default();
    while !r.eof() {
        let (field, w) = r.tag()?;
        match field {
            1 => {
                expect_wire("Extension.name", w, wire::LEN)?;
                e.name = r.string()?;
            }
            2 => {
                expect_wire("Extension.packageName", w, wire::LEN)?;
                e.package_name = r.string()?;
            }
            3 => {
                expect_wire("Extension.resources", w, wire::LEN)?;
                let mut res = r.message()?;
                while !res.eof() {
                    let (f, rw) = res.tag()?;
                    match (f, rw) {
                        (1, wire::LEN) => e.apk_url = res.string()?,
                        (2, wire::LEN) => e.icon_url = res.string()?,
                        (501, wire::LEN) => e.jar_url = Some(res.string()?),
                        _ => res.skip(rw, f)?,
                    }
                }
            }
            4 => {
                expect_wire("Extension.extensionLib", w, wire::LEN)?;
                e.extension_lib = r.string()?;
            }
            5 => {
                expect_wire("Extension.versionCode", w, wire::VARINT)?;
                e.version_code = r.int64()?;
            }
            6 => {
                expect_wire("Extension.versionName", w, wire::LEN)?;
                e.version_name = r.string()?;
            }
            7 => {
                expect_wire("Extension.contentWarning", w, wire::VARINT)?;
                e.content_warning = r.varint()?;
            }
            8 => {
                expect_wire("Extension.sources", w, wire::LEN)?;
                e.sources.push(decode_source(r.message()?)?);
            }
            _ => r.skip(w, field)?,
        }
    }
    Ok(e)
}

/// Decodes a standalone `ExtensionList` message.
pub fn decode_extension_list(buf: &[u8]) -> PResult<Vec<PbExtension>> {
    let mut r = ProtoReader::new(buf);
    let mut out = Vec::new();
    while !r.eof() {
        let (field, w) = r.tag()?;
        if field == 1 && w == wire::LEN {
            out.push(decode_extension(r.message()?)?);
        } else {
            r.skip(w, field)?;
        }
    }
    Ok(out)
}

/// Decodes a Mihon `NetworkExtensionStore` (index.pb). Accepts gzip-compressed input.
pub fn decode_extension_store(input: &[u8]) -> PResult<PbExtensionStore> {
    let buf = maybe_gunzip(input).map_err(|e| DecodeError(format!("gzip: {e}")))?;
    let mut r = ProtoReader::new(&buf);
    let mut store = PbExtensionStore::default();
    while !r.eof() {
        let (field, w) = r.tag()?;
        match field {
            1 => {
                expect_wire("Store.name", w, wire::LEN)?;
                store.name = r.string()?;
            }
            2 => {
                expect_wire("Store.badgeLabel", w, wire::LEN)?;
                store.badge_label = r.string()?;
            }
            3 => {
                expect_wire("Store.signingKey", w, wire::LEN)?;
                store.signing_key = r.string()?;
            }
            4 => {
                expect_wire("Store.contact", w, wire::LEN)?;
                let mut c = r.message()?;
                while !c.eof() {
                    let (f, cw) = c.tag()?;
                    match (f, cw) {
                        (1, wire::LEN) => store.website = c.string()?,
                        (2, wire::LEN) => store.discord = Some(c.string()?),
                        _ => c.skip(cw, f)?,
                    }
                }
            }
            5 => {
                expect_wire("Store.iconUrl", w, wire::LEN)?;
                store.icon_url = Some(r.string()?);
            }
            101 => {
                expect_wire("Store.extensionList", w, wire::LEN)?;
                let list = r.bytes()?;
                store.extensions.extend(decode_extension_list(list)?);
            }
            102 => {
                expect_wire("Store.extensionListUrl", w, wire::LEN)?;
                store.extension_list_url = Some(r.string()?);
            }
            _ => r.skip(w, field)?,
        }
    }
    Ok(store)
}

pub fn maybe_gunzip(buf: &[u8]) -> std::io::Result<Vec<u8>> {
    if buf.len() >= 2 && buf[0] == 0x1f && buf[1] == 0x8b {
        let mut out = Vec::with_capacity(buf.len() * 6);
        flate2::read::MultiGzDecoder::new(buf).read_to_end(&mut out)?;
        Ok(out)
    } else {
        Ok(buf.to_vec())
    }
}

// ---------------------------------------------------------------------------
// Conversions to Kaniyomi's ExternalRepoExtension
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct RepoRef {
    pub id: String,
    pub name: String,
    pub url: String,
    pub media_type: String,
}

fn basename(u: &str) -> String {
    let path = url::Url::parse(u)
        .map(|p| p.path().to_string())
        .unwrap_or_else(|_| u.to_string());
    let last = path.rsplit('/').next().unwrap_or("").to_string();
    url::form_urlencoded::parse(format!("x={}", last.replace('+', "%2B")).as_bytes())
        .next()
        .map(|(_, v)| v.into_owned())
        .unwrap_or(last)
}

/// Same rule Mihon uses: a single distinct source language, otherwise "all".
fn derive_lang<'a>(langs: impl Iterator<Item = &'a str>, fallback: &str) -> String {
    let mut set: Vec<&str> = langs.filter(|l| !l.is_empty()).collect();
    set.sort_unstable();
    set.dedup();
    match set.len() {
        0 => fallback.to_string(),
        1 => set[0].to_string(),
        _ => "all".to_string(),
    }
}

/// `eu.kanade.tachiyomi.extension.<lang>.<name>` → `<lang>`
fn lang_from_pkg(pkg: &str) -> String {
    let parts: Vec<&str> = pkg.split('.').collect();
    parts
        .iter()
        .position(|p| *p == "extension" || *p == "animeextension")
        .and_then(|i| parts.get(i + 1))
        .filter(|_| parts.len() > 2)
        .map(|s| s.to_string())
        .unwrap_or_else(|| "all".into())
}

pub fn pb_extensions_to_external(exts: &[PbExtension], repo: &RepoRef) -> Vec<ExternalRepoExtension> {
    exts.iter()
        .map(|e| ExternalRepoExtension {
            repo_id: repo.id.clone(),
            repo_name: repo.name.clone(),
            name: e.name.clone(),
            pkg: e.package_name.clone(),
            apk: basename(&e.apk_url),
            apk_url: e.apk_url.clone(),
            icon_url: Some(e.icon_url.clone()).filter(|s| !s.is_empty()),
            lang: derive_lang(
                e.sources.iter().map(|s| s.language.as_str()),
                &lang_from_pkg(&e.package_name),
            ),
            version: e.version_name.clone(),
            code: e.version_code,
            nsfw: e.content_warning == CONTENT_WARNING_NSFW,
            media_type: repo.media_type.clone(),
            sources: e
                .sources
                .iter()
                .map(|s| RepoSource {
                    name: s.name.clone(),
                    lang: s.language.clone(),
                    id: s.id.to_string(),
                    base_url: s.home_url.clone(),
                })
                .collect(),
        })
        .collect()
}

/// Strips a trailing `index.min.json` / `index.json` / `repo.json` / `index.pb` → repo root.
pub fn repo_base_url(index_url: &str) -> String {
    let no_query = index_url.split(['?', '#']).next().unwrap_or(index_url);
    let lower = no_query.to_ascii_lowercase();
    for suffix in ["/index.min.json", "/index.json", "/repo.json", "/index.pb"] {
        if lower.ends_with(suffix) {
            return no_query[..no_query.len() - suffix.len()].to_string();
        }
    }
    no_query.trim_end_matches('/').to_string()
}

fn json_str(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Null) | None => String::new(),
        Some(other) => other.to_string(),
    }
}

/// Parses a Tachiyomi/Aniyomi legacy `index.min.json` array.
pub fn parse_legacy_json_index(data: &Value, repo: &RepoRef) -> Result<Vec<ExternalRepoExtension>, String> {
    let Some(arr) = data.as_array() else {
        return Err("index.min.json: expected a top-level JSON array of extensions".into());
    };
    let base = repo_base_url(&repo.url);
    let strip_prefix = |name: &str| -> String {
        for p in ["Tachiyomi:", "Aniyomi:"] {
            if name.len() >= p.len() && name[..p.len()].eq_ignore_ascii_case(p) {
                return name[p.len()..].trim_start().to_string();
            }
        }
        name.to_string()
    };
    Ok(arr
        .iter()
        .filter_map(|e| {
            let obj = e.as_object()?;
            let pkg = obj.get("pkg")?.as_str()?.to_string();
            let apk = json_str(obj.get("apk"));
            let sources: Vec<RepoSource> = obj
                .get("sources")
                .and_then(Value::as_array)
                .map(|list| {
                    list.iter()
                        .map(|s| RepoSource {
                            name: json_str(s.get("name")),
                            lang: json_str(s.get("lang")),
                            id: json_str(s.get("id")),
                            base_url: json_str(s.get("baseUrl")),
                        })
                        .collect()
                })
                .unwrap_or_default();
            let name_raw = obj.get("name").and_then(Value::as_str).unwrap_or(&pkg).to_string();
            let lang = match obj.get("lang").and_then(Value::as_str) {
                Some(l) if !l.is_empty() => l.to_string(),
                _ => derive_lang(sources.iter().map(|s| s.lang.as_str()), "all"),
            };
            let code = match obj.get("code") {
                Some(Value::Number(n)) => n.as_i64().unwrap_or(0),
                Some(Value::String(s)) => s.parse().unwrap_or(0),
                _ => 0,
            };
            let nsfw = match obj.get("nsfw") {
                Some(Value::Bool(b)) => *b,
                Some(Value::Number(n)) => n.as_i64() == Some(1),
                _ => false,
            };
            Some(ExternalRepoExtension {
                repo_id: repo.id.clone(),
                repo_name: repo.name.clone(),
                name: strip_prefix(&name_raw),
                apk_url: if apk.is_empty() { String::new() } else { format!("{base}/apk/{apk}") },
                icon_url: Some(format!("{base}/icon/{pkg}.png")),
                pkg,
                apk,
                lang,
                version: json_str(obj.get("version")),
                code,
                nsfw,
                media_type: repo.media_type.clone(),
                sources,
            })
        })
        .collect())
}

/// JSON flavour of Mihon's store (`{ name, …, extensionList: { extensions: [...] } }`).
fn json_store_extensions(obj: &serde_json::Map<String, Value>) -> Option<Vec<PbExtension>> {
    let list = obj
        .get("extensionList")
        .and_then(|l| l.get("extensions"))
        .or_else(|| obj.get("extensions"))?
        .as_array()?;
    let cw = |v: Option<&Value>| -> u64 {
        match v {
            Some(Value::Number(n)) => n.as_u64().unwrap_or(0),
            Some(Value::String(s)) => match s.to_ascii_uppercase().trim_start_matches("CONTENT_WARNING_") {
                "SAFE" => 1,
                "MIXED" => 2,
                "NSFW" => 3,
                _ => 0,
            },
            _ => 0,
        }
    };
    Some(
        list.iter()
            .map(|e| PbExtension {
                name: json_str(e.get("name")),
                package_name: json_str(e.get("packageName")),
                apk_url: json_str(e.get("resources").and_then(|r| r.get("apkUrl"))),
                icon_url: json_str(e.get("resources").and_then(|r| r.get("iconUrl"))),
                jar_url: None,
                extension_lib: json_str(e.get("extensionLib")),
                version_code: e
                    .get("versionCode")
                    .and_then(|v| v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse().ok())))
                    .unwrap_or(0),
                version_name: json_str(e.get("versionName")),
                content_warning: cw(e.get("contentWarning")),
                sources: e
                    .get("sources")
                    .and_then(Value::as_array)
                    .map(|ss| {
                        ss.iter()
                            .map(|s| PbSource {
                                id: s
                                    .get("id")
                                    .and_then(|v| v.as_i64().or_else(|| v.as_str().and_then(|x| x.parse().ok())))
                                    .unwrap_or(0),
                                name: json_str(s.get("name")),
                                language: json_str(s.get("language")),
                                home_url: json_str(s.get("homeUrl")),
                                mirror_urls: s
                                    .get("mirrorUrls")
                                    .and_then(Value::as_array)
                                    .map(|m| m.iter().map(|x| json_str(Some(x))).collect())
                                    .unwrap_or_default(),
                                message: s.get("message").and_then(Value::as_str).map(String::from),
                            })
                            .collect()
                    })
                    .unwrap_or_default(),
            })
            .collect(),
    )
}

// ---------------------------------------------------------------------------
// Fetch + auto-detect
// ---------------------------------------------------------------------------

pub const REPO_USER_AGENT: &str = "Kaniyomi/0.1 (+https://github.com/WilkerDev1/kaniyomi)";

async fn fetch_bytes(client: &reqwest::Client, url: &str) -> Result<Vec<u8>, String> {
    let res = client
        .get(url)
        .header(reqwest::header::USER_AGENT, REPO_USER_AGENT)
        .header(reqwest::header::ACCEPT, "application/x-protobuf, application/json, */*")
        .timeout(Duration::from_secs(45))
        .send()
        .await
        .map_err(|e| {
            if e.is_timeout() {
                format!("Timed out fetching {url}")
            } else {
                format!("Network error fetching {url}: {e}")
            }
        })?;
    if !res.status().is_success() {
        return Err(format!("HTTP {} while fetching {url}", res.status()));
    }
    let bytes = res.bytes().await.map_err(|e| format!("Error reading {url}: {e}"))?;
    maybe_gunzip(&bytes).map_err(|e| format!("Invalid gzip data from {url}: {e}"))
}

fn first_non_ws(buf: &[u8]) -> Option<u8> {
    buf.iter()
        .take(64)
        .copied()
        .find(|b| !matches!(b, b' ' | b'\n' | b'\r' | b'\t' | 0xEF | 0xBB | 0xBF))
}

fn resolve(base: &str, rel: &str) -> String {
    url::Url::parse(base)
        .and_then(|b| b.join(rel))
        .map(|u| u.to_string())
        .unwrap_or_else(|_| rel.to_string())
}

/// Parses an already-downloaded index payload. Returns `Ok(Err(next_url))` when the payload
/// is only a pointer to another document (legacy `repo.json` → `index_v2`, `extensionListUrl`).
pub fn parse_catalog_bytes(
    buf: &[u8],
    repo: &RepoRef,
) -> Result<Result<Vec<ExternalRepoExtension>, String>, String> {
    let buf = maybe_gunzip(buf).map_err(|e| format!("Invalid gzip data: {e}"))?;
    match first_non_ws(&buf) {
        Some(b'[') | Some(b'{') => {
            let text = String::from_utf8_lossy(&buf);
            let text = text.trim_start_matches('\u{feff}');
            let data: Value = serde_json::from_str(text).map_err(|e| format!("Invalid JSON repository: {e}"))?;
            if data.is_array() {
                return parse_legacy_json_index(&data, repo).map(Ok);
            }
            let obj = data.as_object().ok_or("Unrecognized JSON repository format")?;
            if let Some(next) = obj.get("index_v2").and_then(Value::as_str) {
                return Ok(Err(resolve(&repo.url, next)));
            }
            if let Some(exts) = json_store_extensions(obj) {
                return Ok(Ok(pb_extensions_to_external(&exts, repo)));
            }
            if let Some(next) = obj.get("extensionListUrl").and_then(Value::as_str) {
                return Ok(Err(resolve(&repo.url, next)));
            }
            Err("Unrecognized JSON repository format (expected an index.min.json array or a Mihon store)".into())
        }
        _ => {
            // Either a full store or a bare ExtensionList.
            let store = decode_extension_store(&buf).map_err(|e| e.to_string())?;
            if store.extensions.is_empty() {
                if let Some(next) = store.extension_list_url {
                    return Ok(Err(resolve(&repo.url, &next)));
                }
                if let Ok(list) = decode_extension_list(&buf) {
                    if !list.is_empty() && list.iter().all(|e| !e.package_name.is_empty()) {
                        return Ok(Ok(pb_extensions_to_external(&list, repo)));
                    }
                }
            }
            Ok(Ok(pb_extensions_to_external(&store.extensions, repo)))
        }
    }
}

/// Downloads and parses any supported repository index, auto-detecting the format from the
/// payload itself (gzip → protobuf / JSON array / JSON store / repo.json with index_v2).
pub async fn fetch_repo_catalog(
    client: &reqwest::Client,
    repo: &RepoRef,
) -> Result<Vec<ExternalRepoExtension>, String> {
    let mut current = repo.clone();
    for _ in 0..4 {
        let buf = fetch_bytes(client, &current.url).await?;
        match parse_catalog_bytes(&buf, &current)? {
            Ok(list) => return Ok(list),
            Err(next) => current.url = next,
        }
    }
    Err("Too many repository redirects (index_v2 / extensionListUrl)".into())
}

/// Best-effort format guess from a URL (used when a user adds a repo).
pub fn guess_repo_format(url: &str) -> &'static str {
    let path = url.split(['?', '#']).next().unwrap_or(url).to_ascii_lowercase();
    if path.ends_with(".pb") || path.ends_with(".pb.gz") {
        "pb"
    } else {
        "json"
    }
}

// ---------------------------------------------------------------------------
// Tests (offline unit tests + LIVE decoding of the real repositories)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    fn put_varint(out: &mut Vec<u8>, mut v: u64) {
        loop {
            let b = (v & 0x7f) as u8;
            v >>= 7;
            if v == 0 {
                out.push(b);
                return;
            }
            out.push(b | 0x80);
        }
    }
    fn put_tag(out: &mut Vec<u8>, field: u32, w: u8) {
        put_varint(out, (u64::from(field) << 3) | u64::from(w));
    }
    fn put_str(out: &mut Vec<u8>, field: u32, s: &[u8]) {
        put_tag(out, field, wire::LEN);
        put_varint(out, s.len() as u64);
        out.extend_from_slice(s);
    }

    #[test]
    fn decodes_synthetic_store_with_negative_ids_and_unknown_fields() {
        let mut src = Vec::new();
        put_tag(&mut src, 1, wire::VARINT);
        put_varint(&mut src, (-1234567890123i64) as u64);
        put_str(&mut src, 2, b"Fuente");
        put_str(&mut src, 3, b"es");
        put_str(&mut src, 4, b"https://fuente.example");
        put_str(&mut src, 5, b"https://mirror.example");
        put_tag(&mut src, 99, wire::I32);
        src.extend_from_slice(&[1, 2, 3, 4]);

        let mut res = Vec::new();
        put_str(&mut res, 1, b"https://x/apk/tachiyomi-es.fuente-v1.4.2.apk");
        put_str(&mut res, 2, b"https://x/icon.png");
        put_str(&mut res, 501, b"https://x/a.jar");

        let mut ext = Vec::new();
        put_str(&mut ext, 1, b"Fuente");
        put_str(&mut ext, 2, b"eu.kanade.tachiyomi.extension.es.fuente");
        put_str(&mut ext, 3, &res);
        put_str(&mut ext, 4, b"1.4");
        put_tag(&mut ext, 5, wire::VARINT);
        put_varint(&mut ext, 2);
        put_str(&mut ext, 6, b"1.4.2");
        put_tag(&mut ext, 7, wire::VARINT);
        put_varint(&mut ext, 3);
        put_str(&mut ext, 8, &src);

        let mut list = Vec::new();
        put_str(&mut list, 1, &ext);

        let mut store = Vec::new();
        put_str(&mut store, 1, b"Test");
        put_str(&mut store, 2, b"TST");
        put_tag(&mut store, 77, wire::I64);
        store.extend_from_slice(&[0; 8]);
        put_str(&mut store, 101, &list);

        let s = decode_extension_store(&store).unwrap();
        assert_eq!(s.name, "Test");
        assert_eq!(s.extensions.len(), 1);
        let e = &s.extensions[0];
        assert_eq!(e.jar_url.as_deref(), Some("https://x/a.jar"));
        assert_eq!(e.sources[0].id, -1234567890123);
        assert_eq!(e.sources[0].mirror_urls, vec!["https://mirror.example"]);

        let repo = RepoRef { id: "r".into(), name: "R".into(), url: "https://x/index.pb".into(), media_type: "manga".into() };
        let out = pb_extensions_to_external(&s.extensions, &repo);
        assert_eq!(out[0].apk, "tachiyomi-es.fuente-v1.4.2.apk");
        assert_eq!(out[0].lang, "es");
        assert!(out[0].nsfw);
        assert_eq!(out[0].sources[0].id, "-1234567890123");

        // gzip transparently
        let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        std::io::Write::write_all(&mut gz, &store).unwrap();
        let gz = gz.finish().unwrap();
        assert_eq!(decode_extension_store(&gz).unwrap(), s);

        // truncated input is an error, not a panic
        assert!(decode_extension_store(&store[..store.len() - 3]).is_err());
    }

    #[test]
    fn legacy_json_and_helpers() {
        let data: Value = serde_json::from_str(
            r#"[{"name":"Aniyomi: Foo","pkg":"eu.kanade.tachiyomi.animeextension.es.foo","apk":"aniyomi-es.foo-v14.1.apk",
                 "lang":"es","code":"1","version":"14.1","nsfw":1,
                 "sources":[{"name":"Foo","lang":"es","id":"123","baseUrl":"https://foo"}]},
                {"bogus":true}]"#,
        )
        .unwrap();
        let repo = RepoRef {
            id: "y".into(),
            name: "Y".into(),
            url: "https://raw.example/repo/index.min.json".into(),
            media_type: "anime".into(),
        };
        let out = parse_legacy_json_index(&data, &repo).unwrap();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].name, "Foo");
        assert_eq!(out[0].apk_url, "https://raw.example/repo/apk/aniyomi-es.foo-v14.1.apk");
        assert_eq!(out[0].icon_url.as_deref(), Some("https://raw.example/repo/icon/eu.kanade.tachiyomi.animeextension.es.foo.png"));
        assert_eq!(out[0].code, 1);
        assert!(out[0].nsfw);
        assert_eq!(lang_from_pkg("eu.kanade.tachiyomi.extension.ja.x"), "ja");
        assert_eq!(guess_repo_format("https://x/index.pb?y=1"), "pb");
        assert_eq!(guess_repo_format("https://x/index.min.json"), "json");
        assert_eq!(repo_base_url("https://x/a/repo.json?q"), "https://x/a");
    }

    // --------------------------------------------------------------------- LIVE

    fn live_client() -> reqwest::Client {
        reqwest::Client::builder().build().unwrap()
    }

    /// LIVE: downloads Keiyoushi's real `index.pb` (gzip + protobuf) and decodes it.
    /// Skip with `KANIYOMI_OFFLINE=1`.
    #[tokio::test]
    async fn live_keiyoushi_index_pb() {
        if std::env::var("KANIYOMI_OFFLINE").is_ok() {
            eprintln!("KANIYOMI_OFFLINE set — skipping live test");
            return;
        }
        let url = "https://raw.githubusercontent.com/keiyoushi/extensions/repo/index.pb";
        let raw = fetch_bytes(&live_client(), url).await.expect("download index.pb");
        let store = decode_extension_store(&raw).expect("decode index.pb");
        assert_eq!(store.name, "Keiyoushi");
        assert!(!store.signing_key.is_empty());
        assert!(store.website.starts_with("https://"));
        assert!(store.extensions.len() > 500, "only {} extensions", store.extensions.len());

        let mut sources = 0usize;
        for e in &store.extensions {
            assert!(e.package_name.starts_with("eu.kanade.tachiyomi.extension."), "bad pkg {}", e.package_name);
            assert!(!e.name.is_empty(), "empty name for {}", e.package_name);
            assert!(e.apk_url.ends_with(".apk"), "bad apk url {}", e.apk_url);
            assert!(e.version_code > 0);
            assert!(!e.version_name.is_empty());
            assert!((1..=3).contains(&e.content_warning), "cw {}", e.content_warning);
            for s in &e.sources {
                assert!(!s.name.is_empty());
                assert!(!s.language.is_empty());
                assert_ne!(s.id, 0);
            }
            sources += e.sources.len();
        }
        assert!(sources >= store.extensions.len());

        let repo = RepoRef {
            id: "keiyoushi-manga".into(),
            name: "Keiyoushi Manga".into(),
            url: url.into(),
            media_type: "manga".into(),
        };
        let catalog = fetch_repo_catalog(&live_client(), &repo).await.expect("catalog");
        assert_eq!(catalog.len(), store.extensions.len());
        let first = &catalog[0];
        assert!(first.apk.starts_with("tachiyomi-") && first.apk.ends_with(".apk"));
        assert!(catalog.iter().any(|e| e.nsfw));
        assert!(catalog.iter().any(|e| e.lang == "all"));
        assert!(catalog.iter().any(|e| e.lang == "es"));
        let v = serde_json::to_value(first).unwrap();
        assert_eq!(v["type"], "manga");
        assert!(v["apkUrl"].is_string() && v["repoId"] == "keiyoushi-manga");
        eprintln!(
            "LIVE index.pb OK: {} extensions / {} sources, e.g. {} ({}) v{}",
            store.extensions.len(),
            sources,
            first.name,
            first.pkg,
            first.version
        );
    }

    /// LIVE: downloads Yuzono's real `index.min.json` and parses it.
    #[tokio::test]
    async fn live_yuzono_index_min_json() {
        if std::env::var("KANIYOMI_OFFLINE").is_ok() {
            eprintln!("KANIYOMI_OFFLINE set — skipping live test");
            return;
        }
        let repo = RepoRef {
            id: "yuzono-anime".into(),
            name: "Yuzono Anime".into(),
            url: "https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.min.json".into(),
            media_type: "anime".into(),
        };
        let catalog = fetch_repo_catalog(&live_client(), &repo).await.expect("catalog");
        assert!(catalog.len() > 50, "only {} extensions", catalog.len());
        for e in &catalog {
            assert!(e.pkg.starts_with("eu.kanade.tachiyomi.animeextension."), "pkg {}", e.pkg);
            assert!(!e.name.starts_with("Aniyomi:"));
            assert!(e.apk_url.starts_with("https://raw.githubusercontent.com/yuzono/anime-repo/repo/apk/"));
            assert!(e.apk_url.ends_with(".apk"));
            assert_eq!(e.media_type, "anime");
            assert!(!e.sources.is_empty());
        }
        eprintln!("LIVE index.min.json OK: {} anime extensions, e.g. {}", catalog.len(), catalog[0].name);
    }
}
