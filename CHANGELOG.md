# Registro de cambios

Todos los cambios relevantes de Kaniyomi se documentan aquí.

El formato sigue [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/) y el proyecto usa [Versionado Semántico](https://semver.org/lang/es/).

## [Sin publicar]

## [0.3.0] - 2026-12-06

### Añadido

- **Copias de seguridad de Aniyomi y Mihon**: restaura y crea archivos `.tachibk` con biblioteca, categorías, progreso e historial.
- **Reproductor nativo**: `mpv` por IPC en Rust en el escritorio y Media3 ExoPlayer en Android, con el reproductor integrado como alternativa.
- **Cuatro fuentes nuevas, 13 en total** (8 de manga y 5 de anime): MANGA Plus (ES/EN), WEBTOON (EN) y AnimeHeaven (EN).
- **Cuatro fuentes en Rust puro**, sin WebView ni proceso de extensiones: MangaDex (ES/EN) y MANGA Plus (ES/EN).
- **Descargas sin conexión en Rust**, con cola, progreso y reintentos, más una **caché de imágenes en disco**.
- **Pantallas nuevas**: Actualizaciones, Descargas, Categorías, Estadísticas y Migrar fuente.
- **Ajustes completos al estilo Aniyomi**: las 11 secciones principales y las 8 pantallas de Ajustes del reproductor.
- **Marcadores de capítulos y episodios**, sincronizados al instante entre la ficha y el lector.

### Cambiado

- **Rediseño con Material Design 3 + Expressive**: fiel a Aniyomi en el móvil y a Mangayomi en el escritorio, con 9 temas, modo claro, oscuro y negro puro.
- Los avisos aparecen arriba y centrados, sin tapar los botones flotantes ni la barra de navegación.
- El botón «Empezar» de la ficha ya no tapa los botones de descarga y marcador de los capítulos.
- Las pestañas de Explorar se difuminan en los bordes cuando hay más secciones a los lados.
- Los APK sin motor nativo indican «Requiere Suwayomi» y ofrecen información en lugar de un botón «Instalar».

### Corregido

- **Android**: el ping de las fuentes y la instalación de extensiones vuelven a funcionar.
- Marcar un capítulo en el lector ya no puede borrar los marcadores hechos en la ficha, ni al revés.
- Comunidad ya no muestra el título dos veces.
- El texto secundario del modo claro supera el contraste 4,5:1 (WCAG AA) en todos los temas.
- El foco del teclado ya no se escapa de los paneles de filtros.

### Seguridad

- **Android**: las extensiones importadas o compartidas por la Comunidad no se ejecutan hasta que pulsas «Confiar». Si su código cambia, Kaniyomi vuelve a pedir permiso.

## [0.2.0] - 2026-12-05

### Añadido

- **Kaniyomi para Android** (Rust + Tauri v2), con una interfaz fiel a Aniyomi/Mihon. El Taller Dev se queda en el escritorio.
- **Comunidad multiusuario sin chat**: perfiles (Profile Studio), favoritos, comparación de estadísticas y opción de compartir extensiones y mangas con amigos y clubes.
- **Ajustes al estilo Aniyomi**, reorganizados por secciones.
- **Puente Suwayomi autenticado**: token *Bearer* que solo se envía al host y la ruta del puente configurado, más instalación de APKs con un clic.
- **Actualizaciones automáticas dentro de la app**, con un aviso de novedades al estilo Mihon/Aniyomi.
- **Firma criptográfica local de releases** (`scripts/sign-and-publish-release.sh`).
- **Integración con el escritorio Linux**: lanzador `.desktop`, metainfo de AppStream (`com.ishiroart.kaniyomi`) y `scripts/install-linux-desktop.sh`.
- Comprobación de estado de las extensiones cada 60 segundos.
- README, registro de cambios y notas de release.

### Cambiado

- Las portadas de la cuadrícula se cargan de inmediato (*eager*) para que la biblioteca y Explorar aparezcan sin huecos.
- Las pestañas inactivas se ocultan con `display: none`, lo que evita que se transparenten y reduce el uso de GPU.
- Suwayomi de `naski` configurado por defecto.

### Corregido

- Las portadas y páginas de MangaDex vuelven a cargar (cabeceras corregidas).
- Condición de carrera en el proxy de portadas y en la caché de portadas.
- Portadas con altura cero por un fallo de cascada `relative`/`absolute` de Tailwind v4.
- Lag con DMABUF y desenfoque en WebKitGTK (Linux). Se restauró la aceleración DMABUF por GPU.

## [0.1.0] - 2026-12-05

### Añadido

- **Kaniyomi Desktop** para Linux y Windows (Rust + Tauri v2, React 19, Tailwind v4), empaquetado como AppImage, `.deb`, NSIS y MSI.
- Biblioteca, Explorar, ficha, historial, lector de manga y reproductor de anime con `hls.js`.
- **9 extensiones ES/EN integradas**:
  - Manga: MangaDex (ES/EN), ManhwaWeb (ES), Mangapill (EN), MangaKatana (EN)
  - Anime: AnimeAV1 (ES), JKAnime (ES), TioAnime (ES), Miruro (EN)
- Extractores de vídeo: Streamtape, Mixdrop, Mp4upload, YourUpload, VOE, Streamwish y HLS genérico.
- **Repositorios externos**: tiendas Mihon `index.pb` (Keiyoushi) y repos clásicos `index.min.json` (Yuzono).
- SDK de extensiones en TypeScript (`packages/extension-sdk`) y Extension Studio para crearlas.
- Seguimiento con **AniList** y **MyAnimeList**.
- **Sync Server** multiusuario autoalojado (Rust + Docker) para sincronizar biblioteca y progreso.
- SQLite integrado y TLS con rustls: no hacen falta libsqlite3 ni OpenSSL del sistema.
- Guía de desarrollo de extensiones y auditoría de Aniyomi con la hoja de ruta hacia Rust.

[Sin publicar]: https://github.com/WilkerDev1/kaniyomi/compare/v0.3.0...HEAD
[0.3.0]: https://github.com/WilkerDev1/kaniyomi/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/WilkerDev1/kaniyomi/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/WilkerDev1/kaniyomi/releases/tag/v0.1.0
