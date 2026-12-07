## Kaniyomi v0.4.0

### 📦 ¿Cuál descargo?

Elige el archivo de tu dispositivo (los archivos `.sig`, `.asc`, `SHA256SUMS.txt` y `latest.json` de abajo son solo firmas criptográficas para el auto-actualizador — puedes ignorarlos):

| Plataforma | ¿Para quién es? | Descarga directa |
| :--- | :--- | :--- |
| **Android** | **Recomendado** — Celulares y tablets Android 8+ (ARM64) | [**kaniyomi-android-arm64-signed.apk**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.0/kaniyomi-android-arm64-signed.apk) |
| **Windows** | **Recomendado** — Instalador rápido (Español / Inglés, Windows 10/11 64-bit) | [**Kaniyomi_0.4.0_x64-setup.exe**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.0/Kaniyomi_0.4.0_x64-setup.exe) |
| **Windows (MSI)** | Instalador alternativo MSI en Español o Inglés | [Español (.msi)](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.0/Kaniyomi_0.4.0_x64_es-ES.msi) · [English (.msi)](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.0/Kaniyomi_0.4.0_x64_en-US.msi) |
| **Linux (Universal)** | **Recomendado** — Cualquier distro (Fedora, Arch, CachyOS, Mint…) | [**Kaniyomi_0.4.0_amd64.AppImage**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.0/Kaniyomi_0.4.0_amd64.AppImage) |
| **Linux (Ubuntu / Debian)** | Paquete nativo para Ubuntu, Debian, Pop!_OS, Linux Mint | [**Kaniyomi_0.4.0_amd64.deb**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.0/Kaniyomi_0.4.0_amd64.deb) |
| **Linux (Portable)** | Archivo comprimido con binario + runtime incluido (Arch / instalación local) | [**kaniyomi-linux-x86_64.tar.gz**](https://github.com/WilkerDev1/kaniyomi/releases/download/v0.4.0/kaniyomi-linux-x86_64.tar.gz) |

> **Nota rápida al instalar:**
> - **Android:** abre el `.apk` y activa *"Permitir instalar apps desconocidas"* cuando Android lo pida. Si ya tienes Kaniyomi, actualiza desde dentro de la app.
> - **Windows:** si aparece Windows SmartScreen (*"Windows protegió su PC"*), pulsa **Más información → Ejecutar de todas formas**.
> - **Linux (AppImage):** clic derecho → *Propiedades → Permitir ejecutar como programa* (o `chmod +x Kaniyomi_0.4.0_amd64.AppImage`).
> - **Reproductor nativo en el escritorio:** instala `mpv` para usarlo. Sin él, Kaniyomi usa su reproductor integrado.

---

### ✨ Novedades

- **Extensiones APK en Android, sin servidor**: instala con un toque las extensiones de anime y manga de tus repositorios de Aniyomi y Mihon.
- **Ajustes de cada extensión en Android**: dirección del servidor, usuario, calidad, idiomas… desde Extensiones o desde el catálogo de la fuente. Las extensiones que los necesitan, como Jellyfin, ya se pueden configurar.
- **Las imágenes de las extensiones se cargan como lo haría la propia extensión**, para que más sitios muestren sus páginas y portadas (por ejemplo, MANGA Plus).
- **Tú eliges dónde va cada extensión de manga**: si usas Suwayomi en Android, puedes instalarla en el teléfono o en el servidor para tenerla también en el PC.
- **Sincronización más fiable**: gana el avance más reciente, lo terminado sigue terminado y las obras que eliminas no reaparecen. Si hace falta tu decisión, Kaniyomi te lo pregunta.
- **Sigue en el PC lo que empezaste en el móvil**: si una obra usa una fuente que no tienes, se abre con la equivalente. Si no la hay, la ficha te dice cómo resolverlo.
- **El botón Atrás funciona como esperas en Android**: cierra una cosa cada vez y pide una segunda pulsación antes de salir.
- **Comunidad rediseñada**: Inicio, Amigos y Clubes.
- **Regulador de dominios (`HostGuard`) y salud pasiva**: Kaniyomi ya no manda pings automáticos cada minuto; deduce el estado de tus fuentes con tu uso normal, regula descargas (1 capítulo por sitio, reanudando sin perder páginas), portadas y Novedades por dominio, y pausa automáticamente un sitio ante `429` o retos de Cloudflare para proteger tu IP.

### ⚙️ Ajustes

- **Sincronización** reúne la cuenta, el servidor y el puente Suwayomi, que antes estaban repartidos entre Seguimiento y Explorar.
- Puedes usar un **token propio** con tu servidor Suwayomi.
- **Novedades** está ahora en la campana de la biblioteca en el móvil.

### 🐛 Correcciones

- Lo que llega de otro dispositivo conserva su fecha en el historial.
- «Marcar como no leído» ya no se deshace al sincronizar.
- Las extensiones instaladas en Suwayomi ya no se repiten en Disponibles.
- En Android vuelven a funcionar JKAnime, AnimeAV1 y WEBTOON.
- Android: Kaniyomi tiene su propio icono, y la hora y la batería se ven en todos los temas.
- Android: al instalar una extensión se indica qué está haciendo (descargar, verificar la firma, cargar las fuentes).
- Textos con más contraste en varios temas.
- Los sitios protegidos por una comprobación de Cloudflare lo dicen con claridad (siguen sin poder abrirse).
- Android: el botón Atrás y los márgenes se mantienen tras cambiar tamaño de texto o colores del sistema, y el teclado ya no tapa los botones de los diálogos.
- Reabrir un capítulo ya completado ya no lo marca como no leído, las fechas anteriores a 2001 se muestran bien y la biblioteca avisa si el filtro `+18` oculta obras guardadas.

### 🔒 Seguridad

- En Android solo se ejecutan extensiones APK **firmadas por Keiyoushi o Yuzono** y descargadas por HTTPS. Las de otros repositorios se rechazan con un aviso.
- El puente de anime del servidor exige iniciar sesión, y solo el administrador puede instalar o quitar extensiones.

> **Para sincronizar bien, actualiza Kaniyomi en todos tus dispositivos.**

<details>
<summary>🔐 Verificación criptográfica (avanzado)</summary>

Todos los archivos están firmados localmente con Ed25519 (`.sig`) y sus hashes están en `SHA256SUMS.txt`. Los archivos `.asc`, si aparecen, son firmas GPG adicionales. Kaniyomi verifica automáticamente la firma Ed25519 y el SHA-256 al actualizarse desde dentro de la app.

</details>

Registro completo: [CHANGELOG.md](https://github.com/WilkerDev1/kaniyomi/blob/main/CHANGELOG.md)
