# Operación, Despliegue y Mantenimiento de Kaniyomi

Esta guía cubre cómo operar el servidor autoalojado (`kaniyomi-sync` + `Suwayomi-Server`), verificar la salud del ecosistema, mantener instalaciones en Linux/Windows/Android y diagnosticar problemas frecuentes.

---

## 1. Arquitectura del servidor autoalojado

El servidor oficial vive en `https://kaniyomi.ishiroart.com`, expuesto por HTTPS mediante **Cloudflare Tunnel** sin necesidad de abrir puertos en el router doméstico.

| Servicio | Puerto interno | Rol |
|---|---|---|
| `kaniyomi-sync` | `8787` | API Rust de cuentas, códigos de invitación, sincronización de biblioteca/progreso, Comunidad (perfiles, amigos, favoritos, clubes, Watch Party), mirrors de repositorios y proxy autenticado `/suwayomi`. |
| `kaniyomi-suwayomi` | `4567` | Instancia de Suwayomi-Server (`v2.4.x`) que ejecuta extensiones APK de Mihon/Keiyoushi (1,724+ fuentes de manga) accesible solo a través del proxy autenticado de `kaniyomi-sync`. |

### Endpoints principales

- `GET /api/health` — estado del servidor, versión y *uptime*.
- `GET /mirror/keiyoushi/index.pb` — espejo en caché del catálogo Protobuf de Keiyoushi.
- `GET /mirror/yuzono-anime/index.min.json` — espejo en caché del catálogo JSON de Yuzono Anime.
- `POST /suwayomi/api/graphql` — puente hacia Suwayomi (requiere `Authorization: Bearer <session_token>`, responde `401` sin sesión).
- `/api/auth/*`, `/api/sync/*`, `/api/social/*`, `/api/admin/*` — autenticación, sync y comunidad (documentación completa en [`sync-server/README.md`](../sync-server/README.md)).

### Despliegue con Docker Compose

En el servidor Linux (por ejemplo un mini-PC o NAS con Docker y Compose):

```bash
cd sync-server
cp .env.example .env
# Edita .env con tus valores reales (JWT_SECRET, ADMIN_PASSWORD, SUWAYOMI_UPSTREAM_URL, etc.)
docker compose up -d --build
```

