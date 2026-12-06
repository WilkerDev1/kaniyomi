## Kaniyomi v0.2.0

Kaniyomi llega a Android, estrena la Comunidad y ahora se actualiza solo.

### ✨ Novedades

- **Kaniyomi para Android**: Rust + Tauri v2, con una interfaz fiel a Aniyomi/Mihon. El Taller Dev sigue siendo exclusivo del escritorio.
- **Comunidad sin chat**: perfiles, favoritos, comparación de estadísticas y la opción de compartir extensiones y mangas con tus amigos.
- **Actualizaciones dentro de la app**: Kaniyomi te avisa cuando hay una versión nueva y te muestra sus notas, como esta.
- **Releases firmados**: cada artefacto se firma criptográficamente antes de publicarse.
- **Puente Suwayomi con token**: usa APKs de Mihon con autenticación *Bearer*. El token nunca sale del host del puente.
- **Ajustes al estilo Aniyomi**, reorganizados por secciones.
- **Integración con el escritorio Linux**: lanzador `.desktop` y metainfo de AppStream.

### 🧩 Extensiones

- 9 fuentes ES/EN integradas: **5 de manga** (MangaDex ES/EN, ManhwaWeb, Mangapill, MangaKatana) y **4 de anime** (AnimeAV1, JKAnime, TioAnime, Miruro).
- Compatible con tiendas Mihon `index.pb` y repos `index.min.json` (Yuzono).
- Comprobación de estado de las extensiones cada 60 segundos.

### 🛠️ Mejoras

- Las portadas cargan al instante en la biblioteca y en Explorar.
- Menos uso de GPU: las pestañas inactivas ya no se renderizan por detrás.

### 🐛 Correcciones

- Las portadas y páginas de MangaDex vuelven a cargar.
- Corregidas las portadas vacías y la condición de carrera en la caché de portadas.
- Linux: se acabó el lag en WebKitGTK y vuelve la aceleración DMABUF.

### 📦 Descargas

- **Linux**: `.AppImage` o `.deb`
- **Windows**: instalador `.exe` (NSIS) o `.msi`
- **Android**: `.apk`

Comprueba la firma de cada archivo antes de instalarlo.

Registro completo: [CHANGELOG.md](https://github.com/WilkerDev1/kaniyomi/blob/main/CHANGELOG.md)
