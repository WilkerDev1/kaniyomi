# Kaniyomi — Auditoría del fork de Aniyomi + hoja de ruta de migración total a Rust

> **Fecha:** 2026-12-05 · **Autor:** sub-agente de investigación (auditoría de arquitectura)
> **Alcance:** `/home/ishiro/Proyectos/2_Personales/aniyomi` (rama `feat/kaniyomi-mihon-pb`, base `v0.18.2.1`) y `/home/ishiro/Proyectos/2_Personales/kaniyomi` (Tauri v2 + `sync-server`).
> **Método:** lectura directa del código local, sondeo HTTP de cada dependencia en JitPack/Maven Central, `readelf` sobre los `.so` de cada AAR (alineación de 16 KB), decodificación del `index.pb` real de Keiyoushi y `gh api` contra los repos upstream. Todo lo que aparece como "verificado" se comprobó así; lo que no, va marcado como **(no verificado)**.

---

## 0. Resumen ejecutivo (TL;DR)

| # | Hallazgo | Severidad | Evidencia |
|---|---|---|---|
| 1 | **El soporte `index.pb` de la rama no muestra ninguna extensión de Keiyoushi.** El `index.pb` real tiene **1724 extensiones y todas son lib `1.6`**. `toStoreExtensions()` descarta todo lo que no esté entre `1.4` y `1.5`, así que la lista sale vacía. Los tests pasan porque usan datos sintéticos `1.4`/`1.5`. | **P0 bloqueante** | `app/.../extension/manga/api/MangaExtensionApi.kt:197`, `MangaExtensionLoader.kt:56-57`; el fixture `domain/src/test/resources/extensionrepo/keiyoushi-index.pb` decodificado da `{'1.6': 1724}` |
| 2 | **`FlexibleAdapter` da 404 en JitPack**, así que el build limpio se rompe. Mihon lo arregló el 2026-09-12 cambiando a `eu.davidea:flexible-adapter:5.1.0` (Maven Central). | **P0 build** | `gradle/libs.versions.toml:60`; `curl` a JitPack → `404`; Mihon commit `737fdbfbf` |
| 3 | **Seis `.so` sin alinear a 16 KB** (requisito de Android 15+ y de Google Play desde nov-2025): `libtorrserver.so`, `libffmpegkit.so`, `libffmpegkit_abidetect.so`, `libquickjs.so`, `libimagedecoder.so` y `libarchive-jni.so`. Para casi todos ya hay versión alineada (verificado con `readelf`). | **P0 runtime** | §1.4 |
| 4 | **Aniyomi upstream está archivado** (`archived: true`, último push 2026-09-14). Mihon va por **v0.21.3** y su `tachiyomix` (antes `extensions-lib`) ya está en **1.7.0-pr1**, que **elimina RxJava, `ParsedHttpSource` y todas las APIs `fetch*`**. | Estratégico | `gh api repos/aniyomiorg/aniyomi`; `mihonapp/tachiyomix/CHANGELOG.md` |
| 5 | **Deriva de trackers:** Shikimori se mudó a `shikimori.io` (`.one` responde **301**, lo que rompe el POST de OAuth). Mihon pasó Kitsu a GraphQL (Algolia sigue vivo por ahora) y hace AniList/Kitsu/Shikimori con Apollo. Los esquemas OAuth `aniyomi://` chocan con Aniyomi si ambas apps están instaladas. | P1 | `ShikimoriApi.kt:251`; `curl` → `301 → shikimori.io` |
| 6 | **Kaniyomi desktop:** `src-tauri` usa `rusqlite 0.32` y `sync-server` usa `0.37`. Así **no pueden compartir un workspace de Cargo** (conflicto `links = "sqlite3"`). Es lo primero que hay que unificar para extraer `kaniyomi-core`. | P0 de Track B | `src-tauri/Cargo.toml`, `sync-server/Cargo.toml` |
| 7 | **Hay precedentes que conviene copiar en lugar de reinventar:** **Mangayomi ya ejecuta fuentes Aidoku (WASM) en Rust** con `wasmi 2.0` + `scraper` (`rust/src/aidoku_wasm/*`). **Seanime abandonó Tauri por Electron** (v3.0.0) para tener un reproductor `libmpv` embebido. Suwayomi ya soporta `index.pb` y lib `1.3–1.6` (sin 1.7). | Arquitectura | §2 |

**Recomendación en una frase:** mantener el fork Android solo en modo mantenimiento (P0: FlexibleAdapter, lib 1.6 de manga, 16 KB y Shikimori; esfuerzo ≈ 2 semanas). Invertir el grueso del esfuerzo en un workspace Rust `kaniyomi-core` cuyo runtime de extensiones de largo plazo sea **WASM (`wasmi`/`wasmtime`, ABI compatible con Aidoku)**, con JS embebido (`rquickjs`) como puente para las extensiones TS actuales y Suwayomi como puente para las APK de Mihon. Para el vídeo: `libmpv` nativo en desktop y `hls.js` como fallback.

---

## 1. Auditoría del fork `aniyomi` (v0.18.2.1 + `feat/kaniyomi-mihon-pb`)

### 1.1 Estado del repo

- Rama: `feat/kaniyomi-mihon-pb`. Hay **un solo commit propio** sobre `v0.18.2.1`: `9a503f467 feat: Kaniyomi rebrand + Mihon index.pb manga extension stores` (45 archivos, +621/−190).
- `applicationId = "com.ishiroart.kaniyomi"`, `versionName = "0.18.2.1"`, `versionCode = 132` (`app/build.gradle.kts`).
- Remotos: `origin = WilkerDev1/aniyomi`, `upstream = aniyomiorg/aniyomi`. **El upstream está archivado** (`gh api repos/aniyomiorg/aniyomi` → `archived: true`, `pushed_at: 2026-09-14`). La última release es `v0.18.2.1` (2026-09-14), cuyo único cambio es *"Added support for extensions-lib v17"*.

### 1.2 Toolchain y SDK: Aniyomi frente a Mihon v0.21 y Anikku

| Componente | Aniyomi fork (local) | Mihon `main` (v0.21.3) | Anikku `master` | Archivo local |
|---|---|---|---|---|
| Gradle | **8.13** | **9.9.3** | — | `gradle/wrapper/gradle-wrapper.properties` |
| AGP | **8.9.1** | **9.5.3** | 8.13.2 | `gradle/androidx.versions.toml` |
| Kotlin | 2.4.0 | 2.5.0 | 2.4.20 | `gradle/kotlinx.versions.toml` |
| Compose BOM | 2025.10.01 | 2026.12.00 | 2026.02.00 | `gradle/compose.versions.toml` |
| compileSdk / targetSdk / minSdk | 36 / 36 / 26 | **37.2** / 36 / 26 | 36 / 36 / 26 | `buildSrc/.../AndroidConfig.kt` |
| NDK | 27.1.12297006 | 29.0.14206865 | — | ídem |
| JDK toolchain | 17 | 17 | — | `gradle/gradle-daemon-jvm.properties` |
| OkHttp | 5.4.0 | 5.5.1 | 5.3.2 | `gradle/libs.versions.toml` |
| kotlinx.serialization | 1.9.0 | 1.13.0 | — | `kotlinx.versions.toml` |
| kotlinx.coroutines | 1.10.2 | 1.11.0 | 1.11.0 | ídem |
| SQLDelight | 2.0.2 | 2.4.1 | 2.2.1 | `libs.versions.toml` |
| Coil | 3.1.0 | 3.6.3 | — | ídem |
| jsoup | 1.22.2 | 1.24.1 | — | ídem |
| Navegación / DI | Voyager 2.2.21 + Injekt (JitPack) | **Navigation3 1.2.2 + Metro 1.6.1** + Injekt `uy.kohesive` 1.16.1 | Voyager 1.1.0-beta03 | ídem |
| RxJava 1 | 1.3.8 | 1.3.8 (solo por compatibilidad con lib 1.4) | 1.3.8 | `libs.versions.toml:18` |
| QuickJS | `app.cash.quickjs:0.9.2` (abandonado) | `com.github.zhanghai.quickjs-java:547f5b1597` | igual que Mihon | `libs.versions.toml:29` |
| GraphQL de trackers | JSON hecho a mano | **Apollo 5.2.0** | — | — |

