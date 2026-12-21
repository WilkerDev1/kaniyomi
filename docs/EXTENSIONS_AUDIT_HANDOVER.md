# Handover: auditoría de extensiones y filtros

Rama `feat/extensions-audit-filters`. Continuar en este orden: español, inglés, multi, luego ja/zh/ko. No gastar tiempo en otros idiomas.

Tabla por fuente: [`extensions-audit.csv`](extensions-audit.csv). Informe: [`EXTENSIONS_AUDIT.md`](EXTENSIONS_AUDIT.md). Arnés reanudable: `scripts/audit-apk-extensions.mts` (`AUDIT_KIND=manga|anime`, `AUDIT_CJK=1`, resultados en `/tmp/kaniyomi-audit/`).

## Estado por origen e idioma

Estados: works / repaired / dead site / blocked by Cloudflare / not checked.

### Kaniyomi (13 incluidas)

| Fuente | Idioma | Estado |
|---|---|---|
| MangaDex, MANGA Plus, ManhwaWeb | es | works |
| AnimeAV1, JKAnime, TioAnime | es | works |
| MangaDex, MANGA Plus, Mangapill, MangaKatana, WEBTOON | en | works |
| Miruro, AnimeHeaven | en | works |

Smoke en vivo: `npm run test:extensions` → 13/13 pass. MangaDex: el primer popular puede tener 0 capítulos con licencia; el smoke prueba los primeros títulos.

### Mihon / Keiyoushi (manga, vía Suwayomi)

| Idioma | Fuentes | works (pass) | upstream | not checked |
|---|---|---|---|---|
| es (incluye es-419, es-MX, es-AR) | 229 | 77 | 152 | 0 |
| en | 592 | 239 | 353 | 0 |
| multi (`all`) | 122 | 71 | 51 | 0 |
| ja/zh/ko | 411 | — | — | 411 (lote interrumpido; no usar resultados parciales) |
| otros | 1472 | — | — | no revisada (idioma fuera de prioridad) |

Upstream mezcla sitio caído, Cloudflare, ajustes/WebView y stubs de Suwayomi. No hay APK editable.

Reparaciones de runtime que desbloquean grupos Mihon en escritorio: cliente Suwayomi ya existente; el arnés de filtros GraphQL usa fragmentos por tipo (`... on SelectFilter { name values }`).

### Aniyomi / Yuzono (anime, vía Anime Bridge)

| Idioma | Fuentes | works (pass) | upstream | not checked |
|---|---|---|---|---|
| es | 48 | 15 | 33 | 0 |
| en | 68 | 33 | 35 | 0 |
| multi | 32 | 10 | 22 | 8 torrents omitidos |
| ja/zh/ko | 19 | 5 | 14 | 0 |
| otros | 167 | — | — | no revisada (idioma fuera de prioridad) |

Repaired (puente): AniPM (stream `localhost` → `/api/local-stream`), MyReadingManga (`Uri.buildUpon`), Samato's Den (`android.text.Html`).

Blocked by Cloudflare / HostGuard (ejemplos): AnimeLatinoHD, Cine24h, SoloLatino, AnimePahe, KickAssAnime, SupJav, MyReadingManga.

## Filtros añadidos

API aditiva: `getSourceFilters(sourceId)` y `search(sourceId, query, page?, filters?)`. `MIN_API_METHODS` 68. UI en español: hoja **Filtrar**.

Fuentes incluidas con filtros reales:

- es: MangaDex, ManhwaWeb, AnimeAV1, TioAnime, JKAnime
- en: MangaDex, Mangapill, MangaKatana, WEBTOON, Miruro, AnimeHeaven
- MANGA Plus es/en: lista vacía (la API oficial no ofrece esos filtros)

APK: FilterList pasa por Suwayomi GraphQL, Anime Bridge `GET /filters` + `filters=` JSON, y el plugin Android (`FilterJson`). No se añadieron filtros a APK de terceros ni a idiomas fuera de prioridad.

## Listo y cómo se probó

- typecheck, `npx tsx tests/verify-contracts.mts`, `tests/source-filters.test.mts`, resto de `tests/*.test.mts`
- `cargo test --manifest-path src-tauri/Cargo.toml --lib` → 188 pass
- `sync-server` tests `aniyomi` → 8 pass
- Anime Bridge `./gradlew test`
- `npm run build:renderer`
- `npm run test:extensions` 13/13
- Lote APK es → en → multi (manga y anime); anime CJK completo
- Hoja Filtrar vista antes en preview mock (Explorar → fuente → Filtrar)

Al cerrar este handover hay que repetir typecheck y `npx tsx tests/verify-contracts.mts --strict`.

## Qué queda, en orden

1. **es / en / multi**: nada de lote pendiente. Revisar upstream solo si se puede arreglar del lado Kaniyomi.
2. **ja/zh/ko manga**: 411 fuentes. Relanzar `AUDIT_KIND=manga AUDIT_CJK=1 AUDIT_OUT=/tmp/kaniyomi-audit/manga`. El JSON local puede tener un prefijo CJK parcial; el CSV de git no lo incluye.
3. Otros idiomas: dejarlos como no revisada (idioma fuera de prioridad).

## Hallazgos y trampas

- No usar emulador si otro agente lo tiene. Esta sesión no usó Android.
- Suwayomi de auditoría sin `libjawt`/CEF: Comikey, Cubari, MangaFire, Manga UP!, Temple Scan, Webcomics, Lunar Manga fallan al rasterizar.
- Stubs Suwayomi: `Typeface` (CloudInsect), `Collator` (Aquellos Que Traducen Scan), `ColorMatrix` (Falco Scan), `ParcelFileDescriptor` (JabraScan), `Resources.getConfiguration()` nulo (Code Arc Mangas, MadaraDex).
- GraphQL: no pedir `name` en la interfaz `Filter`; usar fragmentos. La traza Java `Unknown Source` no es el error `Unknown source`.
- HostGuard escribe «Kaniyomi no puede superar»: es bloqueo anti-bots, no un fallo del adaptador.
- Anime Bridge exige `ANIME_BRIDGE_TRUSTED_SIGNERS` (Yuzono `cbec121a…`). Sin eso, install 403.
- No adjuntar el token del puente a `/stream` de URLs arbitrarias. El token va en cabeceras de vídeo de `/api/local-stream`.
- Búsqueda de prueba `one piece` falla en catálogos CJK aunque el resto del flujo funcione (AniPM zh/ko).
- NSFW: solo recuentos. No descargar ni mostrar medios explícitos.
- No editar MigrateView ni restore de backup en `db.rs`. `shared/types.ts` solo aditivo.
- Resultados vivos: `/tmp/kaniyomi-audit/{manga,anime}/apk-results.json`. Suwayomi `:4567` y Anime Bridge `:4568` de esta sesión ya están parados.
