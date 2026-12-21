## Kaniyomi v0.5.0

### 📦 ¿Cuál descargo?

Elige el archivo de tu dispositivo (los archivos `.sig`, `.asc`, `SHA256SUMS.txt` y `latest.json` de abajo son solo firmas criptográficas para el auto-actualizador — puedes ignorarlos):

| Plataforma | ¿Para quién es? | Descarga directa |
| :--- | :--- | :--- |
| **Android** | **Recomendado** — Celulares y tablets Android 8+ (ARM64) | [**kaniyomi-android-arm64-signed.apk**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.5.0/kaniyomi-android-arm64-signed.apk) |
| **Windows** | **Recomendado** — Instalador rápido (Español / Inglés, Windows 10/11 64-bit) | [**Kaniyomi_0.5.0_x64-setup.exe**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.5.0/Kaniyomi_0.5.0_x64-setup.exe) |
| **Windows (MSI)** | Instalador alternativo MSI en Español o Inglés | [Español (.msi)](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.5.0/Kaniyomi_0.5.0_x64_es-ES.msi) · [English (.msi)](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.5.0/Kaniyomi_0.5.0_x64_en-US.msi) |
| **Linux (Universal)** | **Recomendado** — Cualquier distro (Fedora, Arch, CachyOS, Mint…) | [**Kaniyomi_0.5.0_amd64.AppImage**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.5.0/Kaniyomi_0.5.0_amd64.AppImage) |
| **Linux (Ubuntu / Debian)** | Paquete nativo para Ubuntu, Debian, Pop!_OS, Linux Mint | [**Kaniyomi_0.5.0_amd64.deb**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.5.0/Kaniyomi_0.5.0_amd64.deb) |
| **Linux (Portable)** | Archivo comprimido con binario + runtime incluido (Arch / instalación local) | [**kaniyomi-linux-x86_64.tar.gz**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.5.0/kaniyomi-linux-x86_64.tar.gz) |

> **Nota rápida al instalar:**
> - **Android:** abre el `.apk` y activa *"Permitir instalar apps desconocidas"* cuando Android lo pida. Si ya tienes Kaniyomi, actualiza desde dentro de la app.
> - **Windows:** si aparece Windows SmartScreen (*"Windows protegió su PC"*), pulsa **Más información → Ejecutar de todas formas**.
> - **Linux (AppImage):** clic derecho → *Propiedades → Permitir ejecutar como programa* (o `chmod +x Kaniyomi_0.5.0_amd64.AppImage`).
> - **Reproductor nativo en el escritorio:** instala `mpv` para usarlo. Sin él, Kaniyomi usa su reproductor integrado.

---

### ✨ Novedades

- **«Migrar», rehecho**: pulsa Migrar en un título y Kaniyomi lo busca al momento en las fuentes de tus idiomas, con la mejor coincidencia arriba. Eliges qué llevarte (progreso, marcadores, categoría y seguimiento) y ves antes qué se quedaría fuera.
- **Migración masiva**: selecciona varios títulos en la Biblioteca y Kaniyomi busca cada uno. Lo dudoso queda aparte para que lo revises.
- **Un título migrado es el mismo en todos tus dispositivos**, aunque lo migraras sin conexión o sin sesión iniciada.
- **Bibliotecas de miles de títulos**: la app va más fluida y la sincronización continúa donde se quedó si se corta la red.
- **Entrar con otra cuenta ya no mezcla las bibliotecas**: Kaniyomi pregunta si quieres usar solo la de esa cuenta o unir las dos.
- **Registros de diagnóstico** en Ajustes → Avanzado: si algo falla, exporta el archivo JSON y adjúntalo al informar del problema. Contraseñas, tokens y cookies van ocultos.
- **Ajustes más claros** y mejor accesibilidad.

### 🐛 Correcciones

- **Una copia de seguridad dañada** recupera todo lo que está sano y te dice qué no se pudo leer.
- **Restaurar una copia y sincronizar después ya no deshace lo restaurado**, y «Borrar historial» se mantiene borrado.
- **Un dato dañado ya no detiene la sincronización.**
- **Android**: la app ya no se cierra si el sistema termina el proceso que dibuja la pantalla. Se recarga y ofrece seguir donde estabas.
- **Historial y Estadísticas** ya no se quedan vacíos en Anime cuando has leído muchos mangas después, ni al revés.

### ⚠️ Antes de actualizar

- **Actualiza Kaniyomi en todos tus dispositivos.** Más adelante, el servidor dejará de sincronizar con la 0.4.2 y anteriores. No se pierde nada: lo pendiente se sube al actualizar.
- **Si tienes tu propio servidor**, actualízalo antes que la app.

<details>
<summary>🔐 Verificación criptográfica (avanzado)</summary>

Todos los archivos están firmados localmente con Ed25519 (`.sig`) y sus hashes están en `SHA256SUMS.txt`. Los archivos `.asc`, si aparecen, son firmas GPG adicionales. Kaniyomi verifica automáticamente la firma Ed25519 y el SHA-256 al actualizarse desde dentro de la app.

</details>

Registro completo: [CHANGELOG.md](https://github.com/WilkerDev1/kaniyomi/blob/main/CHANGELOG.md)
