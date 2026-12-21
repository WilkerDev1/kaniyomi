//! The `kaniyomi-diagnostics` document (version 1):
//!
//! ```json
//! { "format": "kaniyomi-diagnostics", "version": 1, "exportedAt": 0,
//!   "app": { "version", "platform", "os", "arch", "device", "webview", "sessionId" },
//!   "log": { "writeError", "lostEntries" }, "disk": { "availableBytes", "totalBytes" },
//!   "player": {}, "hostCooldowns": [], "sourceHealth": [], "sync": {},
//!   "settingsSummary": {}, "extensions": [], "library": {},
//!   "summary": { "entries", "occurrences", "range", "byLevel", "byArea", "topEvents",
//!                "topFailingSources", "topErrorsByFingerprint", "runs", "invalidLines" },
//!   "nativeLog": [],            // Android only: the app's own logcat
//!   "entries": [ … ] }
//! ```
//!
//! Entries are read twice from the files, never held together in memory: once for the summary,
//! once to copy the lines as they are (they were redacted when written).

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::{BufRead, BufReader};
use std::path::PathBuf;

use serde::Deserialize;
use serde_json::{json, Map, Value};

use super::redact;
use super::store::Health;

pub const FORMAT: &str = "kaniyomi-diagnostics";
pub const VERSION: u32 = 1;
const TOP: usize = 20;
const TOP_ERRORS: usize = 25;
/// Distinct fingerprints whose first entry is kept as a sample, at most.
const SAMPLES_KEPT: usize = 1_000;

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct ExportInput {
    /// `json` (default) or `ndjson`: the raw lines.
    pub format: Option<String>,
    /// `navigator.userAgent`.
    pub webview: Option<String>,
    pub settings_summary: Value,
    pub extensions: Vec<Value>,
    pub library: Value,
    /// What the renderer knows about each source: state, latency, last error, pause.
    pub source_health: Vec<Value>,
    /// Which halves are synced and when; never the account or the token.
    pub sync: Value,
}

#[derive(Default)]
pub struct ExportMeta {
    pub app_version: String,
    pub session_id: String,
    pub platform: String,
    pub os: String,
    pub arch: String,
    pub now: i64,
    pub native_log: Option<Vec<String>>,
    /// Android: manufacturer and model.
    pub device: Option<String>,
    /// Available and total bytes where the app keeps its data.
    pub disk: Option<(u64, u64)>,
    /// `NativePlayerCapabilities`.
    pub player: Value,
    /// Paused hosts, as `HostCooldown`.
    pub host_cooldowns: Vec<Value>,
    pub health: Health,
}

fn lines(files: &[PathBuf], mut each: impl FnMut(&str)) {
    for path in files {
        let Ok(file) = std::fs::File::open(path) else { continue };
        let mut reader = BufReader::new(file);
        let mut raw = Vec::new();
        // By bytes: one that is not UTF-8 costs its line, not the rest of the file.
        while reader.read_until(b'\n', &mut raw).is_ok_and(|n| n > 0) {
            let line = String::from_utf8_lossy(&raw).into_owned();
            raw.clear();
            let line = line.trim();
            if !line.is_empty() {
                each(line);
            }
        }
    }
}

/// The raw lines, one after the other.
pub fn build_ndjson(files: &[PathBuf]) -> Vec<u8> {
    let mut out = Vec::new();
    lines(files, |line| {
        if serde_json::from_str::<Value>(line).is_ok() {
            out.extend_from_slice(line.as_bytes());
            out.push(b'\n');
        }
    });
    out
}

struct ErrorGroup {
    count: u64,
    first_ts: i64,
    last_ts: i64,
    level: String,
    area: String,
    event: String,
    kind: String,
    message: String,
    sample: Option<Value>,
    /// Launches and runs it appeared in: something that comes back is not a bad moment of a server.
    sessions: HashSet<String>,
    runs: HashSet<String>,
}

