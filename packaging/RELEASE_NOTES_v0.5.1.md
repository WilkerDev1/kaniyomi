## Kaniyomi v0.5.1

### 📦 ¿Cuál descargo?

Elige el archivo de tu dispositivo (los archivos `.sig`, `.asc`, `SHA256SUMS.txt` y `latest.json` de abajo son solo firmas criptográficas para el auto-actualizador — puedes ignorarlos):

| Plataforma | ¿Para quién es? | Descarga directa |
| :--- | :--- | :--- |
| **Android** | **Recomendado** — Celulares y tablets Android 8+ (ARM64) | [**kaniyomi-android-arm64-signed.apk**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.5.1/kaniyomi-android-arm64-signed.apk) |
| **Windows** | **Recomendado** — Instalador rápido (Español / Inglés, Windows 10/11 64-bit) | [**Kaniyomi_0.5.1_x64-setup.exe**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.5.1/Kaniyomi_0.5.1_x64-setup.exe) |
| **Windows (MSI)** | Instalador alternativo MSI en Español o Inglés | [Español (.msi)](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.5.1/Kaniyomi_0.5.1_x64_es-ES.msi) · [English (.msi)](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.5.1/Kaniyomi_0.5.1_x64_en-US.msi) |
| **Linux (Universal)** | **Recomendado** — Cualquier distro (Fedora, Arch, CachyOS, Mint…) | [**Kaniyomi_0.5.1_amd64.AppImage**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.5.1/Kaniyomi_0.5.1_amd64.AppImage) |
| **Linux (Ubuntu / Debian)** | Paquete nativo para Ubuntu, Debian, Pop!_OS, Linux Mint | [**Kaniyomi_0.5.1_amd64.deb**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.5.1/Kaniyomi_0.5.1_amd64.deb) |
| **Linux (Portable)** | Archivo comprimido con binario + runtime incluido (Arch / instalación local) | [**kaniyomi-linux-x86_64.tar.gz**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.5.1/kaniyomi-linux-x86_64.tar.gz) |

> **Nota rápida al instalar:**
> - **Android:** abre el `.apk` y activa *"Permitir instalar apps desconocidas"* cuando Android lo pida. Si ya tienes Kaniyomi, actualiza desde dentro de la app.
> - **Windows:** si aparece Windows SmartScreen (*"Windows protegió su PC"*), pulsa **Más información → Ejecutar de todas formas**.
> - **Linux (AppImage):** clic derecho → *Propiedades → Permitir ejecutar como programa* (o `chmod +x Kaniyomi_0.5.1_amd64.AppImage`).
> - **Reproductor nativo en el escritorio:** instala `mpv` para usarlo. Sin él, Kaniyomi usa su reproductor integrado.

---

### ✨ Novedades

- **Elige qué guardar en una copia de seguridad**: biblioteca, progreso, marcadores, seguimiento, categorías, repositorios y ajustes. Los inicios de sesión solo se guardan si los marcas.
- **Elige qué restaurar**: al abrir una copia de Kaniyomi, Aniyomi, Mihon o Anikku ves qué contiene y qué fuentes te faltan antes de cambiar nada.
- **El lector empieza en página única y de derecha a izquierda.** Si ya elegiste otro modo, se conserva.
- **Menos bloqueos de las webs**: Kaniyomi va más despacio cuando una fuente avisa de demasiadas peticiones y distingue las que piden una comprobación de las que están caídas.

### 🐛 Correcciones

- **En Android, las copias y las exportaciones ya se guardan de verdad.** Kaniyomi te pregunta dónde guardar el archivo.
- **Cambiar de cuenta con una biblioteca grande** es mucho más rápido y, si se interrumpe, continúa solo.
- **Dos cuentas en un dispositivo**: AniList, MyAnimeList y los marcadores van con la cuenta de cada persona.
- **Estadísticas** cuenta todos los capítulos y episodios.
- **Migrar** ya no toma un piloto o una antología por la obra normal.
- **Texto grande**: menús, pestañas y diálogos se leen enteros.

### ⚠️ Antes de actualizar

- **Si exportaste una copia en Android con la 0.5.0 o una versión anterior, comprueba que el archivo existe.** Lo más probable es que no se guardara: vuelve a crearla con esta versión.
- **Actualiza Kaniyomi en todos tus dispositivos.**

<details>
<summary>🔐 Verificación criptográfica (avanzado)</summary>

Todos los archivos están firmados localmente con Ed25519 (`.sig`) y sus hashes están en `SHA256SUMS.txt`. Los archivos `.asc`, si aparecen, son firmas GPG adicionales. Kaniyomi verifica automáticamente la firma Ed25519 y el SHA-256 al actualizarse desde dentro de la app.

</details>

Registro completo: [CHANGELOG.md](https://github.com/WilkerDev1/kaniyomi/blob/main/CHANGELOG.md)
