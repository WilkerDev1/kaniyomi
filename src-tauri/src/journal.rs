//! Copy of what the renderer keeps in `localStorage`. The webview writes that to disk late (seconds,
//! or minutes after many writes), so what changed just before the app was closed came back as it was.
//! Here it is on disk at once; when it starts, the renderer puts back what its storage lost.

use rusqlite::{params, OptionalExtension};
use serde::{Deserialize, Serialize};

use crate::db::{Database, DbResult};

/// `value`: `None` for a removed key. `stamp`: order of the writes, always growing.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct JournalEntry {
    pub key: String,
    pub value: Option<String>,
    pub stamp: i64,
}

impl Database {
    /// The last write of each key wins, whatever the order they arrive in.
    pub fn journal_write(&self, entries: &[JournalEntry]) -> DbResult<()> {
        self.with(|c| {
            let tx = c.unchecked_transaction()?;
            {
                let mut put = tx.prepare_cached(
                    "INSERT INTO storage_journal (key, value, stamp) VALUES (?1, ?2, ?3)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value, stamp = excluded.stamp
                     WHERE excluded.stamp > storage_journal.stamp",
                )?;
                for entry in entries {
                    put.execute(params![entry.key, entry.value, entry.stamp])?;
                }
            }
            tx.commit()
        })
    }

    /// What was written after `after`, oldest first.
    pub fn journal_read(&self, after: i64) -> DbResult<Vec<JournalEntry>> {
        self.with(|c| {
            // Almost always nothing was lost: one read of the index says so.
            let last: Option<i64> = c.query_row("SELECT MAX(stamp) FROM storage_journal", [], |r| r.get(0)).optional()?.flatten();
            if last.unwrap_or(0) <= after {
                return Ok(Vec::new());
            }
            c.prepare("SELECT key, value, stamp FROM storage_journal WHERE stamp > ?1 ORDER BY stamp")?
                .query_map([after], |r| Ok(JournalEntry { key: r.get(0)?, value: r.get(1)?, stamp: r.get(2)? }))?
                .collect()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::AppSettings;

    fn entry(key: &str, value: Option<&str>, stamp: i64) -> JournalEntry {
        JournalEntry { key: key.into(), value: value.map(Into::into), stamp }
    }

    #[test]
    fn it_gives_back_only_what_came_after_the_last_known_write() {
        let db = Database::open_in_memory(AppSettings::defaults("/tmp/kaniyomi-ext".into())).unwrap();
        assert!(db.journal_read(0).unwrap().is_empty());
        db.journal_write(&[entry("prefs", Some("1"), 10), entry("bookmarks", Some("[]"), 11)]).unwrap();
        db.journal_write(&[entry("prefs", Some("2"), 12), entry("session", None, 13)]).unwrap();
        assert_eq!(db.journal_read(11).unwrap(), [entry("prefs", Some("2"), 12), entry("session", None, 13)]);
        assert_eq!(db.journal_read(0).unwrap().len(), 3);
        assert!(db.journal_read(13).unwrap().is_empty());
    }

    #[test]
    fn a_late_older_write_never_replaces_a_newer_one() {
        let db = Database::open_in_memory(AppSettings::defaults("/tmp/kaniyomi-ext".into())).unwrap();
        db.journal_write(&[entry("prefs", Some("new"), 20)]).unwrap();
        db.journal_write(&[entry("prefs", Some("old"), 19)]).unwrap();
        assert_eq!(db.journal_read(0).unwrap(), [entry("prefs", Some("new"), 20)]);
    }
}