#[derive(Default)]
struct Summary {
    entries: u64,
    occurrences: u64,
    invalid: u64,
    from: Option<i64>,
    to: Option<i64>,
    by_level: BTreeMap<String, u64>,
    by_area: BTreeMap<String, u64>,
    events: HashMap<(String, String), u64>,
    sources: HashMap<String, (u64, Option<String>)>,
    errors: HashMap<String, ErrorGroup>,
    runs: BTreeMap<String, Map<String, Value>>,
}

fn text(v: &Value, key: &str) -> String {
    v.get(key).and_then(Value::as_str).unwrap_or_default().to_owned()
}

impl Summary {
    fn add(&mut self, line: &str) {
        let Ok(v) = serde_json::from_str::<Value>(line) else {
            self.invalid += 1;
            return;
        };
        let count = v.get("count").and_then(Value::as_u64).unwrap_or(1).max(1);
        let ts = v.get("ts").and_then(Value::as_i64).unwrap_or_default();
        let last = v.get("lastTs").and_then(Value::as_i64).unwrap_or(ts);
        let (level, area, event) = (text(&v, "level"), text(&v, "area"), text(&v, "event"));
        self.entries += 1;
        self.occurrences += count;
        self.from = Some(self.from.map_or(ts, |f| f.min(ts)));
        self.to = Some(self.to.map_or(last, |t| t.max(last)));
        *self.by_level.entry(level.clone()).or_default() += count;
        *self.by_area.entry(area.clone()).or_default() += count;
        *self.events.entry((event.clone(), area.clone())).or_default() += count;

        let failure = level == "error" || level == "warn";
        let context = v.get("context");
        if failure {
            if let Some(source) = context.and_then(|c| c.get("source.id")).and_then(Value::as_str) {
                let name = context.and_then(|c| c.get("source.name")).and_then(Value::as_str).map(str::to_owned);
                let slot = self.sources.entry(source.to_owned()).or_insert((0, None));
                slot.0 += count;
                slot.1 = slot.1.take().or(name);
            }
            let fingerprint = text(&v, "fingerprint");
            if !fingerprint.is_empty() {
                let keep_sample = self.errors.len() < SAMPLES_KEPT;
                let group = self.errors.entry(fingerprint).or_insert_with(|| ErrorGroup {
                    count: 0,
                    first_ts: ts,
                    last_ts: last,
                    level: level.clone(),
                    area: area.clone(),
                    event: event.clone(),
                    kind: v.pointer("/error/kind").and_then(Value::as_str).unwrap_or_default().to_owned(),
                    message: text(&v, "message"),
                    sample: keep_sample.then(|| v.clone()),
                    sessions: HashSet::new(),
                    runs: HashSet::new(),
                });
                if keep_sample || group.sample.is_some() {
                    group.sessions.insert(text(&v, "sessionId"));
                    if let Some(run) = v.get("runId").and_then(Value::as_str) {
                        group.runs.insert(run.to_owned());
                    }
                }
                group.count += count;
                group.first_ts = group.first_ts.min(v.get("firstTs").and_then(Value::as_i64).unwrap_or(ts));
                group.last_ts = group.last_ts.max(last);
            }
        }

        if let (Some(run_id), true) = (v.get("runId").and_then(Value::as_str), event.starts_with("run.")) {
            let run = self.runs.entry(run_id.to_owned()).or_insert_with(|| {
                let mut run = Map::new();
                run.insert("runId".into(), json!(run_id));
                run.insert("area".into(), json!(area));
                run
            });
            match event.as_str() {
                "run.start" => {
                    run.insert("start".into(), json!(ts));
                }
                "run.end" => {
                    run.insert("end".into(), json!(ts));
                    let outcome = context.and_then(|c| c.get("outcome")).cloned().unwrap_or_else(|| json!("unknown"));
                    run.insert("outcome".into(), outcome);
                    if let Some(stats) = context.and_then(|c| c.get("stats")) {
                        run.insert("totals".into(), stats.clone());
                    }
                }
                "run.entries_dropped" => {
                    run.insert("droppedEntries".into(), context.and_then(|c| c.get("count")).cloned().unwrap_or(json!(0)));
                }
                _ => {}
            }
        }
    }