**Requisitos de host de `tachiyomix 1.7.0-pr1`** (CHANGELOG oficial): Kotlin ≥ **2.4.21**, coroutines ≥ **1.11.0**, serialization ≥ **1.13.0**, OkHttp ≥ **5.5.1**, jsoup ≥ **1.24.1**. **El fork no cumple ninguno**, así que en cuanto Keiyoushi publique extensiones 1.7 harán falta estos bumps.

### 1.3 Dependencias rotas o muertas (sondeo HTTP real, 2026-12-05)

| Dependencia | Coordenada actual | Estado | Reemplazo verificado |
|---|---|---|---|
| **FlexibleAdapter** | `com.github.arkon.FlexibleAdapter:flexible-adapter:c8013533` (`libs.versions.toml:60`, usado en `app/build.gradle.kts:276`) | **404 en JitPack** | `eu.davidea:flexible-adapter:5.1.0` → **200 en Maven Central**. Es lo que usan Mihon (commit `737fdbfbf`, 2026-09-12, *"Switch to upstream FlexibleAdapter — Upstream published to Maven Central"*) y Anikku. |
| compose-stable-marker | `com.github.skydoves:compose-stable-marker:1.0.5` (`compileOnly` en `domain/build.gradle.kts:34`) | 404 en JitPack, **200 en Maven Central** | Resuelve porque `mavenCentral()` va antes que JitPack. Sin acción, pero frágil. |
| image-decoder | `com.github.tachiyomiorg:image-decoder:41c059e540` | 200, **sin alinear a 16 KB** | `ca.mpreg:imagedecoder:18` (Maven Central, alineado `0x4000`) |
| libarchive | `me.zhanghai.android.libarchive:library:1.1.4` | 200, **sin alinear** | `1.1.7` (alineado) |
| QuickJS | `app.cash.quickjs:quickjs-android:0.9.2` | 200, proyecto abandonado, **sin alinear** | `com.github.zhanghai.quickjs-java:quickjs-android:547f5b1597` (alineado) |
| mpv | `com.github.aniyomiorg:aniyomi-mpv-lib:1.18.n` (JitPack; último push del repo: 2025-10-02) | 200, alineado | Anikku migró a `io.github.secozzi:mpv-android-lib:0.1.14` (**Maven Central**, alineado). Recomendado para quitar dependencia de JitPack. |
| ffmpeg-kit | `com.github.jmir1:ffmpeg-kit:1.18` (solo `AnimeDownloader.kt`) | 200, **`libffmpegkit*.so` sin alinear** | Sin versión alineada publicada. Opciones: recompilar con `-Wl,-z,max-page-size=16384` o descargar HLS sin ffmpeg (remux en mpv/Media3). |
| torrserver | `io.github.secozzi:torrserver:0.1.1` (última en Central) | 200, **`libtorrserver.so` sin alinear** | No existe versión alineada. Hay que recompilar la librería Go (`-ldflags=-extldflags=-Wl,-z,max-page-size=16384`) o mandar un PR upstream. |
| Injekt | `com.github.mihonapp:injekt:91edab2317` (JitPack) | 200 | Mihon: `uy.kohesive.injekt:injekt-core:1.16.1` (Central) |
| unifile, SSIV, DirectionalViewPager, shortcut-plugin, sqlite-android, java-nat-sort | JitPack | 200 hoy | Riesgo JitPack. Mihon ya movió `unifile`/SSIV a nuevos commits. |

> **Riesgo estructural:** `settings.gradle.kts:14,37` declara `maven(url = "https://www.jitpack.io")` tanto para plugins como para dependencias. JitPack purga builds viejos (justo lo que le pasó a FlexibleAdapter), así que cada hash JitPack es una bomba de relojería. Mihon y Anikku están reduciendo JitPack de forma sistemática.

### 1.4 Alineación de páginas de 16 KB (Android 15+/16+)

Se extrajo `jni/arm64-v8a/*.so` de cada AAR de la caché de Gradle y se ejecutó `readelf -lW` (alineación del primer `LOAD`):

| AAR | `.so` | Alineación | Veredicto |
|---|---|---|---|
| aniyomi-mpv-lib 1.18.n | `libmpv.so`, `libplayer.so`, `libpostproc.so`, `libxml2.so` | `0x4000` | ✅ |
| ffmpeg-kit 1.18 | `libav*.so`, `libsw*.so`, `libc++_shared.so` | `0x4000` | ✅ |
| ffmpeg-kit 1.18 | **`libffmpegkit.so`, `libffmpegkit_abidetect.so`** | **`0x1000`** | ❌ |
| torrserver 0.1.1 | `liblibrary.so` | `0x4000` | ✅ |
| torrserver 0.1.1 | **`libtorrserver.so`** | **`0x1000`** | ❌ |
| quickjs-android 0.9.2 | **`libquickjs.so`** | **`0x1000`** | ❌ |
| image-decoder 41c059e540 | **`libimagedecoder.so`** | **`0x1000`** | ❌ |
| libarchive 1.1.4 | **`libarchive-jni.so`** | **`0x1000`** | ❌ |
| conscrypt-android 2.5.3 | `libconscrypt_jni.so` | `0x4000` | ✅ |

Candidatos de reemplazo verificados con la misma técnica: `libarchive 1.1.7`, `imagedecoder 18`, `quickjs zhanghai 547f5b1597` y `mpv-android-lib 0.1.14` → todos `0x4000` ✅. AGP 8.9.1 ya alinea el ZIP de las `jniLibs` sin comprimir, así que **el problema está en el ELF y no en el empaquetado**.

Impacto: en dispositivos con kernel de 16 KB (Pixel 8+ en modo 16 KB, y cada vez más hardware de 2026) un `dlopen` de una librería con `0x1000` falla o fuerza el modo de compatibilidad con aviso. El reproductor de torrents, la descarga con ffmpeg, la lectura de CBZ/RAR (libarchive), el decodificador de imágenes y QuickJS (algunas extensiones) quedarían rotos.

### 1.5 Extensiones: el gap exacto entre Aniyomi y Mihon `tachiyomix 1.6/1.7`

#### Manga (`MangaExtensionLoader.kt`)

