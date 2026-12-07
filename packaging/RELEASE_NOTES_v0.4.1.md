## Kaniyomi v0.4.1

### 📦 ¿Cuál descargo?

Elige el archivo de tu dispositivo (los archivos `.sig`, `.asc`, `SHA256SUMS.txt` y `latest.json` de abajo son solo firmas criptográficas para el auto-actualizador — puedes ignorarlos):

| Plataforma | ¿Para quién es? | Descarga directa |
| :--- | :--- | :--- |
| **Android** | **Recomendado** — Celulares y tablets Android 8+ (ARM64) | [**kaniyomi-android-arm64-signed.apk**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.1/kaniyomi-android-arm64-signed.apk) |
| **Windows** | **Recomendado** — Instalador rápido (Español / Inglés, Windows 10/11 64-bit) | [**Kaniyomi_0.4.1_x64-setup.exe**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.1/Kaniyomi_0.4.1_x64-setup.exe) |
| **Windows (MSI)** | Instalador alternativo MSI en Español o Inglés | [Español (.msi)](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.1/Kaniyomi_0.4.1_x64_es-ES.msi) · [English (.msi)](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.1/Kaniyomi_0.4.1_x64_en-US.msi) |
| **Linux (Universal)** | **Recomendado** — Cualquier distro (Fedora, Arch, CachyOS, Mint…) | [**Kaniyomi_0.4.1_amd64.AppImage**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.1/Kaniyomi_0.4.1_amd64.AppImage) |
| **Linux (Ubuntu / Debian)** | Paquete nativo para Ubuntu, Debian, Pop!_OS, Linux Mint | [**Kaniyomi_0.4.1_amd64.deb**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.1/Kaniyomi_0.4.1_amd64.deb) |
| **Linux (Portable)** | Archivo comprimido con binario + runtime incluido (Arch / instalación local) | [**kaniyomi-linux-x86_64.tar.gz**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.1/kaniyomi-linux-x86_64.tar.gz) |

> **Nota rápida al instalar:**
> - **Android:** abre el `.apk` y activa *"Permitir instalar apps desconocidas"* cuando Android lo pida. Si ya tienes Kaniyomi, actualiza desde dentro de la app.
> - **Windows:** si aparece Windows SmartScreen (*"Windows protegió su PC"*), pulsa **Más información → Ejecutar de todas formas**.
> - **Linux (AppImage):** clic derecho → *Propiedades → Permitir ejecutar como programa* (o `chmod +x Kaniyomi_0.4.1_amd64.AppImage`).
> - **Reproductor nativo en el escritorio:** instala `mpv` para usarlo. Sin él, Kaniyomi usa su reproductor integrado.

---

### ✨ Novedades

- **Anime Bridge, extensiones de anime también en el PC**: las de Aniyomi se ejecutan en tu servidor de Kaniyomi y aparecen en el PC y en el móvil. El vídeo llega directamente desde cada sitio.
- **¿Dónde instalar?**: en Android eliges si una extensión de anime va en el teléfono (APK local) o en el servidor.
- **Sabes de dónde viene cada fuente**: Explorar muestra `APK`, `Anime Bridge` o `Suwayomi` junto a su idioma.
- **Desactivar no es desinstalar**: puedes ocultar en tu dispositivo una extensión de Anime Bridge. Solo los administradores la instalan o la quitan del servidor.

### ⚙️ Ajustes

- **Sincronización** incluye Anime Bridge: activarlo, cambiar su dirección, ver qué permite tu cuenta y probar la conexión.
- **Sin sesión iniciada, Kaniyomi no contacta con Suwayomi ni Anime Bridge de su servidor.** Si una obra los necesita, te ofrece iniciar sesión. Tu propio Suwayomi en la red local sigue funcionando sin cuenta.

### 🐛 Correcciones

- **Las descargas de manga desde Suwayomi vuelven a funcionar**: fallaban con `HTTP 401 Unauthorized`. Si tu sesión ha caducado, el mensaje te dice qué hacer.
- **Android: instalar y cargar extensiones APK ya no cierra la app.** Cada versión se comprueba ahora antes de publicarse para que no se repita.
- Si un repositorio ha movido el APK de una extensión, Kaniyomi vuelve a leer su índice y lo reintenta.

### 🔒 Seguridad

- **Las extensiones ya no pueden usar tu sesión a través del proxy local**: solo acompaña a las portadas, páginas e iconos de Suwayomi.
- Al cambiar la dirección de un puente, su token se borra en el mismo paso.

> **Anime Bridge necesita una cuenta en tu servidor de Kaniyomi.** Inicia sesión en Comunidad para usarlo.

<details>
<summary>🔐 Verificación criptográfica (avanzado)</summary>

Todos los archivos están firmados localmente con Ed25519 (`.sig`) y sus hashes están en `SHA256SUMS.txt`. Los archivos `.asc`, si aparecen, son firmas GPG adicionales. Kaniyomi verifica automáticamente la firma Ed25519 y el SHA-256 al actualizarse desde dentro de la app.

</details>

Registro completo: [CHANGELOG.md](https://github.com/WilkerDev1/kaniyomi/blob/main/CHANGELOG.md)
