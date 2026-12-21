//! Client of the Anime Bridge (`sync-server/anime-bridge`), which runs Aniyomi extension APKs on the
//! sync server and is published, behind the Kaniyomi login, at `https://<server>/aniyomi`.
//!
//! Its answers already have the shapes of `shared/types.ts`. Two things are changed here: its sources
//! say `sourceOrigin: "apk"`, which in the app means an APK on this device, and its 429 are about the
//! address of the server, so they never become a `[cooldown …]` of this device.

use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use reqwest::{Method, RequestBuilder, StatusCode, Url};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::models::{AnimeBridgeStatus, DEFAULT_ANIME_BRIDGE_URL};
use crate::suwayomi::BridgeAuth;

pub const ANIYOMI_BRIDGE_PREFIX: &str = "aniyomi-bridge::";
pub const ANIYOMI_BRIDGE_ORIGIN: &str = "aniyomi-bridge";
const SERVICE: &str = "kaniyomi-anime-bridge";

const QUICK_TIMEOUT: Duration = Duration::from_secs(15);
/// The last two are longer than the limits of the bridge (120 and 210 s), so its own error gets here.
const SOURCE_TIMEOUT: Duration = Duration::from_secs(130);
const INSTALL_TIMEOUT: Duration = Duration::from_secs(240);
const LIST_TTL: Duration = Duration::from_secs(60);

static BRIDGE_AUTH: BridgeAuth = BridgeAuth::new();

/// Registers the bridge at `base` and its session token. Called at startup and whenever the settings change.
pub fn set_bridge_auth(base: &str, token: &str) {
    BRIDGE_AUTH.set(&normalize_base_url(base), token);
}

/// `Authorization` value for `url`, only when it points inside the configured bridge.
pub fn bridge_authorization(url: &str) -> Option<String> {
    BRIDGE_AUTH.authorization(url)
}

/// Whether `url` belongs to the configured bridge, with or without a token.
pub fn is_bridge_url(url: &str) -> bool {
    BRIDGE_AUTH.contains(url)
}

pub fn is_comunidad_bridge_url(url: &str) -> bool {
    BRIDGE_AUTH.contains_at(url, "/aniyomi")
}

/// Whether `base` is the bridge of a Kaniyomi server, which answers 401 to everything without a
/// session, and there is none.
pub fn needs_login(base: &str, token: &str) -> bool {
    token.trim().is_empty() && crate::is_comunidad_bridge_path(&normalize_base_url(base), "/aniyomi")
}

pub fn is_aniyomi_bridge_source_id(id: &str) -> bool {
    id.starts_with(ANIYOMI_BRIDGE_PREFIX)
}

pub fn normalize_base_url(url: &str) -> String {
    let url = if url.trim().is_empty() { DEFAULT_ANIME_BRIDGE_URL } else { url.trim() };
    let url = url.trim_end_matches('/');
    let url = url.strip_suffix("/api/health").or_else(|| url.strip_suffix("/api")).unwrap_or(url);
    url.trim_end_matches('/').to_owned()
}

/// Asked to know whether the bridge works. It does not reach any anime site.
pub fn health_url(base: &str) -> String {
    format!("{}/api/health", normalize_base_url(base))
}

/// Body of `POST /api/extensions/install`. The optional fields only describe the extension.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstallRequest {
    pub pkg: String,
    pub apk_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lang: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub icon_url: Option<String>,
}

#[derive(Clone, Copy, Debug)]
pub enum Browse {
    Popular,
    Latest,
}

struct CachedList {
    /// Base URL and token it was asked with.
    key: (String, String),
    at: Instant,
    sources: Vec<Value>,
}

/// `token` may be empty in every call: the one of the configured bridge is used if `base` is that bridge.
pub struct AniyomiClient {
    client: reqwest::Client,
    sources: Mutex<Option<CachedList>>,
}

impl Default for AniyomiClient {
    fn default() -> Self {
        Self::new()
    }
}

impl AniyomiClient {
    pub fn new() -> Self {
        Self {
            client: reqwest::Client::builder()
                .connect_timeout(Duration::from_secs(5))
                .build()
                .expect("reqwest client"),
            sources: Mutex::new(None),
        }
    }

