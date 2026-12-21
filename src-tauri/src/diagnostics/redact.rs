//! Privacy and grouping for diagnostic entries. Mirrored by `src/lib/diagnostics.ts`: both sides
//! must redact, classify and fingerprint the same way, and both check the vectors of
//! `tests/diagnostics-vectors.json`.
//!
//! Privacy is by allow-list: a context key that is not in [`CONTEXT_KEYS`] is dropped. Free text
//! (messages, error chains, stacks) goes through [`redact_text`], URLs through [`redact_url`];
//! [`super::mask`] does the searching.

use std::sync::OnceLock;

use regex::Regex;
use serde_json::{Map, Value};

use super::mask;
pub use super::mask::{is_sensitive_name, is_sensitive_param};

/// Longest string field, in characters.
pub const MAX_STR: usize = 2048;
/// Longest string inside `context`.
pub const MAX_CONTEXT_STR: usize = 512;
/// Longest string inside a sample.
const MAX_SAMPLE_STR: usize = 200;
/// Most keys in `context`, `stats` included.
pub const MAX_CONTEXT_KEYS: usize = 32;
/// Serialized `context`, at most.
pub const MAX_CONTEXT_BYTES: usize = 8 * 1024;
/// Stacks.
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
    "index",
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
const SAMPLE_KEYS: &[&str] = &["media.id", "media.title", "source.id", "item.name", "item.url", "index", "step", "reason"];
pub const MAX_SAMPLES: usize = 10;
/// A restore has to name every title it left out.
pub const MAX_RESTORE_SAMPLES: usize = 100;

/// Samples an entry of this area gathers; [`MAX_CONTEXT_BYTES`] can stop it before.
pub fn max_samples(area: &str) -> usize {
    if area == "restore" { MAX_RESTORE_SAMPLES } else { MAX_SAMPLES }
}
const MAX_STATS: usize = 64;

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("valid diagnostics regex"))
}

