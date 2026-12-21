//! What a `.tachibk` restore cannot carry over. Part is worked out from the parsed backup: sources
//! Kaniyomi has no extension for (`backup:<id>`), chapters without a URL, history pointing at
//! chapters that are not there, categories that do not exist and trackers (not imported). The
//! rest, the titles and rows left out because they are damaged, comes from the restore itself.

use std::collections::{BTreeMap, HashSet};

use serde_json::{json, Value};

use super::redact::MAX_RESTORE_SAMPLES;
use crate::backup::{self, BackupFault, ParsedBackup, ParsedBackupCategory, ParsedBackupHistory};
use crate::db::InstalledSources;

/// Unknown sources logged one by one, at most; the rest only count.
const SOURCES_LOGGED: usize = 200;

#[derive(Debug, Default, PartialEq)]
pub struct UnknownSource {
    pub name: Option<String>,
    pub media_type: &'static str,
    pub titles: u64,
    pub sample_title: String,
}

/// How many, and the first ones.
#[derive(Debug, Default, PartialEq)]
pub struct Finding {
    pub count: u64,
    pub samples: Vec<Value>,
}

impl Finding {
    pub(crate) fn add(&mut self, sample: impl FnOnce() -> Value) {
        self.count += 1;
        if self.samples.len() < MAX_RESTORE_SAMPLES {
            self.samples.push(sample());
        }
    }
}

#[derive(Debug, Default, PartialEq)]
pub struct RestoreAudit {
    /// `backup:<id>` → what is known of it.
    pub unknown_sources: BTreeMap<String, UnknownSource>,
    pub titles: u64,
    pub titles_without_url: Finding,
    pub items_without_url: Finding,
    pub orphan_history: Finding,
    pub missing_category_refs: Finding,
    pub tracking_entries: u64,
    pub trackers: BTreeMap<i32, u64>,
    pub not_in_library: u64,
}

/// What manga and anime have in common.
struct Title<'a> {
    anime: bool,
    index: usize,
    source: i64,
    source_name: Option<&'a str>,
    title: &'a str,
    url: &'a str,
    favorite: bool,
    /// Address and name of each chapter or episode.
    items: Vec<(&'a str, &'a str)>,
    history: &'a [ParsedBackupHistory],
    categories: &'a [i64],
    known_categories: &'a [ParsedBackupCategory],
    trackers: Vec<i32>,
}

impl RestoreAudit {
    fn title(&mut self, t: Title<'_>, installed: &InstalledSources) {
        let mut source = backup::map_source_id_to_kaniyomi(t.source, t.source_name, t.anime);
        if let (true, Some(id)) = (source.starts_with(backup::BACKUP_SOURCE_PREFIX), installed.get(&(t.anime, t.source))) {
            source.clone_from(id);
        }
        if source.starts_with(backup::BACKUP_SOURCE_PREFIX) {
            let slot = self.unknown_sources.entry(source.clone()).or_insert_with(|| UnknownSource {
                name: t.source_name.map(str::to_owned),
                media_type: if t.anime { "anime" } else { "manga" },
                sample_title: t.title.to_owned(),
                ..Default::default()
            });
            slot.titles += 1;
        }
        self.titles += 1;
        self.not_in_library += u64::from(!t.favorite);
        if t.url.trim().is_empty() {
            self.titles_without_url.add(|| json!({ "media.title": t.title, "source.id": source, "index": t.index }));
        }
        for (index, (_, name)) in t.items.iter().enumerate().filter(|(_, (url, _))| url.trim().is_empty()) {
            self.items_without_url
                .add(|| json!({ "media.title": t.title, "source.id": source, "item.name": name, "index": index }));
        }
        let urls: HashSet<&str> = t.items.iter().map(|(url, _)| *url).collect();
        for (index, h) in t.history.iter().enumerate().filter(|(_, h)| !h.url.is_empty() && !urls.contains(h.url.as_str())) {
            self.orphan_history.add(|| json!({ "media.title": t.title, "source.id": source, "item.url": h.url, "index": index }));
        }
        for order in t.categories.iter().filter(|o| !t.known_categories.iter().any(|c| c.order == **o)) {
            self.missing_category_refs.add(|| {
                json!({ "media.title": t.title, "source.id": source, "index": t.index, "reason": format!("categoría de orden {order}") })
            });
        }
        self.tracking_entries += t.trackers.len() as u64;
        for id in t.trackers {
            *self.trackers.entry(id).or_default() += 1;
        }
    }
}