    fn into_value(self) -> Value {
        let mut events: Vec<_> = self.events.into_iter().collect();
        events.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let mut sources: Vec<_> = self.sources.into_iter().collect();
        sources.sort_by(|a, b| b.1 .0.cmp(&a.1 .0).then_with(|| a.0.cmp(&b.0)));
        let mut errors: Vec<_> = self.errors.into_iter().collect();
        errors.sort_by(|a, b| {
            let rank = |g: &ErrorGroup| (g.level != "error", std::cmp::Reverse(g.count));
            rank(&a.1).cmp(&rank(&b.1)).then_with(|| a.0.cmp(&b.0))
        });
        let mut runs: Vec<Value> = self.runs.into_values().map(Value::Object).collect();
        runs.sort_by_key(|r| r.get("start").and_then(Value::as_i64).unwrap_or(i64::MAX));
        json!({
            "entries": self.entries,
            "occurrences": self.occurrences,
            "invalidLines": self.invalid,
            "range": { "from": self.from, "to": self.to },
            "byLevel": self.by_level,
            "byArea": self.by_area,
            "topEvents": events.into_iter().take(TOP).map(|((event, area), count)| json!({ "event": event, "area": area, "count": count })).collect::<Vec<_>>(),
            "topFailingSources": sources.into_iter().take(TOP).map(|(id, (count, name))| json!({ "sourceId": id, "name": name, "count": count })).collect::<Vec<_>>(),
            "topErrorsByFingerprint": errors.into_iter().take(TOP_ERRORS).map(|(fp, g)| json!({
                "fingerprint": fp,
                "count": g.count,
                "sessions": g.sessions.len(),
                "runs": g.runs.len(),
                "firstTs": g.first_ts,
                "lastTs": g.last_ts,
                "level": g.level,
                "area": g.area,
                "event": g.event,
                "kind": g.kind,
                "message": g.message,
                "sample": g.sample,
            })).collect::<Vec<_>>(),
            "runs": runs,
        })
    }
}

/// Settings that are safe to share: secret-looking keys are dropped, strings redacted.
fn sanitize_settings(value: &Value, depth: usize, budget: &mut usize) -> Option<Value> {
    if *budget == 0 {
        return None;
    }
    *budget -= 1;
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => Some(value.clone()),
        Value::String(s) => Some(Value::String(redact::truncate(
            &if s.contains("://") { redact::redact_url(s) } else { redact::redact_text(s) },
            200,
        ))),
        Value::Array(items) if depth < 3 => {
            Some(Value::Array(items.iter().take(50).filter_map(|v| sanitize_settings(v, depth + 1, budget)).collect()))
        }
        Value::Object(map) if depth < 3 => Some(Value::Object(
            map.iter()
                .filter(|(k, _)| !redact::is_sensitive_name(k))
                .filter_map(|(k, v)| sanitize_settings(v, depth + 1, budget).map(|v| (redact::truncate(k, 64), v)))
                .collect(),
        )),
        _ => None,
    }
}

const EXTENSION_KEYS: &[&str] = &["id", "name", "pkg", "version", "lang", "type", "enabled", "sources", "origin", "nsfw"];
const HEALTH_KEYS: &[&str] =
    &["id", "status", "latencyMs", "httpStatus", "message", "checkedAt", "cooldownUntil", "cooldownReason", "host", "source"];
const COOLDOWN_KEYS: &[&str] = &["host", "until", "reason", "strikes", "httpStatus", "message"];
const PLAYER_KEYS: &[&str] = &["available", "backend", "version"];

/// The given fields of an object, redacted. Nested values are dropped.
fn pick(value: &Value, keys: &[&str]) -> Option<Value> {
    let map = value.as_object()?;
    let kept: Map<String, Value> = keys
        .iter()
        .filter_map(|k| {
            let v = map.get(*k)?;
            let v = match v {
                Value::String(s) => Value::String(redact::truncate(&redact::redact_text(s), 120)),
                Value::Bool(_) | Value::Number(_) => v.clone(),
                _ => return None,
            };
            Some(((*k).to_owned(), v))
        })
        .collect();
    (!kept.is_empty()).then_some(Value::Object(kept))
}

