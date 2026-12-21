//! What a copy has, to ask the user before restoring it. There is no database here: looking into a
//! file cannot change anything.

use std::collections::{BTreeMap, HashSet};

use crate::backup::{self, ParsedBackup, ParsedBackupHistory};
use crate::db::{self, BackupTitle, InstalledSources};
use crate::models::{BackupContents, BackupSourceUse};

/// `installed`: extensions of this device, whose ids take the place of `backup:<id>`.
pub fn contents(parsed: &ParsedBackup, installed: &InstalledSources) -> BackupContents {
    let mut out = BackupContents {
        format: parsed.format.clone(),
        created_at: Some(parsed.created_at).filter(|at| *at > 0),
        repos: [&parsed.manga_extension_repos, &parsed.anime_extension_repos]
            .into_iter()
            .flatten()
            .filter(|repo| db::repo_index_url(repo, parsed.format == backup::FORMAT_KANIYOMI).is_some())
            .count(),
        settings: parsed.settings.is_some(),
        source_settings: parsed.source_settings.as_ref().and_then(|v| v.as_object()).map_or(0, |map| map.len()),
        logins: parsed.logins.as_ref().map(backup::Logins::kinds).unwrap_or_default(),
        foreign_settings: parsed.foreign_settings,
        damaged: parsed.faults.iter().filter(|f| f.item.is_none()).count(),
        ..Default::default()
    };
    for categories in [&parsed.manga_categories, &parsed.anime_categories] {
        let names: HashSet<&str> = categories.iter().map(|c| c.name.trim()).filter(|name| !db::is_default_category(name)).collect();
        out.categories += names.len();
    }
    let mut sources = BTreeMap::new();
    let mut source = |anime: bool, id: i64, name: Option<&str>| {
        let (source_id, _) = db::backup_identity(id, name, "", anime);
        let source_id = match installed.get(&(anime, id)) {
            Some(here) if source_id.starts_with(backup::BACKUP_SOURCE_PREFIX) => here.clone(),
            _ => source_id,
        };
        let label = parsed.source_labels.get(&source_id).map(String::as_str).or(name).unwrap_or_default().trim();
        // Our own copies put the id where the others put the name.
        let label = if label == source_id || label.starts_with("kaniyomi:") { "" } else { label };
        let entry = sources
            .entry(source_id.clone())
            .or_insert_with(|| BackupSourceUse {
                source_id,
                media_type: if anime { "anime" } else { "manga" },
                name: label.to_owned(),
                titles: 0,
            });
        entry.titles += 1;
    };
    for m in &parsed.manga {
        let read = m.chapters.iter().map(|c| (c.url.as_str(), c.read || c.last_page_read > 0));
        let rows = count_rows(read, &m.history);
        count_title(&mut out, false, m.favorite, rows);
        out.bookmarks += m.chapters.iter().filter(|c| c.bookmark && !c.url.is_empty()).count();
        let title = BackupTitle::new(String::new(), String::new(), "manga", "", None);
        out.tracking += m.tracking.iter().filter(|t| db::restored_tracking(&title, t).is_some()).count();
        source(false, m.source_id, m.source_name.as_deref());
    }
    for a in &parsed.anime {
        let seen = a.episodes.iter().map(|e| (e.url.as_str(), e.seen || e.last_second_seen > 0 || e.total_seconds > 0));
        let rows = count_rows(seen, &a.history);
        count_title(&mut out, true, a.favorite, rows);
        out.bookmarks += a.episodes.iter().filter(|e| e.bookmark && !e.url.is_empty()).count();
        let title = BackupTitle::new(String::new(), String::new(), "anime", "", None);
        out.tracking += a.tracking.iter().filter(|t| db::restored_tracking(&title, &(*t).into()).is_some()).count();
        source(true, a.source_id, a.source_name.as_deref());
    }
    out.sources = sources.into_values().collect();
    out
}

fn count_title(out: &mut BackupContents, anime: bool, favorite: bool, rows: usize) {
    out.progress += rows;
    match (favorite, anime) {
        (true, true) => out.anime += 1,
        (true, false) => out.manga += 1,
        (false, _) => out.outside += usize::from(rows > 0),
    }
}

/// Rows of progress that the restore would write: those opened, and those only the history names.
fn count_rows<'a>(items: impl Iterator<Item = (&'a str, bool)>, history: &'a [ParsedBackupHistory]) -> usize {
    let mut urls: HashSet<&str> = items.filter(|(_, opened)| *opened).map(|(url, _)| url).collect();
    urls.extend(history.iter().map(|h| h.url.as_str()));
    urls.remove("");
    urls.len()
}
