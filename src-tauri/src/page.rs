//! The page runs in a process of its own that Android may end while the app lives on. The plugin opens
//! another page (`PageProcess.kt`); this remembers it, for the log and for whoever has to know that the
//! page that asked for something is no longer there to hear the answer.

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

use kaniyomi_android_installer::PageDeath;
use serde_json::json;

#[derive(Default)]
pub struct PageLife {
    deaths: AtomicU32,
    /// How many of them the pages opened so far know about.
    known: AtomicU32,
    recovered: AtomicBool,
}

impl PageLife {
    pub fn died(&self, death: &PageDeath) {
        self.deaths.fetch_add(1, Ordering::SeqCst);
        let (kind, why) = if death.crashed { ("app.page_crash", "falló") } else { ("app.low_memory", "lo cerró Android para recuperar memoria") };
        let then = match death.action.as_str() {
            "reopened" => "se abre otra vez",
            "waiting" => "se abrirá al volver a la app",
            "stopped" => "ha pasado varias veces seguidas: no se abre más hasta que se pida",
            _ => "la app se estaba cerrando",
        };
        let stats = json!({ "foreground": death.foreground, "deaths": death.deaths });
        let error = format!("render process gone (crashed: {})", death.crashed);
        macro_rules! record {
            ($level:ident) => {
                tracing::$level!(
                    area = "app",
                    event = "app.page_gone",
                    key = true,
                    reason = death.action.as_str(),
                    stats = %stats,
                    error,
                    error.kind = kind,
                    "El proceso de la página {why}: {then}"
                )
            };
        }
        // For lack of memory, in the background, it is as normal as closing the app there.
        if death.crashed || death.action == "stopped" {
            record!(error)
        } else if death.foreground {
            record!(warn)
        } else {
            record!(info)
        }
    }

    pub fn deaths(&self) -> u32 {
        self.deaths.load(Ordering::SeqCst)
    }

    /// A page starts loading.
    pub fn opened(&self) {
        let deaths = self.deaths();
        self.recovered.store(self.known.swap(deaths, Ordering::SeqCst) != deaths, Ordering::SeqCst);
    }

    /// The current page took the place of one that died.
    pub fn recovered(&self) -> bool {
        self.recovered.load(Ordering::SeqCst)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diagnostics::{capture, store::Level};

    fn death(crashed: bool, foreground: bool, action: &str) -> PageDeath {
        PageDeath { crashed, foreground, deaths: 1, action: action.into() }
    }

    #[test]
    fn only_the_page_opened_after_a_death_took_its_place() {
        let _log = capture::start();
        let page = PageLife::default();
        page.opened();
        assert!(!page.recovered());
        page.died(&death(false, false, "waiting"));
        assert!(!page.recovered(), "there is no page yet");
        page.opened();
        assert!(page.recovered());
        // Android recreates the activity, or the page reloads itself: nothing died.
        page.opened();
        assert!(!page.recovered());
        assert_eq!(page.deaths(), 1);
    }

    #[test]
    fn each_death_says_why_and_what_comes_next() {
        let _log = capture::start();
        let page = PageLife::default();
        for (crashed, foreground, action) in [(true, true, "reopened"), (false, true, "reopened"), (false, false, "waiting"), (false, true, "stopped")] {
            page.died(&death(crashed, foreground, action));
        }
        let got = capture::of("app.page_gone");
        let seen: Vec<_> = got.iter().map(|e| (e.level, e.error.as_ref().unwrap().kind.as_str(), e.context["reason"].as_str().unwrap())).collect();
        assert_eq!(
            seen,
            [
                (Level::Error, "app.page_crash", "reopened"),
                (Level::Warn, "app.low_memory", "reopened"),
                (Level::Info, "app.low_memory", "waiting"),
                (Level::Error, "app.low_memory", "stopped"),
            ]
        );
        assert_eq!(got[0].context["stats"], json!({ "foreground": true, "deaths": 1 }));
    }
}
