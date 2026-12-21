# Auditoría de extensiones

Fecha: 2026-12-20. Rama `feat/extensions-audit-filters`.

Esta auditoría cubre las 13 extensiones incluidas y las fuentes APK de los repositorios por defecto de Kaniyomi: Keiyoushi (manga) y Yuzono (anime), incluidas las marcadas 18+/NSFW. De las fuentes NSFW solo se registran recuentos; no se descargan ni se muestran páginas ni vídeos.

Orden de trabajo: español (`es`, `es-419`, `es-ES`, `es-MX`, `es-AR`), inglés (`en`), multi (`all` / varios idiomas). Japonés, chino y coreano quedan para después. El resto de idiomas no se prueba ni se repara.

El detalle por fuente está en [`extensions-audit.csv`](extensions-audit.csv). El script reanudable es `scripts/audit-apk-extensions.mts`.

## Cómo se ejecutó

| Capa | Qué se usó |
|---|---|
| Extensiones incluidas | `npm run test:extensions` y un recorrido popular → capítulos/episodios → páginas/vídeos |
| Manga APK en escritorio | Suwayomi local `v2.4.2373` con el índice Keiyoushi |
| Anime APK en escritorio | Anime Bridge local en el puerto 4568, firmante Yuzono |
| Android | Sin emulador. El runtime APK aplica `FilterList` en código |

Pausa de 1,2 s entre llamadas. Los torrents de anime se omiten.

Clases:

- **pass**: popular, búsqueda, ficha, lista y contenido respondieron. Si la fuente no tiene recientes, ese paso no cuenta como fallo.
- **upstream**: el sitio, Cloudflare, un ajuste que pide la extensión, un stub de Android de Suwayomi, o el APK de origen.
- **kaniyomi**: fallo del runtime o del adaptador de Kaniyomi.

## Extensiones incluidas

Las 13 pasan el smoke test en vivo.

| Fuente | Id | Idioma | Resultado |
|---|---|---|---|
| MangaDex (Español) | `mangadex-es` | es | pass — popular 20, capítulos 3, páginas 27 |
| MANGA Plus (Español) | `mangaplus-es` | es | pass — popular 23, capítulos 6, páginas 18 |
| ManhwaWeb | `manhwaweb-es` | es | pass — popular 30, capítulos 179, páginas 37 |
| AnimeAV1 | `animeav1-es` | es | pass — popular 20, episodios 25, vídeos 10 |
| JKAnime | `jkanime-es` | es | pass — popular 50, episodios 1180, vídeos 5 |
| TioAnime | `tioanime-es` | es | pass — popular 20, episodios 8, vídeos 3 |
| MangaDex (English) | `mangadex-en` | en | pass — popular 20, capítulos 100, páginas 35 |
| MANGA Plus (English) | `mangaplus-en` | en | pass — popular 30, capítulos 6, páginas 20 |
| Mangapill | `mangapill-en` | en | pass — popular 10, capítulos 405, páginas 24 |
| MangaKatana | `mangakatana-en` | en | pass — popular 19, capítulos 3847, páginas 13 |
| WEBTOON | `webtoon-en` | en | pass — popular 30, capítulos 131, páginas 127 |
| Miruro | `miruro-en` | en | pass — popular 24, episodios 25, vídeos 12 |
| AnimeHeaven | `animeheaven-en` | en | pass — popular 30, episodios 12, vídeos 3 |

MangaDex: el primer título popular puede ser una obra con licencia y 0 capítulos alojados. El smoke prueba los primeros títulos y encuentra capítulos.

Filtros: todas salvo MANGA Plus, que devuelve una lista vacía porque la API oficial no ofrece esos filtros.

## Español

### Manga Keiyoushi

| Nivel | Fuentes | NSFW | pass | upstream | kaniyomi |
|---|---|---|---|---|---|
| Español | 229 | 65 | 77 | 152 | 0 |

Incluye `es` y variantes regionales. Fallos de instalación en este equipo: Aquellos Que Traducen Scan (`android.icu.text.Collator` stub de Suwayomi) y Falco Scan (`android.graphics.ColorMatrix` stub de Suwayomi). CloudInsect pide páginas y el stub `android.graphics.Typeface` aborta. Code Arc Mangas falla en páginas porque `Resources.getConfiguration()` llega nulo en el stub. JabraScan falla en `ParcelFileDescriptor.open`. Esas piezas pertenecen al servidor Suwayomi de la auditoría.

### Anime Yuzono

| Nivel | Fuentes | NSFW | pass | upstream | kaniyomi |
|---|---|---|---|---|---|
| Español | 48 | 11 | 15 | 33 | 0 |

HostGuard detuvo varias fuentes españolas con comprobación anti-bots (AnimeLatinoHD, Cine24h, DeTodo Peliculas, SoloLatino, Zonaleros).

