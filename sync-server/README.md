# Kaniyomi Sync Server

Servidor **self-hosted, 100 % Rust + Docker** para tu servidor doméstico **`naski`**. Hace tres cosas:

1. **Sincroniza** biblioteca, progreso de lectura/visionado y repos externos entre
   Kaniyomi Desktop (Linux/Windows) y Kaniyomi Android, **por cuenta de usuario**
   (los datos de una cuenta nunca se mezclan con los de otra).
2. **Social:** cuentas con perfil y estadísticas, amigos, feed de actividad, grupos/clubs
   con recomendaciones y chat, y *watch party* sincronizada.
3. **Hace de mirror y caché** de los repos de extensiones (Keiyoushi, Yuzono) y además
   publica tus **extensiones propias** desde una carpeta.

`docker compose up -d` levanta **kaniyomi-sync (8787)**, **Suwayomi (4567)** y el
**puente de anime** (sin puerto propio, en `http://naski:8787/aniyomi`).

Consumo típico: **~7–20 MB de RAM** (medido: 7 MiB en reposo), imagen de ~135 MB (binario de 5,5 MB), base de datos SQLite en un solo fichero.

---

## 1. Despliegue en `naski` (paso a paso)

```bash
# 1) Copia la carpeta sync-server/ a naski
rsync -av --exclude /target --exclude /data --exclude /.env sync-server/ naski:~/kaniyomi-sync/
ssh naski
cd ~/kaniyomi-sync

# 2) Configuración
cp .env.example .env
openssl rand -hex 32            # copia el resultado…
nano .env                       # …y pégalo en KANIYOMI_SYNC_TOKEN=

# 3) Carpeta de datos con TU usuario como dueño (importante, ver "Permisos")
mkdir -p data/custom-extensions
sed -i "s/^KANIYOMI_UID=.*/KANIYOMI_UID=$(id -u)/; s/^KANIYOMI_GID=.*/KANIYOMI_GID=$(id -g)/" .env

# 4) Construir y arrancar
docker compose up -d --build

# 5) Comprobar
docker compose ps                         # estado "healthy"
curl http://localhost:8787/api/health     # {"ok":true,"service":"kaniyomi-sync",...}
docker compose logs -f kaniyomi-sync
```

> **Primera cuenta = admin.** Abre Kaniyomi Desktop → *Social*, servidor `http://naski:8787`,
> y regístrate: la primera cuenta no necesita código de invitación. Tus amigos sí necesitan el
> código de `KANIYOMI_INVITE_CODE` (si lo dejaste vacío se genera, se guarda en `./data/invite-code`
> y aparece en los logs): `docker compose exec kaniyomi-sync cat /data/invite-code`.
>
> **¿Dejaste `KANIYOMI_SYNC_TOKEN` vacío?** El servidor genera un token "legacy" aleatorio, lo guarda
> en `./data/sync-token` y lo muestra en los logs. Para verlo de nuevo:
> `docker compose exec kaniyomi-sync cat /data/sync-token`

### Suwayomi en el mismo `naski`

`docker compose up -d` también arranca Suwayomi, que ejecuta **las extensiones `.apk` reales de
Keiyoushi** de forma centralizada en tu LAN o Tailscale (WebUI: `http://naski:4567`).
Para arrancar solo uno de los dos: `docker compose up -d kaniyomi-sync` (o `suwayomi`).

En Kaniyomi Desktop: *Ajustes → Suwayomi → URL* `http://naski:4567`.
Los datos de Suwayomi (extensiones instaladas, ajustes) persisten en el volumen `suwayomi-data`.

> Keiyoushi ya solo publica su catálogo en formato **index v2** (`index.pb`, a través de
> `repo.json`). Su `index.min.json` es un stub con un aviso de "Outdated App". Si tu versión
> de Suwayomi muestra ese aviso, actualiza la imagen (`docker compose pull suwayomi`) o
> cambia `SUWAYOMI_EXTENSION_REPOS` en `.env`.

### Puente de anime: extensiones `.apk` de Aniyomi en el PC

