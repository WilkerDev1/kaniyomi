use serde::{ser::Serializer, Serialize};

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    /// Returned on every non-Android target (Linux, Windows, macOS, iOS).
    #[error("Android only")]
    UnsupportedPlatform,
    #[error("APK path must not be empty")]
    EmptyPath,
    #[error("Video URL must not be empty")]
    EmptyUrl,
    #[error("Extension package must not be empty")]
    EmptyPackage,
    #[error("Source id and action must not be empty")]
    EmptySourceCall,
    #[cfg(target_os = "android")]
    #[error(transparent)]
    PluginInvoke(#[from] tauri::plugin::mobile::PluginInvokeError),
    /// The extension host refused a call; the text is already meant for the user.
    #[cfg(target_os = "android")]
    #[error("{0}")]
    Extension(String),
}

impl Serialize for Error {
    fn serialize<S>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(&self.to_string())
    }
}