```kotlin
// aniyomi: app/src/main/java/eu/kanade/tachiyomi/extension/manga/util/MangaExtensionLoader.kt
const val LIB_VERSION_MIN = 1.4          // :56
const val LIB_VERSION_MAX = 1.5          // :57
val libVersion = versionName.substringBeforeLast('.').toDoubleOrNull()   // :264  ← deriva del versionName
```

```kotlin
// mihon: app/src/main/java/eu/kanade/tachiyomi/extension/util/ExtensionLoader.kt
private const val METADATA_EXTENSION_LIB = "tachiyomix.extensionLib"   // :51
private val SUPPORTED_LIB_VERSIONS = listOf(1.4, 1.6)                  // :54
val libVersion = metaData.getFloat(METADATA_EXTENSION_LIB)              // :357 ← lee metadata del manifest
```

Diferencias concretas:

1. **Mecanismo de versión:** Mihon lee los metadatos `tachiyomix.name`, `tachiyomix.extensionLib` y `tachiyomix.contentWarning` del manifest. Aniyomi parsea el `versionName`.
2. **Ventana de versiones:** Mihon acepta `{1.4, 1.6}` (la 1.5 nunca existió en Mihon). Aniyomi acepta `[1.4, 1.5]`.
3. **API de `source-api`** (`aniyomi/source-api/src/commonMain/kotlin/eu/kanade/tachiyomi/source/…`). A Aniyomi le faltan todas las incorporaciones de **1.6.0** (2026-06-28):
   - `Source.getPopularManga/getLatestUpdates/getSearchManga/getPageList/getFilterList` (suspend), y sobre todo **`Source.getMangaUpdate` + `SMangaUpdate`**, que combina detalles y capítulos.
   - `HttpSource.getHomeUrl`, `HttpSource.getImageUrl` (suspend), `SManga.memo`, `SChapter.memo`, `HttpException`, `Call.awaitSuccess`.
   - `NetworkHelper.client` con bypass de Cloudflare por defecto (`cloudflareClient` queda obsoleto).
   - Se elimina `HttpSource.fetchImage`.
4. **1.7.0-pr1** (2026-12-01, todavía pre-release). **Elimina** `fetch*` basados en `Observable`, `ParsedHttpSource`, `xxxRequest/xxxParse`, `rateLimit`, `cloudflareClient` y `Call.asObservable*`. También quita RxJava/RxAndroid y deprecia `CatalogueSource` en favor de `Source`. El *Unreleased* ya añade `SManga.rating/contentRating/trackers/externalLinks/originalLanguage` y `SChapter.thumbnail`.
5. **Formato de índice:** el `index.proto` canónico está en `mihonapp/tachiyomix/index/index.proto` (`Index`, `Contact`, `ExtensionList`, `Extension`, `Resources`, `Source`, `ContentWarning`). Se puede servir en Protobuf o JSON equivalente, opcionalmente con gzip (`index/README.md`). El `repo.json` de Keiyoushi solo apunta a `index_v2: https://github.com/keiyoushi/extensions/raw/repo/index.pb`, y **`index.min.json` legacy contiene solo 2 entradas trampa**: *"Outdated App"* y *"Update to Mihon 0.20.1+"*.

> **Consecuencia directa (P0):** con la rama actual, Keiyoushi muestra **0 extensiones** por `index.pb` (todas son 1.6 y se filtran en `MangaExtensionApi.kt:197`) y solo 2 trampas por la vía legacy. Aunque se relaje el filtro, **instalar una APK 1.6 fallaría** en el loader (`:265`) y, si se saltara esa validación, en tiempo de ejecución (métodos `getMangaUpdate`/`getHomeUrl` inexistentes → `AbstractMethodError`/`NoSuchMethodError`). Además, `StoreExtensionMappingTest.kt` valida con datos sintéticos `1.4`/`1.5` y por eso no detecta el problema. Hace falta un test con el fixture real `keiyoushi-index.pb`.

#### Anime (`AnimeExtensionLoader.kt`)

- Aniyomi: `SUPPORTED_LIB_VERSIONS = listOf(14.0, 16.0, 17.0)` (`:53`), con metadata `aniyomix.extensionLib`. La rama solo añadió `17.0`.
- `aniyomiorg/extensions-lib`: tags `16`, `17-rc1`, `17-rc2`, `v17` (último commit 2026-09-14, *"extensions-lib v17"*). Después del archivo ya no habrá 18.
- **Anikku** (`komikku-app/anikku`, activo, push 2026-12-03): `LIB_VERSION_MIN = 12`, `LIB_VERSION_MAX = 16`. **Todavía no soporta 17.**
- Repo de anime vivo (`yuzono/anime-repo` → redirige a `mojuru/anime-repo`): **248 extensiones = 180 en lib 14 + 68 en lib 16; 0 en lib 17**. Hoy el ecosistema anime sigue en 14/16.
- `ParsedAnimeHttpSource` está marcado `@Deprecated` (`source-api/.../animesource/online/ParsedAnimeHttpSource.kt:17`). Es la misma trayectoria que siguió `ParsedHttpSource` en Mihon (deprecado en 1.6 y eliminado en 1.7).

#### RxJava 1 y FlexibleAdapter en el código

- `import rx.*` en **11 archivos**, 7 de ellos en `source-api` (`AnimeSource.kt`, `AnimeCatalogueSource.kt`, `AnimeHttpSource.kt`, `MangaSource.kt`, `CatalogueSource.kt`, `HttpSource.kt`, `util/RxExtension.kt`). No se puede quitar mientras se carguen extensiones 1.4/14/16.
- FlexibleAdapter está solo en **8 archivos** de la cola de descargas: `ui/download/{manga,anime}/*Download{Adapter,Item,HeaderItem,HeaderHolder}.kt`. Mihon ya la reescribió en Compose (`app/.../ui/download/DownloadQueueScreen.kt` + `DownloadQueueViewModel.kt`) y en su árbol no queda ninguna referencia a `davidea`.

### 1.6 Trackers: deriva de APIs

| Tracker | Aniyomi fork | Mihon `main` | Estado verificado | Acción |
|---|---|---|---|---|
| **Shikimori** | `BASE_URL = "https://shikimori.one"` (`ShikimoriApi.kt:251`) | `https://shikimori.io` (commit `3fd76e4f9` *"Fix Shikimori URL"*, 2026-07-02) + GraphQL (`db095c87a`) | `shikimori.one` → **301 → shikimori.io**. Un POST a `/oauth/token` que pase por un 301 se reintenta como GET en OkHttp, así que **el login/refresh de OAuth se rompe**. | **P0/P1:** cambiar el dominio |
| **Kitsu** | REST `kitsu.app/api/edge/` + Algolia (`KitsuApi.kt:433`, `:261`, `:292`) | GraphQL `kitsu.app/api/graphql` con Apollo (`31d3c2371`, 2026-08-22) | Hoy REST y `algolia-keys` responden 200. Upstream ya migró, así que lo viejo es deuda técnica. | P2 |
| **AniList** | `graphql.anilist.co`, `CLIENT_ID = "5338"` (`AnilistApi.kt:570-571`) | Igual endpoint, con Apollo (`ec614bb4c`) | 200 | Sin urgencia |
| **MyAnimeList** | `api.myanimelist.net/v2` | Igual | (no verificado con token) | Sin urgencia |
| **Bangumi** | `api.bgm.tv`, `bgm.tv/oauth/*` | Igual | — | Sin urgencia |
| **Simkl** | `api.simkl.com` | No existe en Mihon | Anikku arregló *"simkl not fetching last watched time"* (2026-08-24) | Hacer cherry-pick desde Anikku (P2) |
| Nuevos en Mihon | — | `comick`, `hikka`, `mangabaka` | — | Opcional |