/// `installed`: extensions of this device; the sources they serve are not unknown.
pub fn audit(parsed: &ParsedBackup, installed: &InstalledSources) -> RestoreAudit {
    let mut audit = RestoreAudit::default();
    for (m, index) in parsed.manga.iter().zip(parsed.file_positions(false)) {
        audit.title(Title {
            anime: false,
            index,
            source: m.source_id,
            source_name: m.source_name.as_deref().or_else(|| parsed.manga_sources.get(&m.source_id).map(String::as_str)),
            title: &m.title,
            url: &m.url,
            favorite: m.favorite,
            items: m.chapters.iter().map(|c| (c.url.as_str(), c.name.as_str())).collect(),
            history: &m.history,
            categories: &m.categories,
            known_categories: &parsed.manga_categories,
            trackers: m.tracking.iter().map(|t| t.sync_id).collect(),
        }, installed);
    }
    for (a, index) in parsed.anime.iter().zip(parsed.file_positions(true)) {
        audit.title(Title {
            anime: true,
            index,
            source: a.source_id,
            source_name: a.source_name.as_deref().or_else(|| parsed.anime_sources.get(&a.source_id).map(String::as_str)),
            title: &a.title,
            url: &a.url,
            favorite: a.favorite,
            items: a.episodes.iter().map(|e| (e.url.as_str(), e.name.as_str())).collect(),
            history: &a.history,
            categories: &a.categories,
            known_categories: &parsed.anime_categories,
            trackers: a.tracking.iter().map(|t| t.sync_id).collect(),
        }, installed);
    }
    audit
}

/// A title or a row that the restore left out, or with `fatal` the one that stopped it.
///
/// Called inside the `restore` span. Those with the same cause become one entry with samples.
pub fn log_fault(fault: &BackupFault, fatal: bool) {
    let source = fault.source_id.map(|id| backup::map_source_id_to_kaniyomi(id, fault.source_name.as_deref(), fault.anime));
    // What the decoder says is about the file, whatever words it uses.
    let decoding = fault.step == "decode" || (fault.item.is_some() && !fault.error.contains("constraint"));
    let status = super::redact::classify_error(&fault.error, None);
    let kind = if decoding && status == "unknown" { "backup.malformed" } else { status };
    let (index, name) = fault.item.as_ref().map_or((fault.title_index, ""), |i| (i.index, i.name.as_str()));
    macro_rules! event {
        ($level:ident, $event:literal, $message:literal) => {
            tracing::$level!(
                area = "restore",
                event = $event,
                error = %fault.error,
                error.kind = kind,
                step = fault.step,
                index = index as u64,
                media.title = %fault.title,
                media.type = if fault.anime { "anime" } else { "manga" },
                source.id = source.as_deref().unwrap_or(""),
                source.name = fault.source_name.as_deref().unwrap_or(""),
                item.name = name,
                $message
            )
        };
    }
    if fatal {
        event!(error, "restore.title_failed", "La restauración se detuvo en esta obra");
    } else if fault.item.is_some() {
        event!(warn, "restore.item_skipped", "Fila dañada de una obra: se omitió");
    } else {
        event!(warn, "restore.title_skipped", "Obra dañada: se omitió");
    }
}

