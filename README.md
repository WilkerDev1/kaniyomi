<div align="center">

<img src="assets/kaniyomi-crab.svg" width="96" alt="Logo de Kaniyomi" />

# Kaniyomi (蟹読み)

**Lector de manga y reproductor de anime en Rust + Tauri v2, con extensiones compatibles con Mihon y Aniyomi.**

Linux · Windows · Android

[![Release](https://img.shields.io/github/v/release/WilkerDev1/kaniyomi?color=e85d3f&label=descargar)](https://github.com/WilkerDev1/kaniyomi/releases/latest)
[![Licencia](https://img.shields.io/badge/licencia-Apache--2.0-orange)](#licencia)
[![Tauri](https://img.shields.io/badge/Tauri-v2-24C8DB)](https://v2.tauri.app/)
[![Rust](https://img.shields.io/badge/Rust-1.77%2B-B7410E)](https://www.rust-lang.org/)

</div>

---

## ¿Qué es Kaniyomi?

Kaniyomi lleva la experiencia de Mihon y Aniyomi a todas tus pantallas. La biblioteca, el lector, el reproductor y las extensiones son los mismos en el escritorio y en el móvil: el núcleo está en Rust, la interfaz en React y todo se empaqueta con Tauri v2.

## Lo más destacado

- 🖥️ **Escritorio Linux y Windows**: Rust + Tauri v2, SQLite integrado y sin dependencias del sistema (rustls, sin OpenSSL). Se distribuye como AppImage, `.deb`, NSIS y MSI.
- 📱 **Android**: Rust + Tauri v2 con una interfaz fiel a Aniyomi/Mihon. El móvil se centra en leer y ver; el Taller Dev (Extension Studio) solo está en el escritorio.
- 🧩 **13 extensiones ES/EN integradas** (8 de manga y 5 de anime):
  - Manga: MangaDex (ES y EN), MANGA Plus (ES y EN), ManhwaWeb (ES), Mangapill (EN), MangaKatana (EN), WEBTOON (EN)
  - Anime: AnimeAV1 (ES), JKAnime (ES), TioAnime (ES), Miruro (EN), AnimeHeaven (EN)
- 📦 **Repositorios externos compatibles**:
  - Tiendas Mihon `index.pb` (v2, comprimidas con gzip, como la de Keiyoushi)
  - Repos clásicos Tachiyomi/Aniyomi `index.min.json` (como el de Yuzono)
  - **Puente Suwayomi** con token *Bearer* para usar APKs de Mihon. El token solo se envía al host del puente.
- 🛡️ **Respeto a los sitios**: límites por dominio, pausas automáticas cuando un sitio pide calma y ningún ping de fondo por defecto. Kaniyomi no salta CAPTCHAs ni Cloudflare: te ofrece abrir el sitio en el navegador o cambiar de fuente.
- 🗝️ **Tú decides qué lees**: instala y activa las fuentes que quieras. El filtro +18 es opcional y avisa cuando oculta algo.
- 👥 **Comunidad multiusuario, sin chat**: perfiles, favoritos, comparación de estadísticas y la opción de compartir extensiones y mangas con tus amigos y clubes.
- 📊 **Seguimiento con AniList y MyAnimeList**.
- 🔄 **Actualizaciones automáticas dentro de la app**: las notas de cada versión se muestran en un aviso al estilo Mihon/Aniyomi.
- 🔏 **Releases firmados en local**: cada artefacto se firma criptográficamente en tu máquina antes de publicarse.
- 🗄️ **Sync Server autoalojado** (opcional): Rust + Docker, consume unos 7–20 MB de RAM y sincroniza biblioteca y progreso por cuenta. Consulta [`sync-server/README.md`](sync-server/README.md).

## Descargar

Ve a [**GitHub Releases (última versión)**](https://github.com/WilkerDev1/kaniyomi/releases/latest) y elige tu plataforma:

| Plataforma | Recomendado | Otras opciones |
|---|---|---|
| **Android 8+ (ARM64)** | `kaniyomi-android-arm64-signed.apk` | — |
| **Windows 10/11 (64-bit)** | `Kaniyomi_*_x64-setup.exe` (NSIS) | `.msi` (`es-ES` / `en-US`) |
| **Linux (x86_64)** | `Kaniyomi_*_amd64.AppImage` (universal) | `.deb` (Ubuntu/Debian) · `.tar.gz` (portable) |

> Todas las descargas están firmadas localmente con Ed25519 (`.sig`) y el auto-updater embebido verifica cada actualización automáticamente antes de instalarla.

## Inicio rápido

### Requisitos

- [Node.js](https://nodejs.org/) 20 o superior, con npm
- [Rust](https://rustup.rs/) 1.77.2 o superior
- Las [dependencias de Tauri v2](https://v2.tauri.app/start/prerequisites/) para tu sistema (WebKitGTK 4.1 en Linux, WebView2 en Windows)

### Comandos

```bash
# Instalar dependencias
npm install

# Desarrollo: app de escritorio con recarga en caliente
npm run dev

# Compilar los paquetes de release (AppImage, .deb, NSIS, MSI)
npm run build

# Probar las extensiones integradas contra los sitios reales (muchas peticiones: úsalo con moderación)
npm run test:extensions

# Tests del backend Rust (src-tauri)
npm run test:rust

# Instalar Kaniyomi en el escritorio Linux (lanzador .desktop, icono y metainfo de AppStream)
./scripts/install-linux-desktop.sh

# Firmar los artefactos en local y publicar el release en GitHub
./scripts/sign-and-publish-release.sh
```

Otros scripts útiles: `npm run typecheck`, `npm run test:sync` (Sync Server) y `npm run test:trackers` (AniList/MAL).

## Estructura del repositorio

| Ruta | Contenido |
|---|---|
| `src/` | Interfaz React 19 + Tailwind v4: biblioteca, explorar, lector, reproductor, comunidad, ajustes, UI móvil Aniyomi y popup de auto-actualización |
| `src-tauri/` | Backend Rust Tauri v2: SQLite (`rusqlite`), proxy local `/image`·`/stream`·`/fetch`, parsers `index.pb`/`index.min.json`, puente Suwayomi y auto-updater Ed25519 |
| `src-tauri/android-plugin/` | Plugin nativo Tauri v2 (`kaniyomi-android-installer`, Kotlin + Rust) para instalar APKs desde dentro de Android con `FileProvider` y `REQUEST_INSTALL_PACKAGES` |
| `runtime/` | Host de extensiones para escritorio (`ext-host.ts` / `ext-host.mjs`) por JSON-RPC |
| `extensions/` | 13 extensiones integradas ES/EN (8 de manga y 5 de anime) + extractores de vídeo |
| `packages/extension-sdk/` | SDK para escribir extensiones en TypeScript |
| `packages/mobile-runtime/` | Runtime de extensiones para Android/WebView (cero Node/Bun, enruta HTTP vía `/fetch`) |
| `packages/trackers/` | Clientes de seguimiento para AniList y MyAnimeList |
| `sync-server/` | Servidor de sincronización, Comunidad y puente autenticado Suwayomi (Rust + Docker) |
| `scripts/` | Generación de claves offline, firma y publicación de releases, instalador de escritorio Linux y pruebas de extensiones |
| `packaging/` | Lanzador `.desktop`, metainfo de AppStream y notas de cada release |
| `tests/` | Verificación de contratos de API/URLs y smoke tests contra producción |
| `docs/` | Arquitectura, límites por sitio, operación, publicación/firma, guía de extensiones, mantenimiento para agentes y hoja de ruta |

## Documentación

- 🏗️ [Arquitectura del sistema](docs/ARCHITECTURE.md): capas frontend/Rust/Android, proxy `/fetch`, rutas de datos y modelo de seguridad.
- 🚀 [Operación, despliegue y mantenimiento](docs/OPERATIONS_AND_DEPLOYMENT.md): servidor `kaniyomi-sync` + Suwayomi, altas con invitación, QA y resolución de problemas.
- 🔐 [Publicación y firma de releases](docs/RELEASE_AND_SIGNING.md): claves locales offline, GitHub Actions CI/CD, verificación Ed25519/APK e instalación por plataforma.
- 📘 [Guía de desarrollo de extensiones](docs/EXTENSION_DEV_GUIDE.md): de Mihon/Aniyomi (Kotlin) a Kaniyomi (TypeScript), con filtros, ajustes y un ejemplo completo con tests.
- 🛡️ [HostGuard y límites por sitio](docs/HOST_GUARD_AND_RATE_LIMITING.md): salud pasiva de las fuentes, políticas de pausa, descargas y actualización de la biblioteca.
- 💾 [Copias de seguridad](docs/BACKUP_FORMAT.md): qué guarda cada opción, campos del `.tachibk` y copias de Aniyomi, Mihon y Anikku.
- 🤖 [Manual de mantenimiento para agentes](docs/AGENT_MAINTENANCE_GUIDE.md): reglas, diagnóstico de fuentes rotas, cambios de dominio y verificación obligatoria.
- 🗺️ [Auditoría de Aniyomi y hoja de ruta hacia Rust](docs/ANIYOMI_AUDIT_AND_RUST_ROADMAP.md).
- 🗄️ [Sync Server y Comunidad](sync-server/README.md): API REST, Docker Compose y despliegue.
- 📱 [Runtime móvil de extensiones](packages/mobile-runtime/README.md) y [Plugin instalador Android](src-tauri/android-plugin/README.md).
- 🧪 [Suite de contratos y smoke tests](tests/README.md).
- 📝 [Registro de cambios](CHANGELOG.md).

## Créditos

Kaniyomi se inspira en [Mihon](https://github.com/mihonapp/mihon), [Aniyomi](https://github.com/aniyomiorg/aniyomi) y [Suwayomi](https://github.com/Suwayomi/Suwayomi-Server), y es compatible con su ecosistema de extensiones. No está afiliado a ninguno de esos proyectos.

## Licencia

[Apache-2.0](https://www.apache.org/licenses/LICENSE-2.0) © WilkerDev1
