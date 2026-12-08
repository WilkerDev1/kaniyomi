## Kaniyomi v0.4.2

### 📦 ¿Cuál descargo?

Elige el archivo de tu dispositivo (los archivos `.sig`, `.asc`, `SHA256SUMS.txt` y `latest.json` de abajo son solo firmas criptográficas para el auto-actualizador — puedes ignorarlos):

| Plataforma | ¿Para quién es? | Descarga directa |
| :--- | :--- | :--- |
| **Android** | **Recomendado** — Celulares y tablets Android 8+ (ARM64) | [**kaniyomi-android-arm64-signed.apk**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.2/kaniyomi-android-arm64-signed.apk) |
| **Windows** | **Recomendado** — Instalador rápido (Español / Inglés, Windows 10/11 64-bit) | [**Kaniyomi_0.4.2_x64-setup.exe**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.2/Kaniyomi_0.4.2_x64-setup.exe) |
| **Windows (MSI)** | Instalador alternativo MSI en Español o Inglés | [Español (.msi)](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.2/Kaniyomi_0.4.2_x64_es-ES.msi) · [English (.msi)](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.2/Kaniyomi_0.4.2_x64_en-US.msi) |
| **Linux (Universal)** | **Recomendado** — Cualquier distro (Fedora, Arch, CachyOS, Mint…) | [**Kaniyomi_0.4.2_amd64.AppImage**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.2/Kaniyomi_0.4.2_amd64.AppImage) |
| **Linux (Ubuntu / Debian)** | Paquete nativo para Ubuntu, Debian, Pop!_OS, Linux Mint | [**Kaniyomi_0.4.2_amd64.deb**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.2/Kaniyomi_0.4.2_amd64.deb) |
| **Linux (Portable)** | Archivo comprimido con binario + runtime incluido (Arch / instalación local) | [**kaniyomi-linux-x86_64.tar.gz**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.2/kaniyomi-linux-x86_64.tar.gz) |

> **Nota rápida al instalar:**
> - **Android:** abre el `.apk` y activa *"Permitir instalar apps desconocidas"* cuando Android lo pida. Si ya tienes Kaniyomi, actualiza desde dentro de la app.
> - **Windows:** si aparece Windows SmartScreen (*"Windows protegió su PC"*), pulsa **Más información → Ejecutar de todas formas**.
> - **Linux (AppImage):** clic derecho → *Propiedades → Permitir ejecutar como programa* (o `chmod +x Kaniyomi_0.4.2_amd64.AppImage`).
> - **Reproductor nativo en el escritorio:** instala `mpv` para usarlo. Sin él, Kaniyomi usa su reproductor integrado.

---

### ✨ Novedades

- **Capítulos continuos**: en modo vertical sigues bajando y empieza el siguiente capítulo. Si prefieres parar al final de cada uno, desactívalo en los ajustes del lector.
- **El capítulo se guarda mientras lees**: las páginas cercanas primero y unas pocas más con cada página que lees. Si te paras, deja de pedir. Puedes elegir hasta dónde llega: el capítulo entero, la mitad o solo las páginas cercanas. Para leer sin conexión, usa Descargar.
- **Desliza el dedo para cambiar de categoría** en la Biblioteca, Explorar, el catálogo de cada fuente y Extensiones.

### 🐛 Correcciones

- **«Saltar intro» ya no se queda en pantalla**: solo aparece al principio del episodio y desaparece al usarlo, también en Android.
- **Linux: sin parpadeos en negro al saltar por la línea de tiempo** en el reproductor integrado.
- Las páginas que ya están cargadas aparecen al instante y las cercanas que fallan se reintentan solas.

<details>
<summary>🔐 Verificación criptográfica (avanzado)</summary>

Todos los archivos están firmados localmente con Ed25519 (`.sig`) y sus hashes están en `SHA256SUMS.txt`. Los archivos `.asc`, si aparecen, son firmas GPG adicionales. Kaniyomi verifica automáticamente la firma Ed25519 y el SHA-256 al actualizarse desde dentro de la app.

</details>

Registro completo: [CHANGELOG.md](https://github.com/WilkerDev1/kaniyomi/blob/main/CHANGELOG.md)