/// Logs the audit inside the current `restore` span (which carries `run.id`).
pub fn log_audit(parsed: &ParsedBackup, a: &RestoreAudit) {
    for warning in &parsed.warnings {
        tracing::warn!(
            area = "restore",
            event = "restore.entry_skipped",
            error.kind = "backup.malformed",
            step = ?warning.kind,
            error = %warning.error,
            backup.format = %parsed.format,
            "Categoría, fuente o repositorio de la copia ilegible: se omitió"
        );
    }
    for (id, source) in a.unknown_sources.iter().take(SOURCES_LOGGED) {
        tracing::warn!(
            area = "restore",
            event = "restore.unknown_source",
            error.kind = "source.unknown_id",
            source.id = %id,
            source.name = source.name.as_deref().unwrap_or(""),
            media.type = source.media_type,
            media.title = %source.sample_title,
            count = source.titles,
            "Fuente sin extensión en Kaniyomi: sus obras se restauran con un id «backup:»"
        );
    }
    if a.unknown_sources.len() > SOURCES_LOGGED {
        tracing::warn!(
            area = "restore",
            event = "restore.unknown_sources_more",
            count = (a.unknown_sources.len() - SOURCES_LOGGED) as u64,
            "Más fuentes desconocidas, no listadas una a una"
        );
    }
    let counted = [
        ("restore.items_without_url", &a.items_without_url, "Capítulos o episodios sin URL: se omiten"),
        ("restore.titles_without_url", &a.titles_without_url, "Obras sin URL: se omiten"),
        ("restore.history_mismatch", &a.orphan_history, "Historial de capítulos que no están en la copia"),
        ("restore.category_mismatch", &a.missing_category_refs, "Obras con categorías que no existen en la copia: van a «Por defecto»"),
    ];
    for (event, found, message) in counted {
        log_finding(event, found, message);
    }
    let others: serde_json::Map<String, Value> =
        a.trackers.iter().filter(|(id, _)| !matches!(id, 1 | 2)).map(|(id, n)| (format!("tracker_{id}"), json!(n))).collect();
    if !others.is_empty() {
        tracing::info!(
            area = "restore",
            event = "restore.trackers_not_imported",
            key = true,
            count = others.values().filter_map(serde_json::Value::as_u64).sum::<u64>(),
            stats = %serde_json::Value::Object(others),
            "Seguimientos de servicios que Kaniyomi no tiene: no se importan"
        );
    }
}

/// Titles or rows with the same thing to tell, if there are any.
pub fn log_finding(event: &str, found: &Finding, message: &str) {
    if found.count > 0 {
        let samples = Value::Array(found.samples.clone());
        tracing::warn!(area = "restore", event = event, count = found.count, samples = %samples, "{message}");
    }
}

/// A category the database refused.
pub fn log_category(name: &str, media_type: &str, error: &str) {
    tracing::warn!(
        area = "restore",
        event = "restore.category_failed",
        category = name,
        media.type = media_type,
        error = error,
        "Una categoría no se pudo guardar: sus obras van a «Por defecto»"
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::backup::{ParsedBackupAnime, ParsedBackupChapter, ParsedBackupManga, ParsedBackupTracking};

    #[test]
    fn audits_what_a_restore_cannot_carry_over() {
        let manga = |source_id: i64, url: &str| ParsedBackupManga {
            source_id,
            url: url.into(),
            title: format!("T{source_id}"),
            chapters: vec![
                ParsedBackupChapter { url: "/c/1".into(), ..Default::default() },
                ParsedBackupChapter { url: "".into(), ..Default::default() },
            ],
            history: vec![ParsedBackupHistory { url: "/c/404".into(), ..Default::default() }],
            categories: vec![7],
            tracking: vec![ParsedBackupTracking { sync_id: 2, ..Default::default() }],
            favorite: true,
            ..serde_json::from_value(json!({})).unwrap()
        };
        let parsed = ParsedBackup {
            format: "mihon".into(),
            manga: vec![manga(111, "/m/1"), manga(111, ""), manga(222, "/m/3")],
            anime: vec![ParsedBackupAnime { source_id: 333, favorite: false, ..serde_json::from_value(json!({})).unwrap() }],
            manga_sources: BTreeMap::from([(222, "Dead Scans".to_owned())]),
            ..Default::default()
        };
        let a = audit(&parsed, &InstalledSources::from([((true, 333), "apk-anime::x::333".to_owned())]));
        assert_eq!(a.unknown_sources.len(), 2);
        assert_eq!(a.unknown_sources["backup:111"].titles, 2);
        assert_eq!(a.unknown_sources["backup:222"].name.as_deref(), Some("Dead Scans"));
        assert_eq!(a.titles, 4);
        assert_eq!(a.titles_without_url.count, 2, "the second manga and the anime");
        assert_eq!(a.items_without_url.count, 3);
        assert_eq!(a.items_without_url.samples[0], json!({ "media.title": "T111", "source.id": "backup:111", "item.name": "", "index": 1 }));
        assert_eq!(a.orphan_history.count, 3);
        assert_eq!(a.orphan_history.samples[2]["item.url"], "/c/404");
        assert_eq!(a.missing_category_refs.count, 3);
        assert_eq!(a.missing_category_refs.samples[1]["index"], 1);
        assert_eq!(a.trackers, BTreeMap::from([(2, 3)]));
        assert_eq!(a.not_in_library, 1);
    }
}
