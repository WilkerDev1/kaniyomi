//! Privacy and grouping for diagnostic entries. Mirrored by `src/lib/diagnostics.ts`: both sides
//! must redact, classify and fingerprint the same way, and `tests/diagnostics.test.mts` checks the
//! same vectors as the tests below.
//!
//! Privacy is by allow-list: a context key that is not in [`CONTEXT_KEYS`] is dropped. Free text
//! (messages, error chains, stacks) goes through [`redact_text`], URLs through [`redact_url`].

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

/// Longest string field, in bytes.
pub const MAX_STR: usize = 2048;
/// Longest string inside `context`.
pub const MAX_CONTEXT_STR: usize = 512;
/// Most keys in `context`, `stats` included.
pub const MAX_CONTEXT_KEYS: usize = 32;
/// Serialized `context`, at most.
pub const MAX_CONTEXT_BYTES: usize = 8 * 1024;
/// Error chains and stacks.
pub const MAX_STACK: usize = 4096;
pub const MAX_CHAIN: usize = 8;

/// Context keys that are kept (OpenTelemetry-style names where one exists). Everything else is
/// dropped: a new key has to be added here, on purpose, and in `CONTEXT_KEYS` of diagnostics.ts.
pub const CONTEXT_KEYS: &[&str] = &[
    "source.id",
    "source.name",
    "source.lang",
    "extension.name",
    "extension.pkg",
    "extension.version",
    "extension.type",
    "media.id",
    "media.title",
    "media.type",
    "item.url",
    "item.name",
    "url.full",
    "url.host",
    "http.method",
    "http.status_code",
    "attempt",
    "duration_ms",
    "code.function",
    "count",
    "total",
    "reason",
    "step",
    "op",
    "outcome",
    "category",
    "screen",
    "file.name",
    "backup.format",
    "intervention.kind",
    "stats",
    "samples",
];

/// Keys of a `samples` item.
const SAMPLE_KEYS: &[&str] = &["media.id", "media.title", "source.id", "item.url", "reason"];
pub const MAX_SAMPLES: usize = 10;
const MAX_STATS: usize = 64;

/// Keys whose value is a URL.
fn is_url_key(key: &str) -> bool {
    matches!(key, "item.url" | "url.full")
}

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("valid diagnostics regex"))
}

/// Query or fragment parameter names that carry credentials: token, key, auth, sig, session…
pub fn is_sensitive_param(name: &str) -> bool {
    static R: OnceLock<Regex> = OnceLock::new();
    re(
        &R,
        r"(?i)token|key|auth|sig|session|secret|passw|pwd|cookie|jwt|credential|bearer|^code$|_code$|^sid$|^state$|^hash$|ticket|nonce|otp",
    )
    .is_match(name)
}

/// Cuts at a char boundary and marks the cut.
pub fn truncate(s: &str, max: usize) -> String {
    if s.len() <= max {
        return s.to_owned();
    }
    let mut end = max.saturating_sub(3);
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &s[..end])
}

fn clean_pairs(raw: &str) -> String {
    raw.split('&')
        .filter(|pair| !pair.is_empty())
        .filter(|pair| {
            let name = pair.split('=').next().unwrap_or_default();
            let name = urlencoding_decode(name);
            !is_sensitive_param(&name)
        })
        .collect::<Vec<_>>()
        .join("&")
}

fn urlencoding_decode(s: &str) -> String {
    url::form_urlencoded::parse(s.as_bytes())
        .next()
        .map(|(k, _)| k.into_owned())
        .unwrap_or_else(|| s.to_owned())
}

/// Scheme, host, port and path stay; user-info and sensitive query or fragment parameters go.
/// Something that does not parse as a URL is treated as text.
pub fn redact_url(raw: &str) -> String {
    let trimmed = raw.trim();
    let Ok(mut url) = url::Url::parse(trimmed) else {
        return redact_text(trimmed);
    };
    if url.cannot_be_a_base() {
        // data:, blob:, mailto: — nothing useful and possibly personal.
        return format!("{}:…", url.scheme());
    }
    let _ = url.set_username("");
    let _ = url.set_password(None);
    if let Some(query) = url.query().map(clean_pairs) {
        url.set_query((!query.is_empty()).then_some(query.as_str()));
    }
    // OAuth implicit flows put the token in the fragment (`#access_token=…`).
    if let Some(fragment) = url.fragment().filter(|f| f.contains('=')).map(clean_pairs) {
        url.set_fragment((!fragment.is_empty()).then_some(fragment.as_str()));
    }
    truncate(url.as_str(), MAX_STR)
}