`kaniyomi-anime-bridge` es a Aniyomi lo que Suwayomi a Mihon: convierte el código de las extensiones
`.apk` de anime con dex2jar y las ejecuta en una JVM, sin Android. Está en [`anime-bridge/`](anime-bridge/README.md).

- **No publica ningún puerto.** Solo `kaniyomi-sync` comparte red con él, y lo ofrece en `/aniyomi`
  con la misma sesión (`Authorization: Bearer …`) que el resto de la API; sin ella responde `401`.
  No le añadas `ports:`: no tiene usuarios y ejecuta código de terceros.
- **Solo los administradores pueden instalar y desinstalar extensiones.** Todas las cuentas con
  sesión pueden consultar fuentes y reproducir anime, incluso si la sincronización permite acceso
  anónimo. Compose permite por defecto los APK firmados por Yuzono. Para autorizar otros
  certificados, configura `ANIME_BRIDGE_TRUSTED_SIGNERS`. Un valor vacío desactiva la instalación.
- Las extensiones y sus datos están en el volumen `anime_bridge_data`.
- Memoria: unos 85 MB en reposo, con un límite de 512 MB.

```bash
T=<token de sesión>; S=http://naski:8787/aniyomi
curl -H "Authorization: Bearer $T" $S/api/health
curl -H "Authorization: Bearer $T" -H 'Content-Type: application/json' $S/api/extensions/install -d '{
  "pkg": "eu.kanade.tachiyomi.animeextension.es.animeav1",
  "apkUrl": "https://raw.githubusercontent.com/yuzono/anime-repo/repo/apk/aniyomi-es.animeav1-v16.8.apk"
}'
curl -H "Authorization: Bearer $T" $S/api/sources
```

Para no usarlo, deja `ANIYOMI_BRIDGE_URL=` vacío en `.env` y arranca solo los demás:
`docker compose up -d kaniyomi-sync suwayomi`.

### Actualizar

La carpeta de `naski` es una copia, no un clon de git: los archivos nuevos se envían desde el repositorio.
Cada versión del servidor construye su propia imagen (`kaniyomi-sync:<versión>`), así que la anterior sigue disponible.

```bash
# 1) En tu equipo, desde la raíz del repositorio. No toca `.env` ni los datos de naski
rsync -av --exclude /target --exclude /data --exclude '/data.*' --exclude /.env sync-server/ naski:~/kaniyomi-sync/

# 2) En naski: la imagen en uso (apúntala, es a la que se vuelve) y la que se va a construir
ssh naski
cd ~/kaniyomi-sync
docker inspect -f '{{.Config.Image}}' kaniyomi-sync
docker compose config --images | grep kaniyomi-sync

# 3) Construir. El servidor sigue funcionando mientras tanto
docker compose build kaniyomi-sync

# 4) Copia en frío de los datos y arranque con la imagen nueva
docker compose stop kaniyomi-sync && cp -a data "data.$(date +%F-%H%M)"
docker compose up -d --no-build --wait kaniyomi-sync

# 5) Comprobar la versión
curl -s http://localhost:8787/api/health
```

**Las dos imágenes del paso 2 deben ser distintas.** Si son la misma, no construyas todavía: la imagen nueva se quedaría con el
nombre de la que está en uso. Si `.env` tiene una línea `KANIYOMI_SYNC_TAG` de una vuelta atrás, quítala. Si no la tiene,
el servidor cambió sin subir de versión: pon en `.env` un nombre sin usar, por ejemplo `KANIYOMI_SYNC_TAG=0.2.0-2`.

Al cambiar el código del servidor, sube la versión en `Cargo.toml`, en `Cargo.lock` y en `docker-compose.yml`.

La base se actualiza sola al arrancar y conserva los datos.

### Volver a la versión anterior

```bash
cd ~/kaniyomi-sync
docker image ls kaniyomi-sync              # las versiones disponibles
nano .env                                  # KANIYOMI_SYNC_TAG=0.1.0 (la que apuntaste)
docker compose up -d --no-build --wait kaniyomi-sync
curl -s http://localhost:8787/api/health
```

