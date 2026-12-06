const COMMANDS: &[&str] = &["install_apk", "can_request_package_installs"];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .android_path("android")
        .build();
}
