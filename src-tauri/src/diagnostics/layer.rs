//! `tracing` → diagnostic entries, and the panic hook.
//!
//! Events are written with the usual macros and a few conventional fields:
//!
//! ```ignore
//! tracing::warn!(area = "restore", event = "restore.unknown_source", source.id = %id, count = n, "Fuente desconocida");
//! tracing::error!(area = "download", event = "download.failed", error = &err as &dyn std::error::Error, "…");
//! ```
//!
//! Fields of the enclosing spans (`run.id`, `trace.id`, `source.id`, `media.id`…) are inherited.
//! `log::` macros reach this layer through `tracing-log`: their area comes from the `[tag]` that
//! starts the message or from the module, and they only count as key information when they are
//! warnings or errors.

use serde_json::{json, Map, Value};
use tracing::field::{Field, Visit};
use tracing::{Event, Subscriber};
use tracing_log::NormalizeEvent;
use tracing_subscriber::layer::Context;
use tracing_subscriber::registry::LookupSpan;
use tracing_subscriber::Layer;

use super::redact::{self, MAX_CHAIN};
use super::store::{clean_code, Entry, ErrorInfo, Level, Now, AREAS};

/// Fields collected from an event or a span.
#[derive(Default, Clone)]
pub struct Fields {
    pub message: Option<String>,
    pub area: Option<String>,
    pub event: Option<String>,
    pub error_kind: Option<String>,
    pub error: Option<(String, Vec<String>)>,
    /// `error.stack`: a stack, or the last lines another process wrote.
    pub stack: Option<String>,
    pub key: bool,
    pub run_id: Option<String>,
    pub trace_id: Option<String>,
    pub context: Map<String, Value>,
}

impl Fields {
    fn set(&mut self, name: &str, value: Value) {
        let text = || match &value {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        match name {
            "message" => self.message = Some(text()),
            "area" => self.area = Some(text()),
            "event" => self.event = Some(text()),
            "key" => self.key = value.as_bool().unwrap_or(false),
            "run.id" => self.run_id = Some(redact::truncate(&text(), 64)),
            "trace.id" => self.trace_id = Some(redact::truncate(&text(), 64)).filter(|t| !t.is_empty()),
            "error.kind" => self.error_kind = Some(text()),
            "error.stack" => self.stack = Some(redact::redact_stack(&text())).filter(|s| !s.is_empty()),
            "error" | "error.message" => {
                if self.error.is_none() {
                    self.error = Some((text(), Vec::new()));
                }
            }
            "stats" | "samples" => {
                let value = match value {
                    Value::String(s) => serde_json::from_str(&s).unwrap_or(Value::Null),
                    other => other,
                };
                self.context.insert(name.to_owned(), value);
            }
            _ if redact::CONTEXT_KEYS.contains(&name) => {
                self.context.insert(name.to_owned(), value);
            }
            _ => {}
        }
    }
}

impl Visit for Fields {
    fn record_str(&mut self, field: &Field, value: &str) {
        self.set(field.name(), Value::String(value.to_owned()));
    }
    fn record_i64(&mut self, field: &Field, value: i64) {
        self.set(field.name(), json!(value));
    }
    fn record_u64(&mut self, field: &Field, value: u64) {
        self.set(field.name(), json!(value));
    }
    fn record_f64(&mut self, field: &Field, value: f64) {
        self.set(field.name(), json!(value));
    }
    fn record_bool(&mut self, field: &Field, value: bool) {
        self.set(field.name(), json!(value));
    }
    fn record_error(&mut self, field: &Field, value: &(dyn std::error::Error + 'static)) {
        let mut chain = Vec::new();
        let mut source = value.source();
        while let Some(err) = source {
            if chain.len() >= MAX_CHAIN {
                break;
            }
            chain.push(redact::redact_text(&err.to_string()));
            source = err.source();
        }
        if field.name() == "error" || field.name() == "error.message" {
            self.error = Some((value.to_string(), chain));
        }
    }
    fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
        self.set(field.name(), Value::String(format!("{value:?}")));
    }
}

/// Area of a `log::` record: the `[tag]` of its message, else its module.
pub fn area_of(message: &str, module: &str) -> &'static str {
    let tag = message.strip_prefix('[').and_then(|m| m.split(']').next()).unwrap_or_default().to_ascii_lowercase();
    const TAGS: &[(&str, &str)] = &[
        ("ext-host", "extension"),
        ("extension", "extension"),
        ("apk", "extension"),
        ("download", "download"),
        ("prefetch", "reader"),
        ("player", "player"),
        ("proxy", "network"),
        ("host-guard", "network"),
        ("backup", "backup"),
        ("restore", "restore"),
        ("sync", "sync"),
        ("updater", "app"),
        ("webview", "ui"),
    ];
    if let Some((_, area)) = TAGS.iter().find(|(k, _)| tag.contains(k)) {
        return area;
    }
    match module.rsplit("::").next().unwrap_or_default() {
        "ext_host" | "ext_host_android" => "extension",
        "downloads" => "download",
        "player" => "player",
        "proxy" | "host_guard" => "network",
        "native_sources" | "suwayomi" | "aniyomi" | "repo_parsers" => "source",
        "backup" => "backup",
        _ => "app",
    }
}

/// The layer itself.
pub struct DiagLayer;

/// Only our crates are logged below `warn`: the rest is noise.
fn ours(target: &str) -> bool {
    target.starts_with("kaniyomi")
}