    /// `path`: the segments after `/api`, not encoded.
    fn request(&self, base: &str, token: &str, method: Method, path: &[&str]) -> Result<RequestBuilder, String> {
        let base = normalize_base_url(base);
        let mut url = Url::parse(&base)
            .ok()
            .filter(|url| matches!(url.scheme(), "http" | "https"))
            .ok_or_else(|| format!("La dirección del Puente de Anime no es válida: «{base}»"))?;
        url.path_segments_mut()
            .map_err(|()| "La dirección del Puente de Anime no es válida")?
            .pop_if_empty()
            .push("api")
            .extend(path);
        let authorization = match token.trim() {
            "" => bridge_authorization(url.as_str()),
            token => Some(format!("Bearer {token}")),
        };
        if authorization.is_none() && needs_login(&base, "") {
            return Err(describe_error(&base, StatusCode::UNAUTHORIZED, None));
        }
        let request = self.client.request(method, url).header("Accept", "application/json");
        Ok(match authorization {
            Some(authorization) => request.header("Authorization", authorization),
            None => request,
        })
    }

    async fn send(&self, base: &str, request: RequestBuilder, timeout: Duration) -> Result<Value, String> {
        let server = normalize_base_url(base);
        // The interface reads «no se pudo conectar» and the like as a failure of the site of the source,
        // which these are not.
        let failed = |error: reqwest::Error| {
            if error.is_timeout() && !error.is_connect() {
                format!("El Puente de Anime de {server} no contestó en {} s", timeout.as_secs())
            } else if error.is_builder() {
                format!("La petición al Puente de Anime de {server} no es válida: revisa la dirección y la sesión")
            } else {
                format!("El Puente de Anime de {server} no está disponible: revisa tu conexión y que el servidor esté encendido")
            }
        };
        let response = request.timeout(timeout).send().await.map_err(failed)?;
        let status = response.status();
        let body = response.bytes().await.map_err(failed)?;
        let body = serde_json::from_slice::<Value>(&body).ok();
        if !status.is_success() {
            let reported = body.as_ref().and_then(|body| body["error"].as_str());
            return Err(describe_error(&server, status, reported));
        }
        body.ok_or_else(|| invalid_answer(&server))
    }

    /// The server answers only with a valid session, so this also checks the token.
    pub async fn test_connection(&self, base: &str, token: &str) -> AnimeBridgeStatus {
        let result = async {
            let health = self.send(base, self.request(base, token, Method::GET, &["health"])?, QUICK_TIMEOUT).await?;
            if health["ok"] != true || health["service"] != SERVICE {
                return Err(format!("En {} no hay un Puente de Anime", normalize_base_url(base)));
            }
            Ok(health)
        }
        .await;
        match result {
            Ok(health) => AnimeBridgeStatus {
                ok: true,
                version: Some(format!("{SERVICE} {}", health["version"].as_str().unwrap_or("?"))),
                source_count: health["sourceCount"].as_i64(),
                error: None,
            },
            Err(error) => AnimeBridgeStatus { error: Some(error), ..Default::default() },
        }
    }

    /// The sources of the installed extensions, as `ExtensionMeta[]`. Those of one APK share `apkPkg`.
    pub async fn list_extensions(&self, base: &str, token: &str, force: bool) -> Result<Vec<Value>, String> {
        let key = (normalize_base_url(base), token.trim().to_owned());
        if !force {
            let cached = self.sources.lock().unwrap_or_else(|p| p.into_inner());
            if let Some(list) = cached.as_ref().filter(|list| list.key == key && list.at.elapsed() < LIST_TTL) {
                return Ok(list.sources.clone());
            }
        }
        let answer = self.send(base, self.request(base, token, Method::GET, &["sources"])?, QUICK_TIMEOUT).await?;
        let Value::Array(list) = answer else {
            return Err(invalid_answer(&key.0));
        };
        let sources = bridge_sources(list);
        *self.sources.lock().unwrap_or_else(|p| p.into_inner()) =
            Some(CachedList { key, at: Instant::now(), sources: sources.clone() });
        Ok(sources)
    }

    /// Installs or updates an extension on the server. Returns its sources.
    pub async fn install_extension(&self, base: &str, token: &str, input: &InstallRequest) -> Result<Vec<Value>, String> {
        let request = self.request(base, token, Method::POST, &["extensions", "install"])?.json(input);
        let result = self.send(base, request, INSTALL_TIMEOUT).await;
        // Also after an error: it may have been installed even if the answer did not arrive.
        self.forget_list();
        match result?["sources"].take() {
            Value::Array(list) => Ok(bridge_sources(list)),
            _ => Err(invalid_answer(&normalize_base_url(base))),
        }
    }