**Colisión de OAuth/deep links:** el manifest registra `aniyomi://{myanimelist,anilist,bangumi,shikimori,simkl}-auth` y `aniyomi://add-repo` (`AndroidManifest.xml:82-94, 252-258`). Con `com.ishiroart.kaniyomi` y Aniyomi instalados a la vez, Android mostrará un selector o enviará el callback a la app equivocada. Además, los `CLIENT_ID` pertenecen a las apps OAuth registradas por Aniyomi, así que **Kaniyomi debería registrar sus propios clientes** (`kaniyomi://…`).

### 1.7 WebView, Cloudflare y red

- Mihon 1.6 traslada la responsabilidad del bypass de Cloudflare al host (`NetworkHelper.client` debe resolverlo por defecto). El fork sigue con el modelo `cloudflareClient` separado.
- `compose-webview 0.33.6` es igual que en Mihon. Mihon añadió `androidx-webkit 1.18.0`, que el fork no declara.
- En desktop, Suwayomi resuelve WebView/Cloudflare con **KCEF** (Chromium embebido: `AndroidCompat/.../webkit/KcefWebViewProvider.kt`, `server/.../KcefWebView.kt`). Aun así tiene incidencias abiertas como la #2260 (captcha de MangaFire) y la #2271 (*"RuntimeException: Stub!"*), que muestran los límites de emular Android.

---

## 2. Cómo lo resuelven los proyectos activos en 2026 (verificado con `gh api`)

| Proyecto | Estado | Lenguaje | Último push | Release |
|---|---|---|---|---|
| `mihonapp/mihon` | activo | Kotlin | 2026-12-05 | v0.21.3 (2026-10-25) |
| `mihonapp/tachiyomix` (ex `extensions-lib`, el nombre redirige) | activo | Kotlin | 2026-12-05 | 1.6.0, 1.7.0-pr1 |
| `komikku-app/anikku` | activo | Kotlin | 2026-12-03 | v0.2.0 (2026-09-11) |
| `Suwayomi/Suwayomi-Server` | activo | Kotlin/Java | 2026-12-03 | v2.4.2373 (2026-11-21) |
| `5rahim/seanime` | activo | Go + TS | 2026-11-21 | v3.10.5 (2026-11-21) |
| `Aidoku/Aidoku` | activo | Swift | 2026-11-30 | v0.9.1 (2026-11-30) |
| `kodjodevf/mangayomi` | **404 (el repo ya no existe)** | — | — | Fork activo: `Schnitzel5/mangayomi` (v0.9.9+127, push 2026-10-17) |
| `syncyomi/syncyomi` | activo | Go | 2026-12-05 | — |

### 2.1 Mihon v0.21.x

- **Índice v2:** `data/src/main/java/mihon/data/extension/service/ExtensionStoreService.kt` detecta el formato por el primer byte (`0x7B` `{` → JSON, en otro caso Protobuf con `kotlinx.serialization.protobuf`) y gzip por los *magic bytes*. Sigue la cadena `repo.json` → `index_v2`, y `index.min.json` → `repo.json`, para compatibilidad. El modelo es `NetworkExtensionStore` con `@ProtoNumber(1..5, 101, 102)`. Tu `repo_parsers.rs` de Kaniyomi replica exactamente estos números de campo; **verificado contra los bytes reales**.
- **Lib:** `SUPPORTED_LIB_VERSIONS = listOf(1.4, 1.6)`, leída del manifest.
- **Build:** build-logic incluido en `gradle/build-logic` con plugins `mihon.plugins.*`. Las versiones de SDK salen de `gradle/mihon.versions.toml` (`android-sdk-compile = "37.2"`, `target = "36"`, `min = "26"`, `ndk = "29.0.14206865"`).
- **Modernización:** Navigation3 + Metro (DI en tiempo de compilación) en lugar de Voyager, Apollo para trackers GraphQL, cola de descargas en Compose (sin FlexibleAdapter) y el plugin `android-kmp-library` (camino hacia KMP).
- **RxJava:** sigue en el catálogo (1.3.8) solo para cargar extensiones 1.4. Con 1.7 se elimina del API de extensiones.

### 2.2 Anikku (komikku-app), el fork de anime activo

- Base Komikku/Mihon. Loader anime `LIB_VERSION 12–16` (sin 17). Sigue con Voyager y RxJava.
- **mpv:** `io.github.secozzi:mpv-android-lib:0.1.14` (Maven Central, 16 KB OK). Integra `animiru/feature/mpvfiles` (editor de `mpv.conf`/`input.conf`/scripts Lua), botones personalizados y ajustes de decoder.
- **TorrServer:** `data/torrentServer/service/TorrentServerService.kt`.
- **Sync:** `SyncYomiSyncService.kt` + `GoogleDriveSyncService.kt` + `WebDavSyncService.kt` (`data/sync/service/`).
- **Merges upstream:** hace cherry-picks puntuales de Animiru/Aniyomi (por ejemplo *"Fix simkl…"* referenciando `animiruorg/animiru#198`) y bumps vía Renovate. **No hace merge masivo de Mihon.**
- `quickjs` usa el fork de zhanghai y FlexibleAdapter usa `eu.davidea:5.1.0`. Las dos soluciones se pueden copiar tal cual.

### 2.3 Suwayomi-Server (desktop ejecutando APKs)

- `server/.../manga/impl/util/PackageTools.kt` hace **APK → `dex2jar` (`com.googlecode.d2j`, v2.4.39) → JAR → `URLClassLoader`**. Los stubs Android vienen de `AndroidCompat` (`AndroidCompat/getAndroid.sh` descarga `android.jar`) y WebView sobre **KCEF**.
- Lib: `LIB_VERSION_MIN = 1.3`, `LIB_VERSION_MAX = 1.6` con metadatos `tachiyomix.*`. **No soporta 1.7** (y 1.7 exige OkHttp 5.5.1, que Suwayomi ya usa: `okhttp = "5.5.1" # Major version is locked by Tachiyomi extensions`).
- **`index.pb`:** soportado (`manga/impl/extension/github/NetworkExtensionStore.kt` con `@ProtoNumber`, más `ExtensionStoreService.kt`).
- **Solo manga**, sin anime. JVM 21, Kotlin 2.4.21, Javalin 7, Exposed 1.4, graphql-kotlin 11.
- Tiene cliente **SyncYomi** (`global/impl/sync/SyncYomiSyncService.kt`).
- ⚠️ Incidencia de seguridad #2434 (abierta): *"REST Extension Install/Uninstall Endpoints Skip the Multi-User Permission Checks, Enabling Arbitrary Code Execution"*. Es el riesgo inherente de ejecutar APKs arbitrarios en el servidor.
- **Lección para Kaniyomi:** la integración actual por GraphQL (`src-tauri/src/suwayomi.rs`) es el camino correcto para dar compatibilidad con APKs de Mihon **sin** reimplementar Dalvik. Hay que tratarla como puente opcional y no como runtime principal.

### 2.4 Mangayomi (Dart/Flutter + Rust): el precedente más relevante