impl<S> Layer<S> for DiagLayer
where
    S: Subscriber + for<'a> LookupSpan<'a>,
{
    fn on_new_span(&self, attrs: &tracing::span::Attributes<'_>, id: &tracing::span::Id, ctx: Context<'_, S>) {
        let Some(span) = ctx.span(id) else { return };
        let mut fields = Fields::default();
        attrs.record(&mut fields);
        span.extensions_mut().insert(fields);
    }

    fn on_record(&self, id: &tracing::span::Id, values: &tracing::span::Record<'_>, ctx: Context<'_, S>) {
        let Some(span) = ctx.span(id) else { return };
        let mut ext = span.extensions_mut();
        if let Some(fields) = ext.get_mut::<Fields>() {
            values.record(fields);
        }
    }

    fn on_event(&self, event: &Event<'_>, ctx: Context<'_, S>) {
        let normalized = event.normalized_metadata();
        let meta = normalized.as_ref().unwrap_or_else(|| event.metadata());
        let level = match *meta.level() {
            tracing::Level::ERROR => Level::Error,
            tracing::Level::WARN => Level::Warn,
            tracing::Level::INFO => Level::Info,
            _ => Level::Debug,
        };
        if !ours(meta.target()) && level > Level::Warn {
            return;
        }
        let store = super::store();
        if store.is_none() && !cfg!(test) {
            return;
        }

        let mut inherited = Fields::default();
        if let Some(scope) = ctx.event_scope(event) {
            for span in scope.from_root() {
                if let Some(f) = span.extensions().get::<Fields>() {
                    inherited.context.extend(f.context.clone());
                    inherited.run_id = f.run_id.clone().or(inherited.run_id);
                    inherited.trace_id = f.trace_id.clone().or(inherited.trace_id);
                    inherited.area = f.area.clone().or(inherited.area);
                }
            }
        }
        let mut fields = Fields::default();
        event.record(&mut fields);

        let message = fields.message.clone().unwrap_or_default();
        let module = meta.module_path().unwrap_or(meta.target());
        let explicit = fields.event.is_some();
        let area = fields.area.clone().or(inherited.area.clone()).filter(|a| AREAS.contains(&a.as_str()));
        let area = area.unwrap_or_else(|| area_of(&message, module).to_owned());
        let event_code = fields.event.clone().unwrap_or_else(|| {
            let tag = module.rsplit("::").next().unwrap_or("app");
            format!("{}.{}", clean_code(tag, "app"), level.as_str())
        });

        let mut entry = Entry::new(level, &area, &event_code, &message);
        let mut context = inherited.context;
        context.extend(fields.context);
        entry.context = redact::sanitize_context(&context);
        entry.run_id = fields.run_id.or(inherited.run_id);
        entry.trace_id = fields.trace_id.or(inherited.trace_id);
        entry.key = fields.key || (explicit && level <= Level::Info);
        if let Some((text, chain)) = fields.error {
            let status = entry.context.get("http.status_code").and_then(Value::as_u64).map(|s| s as u16);
            let kind = fields.error_kind.unwrap_or_else(|| redact::classify_error(&text, status).to_owned());
            entry.error = Some(ErrorInfo { kind, message: redact::redact_text(&text), chain, stack: fields.stack });
        } else if level <= Level::Warn {
            let status = entry.context.get("http.status_code").and_then(Value::as_u64).map(|s| s as u16);
            let kind = fields.error_kind.unwrap_or_else(|| redact::classify_error(&message, status).to_owned());
            entry.error = Some(ErrorInfo { kind, message: entry.message.clone(), chain: Vec::new(), stack: fields.stack });
        }
        #[cfg(test)]
        super::capture::keep(&entry);
        if let Some(store) = store {
            store.record(entry, Now::read());
        }
    }
}

/// Logs panics with their location and a backtrace, then lets the previous hook run.
pub fn install_panic_hook() {
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let payload = info.payload();
        let message = payload
            .downcast_ref::<&str>()
            .map(|s| (*s).to_owned())
            .or_else(|| payload.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "panic".to_owned());
        let location = info.location().map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()));
        if let Some(store) = super::store() {
            store.record_crash(panic_entry(&message, location), Now::read());
        }
        previous(info);
    }));
}

pub fn panic_entry(message: &str, location: Option<String>) -> Entry {
    let thread = std::thread::current().name().unwrap_or("unnamed").to_owned();
    // The path of the source file is that of the machine that built the app.
    let location = location.map(|l| redact::redact_text(&l));
    let backtrace = std::backtrace::Backtrace::force_capture().to_string();
    let mut entry = Entry::new(Level::Error, "app", "panic", &format!("Panic en el hilo «{thread}»: {message}"));
    entry.crash = true;
    entry.key = true;
    if let Some(location) = &location {
        entry.context.insert("code.function".into(), json!(redact::truncate(location, 256)));
    }
    entry.error = Some(ErrorInfo {
        kind: "panic".into(),
        message: redact::redact_text(message),
        chain: location.into_iter().collect(),
        stack: Some(redact::redact_stack(&backtrace)),
    });
    if let Some(store) = super::store() {
        let crumbs = store.breadcrumbs();
        let skip = crumbs.len().saturating_sub(super::store::BREADCRUMBS_ATTACHED);
        entry.breadcrumbs = crumbs.into_iter().skip(skip).collect();
    }
    entry
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn log_records_get_their_area_from_the_tag_or_the_module() {
        assert_eq!(area_of("[ext-host] failed to start", "kaniyomi_lib"), "extension");
        assert_eq!(area_of("Could not save download queue", "kaniyomi_lib::downloads"), "download");
        assert_eq!(area_of("[host-guard] x: blocked", "kaniyomi_lib::host_guard"), "network");
        assert_eq!(area_of("whatever", "kaniyomi_lib::db"), "app");
    }
}
