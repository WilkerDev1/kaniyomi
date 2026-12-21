//! Authentication: per-user Bearer sessions + the legacy single server token.
//!
//! Sync routes resolve an [`AuthUser`] using the following credentials. The anime
//! bridge requires a per-user session (2).
//!  1. `Authorization: Bearer <KANIYOMI_SYNC_TOKEN>` (legacy single-token mode) →
//!     the built-in `legacy-default` user, so pre-multi-user clients keep working.
//!  2. `Authorization: Bearer <session token>` issued by `/api/auth/register|login`
//!     → that account (SyncYomi-style persistent per-user API key).
//!  3. `KANIYOMI_ALLOW_ANONYMOUS=true` and no valid token → `legacy-default`.
//!
//! Legacy token resolution order (unchanged):
//!  1. `KANIYOMI_SYNC_TOKEN` set → that token.
//!  2. `KANIYOMI_ALLOW_ANONYMOUS=true` → no legacy token, anonymous = legacy user.
//!  3. Otherwise a random token is generated once, persisted to `<data>/sync-token`
//!     (mode 0600) and printed in the logs.
//!
//! Session tokens are stored as SHA-256 digests, passwords as Argon2id PHC strings.

use std::path::Path;
use std::sync::{Arc, OnceLock};

use anyhow::{Context, Result};
use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;
use axum::extract::{Request, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use sha2::{Digest, Sha256};

use crate::db::{Db, LEGACY_USER_ID};

pub const TOKEN_FILE: &str = "sync-token";
pub const INVITE_FILE: &str = "invite-code";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthMode {
    Token(Arc<str>),
    Anonymous,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TokenSource {
    Env,
    File,
    Generated,
    None,
}

/// The authenticated caller, inserted into request extensions by [`require_user`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthUser {
    pub id: String,
    pub role: String,
}

impl AuthUser {
    pub fn legacy() -> Self {
        AuthUser { id: LEGACY_USER_ID.into(), role: "admin".into() }
    }
    pub fn is_admin(&self) -> bool {
        self.role == "admin"
    }
}

pub fn resolve(env_token: Option<String>, allow_anonymous: bool, data_dir: &Path) -> Result<(AuthMode, TokenSource)> {
    if let Some(t) = env_token.map(|t| t.trim().to_string()).filter(|t| !t.is_empty()) {
        return Ok((AuthMode::Token(t.into()), TokenSource::Env));
    }
    if allow_anonymous {
        return Ok((AuthMode::Anonymous, TokenSource::None));
    }
    let (token, source) = load_or_generate(&data_dir.join(TOKEN_FILE), generate_token)?;
    Ok((AuthMode::Token(token.into()), source))
}

/// `KANIYOMI_INVITE_CODE` if set, else `<data>/invite-code`, else a generated one (persisted).
pub fn resolve_invite_code(env_code: Option<String>, data_dir: &Path) -> Result<(String, TokenSource)> {
    if let Some(c) = env_code.map(|c| c.trim().to_string()).filter(|c| !c.is_empty()) {
        return Ok((c, TokenSource::Env));
    }
    load_or_generate(&data_dir.join(INVITE_FILE), || Ok(random_code(3)))
}

fn load_or_generate(path: &Path, generate: impl FnOnce() -> Result<String>) -> Result<(String, TokenSource)> {
    if let Ok(existing) = std::fs::read_to_string(path) {
        let t = existing.trim();
        if !t.is_empty() {
            return Ok((t.to_string(), TokenSource::File));
        }
    }
    let value = generate()?;
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).ok();
    }
    write_private(path, &value).with_context(|| format!("writing {}", path.display()))?;
    Ok((value, TokenSource::Generated))
}

