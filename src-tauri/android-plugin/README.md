# kaniyomi-android-installer

Local Tauri v2 plugin for Kaniyomi's native Android features: **in-app APK self-updates** and a
**fullscreen video player** (see [Native video player](#native-video-player)).

Self-updates (Android 8–16):
`REQUEST_INSTALL_PACKAGES` + per-app "install unknown apps" consent → `FileProvider`
`content://` URI → `ACTION_VIEW` (`application/vnd.android.package-archive`) → system installer.

On every non-Android target it compiles to a no-op: `install_apk` returns `Err("Android only")`,
`can_request_package_installs` returns `{ granted: false }`. So the wiring below needs no `cfg`.

## Wiring (2 lines)

`src-tauri/Cargo.toml` → `[dependencies]`:

```toml
kaniyomi-android-installer = { path = "android-plugin" }
```

`src-tauri/src/lib.rs` → on the `tauri::Builder`:

```rust
.plugin(kaniyomi_android_installer::init())
```

To call it from the frontend, also add `"kaniyomi-android-installer:default"` to the
`permissions` array in `src-tauri/capabilities/*.json`.

## Usage

Rust:

```rust
use kaniyomi_android_installer::AndroidInstallerExt;

let res = app.android_installer().install_apk(apk_path)?; // InstallApkResponse
if res.needs_permission { /* settings screen opened; retry when the user comes back */ }
let ok = app.android_installer().can_request_package_installs()?.granted;
```

Frontend:

```ts
import { invoke } from "@tauri-apps/api/core";

const { granted } = await invoke<{ granted: boolean }>(
  "plugin:kaniyomi-android-installer|can_request_package_installs",
);
const res = await invoke<{ launched: boolean; needsPermission: boolean; message?: string }>(
  "plugin:kaniyomi-android-installer|install_apk",
  { filePath },
);
```

## Where to save the APK

`FileProvider` only exposes these directories (`android/src/main/res/xml/kaniyomi_update_paths.xml`):

- `<cacheDir>/updates/` (preferred — e.g. Tauri `appCacheDir()` + `updates/`)
- `<filesDir>/updates/`

Any other path is rejected with a clear error.

## Responses

| Case | Result |
|---|---|
| Installer launched | `{ launched: true, needsPermission: false }` |
| Permission missing (opens `ACTION_MANAGE_UNKNOWN_APP_SOURCES`) | `{ launched: false, needsPermission: true, message: "Activa el permiso…" }` |
| File missing / outside `updates/` / no installer | rejected (error string) |
| Desktop / iOS | `Err("Android only")` |

## Native video player

`KaniyomiPlayerActivity` plays HLS and progressive files with Media3 ExoPlayer, custom request
headers and external VTT / SRT / ASS / TTML subtitles. `play_video` resolves when it is closed.

```rust
let caps = app.android_installer().player_capabilities()?; // { available, backend, version }
let res = app.android_installer().play_video(PlayVideoRequest { url, title, ..Default::default() }).await?;
// res.position_sec, res.duration_sec, res.completed; res.ok == false → res.error
```

From the frontend the request is the `req` argument:
`invoke("plugin:kaniyomi-android-installer|play_video", { req: { url, title, … } })`.

- Left / right vertical swipe: brightness / volume. Double tap: −10 s / +10 s (center: play/pause).
- On-screen: speed (tap cycles 0.5×–2×, long press resets), +85 s, rotate, lock.
- `completed` means at least 85 % was reached. Closing while loading returns the requested start.
- Outside Android `play_video` fails with "Android only" and the backend is `webview`.
- **Cleartext:** the library sets the app's `networkSecurityConfig`. Release builds allow `http://`
  only for `127.0.0.1` / `localhost` (Kaniyomi's proxy); debug builds allow it everywhere, for the
  dev server. Other `http://` videos must go through the proxy, otherwise `ok` is `false`.

## Notes

- The provider authority is `${applicationId}.kaniyomi.fileprovider`. It uses a tiny subclass
  (`KaniyomiUpdateFileProvider`) rather than `androidx.core.content.FileProvider` directly, so the
  manifest merger can't clash with another FileProvider from the app or other plugins.
- Android library: `compileSdk 36`, `minSdk 26`, `androidx.core:core-ktx:1.13.1`,
  `androidx.media3:*:1.5.1`.
- `cargo check` / `cargo test` run on Linux; `cargo check --target aarch64-linux-android` checks the
  mobile bridge.
