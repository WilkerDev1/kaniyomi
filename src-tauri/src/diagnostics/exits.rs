//! How the app ended before, as Android tells it at the next start: a crash of native code or a kill
//! for lack of memory leaves nothing else behind.

use kaniyomi_android_installer::ProcessExit;
use serde_json::json;

pub fn log(exits: &[ProcessExit]) {
    for exit in exits {
        let (kind, what) = match exit.reason.as_str() {
            "crash" | "native-crash" | "init-failure" => ("app.crash", "se cerró por un error"),
            "anr" => ("app.not_responding", "dejó de responder"),
            "low-memory" | "excessive-resources" => ("app.low_memory", "la cerró Android por falta de memoria"),
            _ => ("app.killed", "la cerró el sistema"),
        };
        let stats = json!({ "at": exit.at, "status": exit.status, "foreground": exit.foreground, "memoryMb": exit.pss_kb / 1024 });
        let error = format!("{} (status {}) {}", exit.reason, exit.status, exit.description.as_deref().unwrap_or_default());
        let error = error.trim_end();
        macro_rules! record {
            ($level:ident) => {
                tracing::$level!(
                    area = "app",
                    event = "app.process_exit",
                    key = true,
                    reason = exit.reason.as_str(),
                    stats = %stats,
                    error,
                    error.kind = kind,
                    error.stack = exit.trace.as_deref(),
                    "La vez anterior, la app {what}"
                )
            };
        }
        // Android closes what waits in the background whenever it needs the memory: that is normal.
        if kind == "app.crash" || kind == "app.not_responding" {
            record!(error)
        } else if exit.foreground {
            record!(warn)
        } else {
            record!(info)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::diagnostics::{capture, store::Level};

    #[test]
    fn each_end_says_when_and_why() {
        let _log = capture::start();
        let exit = |reason: &str, foreground| ProcessExit { reason: reason.into(), at: 1_790_000_000_000, foreground, status: 11, description: Some("SIGSEGV token=abcdef123456".into()), pss_kb: 700_000, trace: (reason == "anr").then(|| "\"main\" prio=5\n  at a.b.C.d(C.kt:1)".into()) };
        log(&[exit("native-crash", true), exit("anr", true), exit("low-memory", true), exit("low-memory", false)]);
        let got = capture::of("app.process_exit");
        let kinds: Vec<_> = got.iter().map(|e| (e.level, e.error.as_ref().unwrap().kind.as_str())).collect();
        assert_eq!(kinds, [(Level::Error, "app.crash"), (Level::Error, "app.not_responding"), (Level::Warn, "app.low_memory"), (Level::Info, "app.low_memory")]);
        assert_eq!(got[0].context["stats"], json!({ "at": 1_790_000_000_000i64, "status": 11, "foreground": true, "memoryMb": 683 }));
        assert!(got[1].error.as_ref().unwrap().stack.as_deref().unwrap().contains("a.b.C.d"));
        assert!(!format!("{got:?}").contains("abcdef123456"));
    }
}