fn random_bytes<const N: usize>() -> [u8; N] {
    let mut buf = [0u8; N];
    // getrandom only fails if the OS RNG is unavailable, which is unrecoverable.
    getrandom::fill(&mut buf).expect("OS random number generator unavailable");
    buf
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// 32 random bytes, hex encoded (64 chars).
pub fn generate_token() -> Result<String> {
    Ok(hex(&random_bytes::<32>()))
}

/// Opaque random id for DB rows (96 bits, hex).
pub fn new_id() -> String {
    hex(&random_bytes::<12>())
}

/// Human-friendly code: `groups` × 4 chars from an unambiguous alphabet, e.g. `7KQ2-M9XD`.
pub fn random_code(groups: usize) -> String {
    const ALPHABET: &[u8; 32] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";
    let bytes = random_bytes::<16>();
    let chars: Vec<char> = bytes.iter().take(groups * 4).map(|b| ALPHABET[(*b % 32) as usize] as char).collect();
    chars.chunks(4).map(|c| c.iter().collect::<String>()).collect::<Vec<_>>().join("-")
}

/// Canonical comparison form for codes: uppercase alphanumerics only (`7kq2 m9xd` == `7KQ2-M9XD`).
pub fn normalize_code(s: &str) -> String {
    s.chars().filter(|c| c.is_ascii_alphanumeric()).map(|c| c.to_ascii_uppercase()).collect()
}

/// Constant-time, case/hyphen-insensitive invite code check.
pub fn invite_matches(given: &str, expected: &str) -> bool {
    let (g, e) = (normalize_code(given), normalize_code(expected));
    !e.is_empty() && constant_time_eq(g.as_bytes(), e.as_bytes())
}

pub fn sha256_hex(s: &str) -> String {
    hex(&Sha256::digest(s.as_bytes()))
}

fn write_private(path: &Path, contents: &str) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::io::Write;
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
        f.write_all(contents.as_bytes())?;
        f.write_all(b"\n")
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, format!("{contents}\n"))
    }
}

/// Constant-time comparison for equal-length inputs (only the length can leak).
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

// ── Passwords ────────────────────────────────────────────────────────────────

/// Argon2id. Production uses the crate defaults (19 MiB, t=2, OWASP); tests use
/// minimal parameters so `cargo test` stays fast.
fn argon2() -> Argon2<'static> {
    #[cfg(test)]
    {
        let params = argon2::Params::new(64, 1, 1, None).expect("valid argon2 params");
        Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params)
    }
    #[cfg(not(test))]
    {
        Argon2::default()
    }
}

/// At most two concurrent hashes (~19 MiB each) so a login burst can't OOM a 128 MiB container.
static HASH_PERMITS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

pub fn hash_password_blocking(password: &str) -> Result<String> {
    let salt = SaltString::encode_b64(&random_bytes::<16>()).map_err(|e| anyhow::anyhow!("salt: {e}"))?;
    Ok(argon2()
        .hash_password(password.as_bytes(), &salt)
        .map_err(|e| anyhow::anyhow!("argon2: {e}"))?
        .to_string())
}

/// `false` for wrong passwords *and* unusable hashes (e.g. the empty hash of `legacy-default`).
pub fn verify_password_blocking(password: &str, phc: &str) -> bool {
    PasswordHash::new(phc).is_ok_and(|h| argon2().verify_password(password.as_bytes(), &h).is_ok())
}

pub async fn hash_password(password: String) -> Result<String> {
    let _permit = HASH_PERMITS.acquire().await?;
    tokio::task::spawn_blocking(move || hash_password_blocking(&password)).await?
}

/// Verifies against `phc`, or against a dummy hash when the user doesn't exist so
/// response timing doesn't reveal which usernames are registered.
pub async fn verify_password(password: String, phc: Option<String>) -> Result<bool> {
    static DUMMY: OnceLock<String> = OnceLock::new();
    let _permit = HASH_PERMITS.acquire().await?;
    tokio::task::spawn_blocking(move || match phc {
        Some(h) => verify_password_blocking(&password, &h),
        None => {
            let dummy = DUMMY.get_or_init(|| hash_password_blocking("kaniyomi-dummy-password").unwrap_or_default());
            let _ = verify_password_blocking(&password, dummy);
            false
        }
    })
    .await
    .map_err(Into::into)
}

// ── Middleware ───────────────────────────────────────────────────────────────

pub struct Authenticator {
    pub mode: AuthMode,
    pub db: Arc<Db>,
}

