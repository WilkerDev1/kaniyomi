//! What an extension threw. Kotlin rejects a call with the text for the user, and Tauri drops anything
//! else that comes with it, so the exception travels at the end of that text, behind a mark. Here it is
//! taken off and logged (see `ExtensionErrors.kt`).

use serde::Deserialize;

/// `FAILURE_MARK` in `ExtensionErrors.kt`.
const MARK: char = '\u{1e}';

#[derive(Debug, Default, PartialEq, Deserialize)]
pub(crate) struct Failure {
    /// The extension's method that failed: `a.b.C.method(C.kt:12)`.
    #[serde(default)]
    pub at: Option<String>,
    /// The root cause and its first frames, then what wrapped it.
    #[serde(default)]
    pub stack: String,
}

/// The text for the user, without the mark, and the exception.
pub(crate) fn split(text: &str) -> (&str, Option<Failure>) {
    match text.split_once(MARK) {
        Some((message, detail)) => (message, serde_json::from_str(detail).ok()),
        None => (text, None),
    }
}

/// Logs the exception behind `text`, if there is one, and returns the text for the user.
pub(crate) fn report(text: &str, op: &str, source_id: Option<&str>) -> String {
    let (message, failure) = split(text);
    if let Some(failure) = failure {
        tracing::warn!(
            area = "extension",
            event = "extension.call_failed",
            source.id = source_id,
            op,
            code.function = failure.at.as_deref(),
            error = message,
            error.stack = failure.stack.as_str(),
            "Una extensión falló"
        );
    }
    message.to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_exception_travels_behind_the_text_and_never_reaches_the_user() {
        // As `withFailure` writes it; `ExtensionErrorsTest.kt` checks the other half.
        let text = "La extensión falló: boom\u{1e}{\"at\":\"a.b.C.parse(C.kt:12)\",\"stack\":\"java.lang.IllegalStateException: boom\\n\\tat a.b.C.parse(C.kt:12)\"}";
        let (message, failure) = split(text);
        assert_eq!(message, "La extensión falló: boom");
        let failure = failure.unwrap();
        assert_eq!(failure.at.as_deref(), Some("a.b.C.parse(C.kt:12)"));
        assert!(failure.stack.starts_with("java.lang.IllegalStateException"));
        assert_eq!(report(text, "popular", Some("apk-manga::a.b::1")), "La extensión falló: boom");
        assert_eq!(split("sin detalle"), ("sin detalle", None));
        assert_eq!(split("cortado\u{1e}{\"at\""), ("cortado", None));
    }
}