- `--no-build` es importante: si esa imagen ya no existe, el comando falla en lugar de construir el código nuevo con el nombre antiguo.
  Por eso, no ejecutes `docker image prune -a` hasta que la versión nueva lleve unos días funcionando.
- Los datos no se tocan. La versión 4 de la base solo añade una tabla (`title_migrations`): la imagen anterior la ignora
  y al actualizar de nuevo sigue ahí.
- La línea de `.env` manda sobre `docker-compose.yml`. Quítala antes de volver a actualizar.

Solo si la base se ha dañado, recupera también la copia del paso 4. Se pierden las cuentas y la actividad de Comunidad posteriores
a ella. Los dispositivos vuelven a subir su biblioteca y su progreso; de una obra migrada después de la copia puede reaparecer
el historial del título anterior ([casos límite](../docs/SYNC_EDGE_CASES.md)):

```bash
docker compose stop kaniyomi-sync
mv data data.danada && cp -a data.<fecha> data
docker compose up -d --no-build --wait kaniyomi-sync
```

### Exigir una versión mínima de la app

`KANIYOMI_MIN_SYNC_PROTOCOL` decide qué versiones pueden **sincronizar**. Por defecto, todas. Orden para subirlo:

1. Publica la app nueva. Funciona igual con el servidor de antes.
2. Actualiza el servidor. Las apps antiguas siguen sincronizando.
3. Cuando quieras cortar a las antiguas, pon `KANIYOMI_MIN_SYNC_PROTOCOL=2` en `.env` y ejecuta `docker compose up -d kaniyomi-sync`.
   Compruébalo: `curl -s localhost:8787/api/health` muestra `"syncProtocol":{"current":2,"min":2}`.

Para desactivarlo, `KANIYOMI_MIN_SYNC_PROTOCOL=0` y el mismo comando; no hay que construir nada. La app antigua recibe `426` con
«Actualiza Kaniyomi para seguir sincronizando», no pierde nada y sube lo pendiente al actualizarse. Iniciar sesión, Comunidad, los
mirrors, los puentes y buscar actualizaciones le siguen funcionando.

### Permisos

El contenedor **no** corre como root: corre con `KANIYOMI_UID:KANIYOMI_GID` (por defecto `1000:1000`).
Si Docker crea `./data` por ti, será de root y el servidor se negará a arrancar con un mensaje claro. Arréglalo con:

```bash
sudo chown -R "$(id -u):$(id -g)" ./data
```

---

## 2. Conectar los clientes

| Cliente | Dónde | Valor |
|---|---|---|
| Kaniyomi Desktop / Android | URL del servidor de sync | `http://naski:8787` (LAN) o `http://naski.<tu-tailnet>.ts.net:8787` (Tailscale) |
| | Cuenta | usuario + contraseña (Desktop → *Social*); cada login emite un token propio |
| | Token legacy | el de `KANIYOMI_SYNC_TOKEN` (cuenta interna `legacy-default`) |
| Repos externos (Desktop) | Keiyoushi (manga, `pb`) | `http://naski:8787/mirror/keiyoushi/index.pb` |
| | Yuzono (anime, `json`) | `http://naski:8787/mirror/yuzono-anime/index.min.json` |
| | Tus extensiones (`json`) | `http://naski:8787/mirror/custom/index.json` |

Todas las peticiones a `/api/*` (salvo `/api/health`, `/api/auth/register` y `/api/auth/login`) llevan la cabecera:

```
Authorization: Bearer <token de sesión | KANIYOMI_SYNC_TOKEN>
```

El token de sesión (64 hex) que devuelven `register`/`login` funciona como **API key persistente
por usuario** (estilo SyncYomi): no caduca. El token legacy sigue funcionando y sincroniza la
cuenta interna `legacy-default` (al actualizar desde la versión monousuario, todos los datos
existentes pasan a esa cuenta automáticamente).