fn sanitize_library(value: &Value) -> Value {
    let num = |k: &str| value.get(k).and_then(Value::as_u64).unwrap_or(0);
    let unknown: BTreeMap<String, u64> = value
        .get("unknownSources")
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .take(500)
                .filter_map(|(k, v)| Some((redact::truncate(&redact::redact_text(k), 120), v.as_u64()?)))
                .collect()
        })
        .unwrap_or_default();
    json!({ "manga": num("manga"), "anime": num("anime"), "categories": num("categories"), "unknownSources": unknown })
}

fn push_json(out: &mut Vec<u8>, key: &str, value: &Value) {
    out.extend_from_slice(b",\n\"");
    out.extend_from_slice(key.as_bytes());
    out.extend_from_slice(b"\":");
    let _ = serde_json::to_writer(&mut *out, value);
}

/// The whole document. `files` oldest first (see [`super::store::log_files`]).
pub fn build_json(files: &[PathBuf], meta: &ExportMeta, input: &ExportInput) -> Vec<u8> {
    let mut summary = Summary::default();
    lines(files, |line| summary.add(line));
    let total_bytes: u64 = files.iter().filter_map(|p| std::fs::metadata(p).ok()).map(|m| m.len()).sum();

    let mut out = Vec::with_capacity(total_bytes as usize + 64 * 1024);
    out.extend_from_slice(b"{\"format\":");
    let _ = serde_json::to_writer(&mut out, FORMAT);
    push_json(&mut out, "version", &json!(VERSION));
    push_json(&mut out, "exportedAt", &json!(meta.now));
    let webview = input.webview.as_deref().map(|w| redact::truncate(&redact::redact_text(w), 300));
    push_json(
        &mut out,
        "app",
        &json!({
            "version": meta.app_version,
            "platform": meta.platform,
            "os": meta.os,
            "arch": meta.arch,
            "device": meta.device.as_deref().map(|d| redact::truncate(&redact::redact_text(d), 120)),
            "webview": webview,
            "sessionId": meta.session_id,
        }),
    );
    push_json(&mut out, "log", &json!({ "writeError": meta.health.error, "lostEntries": meta.health.lost }));
    push_json(&mut out, "disk", &meta.disk.map_or(Value::Null, |(available, total)| json!({ "availableBytes": available, "totalBytes": total })));
    push_json(&mut out, "player", &pick(&meta.player, PLAYER_KEYS).unwrap_or(Value::Null));
    let list = |items: &[Value], keys: &[&str]| Value::Array(items.iter().take(1_000).filter_map(|v| pick(v, keys)).collect());
    push_json(&mut out, "hostCooldowns", &list(&meta.host_cooldowns, COOLDOWN_KEYS));
    push_json(&mut out, "sourceHealth", &list(&input.source_health, HEALTH_KEYS));
    push_json(&mut out, "sync", &sanitize_settings(&input.sync, 0, &mut 50).unwrap_or(Value::Null));
    let mut budget = 300;
    push_json(&mut out, "settingsSummary", &sanitize_settings(&input.settings_summary, 0, &mut budget).unwrap_or(json!({})));
    let extensions: Vec<Value> = input.extensions.iter().take(1_000).filter_map(|e| pick(e, EXTENSION_KEYS)).collect();
    push_json(&mut out, "extensions", &Value::Array(extensions));
    push_json(&mut out, "library", &sanitize_library(&input.library));
    push_json(&mut out, "summary", &summary.into_value());
    if let Some(native) = &meta.native_log {
        let native: Vec<Value> = native.iter().map(|l| Value::String(redact::redact_text(l))).collect();
        push_json(&mut out, "nativeLog", &Value::Array(native));
    }
    out.extend_from_slice(b",\n\"entries\":[");
    let mut first = true;
    lines(files, |line| {
        if serde_json::from_str::<serde::de::IgnoredAny>(line).is_err() {
            return;
        }
        out.extend_from_slice(if first { b"\n" } else { b",\n" });
        first = false;
        out.extend_from_slice(line.as_bytes());
    });
    out.extend_from_slice(b"\n]}\n");
    out
}