    pub async fn uninstall_extension(&self, base: &str, token: &str, pkg: &str) -> Result<(), String> {
        let request = self.request(base, token, Method::DELETE, &["extensions", pkg])?;
        let result = self.send(base, request, SOURCE_TIMEOUT).await;
        self.forget_list();
        result.map(|_| ())
    }

    fn forget_list(&self) {
        *self.sources.lock().unwrap_or_else(|p| p.into_inner()) = None;
    }

    pub async fn browse(&self, base: &str, token: &str, source_id: &str, kind: Browse, page: u32) -> Result<Value, String> {
        let kind = match kind {
            Browse::Popular => "popular",
            Browse::Latest => "latest",
        };
        let request = self.request(base, token, Method::GET, &["sources", source_id, kind])?.query(&[("page", page)]);
        self.media_page(base, request).await
    }

    pub async fn search(
        &self,
        base: &str,
        token: &str,
        source_id: &str,
        query: &str,
        page: u32,
        filters: Option<&Value>,
    ) -> Result<Value, String> {
        let mut request = self
            .request(base, token, Method::GET, &["sources", source_id, "search"])?
            .query(&[("q", query)])
            .query(&[("page", page)]);
        if let Some(filters) = filters.filter(|v| !v.is_null()) {
            request = request.query(&[("filters", filters.to_string())]);
        }
        self.media_page(base, request).await
    }

    pub async fn get_filters(&self, base: &str, token: &str, source_id: &str) -> Result<Value, String> {
        let request = self.request(base, token, Method::GET, &["sources", source_id, "filters"])?;
        let value = self.send(base, request, SOURCE_TIMEOUT).await?;
        if value.is_array() { Ok(value) } else { Err(invalid_answer(&normalize_base_url(base))) }
    }

    async fn media_page(&self, base: &str, request: RequestBuilder) -> Result<Value, String> {
        let page = self.send(base, request, SOURCE_TIMEOUT).await?;
        if page["items"].is_array() { Ok(page) } else { Err(invalid_answer(&normalize_base_url(base))) }
    }

    pub async fn detail(&self, base: &str, token: &str, source_id: &str, media_url: &str) -> Result<Value, String> {
        self.about(base, token, source_id, "details", media_url, Value::is_object).await
    }

    pub async fn episodes(&self, base: &str, token: &str, source_id: &str, media_url: &str) -> Result<Value, String> {
        self.about(base, token, source_id, "episodes", media_url, Value::is_array).await
    }

    /// Site videos are played without the bridge. Local extension streams come back as
    /// `/api/local-stream?…` and are rewritten to the bridge address the player can open.
    pub async fn videos(&self, base: &str, token: &str, source_id: &str, episode_url: &str) -> Result<Value, String> {
        let mut videos = self.about(base, token, source_id, "videos", episode_url, Value::is_array).await?;
        let auth = match token.trim() {
            "" => bridge_authorization(&normalize_base_url(base)),
            token => Some(format!("Bearer {token}")),
        };
        absolutize_local_streams(&normalize_base_url(base), auth.as_deref(), &mut videos);
        Ok(videos)
    }

    async fn about(
        &self,
        base: &str,
        token: &str,
        source_id: &str,
        what: &str,
        url: &str,
        expected: fn(&Value) -> bool,
    ) -> Result<Value, String> {
        let request = self.request(base, token, Method::POST, &["sources", source_id, what])?.json(&json!({ "url": url }));
        let answer = self.send(base, request, SOURCE_TIMEOUT).await?;
        if expected(&answer) { Ok(answer) } else { Err(invalid_answer(&normalize_base_url(base))) }
    }
}

