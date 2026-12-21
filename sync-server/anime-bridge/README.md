# kaniyomi-anime-bridge

Ejecuta extensiones `.apk` de **Aniyomi (anime)** en una JVM normal, para los clientes de PC. Es el
equivalente de Suwayomi, que solo admite manga.

No tiene autenticación: se usa a través de `kaniyomi-sync`, en `<servidor>/aniyomi`. El despliegue está
en el [README de sync-server](../README.md).

## Cómo funciona

1. Descarga el APK (HTTPS desde direcciones públicas, incluidas las redirecciones, 64 MiB como máximo), comprueba su firma contra los certificados permitidos y lee su manifiesto.
2. Traduce `classes*.dex` a un `.jar` con [dex2jar](https://github.com/ThexXTURBOXx/dex2jar). Solo al
   instalar: lo normal es menos de 1 s, y unos 15 s en las que traen muchos extractores.
3. Lo carga con su propio `ClassLoader`, que le ofrece la API de Aniyomi (`eu.kanade.tachiyomi`), Injekt
   y la parte de Android que usan las extensiones.

Una actualización solo sustituye a la versión anterior si funciona y la firma el mismo autor. Las
extensiones se cargan al usarlas, y solo las 16 más recientes siguen en memoria.

## API

Los tipos son los de `shared/types.ts`. Los errores son `{ "ok": false, "error": "mensaje" }`, con el
mensaje listo para mostrarlo. `{id}` es el `id` de la fuente, `aniyomi-bridge::<número>`, o solo el número.

| Método | Ruta | Cuerpo | Respuesta |
|---|---|---|---|
| GET | `/api/health` | | `{ ok, service, version, sourceCount }` |
| GET | `/api/extensions` | | `{ pkg, name, version, iconUrl?, nsfw, sources: ExtensionMeta[] }[]` |
| POST | `/api/extensions/install` | `{ apkUrl, pkg, name?, lang?, version?, iconUrl? }` | `{ ok, pkg, sources: ExtensionMeta[] }` |
| DELETE | `/api/extensions/{pkg}` | | `{ ok, pkg }` |
| GET | `/api/sources` | | `ExtensionMeta[]` |
| GET | `/api/sources/{id}/popular?page=1` | | `MediaPage` |
| GET | `/api/sources/{id}/latest?page=1` | | `MediaPage` |
| GET | `/api/sources/{id}/search?q=…&page=1` | | `MediaPage` |
| POST | `/api/sources/{id}/details` | `{ url }` | `MediaItem` |
| POST | `/api/sources/{id}/episodes` | `{ url }` | `ChapterOrEpisode[]` |
| POST | `/api/sources/{id}/videos` | `{ url }` | `VideoSource[]` |

| Código | Significado |
|---|---|
| 400, 404, 405, 413 | Petición incorrecta, o fuente o extensión no instalada |
| 403, 409 | APK de un autor no permitido, o distinto del de la versión instalada |
| 422 | El archivo no es una extensión de anime válida |
| 429 | El sitio pidió parar, ver abajo. Con `Retry-After`, `retryAfterSec` y `X-Kaniyomi-Cooldown: <hasta, en ms>;<motivo>` |
| 502, 504 | Falló la extensión o su sitio, o tardó más de 2 minutos |

## Respeto a los sitios

Todos los usuarios salen a internet con la dirección IP del servidor. Por eso `HostGuard` limita cada sitio a
3 peticiones simultáneas y 4 por segundo (sin contar imágenes y videos), y las peticiones idénticas que
coinciden se envían una sola vez.

Si un sitio responde con un 429, una comprobación anti-bots o un bloqueo, se le deja en paz un tiempo: el que
pida con `Retry-After`, o uno que crece si se repite. Mientras tanto sus peticiones fallan al momento con un 429.
Al terminar pasa una sola petición de prueba y, si va bien, las demás salen más despacio durante un rato.
Las reglas son las mismas que en la app: [HostGuard](../../docs/HOST_GUARD_AND_RATE_LIMITING.md).
Las comprobaciones anti-bots solo se detectan: el puente nunca intenta superarlas.

`HostGuard.kt` y `KeyedCalls.kt` son copias de los del plugin de Android. Cambia los dos a la vez.

## Límites

- **Sin WebView.** Las extensiones que necesitan un navegador para encontrar un video, o para pasar el
  control de Cloudflare, no lo consiguen. Si el episodio tiene otros servidores, esos sí funcionan.
- **Sin servidores locales.** Algunas sirven el video desde `localhost`, que aquí es el contenedor y no el
  PC. Esos videos se descartan.
- **Sin torrents** ni pantalla de ajustes: las extensiones que piden un usuario o una clave no funcionan.
- QuickJS, que usan algunos extractores, solo trae binarios de Linux para x86-64.

## Desarrollo

Requiere un JDK 21 o posterior.

```bash
./gradlew test
ANIME_BRIDGE_DATA=./data ./gradlew run      # http://localhost:4568/api/health
```

Las extensiones no están aisladas del proceso: fuera del contenedor, ejecuta solo las que sean de confianza.

Los tests compilan una extensión de ejemplo (`src/fixture`), la empaquetan en un APK firmado y la usan por
HTTP contra un sitio falso, sin red.

Las versiones de las bibliotecas no son libres: las extensiones están compiladas contra ellas. Con OkHttp
4.12, por ejemplo, fallan 142 de los 163 APK de Yuzono probados (diciembre de 2026).

El código adaptado de Aniyomi y Mihon tiene licencia Apache 2.0. Ver [NOTICE](NOTICE).