#[cfg(test)]
mod tests {
    use super::super::store::{Entry, Level, Store};
    use super::*;

    const T0: i64 = 1_798_000_000_000;

    #[test]
    fn the_document_has_the_agreed_shape() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::new("0.4.2", "sess");
        store.attach(dir.path(), T0).unwrap();
        let mut start = Entry::new(Level::Info, "sync", "run.start", "Sincronización iniciada");
        start.run_id = Some("run1".into());
        start.ts = T0;
        store.record(start, T0);
        for i in 0..3 {
            let mut e = Entry::new(Level::Error, "sync", "sync.entry_failed", "HTTP 503 for https://a.com/x?token=t");
            e.ts = T0 + i;
            e.run_id = Some("run1".into());
            e.context.insert("source.id".into(), json!("dead-ext"));
            e.context.insert("source.name".into(), json!("Dead"));
            store.record(e, T0 + i);
        }
        let mut warn = Entry::new(Level::Warn, "restore", "restore.unknown_source", "Fuente desconocida");
        warn.context.insert("source.id".into(), json!("backup:1"));
        store.record(warn, T0 + 5);
        let mut end = Entry::new(Level::Info, "sync", "run.end", "Sincronización terminada");
        end.run_id = Some("run1".into());
        end.ts = T0 + 50;
        end.context.insert("outcome".into(), json!("partial"));
        end.context.insert("stats".into(), json!({ "failed": 3, "durationMs": 50 }));
        store.record(end, T0 + 50);
        store.flush_sync(T0 + 60_000);
        // A line cut by a crash is skipped, not fatal.
        let files: Vec<PathBuf> = super::super::store::log_files(dir.path()).into_iter().map(|(p, _)| p).collect();
        std::fs::OpenOptions::new()
            .append(true)
            .open(&files[0])
            .and_then(|mut f| std::io::Write::write_all(&mut f, b"{\"ts\":1,\"lev"))
            .unwrap();