/// Host of a URL, without `www.`; `None` when it is not one.
pub fn host_of(raw: &str) -> Option<String> {
    let url = url::Url::parse(raw.trim()).ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    Some(host.strip_prefix("www.").map(str::to_owned).unwrap_or(host))
}

/// Free text: URLs are redacted, credentials after a sensitive name, bearer tokens, JWTs, cookie
/// and authorization headers and e-mail addresses are masked, and the result is capped.
pub fn redact_text(raw: &str) -> String {
    static URLS: OnceLock<Regex> = OnceLock::new();
    static HEADER: OnceLock<Regex> = OnceLock::new();
    static BEARER: OnceLock<Regex> = OnceLock::new();
    static PAIR: OnceLock<Regex> = OnceLock::new();
    static JWT: OnceLock<Regex> = OnceLock::new();
    static EMAIL: OnceLock<Regex> = OnceLock::new();
    // Bounded first: a megabyte-long message must not cost a megabyte of regex work.
    let text = truncate(raw, MAX_STR * 4);
    let text = re(&URLS, r#"(?i)\b(?:https?|wss?)://[^\s"'<>\\]+"#).replace_all(&text, |c: &regex::Captures| redact_url(&c[0]));
    let text = re(&HEADER, r"(?im)\b(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token)\b(\s*[:=]\s*)[^\r\n]*")
        .replace_all(&text, "$1$2***");
    let text = re(&BEARER, r"(?i)\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=-]{8,}").replace_all(&text, "$1 ***");
    let text = re(
        &PAIR,
        r#"(?i)\b((?:[\w.-]*(?:token|secret|passw(?:or)?d|pwd|api[_-]?key|apikey|session_?id|cookie|jwt)|sid|auth|code|pin|key|session)["']?\s*[:=]\s*["']?)([^\s"'&,;}\]]+)"#,
    )
    .replace_all(&text, |c: &regex::Captures| {
        // «status code: 503» is a cause, not an OAuth code.
        let short = c[2].len() <= 3 && c[2].bytes().all(|b| b.is_ascii_digit());
        let status = short && c[1].to_ascii_lowercase().starts_with("code");
        format!("{}{}", &c[1], if status { &c[2] } else { "***" })
    });
    let text = re(&JWT, r"\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*").replace_all(&text, "***");
    let text = re(&EMAIL, r"\b[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+\.)+[A-Za-z]{2,}\b").replace_all(&text, "<email>");
    truncate(&text, MAX_STR)
}

fn clean_value(key: &str, value: &Value) -> Option<Value> {
    match value {
        Value::Null => None,
        Value::Bool(_) => Some(value.clone()),
        Value::Number(n) => n.as_f64().filter(|f| f.is_finite()).map(|_| value.clone()),
        Value::String(s) => {
            let s = if is_url_key(key) { redact_url(s) } else { redact_text(s) };
            Some(Value::String(truncate(&s, MAX_CONTEXT_STR)))
        }
        _ => None,
    }
}

/// Inside `stats`: failures of each source.
const BY_SOURCE: &str = "bySource";

fn clean_stats(value: &Value) -> Option<Value> {
    let Value::Object(map) = value else { return None };
    let mut out: Map<String, Value> = map
        .iter()
        .filter(|(k, _)| k.as_str() != BY_SOURCE && k.len() <= 48 && k.chars().all(|c| c.is_ascii_alphanumeric() || "_.-:".contains(c)))
        .filter(|(k, _)| !is_sensitive_param(k))
        .filter_map(|(k, v)| match v {
            Value::Number(_) | Value::Bool(_) => Some((k.clone(), v.clone())),
            Value::String(s) => Some((k.clone(), Value::String(truncate(&redact_text(s), 120)))),
            Value::Object(_) => clean_stats(v).map(|v| (k.clone(), v)),
            _ => None,
        })
        .take(MAX_STATS)
        .collect();
    // Source ids are the keys here (one may well contain «key»); only their counts are kept.
    if let Some(Value::Object(sources)) = map.get(BY_SOURCE) {
        let counts: Map<String, Value> = sources
            .iter()
            .filter(|(_, v)| v.is_number())
            .map(|(k, v)| (truncate(&redact_text(k), 96), v.clone()))
            .take(MAX_STATS)
            .collect();
        if !counts.is_empty() {
            out.insert(BY_SOURCE.into(), Value::Object(counts));
        }
    }
    (!out.is_empty()).then_some(Value::Object(out))
}

fn clean_samples(value: &Value) -> Option<Value> {
    let Value::Array(items) = value else { return None };
    let out: Vec<Value> = items
        .iter()
        .filter_map(|item| {
            let Value::Object(map) = item else { return None };
            let kept: Map<String, Value> = SAMPLE_KEYS
                .iter()
                .filter_map(|k| map.get(*k).and_then(|v| clean_value(k, v)).map(|v| ((*k).to_owned(), v)))
                .collect();
            (!kept.is_empty()).then_some(Value::Object(kept))
        })
        .take(MAX_SAMPLES)
        .collect();
    (!out.is_empty()).then_some(Value::Array(out))
}

/// Keeps the allow-listed keys of a context, redacted and capped. Never fails.
pub fn sanitize_context(raw: &Map<String, Value>) -> Map<String, Value> {
    let mut out = Map::new();
    for key in CONTEXT_KEYS {
        if out.len() >= MAX_CONTEXT_KEYS {
            break;
        }
        let Some(value) = raw.get(*key) else { continue };
        let cleaned = match *key {
            "stats" => clean_stats(value),
            "samples" => clean_samples(value),
            _ => clean_value(key, value),
        };
        if let Some(v) = cleaned {
            out.insert((*key).to_owned(), v);
        }
    }
    // The size cap drops the bulky parts first.
    for bulky in ["samples", "stats"] {
        if serde_json::to_string(&out).map_or(0, |s| s.len()) <= MAX_CONTEXT_BYTES {
            break;
        }
        out.remove(bulky);
    }
    out
}

// ---------------------------------------------------------------------------------------------
// Grouping

/// Message with what changes between occurrences (URLs, ids, numbers, quoted titles) replaced.
pub fn normalize_message(message: &str) -> String {
    static URLS: OnceLock<Regex> = OnceLock::new();
    static QUOTED: OnceLock<Regex> = OnceLock::new();
    static UUID: OnceLock<Regex> = OnceLock::new();
    static HEX: OnceLock<Regex> = OnceLock::new();
    static NUMS: OnceLock<Regex> = OnceLock::new();
    static SPACE: OnceLock<Regex> = OnceLock::new();
    // Counted in chars, like the renderer.
    let s: String = message.chars().take(1024).collect::<String>().to_lowercase();
    let s = re(&URLS, r#"(?:https?|wss?)://[^\s"'<>]+"#).replace_all(&s, "<url>");
    let s = re(&QUOTED, r#"«[^»]*»|"[^"]*"|“[^”]*”"#).replace_all(&s, "<q>");
    let s = re(&UUID, r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}").replace_all(&s, "<id>");
    let s = re(&HEX, r"[0-9a-f]{8,}").replace_all(&s, |c: &regex::Captures| {
        if c[0].bytes().any(|b| b.is_ascii_digit()) {
            "<id>".to_owned()
        } else {
            c[0].to_owned()
        }
    });
    let s = re(&NUMS, r"[0-9]+").replace_all(&s, "<n>");
    let s = re(&SPACE, r"[ \t\r\n]+").replace_all(&s, " ");
    s.trim().chars().take(200).collect()
}

/// FNV-1a 64: the same in TS, so both sides group alike.
pub fn fnv1a64(text: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

/// Stable id of «the same problem»: area + event + error kind + normalized message + source.
pub fn fingerprint(area: &str, event: &str, kind: &str, message: &str, source_id: &str) -> String {
    let key = format!("{area}|{event}|{kind}|{}|{source_id}", normalize_message(message));
    format!("{:016x}", fnv1a64(&key))
}

/// Stable error codes. The order of the checks matters and is the same in diagnostics.ts.
pub fn classify_error(message: &str, status: Option<u16>) -> &'static str {
    static HTTP: OnceLock<Regex> = OnceLock::new();
    let lower = message.to_lowercase();
    let has = |words: &[&str]| words.iter().any(|w| lower.contains(w));
    let status = status.or_else(|| {
        re(&HTTP, r"(?i)\b(?:http(?:/\d(?:\.\d)?)?(?:\s+(?:error|status))?|status(?:\s+code)?)[\s:=]*(\d{3})\b")
            .captures(message)
            .and_then(|c| c[1].parse().ok())
    });
    if has(&["[cooldown"]) {
        return "host.cooldown";
    }
    if has(&["aborterror", "aborted", "cancelled", "canceled", "cancelad"]) {
        return "cancelled";
    }
    let cloudflare = has(&["cloudflare", "cf-ray", "just a moment", "captcha", "ddos-guard", "challenge"]);
    if cloudflare && matches!(status, None | Some(403) | Some(503)) {
        return "http.cloudflare";
    }
    if status == Some(429) || has(&["too many requests", "rate limit", "rate-limit", "demasiadas peticiones"]) {
        return "http.rate_limited";
    }
    match status {
        Some(400..=499) => return "http.4xx",
        Some(500..=599) => return "http.5xx",
        _ => {}
    }
    if has(&["timed out", "timeout", "time out", "tardó demasiado", "no respondió", "a tiempo", "deadline"]) {
        return "network.timeout";
    }
    if has(&["dns", "enotfound", "eai_again", "failed to lookup", "unable to resolve", "name or service not known", "no se pudo encontrar el sitio"]) {
        return "network.dns";
    }
    if has(&["err_internet_disconnected", "sin conexión", "network is unreachable", "enetunreach", "offline"]) {
        return "network.offline";
    }
    if has(&["certificate", "tls", "ssl", "handshake"]) {
        return "network.tls";
    }
    if has(&[
        "connection refused",
        "connection reset",
        "connection closed",
        "econn",
        "unable to connect",
        "error sending request",
        "network error",
        "networkerror",
        "fetch failed",
        "failed to fetch",
        "load failed",
        "no se pudo conectar",
    ]) {
        return "network.connection";
    }
    if has(&["invalid backup", "not an aniyomi", "unreadable", "truncated", "malformed varint"]) {
        return "backup.malformed";
    }
    if has(&["unknown source", "source not found", "no such source", "fuente desconocida", "extension not found", "extensión no instalada", "not installed"]) {
        return "extension.missing";
    }
    if has(&["incompatible", "unsupported extension", "unsupported lib", "not compatible", "minsdk"]) {
        return "extension.incompatible";
    }
    if has(&["ext-host", "extension host", "process exited", "panicked", "is not a function", "referenceerror", "typeerror", "undefined is not", "cannot read prop"]) {
        return "extension.crash";
    }
    if has(&["json", "unexpected token", "expected value", "invalid type", "missing field", "serde"]) {
        return "parse.json";
    }
    if has(&["selector", "html", "parse", "no se encontr"]) {
        return "parse.html";
    }
    if has(&["constraint", "unique", "foreign key"]) {
        return "db.constraint";
    }
    if has(&["sqlite", "database is locked", "database"]) {
        return "db.error";
    }
    if has(&["permission denied", "eacces", "eperm", "access is denied", "read-only file system", "operation not permitted"]) {
        return "io.permission";
    }
    if has(&["no space left", "enospc", "disk full"]) {
        return "io.disk_full";
    }
    if has(&["no such file", "enoent", "not found"]) {
        return "io.not_found";
    }
    "unknown"
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn urls_keep_scheme_host_and_path_only() {
        assert_eq!(
            redact_url("https://user:pass@api.example.com/v1/manga/42?page=2&token=abc&api_key=k&sig=s#access_token=x&tab=1"),
            "https://api.example.com/v1/manga/42?page=2#tab=1"
        );
        assert_eq!(redact_url("https://ex.com/a?SessionId=1&X-Amz-Signature=2"), "https://ex.com/a");
        assert_eq!(redact_url("https://mangaplus.shueisha.co.jp/#/titles/1"), "https://mangaplus.shueisha.co.jp/#/titles/1");
        assert_eq!(redact_url("data:image/png;base64,AAAA"), "data:…");
    }

    #[test]
    fn text_masks_credentials_headers_tokens_and_emails() {
        let text = redact_text(
            "GET https://a.com/x?auth=1&q=one failed. Authorization: Bearer abcdefghijkl\nCookie: sid=1; cf=2\n\
             password=hunter2 refresh_token: \"zzz\" user me@mail.com jwt eyJhbGciOi.eyJzdWIiOi.sig123",
        );
        assert!(text.contains("https://a.com/x?q=one"), "{text}");
        for leak in ["auth=1", "abcdefghijkl", "sid=1", "hunter2", "zzz", "me@mail.com", "eyJhbGciOi"] {
            assert!(!text.contains(leak), "{leak} leaked: {text}");
        }
        assert!(text.contains("<email>"));
        assert_eq!(redact_text("status code: 503, code=4f9a1b, pin: 123"), "status code: 503, code=***, pin: ***");
    }

    #[test]
    fn strings_and_contexts_are_capped_and_allow_listed() {
        let long = "x".repeat(10_000);
        assert!(redact_text(&long).len() <= MAX_STR + 3);
        let raw = json!({
            "source.id": "mangadex-es",
            "item.url": "https://a.com/c/1?token=t",
            "password": "p",
            "headers": {"Cookie": "c"},
            "media.title": long,
            "http.status_code": 503,
            "stats": {"ok": 1, "failed": 2, "apiKey": 3, "bySource": {"demo.monkeytoon": 4, "x": "secret"}},
            "samples": [{"media.id": "m", "secret": "s"}],
        });
        let ctx = sanitize_context(raw.as_object().unwrap());
        assert_eq!(ctx["item.url"], "https://a.com/c/1");
        assert!(!ctx.contains_key("password") && !ctx.contains_key("headers"));
        assert!(ctx["media.title"].as_str().unwrap().len() <= MAX_CONTEXT_STR + 3);
        assert_eq!(ctx["stats"], json!({"ok": 1, "failed": 2, "bySource": {"demo.monkeytoon": 4}}));
        assert_eq!(ctx["samples"], json!([{"media.id": "m"}]));
    }

    #[test]
    fn fingerprints_ignore_what_changes_between_occurrences() {
        let a = fingerprint("source", "source.details_failed", "http.5xx", "HTTP 503 for https://a.com/manga/1 «One Piece»", "s");
        let b = fingerprint("source", "source.details_failed", "http.5xx", "HTTP 502 for https://a.com/manga/2 «Naruto»", "s");
        let c = fingerprint("source", "source.details_failed", "http.5xx", "HTTP 503 for https://a.com/manga/1", "other");
        assert_eq!(a, b);
        assert_ne!(a, c);
        // The renderer must group the same way: same literal in tests/diagnostics.test.mts.
        assert_eq!(normalize_message("Chapter 12 of «One Piece» at https://a.com/x failed: 0badc0ffee12 9f8e7d6c-1a2b-3c4d-5e6f-7a8b9c0d1e2f"), "chapter <n> of <q> at <url> failed: <id> <id>");
        assert_eq!(a, "dd86a963bed46bec");
        assert_eq!(fnv1a64(""), 0xcbf2_9ce4_8422_2325);
        assert_eq!(fnv1a64("a"), 0xaf63_dc4c_8601_ec8c);
    }

    /// Same vectors as `CLASSIFY_VECTORS` in tests/diagnostics.test.mts.
    #[test]
    fn errors_get_stable_kinds() {
        for (message, status, kind) in [
            ("[cooldown host=a.com until=1 reason=rate_limited] wait", None, "host.cooldown"),
            ("AbortError: The operation was aborted", None, "cancelled"),
            ("HTTP 403: Just a moment... cloudflare", None, "http.cloudflare"),
            ("Too many requests", None, "http.rate_limited"),
            ("HTTP 404 Not Found", None, "http.4xx"),
            ("upstream failed", Some(502), "http.5xx"),
            ("operation timed out", None, "network.timeout"),
            ("dns error: failed to lookup address", None, "network.dns"),
            ("error sending request for url", None, "network.connection"),
            ("invalid certificate", None, "network.tls"),
            ("Invalid backup file: it is empty", None, "backup.malformed"),
            ("Unknown source backup:123", None, "extension.missing"),
            ("TypeError: x is not a function", None, "extension.crash"),
            ("Unexpected token < in JSON at position 0", None, "parse.json"),
            ("UNIQUE constraint failed: library.media_id", None, "db.constraint"),
            ("Permission denied (os error 13)", None, "io.permission"),
            ("something odd", None, "unknown"),
        ] {
            assert_eq!(classify_error(message, status), kind, "{message}");
        }
    }
}
