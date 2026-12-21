# kaniyomi-android-installer

Local Tauri v2 plugin for Kaniyomi's native Android features: **in-app APK self-updates**, a
**fullscreen video player** (see [Native video player](#native-video-player)), the
[**Back button**](#back-button) and [**Aniyomi / Mihon extensions**](#aniyomi--mihon-extensions).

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

## Saving files

Android's WebView ignores downloads without an error. `save_file` (`SaveFileRequest`) opens the system
picker, copies the file at `path` to the place the user chose and answers `{ saved }`: `false` when they
closed the picker. Only from Rust; the page uses `saveFile` in `src/lib/saveFile.ts`.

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

## Back button

Back (button or gesture) never closes the app. It calls `window.__kaniyomiHandleBack()`, or
dispatches `kaniyomi:android-back` on `window` when that function is missing or throws. To leave,
the page calls `minimize_app`, which sends the app to the background. Outside Android
`minimize_app` does nothing.

Android replaces the activity, and its WebView, when the text size or the color palette change, and the
page starts again. Tauri only passes the first WebView to a plugin's `load`, so this one also takes them
from `onWebViewHistoryChanged`.

## System bars

The page is drawn behind the status and navigation bars. `AndroidInstaller::set_system_bars(dark)`
gives them light icons over a dark page and dark icons over a light one. The plugin also writes their
sizes to `--native-inset-top`, `-right`, `-bottom` and `-left` on `<html>`, because `env(safe-area-inset-*)`
does not include the navigation bar in many WebViews, and what the keyboard covers to `--native-inset-ime`. Outside Android it does nothing.

## Aniyomi / Mihon extensions

Runs the APKs of Aniyomi (anime) and Mihon (manga) repositories inside Kaniyomi.

```rust
let req = InstallApkExtensionRequest { apk_path, pkg, name, media_type: "anime".into(), ..Default::default() };
let sources = app.android_installer().install_apk_extension(req).await?.sources; // Vec<ApkSourceMeta>
let all = app.android_installer().list_apk_extensions().await?;
let page = app.android_installer().apk_source_call(ApkSourceCallRequest {
    source_id: sources[0].id.clone(), // apk-anime::<pkg>::<id> or apk-manga::<pkg>::<id>
    action: "search".into(),
    params: ApkSourceCallParams { query: Some("naruto".into()), page: Some(1), ..Default::default() },
}).await?;
app.android_installer().uninstall_apk_extension(pkg).await?;
```

| `action` | `params` | Result (types of `shared/types.ts`) |
|---|---|---|
| `popular`, `latest` | `page` | `{ items: MediaItem[], hasNextPage }` |
| `search` | `query`, `page` | `{ items: MediaItem[], hasNextPage }` |
| `details` | `media_url` | `MediaItem` |
| `chapters` | `media_url` | `ChapterOrEpisode[]` |
| `pages` (manga) | `chapter_url` | `MangaPageImage[]` |
| `videos` (anime) | `episode_url` | `VideoSource[]` |

- Pass each `url` back exactly as received: it only means something to its source, and is often
  relative. Send the returned `headers` when fetching images and videos.
- Errors are messages in Spanish for the user. A call fails after two minutes without an answer.
- The APK is copied to `<filesDir>/apk-extensions/`, so `apk_path` can be a temporary file. With an
  empty `apk_path`, the extension `pkg` already installed as an Android app is copied instead.
- **Trust:** an extension runs with all of Kaniyomi's permissions, so only APKs signed by Keiyoushi or
  Yuzono run, whether they are added here or installed as Android apps. To accept another repository,
  add its `signingKeyFingerprint` to `TRUSTED_SIGNERS` in `ApkExtensionLoader.kt`. An update signed by
  someone else than the installed version is rejected.
- The previous version is kept until its update has loaded, and comes back if that fails or the app dies.
- An extension that stops working stays in the list as one entry with `error`.
- Finding extensions installed as apps needs `QUERY_ALL_PACKAGES`, which Google Play restricts.
- Outside Android the list is empty and the other calls fail with "Android only".

A site that answers with a Cloudflare challenge fails with an error that says so: Kaniyomi does not
solve them, see `CloudflareInterceptor`.

### Settings of a source

A source with `configurable` has settings of its own, such as the address of a server:

```rust
let rows = app.android_installer().get_apk_source_preferences(source_id.clone(), false).await?; // SourcePreference[]
let change = app.android_installer().set_apk_source_preference(SetApkSourcePreferenceRequest {
    source_id, id: "address".into(), value: json!("https://example.com"),
}).await?; // accepted, message, preferences
```

- The extension builds its screen with the real `androidx.preference`, which is never shown:
  `SourcePreferenceScreen` describes it as JSON and applies the changes, calling the extension's
  listeners. Values go to the `source_<id>` file, with upstream's keys and types.
- Any change may alter other rows, so every answer brings them all. An extension may also change them
  later, e.g. when a login ends: read them again with `refresh` set to `true`.
- After a change the sources are created again before their next call, as if the app had restarted.
- Opening the screen saves nothing, while upstream saves every default.
- Supported: text, list, multiple choice, switch, checkbox, slider, category, and rows that only inform
  or react to a tap. A `DialogPreference` of the extension's own is listed as `unsupported`.

Not supported: solving Cloudflare challenges, torrents, separate audio tracks, images that the extension
descrambles while downloading, and sites without HTTPS.

The code extensions call is adapted from Aniyomi and Mihon, see [NOTICE](NOTICE). The library versions
in `android/build.gradle.kts` are the minimum that current extensions need.

## Notes

- The provider authority is `${applicationId}.kaniyomi.fileprovider`. It uses a tiny subclass
  (`KaniyomiUpdateFileProvider`) rather than `androidx.core.content.FileProvider` directly, so the
  manifest merger can't clash with another FileProvider from the app or other plugins.
- Android library: `compileSdk 36`, `minSdk 26`, `androidx.core:core-ktx:1.13.1`,
  `androidx.media3:*:1.5.1`, and the libraries extensions use.
- The 64-bit native libraries support 16 KiB pages. For that, QuickJS comes from the fork Mihon uses,
  which is only on JitPack; `build.gradle.kts` adds that repository for this module alone.
- `cargo check` / `cargo test` run on Linux; `cargo check --target aarch64-linux-android` checks the
  mobile bridge.