/// At most `max` characters, the mark of the cut included. Counted in characters, like the renderer.
pub fn truncate(s: &str, max: usize) -> String {
    if s.len() <= max || s.chars().count() <= max {
        return s.to_owned();
    }
    let mut out: String = s.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

/// Scheme, host, port and path stay. User-info, sensitive parameters and path segments that are a
/// key are written as `***`, so it shows that they were there.
pub fn redact_url(raw: &str) -> String {
    truncate(&mask::clean_url(raw), MAX_STR)
}

/// Host of a URL, without `www.`; `None` when it is not one.
pub fn host_of(raw: &str) -> Option<String> {
    let url = url::Url::parse(raw.trim()).ok()?;
    let host = url.host_str()?.to_ascii_lowercase();
    Some(host.strip_prefix("www.").map(str::to_owned).unwrap_or(host))
}

/// Free text without credentials, e-mail addresses or the home folder, capped.
pub fn redact_text(raw: &str) -> String {
    truncate(&mask::clean_text(raw), MAX_STR)
}

/// Like [`redact_text`], with the room a stack needs.
pub fn redact_stack(raw: &str) -> String {
    truncate(&mask::clean_text(raw), MAX_STACK)
}

/// `source::url`, the id of a title: its URL is redacted as one.
fn redact_media_id(id: &str) -> String {
    match id.split_once("::") {
        Some((source, url)) => format!("{}::{}", redact_text(source), redact_url(url)),
        None => redact_text(id),
    }
}

fn clean_value(key: &str, value: &Value, max: usize) -> Option<Value> {
    match value {
        Value::Null => None,
        Value::Bool(_) => Some(value.clone()),
        Value::Number(n) => n.as_f64().filter(|f| f.is_finite()).map(|_| value.clone()),
        Value::String(s) => {
            let s = match key {
                "media.id" => redact_media_id(s),
                "item.url" | "url.full" => redact_url(s),
                _ => redact_text(s),
            };
            Some(Value::String(truncate(&s, max)))
        }
        _ => None,
    }
}

/// Inside `stats`: failures of each source.
const BY_SOURCE: &str = "bySource";

fn clean_stats(value: &Value, depth: usize) -> Option<Value> {
    let Value::Object(map) = value else { return None };
    if depth > 2 {
        return None;
    }
    let mut out: Map<String, Value> = map
        .iter()
        .filter(|(k, _)| k.as_str() != BY_SOURCE && k.len() <= 48 && k.chars().all(|c| c.is_ascii_alphanumeric() || "_.-:".contains(c)))
        .filter(|(k, _)| !is_sensitive_name(k))
        .filter_map(|(k, v)| match v {
            Value::Number(_) | Value::Bool(_) => Some((k.clone(), v.clone())),
            Value::String(s) => Some((k.clone(), Value::String(truncate(&redact_text(s), 120)))),
            Value::Object(_) => clean_stats(v, depth + 1).map(|v| (k.clone(), v)),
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

pub fn clean_samples(value: &Value) -> Option<Value> {
    let Value::Array(items) = value else { return None };
    let out: Vec<Value> = items
        .iter()
        .filter_map(|item| {
            let Value::Object(map) = item else { return None };
            let kept: Map<String, Value> = SAMPLE_KEYS
                .iter()
                .filter_map(|k| map.get(*k).and_then(|v| clean_value(k, v, MAX_SAMPLE_STR)).map(|v| ((*k).to_owned(), v)))
                .collect();
            (!kept.is_empty()).then_some(Value::Object(kept))
        })
        .take(MAX_RESTORE_SAMPLES)
        .collect();
    (!out.is_empty()).then_some(Value::Array(out))
}

/// A sample taken from a context that is already clean: only shorter.
pub fn shorten_sample(sample: Map<String, Value>) -> Option<Value> {
    let short = sample.into_iter().map(|(k, v)| match v {
        Value::String(s) => (k, Value::String(truncate(&s, MAX_SAMPLE_STR))),
        other => (k, other),
    });
    let short: Map<String, Value> = short.collect();
    (!short.is_empty()).then_some(Value::Object(short))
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
            "stats" => clean_stats(value, 0),
            "samples" => clean_samples(value),
            _ => clean_value(key, value, MAX_CONTEXT_STR),
        };
        if let Some(v) = cleaned {
            out.insert((*key).to_owned(), v);
        }
    }
    // The size cap drops samples from the end, then the statistics.
    let too_big = |out: &Map<String, Value>| serde_json::to_string(out).map_or(0, |s| s.len()) > MAX_CONTEXT_BYTES;
    while too_big(&out) {
        match out.get_mut("samples") {
            Some(Value::Array(samples)) if samples.len() > 1 => {
                samples.pop();
            }
            _ => break,
        }
    }
    for bulky in ["stats", "samples"] {
        if !too_big(&out) {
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
    s.trim_matches(' ').chars().take(200).collect()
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

/// Stable id of «the same problem», also between launches: area, event, error kind, normalized
/// message, and what was being done (source, step, operation, function, host and reason).
pub fn fingerprint(area: &str, event: &str, kind: &str, message: &str, context: &Map<String, Value>) -> String {
    let of = |key: &str| context.get(key).and_then(Value::as_str).unwrap_or_default();
    let key = format!(
        "{area}|{event}|{kind}|{}|{}|{}|{}|{}|{}|{}",
        normalize_message(message),
        of("source.id"),
        of("step"),
        of("op"),
        of("code.function"),
        of("url.host"),
        normalize_message(of("reason")),
    );
    format!("{:016x}", fnv1a64(&key))
}

/// The texts the app itself uses for «the user cancelled»: whole messages, never words inside one.
const CANCEL_MESSAGES: &[&str] = &["cancelado", "canceled", "download canceled", "la extensión falló: canceled"];

/// What is examined of an error to tell its kind: a source can put a whole page in it.
const MAX_CLASSIFIED: usize = 8192;

/// Stable error codes. The order of the checks matters and is the same in diagnostics.ts.
///
/// URLs and «quoted» titles are left out: a chapter called «Timeout» is not one.
pub fn classify_error(message: &str, status: Option<u16>) -> &'static str {
    static QUIET: OnceLock<Regex> = OnceLock::new();
    static HTTP: OnceLock<Regex> = OnceLock::new();
    static CANCEL: OnceLock<Regex> = OnceLock::new();
    static CODE: OnceLock<Regex> = OnceLock::new();
    static MISSING: OnceLock<Regex> = OnceLock::new();
    static NET: OnceLock<Regex> = OnceLock::new();
    let lower = message.chars().take(MAX_CLASSIFIED).collect::<String>().to_lowercase();
    let lower = re(&QUIET, r#"[a-z][a-z0-9+.-]{0,31}://[^ \t\r\n"'<>«»]+|«[^«»]*»"#).replace_all(&lower, " ");
    let has = |words: &[&str]| words.iter().any(|w| lower.contains(w));
    let status = status.or_else(|| {
        re(&HTTP, r"(?-u:\b)(?:http(?:/[0-9](?:\.[0-9])?)?(?:[ \t]+(?:error|status))?|status(?:[ \t]+code)?|response(?:[ \t]+(?:code|status))?|respond(?:ed|ió)(?:[ \t]+(?:with|con))?)[ \t\r\n:=]*([1-5][0-9][0-9])(?-u:\b)")
            .captures(&lower)
            .and_then(|c| c[1].parse().ok())
    });
    if has(&["[cooldown"]) {
        return "host.cooldown";
    }
    // The answer of the server says more than the words around it.
    let cloudflare = has(&["cloudflare", "cf-ray", "just a moment", "captcha", "ddos-guard", "challenge"]);
    if cloudflare && matches!(status, Some(403) | Some(503)) {
        return "http.cloudflare";
    }
    match status {
        Some(429) => return "http.rate_limited",
        Some(400..=499) => return "http.4xx",
        Some(500..=599) => return "http.5xx",
        _ => {}
    }
    let whole = lower.trim_matches(|c| " .\t\r\n".contains(c));
    if CANCEL_MESSAGES.contains(&whole) || re(&CANCEL, r"(?:^|: )aborterror(?::|$)").is_match(whole) {
        return "cancelled";
    }
    if cloudflare && status.is_none() {
        return "http.cloudflare";
    }
    if has(&["too many requests", "rate limit", "rate-limit", "demasiadas peticiones"]) {
        return "http.rate_limited";
    }
    if has(&["quotaexceedederror", "exceeded the quota", "quota has been exceeded", "dom_quota_reached"]) {
        return "storage.quota";
    }
    // A mistake in the code of the app or of a source, whatever name the message mentions.
    if has(&["is not a function", "is not iterable", "is not a constructor", "cannot read prop", "undefined is not", "null is not", "referenceerror"])
        || re(&CODE, r"(?:nullpointer|classcast|indexoutofbounds|numberformat|illegalstate|nosuchelement)exception").is_match(&lower)
    {
        return "code.error";
    }
    if has(&["timed out", "timeout", "time out", "tardó demasiado", "no respondió", "a tiempo", "deadline"]) {
        return "network.timeout";
    }
    let word = |name: &str| re(&NET, r"(?-u:\b)(dns|tls|ssl)(?-u:\b)").captures_iter(&lower).any(|c| &c[1] == name);
    if word("dns") || has(&["enotfound", "eai_again", "failed to lookup", "unable to resolve", "name or service not known", "no se pudo encontrar el sitio"]) {
        return "network.dns";
    }
    if has(&["err_internet_disconnected", "sin conexión", "network is unreachable", "enetunreach", "offline"]) {
        return "network.offline";
    }
    if word("tls") || word("ssl") || has(&["certificate", "handshake"]) {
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
    if has(&["typeerror"]) {
        return "code.error";
    }
    if has(&["invalid backup", "not an aniyomi", "unreadable", "truncated", "malformed varint"]) {
        return "backup.malformed";
    }
    if has(&["unknown source", "source not found", "no such source", "fuente desconocida", "extension not found", "extensión no instalada", "not installed"])
        || re(&MISSING, r#"source (?:file for )?"[^"]*" (?:is disabled|(?:was )?not found)"#).is_match(&lower)
    {
        return "extension.missing";
    }
    if has(&["incompatible", "unsupported extension", "unsupported lib", "not compatible", "minsdk", "nosuchmethoderror", "abstractmethoderror", "noclassdeffounderror"]) {
        return "extension.incompatible";
    }
    // Only the end of the process that runs the sources; an error inside one is `code.error`.
    if has(&["extension host stopped", "extension host exited", "extension host closed", "extension host keeps crashing", "extension process", "process exited", "panicked"]) {
        return "extension.crash";
    }
    // A site that answers with something else than the picture or the video.
    if has(&["instead of an image", "instead of media", "unsupported image encoding", "image exceeds the size", "playlist too large", "returned an invalid image"]) {
        return "media.invalid";
    }
    if has(&["json", "unexpected token", "expected value", "invalid type", "missing field", "serde"]) {
        return "parse.json";
    }
    if has(&["selector", "html", "parse", "no se encontr"]) {
        return "parse.html";
    }
    if has(&["constraint", "foreign key"]) {
        return "db.constraint";
    }
    if has(&["no space left", "enospc", "disk full", "disk is full", "no queda espacio"]) {
        return "io.disk_full";
    }
    if has(&["sqlite", "database", "base de datos"]) {
        return "db.error";
    }
    if has(&["permission denied", "eacces", "eperm", "access is denied", "read-only file system", "operation not permitted"]) {
        return "io.permission";
    }
    if has(&["no such file", "enoent", "not found"]) {
        return "io.not_found";
    }
    "unknown"
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;
    use serde_json::json;

    fn vectors() -> Value {
        serde_json::from_str(include_str!("../../../tests/diagnostics-vectors.json")).unwrap()
    }

    /// Every mismatch of a list of `[input, expected]`, so one run shows them all.
    fn mismatches(list: &Value, f: impl Fn(&str) -> String) -> Vec<String> {
        list.as_array()
            .unwrap()
            .iter()
            .filter_map(|pair| {
                let (input, expected) = (pair[0].as_str().unwrap(), pair[1].as_str().unwrap());
                let got = f(input);
                let twice = f(&got);
                (got != expected || twice != expected).then(|| format!("in:     {input}\nwant:   {expected}\ngot:    {got}\ntwice:  {twice}"))
            })
            .collect()
    }

    #[test]
    fn secrets_are_masked_like_the_renderer_does() {
        let v = vectors();
        let mut wrong = mismatches(&v["text"], redact_text);
        wrong.extend(mismatches(&v["url"], redact_url));
        assert!(wrong.is_empty(), "{} wrong:\n{}", wrong.len(), wrong.join("\n\n"));
    }

    #[test]
    fn names_are_sensitive_by_word_not_by_letters() {
        let v = vectors();
        for (list, expected) in [("yes", true), ("no", false)] {
            for name in v["sensitiveNames"][list].as_array().unwrap() {
                assert_eq!(is_sensitive_name(name.as_str().unwrap()), expected, "{name}");
            }
        }
    }

    #[test]
    fn strings_and_contexts_are_capped_and_allow_listed() {
        let long = "x".repeat(10_000);
        assert_eq!(redact_text(&long).chars().count(), MAX_STR);
        assert_eq!(redact_stack(&long).chars().count(), MAX_STACK);
        // By character: an emoji is never split.
        assert_eq!(truncate("a😀😀😀", 3), "a😀…");
        assert_eq!(truncate("😀😀😀", 3), "😀😀😀");
        let raw = json!({
            "source.id": "mangadex-es",
            "item.url": "https://a.com/c/1?token=t",
            "password": "p",
            "headers": {"Cookie": "c"},
            "media.title": long,
            "http.status_code": 503,
            "stats": {"ok": 1, "failed": 2, "apiKey": 3, "bySource": {"demo.monkeytoon": 4, "x": "secret"}},
            "samples": [{"media.id": "m::/x?token=t", "secret": "s", "step": "chapters", "index": 4}],
        });
        let ctx = sanitize_context(raw.as_object().unwrap());
        assert_eq!(ctx["item.url"], "https://a.com/c/1?token=***");
        assert!(!ctx.contains_key("password") && !ctx.contains_key("headers"));
        assert_eq!(ctx["media.title"].as_str().unwrap().chars().count(), MAX_CONTEXT_STR);
        assert_eq!(ctx["stats"], json!({"ok": 1, "failed": 2, "bySource": {"demo.monkeytoon": 4}}));
        assert_eq!(ctx["samples"], json!([{"media.id": "m::/x?token=***", "step": "chapters", "index": 4}]));
        // Too big: fewer samples, not none.
        let sample = |i: usize| json!({"media.title": format!("{i}{}", "t".repeat(300)), "item.url": format!("/{i}/{}", "u".repeat(300)), "reason": "r".repeat(300), "item.name": "n".repeat(300), "media.id": "i".repeat(300)});
        let raw = json!({ "samples": (0..10).map(sample).collect::<Vec<_>>(), "stats": {"ok": 1} });
        let ctx = sanitize_context(raw.as_object().unwrap());
        assert_eq!(ctx["samples"].as_array().unwrap().len(), 7);
        assert_eq!(ctx["stats"], json!({"ok": 1}));
    }

    #[test]
    fn fingerprints_ignore_what_changes_and_keep_what_was_being_done() {
        let v = vectors();
        for pair in v["normalize"].as_array().unwrap() {
            assert_eq!(normalize_message(pair[0].as_str().unwrap()), pair[1].as_str().unwrap());
        }
        let mut seen = HashMap::new();
        for case in v["fingerprints"].as_array().unwrap() {
            let of = |k: &str| case[k].as_str().unwrap();
            let got = fingerprint("source", "source.details_failed", "http.5xx", of("message"), case["context"].as_object().unwrap());
            assert_eq!(got, of("fingerprint"), "{case}");
            seen.entry(got).or_insert_with(Vec::new).push(of("group").to_owned());
        }
        // Same fingerprint, same group; and one fingerprint for each group.
        assert!(seen.values().all(|groups| groups.iter().all(|g| *g == groups[0])), "{seen:?}");
        assert_eq!(seen.values().map(|g| g[0].clone()).collect::<std::collections::HashSet<_>>().len(), seen.len());
        assert_eq!(fnv1a64(""), 0xcbf2_9ce4_8422_2325);
        assert_eq!(fnv1a64("a"), 0xaf63_dc4c_8601_ec8c);
    }

    #[test]
    fn errors_get_stable_kinds() {
        let v = vectors();
        let wrong: Vec<String> = v["classify"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|case| {
                let got = classify_error(case[0].as_str().unwrap(), case[1].as_u64().map(|s| s as u16));
                (got != case[2]).then(|| format!("{case} → {got}"))
            })
            .collect();
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// 8 KB of what used to make the patterns backtrack.
    #[test]
    fn redaction_is_linear() {
        for unit in ["a.", "a@", "\\", "\"", "[", "{\"", "://", "=", "%3D", "token ", "key «", "a.a:", "key:", "name:\"", "/home/", "eyJ", "«", "a=[", "token=\\\"", "access=", "%40"] {
            let text = unit.repeat(8192 / unit.len());
            let started = std::time::Instant::now();
            let _ = redact_text(&text);
            let _ = redact_url(&text);
            assert!(started.elapsed() < std::time::Duration::from_millis(1_500), "{unit}: {:?}", started.elapsed());
        }
    }
}