- El repo original `kodjodevf/mangayomi` **devuelve 404**. El código vive en `Schnitzel5/mangayomi`.
- **Motores de extensión** (`lib/eval/`): `javascript` (QuickJS vía `flutter_qjs`, fork de kodjodevf), `dart` (intérprete `d4rt`), `lnreader`, **`aidoku`** y **`mihon`**.
- **Fuentes Aidoku en Rust**: `rust/src/aidoku_wasm/{interpreter,host_net,host_html,host_js,host_std,host_canvas,memory,postcard,selector,store}.rs` sobre **`wasmi = "2.0.0"`** + **`scraper 0.27`** + `reqwest 0.13`, expuesto a Dart con `flutter_rust_bridge 2.13`. Es exactamente la pieza que Kaniyomi necesita en Rust, y es código abierto que se puede estudiar o portar (comprobar la licencia antes de copiar).
- **Extensiones Mihon:** `lib/eval/mihon/service.dart` las delega a un **`androidProxyServer`** externo (`POST $androidProxyServer/dalvik` con `"method": "getPopular…"`), es decir, un dispositivo o emulador Android que ejecuta la APK. Es la misma idea que el puente Suwayomi.
- **Vídeo:** `media_kit` (libmpv) en todas las plataformas. **Sync:** propio (`lib/services/sync/*`). El `mangayomi-server` de Schnitzel5 está archivado ("DEPRECATED").

### 2.5 Seanime (Go + Web + Electron)

- **Extensiones:** JS/TS ejecutadas en **goja** (motor JS puro de Go) con transpilación **esbuild** (`internal/extension_repo/goja_*.go`). Tipos: `manga_provider`, `onlinestream_provider`, `anime_torrent_provider`, `custom_source` y `plugin` con hooks. Incluye intérprete Go (`yaegi`) para plugins.
- **Vídeo:** reproductores externos (`internal/mediaplayers/{mpv,mpvipc,vlc,mpchc,iina}`), transcodificación HLS en servidor con ffmpeg (`internal/mediastream/{transcode,directplay}.go`) y, desde **v3.9.0**, un **reproductor embebido libmpv** (`@mpv-prism/electron`, `seanime-denshi/src/main/mpv-core.ts`, `internal/mpvcore`) con *"Hardware-accelerated rendering directly in the app viewport… Flawless codec and subtitle support"*.
- **Desktop:** en **v3.0.0**: *"Seanime Denshi (based on Electron) replaces Seanime Desktop (based on Tauri)"*. El changelog anuncia el cambio junto con el nuevo reproductor embebido, pero no explica el motivo. Que sea por los límites de códecs y MSE de WebKitGTK en Linux (HEVC/AV1, ASS) es una **inferencia (no verificado)**. **Es una advertencia directa para Kaniyomi-Tauri** (ver §3.B.4).
- **Social/sync:** `internal/nakama/*` (salas, watch parties host/peer, compartir biblioteca). Es el equivalente funcional del `social.rs` del `sync-server`.

### 2.6 Aidoku (iOS): el modelo WASM de referencia

- Las fuentes se escriben en **Rust** con el SDK `Aidoku/aidoku-rs` (crate `aidoku` 0.3.0, más `cli`, `test-runner` y `test-macro`) y se compilan a `wasm32`.
- En iOS se ejecutan con **Wasm3** (intérprete, porque iOS prohíbe JIT) dentro de `Aidoku/AidokuRunner` (`Package.swift` → `Skittyblock/Wasm3`). El `test-runner` de desktop usa **`wasmer 6.1`**.
- Imports de host: `net`, `html` (SwiftSoup), `json`, `std`, `defaults` y `webview` (`Aidoku/Core/Sources/Legacy/Wasm/Imports/*`). Mangayomi replica este ABI en Rust con `wasmi`.

### 2.7 SyncYomi

- Servidor Go para sincronizar backups de TachiyomiSY/Komikku. La descripción del repo dice textualmente que el cliente Mihon *"probably will never be implemented"*.
- Clientes existentes: Anikku y Suwayomi.
- Para Kaniyomi, el `sync-server` propio (Rust, multiusuario, social) ya va más allá. Si se quiere interoperar, basta con un adaptador de importación/exportación de backup `.proto` estilo Mihon y no hace falta adoptar el protocolo.

---

## 3. Plan de acción

### Track A: Kaniyomi Android (mantenimiento a corto plazo del fork `aniyomi`)

> Principio: **mínimo cambio que mantenga la app instalable, compilable y útil**. No intentar alcanzar a Mihon (Navigation3/Metro/AGP 9): es un pozo sin fondo para un fork de una sola persona.

#### P0 (1–2 semanas en total)

| ID | Tarea | Archivos | Esfuerzo |
|---|---|---|---|
| A0.1 | **FlexibleAdapter → `eu.davidea:flexible-adapter:5.1.0`** | `gradle/libs.versions.toml:60` | 0,5 d (más smoke test de la cola de descargas) |
| A0.2 | **Soporte de extensiones manga lib 1.6** (si no, `index.pb` no sirve de nada): (a) leer `tachiyomix.extensionLib/name/contentWarning` del manifest con fallback al `versionName` para 1.4; (b) `SUPPORTED_LIB_VERSIONS = {1.4, 1.6}`; (c) portar a `source-api` las APIs 1.6 de `mihonapp/tachiyomix@1.6.0` (`Source.get*`, `getMangaUpdate`/`SMangaUpdate`, `getHomeUrl`, `getImageUrl`, `memo`, `HttpException`, `awaitSuccess`); (d) en la app, usar `getMangaUpdate` cuando la lib sea ≥ 1.6; (e) `toStoreExtensions` con la nueva ventana; (f) **test con el fixture real** `keiyoushi-index.pb` (esperar 1724). Referencia de implementación: diffs de Mihon en `ExtensionLoader.kt`, `source-api` y los interactores de manga. | `MangaExtensionLoader.kt`, `MangaExtensionApi.kt:197`, `source-api/.../source/**`, `domain` (sync de capítulos) | **5–8 d** |
| A0.3 | **16 KB**: `image-decoder` → `ca.mpreg:imagedecoder:18`, `libarchive` → `1.1.7`, QuickJS → zhanghai `547f5b1597` (hay que adaptar el import de `JavaScriptEngine`), `aniyomi-mpv-lib` → `io.github.secozzi:mpv-android-lib:0.1.14` (opcional, alineado en ambos casos). Para **torrserver** y **ffmpeg-kit**, recompilar con `max-page-size=16384` o feature-flag que desactive en tiempo de ejecución en dispositivos de 16 KB (`Os.sysconf(_SC_PAGESIZE)`). Añadir un check en CI: `readelf -lW` sobre el APK. | `libs.versions.toml`, `aniyomi.versions.toml`, `app/build.gradle.kts` | 2–4 d (torrserver/ffmpeg aparte: 2–3 d) |
| A0.4 | **Shikimori → `https://shikimori.io`** | `ShikimoriApi.kt:251` | 0,25 d |

#### P1 (2–3 semanas)

