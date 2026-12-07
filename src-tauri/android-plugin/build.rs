const COMMANDS: &[&str] = &[
    "install_apk",
    "can_request_package_installs",
    "play_video",
    "player_capabilities",
    "minimize_app",
    "install_apk_extension",
    "uninstall_apk_extension",
    "list_apk_extensions",
    "apk_source_call",
    "get_apk_source_preferences",
    "set_apk_source_preference",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
