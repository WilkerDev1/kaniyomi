//! Kaniyomi Tauri v2 plugin for native Android features: in-app APK self-updates and a
//! fullscreen Media3 ExoPlayer video player (`KaniyomiPlayerActivity`).
//!
//! Android: `FileProvider` content URI + `ACTION_VIEW` installer intent, gated by
//! `REQUEST_INSTALL_PACKAGES` / "install unknown apps" (API 26+).
//! Every other target compiles to a no-op that reports "Android only".

use tauri::{
    plugin::{Builder, TauriPlugin},
    Manager, Runtime,
};

mod commands;
mod error;
mod models;

#[cfg(not(target_os = "android"))]
mod desktop;
#[cfg(target_os = "android")]
mod mobile;

pub use error::{Error, Result};
pub use models::*;

#[cfg(not(target_os = "android"))]
pub use desktop::AndroidInstaller;
#[cfg(target_os = "android")]
pub use mobile::AndroidInstaller;

/// Plugin name used for IPC (`plugin:kaniyomi-android-installer|install_apk`) and ACL
/// (`kaniyomi-android-installer:default`). Must match the crate name.
pub const PLUGIN_NAME: &str = "kaniyomi-android-installer";

/// Extension trait: `app.android_installer().install_apk(path)`.
pub trait AndroidInstallerExt<R: Runtime> {
    fn android_installer(&self) -> &AndroidInstaller<R>;
}

impl<R: Runtime, T: Manager<R>> AndroidInstallerExt<R> for T {
    fn android_installer(&self) -> &AndroidInstaller<R> {
        self.state::<AndroidInstaller<R>>().inner()
    }
}

/// Registers the plugin: `tauri::Builder::default().plugin(kaniyomi_android_installer::init())`.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new(PLUGIN_NAME)
        .invoke_handler(tauri::generate_handler![
            commands::install_apk,
            commands::can_request_package_installs,
            commands::play_video,
            commands::player_capabilities
        ])
        .setup(|app, api| {
            #[cfg(target_os = "android")]
            let installer = mobile::init(app, api)?;
            #[cfg(not(target_os = "android"))]
            let installer = desktop::init(app, api)?;
            app.manage(installer);
            Ok(())
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn plugin_name_matches_crate_name() {
        assert_eq!(PLUGIN_NAME, env!("CARGO_PKG_NAME"));
    }

    #[test]
    fn request_serializes_camel_case() {
        let req = InstallApkRequest {
            file_path: "/data/user/0/app/cache/updates/kaniyomi.apk".into(),
        };
        assert_eq!(
            serde_json::to_value(&req).unwrap(),
            json!({ "filePath": "/data/user/0/app/cache/updates/kaniyomi.apk" })
        );
    }

    #[test]
    fn response_deserializes_kotlin_payloads() {
        let ok: InstallApkResponse =
            serde_json::from_value(json!({ "launched": true, "needsPermission": false })).unwrap();
        assert_eq!(
            ok,
            InstallApkResponse { launched: true, needs_permission: false, message: None }
        );

        let perm: InstallApkResponse = serde_json::from_value(json!({
            "launched": false,
            "needsPermission": true,
            "message": "Activa el permiso para instalar aplicaciones desconocidas y vuelve a intentar."
        }))
        .unwrap();
        assert!(perm.needs_permission && !perm.launched && perm.message.is_some());

        let granted: CanRequestPackageInstallsResponse =
            serde_json::from_value(json!({ "granted": true })).unwrap();
        assert!(granted.granted);
    }

    #[test]
    fn errors_serialize_as_strings() {
        assert_eq!(Error::UnsupportedPlatform.to_string(), "Android only");
        assert_eq!(serde_json::to_value(Error::UnsupportedPlatform).unwrap(), json!("Android only"));
    }

    #[cfg(not(target_os = "android"))]
    #[test]
    fn desktop_fallback_is_graceful() {
        let installer = AndroidInstaller::<tauri::test::MockRuntime>::new();
        assert!(matches!(
            installer.install_apk("/tmp/kaniyomi.apk".into()),
            Err(Error::UnsupportedPlatform)
        ));
        assert!(matches!(installer.install_apk("  ".into()), Err(Error::EmptyPath)));
        assert_eq!(
            installer.can_request_package_installs().unwrap(),
            CanRequestPackageInstallsResponse { granted: false }
        );
        assert_eq!(
            serde_json::to_value(installer.player_capabilities().unwrap()).unwrap(),
            json!({ "available": false, "backend": "webview" })
        );
        let play = |url: &str| {
            let req = PlayVideoRequest { url: url.into(), ..Default::default() };
            tauri::async_runtime::block_on(installer.play_video(req))
        };
        assert!(matches!(play("https://x/v.m3u8"), Err(Error::UnsupportedPlatform)));
        assert!(matches!(play(" "), Err(Error::EmptyUrl)));
    }

    #[test]
    fn play_request_serializes_for_kotlin() {
        let req = PlayVideoRequest {
            url: "https://x/v.m3u8".into(),
            title: "Serie".into(),
            headers: Some([("Referer".to_string(), "https://x/".to_string())].into()),
            start_position_sec: Some(61.5),
            subtitles: Some(vec![PlayVideoSubtitle {
                url: "https://x/es.vtt".into(),
                lang: "es".into(),
                label: "Español".into(),
            }]),
            ..Default::default()
        };
        assert_eq!(
            serde_json::to_value(&req).unwrap(),
            json!({
                "url": "https://x/v.m3u8",
                "title": "Serie",
                "headers": { "Referer": "https://x/" },
                "startPositionSec": 61.5,
                "subtitles": [{ "url": "https://x/es.vtt", "lang": "es", "label": "Español" }],
            })
        );
    }

    #[test]
    fn play_response_deserializes_kotlin_payloads() {
        let res: PlayVideoResponse = serde_json::from_value(json!({
            "ok": true, "positionSec": 1300, "durationSec": 1440.5, "completed": true,
            "backend": "exoplayer"
        }))
        .unwrap();
        assert!(res.ok && res.completed && res.error.is_none());
        assert_eq!((res.position_sec, res.duration_sec), (1300.0, 1440.5));
    }
}
