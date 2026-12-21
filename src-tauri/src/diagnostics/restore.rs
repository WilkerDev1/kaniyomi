//! What a `.tachibk` restore cannot carry over, worked out from the parsed backup so the restore
//! itself stays as it is: sources Kaniyomi has no extension for (`backup:<id>`), entries the
//! decoder skipped, chapters without a URL, history pointing at chapters that are not there,
//! categories that do not exist and trackers (not imported).

use std::collections::{BTreeMap, HashSet};

use serde_json::json;

use crate::backup::{self, ParsedBackup, ParsedBackupCategory, ParsedBackupHistory};

/// Unknown sources logged one by one, at most; the rest only count.
const SOURCES_LOGGED: usize = 200;

#[derive(Debug, Default, PartialEq)]
pub struct UnknownSource {
    pub name: Option<String>,
    pub media_type: &'static str,
    pub titles: u64,
    pub sample_title: String,
}

#[derive(Debug, Default, PartialEq)]
pub struct RestoreAudit {
    /// `backup:<id>` → what is known of it.
    pub unknown_sources: BTreeMap<String, UnknownSource>,
    pub titles: u64,
    pub titles_without_url: u64,
    pub items_without_url: u64,
    pub orphan_history: u64,
    pub missing_category_refs: u64,
    pub tracking_entries: u64,
    pub trackers: BTreeMap<i32, u64>,
    pub not_in_library: u64,
}

fn orphans(urls: &HashSet<&str>, history: &[ParsedBackupHistory]) -> u64 {
    history.iter().filter(|h| !h.url.is_empty() && !urls.contains(h.url.as_str())).count() as u64
}

fn missing_categories(categories: &[ParsedBackupCategory], refs: &[i64]) -> u64 {
    let known: HashSet<i64> = categories.iter().map(|c| c.order).collect();
    refs.iter().filter(|r| !known.contains(r)).count() as u64
}

pub fn audit(parsed: &ParsedBackup) -> RestoreAudit {
    let mut a = RestoreAudit::default();
    let mut unknown = |id: i64, name: Option<&str>, anime: bool, title: &str| {
        let mapped = backup::map_source_id_to_kaniyomi(id, name, anime);
        if !mapped.starts_with(backup::BACKUP_SOURCE_PREFIX) {
            return;
        }
        let slot = a.unknown_sources.entry(mapped).or_insert_with(|| UnknownSource {
            name: name.map(str::to_owned),
            media_type: if anime { "anime" } else { "manga" },
            sample_title: title.to_owned(),
            ..Default::default()
        });
        slot.titles += 1;
    };
    for m in &parsed.manga {
        let name = m.source_name.as_deref().or_else(|| parsed.manga_sources.get(&m.source_id).map(String::as_str));
        unknown(m.source_id, name, false, &m.title);
    }
    for an in &parsed.anime {
        let name = an.source_name.as_deref().or_else(|| parsed.anime_sources.get(&an.source_id).map(String::as_str));
        unknown(an.source_id, name, true, &an.title);
    }
    for m in &parsed.manga {
        a.titles += 1;
        a.titles_without_url += u64::from(m.url.trim().is_empty());
        a.not_in_library += u64::from(!m.favorite);
        a.items_without_url += m.chapters.iter().filter(|c| c.url.trim().is_empty()).count() as u64;
        let urls: HashSet<&str> = m.chapters.iter().map(|c| c.url.as_str()).collect();
        a.orphan_history += orphans(&urls, &m.history);
        a.missing_category_refs += missing_categories(&parsed.manga_categories, &m.categories);
        a.tracking_entries += m.tracking.len() as u64;
        for t in &m.tracking {
            *a.trackers.entry(t.sync_id).or_default() += 1;
        }
    }
    for an in &parsed.anime {
        a.titles += 1;
        a.titles_without_url += u64::from(an.url.trim().is_empty());
        a.not_in_library += u64::from(!an.favorite);
        a.items_without_url += an.episodes.iter().filter(|e| e.url.trim().is_empty()).count() as u64;
        let urls: HashSet<&str> = an.episodes.iter().map(|e| e.url.as_str()).collect();
        a.orphan_history += orphans(&urls, &an.history);
        a.missing_category_refs += missing_categories(&parsed.anime_categories, &an.categories);
        a.tracking_entries += an.tracking.len() as u64;
        for t in &an.tracking {
            *a.trackers.entry(t.sync_id).or_default() += 1;
        }
    }
    a
}

/// Logs the audit inside the current `restore` span (which carries `run.id`).
pub fn log_audit(parsed: &ParsedBackup, a: &RestoreAudit) {
    for warning in &parsed.warnings {
        tracing::warn!(
            area = "restore",
            event = "restore.entry_skipped",
            error.kind = "backup.malformed",
            reason = %warning,
            backup.format = %parsed.format,
            "Entrada de la copia ilegible, se omitió"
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
    let counted: [(&str, u64, &str); 4] = [
        ("restore.items_without_url", a.items_without_url, "Capítulos o episodios sin URL: se omiten"),
        ("restore.titles_without_url", a.titles_without_url, "Obras sin URL"),
        ("restore.history_mismatch", a.orphan_history, "Historial de capítulos que no están en la copia"),
        ("restore.category_mismatch", a.missing_category_refs, "Obras con categorías que no existen en la copia: van a «Por defecto»"),
    ];
    for (event, count, message) in counted {
        if count > 0 {
            tracing::warn!(area = "restore", event = event, count = count, "{message}");
        }
    }
    if a.tracking_entries > 0 {
        let stats: serde_json::Map<String, serde_json::Value> =
            a.trackers.iter().map(|(id, n)| (format!("tracker_{id}"), json!(n))).collect();
        tracing::info!(
            area = "restore",
            event = "restore.trackers_not_imported",
            key = true,
            count = a.tracking_entries,
            stats = %serde_json::Value::Object(stats),
            "Los seguimientos de la copia no se importan: vuelve a vincular AniList o MyAnimeList"
        );
    }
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
        let a = audit(&parsed);
        assert_eq!(a.unknown_sources.len(), 3);
        assert_eq!(a.unknown_sources["backup:111"].titles, 2);
        assert_eq!(a.unknown_sources["backup:222"].name.as_deref(), Some("Dead Scans"));
        assert_eq!(a.unknown_sources["backup:333"].media_type, "anime");
        assert_eq!(a.titles, 4);
        assert_eq!(a.titles_without_url, 2, "the second manga and the anime");
        assert_eq!(a.items_without_url, 3);
        assert_eq!(a.orphan_history, 3);
        assert_eq!(a.missing_category_refs, 3);
        assert_eq!(a.trackers, BTreeMap::from([(2, 3)]));
        assert_eq!(a.not_in_library, 1);
    }
}
