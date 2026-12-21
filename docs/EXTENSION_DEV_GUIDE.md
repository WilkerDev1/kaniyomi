# Guía de desarrollo de extensiones — Kaniyomi

Esta guía explica cómo funcionan las extensiones en **Mihon** (manga) y **Aniyomi** (anime), y cómo se traduce ese mismo modelo a **Kaniyomi** en TypeScript. Al terminar deberías poder leer cualquier extensión de `extensions/` y escribir la tuya, con búsquedas filtradas y sin sobrecargar el sitio.

Corresponde a **Kaniyomi v0.4.0**. Cuando la app todavía no ofrece algo que sí tienen Mihon o Aniyomi, la guía lo dice y propone qué hacer mientras tanto.

| Si buscas… | Ve a |
|---|---|
| Entender el modelo | [1](#1-la-idea-en-30-segundos) y [2](#2-mihonaniyomi-kotlin-vs-kaniyomi-typescript) |
| Escribir tu primera fuente | [3](#3-anatomía-de-una-extensión) y [8](#8-paso-a-paso-crear-tu-propia-extensión) |
| No acabar bloqueado | [5](#5-convivir-con-hostguard) |
| Géneros, estado, año, orden… | [6](#6-filtros-de-contenido) |
| Ajustes, espejos y credenciales | [7](#7-ajustes-de-una-fuente-sourcepreference) |
| Un ejemplo completo con tests | [10](#10-ejemplo-completo-filtros-paginación-y-errores) |

---

## 1. La idea en 30 segundos

Una extensión es **una clase que sabe hablar con un sitio web**. La app no sabe nada de HTML ni de APIs: solo llama a métodos con nombres fijos y recibe objetos con forma fija.

```
                ┌────────────── App (Kaniyomi) ──────────────┐
                │  Explorar   Buscar   Ficha   Lector/Player │
                └─────┬─────────┬────────┬──────────┬────────┘
                      │         │        │          │
        getPopular()  │ search()│ getDetails()      │ getPageList() / getVideoList()
        getLatest()   │         │ getChaptersOrEpisodes()
                      ▼         ▼        ▼          ▼
                ┌──────────── Tu extensión (.ts) ────────────┐
                │  fetchHtml / fetchJson  →  cheerio / JSON  │
                └──────────────────────┬─────────────────────┘
                                       ▼
                                 Sitio web / API
```

Mihon y Aniyomi hacen exactamente lo mismo, pero en Kotlin, compilado a APK.

---

## 2. Mihon/Aniyomi (Kotlin) vs Kaniyomi (TypeScript)

| Concepto | Mihon / Aniyomi (Kotlin) | Kaniyomi (TypeScript) |
|---|---|---|
| Clase base manga | `HttpSource` / `ParsedHttpSource` | `KaniyomiMangaSource` |
| Clase base anime | `AnimeHttpSource` / `ParsedAnimeHttpSource` | `KaniyomiAnimeSource` |
| Cliente HTTP | OkHttp (`client.newCall(GET(url)).execute()`) | `fetch` vía `this.request()` / `fetchText()` / `fetchJson()` / `fetchHtml()` |
| Parser HTML | Jsoup (`document.select("a")`) | cheerio (`$('a')`) |
| JSON | kotlinx.serialization (`@Serializable data class`) | `interface` de TypeScript + `fetchJson<T>()` |
| Headers | `override fun headersBuilder()` | `override get defaultHeaders()` + `headers` en cada resultado |
| Serie | `SManga` / `SAnime` | `MediaItem` |
| Página de resultados | `MangasPage(mangas, hasNextPage)` | `MediaPage { items, hasNextPage }` |
| Capítulo / episodio | `SChapter` / `SEpisode` | `ChapterOrEpisode` |
| Imagen de capítulo | `Page(index, url, imageUrl)` | `MangaPageImage { index, imageUrl, headers? }` |
| Vídeo | `Video(url, quality, videoUrl, headers)` | `VideoSource { url, quality, isHls?, headers?, subtitles? }` |
| Estado | `SManga.ONGOING` (= 1), `COMPLETED` (= 2)… | `'ONGOING' \| 'COMPLETED' \| 'HIATUS' \| …` |
| Filtros de búsqueda | `FilterList` con `getFilterList()` | Sin equivalente todavía: ver la [sección 6](#6-filtros-de-contenido) |
| Ajustes de la fuente | `ConfigurableSource` | Solo en extensiones APK: ver la [sección 7](#7-ajustes-de-una-fuente-sourcepreference) |
| Distribución | APK firmado en un repo (`index.min.json`) | Archivo `.ts` dentro de `extensions/` o la carpeta de usuario |

### Correspondencia de métodos

En Kotlin cada paso se divide en **dos** métodos: uno construye la petición (`…Request`) y otro parsea la respuesta (`…Parse`). En Kaniyomi lo juntamos en **un único método `async`**, porque `await` hace innecesaria esa separación.

| Paso | Mihon (`HttpSource`) | Aniyomi (`AnimeHttpSource`) | Kaniyomi |
|---|---|---|---|
| Populares | `popularMangaRequest(page)` + `popularMangaParse(res)` | `popularAnimeRequest` + `popularAnimeParse` | `getPopular(page)` |
| Recientes | `latestUpdatesRequest` + `latestUpdatesParse` | igual | `getLatest(page)` |
| Búsqueda | `searchMangaRequest(page, query, filters)` + `searchMangaParse` | `searchAnimeRequest` + `searchAnimeParse` | `search(query, page)` |
| Ficha | `mangaDetailsRequest` + `mangaDetailsParse` | `animeDetailsRequest` + `animeDetailsParse` | `getDetails(mediaUrl)` |
| Lista | `chapterListRequest` + `chapterListParse` | `episodeListRequest` + `episodeListParse` | `getChaptersOrEpisodes(mediaUrl)` |
| Contenido | `pageListRequest` + `pageListParse` (+ `imageUrlParse`) | `videoListRequest` + `videoListParse` | `getPageList(chapterUrl)` / `getVideoList(episodeUrl)` |

### El mismo método, lado a lado

**Mihon (Kotlin, `ParsedHttpSource`):**

```kotlin
override fun popularMangaRequest(page: Int) = GET("$baseUrl/search?page=$page", headers)
override fun popularMangaSelector() = "div.grid > div"
override fun popularMangaFromElement(element: Element) = SManga.create().apply {
    setUrlWithoutDomain(element.selectFirst("a")!!.attr("href"))
    title = element.selectFirst("div.font-black")!!.text()
    thumbnail_url = element.selectFirst("img")?.attr("data-src")
}
override fun popularMangaNextPageSelector() = "a:contains(Next)"
```

**Kaniyomi (TypeScript, `KaniyomiMangaSource`):**

```ts
async getPopular(page = 1): Promise<MediaPage> {
  const $ = await this.fetchHtml(`${this.baseUrl}/search?page=${page}`);
  const items = $('div.grid > div').toArray().map((el) => {
    const card = $(el);
    const url = this.resolveUrl(card.find('a').attr('href') ?? '');
    return {
      id: this.makeMediaId(url),
      sourceId: this.id,
      type: 'manga' as const,
      url,
      title: cleanText(card.find('div.font-black').text()),
      thumbnailUrl: card.find('img').attr('data-src'),
    };
  });
  const hasNextPage = $('a').filter((_, a) => $(a).text() === 'Next').length > 0;
  return { items, hasNextPage };
}
```

---

## 3. Anatomía de una extensión

Kaniyomi ejecuta tres clases de fuente:

| Clase | Dónde funciona | Cuándo elegirla |
|---|---|---|
| **TypeScript o JavaScript** | Escritorio y Android | Casi siempre. Es el tema de esta guía. |
| **Nativa en Rust** | Escritorio y Android | Solo MangaDex y MANGA Plus. Se compila con la app, en [native_sources.rs](../src-tauri/src/native_sources.rs). |
| **APK de Mihon o Aniyomi** | Android | Para aprovechar el ecosistema existente. Se escribe en Kotlin y se publica en su repositorio. |

Sobre los APK: Kaniyomi solo ejecuta los firmados por los repositorios de confianza, Keiyoushi y Yuzono (`TRUSTED_SIGNERS` en [ApkExtensionLoader.kt](../src-tauri/android-plugin/android/src/main/java/com/ishiroart/kaniyomi/installer/extensions/ApkExtensionLoader.kt)). Es una comprobación de **origen del código**, no de contenido.

### 3.1 Los metadatos

```ts
import { KaniyomiMangaSource } from '../../packages/extension-sdk';
import type { ChapterOrEpisode, MangaPageImage, MediaItem, MediaPage } from '../../shared/types';

export class MiFuenteSource extends KaniyomiMangaSource {
  // ── Metadatos (equivalen a name/lang/baseUrl/versionId en Kotlin) ──
  readonly id = 'mifuente-es';         // único y estable: ¡no lo cambies nunca!
  readonly name = 'Mi Fuente';
  readonly lang = 'es';
  readonly version = '1.0.0';
  readonly baseUrl = 'https://mifuente.example';
  readonly nsfw = false;

  async getPopular(page = 1): Promise<MediaPage> { /* … */ }
  async getLatest(page = 1): Promise<MediaPage> { /* … */ }
  async search(query: string, page = 1): Promise<MediaPage> { /* … */ }
  async getDetails(mediaUrl: string): Promise<MediaItem> { /* … */ }
  async getChaptersOrEpisodes(mediaUrl: string): Promise<ChapterOrEpisode[]> { /* … */ }
  async getPageList(chapterUrl: string): Promise<MangaPageImage[]> { /* … */ }
}

export default MiFuenteSource;
```

| Campo | Regla |
|---|---|
| `id` | `<nombre>-<idioma>` en kebab-case, como `mangapill-en`. Forma parte de la identidad de cada obra guardada: **no se cambia nunca**. |
| `lang` | Idioma del contenido. Debe coincidir con el final del `id`. |
| `baseUrl` | Con `https`, sin barra final y sin parámetros. La app obtiene de aquí el host cuya salud vigila. |
| `version` | Semver. Súbela con cada cambio de comportamiento. |
| `nsfw` | `true` si la fuente ofrece contenido +18. Ver [3.2](#32-el-metadato-nsfw). |
| `supportsLatest` | `true` por defecto. Pon `false` si el sitio no tiene listado de recientes. |

Escribe los metadatos como **literales**. En Android, la app los lee del texto del archivo antes de ejecutarlo, y un valor calculado no se reconoce.

### 3.2 El metadato `nsfw`

`nsfw` **informa, no prohíbe**. Alimenta un filtro de visibilidad opcional que controla cada usuario con «Mostrar contenido +18», en **Ajustes → Explorar** o en **Explorar → ⋮ → Filtrar idiomas**.

- Viene desactivado, y el usuario lo cambia cuando quiera. Es solo visibilidad: no desinstala, desactiva ni bloquea ninguna fuente.
- Cuando oculta algo, la app lo dice: «Hay N obras ocultas por el filtro +18» en la biblioteca, con un botón para mostrarlas, y «N extensiones +18 ocultas» en la lista de extensiones.
- Se aplica a la **fuente**, no a cada obra. Si el catálogo es mixto, usa `true`: es lo que permite que el filtro haga lo que el usuario espera.
- No recortes un catálogo +18 para poder declarar `false`. Si quieres ofrecer las dos opciones, publica dos fuentes: `mifuente-es` y, por ejemplo, `mifuente-adultos-es` con `nsfw = true`.

### 3.3 Lo que te da la clase base (`packages/extension-sdk/base.ts`)

| Miembro | Para qué sirve |
|---|---|
| `defaultHeaders` | User-Agent de navegador + `Referer: baseUrl/`. Sobrescríbelo si el sitio lo exige (ver MangaDex). |
| `request(url, opts)` | `fetch` con timeout (20 s), headers por defecto y `KaniyomiHttpError` si el status no es 2xx. Úsalo si necesitas `res.url` (redirecciones). |
| `fetchText` / `fetchJson<T>` / `fetchHtml` | Atajos: texto, JSON tipado o documento cheerio (`$`). |
| `resolveUrl(href)` | Convierte `/manga/1` en `https://sitio.com/manga/1`. |
| `makeMediaId(url)` | Id estable `"${sourceId}::${url}"` para biblioteca e historial. |
| `toMeta()` | Genera el `ExtensionMeta` que muestra la pantalla de extensiones. |
| `KaniyomiHttpError` | Error HTTP con `status`, `url`, `retryAfterMs`, `cfMitigated` y, si el sitio está en pausa, `cooldown`. |
| `delay(ms)` | Pausa entre las peticiones de una misma operación. |
| `mapLimit(items, limit, fn)` | Como `Promise.all`, pero con un máximo de tareas a la vez. |

### 3.4 Utilidades del SDK (`packages/extension-sdk/index.ts`)

| Función | Ejemplo |
|---|---|
| `parseChapterNumber(text)` | `'Capítulo 103 - Final'` → `103`, `'Vol.3 Ch.27'` → `27`, `'Oneshot'` → `-1` |
| `normalizeStatus(text)` | `'Publicándose'` → `'ONGOING'`, `'Finalizado'` → `'COMPLETED'`, `'pausado'` → `'HIATUS'` |
| `cleanText(html)` | Quita etiquetas, decodifica `&amp;`, convierte `<br>` en saltos de línea, colapsa espacios |
| `parseDate(text)` | `'May-26-2019'`, `'hace 2 días'`, `'3 hours ago'`, `'ayer'` → epoch en ms |
| `withRetry(fn, opts)` / `isTransientNetworkError(e)` | Reintenta solo errores de red (ECONNRESET, timeout), nunca una respuesta HTTP como 403, 404 o 429. Lo usa `manhwaweb-es.ts` sobrescribiendo `request()` |
| `createExtensionTemplate(input)` | Devuelve el código fuente de una extensión nueva (manga o anime) lista para rellenar |

```ts
import { createExtensionTemplate } from '../../packages/extension-sdk';

const code = createExtensionTemplate({
  name: 'Mi Fuente', id: 'mi-fuente-es', type: 'manga', lang: 'es', baseUrl: 'https://mifuente.example',
});
// → archivo .ts con una clase que extiende KaniyomiMangaSource y TODOs en cada selector
```

---

## 4. Los tres tipos de extensión (con ejemplos reales del repo)

### A) API JSON oficial: `mangadex-es.ts` / `mangadex-en.ts`

- En Mihon, MangaDex es **una** extensión con muchas fuentes (una por idioma) creadas con `MangaDexFactory`. Aquí lo replicamos: `mangadex/mangadex-base.ts` tiene toda la lógica y cada idioma es una subclase de 10 líneas que solo define `mdLanguages = ['es', 'es-la']` o `['en']`.
- Endpoints: `GET /manga` (populares con `order[followedCount]=desc`, recientes con `order[latestUploadedChapter]=desc`, búsqueda con `title=`), `GET /manga/{id}`, `GET /manga/{id}/feed` (paginado de 500 en 500) y `GET /at-home/server/{chapterId}`.
- URL de cada página: `{baseUrl}/data/{hash}/{archivo}`, que es la calidad original.
- **Lección:** MangaDex rechaza peticiones con un User-Agent de navegador *falso* (responde *"if this isn't a browser, don't send a browser UA"*). Por eso la extensión sobrescribe `defaultHeaders` con un UA honesto (`Kaniyomi/<versión> …`). Eso no es saltarse ninguna protección: es justo lo que pide la API.
- **Dos implementaciones:** en la app, estos ids los atiende Rust ([native_sources.rs](../src-tauri/src/native_sources.rs)). La versión TypeScript se conserva como referencia y alternativa, así que un arreglo debe hacerse en las dos. Lo mismo ocurre con MANGA Plus.
- **Lección:** algunos títulos licenciados (p. ej. *Solo Leveling* en inglés) solo tienen capítulos externos (`externalUrl`, que apuntan a Webnovel o MangaPlus). Se omiten porque no tienen páginas en MangaDex, así que su lista sale vacía, y eso es correcto.

### B) API JSON “escondida” de una SPA: `manhwaweb-es.ts`

- El HTML de manhwaweb.com viene vacío porque es una aplicación React. Abriendo DevTools → **Network → Fetch/XHR** se ve que la web llama a `https://api.manhwaweb.com`.
- Endpoints: `/manhwa/library?buscar=&order_item=popularidad&page=0…`, `/manhwa/see/{id}` y `/chapters/see_new/{chapterId}`.
- **Lección (headers):** el CDN de imágenes responde **403** sin `Referer: https://manhwaweb.com/`. La extensión devuelve ese header en `MediaItem.headers` (portadas) y en `MangaPageImage.headers` (páginas). Es el equivalente a `headersBuilder()` en Mihon.
- **Lección (datos sucios):** algunas obras renombradas tienen `real_id` ≠ `_id`. La API solo acepta `real_id`, también como prefijo de los capítulos. Esto se descubrió gracias al test en vivo, que hace la búsqueda y luego pide los capítulos y las páginas del resultado.
- Pide `erotico=no` porque esta fuente se declara `nsfw = false` y el metadato tiene que ser cierto. Quien quiera el catálogo completo puede publicar una variante propia con `nsfw = true` (ver [3.2](#32-el-metadato-nsfw)).

### C) Scraping HTML clásico: `mangapill-en.ts` y `mangakatana-en.ts`

- Son el equivalente de `ParsedHttpSource`: `fetchHtml()` y luego selectores CSS con cheerio.
- `mangapill-en.ts`: tarjetas `div.grid > div`, capítulos en `#chapters a` y páginas en `img.js-page[data-src]`. Imágenes y portadas necesitan `Referer`.
- `mangakatana-en.ts`: las páginas **no** están en `<img>`, sino en arrays JavaScript, y uno de ellos es un señuelo:
  ```js
  var ytaw=['https://…/0.jpg'];                       // señuelo
  var thzq=['https://…/0.jpg','https://…/1.jpg', …];  // el bueno
  … $(el).attr('data-src', thzq[i]) …
  ```
  Igual que la extensión de Mihon, buscamos qué variable se usa en `data-src` con la regex `/data-src['"]\s*,\s*(\w+)/` y extraemos sus URLs.
- **Lección:** el listado “popular” de MangaKatana ignora `order=` si no se añade `filter=1`. Hay que verificar siempre que el orden cambia de verdad.

---

## 5. Convivir con HostGuard

Todas las peticiones pasan por [HostGuard](HOST_GUARD_AND_RATE_LIMITING.md), que limita el tráfico por host: para HTML y JSON, 3 peticiones a la vez y 4 por segundo. No tienes que configurar nada, pero sí escribir código que no pelee con él.

HostGuard evita la ráfaga, **no el trabajo inútil**. Si una pantalla necesita 40 peticiones, tardará unos 10 segundos y el sitio las recibirá todas.

### 5.1 Una pantalla, una petición

El error más caro es el **N+1**: pedir una lista y después la ficha de cada elemento.

```ts
// ✗ 1 + 30 peticiones para pintar una cuadrícula
const items = await Promise.all(cards.map((c) => this.getDetails(c.url)));

// ✓ 1 petición: la tarjeta ya trae título y portada. El resto se pide al abrir la ficha.
const items = cards.map((c) => this.toItem(c));
```

Si de verdad hacen falta varias peticiones, usa `mapLimit` con un límite de 2 o 3. [jkanime-es.ts](../extensions/anime/jkanime-es.ts) resuelve así sus reproductores, y los [extractores](../extensions/extractors/index.ts) trabajan con `MAX_CONCURRENT = 3`.

### 5.2 Paginar con tope, pausa y salida

Todo bucle de páginas necesita tres cosas: un **máximo**, una **pausa** y una forma de **darse cuenta de que el sitio se repite**. Muchas webs devuelven la última página cuando pides una que no existe.

| Ejemplo del repositorio | Qué enseña |
|---|---|
| [webtoon-en.ts](../extensions/manga/webtoon-en.ts) | `MAX_EPISODE_PAGES` (300), `PAGE_DELAY_MS` (150) y fin si una página no aporta nada nuevo |
| [miruro-en.ts](../extensions/anime/miruro-en.ts) | Paginación por cursor con `CURSOR_DELAY_MS` (300), y topes por pista (`MAX_PER_TRACK`) y de comprobaciones simultáneas (`MAX_CHECKS_AT_ONCE`) |
| [yourupload.ts](../extensions/extractors/yourupload.ts) | Reintentos acotados: 6 intentos con 500 ms de pausa, que terminan al primer `403`, `429` o pausa del sitio |

### 5.3 Errores limpios

`request()` ya lanza un `KaniyomiHttpError` con todo lo que la app necesita. **Déjalo pasar.** Si lo envuelves en un `Error` nuevo, se pierden el estado y las cabeceras, y la app no puede mostrar «En pausa · N min» ni ofrecer las salidas adecuadas.

```ts
// ✗ Oculta un bloqueo como si no hubiera resultados
try { return await this.list(url); } catch { return { items: [], hasNextPage: false }; }

// ✓ Solo se traduce lo que tiene un significado propio
try {
  return await this.load(url);
} catch (err) {
  if (err instanceof KaniyomiHttpError && err.status === 404) throw new Error('El sitio retiró esta obra (HTTP 404)');
  throw err;
}
```

Si pruebas varias alternativas, como servidores de vídeo, distingue «este servidor falla» de «el sitio está en pausa». La propiedad `cooldown` existe en los dos entornos, aunque la clase del error cambie entre escritorio y Android:

```ts
const paused = (err: unknown) => Boolean((err as { cooldown?: unknown } | null)?.cooldown);
```

### 5.4 Nunca insistas ante un bloqueo

- **`403`, `429` y `503` no se reintentan** dentro de la extensión. Cada intento alarga la pausa.
- `withRetry` es seguro porque solo repite fallos de red, nunca respuestas HTTP.
- **No intentes pasar un desafío de Cloudflare, Turnstile o un CAPTCHA.** Kaniyomi lo detecta, pausa el sitio y ofrece al usuario abrirlo en su navegador o cambiar de fuente. Tu extensión solo tiene que dejar salir el error.

### 5.5 User-Agent y `Referer`

| Caso | Qué enviar |
|---|---|
| Web normal | El `DEFAULT_USER_AGENT` del SDK. No hace falta tocar nada. |
| API pública con normas para clientes | Un User-Agent **honesto**, con el nombre y la versión de la app. MangaDex lo exige. |
| Un sitio que bloquea | El mismo de siempre. Cambiar de identidad para esquivar un bloqueo es un bypass. |

Muchos CDN responden `403` a una imagen sin `Referer`. Devuélvelo en `headers`, tanto en `MediaItem` (portadas) como en cada `MangaPageImage` (páginas) o `VideoSource`. La app lo reenvía al descargar.

### 5.6 En Kotlin

Los APK usan el cliente de [NetworkHelper.kt](../src-tauri/android-plugin/android/src/main/java/eu/kanade/tachiyomi/network/NetworkHelper.kt), que ya incluye HostGuard. Si el sitio necesita un ritmo menor, decláralo con las funciones habituales de Mihon:

```kotlin
override val client = network.client.newBuilder()
    .rateLimitHost(baseUrl.toHttpUrl(), permits = 1, period = 2.seconds)
    .build()
```

Parte siempre de `network.client`. Un `OkHttpClient()` nuevo se queda sin HostGuard ni cookies compartidas.

---

## 6. Filtros de contenido

### 6.1 Filtros estructurados

Kaniyomi expone el `FilterList` de Mihon/Aniyomi:

- `getFilterList()` en la extensión, y `getSourceFilters(sourceId)` en la API.
- `search(sourceId, query, page?, filters?)`. Sin `filters`, la búsqueda sigue funcionando como antes.
- Tipos: `header`, `separator`, `select`, `text`, `checkbox`, `tristate` (`0` ignorar, `1` incluir, `2` excluir), `group` y `sort`.
- En Explorar, el botón **Filtrar** abre la hoja y **Aplicar** vuelve a buscar.

Las extensiones de Keiyoushi y Yuzono reciben esos mismos filtros a través de Suwayomi, del Anime Bridge y del runtime APK de Android.

El lenguaje de texto siguiente sigue valiendo para una extensión que prefiera leer filtros dentro de la consulta.

```
solo leveling genero:accion -genero:romance estado:completo año:2021 orden:valoracion
```

### 6.2 Reglas del lenguaje

1. `clave:valor` incluye y `-clave:valor` excluye. Los valores con espacios van entre comillas: `genero:"ciencia ficción"`.
2. Mayúsculas y tildes dan igual: `género:Acción` equivale a `genero:accion`.
3. **Solo se reconocen claves y valores conocidos. Todo lo demás es título.** La búsqueda global y Migrar envían títulos reales, y *Re:Zero* no debe convertirse en un filtro `re`.
4. Los filtros se combinan con el texto y pueden ir solos: `genero:drama estado:completo` es una búsqueda válida.
5. Explica las claves en `description`, porque la app no las puede descubrir.

### 6.3 Catálogo de filtros

| Filtro | Ejemplo | Cómo tratarlo |
|---|---|---|
| **Género o etiqueta** | `genero:accion -genero:romance` | Tres estados: incluir, excluir o indiferente. Es el único que casi siempre admite varios valores. |
| **Estado** | `estado:completo` | En curso, completo, en pausa, cancelado. Para mostrarlo en la ficha usa `normalizeStatus`. |
| **Tipo** | `tipo:manhwa` | Manga, manhwa, manhua. En anime: serie, película, OVA. |
| **Demografía** | `demografia:seinen` | Sepárala de los géneros si el sitio lo hace. |
| **Año** | `año:2021` | Valida que sean cuatro cifras razonables. |
| **Temporada** | `temporada:otoño año:2023` | Típico de anime. Sin año suele ser ambigua. |
| **Orden** | `orden:valoracion` | Solo uno, y nunca se excluye. `getPopular` y `getLatest` son este mismo filtro con un valor fijo. |
| **Idioma de los capítulos** | — | Si el sitio los separa bien, una fuente por idioma, como MangaDex. `ChapterOrEpisode.lang` indica el de cada capítulo. |
| **Scanlation** | — | No filtra obras sino **capítulos**. Rellena `scanlator` siempre y descarta grupos solo si el usuario lo ha pedido. |
| **Clasificación de contenido** | `clasificacion:explicita` | La elige el usuario, igual que las demás. Ver [6.5](#65-clasificación-y-18). |

### 6.4 Del filtro a la petición

Cada sitio expresa lo mismo a su manera:

| El usuario escribe | API con parámetros repetidos | API con listas | Web con rutas |
|---|---|---|---|
| `genero:accion` | `includedTags[]=<uuid>` | `genres=action` | `/genero/accion` |
| `-genero:romance` | `excludedTags[]=<uuid>` | `genres_not=romance` | Normalmente no se puede |
| `estado:completo` | `status[]=completed` | `status=completed` | `?estado=2` |
| `orden:valoracion` | `order[rating]=desc` | `sort=rating` | `?orden=rating` |

- **Filtra en el servidor.** Pedir 20 páginas para descartar resultados en local es un N+1 disfrazado.
- **Si el sitio no admite un filtro, no lo declares.** Que quede como texto es más honesto que fingir que se aplicó. Excluir en local sobre la página recibida solo es aceptable si cada tarjeta trae ya sus géneros, y sin tocar `hasNextPage`.
- **Si el texto y los filtros no se pueden combinar**, da prioridad al texto y explícalo en `description`.
- **Comprueba que el filtro hace algo.** Hay sitios que ignoran los parámetros que no conocen y devuelven el listado normal.
- **Guarda en el código los identificadores de género.** No pidas la lista de géneros en cada búsqueda.
- **Mantén estable la URL:** los mismos filtros, en el mismo orden, sin parámetros vacíos.

### 6.5 Clasificación y +18

La clasificación es **un filtro más del usuario**. Reglas para no quitarle libertad:

- Sin filtro, muestra lo que el sitio ofrezca de acuerdo con lo que declara la fuente. No añadas exclusiones ocultas.
- Una fuente con `nsfw = true` no debe pedir confirmaciones propias ni esconder categorías. La visibilidad ya la decide el filtro de la app.
- Ofrece los valores en las dos direcciones: `clasificacion:explicita` y `-clasificacion:explicita`.

### 6.6 Filtros en un APK

En Kotlin se usan las clases de Mihon, que Kaniyomi incluye en [Filter.kt](../src-tauri/android-plugin/android/src/main/java/eu/kanade/tachiyomi/source/model/Filter.kt): `Header`, `Separator`, `Select`, `Text`, `CheckBox`, `TriState`, `Group` y `Sort`.

```kotlin
private class Genre(name: String, val slug: String) : Filter.TriState(name)
private class GenreGroup(genres: List<Genre>) : Filter.Group<Genre>("Géneros", genres)

override fun getFilterList() = FilterList(GenreGroup(listOf(Genre("Acción", "action"), Genre("Romance", "romance"))))

override fun searchMangaRequest(page: Int, query: String, filters: FilterList): Request {
    val url = "$baseUrl/api/titles".toHttpUrl().newBuilder()
        .addQueryParameter("page", page.toString())
    if (query.isNotBlank()) url.addQueryParameter("q", query)
    val genres = filters.filterIsInstance<GenreGroup>().firstOrNull()?.state.orEmpty()
    genres.filter { it.isIncluded() }.forEach { url.addQueryParameter("genre", it.slug) }
    genres.filter { it.isExcluded() }.forEach { url.addQueryParameter("genre_not", it.slug) }
    return GET(url.build(), headers)
}
```

Como Kaniyomi envía el estado inicial, **elige valores iniciales que den una búsqueda normal**: todo indiferente y orden por relevancia.

### 6.7 Propuesta: filtros de primera clase

> **No implementado.** Es una orientación para quien aborde el cambio, no una API disponible.

Haría falta que cada fuente describiera sus filtros (`getFilters()`), que la búsqueda aceptara los elegidos (`search(query, page, filters?)`) y que la interfaz los dibujara. El cambio toca `shared/types.ts`, el SDK, `runtime/ext-host.ts`, `packages/mobile-runtime`, `src-tauri/src/lib.rs`, `bridge.js`, el mock y el puente Kotlin, que tendría que convertir `FilterList` en datos y al revés.

El tercer parámetro debería ser opcional para que las extensiones actuales sigan funcionando. Si ya separas `parseQuery` de `toParams`, como en el [ejemplo](#10-ejemplo-completo-filtros-paginación-y-errores), migrar será cambiar solo la primera.

---

## 7. Ajustes de una fuente (`SourcePreference`)

### 7.1 Dónde funcionan

> En v0.4.0 **solo las extensiones APK, en Android, tienen pantalla de ajustes**. Para cualquier otra fuente, los comandos responden «Solo las extensiones APK tienen ajustes propios». Las extensiones TypeScript usan las alternativas de [7.4](#74-alternativas-en-typescript).

La extensión declara sus ajustes con `ConfigurableSource` o `ConfigurableAnimeSource`, igual que en Mihon y Aniyomi. Kaniyomi los convierte en el tipo `SourcePreference` de [types.ts](../shared/types.ts) y los dibuja en [SourceSettingsScreen.tsx](../src/views/SourceSettingsScreen.tsx). Se abren con el engranaje de la fuente, que aparece si es `configurable`.

| `type` | En Kotlin | Uso típico |
|---|---|---|
| `switch`, `checkbox` | `SwitchPreferenceCompat`, `CheckBoxPreference` | Ahorro de datos, mostrar especiales |
| `list` | `ListPreference` | Espejo o dominio, calidad, servidor preferido |
| `multi` | `MultiSelectListPreference` | Idiomas, grupos, tipos de contenido |
| `text` | `EditTextPreference` | Dirección, usuario, contraseña, clave de API |
| `slider` | `SeekBarPreference` | Tasa máxima de bits |
| `category`, `info`, `action` | Títulos, textos y botones | Agrupar, explicar, «Cerrar sesión» |
| `unsupported` | Un diálogo propio de la extensión | La app avisa de que no se puede cambiar en Kaniyomi |

### 7.2 Ejemplo

```kotlin
override fun setupPreferenceScreen(screen: PreferenceScreen) {
    ListPreference(screen.context).apply {
        key = "mirror"
        title = "Dominio"
        entries = arrayOf("Principal", "Espejo oficial")
        entryValues = arrayOf("https://mifuente.example", "https://espejo.example")
        setDefaultValue(entryValues[0])
        summary = "%s"
    }.let(screen::addPreference)

    EditTextPreference(screen.context).apply {
        key = "address"
        title = "Dirección del servidor"
        setOnBindEditTextListener { it.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI }
        setOnPreferenceChangeListener { _, value -> (value as String).startsWith("https://") }
    }.let(screen::addPreference)
}
```

- **Tipo de teclado:** el `inputType` decide el campo: `text`, `password`, `url`, `email`, `number`, `decimal` o `multiline`. Usa siempre el de contraseña para secretos, así la app no los muestra.
- **Validación al guardar:** si `OnPreferenceChangeListener` devuelve `false`, el valor **no se guarda**, `SourcePreferenceChange` llega con `accepted: false` y la app muestra un aviso genérico.
- **Validación con motivo:** en un campo de texto, añade un `TextWatcher` en `OnBindEditTextListener` que ponga `error` en el `EditText` y desactive el botón de aceptar. Kaniyomi muestra ese texto, que llega en `message`. Un `Toast` no llega a la interfaz.
- **Dependencias:** tras cada cambio, la app recibe la lista completa otra vez. Puedes activar «Biblioteca» después de iniciar sesión.

### 7.3 Casos habituales

| Necesidad | Recomendación |
|---|---|
| **Cambiar de dominio o espejo** | Una `list` con los dominios **oficiales**. Un campo libre solo si el sitio cambia mucho. Guarda rutas relativas para que la biblioteca sobreviva al cambio. No alternes espejos automáticamente para esquivar un límite. |
| **Calidad** | Una `list`. Trátala como preferencia: si esa calidad no existe, devuelve las demás ordenadas, no un error. |
| **Idioma** | Una `multi` si la fuente mezcla idiomas. Si no, una fuente por idioma. |
| **Jellyfin, Kavita y similares** | Dirección, usuario y contraseña o clave de API. Usa **`https`**: Android bloquea `http://` sin cifrar, también en casa. |

Si la fuente falla porque falta configurarla, dilo con palabras claras: «Configura la dirección del servidor en los ajustes». `needsSettings`, en [sourceSettings.ts](../src/lib/sourceSettings.ts), reconoce esos mensajes y ofrece ir directamente a los ajustes.

Para ver todas las filas sin un teléfono, ejecuta `npm run dev:web`: la fuente de demostración de [mockSourcePreferences.ts](../src/lib/mockSourcePreferences.ts) usa casi todos los tipos.

### 7.4 Alternativas en TypeScript

| Necesidad | Hoy |
|---|---|
| Calidad, grupos, idiomas | Constantes al principio del archivo, como `DEFAULTS` en el [ejemplo](#10-ejemplo-completo-filtros-paginación-y-errores). En escritorio, al guardar se recarga sola. |
| Idioma o clasificación | Una clase base y una subclase por variante, como `mdLanguages` en [mangadex-es.ts](../extensions/manga/mangadex-es.ts). Cada variante es una fuente con su propio `id`. |
| Espejo | Cambiar `baseUrl` **sin perder la biblioteca**: ver el [manual de mantenimiento](AGENT_MAINTENANCE_GUIDE.md#32-cambiarlo-sin-romper-bibliotecas). |
| Credenciales | No hay un lugar seguro donde guardarlas. Usa una extensión APK. **Nunca** escribas contraseñas ni claves en un archivo que vayas a compartir. |

---

## 8. Paso a paso: crear tu propia extensión

1. **Investiga el sitio con un navegador.** Abre DevTools:
   - Pestaña **Network → Fetch/XHR**: si ves JSON, usa la API (tipo A o B). Es más estable que el HTML.
   - Si no hay JSON, mira el HTML con **Elements** y apunta los selectores CSS (tipo C).
   - Busca también sus normas: documentación de la API, límites y `robots.txt`.
2. **Haz una sola petición normal** y guarda el resultado para trabajar sin red:
   ```bash
   curl -sS -A 'Mozilla/5.0' -D headers.txt -o pagina.html 'https://sitio.example/'
   head -c 500 pagina.html
   ```
   Si recibes `Just a moment...`, `cf-chl`, Turnstile o un CAPTCHA, **no sigas**: ese sitio no se puede usar ahora desde una extensión. Kaniyomi **no** intenta saltarse Cloudflare, CAPTCHAs ni otras protecciones anti-bot.
3. **Genera la plantilla** en el **Taller Dev** (solo escritorio) o con `createExtensionTemplate()`.
4. **Rellena los TODO** método por método, con las respuestas guardadas y un [test offline](#103-test-offline-con-fixtures).
5. **Prueba cada paso una vez** en el Taller Dev: populares → detalles → capítulos → contenido. Si pegas la URL de la obra o del capítulo, el Taller no tiene que repetir los pasos anteriores para encontrarla.
6. **Headers:** si las imágenes dan 403, añade ``headers: { Referer: `${this.baseUrl}/` }`` a cada `MangaPageImage` y a `MediaItem.headers`.

### 8.1 Como extensión de usuario

Es la vía normal: no hace falta compilar Kaniyomi.

- **Escritorio:** un archivo `.ts`, `.js` o `.mjs` en la carpeta de extensiones, que se abre desde el Taller Dev. Se recarga al guardar.
- **Imports:** usa `@kaniyomi/extension-sdk` y `@kaniyomi/types` en lugar de las rutas relativas del repositorio.
- **Exporta por defecto** la clase, una instancia, un array de fuentes o una función que las cree.
- **Android:** debe ser **un solo archivo** y solo puede importar el SDK, los tipos y cheerio. El usuario tiene que pulsar «Confiar», y otra vez si cambia el código. Solo hay peticiones `GET`, `POST` y `HEAD`.
- Una extensión de usuario con el mismo `id` que una integrada la sustituye. La excepción son las cuatro que atiende Rust: MangaDex y MANGA Plus.

### 8.2 Como extensión integrada

1. Crea el archivo en `extensions/manga/` o `extensions/anime/`.
2. Añádela a `createMangaExtensions()` o `createAnimeExtensions()` en el `index.ts` correspondiente.
3. Añade su ruta a `MANGA_EXTENSION_FILES` o `ANIME_EXTENSION_FILES`, en el mismo archivo.
4. Añade su `id` a `EXPECTED_BUILTIN` en [verify-contracts.mts](../tests/verify-contracts.mts).

### 8.3 Reglas de oro

- `id` **estable**: si cambia, la biblioteca e historial de los usuarios pierden la referencia.
- `url` **absoluta** en `MediaItem` y `ChapterOrEpisode`; el resto de métodos la recibe tal cual. También es identidad: no incluyas en ella tokens ni parámetros que caduquen.
- Capítulos **del más nuevo al más antiguo** (convención de Mihon).
- `number = -1` si no hay número (oneshots, extras).
- Lanza un `Error` claro si algo falla; no devuelvas datos inventados ni una lista vacía para disimular.
- Respeta los límites del sitio: nada de bucles agresivos ni peticiones en paralelo masivas.
- **Nunca** implementes bypass de Cloudflare, Turnstile, CAPTCHA ni otras barreras anti-bot.

---

## 9. Extensiones de anime (Aniyomi → `KaniyomiAnimeSource`)

Funcionan igual, pero el último paso devuelve vídeos en lugar de imágenes:

```ts
import { KaniyomiAnimeSource } from '../../packages/extension-sdk';
import type { VideoSource } from '../../shared/types';

export class MiAnimeSource extends KaniyomiAnimeSource {
  // …getPopular / getLatest / search / getDetails / getChaptersOrEpisodes igual que en manga…

  // Aniyomi: videoListRequest + videoListParse
  async getVideoList(episodeUrl: string): Promise<VideoSource[]> {
    const $ = await this.fetchHtml(this.resolveUrl(episodeUrl));
    const src = $('video source').attr('src');
    if (!src) throw new Error('Mi Anime no ofrece ningún vídeo para este episodio');
    return [{ url: this.resolveUrl(src), quality: '1080p', isHls: src.includes('.m3u8'),
              headers: { Referer: `${this.baseUrl}/` } }];
  }
}
```

En Aniyomi, los servidores de vídeo de terceros (Filemoon, Streamtape…) se resuelven con *extractors* reutilizables. En Kaniyomi están en [extensions/extractors/](../extensions/extractors/index.ts). Cada servidor es un host distinto, con su propia pausa: que uno falle no impide usar los demás.

---

## 10. Ejemplo completo: filtros, paginación y errores

El sitio `mifuente.example` es ficticio, pero el código está comprobado: compila con el SDK de v0.4.0 y pasa los tests de [10.3](#103-test-offline-con-fixtures).

### 10.1 La extensión

`extensions/manga/mifuente-es.ts`:

```ts
import {
  KaniyomiHttpError, KaniyomiMangaSource, cleanText, delay, normalizeStatus, parseChapterNumber, parseDate,
} from '../../packages/extension-sdk';
import type { ChapterOrEpisode, MangaPageImage, MediaItem, MediaPage } from '../../shared/types';

// ── Valores por defecto de la fuente ────────────────────────────────────────
const DEFAULTS = {
  /** Idiomas de capítulo que se piden al sitio. */
  chapterLangs: ['es', 'es-la'],
  /** Grupos de scanlation cuyos capítulos no se listan. Vacío = todos. */
  hiddenGroups: [] as string[],
  /** 'original' o 'ahorro'. */
  imageQuality: 'original',
};

// ── Filtros: lo que escribe el usuario → lo que entiende el sitio ────────────
const OPTIONS = {
  genero: { accion: 'action', romance: 'romance', drama: 'drama', comedia: 'comedy', 'ciencia-ficcion': 'sci-fi' },
  estado: { 'en-curso': 'ongoing', completo: 'completed', pausa: 'hiatus', cancelado: 'cancelled' },
  tipo: { manga: 'manga', manhwa: 'manhwa', manhua: 'manhua' },
  demografia: { shonen: 'shounen', seinen: 'seinen', shojo: 'shoujo', josei: 'josei' },
  temporada: { invierno: 'winter', primavera: 'spring', verano: 'summer', otono: 'fall' },
  clasificacion: { segura: 'safe', sugerente: 'suggestive', explicita: 'explicit' },
  orden: { popular: 'popular', reciente: 'latest', valoracion: 'rating', alfabetico: 'title' },
} as const satisfies Record<string, Record<string, string>>;

type FilterKey = keyof typeof OPTIONS;
/** El tercer estado es no aparecer en ninguna de las dos listas: «me da igual». */
interface TriState { include: string[]; exclude: string[] }
export interface ParsedQuery { text: string; year?: number; filters: Partial<Record<FilterKey, TriState>> }

/** «Ciencia Ficción» → «ciencia-ficcion». */
const slug = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().trim().replace(/[\s_]+/g, '-');

/**
 * Separa los filtros del título: `solo genero:accion -genero:romance estado:completo año:2021`.
 * Lo que no es un filtro conocido sigue siendo texto: la búsqueda global y «Migrar» envían títulos
 * reales, como «Re:Zero», que no deben perder nada por el camino.
 */
export function parseQuery(raw: string): ParsedQuery {
  const parsed: ParsedQuery = { text: '', filters: {} };
  const rest = raw.replace(/(?<!\S)(-?)([\p{L}]+):(?:"([^"]+)"|(\S+))/gu, (token, minus: string, rawKey: string, quoted?: string, word?: string) => {
    const key = slug(rawKey);
    const value = slug(quoted ?? word ?? '');
    if (key === 'ano' && !minus && /^(?:19|20)\d\d$/.test(value)) {
      parsed.year = Number(value);
      return ' ';
    }
    if (!Object.hasOwn(OPTIONS, key)) return token;
    const options: Record<string, string> = OPTIONS[key as FilterKey];
    if (!Object.hasOwn(options, value)) return token;
    const state = (parsed.filters[key as FilterKey] ??= { include: [], exclude: [] });
    const list = minus ? state.exclude : state.include;
    if (!list.includes(options[value])) list.push(options[value]);
    return ' ';
  });
  parsed.text = rest.replace(/\s+/g, ' ').trim();
  return parsed;
}

/** Parámetros de la API. Un filtro sin usar no se envía, así la URL es estable y se puede cachear. */
export function toParams({ text, year, filters }: ParsedQuery, page: number): URLSearchParams {
  const params = new URLSearchParams({ page: String(page) });
  if (text) params.set('q', text);
  if (year) params.set('year', String(year));
  for (const key of Object.keys(OPTIONS) as FilterKey[]) {
    const state = filters[key];
    if (!state) continue;
    if (key === 'orden') {
      if (state.include[0]) params.set('sort', state.include[0]); // Solo puede haber un orden.
      continue;
    }
    if (state.include.length) params.set(key, state.include.join(','));
    if (state.exclude.length) params.set(`${key}_not`, state.exclude.join(','));
  }
  return params;
}

// ── JSON del sitio (solo los campos que se usan) ─────────────────────────────
interface ApiTitle { slug: string; title: string; cover?: string; status?: string; author?: string; synopsis?: string; genres?: string[] }
interface ApiList { items: ApiTitle[]; hasNext: boolean }
interface ApiChapter { id: string; name: string; date?: string; group?: string; lang: string }
interface ApiChapters { items: ApiChapter[]; lastPage: number }

const MAX_CHAPTER_PAGES = 50; // Red de seguridad: 50 × 100 capítulos.
const PAGE_DELAY_MS = 250;

export class MiFuenteEsSource extends KaniyomiMangaSource {
  readonly id = 'mifuente-es';
  readonly name = 'Mi Fuente';
  readonly lang = 'es';
  readonly version = '1.0.0';
  readonly baseUrl = 'https://mifuente.example';
  readonly description = 'Filtros en la búsqueda: genero: estado: tipo: demografia: año: temporada: clasificacion: orden:';
  /** El catálogo incluye obras +18. Solo informa al filtro opcional del usuario: no recorta nada. */
  readonly nsfw = true;

  /** El CDN responde 403 sin `Referer`. */
  private get imageHeaders() {
    return { Referer: `${this.baseUrl}/` };
  }

  // ── Listados: una sola petición por página ────────────────────────────────

  private async list(query: ParsedQuery, page: number): Promise<MediaPage> {
    const data = await this.fetchJson<ApiList>(`${this.baseUrl}/api/titles?${toParams(query, page)}`);
    return { items: data.items.map((t) => this.toItem(t)), hasNextPage: data.hasNext };
  }

  getPopular(page = 1): Promise<MediaPage> {
    return this.list(parseQuery('orden:popular'), page);
  }

  getLatest(page = 1): Promise<MediaPage> {
    return this.list(parseQuery('orden:reciente'), page);
  }

  search(query: string, page = 1): Promise<MediaPage> {
    return this.list(parseQuery(query), page);
  }

  private toItem(t: ApiTitle): MediaItem {
    const url = `${this.baseUrl}/obra/${t.slug}`;
    return {
      id: this.makeMediaId(url),
      sourceId: this.id,
      type: this.type,
      lang: this.lang,
      url,
      title: cleanText(t.title),
      thumbnailUrl: t.cover ? this.resolveUrl(t.cover) : undefined,
      author: t.author,
      description: cleanText(t.synopsis) || undefined,
      genres: t.genres,
      status: normalizeStatus(t.status),
      headers: this.imageHeaders, // Para la portada.
    };
  }

  // ── Ficha y capítulos ─────────────────────────────────────────────────────

  private slugOf(mediaUrl: string): string {
    const found = /\/obra\/([^/?#]+)/.exec(new URL(mediaUrl, this.baseUrl).pathname)?.[1];
    if (!found) throw new Error(`Mi Fuente: dirección de obra no válida: ${mediaUrl}`);
    return found;
  }

  async getDetails(mediaUrl: string): Promise<MediaItem> {
    try {
      return this.toItem(await this.fetchJson<ApiTitle>(`${this.baseUrl}/api/titles/${this.slugOf(mediaUrl)}`));
    } catch (err) {
      // Solo se traduce lo que tiene un significado propio. Un 403, un 429 o una pausa siguen su camino.
      if (err instanceof KaniyomiHttpError && err.status === 404) throw new Error('Mi Fuente retiró esta obra (HTTP 404)');
      throw err;
    }
  }

  async getChaptersOrEpisodes(mediaUrl: string): Promise<ChapterOrEpisode[]> {
    const title = this.slugOf(mediaUrl);
    const chapters = new Map<string, ChapterOrEpisode>();
    for (let page = 1; page <= MAX_CHAPTER_PAGES; page++) {
      if (page > 1) await delay(PAGE_DELAY_MS); // En serie y con pausa, nunca Promise.all.
      const params = new URLSearchParams({ page: String(page), lang: DEFAULTS.chapterLangs.join(',') });
      const data = await this.fetchJson<ApiChapters>(`${this.baseUrl}/api/titles/${title}/chapters?${params}`);
      const before = chapters.size;
      for (const c of data.items) {
        const url = `${this.baseUrl}/leer/${c.id}`;
        if (chapters.has(url)) continue;
        chapters.set(url, {
          id: this.makeMediaId(url),
          sourceId: this.id,
          mediaUrl: `${this.baseUrl}/obra/${title}`,
          url,
          name: cleanText(c.name),
          number: parseChapterNumber(c.name),
          dateUpload: parseDate(c.date),
          scanlator: c.group,
          lang: c.lang,
        });
      }
      // Sin nada nuevo, el sitio está repitiendo la misma página.
      if (page >= data.lastPage || chapters.size === before) break;
    }
    // Esta API ya los da del más nuevo al más antiguo. Si la tuya no, ordénalos aquí.
    return [...chapters.values()].filter((c) => !DEFAULTS.hiddenGroups.includes(c.scanlator ?? ''));
  }

  async getPageList(chapterUrl: string): Promise<MangaPageImage[]> {
    const id = new URL(chapterUrl, this.baseUrl).pathname.split('/').pop();
    const data = await this.fetchJson<{ pages: string[] }>(`${this.baseUrl}/api/chapters/${id}?quality=${DEFAULTS.imageQuality}`);
    if (!data.pages.length) throw new Error('Mi Fuente no devolvió páginas para este capítulo');
    return data.pages.map((src, index) => ({ index, imageUrl: this.resolveUrl(src), headers: this.imageHeaders }));
  }
}

export default MiFuenteEsSource;
```

### 10.2 Qué mirar

| Decisión | Motivo |
|---|---|
| `parseQuery` y `toParams` son funciones sueltas | Se prueban sin red. La primera entiende al usuario y la segunda, al sitio. |
| Lo desconocido sigue siendo texto | *Re:Zero* o *Tipo: desconocido* se buscan bien desde Migrar y la búsqueda global. |
| `getPopular` y `getLatest` reutilizan la búsqueda | Un solo camino que mantener. |
| `MAX_CHAPTER_PAGES`, `delay` y «sin nada nuevo» | Los tres frenos de una paginación segura. |
| Solo se traduce el `404` | Un `429`, un desafío o una pausa llegan intactos a la app. |
| `getPageList` falla si no hay páginas | Un capítulo vacío es un error, no un capítulo corto. |

### 10.3 Test offline con fixtures

`tests/mifuente.test.mts`. Las respuestas son mínimas para que quepan aquí; en una fuente real, carga el JSON o HTML que guardaste, sin cookies ni datos personales.

```ts
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { MiFuenteEsSource, parseQuery } from '../extensions/manga/mifuente-es';

const BASE = 'https://mifuente.example';
let routes: Record<string, () => Response> = {};
let asked: string[] = [];

// Sin red: una petición que no está en `routes` hace fallar el test.
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = decodeURIComponent(String(input)).replace(BASE, '');
  asked.push(url);
  const answer = routes[url];
  if (!answer) throw new Error(`Petición inesperada: ${url}`);
  return answer();
}) as typeof fetch;

beforeEach(() => {
  routes = {};
  asked = [];
});

test('los filtros se separan del texto y un título con dos puntos no se rompe', () => {
  assert.deepEqual(parseQuery('solo genero:acción -genero:romance año:2021 estado:completo'), {
    text: 'solo',
    year: 2021,
    filters: { genero: { include: ['action'], exclude: ['romance'] }, estado: { include: ['completed'], exclude: [] } },
  });
  assert.equal(parseQuery('genero:"Ciencia Ficción"').filters.genero?.include[0], 'sci-fi');
  for (const title of ['Re:Zero', 'Tipo: desconocido', 'genero:inventado', 'constructor:x']) assert.equal(parseQuery(title).text, title);
});

test('la búsqueda envía texto y filtros en una sola petición', async () => {
  const url = '/api/titles?page=2&q=solo&genero=action&genero_not=romance&clasificacion=explicit&sort=rating';
  routes[url] = () => Response.json({ items: [{ slug: 'a', title: 'A &amp; B', status: 'En curso' }], hasNext: false });
  const page = await new MiFuenteEsSource().search('solo genero:accion -genero:romance clasificacion:explicita orden:valoracion', 2);
  assert.deepEqual(asked, [url]);
  assert.equal(page.items[0].title, 'A & B');
  assert.equal(page.items[0].status, 'ONGOING');
});

test('los capítulos se piden en serie y la paginación termina si el sitio se repite', async () => {
  const chapter = { id: '10', name: 'Capítulo 10', lang: 'es' };
  for (const n of [1, 2]) routes[`/api/titles/a/chapters?page=${n}&lang=es,es-la`] = () => Response.json({ items: [chapter], lastPage: 99 });
  const chapters = await new MiFuenteEsSource().getChaptersOrEpisodes(`${BASE}/obra/a`);
  assert.equal(chapters.length, 1);
  assert.equal(chapters[0].number, 10);
  assert.equal(asked.length, 2);
});

test('un 429 sale tal cual y no se repite la petición', async () => {
  routes['/api/titles/a'] = () => new Response('', { status: 429, headers: { 'Retry-After': '120' } });
  await assert.rejects(new MiFuenteEsSource().getDetails(`${BASE}/obra/a`), { status: 429, retryAfterMs: 120_000 });
  assert.equal(asked.length, 1);
});
```

```bash
npx tsx --test tests/mifuente.test.mts
```

---

## 11. Probar tus extensiones

Ve de lo que no molesta a nadie a lo que sí sale a la red:

| Orden | Comando | Red |
|---|---|---|
| 1 | `npm run typecheck` | No |
| 2 | `npx tsx --test tests/mifuente.test.mts` | No |
| 3 | `npx tsx tests/verify-contracts.mts --strict` (solo integradas) | No |
| 4 | `npx tsx tests/host-guard.test.mts` | No |
| 5 | **Taller Dev**, un paso cada vez | Pocas peticiones |
| 6 | `npm run test:extensions` | **Muchas, a sitios reales** |

`npm run test:extensions` recorre las fuentes de punta a punta, con varias peticiones a cada una. Sirve para una comprobación puntual antes de publicar, **no para diagnosticar ni para repetirlo en bucle**.

También puedes llamar a un método concreto desde la terminal. Estas tres líneas son tres peticiones reales, y fuera de la app **no hay HostGuard** que las regule:

```bash
npx tsx -e "
import { createMangaExtensions } from './extensions/manga/index.ts';
(async () => {   // el proyecto es CommonJS: envolvemos en una función async (no hay top-level await)
  const src = createMangaExtensions().find((s) => s.id === 'mangapill-en')!;
  const res = await src.search('one piece');
  const chs = await src.getChaptersOrEpisodes(res.items[0].url);
  const pages = await src.getPageList(chs[0].url);
  console.log(res.items[0].title, chs.length, pages.length, pages[0]);
})();
"
```

Si una fuente que funcionaba deja de hacerlo, sigue el [playbook de diagnóstico](AGENT_MAINTENANCE_GUIDE.md#2-playbook-1-diagnosticar-una-extensión-rota).

---

## 12. Fuentes integradas

Son 13: 8 de manga y 5 de anime.

| id | Nombre | Idioma | Tipo | Notas |
|---|---|---|---|---|
| `mangadex-es` | MangaDex (Español) | es (`es`, `es-la`) | API oficial v5, nativa en Rust | UA honesto obligatorio; imágenes MD@Home |
| `mangaplus-es` | MANGA Plus (Español) | es | API protobuf, nativa en Rust | Fuente oficial de Shueisha |
| `manhwaweb-es` | ManhwaWeb | es | API JSON de SPA | `Referer` obligatorio en imágenes; `real_id` |
| `mangadex-en` | MangaDex (English) | en | API oficial v5, nativa en Rust | Igual que la versión ES |
| `mangaplus-en` | MANGA Plus (English) | en | API protobuf, nativa en Rust | Igual que la versión ES |
| `mangapill-en` | Mangapill | en | HTML (cheerio) | `Referer` obligatorio en imágenes |
| `mangakatana-en` | MangaKatana | en | HTML + array JS | Página real detectada por `data-src` |
| `webtoon-en` | WEBTOON | en | HTML (cheerio) | Originals y CANVAS; paginación con tope y pausa |
| `animeav1-es` | AnimeAV1 | es | JSON de SvelteKit | Subtitulado y doblaje latino |
| `jkanime-es` | JKAnime | es | HTML | Reproductor HLS propio y servidores externos |
| `tioanime-es` | TioAnime | es | HTML | Servidores externos |
| `miruro-en` | Miruro | en | JSON de SvelteKit | HLS directo con subtítulos; paginación por cursor |
| `animeheaven-en` | AnimeHeaven | en | HTML | — |

Sitios descartados durante la investigación por usar Cloudflare/anti-bot o por no responder: weebcentral, inmanga, mangafire, comick, natomanga/mangakakalot (sus páginas internas muestran un challenge), leercapitulo, mangaread, y varios dominios de TMO/Olympus que no resolvían desde la red de prueba. Es una foto de aquel momento, no una lista de bloqueo: cualquiera puede volver a estudiarlos o instalar una extensión para ellos.

---

## Documentación relacionada

- [HostGuard y límites por sitio](HOST_GUARD_AND_RATE_LIMITING.md): cuánto se puede pedir y qué ocurre cuando un sitio dice basta.
- [Manual de mantenimiento para agentes](AGENT_MAINTENANCE_GUIDE.md): diagnóstico, cambios de dominio y verificación.
- [Arquitectura](ARCHITECTURE.md) · [Runtime móvil de extensiones](../packages/mobile-runtime/README.md)
