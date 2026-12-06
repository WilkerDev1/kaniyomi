//! Typed HTTP errors that can travel through `anyhow::Result` (e.g. out of a
//! `spawn_blocking` DB closure) and are mapped back to a status code by
//! `api::ApiError`. Anything that is *not* an `HttpError` becomes a 500.

use axum::http::StatusCode;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HttpError {
    pub status: StatusCode,
    pub message: String,
}

impl std::fmt::Display for HttpError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.status, self.message)
    }
}

impl std::error::Error for HttpError {}

fn err(status: StatusCode, msg: impl Into<String>) -> anyhow::Error {
    HttpError { status, message: msg.into() }.into()
}

pub fn bad_request(msg: impl Into<String>) -> anyhow::Error {
    err(StatusCode::BAD_REQUEST, msg)
}
pub fn unauthorized(msg: impl Into<String>) -> anyhow::Error {
    err(StatusCode::UNAUTHORIZED, msg)
}
pub fn forbidden(msg: impl Into<String>) -> anyhow::Error {
    err(StatusCode::FORBIDDEN, msg)
}
pub fn not_found(msg: impl Into<String>) -> anyhow::Error {
    err(StatusCode::NOT_FOUND, msg)
}
pub fn conflict(msg: impl Into<String>) -> anyhow::Error {
    err(StatusCode::CONFLICT, msg)
}
