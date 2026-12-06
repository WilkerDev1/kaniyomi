## Kaniyomi v0.3.0

### 📦 ¿Cuál descargo?

Elige el archivo de tu dispositivo (los archivos `.sig`, `.asc`, `SHA256SUMS.txt` y `latest.json` de abajo son solo firmas criptográficas para el auto-actualizador — puedes ignorarlos):

| Plataforma | ¿Para quién es? | Descarga directa |
| :--- | :--- | :--- |
| **Android** | **Recomendado** — Celulares y tablets Android 8+ (ARM64) | [**kaniyomi-android-arm64-signed.apk**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.3.0/kaniyomi-android-arm64-signed.apk) |
| **Windows** | **Recomendado** — Instalador rápido (Español / Inglés, Windows 10/11 64-bit) | [**Kaniyomi_0.3.0_x64-setup.exe**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.3.0/Kaniyomi_0.3.0_x64-setup.exe) |
| **Windows (MSI)** | Instalador alternativo MSI en Español o Inglés | [Español (.msi)](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.3.0/Kaniyomi_0.3.0_x64_es-ES.msi) · [English (.msi)](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.3.0/Kaniyomi_0.3.0_x64_en-US.msi) |
| **Linux (Universal)** | **Recomendado** — Cualquier distro (Fedora, Arch, CachyOS, Mint…) | [**Kaniyomi_0.3.0_amd64.AppImage**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.3.0/Kaniyomi_0.3.0_amd64.AppImage) |
| **Linux (Ubuntu / Debian)** | Paquete nativo para Ubuntu, Debian, Pop!_OS, Linux Mint | [**Kaniyomi_0.3.0_amd64.deb**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.3.0/Kaniyomi_0.3.0_amd64.deb) |
| **Linux (Portable)** | Archivo comprimido con binario + runtime incluido (Arch / instalación local) | [**kaniyomi-linux-x86_64.tar.gz**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.3.0/kaniyomi-linux-x86_64.tar.gz) |

> **Nota rápida al instalar:**
> - **Android:** abre el `.apk` y activa *"Permitir instalar apps desconocidas"* cuando Android lo pida. Si ya tienes Kaniyomi, actualiza desde dentro de la app.
> - **Windows:** si aparece Windows SmartScreen (*"Windows protegió su PC"*), pulsa **Más información → Ejecutar de todas formas**.
> - **Linux (AppImage):** clic derecho → *Propiedades → Permitir ejecutar como programa* (o `chmod +x Kaniyomi_0.3.0_amd64.AppImage`).
> - **Reproductor nativo en el escritorio:** instala `mpv` para usarlo. Sin él, Kaniyomi usa su reproductor integrado.

---

### ✨ Novedades

- **Rediseño completo con Material Design 3 + Expressive**: como Aniyomi en el móvil y como Mangayomi en el PC, con 9 temas y modos claro, oscuro y negro puro.
- **Trae tu biblioteca de Aniyomi o Mihon**: restaura tu copia `.tachibk` con categorías, progreso e historial, o crea una desde Kaniyomi.
- **Reproductor nativo**: `mpv` en el escritorio y Media3 ExoPlayer en Android.
- **Descargas sin conexión**: guarda capítulos y episodios, con cola y progreso. Las imágenes también se guardan en una caché en disco.
- **Pantallas nuevas**: Actualizaciones, Descargas, Categorías, Estadísticas y Migrar fuente.
- **Todos los ajustes**: 11 secciones y 8 pantallas para el reproductor.

### 🧩 Extensiones

- **13 fuentes ES/EN integradas**, que funcionan sin cuenta:
  - **8 de manga**: MangaDex (ES/EN), MANGA Plus (ES/EN), ManhwaWeb, Mangapill, MangaKatana y WEBTOON.
  - **5 de anime**: AnimeAV1, JKAnime, TioAnime, Miruro y AnimeHeaven.
- MangaDex y MANGA Plus funcionan ahora en Rust puro.
- Los APK que no tienen motor nativo indican claramente que requieren Suwayomi.
- **Android:** las extensiones importadas o compartidas por la Comunidad no se ejecutan hasta que pulsas **Confiar**.

### 🐛 Correcciones

- Android: el ping de las fuentes y la instalación de extensiones vuelven a funcionar.
- Los marcadores se mantienen sincronizados entre la ficha y el lector.
- Los avisos y el botón «Empezar» ya no tapan otros controles.
- Mejor contraste en el modo claro y mejor navegación con teclado.

<details>
<summary>🔐 Verificación criptográfica (avanzado)</summary>

Todos los archivos están firmados localmente con Ed25519 (`.sig`) y sus hashes están en `SHA256SUMS.txt`. Los archivos `.asc`, si aparecen, son firmas GPG adicionales. Kaniyomi verifica automáticamente la firma Ed25519 y el SHA-256 al actualizarse desde dentro de la app.

</details>

Registro completo: [CHANGELOG.md](https://github.com/WilkerDev1/kaniyomi/blob/main/CHANGELOG.md)
