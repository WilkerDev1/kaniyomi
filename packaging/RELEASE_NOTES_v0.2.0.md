## Kaniyomi v0.2.0

Kaniyomi llega a Android, estrena la Comunidad y ahora se actualiza solo.

### 📦 ¿Cuál descargo?

Elige el archivo de tu dispositivo (los archivos `.sig`, `.asc`, `SHA256SUMS.txt` y `latest.json` de abajo son solo firmas criptográficas para el auto-actualizador — puedes ignorarlos):

| Plataforma | ¿Para quién es? | Descarga directa | Tamaño |
| :--- | :--- | :--- | :---: |
| **Android** | **Recomendado** — Celulares y tablets Android 8+ (ARM64) | [**kaniyomi-android-arm64-signed.apk**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.2.0/kaniyomi-android-arm64-signed.apk) | 12.1 MB |
| **Windows** | **Recomendado** — Instalador rápido (Español / Inglés, Windows 10/11 64-bit) | [**Kaniyomi_0.2.0_x64-setup.exe**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.2.0/Kaniyomi_0.2.0_x64-setup.exe) | 3.8 MB |
| **Windows (MSI)** | Instalador alternativo MSI en Español o Inglés | [Español (.msi)](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.2.0/Kaniyomi_0.2.0_x64_es-ES.msi) · [English (.msi)](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.2.0/Kaniyomi_0.2.0_x64_en-US.msi) | 5.4 MB |
| **Linux (Universal)** | **Recomendado** — Cualquier distro (Fedora, Arch, CachyOS, Mint…) | [**Kaniyomi_0.2.0_amd64.AppImage**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.2.0/Kaniyomi_0.2.0_amd64.AppImage) | 90.5 MB |
| **Linux (Ubuntu / Debian)** | Paquete nativo para Ubuntu, Debian, Pop!_OS, Linux Mint | [**Kaniyomi_0.2.0_amd64.deb**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.2.0/Kaniyomi_0.2.0_amd64.deb) | 5.2 MB |
| **Linux (Portable)** | Archivo comprimido con binario + runtime incluido (Arch / instalación local) | [**kaniyomi-linux-x86_64.tar.gz**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.2.0/kaniyomi-linux-x86_64.tar.gz) | 47.1 MB |

> **Nota rápida al instalar:**
> - **Android:** abre el `.apk` y activa *"Permitir instalar apps desconocidas"* cuando Android lo pida. Las futuras actualizaciones se descargan e instalan desde dentro de Kaniyomi.
> - **Windows:** si aparece Windows SmartScreen (*"Windows protegió su PC"*), pulsa **Más información → Ejecutar de todas formas**.
> - **Linux (AppImage):** clic derecho → *Propiedades → Permitir ejecutar como programa* (o `chmod +x Kaniyomi_0.2.0_amd64.AppImage`).

---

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

<details>
<summary>🔐 Verificación criptográfica (avanzado)</summary>

Todos los archivos están firmados localmente con Ed25519 (`.sig`) y GPG (`.asc`), y sus hashes están en `SHA256SUMS.txt`. Kaniyomi verifica automáticamente la firma Ed25519 y el SHA-256 al actualizarse desde dentro de la app.

</details>

Registro completo: [CHANGELOG.md](https://github.com/WilkerDev1/kaniyomi/blob/main/CHANGELOG.md)
