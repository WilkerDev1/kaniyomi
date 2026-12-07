use tauri::{command, AppHandle, Runtime};

use crate::{models::*, AndroidInstallerExt, Result};

#[command]
pub(crate) async fn install_apk<R: Runtime>(
    app: AppHandle<R>,
    file_path: String,
) -> Result<InstallApkResponse> {
    app.android_installer().install_apk(file_path)
}

#[command]
pub(crate) async fn can_request_package_installs<R: Runtime>(
    app: AppHandle<R>,
) -> Result<CanRequestPackageInstallsResponse> {
    app.android_installer().can_request_package_installs()
}

#[command]
pub(crate) async fn play_video<R: Runtime>(
    app: AppHandle<R>,
    req: PlayVideoRequest,
) -> Result<PlayVideoResponse> {
    app.android_installer().play_video(req).await
}

#[command]
pub(crate) async fn player_capabilities<R: Runtime>(
    app: AppHandle<R>,
) -> Result<PlayerCapabilitiesResponse> {
    app.android_installer().player_capabilities()
}

#[command]
pub(crate) async fn minimize_app<R: Runtime>(app: AppHandle<R>) -> Result<()> {
    app.android_installer().minimize_app()
}

#[command]
pub(crate) async fn install_apk_extension<R: Runtime>(
    app: AppHandle<R>,
    req: InstallApkExtensionRequest,
) -> Result<InstallApkExtensionResponse> {
    app.android_installer().install_apk_extension(req).await
}

#[command]
pub(crate) async fn uninstall_apk_extension<R: Runtime>(
    app: AppHandle<R>,
    pkg: String,
) -> Result<()> {
    app.android_installer().uninstall_apk_extension(pkg).await
}

#[command]
pub(crate) async fn list_apk_extensions<R: Runtime>(
    app: AppHandle<R>,
) -> Result<Vec<ApkSourceMeta>> {
    app.android_installer().list_apk_extensions().await
}

#[command]
pub(crate) async fn apk_source_call<R: Runtime>(
    app: AppHandle<R>,
    req: ApkSourceCallRequest,
) -> Result<serde_json::Value> {
    app.android_installer().apk_source_call(req).await
}

#[command]
pub(crate) async fn get_apk_source_preferences<R: Runtime>(
    app: AppHandle<R>,
    source_id: String,
    refresh: Option<bool>,
) -> Result<serde_json::Value> {
    app.android_installer().get_apk_source_preferences(source_id, refresh.unwrap_or(false)).await
}

#[command]
pub(crate) async fn set_apk_source_preference<R: Runtime>(
    app: AppHandle<R>,
    req: SetApkSourcePreferenceRequest,
) -> Result<ApkSourcePreferenceChange> {
    app.android_installer().set_apk_source_preference(req).await
}
