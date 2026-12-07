# Arquitectura de Kaniyomi (蟹読み)

Kaniyomi es un ecosistema multiplataforma de lectura de manga y reproducción de anime construido con **Rust + Tauri v2** y **React 19 + TypeScript + Tailwind CSS v4**, diseñado para compartir núcleo, biblioteca, extensiones y sincronización entre **Linux**, **Windows** y **Android**.

---

## 1. Vista general de componentes

```mermaid
flowchart TB
  subgraph Client["App Kaniyomi (Linux · Windows · Android)"]
    UI["Frontend React 19 + Tailwind v4<br/>(src/)"]
    Bridge["Bridge window.kaniyomi<br/>(src-tauri/src/bridge.js)"]
    MobileRT["Runtime Móvil sin Node/Bun<br/>(packages/mobile-runtime/)"]
    Core["Núcleo Rust Tauri v2<br/>(src-tauri/src/)"]
    DB[("SQLite local<br/>(rusqlite bundled)")]
    Proxy["Proxy local Axum<br/>http://127.0.0.1:47821<br/>/image · /stream · /fetch"]
    ExtHost["Extension Host Desktop<br/>(runtime/dist/ext-host.mjs · JSON-RPC)"]
    Updater["Auto-Updater Rust<br/>(SHA-256 + Ed25519)<br/>+ kaniyomi-android-installer"]

    UI <--> Bridge
    Bridge <--> Core
    UI -. "Android / fallback sin ext-host" .-> MobileRT
    MobileRT -- "POST /fetch (sin CORS)" --> Proxy
    Core <--> DB
    Core <--> Proxy
    Core <-- "Desktop (Bun / Node)" --> ExtHost
    Core <--> Updater
  end

  subgraph External["Servicios externos y nube"]
    Sources["Fuentes Manga / Anime<br/>(MangaDex, ManhwaWeb, AnimeAV1, …)"]
    Trackers["Trackers<br/>(AniList · MyAnimeList)"]
    GH["GitHub Releases<br/>(latest.json + .sig + binarios)"]
    subgraph Server["Servidor self-hosted (kaniyomi.ishiroart.com)"]
      Sync["kaniyomi-sync (Rust)<br/>Comunidad · Sync · Mirrors"]
      Suwayomi["Suwayomi-Server<br/>1,724+ extensiones Keiyoushi"]
      Sync -- "/suwayomi (auth Bearer)" --> Suwayomi
    end
  end

  Proxy --> Sources
  ExtHost --> Sources
  UI --> Trackers
  UI --> Sync
  Core --> Suwayomi
  Updater --> GH
```

---

## 2. Capas del cliente

### 2.1 Frontend (`src/`)
- **Interfaz adaptable Desktop / Móvil:**
  - **Escritorio (`>= 768px`, Linux y Windows):** barra superior ([TopBar.tsx](../src/components/TopBar.tsx)), navegación completa incluyendo el **Taller Dev** (Extension Studio) para crear, editar y probar extensiones en vivo.
  - **Móvil (`< 768px` / Android):** barra inferior de 5 pestañas al estilo Aniyomi/Mihon ([MobileNavBar.tsx](../src/components/MobileNavBar.tsx)) — *Biblioteca*, *Comunidad*, *Historial*, *Explorar* y *Más* ([MoreMobileView.tsx](../src/views/MoreMobileView.tsx)). El Taller Dev queda excluido en móvil para mantener una UX limpia centrada en leer y ver.
- **Lector de manga y reproductor de anime:**
  - [MangaReader.tsx](../src/player/MangaReader.tsx): lectura vertical (webtoon), paginada RTL/LTR, precarga de páginas y gestos táctiles.
  - [AnimePlayer.tsx](../src/player/AnimePlayer.tsx): reproducción HLS (`hls.js`) y MP4 con seek/Range a través del proxy `/stream`, selección de servidor/calidad y auto-siguiente episodio.
- **Auto-updater en UI:** [UpdateModal.tsx](../src/components/UpdateModal.tsx) presenta avisos de nueva versión al iniciar y bajo demanda (*Ajustes → Acerca de* / *Más → Buscar actualizaciones*), con insignia de verificación **Firmado / SHA-256**, notas de versión y progreso en tiempo real (`kaniyomi:update-progress`).
- **Comunidad sin chat (`src/views/SocialView.tsx` y `src/components/social/`):** perfiles personalizables, amigos por código, favoritos, comparación de estadísticas, envío directo de mangas/animes, compartición de extensiones en 1 clic, clubes/grupos y Watch Party.