CORS está abierto (`Access-Control-Allow-Origin: *`, métodos `GET/POST/PATCH/DELETE/OPTIONS`,
cabeceras `Authorization` y `Content-Type`) para que la WebView de Tauri (`tauri://localhost`,
`http://tauri.localhost`) y el modo dev (`http://127.0.0.1:5173`) puedan llamar a la API desde JS.

`/mirror/*` es público por defecto, porque Mihon/Aniyomi en Android no pueden enviar cabeceras
al añadir un repo. Si solo lo usas desde Desktop, puedes protegerlo con `KANIYOMI_MIRROR_REQUIRE_AUTH=true`.

**Seguridad:** no expongas el puerto 8787 a Internet directamente. Usa la LAN, Tailscale o un
reverse proxy con HTTPS (Caddy, Traefik, NPM).

---

## 3. API

Los JSON siguen exactamente `shared/types.ts` (`LibraryEntry`, `ProgressEntry`, `ExternalRepoConfig`).

| Método | Ruta | Auth | Descripción |
|---|---|---|---|
| GET | `/api/health` | no | `{ ok, service, version, uptimeSecs, syncProtocol: { current, min } }` |
| GET | `/api/sync/snapshot` | sí | Estado completo: `{ library, progress, externalRepos, deletedMediaIds, deletedRepoIds, migrations, serverTime }` |
| POST | `/api/sync/push` | sí | Fusiona (LWW + tombstones) y devuelve snapshot canónico + `stats`. Con `?reply=stats`, solo `{ stats, serverTime }` |
| GET | `/api/sync/changes?since=<ms>` | sí | Delta incremental desde el cursor `since` |
| GET | `/api/backup/export` | sí | Descarga `kaniyomi-backup-<ms>.json` |
| POST | `/api/backup/import?mode=merge\|replace` | sí | Restaura un backup |
| POST | `/api/mirror/refresh` | sí | Fuerza el refresco del mirror (409 si ya hay uno en curso) |
| GET | `/api/mirror/status` | sí | Estado de cada fichero del mirror |
| GET | `/mirror/<repo>/<fichero>` | no* | Ficheros cacheados (`index.pb`, `index.min.json`, `repo.json`, `apk/…`, `icon/…`) |
| * | `/suwayomi/api/graphql`, `/suwayomi/api/v1/*` | sí | Suwayomi |
| * | `/aniyomi/api/*` | sí | Puente de anime ([rutas](anime-bridge/README.md#api)). `/aniyomi` a secas equivale a `/aniyomi/api/health` |

Las rutas `/api/sync/*` llevan `?protocol=2` (sin él, 1). Si es menor que `KANIYOMI_MIN_SYNC_PROTOCOL`, responden
`426 { ok: false, error, code: "client_outdated", protocol, minProtocol }` antes de mirar la sesión o el contenido.

Todas las rutas `sync`/`backup` operan **solo sobre los datos del usuario autenticado**.

### Cuentas, amigos, grupos (JSON de `shared/social-types.ts`)

| Método | Ruta | Cuerpo → Respuesta |
|---|---|---|
| POST | `/api/auth/register` | `{ username, displayName, password, inviteCode }` → `{ token, user }` (1.ª cuenta: admin, sin código) |
| POST | `/api/auth/login` | `{ username, password }` → `{ token, user }` |
| GET | `/api/auth/me` | → `UserProfile` (con `stats` reales y `currentlyActive`) |
| POST | `/api/auth/logout` | → `{ ok }`. Deja de valer el token de la petición; los demás dispositivos siguen dentro |
| PATCH | `/api/profile` | `{ displayName?, bio?, avatarUrl?, bannerColor?, shareActivity?, shareFavorites?, shareStats?, shareExtensions? }` → `UserProfile` |
| POST | `/api/auth/change-password` | `{ currentPassword, newPassword }` (≥ 6) → `{ ok: true }` (403 si la actual no coincide; las sesiones siguen válidas) |
| GET | `/api/users/:username/profile` | → `PublicProfileBundle` `{ profile, favorites, sharedExtensions, recentActivity }` (solo amigos, miembros de un grupo común, uno mismo o admin; si no, 403) |
| GET | `/api/admin/invite-code` | (solo admin) → `{ inviteCode }` |
| GET | `/api/friends` | → `FriendRecord[]` (aceptadas y pendientes, `direction: incoming\|outgoing`) |
| POST | `/api/friends/request` | `{ query }` (`@usuario` o código de amigo) → `FriendRecord` |
| POST | `/api/friends/:id/accept` | → `FriendRecord` (solo el destinatario) |
| DELETE | `/api/friends/:id` | → `{ ok: true }` (eliminar / cancelar / rechazar) |
| GET | `/api/activity` | → `ActivityEvent[]` (tuyos + amigos con `shareActivity`, 50 más recientes) |
| GET / POST | `/api/groups` | → `SocialGroup[]` / `{ name, description }` → `SocialGroup` |
| POST | `/api/groups/join` | `{ inviteCode }` → `SocialGroup` |
| GET | `/api/groups/:id` | → `{ group, members, recommendations, messages, watchParty \| null, sharedExtensions }` (solo miembros) |
| POST | `/api/groups/:id/recommendations` | `{ mediaType, sourceId, mediaUrl, title, thumbnailUrl?, comment, rating? }` → `GroupRecommendation` |
| POST | `/api/groups/:id/messages` | `{ body }` → `GroupMessage` |
| POST | `/api/groups/:id/watch-party` | `{ sourceId, mediaUrl, mediaTitle, episodeUrl, episodeName, positionSecs, isPlaying }` → `WatchPartyState` |
| GET / POST | `/api/shared/extensions` | → `SharedExtension[]` (tuyas, de amigos con `shareExtensions`, y de tus grupos) / `{ extId, name, type, lang, version, baseUrl, description?, kind, code?, pkgName?, repoUrl?, groupId? }` → `SharedExtension` |
| DELETE | `/api/shared/extensions/:id` | → `{ ok: true }` (dueño o admin) |
| GET / POST | `/api/shared/media` | → `{ incoming, outgoing }` / `{ toUsername, mediaType, sourceId, mediaUrl, title, thumbnailUrl?, note?, rating? }` → `DirectMediaShare` (solo a amigos o miembros de un grupo común) |
| DELETE | `/api/shared/media/:id` | → `{ ok: true }` (emisor o destinatario) |

Detalles:

- Contraseñas con **Argon2id** (sal aleatoria); los tokens de sesión se guardan como SHA-256.
- `stats`: `mangaInLibrary`/`animeInLibrary` (biblioteca), `chaptersCompleted`/`episodesCompleted`
  (progreso `completed`), `animeMinutesWatched` (posición o duración de cada episodio),
  `favoritesCount` (entradas en una categoría *Favoritos/Favorites*).
- `currentlyActive` = el progreso más reciente; los demás solo lo ven si `shareActivity` es `true`.
- Privacidad (afecta a todos menos a uno mismo): `shareStats: false` pone las `stats` a 0 (también en
  amigos y miembros de grupo), `shareFavorites`/`shareExtensions`/`shareActivity: false` vacían
  `favorites`/`sharedExtensions`/`recentActivity` del perfil público.
- `favorites` del perfil = entradas en *Favoritos/Favorites*; si aún no hay ninguna, las 12 entradas
  de la biblioteca actualizadas más recientemente.
- Extensiones compartidas: `kind` = `native-code` (requiere `code`, máx. 512 KB), `suwayomi-pkg`
  (requiere `pkgName`) o `repo-url` (requiere `repoUrl` http(s)). Con `groupId` solo la ven los miembros.
- Compartir manga/anime genera actividad `shared_media` sin la nota privada (solo `@destinatario`).
- Migración automática: al arrancar, las bases de datos antiguas reciben las columnas nuevas de
  `users` (`ALTER TABLE … ADD COLUMN`) y las tablas `shared_extensions`/`direct_media_shares`, sin perder datos.
- El **feed** se alimenta solo: al hacer push se registran títulos añadidos, capítulos/episodios
  empezados y completados (solo cambios de las últimas 72 h y máx. 10 por tipo y push, para que la
  primera sincronización de una biblioteca antigua no inunde el feed); además recomendaciones y
  entradas a grupos. Los imports de backup no generan actividad.
- Errores: `4xx` con `{ ok: false, error: "<mensaje>" }`.

### Push

```jsonc
POST /api/sync/push
{
  "deviceId": "android-pixel",          // opcional, solo para logs
  "library": [ /* LibraryEntry[] */ ],
  "progress": [ /* ProgressEntry[] */ ],
  "externalRepos": [ /* ExternalRepoConfig[] */ ],
  // removedAt: cuándo se quitó de verdad, si deletedAt tuvo que ser posterior para ganar
  "deletedMediaIds": ["mangadex-en::/title/x", { "mediaId": "…", "deletedAt": 1733400000000, "removedAt": 1733300000000 }],
  "deletedRepoIds":  ["repo-id"],
  "migrations": [{ "id": "…", "from": "fuente-a::/x", "to": "fuente-b::/x", "at": 1733400000000 }],
  "quietMediaIds": ["fuente-b::/x"]     // obras de `library` que no son novedad para los amigos
}
```

Todos los campos son opcionales, así que se pueden enviar deltas parciales. Respuesta: el snapshot completo más

```jsonc
"stats": {
  "library":       { "received": 2, "inserted": 1, "updated": 0, "unchanged": 0, "stale": 1, "deleted": 1 },
  "progress":      { … },
  "externalRepos": { … },
  "migrations":    { … },    // "stale": las que no son válidas
  "conflicts": 1,            // registros entrantes más viejos que los del servidor
  "clampedTimestamps": 0     // timestamps del futuro (> 5 min) recortados
}
```

### Reglas de fusión

- **Last-write-wins:** gana el `lastUpdatedAt` (biblioteca) o el `updatedAt` (progreso) más reciente.
  El progreso se identifica por `mediaId + itemUrl`.
- **Repos externos:** se compara `updatedAt` si el cliente lo envía (campo opcional, extensión del servidor)
  y, si no, `addedAt`. Para sincronizar un cambio de `enabled`, envía `updatedAt: Date.now()`.
- **Tombstones:** borrar un manga/anime genera un tombstone. Una copia vieja de otro dispositivo
  **no lo resucita**; volver a añadirlo después del borrado (con timestamp mayor) sí.
  Una cadena sin `deletedAt` cuenta como borrada "ahora" (hora del servidor).
- **Empate** (mismo timestamp y contenido distinto): gana el último en llegar.
- **Migraciones:** solo se añaden; la primera con un `id` no cambia. Se validan una a una (`id` ≤ 64, títulos ≤ 2.048 y registro
  ≤ 8.192 caracteres) y las que no valen se descartan sin parar el resto. Se guardan 5.000 o 4 MB por usuario. Qué significan juntas lo
  deciden las apps ([caso 9](../docs/SYNC_EDGE_CASES.md#9-migrar-a-otra-fuente)).
- **Relojes rotos:** los timestamps a más de 5 minutos en el futuro se recortan a `ahora + 5 min`.

### Delta sync

1. Primer arranque: `GET /api/sync/changes?since=0` (equivale a un snapshot, `"full": true`).
2. Guarda `serverTime` como cursor.
3. Siguiente vez: `GET /api/sync/changes?since=<cursor>`. Solo llegan los registros que cambiaron
   en el servidor desde entonces, tombstones incluidos.

El cursor es un reloj **del servidor** (estrictamente creciente), no la hora del cliente. Si un
dispositivo que estuvo offline sube datos antiguos, los demás también los reciben en su próximo delta.

### Backups

```bash
TOKEN=$(grep ^KANIYOMI_SYNC_TOKEN .env | cut -d= -f2)
# Exportar
curl -OJ -H "Authorization: Bearer $TOKEN" http://naski:8787/api/backup/export
# Restaurar fusionando (LWW)
curl -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
     --data-binary @kaniyomi-backup-XXXX.json http://naski:8787/api/backup/import
# Restaurar reemplazando: el backup pasa a ser la verdad y lo que falte se borra en todos los dispositivos
curl -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
     --data-binary @kaniyomi-backup-XXXX.json "http://naski:8787/api/backup/import?mode=replace"
```

> En `replace`, el progreso que no está en el backup se borra solo en el servidor (el progreso no tiene
> tombstones). Si un dispositivo aún lo tiene, lo volverá a subir en su próximo push.

Backup "en frío" de todo: copia la carpeta `./data` (`kaniyomi-sync.db*`, `sync-token`, `invite-code`, `mirror/`, `custom-extensions/`).

---

## 4. Mirror de extensiones

- Cada `KANIYOMI_MIRROR_INTERVAL_MINS` (60 por defecto) descarga, con peticiones condicionales (ETag):
  - `keiyoushi/index.pb` y `keiyoushi/repo.json`
  - `yuzono-anime/index.min.json` y `yuzono-anime/repo.json`
- Las escrituras son atómicas y los JSON se validan antes de reemplazar. Si GitHub cae, se sigue
  sirviendo la última copia buena.
- `apk/…` e `icon/…` se descargan la **primera vez** que alguien los pide y quedan cacheados
  (`KANIYOMI_MIRROR_CACHE_ASSETS`). Así, un repo `index.min.json` añadido apuntando al mirror descarga
  los APK desde `naski`. Ojo: `index.pb` (Keiyoushi) contiene URLs absolutas de APK, que los clientes descargan de GitHub.
- Repos adicionales: `KANIYOMI_MIRROR_EXTRA=nombre|https://…/index.min.json;otro|https://…/index.pb`
  quedan servidos en `/mirror/nombre/index.min.json`.
- El estado se consulta con `GET /api/mirror/status`.

### Extensiones propias (`/mirror/custom/index.json`)

Deja ficheros en `./data/custom-extensions/`:

| Fichero | Cómo se indexa |
|---|---|
| `mi-fuente-es.ts` / `.js` / `.mjs` | Lee los campos de la clase Kaniyomi (`readonly id`, `name`, `lang`, `version`, `baseUrl`, `description`, `nsfw`). `extends KaniyomiAnimeSource` ⇒ tipo `anime`. Los ficheros sin `id` (helpers) se ignoran. |
| `tachiyomi-es.foo-v1.4.2.apk` / `aniyomi-es.bar-v14.3.apk` | Deduce `pkg`, `lang`, `version` y tipo del nombre estándar. |
| `<nombre>.json` (sidecar, opcional) | Sobrescribe o añade campos a la entrada del fichero con el mismo nombre base. |
| `icons/<pkg>.png` | Se sirve en `/mirror/custom/icon/<pkg>.png`. |

El índice se genera en cada petición, así que no hace falta reiniciar nada. Tiene el formato
`index.min.json` de Aniyomi (lo entiende el parser del Desktop), y cada fichero se descarga en
`/mirror/custom/apk/<fichero>`.

---

## 5. Variables de entorno

| Variable | Defecto | Descripción |
|---|---|---|
| `KANIYOMI_PORT` | `8787` | Puerto publicado en el host (compose) |
| `KANIYOMI_INVITE_CODE` | — | Código para registrar cuentas (salvo la 1.ª). Vacío ⇒ se autogenera en `/data/invite-code` |
| `KANIYOMI_SYNC_TOKEN` | — | Token Bearer legacy (cuenta `legacy-default`). Vacío ⇒ se autogenera en `/data/sync-token` |
| `KANIYOMI_ALLOW_ANONYMOUS` | `false` | `true` ⇒ API sin auth como `legacy-default` (solo si no hay token) |
| `KANIYOMI_UID` / `KANIYOMI_GID` | `1000` | Usuario del contenedor (dueño de `./data`) |
| `KANIYOMI_MIRROR_ENABLED` | `true` | Activa el refresco periódico |
| `KANIYOMI_MIRROR_INTERVAL_MINS` | `60` | Intervalo de refresco (`0` = solo manual) |
| `KANIYOMI_MIRROR_CACHE_ASSETS` | `true` | Caché bajo demanda de `apk/` e `icon/` |
| `KANIYOMI_MIRROR_REQUIRE_AUTH` | `false` | Exigir token también en `/mirror/*` |
| `KANIYOMI_MIRROR_EXTRA` | — | Repos extra `nombre\|url;…` |
| `KANIYOMI_CUSTOM_EXTENSIONS_DIR` | `/data/custom-extensions` | Carpeta de extensiones propias |
| `KANIYOMI_SUWAYOMI_URL` | `http://suwayomi:4567` (compose) | Puente autenticado `https://<servidor>/suwayomi` → Suwayomi (solo `/api/graphql` y `/api/v1/*`, exige sesión Kaniyomi). Vacío = desactivado |
| `KANIYOMI_MAX_BODY_MB` | `32` | Tamaño máximo de push/import |
| `KANIYOMI_MIN_SYNC_PROTOCOL` | `0` | Protocolo mínimo para sincronizar (`0` = todas las apps, `2` = desde la versión con registros de migración). Un valor no válido cuenta como `0`; uno mayor que el del servidor, como el del servidor |
| `KANIYOMI_WORKER_THREADS` | `2` | Hilos de Tokio |
| `KANIYOMI_DATA_DIR` | `/data` | Carpeta de datos (dentro del contenedor) |
| `KANIYOMI_LISTEN` | `0.0.0.0:8787` | Dirección de escucha (dentro del contenedor) |
| `RUST_LOG` | `info` | Nivel de log (`debug`, `warn`…) |
| `ANIYOMI_BRIDGE_URL` | `http://kaniyomi-anime-bridge:4568` (compose) | Puente autenticado `https://<servidor>/aniyomi` → puente de anime (solo `/api/*`, exige sesión Kaniyomi). `true` = la URL por defecto. Vacío o `false` = desactivado |
| `ANIME_BRIDGE_JAVA_OPTS` | `-Xmx256m` | Memoria de la JVM del puente de anime (el contenedor tiene 512 MB) |
| `ANIME_BRIDGE_TRUSTED_SIGNERS` | Certificado de Yuzono (compose) | SHA-256 de los certificados permitidos, separados por comas. Vacío = instalación desactivada |
| `ANIME_BRIDGE_DEBUG` | `false` | Registra también los mensajes de depuración de las extensiones |
| `SUWAYOMI_PORT` | `4567` | Puerto de Suwayomi |
| `SUWAYOMI_JAVA_OPTS` | `-Xmx1g` | Memoria máxima de la JVM de Suwayomi |
| `SUWAYOMI_EXTENSION_REPOS` | Keiyoushi `repo.json` | Lista JSON de repos para Suwayomi |

---

## 6. Desarrollo local (sin Docker)

```bash
cd sync-server
cargo test                                         # tests unitarios + de integración HTTP
KANIYOMI_DATA_DIR=./data KANIYOMI_SYNC_TOKEN=dev cargo run
curl -H 'Authorization: Bearer dev' localhost:8787/api/sync/snapshot
```

Estructura:

```
src/main.rs     arranque, configuración por env, apagado limpio, subcomando `healthcheck`
src/api.rs        rutas axum, CORS, mapeo de errores + tests end-to-end
src/auth.rs       sesiones Bearer por usuario + token legacy, Argon2id, código de invitación
src/db.rs         SQLite (WAL), migraciones v1→v4, motor LWW/tombstones por usuario + reloj de revisiones, snapshot en JSON fila a fila
src/social.rs     esquema y consultas sociales (usuarios, amigos, actividad, grupos, watch party)
src/social_api.rs rutas sociales + tests end-to-end (aislamiento, amigos, grupos…)
src/error.rs      errores HTTP tipados (4xx) que atraviesan anyhow
src/mirror.rs     mirror periódico, caché de apk/icon e indexador de extensiones propias
src/models.rs     tipos JSON 1:1 con shared/types.ts
src/suwayomi_proxy.rs  proxy autenticado a Suwayomi
src/aniyomi_proxy.rs   proxy autenticado al puente de anime
anime-bridge/     puente de anime (Kotlin/JVM, proyecto Gradle aparte)
```