/// Extracts the token from `Authorization: Bearer <token>`.
pub fn bearer(headers: &HeaderMap) -> Option<&str> {
    let v = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let (scheme, rest) = v.split_once(' ')?;
    scheme.eq_ignore_ascii_case("bearer").then(|| rest.trim())
}

impl Authenticator {
    async fn resolve_session(&self, token: &str) -> Option<AuthUser> {
        if token.is_empty() || token.len() > 512 {
            return None;
        }
        let db = self.db.clone();
        let digest = sha256_hex(token);
        match tokio::task::spawn_blocking(move || db.with_conn(|c| crate::social::session_user(c, &digest))).await {
            Ok(Ok(user)) => return user,
            Ok(Err(e)) => tracing::error!(error = %format!("{e:#}"), "session lookup failed"),
            Err(e) => tracing::error!(error = %e, "session lookup task failed"),
        }
        None
    }

    pub async fn resolve(&self, token: Option<&str>) -> Option<AuthUser> {
        if let Some(t) = token.filter(|t| !t.is_empty() && t.len() <= 512) {
            if let AuthMode::Token(expected) = &self.mode {
                if constant_time_eq(t.as_bytes(), expected.as_bytes()) {
                    return Some(AuthUser::legacy());
                }
            }
            if let Some(user) = self.resolve_session(t).await {
                return Some(user);
            }
        }
        (self.mode == AuthMode::Anonymous).then(AuthUser::legacy)
    }
}

/// axum middleware: `route_layer(from_fn_with_state(Arc<Authenticator>, require_user))`.
pub async fn require_user(State(auth): State<Arc<Authenticator>>, req: Request, next: Next) -> Response {
    let user = auth.resolve(bearer(req.headers())).await;
    authorize(req, next, user, "Missing or invalid 'Authorization: Bearer <token>' header (session token or KANIYOMI_SYNC_TOKEN)").await
}

/// Requires a registered account's session regardless of the server's sync auth mode.
pub async fn require_session(State(auth): State<Arc<Authenticator>>, req: Request, next: Next) -> Response {
    let user = match bearer(req.headers()) {
        Some(token) => auth.resolve_session(token).await,
        None => None,
    };
    authorize(req, next, user, "Missing or invalid 'Authorization: Bearer <token>' header (session token required)").await
}