### 2.2 Contrato IPC (`shared/types.ts` ↔ `src-tauri/src/bridge.js` ↔ `src-tauri/src/lib.rs`)
- Todos los métodos de `KaniyomiApi` (más de 60) se declaran en [shared/types.ts](../shared/types.ts).
- [bridge.js](../src-tauri/src/bridge.js) se inyecta como `initialization_script` en el WebView antes de cualquier script de React y expone `window.kaniyomi.*` invocando los comandos `snake_case` de Tauri.
- [mockApi.ts](../src/lib/mockApi.ts) implementa exactamente la misma interfaz para previsualizar el frontend en navegador puro (`npm run dev:web`).
- La paridad exacta entre los 4 archivos se verifica automáticamente en CI/local con [`tests/verify-contracts.mts`](../tests/verify-contracts.mts) y el test unitario Rust `bridge_covers_every_kaniyomi_api_method`.

### 2.3 Núcleo Rust (`src-tauri/src/`)

| Módulo | Responsabilidad |
|---|---|
| `lib.rs` | Arranque Tauri v2, comandos IPC, `resolve_root` (dev, AppImage/deb, portable, `~/.local/bin` + `~/.local/share/kaniyomi`) y comprobación de fuentes bajo demanda. No hay pings al arrancar ni cada 60 s: la salud se deduce del uso. |
| `host_guard.rs` | Límites y pausas por host para todo el tráfico a terceros: turnos por clase, `Retry-After`, detección de desafíos sin resolverlos y persistencia en `host-cooldowns.json`. Ver [HostGuard](HOST_GUARD_AND_RATE_LIMITING.md). |
| `native_sources.rs` | Fuentes nativas de MangaDex y MANGA Plus (ES/EN). Tienen prioridad sobre sus versiones TypeScript. |
| `downloads.rs` | Cola de descargas: un elemento por sitio, reintentos progresivos, reanudación por página y espera cuando el sitio está en pausa. |
| `db.rs` | Base de datos SQLite embebida (`rusqlite` compilado desde fuente): biblioteca, historial/progreso por capítulo/episodio, repositorios externos, estado de extensiones y ajustes. |
| `proxy.rs` | Servidor HTTP local en `127.0.0.1:47821` (fallback a puerto efímero) con Axum + `reqwest` (`rustls`, sin OpenSSL): `/health`, `/image`, `/stream` (rewriting de `.m3u8` + passthrough `Range`/`206`) y `/fetch` (cliente HTTP sin CORS para móvil con soporte `redirect: "follow" \| "manual" \| "error"`, decodificación de charset y límite de 16 MiB). |
| `ext_host.rs` | Proceso persistente JSON-RPC por stdin/stdout en escritorio (detecta `KANIYOMI_JS_RUNTIME`, `bun`, `node` del sistema o `<root>/runtime/bin/node` embebido). |
| `ext_host_android.rs` | Stub ligero compilado en `#[cfg(target_os = "android")]` para no lanzar subprocesos en Android (las fuentes integradas corren en `packages/mobile-runtime/`). |
| `repo_parsers.rs` | Decodificador nativo Rust de tiendas Mihon `index.pb` (Protobuf v2 + gzip, sin dependencias externas de protoc) y repos `index.min.json` (Yuzono/Tachiyomi). |
| `suwayomi.rs` | Cliente GraphQL para Suwayomi-Server con inyección estricta del token `Authorization: Bearer` únicamente hacia el host configurado del puente. |
| `updater.rs` | Verificación SemVer contra GitHub Releases / `latest.json`, descarga con streaming y progreso, validación SHA-256 + firma Ed25519, auto-reemplazo atómico en Linux (AppImage, portable `.tar.gz`, `~/.local/bin` + `~/.local/share/kaniyomi`), lanzador NSIS/MSI en Windows y delegación al plugin nativo en Android. |
| `android.rs` | Puente JNI de respaldo para abrir URLs externas (`ACTION_VIEW`) y manejar la autoridad `FileProvider` en Android. |

### 2.4 Plugin nativo de instalación Android (`src-tauri/android-plugin/`)
- Crate `kaniyomi-android-installer` registrado en [lib.rs](../src-tauri/src/lib.rs) y habilitado en [capabilities/default.json](../src-tauri/capabilities/default.json).
- Implementa en Kotlin ([ApkInstallerPlugin.kt](../src-tauri/android-plugin/android/src/main/java/com/ishiroart/kaniyomi/installer/ApkInstallerPlugin.kt)) la verificación de `canRequestPackageInstalls()` (API 26+), apertura de ajustes de fuentes desconocidas y lanzamiento del instalador del sistema usando `KaniyomiUpdateFileProvider` (`${applicationId}.kaniyomi.fileprovider`) sobre `<cacheDir>/updates/kaniyomi-update.apk`.
- En escritorio compila como no-op sin afectar Linux ni Windows.

### 2.5 Extensiones y ejecución multiplataforma
- **13 fuentes integradas ES/EN (`extensions/`):**
  - **Manga (8):** `mangadex-es`, `mangaplus-es`, `manhwaweb-es`, `mangadex-en`, `mangaplus-en`, `mangapill-en`, `mangakatana-en`, `webtoon-en`.
  - **Anime (5):** `animeav1-es`, `jkanime-es`, `tioanime-es`, `miruro-en`, `animeheaven-en` + extractores de vídeo compartidos ([`extensions/extractors/`](../extensions/extractors/index.ts)).