fn absolutize_local_streams(base: &str, auth: Option<&str>, videos: &mut Value) {
    let Some(list) = videos.as_array_mut() else { return };
    for video in list {
        let mut local = false;
        if let Some(url) = video.get("url").and_then(Value::as_str).map(str::to_owned) {
            if url.starts_with("/api/local-stream") {
                video["url"] = json!(format!("{base}{url}"));
                local = true;
            }
        }
        if let Some(subs) = video.get_mut("subtitles").and_then(Value::as_array_mut) {
            for sub in subs {
                if let Some(url) = sub.get("url").and_then(Value::as_str).map(str::to_owned) {
                    if url.starts_with("/api/local-stream") {
                        sub["url"] = json!(format!("{base}{url}"));
                    }
                }
            }
        }
        if local {
            if let Some(auth) = auth {
                if !video["headers"].is_object() {
                    video["headers"] = json!({});
                }
                video["headers"]["Authorization"] = json!(auth);
            }
        }
    }
}

/// Whatever the server says, its sources cannot pass for those of another origin.
fn bridge_sources(mut list: Vec<Value>) -> Vec<Value> {
    list.retain(|meta| meta["id"].as_str().is_some_and(is_aniyomi_bridge_source_id));
    for meta in &mut list {
        meta["sourceOrigin"] = ANIYOMI_BRIDGE_ORIGIN.into();
    }
    list
}

fn invalid_answer(server: &str) -> String {
    format!("{server} no respondió como un Puente de Anime: revisa la dirección")
}