| ID | Tarea | Esfuerzo |
|---|---|---|
| A1.1 | Esquemas propios `kaniyomi://` (OAuth + `add-repo` + `extension-store`) y registrar `CLIENT_ID` propios en MAL, AniList, Shikimori, Bangumi y Simkl | 1–2 d (más trámites) |
| A1.2 | Bump de host a los requisitos de 1.7: Kotlin 2.4.21+, coroutines 1.11.0, serialization 1.13.0, OkHttp 5.5.1, jsoup 1.24.1 (sin tocar AGP/Gradle) | 1–2 d |
| A1.3 | Eliminar JitPack donde haya alternativa en Central (Injekt → `uy.kohesive` 1.16.1, mpv → secozzi) | 1 d |
| A1.4 | Cola de descargas en Compose (portar `DownloadQueueScreen` de Mihon) y eliminar FlexibleAdapter | 2–3 d |
| A1.5 | Cherry-pick del fix de Simkl de Anikku | 0,5 d |

#### P2 (opcional, solo si el fork sigue vivo más de 6 meses)

- Soporte **tachiyomix 1.7** cuando salga estable. Requiere que `source-api` exponga `Source` como interfaz primaria y retirar `ParsedHttpSource`: 3–5 d.
- Kitsu GraphQL + Apollo (copiar de Mihon `31d3c2371`/`ec614bb4c`): 2–3 d.
- AGP 9 / Gradle 9 / compileSdk 37: 3–5 d, con riesgo alto por los cambios en la API de build-logic.

#### ¿Cuándo dar de baja el fork Kotlin?

Conviene fijar criterios objetivos y revisarlos cada trimestre. **Abandonar el fork y migrar los usuarios Android** cuando se cumplan **dos** de estas condiciones:

1. Keiyoushi publica extensiones **1.7** de forma generalizada (el fork necesitaría el port de 1.7, que es caro).
2. Anikku añade lib **17** (el ecosistema anime se mueve sin ti), o el repo anime pasa mayoritariamente a lib 17.
3. Kaniyomi Rust ya tiene un cliente móvil (Track B, Fase 4) con lectura, reproducción y sync funcionando.

Mientras tanto, la alternativa pragmática para usuarios Android es **recomendar Mihon (manga) + Anikku (anime) con el `sync-server` de Kaniyomi como backend** (a través de un adaptador de backup). Esto cuesta menos que mantener paridad con dos upstreams.

---

### Track B: Kaniyomi 100 % Rust (desktop Linux/Windows → Android/iOS)

#### B.0 Estado actual (verificado en `kaniyomi/`)

- `src-tauri/` (Tauri 2, ~4,7 kLOC): `db.rs` (rusqlite 0.32 bundled), `proxy.rs` (axum: proxy de imágenes y HLS con reescritura de `.m3u8` y headers), `repo_parsers.rs` (decoder Protobuf sin dependencias para `index.pb` + `index.min.json`), `suwayomi.rs` (puente GraphQL), `ext_host.rs` (**lanza `bun`/`node` como sidecar** con JSON-RPC por stdio) y 30 `#[tauri::command]`.
- `sync-server/` (axum 0.8, rusqlite **0.37**, argon2, ~4,2 kLOC): multiusuario, social (amigos, grupos, watch parties) y mirror de repos.
- Extensiones en **TypeScript** (`extensions/{anime,manga}`, `packages/extension-sdk`, cheerio). **Trackers en TS** (`packages/trackers/{anilist,mal}.ts`). Reproductor: `src/player/AnimePlayer.tsx` con **hls.js**.
- **Problemas:** (1) dependencia de Node/Bun en la máquina del usuario; (2) rusqlite duplicado e incompatible; (3) la lógica de dominio (trackers, modelos) está repartida entre TS y Rust; (4) `rust-version = "1.77.2"` / edition 2021 en `src-tauri` (hoy lo razonable es edition 2024, Rust ≥ 1.85).

#### B.1 Workspace Rust compartido: `kaniyomi-core`

```
kaniyomi/
├─ Cargo.toml                 # [workspace] resolver = "3", edition 2024, deps unificadas en [workspace.dependencies]
├─ crates/
│  ├─ kaniyomi-model/         # tipos puros (serde): Manga, Anime, Chapter, Episode, Page, Video, Track… sin IO
│  ├─ kaniyomi-db/            # rusqlite (UNA versión, p.ej. 0.43) + migraciones (refinery o rusqlite_migration)
│  ├─ kaniyomi-repo/          # index.pb (prost con el index.proto oficial), index.min.json, repo.json, firmas
│  ├─ kaniyomi-net/           # reqwest 0.13 + rustls, cookie jar, rate-limit, DoH, interceptor de Cloudflare
│  ├─ kaniyomi-proxy/         # proxy de media/HLS (sale de src-tauri/proxy.rs), reutilizable en servidor
│  ├─ kaniyomi-trackers/      # AniList (GraphQL: graphql_client/cynic), MAL v2, Kitsu, Shikimori(.io), Simkl, Bangumi
│  ├─ kaniyomi-sync-proto/    # DTOs y versión del protocolo de sync (compartido cliente↔servidor)
│  ├─ kaniyomi-sync-client/   # cliente del sync-server (delta, CRDT/LWW por campo)
│  ├─ kaniyomi-ext/           # trait ExtensionRuntime + runtimes (wasm, js, suwayomi-bridge)
│  └─ kaniyomi-core/          # fachada: servicios de biblioteca, descargas, actualizaciones (usa todo lo anterior)
├─ src-tauri/                 # shell UI: solo comandos Tauri delgados → kaniyomi-core
└─ sync-server/               # axum: usa kaniyomi-model, kaniyomi-db, kaniyomi-sync-proto, kaniyomi-repo (mirror)
```

Reglas: `kaniyomi-model` y `kaniyomi-sync-proto` **no dependen de tokio** (así sirven para `wasm32`/UniFFI). `kaniyomi-core` expone una API `async` + eventos (canal) para que cualquier shell (Tauri, Dioxus, CLI o UniFFI para Kotlin/Swift) la consuma.

**Primer PR obligatorio:** unificar `rusqlite` (0.32 frente a 0.37). Cargo no permite dos `libsqlite3-sys` con `links = "sqlite3"` en el mismo grafo de workspace. Actualizar también `reqwest` 0.12 → 0.13 en ambos.

#### B.2 Runtime de extensiones en Rust: comparativa