- **En escritorio:** corren en `runtime/dist/ext-host.mjs` (o `runtime/ext-host.ts` en dev) con soporte de extensiones de usuario en disco y hot-reload desde el Taller Dev.
- **En Android (y como fallback en escritorio sin Node/Bun):** corren dentro del WebView mediante [`packages/mobile-runtime/`](../packages/mobile-runtime/README.md) usando `cheerio` en modo browser y reenviando peticiones HTTP externas a `POST http://127.0.0.1:47821/fetch` para evitar CORS y preservar `Referer`, `User-Agent`, `Cookie` y `redirect: "manual"`.
- **Extensiones APK de Mihon/Aniyomi (Android):** se ejecutan en el plugin nativo con su propio cliente OkHttp, también regulado por HostGuard.
- **Contenido +18:** `nsfw` es un metadato de cada fuente que alimenta un filtro de visibilidad opcional. El usuario lo controla, y la interfaz avisa de cuánto queda oculto.

---

## 3. Rutas de datos e instalación por plataforma

| Plataforma | Binario / App | Datos de usuario (`kaniyomi.db`, extensiones) | Cache / Actualizaciones |
|---|---|---|---|
| **Linux (instalación local)** | `~/.local/bin/kaniyomi` + recursos en `~/.local/share/kaniyomi` (`~/.local/lib/Kaniyomi` symlink) | `~/.local/share/com.ishiroart.kaniyomi/` | `/tmp/kaniyomi-update/` |
| **Linux (AppImage / `.deb`)** | AppImage o `/usr/bin/kaniyomi` | `~/.local/share/com.ishiroart.kaniyomi/` | `/tmp/kaniyomi-update/` (AppImage se reemplaza in-place) |
| **Windows** | `%LOCALAPPDATA%\Kaniyomi\` (NSIS) o `Program Files` (MSI) | `%APPDATA%\com.ishiroart.kaniyomi\` | `%TEMP%\kaniyomi-update\` |
| **Android** | Paquete `com.ishiroart.kaniyomi` (`minSdk 26`, ARM64) | Almacenamiento privado de la app | `<app_cache_dir>/updates/kaniyomi-update.apk` |

---

## 4. Modelo de seguridad

1. **Firmas offline:** Las claves privadas (keystore Android PKCS12 y clave privada Ed25519) nunca se suben a Git ni a GitHub Actions; viven únicamente en `~/.config/kaniyomi-signing/` (`chmod 700`/`600`) en la laptop del mantenedor.
2. **Verificación del auto-updater:** La clave pública Ed25519 está embebida en tiempo de compilación (`DEFAULT_PUBLIC_KEY` en [updater.rs](../src-tauri/src/updater.rs)). Cada descarga se valida contra un allowlist de hosts confiables (GitHub / host configurado), SHA-256 y firma Ed25519 antes de instalar; si algo falla, el archivo descargado se elimina de inmediato.
3. **Aislamiento del proxy `/fetch`:** Solo acepta peticiones sin cabecera `Origin` (clientes nativos) o desde orígenes propios de Tauri/loopback (`tauri://localhost`, `http(s)://tauri.localhost`, `127.0.0.1`, `localhost`), evitando que sitios web externos abusen del proxy local.
4. **Aislamiento del token Suwayomi:** El `Authorization: Bearer` de sesión únicamente se adjunta a peticiones dirigidas al prefijo del puente Suwayomi configurado, nunca a terceros ni CDNs externos.
5. **Control de acceso del servidor Sync:** El registro en `kaniyomi-sync` funciona mediante códigos de invitación y el proxy `/suwayomi` exige sesión válida (`401` sin token).
6. **Respeto a los sitios de terceros:** Kaniyomi no resuelve ni evita CAPTCHAs, Cloudflare Turnstile ni otras barreras anti-bot. Cuando detecta una, pausa el host y ofrece abrir el sitio en el navegador o cambiar de fuente.

---

## Documentación relacionada

- [HostGuard: límites por sitio y salud de las fuentes](HOST_GUARD_AND_RATE_LIMITING.md)
- [Guía de desarrollo de extensiones](EXTENSION_DEV_GUIDE.md)
- [Manual de mantenimiento para agentes](AGENT_MAINTENANCE_GUIDE.md)
- [Operación, despliegue y mantenimiento](OPERATIONS_AND_DEPLOYMENT.md) · [Publicación y firma de releases](RELEASE_AND_SIGNING.md)
- [Casos límite de la sincronización](SYNC_EDGE_CASES.md) · [Auditoría de Aniyomi y hoja de ruta hacia Rust](ANIYOMI_AUDIT_AND_RUST_ROADMAP.md)