## Inglés

### Manga Keiyoushi

| Nivel | Fuentes | NSFW | pass | upstream | kaniyomi |
|---|---|---|---|---|---|
| Inglés | 592 | 183 | 239 | 353 | 0 |

### Anime Yuzono

| Nivel | Fuentes | NSFW | pass | upstream | kaniyomi |
|---|---|---|---|---|---|
| Inglés | 68 | 37 | 33 | 35 | 0 |

## Multi

### Manga Keiyoushi

| Nivel | Fuentes | NSFW | pass | upstream | kaniyomi |
|---|---|---|---|---|---|
| Multi | 122 | 84 | 71 | 51 | 0 |

Incluye MangaDex, Comick, Batoto y fuentes autoalojadas (`all`). Komga, LANraragi, Jellyfin y similares piden dirección o credenciales en ajustes.

### Anime Yuzono

| Nivel | Fuentes | NSFW | pass | upstream | kaniyomi |
|---|---|---|---|---|---|
| Multi | 32 | 10 | 10 | 22 | 0 |

Ocho fuentes torrent/debrid de este nivel se omitieron: Hentai Torrent, Nyaa, Nyaa Sukebein, PTorrent, Stremio, Subsplease, Torrentio y Torrentio Anime.

## Japonés, chino y coreano

Anime Yuzono: 19 fuentes recorridas. pass 5 (Jable zh/ja, Hanime1.me, 爱壹帆, 泥视频). upstream 14: HostGuard (MyReadingManga, SupJav, Aniweek), HTTP 404/405, JSON inválido, listado vacío, y AniPM zh/ko porque la búsqueda `one piece` devolvió 0 aunque popular, ficha, episodios y vídeos sí respondieron.

Manga Keiyoushi: el lote se interrumpió. El catálogo tiene 411 fuentes CJK. Quedan pendientes.

## Idiomas fuera de prioridad

no revisada (idioma fuera de prioridad): 1472 fuentes de manga y 167 de anime (árabe, indonesio, tailandés, vietnamita, ruso, turco, portugués, francés, alemán, italiano, polaco y el resto). No se probaron ni se repararon.

## Runtime APK

Comprobado en vivo:

- Suwayomi: catálogo Keiyoushi, instalación, popular/recientes/búsqueda, filtros de MangaDex, ficha, capítulos y páginas. Un filtro de género TriState cambió la búsqueda.
- Anime Bridge: instalación de AnimeAV1, popular/recientes/búsqueda, 5 filtros, ficha, episodios y vídeos. Una búsqueda con el grupo Tipo marcado devolvió títulos.
- En este equipo, Suwayomi no tiene `libjawt`/CEF. Fuentes que rasterizan (Comikey, Cubari, MangaFire, Manga UP!, Temple Scan, Webcomics, Lunar Manga) fallan al listar o al pedir páginas.

## Correcciones en Kaniyomi

| Problema | Efecto | Arreglo |
|---|---|---|
| Anime Bridge descartaba vídeos `localhost` | Fuentes como AniPM no devolvían ningún vídeo en el PC | El puente arranca el `HttpServer` de la extensión y publica el stream en `/api/local-stream`. AniPM pasó a devolver vídeos. |
| Faltaba `Uri.buildUpon()` | MyReadingManga no podía buscar ni listar recientes | Stub de `Uri.Builder` en el puente |
| Faltaba `android.text.Html` | Samato's Den: Videos no listaba | Stub de `Html.fromHtml` |
| La consulta GraphQL de filtros pedía `name` en la interfaz `Filter` | El arnés no podía leer filtros | Fragmentos por tipo, igual que el cliente de Kaniyomi |

## Fallos que siguen

- Cloudflare o «Cloudflare bypass currently disabled» en Suwayomi.
- HostGuard: comprobación anti-bots que Kaniyomi no supera.
- La extensión pide usuario, token, ruta, WebView o compra.
- Stubs de Suwayomi (`Typeface`, `Collator`, `ColorMatrix`, `ParcelFileDescriptor`, `Resources.getConfiguration`, `libjawt`).
- Sitios caídos, DNS, timeout, HTTP 4xx/5xx, listados vacíos.

En español, inglés y multi no quedó un fallo de grupo del adaptador de Kaniyomi.

## Android

No se usó emulador. En `MangaCalls` y `AnimeCalls` del plugin, `search` aplica el `FilterList` recibido y la acción `filters` serializa `getFilterList()`. `packages/mobile-runtime` reenvía `getSourceFilters` y el cuarto argumento de `search` a las extensiones TypeScript.

## Qué queda fuera

- No se pueden editar los APK de Keiyoushi ni de Yuzono.
- Torrents de anime omitidos.
- Manga CJK pendiente. Anime CJK recorrido. Otros idiomas: no revisada (idioma fuera de prioridad).