/// `reported`: the `error` of the answer. Those of the bridge are in Spanish and meant for the user;
/// those of the sync server in front of it are in English.
fn describe_error(server: &str, status: StatusCode, reported: Option<&str>) -> String {
    static COOLDOWN_MARK: OnceLock<regex::Regex> = OnceLock::new();
    let mark = COOLDOWN_MARK.get_or_init(|| regex::Regex::new(r"\[cooldown\b[^\]]*\]?\s*").expect("valid regex"));
    let reported = reported.map(|text| mark.replace_all(text, "").trim().to_owned()).filter(|text| !text.is_empty());
    let from_proxy = reported.as_deref().is_some_and(|text| {
        ["only admins", "only /aniyomi", "the anime bridge"].iter().any(|start| text.starts_with(start))
    });
    let reported = reported.filter(|_| !from_proxy);
    match (status.as_u16(), reported) {
        (401, _) if !crate::is_comunidad_bridge_path(server, "/aniyomi") => crate::BRIDGE_TOKEN_REJECTED.into(),
        (401, _) => format!(
            "El Puente de Anime de {server} exige una sesión de Kaniyomi y la tuya ha caducado o no existe: \
             inicia sesión en Comunidad con una cuenta de ese servidor"
        ),
        (403, None) if from_proxy => {
            "Solo los administradores del servidor pueden instalar o desinstalar extensiones en el Puente de Anime".into()
        }
        (429, reason) => format!(
            "El servidor del Puente de Anime está dejando descansar a este sitio{}",
            reason.map_or_else(|| ". Prueba de nuevo más tarde".into(), |reason| format!(": {reason}"))
        ),
        (_, Some(reason)) => reason,
        (404, None) => format!("No hay un Puente de Anime en {server}: revisa la dirección o actívalo en el servidor"),
        (502 | 503, None) => format!("El Puente de Anime de {server} está apagado o reiniciándose. Prueba de nuevo en unos minutos"),
        (504, None) => format!("El Puente de Anime de {server} no contestó a tiempo"),
        (code, None) => format!("El Puente de Anime de {server} rechazó la petición (HTTP {code})"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::host_guard::Cooldown;
    use axum::{
        extract::{Path, RawQuery},
        http::{HeaderMap, Uri},
        response::IntoResponse,
        routing::{delete, get, post},
        Json, Router,
    };
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    };

    const ID: &str = "aniyomi-bridge::77";

    async fn serve(routes: Router) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/aniyomi", listener.local_addr().unwrap());
        let app = Router::new().nest("/aniyomi", routes);
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        base
    }

    fn source(id: &str) -> Value {
        json!({ "id": id, "name": "Sitio", "type": "anime", "baseUrl": "https://site.test", "sourceOrigin": "apk", "apkPkg": "a.b" })
    }

    #[test]
    fn recognizes_its_ids_and_addresses() {
        assert!(is_aniyomi_bridge_source_id(ID));
        for other in ["apk-anime::a.b::77", "suwayomi:77", "aniyomi-bridge:77", ""] {
            assert!(!is_aniyomi_bridge_source_id(other), "{other}");
        }
        assert_eq!(normalize_base_url("  "), DEFAULT_ANIME_BRIDGE_URL);
        for url in ["http://h:1/aniyomi", " http://h:1/aniyomi// ", "http://h:1/aniyomi/api/", "http://h:1/aniyomi/api/health"] {
            assert_eq!(normalize_base_url(url), "http://h:1/aniyomi");
        }
        assert_eq!(health_url("http://h:1/aniyomi/"), "http://h:1/aniyomi/api/health");
    }

    #[tokio::test]
    async fn speaks_the_api_of_the_bridge() {
        let lists = Arc::new(AtomicUsize::new(0));
        let listed = lists.clone();
        let routes = Router::new()
            .route("/api/sources", get(move || async move {
                listed.fetch_add(1, Ordering::SeqCst);
                Json(json!([source(ID), source("apk-anime::a.b::77"), source("mangadex-es")]))
            }))
            .route("/api/extensions/install", post(|Json(body): Json<Value>| async move {
                assert_eq!(body, json!({ "pkg": "a.b", "apkUrl": "https://x.test/a.apk", "iconUrl": "https://x.test/a.png" }));
                Json(json!({ "ok": true, "pkg": "a.b", "sources": [source(ID)] }))
            }))
            .route("/api/extensions/{pkg}", delete(|Path(pkg): Path<String>| async move {
                assert_eq!(pkg, "a.b");
                Json(json!({ "ok": true, "pkg": pkg }))
            }))
            .route("/api/sources/{id}/{action}", get(|Path((id, action)): Path<(String, String)>, RawQuery(query): RawQuery| async move {
                assert_eq!(id, ID);
                Json(json!({ "items": [{ "url": format!("{action}?{}", query.unwrap()) }], "hasNextPage": true }))
            }).post(|Path((id, action)): Path<(String, String)>, Json(body): Json<Value>| async move {
                assert_eq!(id, ID);
                let item = json!({ "asked": format!("{action} {}", body["url"].as_str().unwrap()) });
                Json(if action == "details" { item } else { json!([item]) })
            }));
        let base = &serve(routes).await;
        let client = AniyomiClient::new();

        for (force, requests) in [(false, 1), (false, 1), (true, 2)] {
            let list = client.list_extensions(base, "t", force).await.unwrap();
            assert_eq!(list.len(), 1, "sources with the id of another origin are dropped");
            assert_eq!((&list[0]["id"], &list[0]["sourceOrigin"]), (&json!(ID), &json!("aniyomi-bridge")));
            assert_eq!(lists.load(Ordering::SeqCst), requests);
        }
        let input = InstallRequest {
            pkg: "a.b".into(),
            apk_url: "https://x.test/a.apk".into(),
            icon_url: Some("https://x.test/a.png".into()),
            ..Default::default()
        };
        let installed = client.install_extension(base, "t", &input).await.unwrap();
        assert_eq!(installed[0]["sourceOrigin"], "aniyomi-bridge");
        client.list_extensions(base, "t", false).await.unwrap();
        client.uninstall_extension(base, "t", "a.b").await.unwrap();
        client.list_extensions(base, "t", false).await.unwrap();
        assert_eq!(lists.load(Ordering::SeqCst), 4, "a change makes the list be asked again");

        let first = |page: Value| page["items"][0]["url"].as_str().unwrap().to_owned();
        assert_eq!(first(client.browse(base, "t", ID, Browse::Popular, 1).await.unwrap()), "popular?page=1");
        assert_eq!(first(client.browse(base, "t", ID, Browse::Latest, 2).await.unwrap()), "latest?page=2");
        assert_eq!(first(client.search(base, "t", ID, "a&b ñ", 3, None).await.unwrap()), "search?q=a%26b+%C3%B1&page=3");
        assert_eq!(client.detail(base, "t", ID, "/a?b=1").await.unwrap()["asked"], "details /a?b=1");
        assert_eq!(client.episodes(base, "t", ID, "/a").await.unwrap()[0]["asked"], "episodes /a");
        assert_eq!(client.videos(base, "t", ID, "/e/1").await.unwrap()[0]["asked"], "videos /e/1");
    }

    #[tokio::test]
    async fn the_session_is_checked_and_stays_inside_the_bridge() {
        let _lock = crate::suwayomi::BRIDGE_TEST_LOCK.lock().await;
        let health = |headers: HeaderMap| async move {
            match headers.get("authorization").and_then(|value| value.to_str().ok()) {
                Some("Bearer s3cret") => Ok(Json(json!({ "ok": true, "service": SERVICE, "version": "0.1.0", "sourceCount": 3 }))),
                _ => Err((StatusCode::UNAUTHORIZED, Json(json!({ "ok": false, "error": "unauthorized" })))),
            }
        };
        let base = serve(Router::new().route("/api/health", get(health))).await;
        let client = AniyomiClient::new();
        for token in ["", "old"] {
            let status = client.test_connection(&base, token).await;
            assert!(!status.ok && status.error.unwrap().contains("inicia sesión en Comunidad"));
        }
        assert!(client.test_connection(&base, " s3cret ").await.ok);

        set_bridge_auth(&format!("{base}/"), "s3cret");
        let status = client.test_connection(&base, "").await;
        assert_eq!((status.ok, status.source_count), (true, Some(3)));
        assert_eq!(status.version.as_deref(), Some("kaniyomi-anime-bridge 0.1.0"));
        assert_eq!(bridge_authorization(&health_url(&base)).as_deref(), Some("Bearer s3cret"));
        for other in [format!("{base}-evil/api/health"), format!("{base}/../api/sync"), base.replace("/aniyomi", "/suwayomi/api")] {
            assert_eq!(bridge_authorization(&other), None, "{other}");
        }
        assert_eq!(crate::suwayomi::bridge_authorization(&health_url(&base)), None, "each bridge has its own slot");
        set_bridge_auth("", "");
    }

    #[tokio::test]
    async fn errors_say_what_to_do_and_never_pause_the_site_here() {
        // The id of the source chooses the answer.
        let fail = |uri: Uri| async move {
            let code = uri.path().split('/').nth(3).unwrap().to_owned();
            let error = |text: &str| Json(json!({ "ok": false, "error": text })).into_response();
            let (status, body) = match code.as_str() {
                "admin" => (403, error("only admins can install or uninstall anime extensions")),
                "signer" => (403, error("El servidor no confía en el autor de esta extensión")),
                "missing" => (404, error("La fuente aniyomi-bridge::7 no está instalada")),
                "disabled" => (404, ().into_response()),
                "site" => (502, error("El sitio respondió con un error HTTP 500")),
                "down" => (502, error("the anime bridge is not reachable from the sync server")),
                "gateway" => (502, "<html>Bad gateway</html>".into_response()),
                "slow" => (504, error("the anime bridge did not answer in time")),
                "limited" => (429, error("[cooldown host=site.test until=99999999999999 reason=rate_limited] site.test pide esperar")),
                "page" => (200, "<html>login</html>".into_response()),
                _ => (200, Json(json!({ "ok": true })).into_response()),
            };
            let headers = [("Retry-After", "600"), ("X-Kaniyomi-Cooldown", "99999999999999;rate_limited")];
            (StatusCode::from_u16(status).unwrap(), headers, body)
        };
        let base = serve(Router::new().fallback(fail)).await;
        let client = AniyomiClient::new();
        for (id, expected) in [
            ("admin", "Solo los administradores del servidor"),
            ("signer", "no confía en el autor"),
            ("missing", "no está instalada"),
            ("disabled", "No hay un Puente de Anime en"),
            ("site", "El sitio respondió con un error HTTP 500"),
            ("down", "apagado o reiniciándose"),
            ("gateway", "apagado o reiniciándose"),
            ("slow", "no contestó a tiempo"),
            ("limited", "está dejando descansar a este sitio: site.test pide esperar"),
            ("page", "no respondió como un Puente de Anime"),
            ("shape", "no respondió como un Puente de Anime"),
        ] {
            let error = client.browse(&base, "t", id, Browse::Popular, 1).await.unwrap_err();
            assert!(error.contains(expected), "{id}: {error}");
            assert!(!error.contains("[cooldown") && Cooldown::parse(&error).is_none(), "{id}: {error}");
        }

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let closed = format!("http://{}", listener.local_addr().unwrap());
        drop(listener);
        assert!(client.test_connection(&closed, "").await.error.unwrap().contains("no está disponible"));
        assert!(client.list_extensions("ftp://x", "", false).await.unwrap_err().contains("no es válida"));
    }
}