**Actualizar `kaniyomi-sync` y volver atrás.** La carpeta de producción es una copia de `sync-server/`, no un clon de git. El orden es: enviar los archivos con `rsync` (sin `.env` ni `data`), comprobar que la imagen nueva tiene un nombre distinto de la que está en uso, construir, copiar `data` con el servidor parado y arrancar. Para volver atrás se pone la versión anterior en `KANIYOMI_SYNC_TAG` (`.env`) y se arranca con `--no-build`. Los comandos están en [Actualizar](../sync-server/README.md#actualizar) y [Volver a la versión anterior](../sync-server/README.md#volver-a-la-versión-anterior).

> **Nota sobre Suwayomi + Keiyoushi:** En la WebUI de Suwayomi (solo accesible en LAN o túnel privado), añade el repositorio de extensiones usando la URL `https://raw.githubusercontent.com/keiyoushi/extensions/repo/repo.json` (Suwayomi v2.4 usa `repo.json` para poblar las 1,724 extensiones; la app Kaniyomi consume además `index.pb` directamente).

---

## 2. Alta de amigos y administración

1. Los usuarios instalan Kaniyomi desde [GitHub Releases](https://github.com/WilkerDev1/kaniyomi/releases/latest).
2. La app ya trae configuradas por defecto:
   - **Servidor Sync / Comunidad:** `https://kaniyomi.ishiroart.com`
   - **Puente Suwayomi:** `https://kaniyomi.ishiroart.com/suwayomi`
3. Desde la cuenta administradora en **Comunidad**, genera códigos de invitación para tus amigos.
4. Cada amigo abre **Comunidad → Crear cuenta**, introduce su código de invitación y automáticamente obtiene sincronización entre dispositivos y acceso autenticado al puente Suwayomi.

---

## 3. Suite de verificación y QA

Antes de cada commit grande o release, ejecuta estas comprobaciones desde la raíz del repo:

```bash
# 1. Compilar ext-host y frontend + validar tipos TypeScript
npm run build:ext-host
npm run typecheck
npm run build:renderer

# 2. Verificar contratos estrictos (paridad de la API, 13 extensiones integradas, URLs por defecto)
npx tsx tests/verify-contracts.mts --strict

# 3. Smoke test en vivo contra producción (https://kaniyomi.ishiroart.com)
npx tsx tests/verify-production-naski.mts

# 4. Tests unitarios Rust (núcleo Tauri + plugin Android + Sync Server)
KANIYOMI_OFFLINE=1 cargo test --manifest-path src-tauri/Cargo.toml
cargo test --manifest-path src-tauri/android-plugin/Cargo.toml
npm run test:sync

# 5. Salud de fuentes y límites por sitio (sin red)
npx tsx tests/source-health.test.mts
npx tsx tests/host-guard.test.mts

# 6. anime-bridge (JDK 21+). La CI también lo ejecuta (`anime-bridge-check` en ci.yml)
(cd sync-server/anime-bridge && ./gradlew test)

# 7. Trackers (AniList / MAL) y pruebas EN VIVO de las 13 extensiones integradas
npm run test:trackers
npm run test:extensions
```

> **Nota:** `npm run test:extensions` hace varias peticiones reales a cada sitio. Ejecútalo como mucho una vez antes de publicar, no para diagnosticar ni en bucle. Para una fuente rota, sigue el [manual de mantenimiento](AGENT_MAINTENANCE_GUIDE.md#2-playbook-1-diagnosticar-una-extensión-rota), que también tiene la [lista completa de verificación](AGENT_MAINTENANCE_GUIDE.md#6-playbook-5-verificación-obligatoria).

Consulta [`tests/README.md`](../tests/README.md) para más detalles sobre cada verificación.

---

## 4. Ciclo completo de publicación de una nueva versión

Resumen rápido (guía detallada y comandos de verificación en [`docs/RELEASE_AND_SIGNING.md`](RELEASE_AND_SIGNING.md)):

1. Actualiza la versión en `package.json` y `src-tauri/Cargo.toml` (ambas deben coincidir; `src-tauri/tauri.conf.json` lee automáticamente `../package.json`).
2. Actualiza `CHANGELOG.md` y crea `packaging/RELEASE_NOTES_vX.Y.Z.md` incluyendo la tabla **«¿Cuál descargo?»** con los enlaces directos de descarga.
3. Ejecuta la suite de verificación de la sección anterior.
4. Haz commit, push a `main` y crea la etiqueta anotada:
   ```bash
   git tag -a vX.Y.Z -m "Kaniyomi vX.Y.Z"
   git push origin vX.Y.Z
   ```
5. Espera a que terminen en verde los 3 jobs de `.github/workflows/release.yml` (`build-linux`, `build-windows`, `build-android`).
6. Desde la laptop con tus claves locales (`~/.config/kaniyomi-signing/`), firma y publica:
   ```bash
   ./scripts/sign-and-publish-release.sh vX.Y.Z --notes packaging/RELEASE_NOTES_vX.Y.Z.md
   ```
7. Actualiza tu instalación local de Linux (o simplemente abre Kaniyomi y deja que se auto-actualice desde el popup):
   ```bash
   npx tauri build --no-bundle && ./scripts/install-linux-desktop.sh
   ```

---

## 5. Respaldo de claves de firma

Guarda una copia cifrada y sin conexión de `/home/<usuario>/.config/kaniyomi-signing/`:
- `kaniyomi-release.keystore`
- `keystore.pass`
- `kaniyomi-ed25519.pem`
- `kaniyomi-ed25519.pub`

**Reglas críticas:**
- Nunca subas ninguno de los 3 archivos privados a Git, Discord, nube sin cifrar ni secretos de GitHub Actions.
- Conservar `kaniyomi-release.keystore` es obligatorio para que Android permita actualizar Kaniyomi encima de una versión ya instalada sin perder datos.
- La clave pública Ed25519 oficial embebida en el binario tiene huella SHA-256 (DER):
  `d8ec6da7fe0cefcda74f6572b721723a769715030223b0d6d9d7d52406665128`.

---

## 6. Solución de problemas frecuentes

### Linux: rendimiento gráfico / WebKitGTK
- Kaniyomi **no** desactiva `WEBKIT_DISABLE_DMABUF_RENDERER` para mantener aceleración por GPU (Intel Iris Xe / AMD / Wayland). Si en alguna GPU NVIDIA antigua aparece pantalla en blanco, prueba lanzar temporalmente con `WEBKIT_DISABLE_DMABUF_RENDERER=1 kaniyomi`.
- Si lanzas `kaniyomi` desde terminal y no encuentra extensiones, verifica que `~/.local/share/kaniyomi/runtime/dist/ext-host.mjs` exista y que `node` (v22+) o `bun` esté instalado (o usa el tarball portable que ya incluye `runtime/bin/node`).

### Android: permiso al auto-actualizar
- En Android 8+ (API 26+), la primera vez que pulses **Actualizar** dentro de la app, Android abrirá la pantalla de *Instalar aplicaciones desconocidas* para Kaniyomi. Activa el interruptor, vuelve atrás y pulsa **Actualizar** de nuevo; a partir de ahí el instalador del sistema se abrirá directo.
- Si instalaste antes una versión firmada con otro certificado (p. ej. una compilación debug), desinstálala primero antes de instalar el APK firmado oficial.

### Windows: aviso de SmartScreen
- Como los binarios se firman con Ed25519/GPG (sin certificado comercial Authenticode de pago), Windows SmartScreen puede mostrar *"Windows protegió su PC"*. Pulsa **Más información → Ejecutar de todas formas**.

### Una fuente aparece «En pausa», «Protegida por su web» o con «Bloqueo Cloudflare»
- Es el comportamiento previsto: el sitio ha pedido calma o exige una verificación, y Kaniyomi deja de insistir. Espera, abre el sitio en el navegador o cambia de fuente en **Explorar → Migrar**.
- En `anime-bridge`, todos los usuarios salen por la IP del servidor, así que una pausa afecta a todos. La respuesta `429` indica la espera en `Retry-After`.
- Más detalles en [HostGuard: diagnóstico rápido](HOST_GUARD_AND_RATE_LIMITING.md#8-diagnóstico-rápido).

### GitHub Releases / Auto-updater devuelve 404
- El repositorio `WilkerDev1/kaniyomi` debe permanecer **público** para que tanto los enlaces de descarga directa como `https://api.github.com/repos/WilkerDev1/kaniyomi/releases/latest` funcionen sin token de GitHub.
