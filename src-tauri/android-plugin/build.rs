const COMMANDS: &[&str] = &[
    "install_apk",
    "can_request_package_installs",
    "play_video",
    "player_capabilities",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