        let input = ExportInput {
            webview: Some("Mozilla/5.0 (X11; Linux x86_64)".into()),
            settings_summary: json!({ "nsfw": false, "languages": ["es"], "syncToken": "secret", "syncSignedIn": true, "spinner": 1, "server": "https://u:p@h.com/x?key=1", "appLockPin": "1234" }),
            extensions: vec![json!({ "name": "MangaDex", "pkg": "eu.kanade", "version": "1.4.2", "lang": "es", "type": "manga", "enabled": true, "sources": 2, "code": "…" })],
            library: json!({ "manga": 10, "anime": 2, "categories": 3, "unknownSources": { "backup:1": 4 } }),
            source_health: vec![json!({ "id": "dead-ext", "status": "offline", "message": "HTTP 500 https://a.com/?token=t", "extra": {} })],
            sync: json!({ "auto": true, "library": true, "history": false, "lastSyncAt": 7, "suwayomiToken": "secret" }),
            ..Default::default()
        };
        let meta = ExportMeta {
            app_version: "0.4.2".into(),
            session_id: "sess".into(),
            platform: "linux".into(),
            os: "linux".into(),
            arch: "x86_64".into(),
            now: T0 + 70_000,
            native_log: Some(vec!["D/x: {\"Cookie\":\"a=1; b=2\"}".into(), "open /home/ana/x".into()]),
            device: Some("Google Pixel 8".into()),
            disk: Some((5, 10)),
            player: json!({ "available": true, "backend": "mpv", "version": "0.39" }),
            host_cooldowns: vec![json!({ "host": "a.com", "until": 9, "reason": "blocked", "secret": 1 })],
            health: Health { error: Some("disk full".into()), lost: 4 },
        };
        let doc: Value = serde_json::from_slice(&build_json(&files, &meta, &input)).unwrap();
        assert_eq!(doc["format"], FORMAT);
        assert_eq!(doc["version"], 1);
        assert_eq!(doc["app"]["version"], "0.4.2");
        assert_eq!(doc["settingsSummary"], json!({ "nsfw": false, "languages": ["es"], "syncSignedIn": true, "spinner": 1, "server": "https://***@h.com/x?key=***" }));
        assert_eq!(doc["app"]["device"], "Google Pixel 8");
        assert_eq!(doc["disk"], json!({ "availableBytes": 5, "totalBytes": 10 }));
        assert_eq!(doc["player"], json!({ "available": true, "backend": "mpv", "version": "0.39" }));
        assert_eq!(doc["hostCooldowns"], json!([{ "host": "a.com", "until": 9, "reason": "blocked" }]));
        assert_eq!(doc["sourceHealth"], json!([{ "id": "dead-ext", "status": "offline", "message": "HTTP 500 https://a.com/?token=***" }]));
        assert_eq!(doc["sync"], json!({ "auto": true, "library": true, "history": false, "lastSyncAt": 7 }));
        assert_eq!(doc["log"], json!({ "writeError": "disk full", "lostEntries": 4 }));
        // L3: logcat goes through the same redaction.
        assert_eq!(doc["nativeLog"], json!(["D/x: {\"Cookie\":\"***\"}", "open ~/x"]));
        assert_eq!(doc["extensions"][0], json!({ "name": "MangaDex", "pkg": "eu.kanade", "version": "1.4.2", "lang": "es", "type": "manga", "enabled": true, "sources": 2 }));
        assert_eq!(doc["library"]["unknownSources"]["backup:1"], 4);
        let summary = &doc["summary"];
        assert_eq!(summary["entries"], 4);
        assert_eq!(summary["occurrences"], 6);
        assert_eq!(summary["invalidLines"], 1);
        assert_eq!(summary["byLevel"]["error"], 3);
        assert_eq!(summary["byArea"]["restore"], 1);
        assert_eq!(summary["topFailingSources"][0], json!({ "sourceId": "dead-ext", "name": "Dead", "count": 3 }));
        let top = &summary["topErrorsByFingerprint"][0];
        assert_eq!(top["count"], 3);
        assert_eq!((&top["runs"], &top["sessions"]), (&json!(1), &json!(1)));
        assert_eq!(top["firstTs"], T0);
        assert_eq!(top["lastTs"], T0 + 2);
        assert_eq!(top["sample"]["context"]["source.id"], "dead-ext");
        assert_eq!(summary["runs"], json!([{ "runId": "run1", "area": "sync", "start": T0, "end": T0 + 50, "outcome": "partial", "totals": { "failed": 3, "durationMs": 50 } }]));
        let entries = doc["entries"].as_array().unwrap();
        assert_eq!(entries.len(), 4);
        assert!(!serde_json::to_string(&doc).unwrap().contains("token=t"));
        // The raw format is the lines themselves.
        assert_eq!(String::from_utf8(build_ndjson(&files)).unwrap().lines().count(), 4);
    }

    /// M1: a byte that is not UTF-8 used to hide the rest of the file.
    #[test]
    fn an_invalid_byte_costs_one_line_at_most() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("kaniyomi.2026-12-20-14.ndjson");
        let mut raw = br#"{"ts":1,"level":"warn","area":"app","event":"a","message":"x"}"#.to_vec();
        raw.extend_from_slice(b"\n{\"ts\":2,\"message\":\"\xff\xfe\n");
        raw.extend_from_slice(br#"{"ts":3,"level":"warn","area":"app","event":"b","message":"y"}"#);
        std::fs::write(&path, raw).unwrap();
        let files = [path];
        let doc: Value = serde_json::from_slice(&build_json(&files, &ExportMeta::default(), &ExportInput::default())).unwrap();
        assert_eq!(doc["entries"].as_array().unwrap().len(), 2);
        assert_eq!(doc["summary"]["invalidLines"], 1);
        assert_eq!(build_ndjson(&files).iter().filter(|b| **b == b'\n').count(), 2);
    }
}
