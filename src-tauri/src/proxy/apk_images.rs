//! Android APK images are downloaded by the extension and streamed from the Rust image cache.
use super::*;
use axum::extract::{Extension, Query};
use axum::response::Redirect;
use kaniyomi_android_installer::AndroidInstallerExt;
use tauri::Manager;

pub(crate) struct ApkImages {
    token: String,
    app: tauri::AppHandle,
    // Coalesce preloads and visible requests for the same page without retaining individual keys.
    cache_locks: [tokio::sync::Mutex<()>; 64],
}

impl ApkImages {
    pub(crate) fn new(app: tauri::AppHandle) -> std::io::Result<Arc<Self>> {
        let mut bytes = [0; 32];
        getrandom::fill(&mut bytes).map_err(|err| std::io::Error::other(err.to_string()))?;
        Ok(Arc::new(Self {
            token: base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes),
            app,
            cache_locks: std::array::from_fn(|_| tokio::sync::Mutex::new(())),
        }))
    }

    pub(crate) fn routes(self: &Arc<Self>) -> Router {
        Router::new()
            .route("/apk-image", get(serve))
            .layer(Extension(Arc::clone(self)))
    }

    pub(crate) fn token(&self) -> &str {
        &self.token
    }

    pub(crate) fn page_url(&self, base: &str, source_id: &str, key: &str) -> String {
        let query = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("token", &self.token)
            .append_pair("source", source_id)
            .append_pair("kind", "page")
            .append_pair("key", key)
            .finish();
        format!("{base}/apk-image?{query}")
    }
}

#[derive(Deserialize)]
struct ImageQuery {
    token: String,
    source: String,
    kind: String,
    key: String,
    #[serde(default)]
    headers: String,
    #[serde(default)]
    v: String,
}

async fn serve(
    Extension(images): Extension<Arc<ApkImages>>,
    method: Method,
    Query(q): Query<ImageQuery>,
    req_headers: HeaderMap,
) -> Response {
    let forbidden = || json_error(StatusCode::FORBIDDEN, "APK image access denied");
    let Some(st) = images.app.try_state::<crate::AppState>() else {
        return forbidden();
    };
    if !apk_image_access(&req_headers, &st.proxy_base_url, &q.token, &images.token)
        || !crate::is_apk_source_id(&q.source)
        || st
            .db
            .get_extension_states()
            .map_or(true, |states| states.get(&q.source) == Some(&false))
    {
        return forbidden();
    }

    match q.kind.as_str() {
        "page" if q.key.len() == 64 && q.key.bytes().all(|b| b.is_ascii_hexdigit()) => {}
        "cover" if q.key.starts_with("https://") || q.key.starts_with("http://") => {}
        _ => return json_error(StatusCode::BAD_REQUEST, "Invalid APK image reference"),
    }

    let digest = Sha256::digest(
        serde_json::to_vec(&(&q.kind, &q.source, &q.key)).expect("serializable image key"),
    );
    let dir = st.data_dir.join("cache");
    let path = dir.join(format!("apk-{digest:x}.cache"));
    let _lock = images.cache_locks[usize::from(digest[0]) % images.cache_locks.len()]
        .lock()
        .await;
    if let Some(hit) = cached_image(&path, &method).await {
        return private_image(hit);
    }

    let failed = |step: &str, error: &str| apk_image_failed(&q.source, &q.kind, &q.key, step, error);
    if let Err(err) = tokio::fs::create_dir_all(&dir).await {
        failed("cache", &err.to_string());
        return json_error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not open the APK image cache",
        );
    }
    let temp = match tempfile::Builder::new().prefix("apk-image-").suffix(".part").tempfile_in(&dir) {
        Ok(temp) => temp,
        Err(err) => {
            failed("cache", &err.to_string());
            return json_error(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Could not stage the APK image",
            );
        }
    };
    let Some(file_name) = temp.path().file_name().and_then(|name| name.to_str()) else {
        return json_error(StatusCode::INTERNAL_SERVER_ERROR, "Invalid APK image stage name");
    };
    match images
        .app
        .android_installer()
        .write_apk_image(&q.source, &q.kind, &q.key, file_name)
        .await
    {
        Ok(true) => {}
        Ok(false) if q.kind == "cover" => {
            // Older library/backup rows may predate the host's cover registry.
            let headers = encode_headers(&decode_headers(Some(&q.headers)));
            let target = format!(
                "{}&v={}",
                build_proxy_url(&st.proxy_base_url, "image", &q.key, &headers),
                urlencode(&q.v)
            );
            return Redirect::temporary(&target).into_response();
        }
        Ok(false) => {
            failed("lookup", "APK image is no longer registered");
            return json_error(StatusCode::NOT_FOUND, "APK image is no longer registered");
        }
        Err(err) => {
            failed("download", &err.to_string());
            if let Some(cooldown) = Cooldown::parse(&err.to_string()) {
                return Reply::cooldown(&cooldown).into_response();
            }
            return json_error(
                StatusCode::BAD_GATEWAY,
                "The APK source could not load the image",
            );
        }
    }
    let Some(mut response) = cached_image(temp.path(), &method).await else {
        failed("read", "The APK source returned an invalid image");
        return json_error(
            StatusCode::BAD_GATEWAY,
            "The APK source returned an invalid image",
        );
    };
    response.headers_mut().remove("x-kaniyomi-cache");
    // Open the stream before publishing. If cache clearing removed the temporary directory entry
    // concurrently, the already opened Android/Linux fd can still serve this request.
    if let Err(err) = temp.persist(&path) {
        log::debug!("[apk image] Could not publish cache entry: {}", err.error);
    }
    private_image(response)
}

fn private_image(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.remove(header::ACCESS_CONTROL_ALLOW_ORIGIN);
    headers.insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("private, max-age=604800, immutable"),
    );
    headers.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("sandbox; default-src 'none'"),
    );
    headers.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    response
}