async fn authorize(mut req: Request, next: Next, user: Option<AuthUser>, message: &str) -> Response {
    if let Some(user) = user {
        req.extensions_mut().insert(user);
        return next.run(req).await;
    }
    (
        StatusCode::UNAUTHORIZED,
        [(header::WWW_AUTHENTICATE, "Bearer realm=\"kaniyomi-sync\"")],
        Json(serde_json::json!({
            "ok": false,
            "error": "unauthorized",
            "message": message
        })),
    )
        .into_response()
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::body::Body;
    use axum::routing::get;
    use axum::{Extension, Router};
    use tower::ServiceExt;

    fn app(mode: AuthMode, db: Arc<Db>) -> Router {
        Router::new()
            .route("/secret", get(|Extension(u): Extension<AuthUser>| async move { u.id }))
            .route_layer(axum::middleware::from_fn_with_state(Arc::new(Authenticator { mode, db }), require_user))
    }

    async fn call(app: Router, auth: Option<&str>) -> (StatusCode, String) {
        let mut b = Request::builder().uri("/secret");
        if let Some(a) = auth {
            b = b.header(header::AUTHORIZATION, a);
        }
        let resp = app.oneshot(b.body(Body::empty()).unwrap()).await.unwrap();
        let st = resp.status();
        let body = http_body_util::BodyExt::collect(resp.into_body()).await.unwrap().to_bytes();
        (st, String::from_utf8_lossy(&body).into_owned())
    }

    #[tokio::test]
    async fn middleware_requires_valid_bearer_and_maps_legacy_token() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let m = AuthMode::Token("s3cret-token".into());
        let a = || app(m.clone(), db.clone());
        assert_eq!(call(a(), None).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(call(a(), Some("Bearer nope")).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(call(a(), Some("Basic s3cret-token")).await.0, StatusCode::UNAUTHORIZED);
        assert_eq!(call(a(), Some("Bearer s3cret-token")).await, (StatusCode::OK, LEGACY_USER_ID.into()));
        assert_eq!(call(a(), Some("bearer   s3cret-token ")).await.0, StatusCode::OK);
    }

    #[tokio::test]
    async fn session_tokens_resolve_to_their_user() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        let token = generate_token().unwrap();
        let id = db
            .with_conn(|c| {
                let id = crate::social::create_user(c, "alice", "Alice", "x", false, 1)?;
                crate::social::create_session(c, &id, &sha256_hex(&token), "test", 1)?;
                Ok(id)
            })
            .unwrap();
        let (st, body) = call(app(AuthMode::Token("legacy".into()), db.clone()), Some(&format!("Bearer {token}"))).await;
        assert_eq!((st, body), (StatusCode::OK, id));
        // Anonymous mode still prefers a valid session over the legacy user.
        let (_, body) = call(app(AuthMode::Anonymous, db.clone()), Some(&format!("Bearer {token}"))).await;
        assert_ne!(body, LEGACY_USER_ID);
    }

    #[tokio::test]
    async fn anonymous_mode_is_open_as_legacy_user() {
        let db = Arc::new(Db::open_in_memory().unwrap());
        assert_eq!(call(app(AuthMode::Anonymous, db), None).await, (StatusCode::OK, LEGACY_USER_ID.into()));
    }

    #[test]
    fn constant_time_eq_works() {
        assert!(constant_time_eq(b"abc", b"abc"));
        assert!(!constant_time_eq(b"abc", b"abd"));
        assert!(!constant_time_eq(b"abc", b"abcd"));
        assert!(!constant_time_eq(b"", b"a"));
        assert!(constant_time_eq(b"", b""));
    }

    #[test]
    fn passwords_hash_and_verify() {
        let h = hash_password_blocking("hunter22").unwrap();
        assert!(h.starts_with("$argon2id$"));
        assert!(verify_password_blocking("hunter22", &h));
        assert!(!verify_password_blocking("hunter23", &h));
        assert!(!verify_password_blocking("hunter22", ""), "empty hash never verifies");
        assert_ne!(h, hash_password_blocking("hunter22").unwrap(), "salted");
    }

    #[test]
    fn codes_are_readable_and_normalize() {
        let c = random_code(3);
        assert_eq!(c.len(), 14);
        assert_eq!(c.matches('-').count(), 2);
        assert!(invite_matches(&c.to_lowercase().replace('-', " "), &c));
        assert!(!invite_matches("", &c));
        assert!(!invite_matches("anything", ""));
        assert_eq!(new_id().len(), 24);
    }

    #[test]
    fn resolve_order_env_anonymous_file_generated() {
        let dir = tempfile::tempdir().unwrap();
        // Env wins even if anonymous is requested.
        let (m, s) = resolve(Some(" tok ".into()), true, dir.path()).unwrap();
        assert_eq!((m, s), (AuthMode::Token("tok".into()), TokenSource::Env));
        // Explicit anonymous.
        let (m, _) = resolve(None, true, dir.path()).unwrap();
        assert_eq!(m, AuthMode::Anonymous);
        // Default: generate + persist, then reuse.
        let (m1, s1) = resolve(Some("".into()), false, dir.path()).unwrap();
        assert_eq!(s1, TokenSource::Generated);
        let AuthMode::Token(t1) = &m1 else { panic!() };
        assert_eq!(t1.len(), 64);
        let (m2, s2) = resolve(None, false, dir.path()).unwrap();
        assert_eq!(s2, TokenSource::File);
        assert_eq!(m1, m2);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.path().join(TOKEN_FILE)).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn invite_code_env_file_generated() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(resolve_invite_code(Some(" club ".into()), dir.path()).unwrap(), ("club".into(), TokenSource::Env));
        let (c1, s1) = resolve_invite_code(None, dir.path()).unwrap();
        assert_eq!(s1, TokenSource::Generated);
        let (c2, s2) = resolve_invite_code(Some("  ".into()), dir.path()).unwrap();
        assert_eq!((c2, s2), (c1, TokenSource::File));
    }
}
