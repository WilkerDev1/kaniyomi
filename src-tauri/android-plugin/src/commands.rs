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
