//! Kaniyomi Tauri v2 plugin for native Android features: in-app APK self-updates, a fullscreen
//! Media3 ExoPlayer video player (`KaniyomiPlayerActivity`), the Back button, and running Aniyomi /
//! Mihon extension APKs (`ApkExtensionHost`).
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
#[cfg(any(test, target_os = "android"))]
mod failure;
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
            commands::player_capabilities,
            commands::minimize_app,
            commands::install_apk_extension,
            commands::uninstall_apk_extension,
            commands::list_apk_extensions,
            commands::apk_source_call,
            commands::get_apk_source_preferences,
            commands::set_apk_source_preference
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

    #[cfg(not(target_os = "android"))]
    #[test]
    fn desktop_extension_fallback_is_graceful() {
        use tauri::async_runtime::block_on;

        let installer = AndroidInstaller::<tauri::test::MockRuntime>::new();
        assert!(installer.minimize_app().is_ok());
        assert!(block_on(installer.list_apk_extensions()).unwrap().is_empty());

        let install = |apk_path: &str, pkg: &str| {
            let req = InstallApkExtensionRequest {
                apk_path: apk_path.into(),
                pkg: pkg.into(),
                ..Default::default()
            };
            block_on(installer.install_apk_extension(req))
        };
        assert!(matches!(install(" ", ""), Err(Error::EmptyPath)));
        assert!(matches!(install("/tmp/a.apk", ""), Err(Error::UnsupportedPlatform)));
        assert!(matches!(install("", "a.b"), Err(Error::UnsupportedPlatform)));

        let uninstall = |pkg: &str| block_on(installer.uninstall_apk_extension(pkg.into()));
        assert!(matches!(uninstall(" "), Err(Error::EmptyPackage)));
        assert!(matches!(uninstall("a.b"), Err(Error::UnsupportedPlatform)));

        let call = |source_id: &str, action: &str| {
            let req = ApkSourceCallRequest {
                source_id: source_id.into(),
                action: action.into(),
                ..Default::default()
            };
            block_on(installer.apk_source_call(req))
        };
        assert!(matches!(call("", "popular"), Err(Error::EmptySourceCall)));
        assert!(matches!(call("apk-anime::a.b::1", ""), Err(Error::EmptySourceCall)));
        assert!(matches!(call("apk-anime::a.b::1", "popular"), Err(Error::UnsupportedPlatform)));

        let get = |source_id: &str| block_on(installer.get_apk_source_preferences(source_id.into(), false));
        assert!(matches!(get(" "), Err(Error::EmptySourceCall)));
        assert!(matches!(get("apk-anime::a.b::1"), Err(Error::UnsupportedPlatform)));

        let set = |source_id: &str, id: &str| {
            let req = SetApkSourcePreferenceRequest {
                source_id: source_id.into(),
                id: id.into(),
                value: json!(true),
            };
            block_on(installer.set_apk_source_preference(req))
        };
        assert!(matches!(set("", "key"), Err(Error::EmptySourceCall)));
        assert!(matches!(set("apk-anime::a.b::1", ""), Err(Error::EmptySourceCall)));
        assert!(matches!(set("apk-anime::a.b::1", "key"), Err(Error::UnsupportedPlatform)));
    }

    #[test]
    fn extension_requests_serialize_for_kotlin() {
        let install = InstallApkExtensionRequest {
            apk_path: "/data/user/0/app/cache/ext.apk".into(),
            pkg: "eu.kanade.tachiyomi.animeextension.es.animemovil".into(),
            name: "AnimeMovil".into(),
            media_type: "anime".into(),
            icon_url: Some("https://x/icon.png".into()),
            ..Default::default()
        };
        assert_eq!(
            serde_json::to_value(&install).unwrap(),
            json!({
                "apkPath": "/data/user/0/app/cache/ext.apk",
                "pkg": "eu.kanade.tachiyomi.animeextension.es.animemovil",
                "name": "AnimeMovil",
                "mediaType": "anime",
                "iconUrl": "https://x/icon.png",
            })
        );

        let call = ApkSourceCallRequest {
            source_id: "apk-manga::a.b::1".into(),
            action: "search".into(),
            params: ApkSourceCallParams {
                page: Some(2),
                query: Some("uno".into()),
                ..Default::default()
            },
        };
        assert_eq!(
            serde_json::to_value(&call).unwrap(),
            json!({
                "sourceId": "apk-manga::a.b::1",
                "action": "search",
                "params": { "page": 2, "query": "uno" },
            })
        );
    }

    #[test]
    fn extension_responses_deserialize_kotlin_payloads() {
        let source = json!({
            "id": "apk-anime::a.b::6969", "name": "Uno", "type": "anime", "lang": "es",
            "version": "14.3", "baseUrl": "https://x", "supportsLatest": true, "nsfw": false,
            "sourceOrigin": "apk", "apkPkg": "a.b"
        });
        let mut broken = source.clone();
        broken["error"] = json!("La extensión no es compatible");

        let res: InstallApkExtensionResponse =
            serde_json::from_value(json!({ "installed": true, "sources": [source] })).unwrap();
        assert!(res.installed);
        assert_eq!(res.sources[0].media_type, "anime");
        // The frontend receives the same shape.
        assert_eq!(serde_json::to_value(&res.sources[0]).unwrap(), source);

        let list: ApkSourceList =
            serde_json::from_value(json!({ "sources": [source, broken] })).unwrap();
        assert_eq!(list.sources.len(), 2);
        assert!(list.sources[0].error.is_none() && list.sources[1].error.is_some());

        let call: ApkSourceCallResponse =
            serde_json::from_value(json!({ "result": [{ "url": "/1" }] })).unwrap();
        assert_eq!(call.result, json!([{ "url": "/1" }]));
    }

    #[test]
    fn source_preferences_cross_the_bridge_unchanged() {
        for value in [json!("https://x"), json!(["a", "b"]), json!(false), json!(30), json!(null)] {
            let req = SetApkSourcePreferenceRequest {
                source_id: "apk-manga::a.b::1".into(),
                id: "address".into(),
                value: value.clone(),
            };
            assert_eq!(
                serde_json::to_value(&req).unwrap(),
                json!({ "sourceId": "apk-manga::a.b::1", "id": "address", "value": value })
            );
        }

        let refused = json!({
            "accepted": false, "message": "Invalid URL",
            "preferences": [{ "id": "address", "type": "text", "value": "" }]
        });
        let change: ApkSourcePreferenceChange = serde_json::from_value(refused.clone()).unwrap();
        assert!(!change.accepted && change.message.as_deref() == Some("Invalid URL"));
        assert_eq!(serde_json::to_value(&change).unwrap(), refused);

        let open: ApkSourcePreferences = serde_json::from_value(json!({ "preferences": [] })).unwrap();
        assert_eq!(open.preferences, json!([]));

        let configurable: ApkSourceMeta = serde_json::from_value(json!({
            "id": "apk-manga::a.b::1", "name": "Uno", "type": "manga", "lang": "all", "version": "1.6.3",
            "baseUrl": "", "supportsLatest": true, "nsfw": false, "sourceOrigin": "apk", "apkPkg": "a.b",
            "configurable": true
        }))
        .unwrap();
        assert!(configurable.configurable);
        assert_eq!(serde_json::to_value(&configurable).unwrap()["configurable"], json!(true));
    }
}