| Opción | Crates (versión hoy) | Ventajas | Desventajas | Móvil (iOS sin JIT) |
|---|---|---|---|---|
| **JS embebido: QuickJS** | `rquickjs 0.15.0` | Reusa **directamente** las extensiones TS actuales (tras esbuild a ES2020). ~1 MB, arranque en ms. Es el modelo de Mangayomi (`flutter_qjs`) y de Mihon (QuickJS para scripts). | Hay que escribir los *host bindings* (`fetch`, cookies, `cheerio`-like). cheerio no corre tal cual: se reemplaza por bindings a `scraper`. Rendimiento medio. | ✅ (intérprete) |
| **JS embebido: Boa** | `boa_engine 0.22.0` | 100 % Rust, fácil de compilar cruzado | Más lento e inmaduro que QuickJS para scraping intensivo | ✅ |
| **Sidecar TS (actual)** | Node/Bun externo | Cero trabajo hoy, npm completo | Requiere runtime instalado, IPC frágil, **imposible en iOS** y muy pesado en Android, superficie de ataque grande | ❌ |
| **WASM (modelo Aidoku)** | `wasmi 2.0.5` (intérprete), `wasmtime 51.0.1` (JIT + intérprete Pulley), `extism 1.41.0` (PDK multi-lenguaje sobre wasmtime) | **Sandbox real** (sin red ni FS salvo imports), binario portable único por extensión, determinista, capacidad para **ejecutar el catálogo Aidoku existente** (Mangayomi ya lo hace con `wasmi` + `scraper`) y SDK en Rust, AssemblyScript, TinyGo o JS (vía `javy 8.1.0`) | El ecosistema de anime en WASM no existe: hay que escribir extensiones o portarlas. Diseñar el ABI cuesta. | ✅ con `wasmi` o Pulley (sin JIT) |
| **APK de Mihon/Aniyomi** | Suwayomi (dex2jar + JVM) o proxy Android | Acceso a las **1724** extensiones de Keiyoushi sin reescribir nada | JVM de ~200 MB, sin anime, sin 1.7 y riesgo RCE (#2434) | ❌ |

**Recomendación (arquitectura por capas, no elegir una sola):**

```
trait ExtensionRuntime { async fn popular(..); async fn search(..); async fn details(..);
                          async fn chapters(..)/episodes(..); async fn pages(..)/videos(..); fn filters(..); fn prefs(..) }

impl ExtensionRuntime for WasmRuntime      // destino de largo plazo (wasmi en móvil, wasmtime en desktop)
impl ExtensionRuntime for QuickJsRuntime   // migración: ejecuta extensions/*.ts compiladas (sustituye a bun/node)
impl ExtensionRuntime for SuwayomiBridge   // opcional: catálogo APK de Mihon vía servidor (ya existe en suwayomi.rs)
```

1. **Corto plazo:** sustituir el sidecar `bun`/`node` por **`rquickjs`** dentro del proceso. Se mantiene el SDK TS (`packages/extension-sdk`) y se expone `kaniyomi.fetch`/`kaniyomi.html.select` implementados en Rust (`reqwest` + `scraper`). Esto elimina la dependencia de Node y abre la puerta a Android/iOS.
2. **Medio plazo:** definir **`kaniyomi-ext-abi` v1 sobre WASM**, alineado en lo posible con los imports de Aidoku (`net`, `html`, `json`, `std`, `defaults`, `webview`), y añadir los tipos de anime (`Video`, `Hoster`, `Subtitle`, `Track`, headers por stream) inspirados en Aniyomi lib 16/17. Publicar el SDK en Rust (como `aidoku-rs`) y una plantilla en AssemblyScript/TS→WASM (javy) para quien escriba TS.
3. **Bonus:** el runtime WASM con el ABI de Aidoku permite **cargar el catálogo de fuentes Aidoku** (manga) desde el día uno. Se puede estudiar `Schnitzel5/mangayomi/rust/src/aidoku_wasm/*` como implementación de referencia (revisar la licencia).
4. **Índice:** sustituir el decoder Protobuf manual por **`prost 0.14`** generado desde `mihonapp/tachiyomix/index/index.proto`. Así se sigue la especificación canónica y se puede **usar el mismo formato `index.pb`** para publicar repos de extensiones Kaniyomi-WASM (campo nuevo `wasmUrl` o un `Resources` propio). El `sync-server` ya hace mirror de repos y podría servir ese índice.

#### B.3 Trackers y social en Rust

- Portar `packages/trackers/{anilist,mal}.ts` a `kaniyomi-trackers`. Para GraphQL usar consultas tipadas en compilación (`cynic` o `graphql_client`), siguiendo el patrón de Mihon con Apollo. Para OAuth2 usar el crate `oauth2` con PKCE (MAL lo exige) y un servidor loopback `127.0.0.1` en desktop o un deep link `kaniyomi://` en móvil.
- Endpoints vigentes: AniList `graphql.anilist.co`, MAL `api.myanimelist.net/v2`, **Shikimori `shikimori.io`**, Kitsu `kitsu.app/api/graphql` (REST edge todavía vivo), Bangumi `api.bgm.tv` y Simkl `api.simkl.com`.
- Hay que registrar `CLIENT_ID` propios de Kaniyomi.

#### B.4 Reproducción de vídeo

| Opción | Pros | Contras |
|---|---|---|
| **WebView + `hls.js` (actual)** | Ya funciona, UI unificada en React, proxy de headers resuelto (`proxy.rs`) | En **Linux (WebKitGTK)** la MSE y los códecs dependen de GStreamer: HEVC/AV1/AC-3 y ASS avanzado son problemáticos. Sin shaders ni Anime4K. **Seanime dejó Tauri en parte por esto.** |
| **`libmpv` nativo** (`libmpv2 7.0.1`; `tauri-plugin-libmpv 0.3.2`, solo desktop, Linux usa el `libmpv` del sistema) | Códecs y subtítulos ASS perfectos, `mpv.conf`, shaders, hwdec, la misma experiencia que Aniyomi/Anikku | Incrustar el render en la ventana Tauri es delicado (Wayland/X11/Win32). Distribución de libmpv en Windows. En móvil hay que integrar mpv-android o MPVKit. |
| **mpv como proceso externo** (`tauri-plugin-mpv 0.5.2`, JSON-IPC; Seanime `mediaplayers/mpvipc`) | Trivial, robusto, sin problemas de render | Ventana separada y UX menos integrada |

**Recomendación:** (1) mantener `hls.js` como reproductor por defecto multiplataforma; (2) añadir **mpv externo por IPC** como "modo calidad" en desktop (1–2 semanas); (3) después, evaluar `libmpv` embebido (render API a textura u overlay nativo). Si en Linux resulta inviable dentro de Tauri, **seguir el mismo camino que Seanime** y aislar el reproductor en una ventana nativa propia. No hace falta migrar a Electron: el núcleo Rust no depende del shell.

#### B.5 Móvil (Android/iOS)

| Shell | Estado | Encaje |
|---|---|---|
| **Tauri 2 Mobile** (`tauri 2.13.0`) | Estable | Reutiliza el frontend React. WebView del sistema (Android WebView y WKWebView tienen mejor soporte de MSE que WebKitGTK). Vídeo nativo vía plugin Kotlin/Swift (mpv-android o ExoPlayer/Media3; AVPlayer). |
| **Dioxus 0.7.10** / **Leptos 0.8.23** | Activos | UI en Rust. Dioxus tiene objetivo móvil. Implica reescribir la UI. |
| **UniFFI 0.33.0** + UI nativa (Compose/SwiftUI) | Estable (Mozilla) | Máxima calidad nativa. **Permitiría reutilizar mucho UI de Mihon/Anikku en Kotlin** sobre `kaniyomi-core`. Es la más cara. |

**Recomendación:** Tauri Mobile primero (más reutilización). `kaniyomi-core` se diseña desde el principio compatible con UniFFI (tipos simples y `async` sin depender de Tauri), de modo que una app Compose nativa siga siendo posible.

#### B.6 Hoja de ruta por fases

| Fase | Objetivo | Entregables | Esfuerzo est. | Riesgo |
|---|---|---|---|---|
| **F0** (semana 1) | Base del workspace | `[workspace]` raíz, edition 2024, `rusqlite` y `reqwest` unificados, CI `cargo test --workspace` | 3–5 d | Bajo |
| **F1** (semanas 2–4) | Extraer `kaniyomi-core` | Mover `db.rs`, `repo_parsers.rs` (→ `prost`), `proxy.rs` y modelos a crates. `src-tauri` y `sync-server` consumen `kaniyomi-model` + `kaniyomi-sync-proto`. | 2–3 sem | Medio (no romper a los agentes que trabajan en `src-tauri`/`sync-server`; hacerlo por PRs pequeños) |
| **F2** (semanas 4–7) | Quitar Node/Bun | `QuickJsRuntime` (`rquickjs`) con bindings `fetch`/`html` en Rust. Las extensiones TS actuales siguen funcionando. Trackers portados a Rust. | 3–4 sem | Medio (cheerio → bindings `scraper`) |
| **F3** (semanas 8–13) | Runtime WASM | `kaniyomi-ext-abi` v1, `WasmRuntime` (`wasmi` siempre y `wasmtime` opcional en desktop), SDK Rust y plantilla, compatibilidad Aidoku, publicación vía `index.pb` | 5–6 sem | Medio-alto (diseño de ABI) |
| **F4** (semanas 10–16, en paralelo) | Vídeo de calidad | mpv externo por IPC y luego prototipo de `libmpv` embebido | 2–4 sem | Alto en Linux |
| **F5** (trimestre siguiente) | Móvil | Tauri Mobile Android (lector, reproductor nativo, sync). Luego iOS (`wasmi`, sin JIT). Decidir la baja del fork Kotlin con los criterios del Track A. | 6–10 sem | Alto |

#### B.7 Qué NO reinventar

- **Formato de repos:** usar `index.proto` de `tachiyomix` (Protobuf/JSON, gzip opcional) en lugar de un formato propio.
- **ABI WASM:** partir del de Aidoku, con la implementación de Mangayomi en `wasmi` como referencia.
- **APKs de Mihon:** no reimplementar Dalvik. Usar Suwayomi como puente opcional (ya hecho) o el patrón de proxy Android de Mangayomi.
- **Reproductor:** mpv (externo o libmpv), como hacen Aniyomi, Anikku, Seanime y Mangayomi (`media_kit`).
- **Sync con el ecosistema Android:** un importador/exportador del backup `.proto` de Mihon/Anikku es suficiente. SyncYomi no tiene cliente Mihon ni planes de hacerlo.

---

## 4. Referencias (todas consultadas el 2026-12-05)

- Local: `aniyomi/gradle/{libs,androidx,compose,kotlinx,aniyomi}.versions.toml`, `aniyomi/buildSrc/src/main/kotlin/mihon/buildlogic/AndroidConfig.kt`, `aniyomi/settings.gradle.kts`, `aniyomi/app/build.gradle.kts`, `aniyomi/app/src/main/java/eu/kanade/tachiyomi/extension/{manga,anime}/util/*ExtensionLoader.kt`, `aniyomi/app/src/main/java/eu/kanade/tachiyomi/extension/manga/api/MangaExtensionApi.kt`, `aniyomi/source-api/src/commonMain/kotlin/eu/kanade/tachiyomi/**`, `aniyomi/app/src/main/java/eu/kanade/tachiyomi/data/track/**`, `aniyomi/domain/src/test/resources/extensionrepo/keiyoushi-index.pb`; `kaniyomi/src-tauri/{Cargo.toml,src/*.rs}`, `kaniyomi/sync-server/{Cargo.toml,src/*.rs}`, `kaniyomi/package.json`.
- Mihon: `mihonapp/mihon@main` → `gradle/libs.versions.toml`, `gradle/mihon.versions.toml`, `gradle/build-logic/**`, `app/src/main/java/eu/kanade/tachiyomi/extension/util/ExtensionLoader.kt`, `data/src/main/java/mihon/data/extension/{model/NetworkExtensionStore.kt,service/ExtensionStoreService.kt}`, `app/src/main/java/eu/kanade/tachiyomi/data/track/*/…Api.kt`. Commits `737fdbfbf` (FlexibleAdapter), `3fd76e4f9` (Shikimori URL), `db095c87a` (Shikimori GraphQL), `31d3c2371` (Kitsu GraphQL), `ec614bb4c` (Apollo).
- tachiyomix: `mihonapp/tachiyomix@main` → `CHANGELOG.md` (1.6.0 del 2026-06-28; 1.7.0-pr1 del 2026-12-01), `index/index.proto`, `index/README.md`.
- Aniyomi: `aniyomiorg/aniyomi` (archivado), release `v0.18.2.1`; `aniyomiorg/extensions-lib` (tags `16`, `v17`).
- Anikku: `komikku-app/anikku@master` → `gradle/*.versions.toml`, `app/.../extension/util/ExtensionLoader.kt`, `buildSrc/.../AndroidConfig.kt`, `app/.../data/sync/service/*`.
- Suwayomi: `Suwayomi/Suwayomi-Server@master` → `server/.../manga/impl/util/PackageTools.kt`, `server/.../manga/impl/extension/github/NetworkExtensionStore.kt`, `AndroidCompat/**`, `gradle/libs.versions.toml`; incidencias #2434, #2271, #2260.
- Mangayomi: `Schnitzel5/mangayomi@main` → `pubspec.yaml`, `rust/Cargo.toml`, `rust/src/aidoku_wasm/*`, `lib/eval/{mihon,aidoku,javascript,dart}/*` (el original `kodjodevf/mangayomi` devuelve 404).
- Seanime: `5rahim/seanime@main` → `CHANGELOG.md` (v3.0.0: Denshi/Electron reemplaza a Tauri; v3.9.0: libmpv embebido), `go.mod` (goja, esbuild), `internal/{extension_repo,mediaplayers,mediastream,mpvcore,nakama}`, `seanime-denshi/package.json`.
- Aidoku: `Aidoku/Aidoku` (`Core/Sources/Legacy/Wasm/**`), `Aidoku/AidokuRunner` (`Package.swift` → Wasm3), `Aidoku/aidoku-rs` (`crates/{lib,cli,test-runner}`; el test-runner usa wasmer 6.1).
- Repos de extensiones: `keiyoushi/extensions@repo` (`repo.json`, `index.pb`: 1724 extensiones, todas lib 1.6; `index.min.json`: 2 entradas trampa), `mojuru/anime-repo@repo` (`index.min.json`: 248 extensiones = 180 en lib 14 + 68 en lib 16).
- crates.io (versiones estables al 2026-12-05): rquickjs 0.15.0, boa_engine 0.22.0, wasmtime 51.0.1, wasmi 2.0.5, extism 1.41.0, wasmer 7.6.0, javy 8.1.0, libmpv2 7.0.1, tauri-plugin-libmpv 0.3.2, tauri-plugin-mpv 0.5.2, tauri 2.13.0, rusqlite 0.43.0, prost 0.14.6, reqwest 0.13.5, scraper 0.29.0, dioxus 0.7.10, leptos 0.8.23, uniffi 0.33.0.
- Maven/JitPack (sondeo HTTP): FlexibleAdapter arkon `c8013533` → 404; `eu.davidea:flexible-adapter:5.1.0` → 200; `io.github.secozzi:torrserver` última = 0.1.1; `io.github.secozzi:mpv-android-lib` última = 0.1.14; `ca.mpreg:imagedecoder` última = 18; `me.zhanghai.android.libarchive:library` última = 1.1.7.
