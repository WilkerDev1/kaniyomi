# Guía de desarrollo de extensiones — Kaniyomi

Esta guía explica cómo funcionan las extensiones en **Mihon** (manga) y **Aniyomi** (anime), y cómo se traduce ese mismo modelo a **Kaniyomi** en TypeScript. Al terminar deberías poder leer cualquier extensión de `extensions/manga/` y escribir la tuya.

---

## 1. La idea en 30 segundos

Una extensión es **una clase que sabe hablar con un sitio web**. La app no sabe nada de HTML ni de APIs: sólo llama a métodos con nombres fijos y recibe objetos con forma fija.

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

## 3. Anatomía de una extensión Kaniyomi

```ts
import {
  KaniyomiMangaSource, cleanText, normalizeStatus, parseChapterNumber,
} from '../../packages/extension-sdk';
import type { ChapterOrEpisode, MangaPageImage, MediaItem, MediaPage } from '../../shared/types';

export class MiFuenteSource extends KaniyomiMangaSource {
  // ── Metadatos (equivalen a name/lang/baseUrl/versionId en Kotlin) ──
  readonly id = 'mi-fuente-es';        // único y estable: ¡no lo cambies nunca!
  readonly name = 'Mi Fuente';
  readonly lang = 'es';
  readonly version = '1.0.0';
  readonly baseUrl = 'https://mifuente.example';

  async getPopular(page = 1): Promise<MediaPage> { /* … */ }
  async getLatest(page = 1): Promise<MediaPage> { /* … */ }
  async search(query: string, page = 1): Promise<MediaPage> { /* … */ }
  async getDetails(mediaUrl: string): Promise<MediaItem> { /* … */ }
  async getChaptersOrEpisodes(mediaUrl: string): Promise<ChapterOrEpisode[]> { /* … */ }
  async getPageList(chapterUrl: string): Promise<MangaPageImage[]> { /* … */ }
}

export default MiFuenteSource;
```

### Lo que te da la clase base (`packages/extension-sdk/base.ts`)

| Miembro | Para qué sirve |
|---|---|
| `defaultHeaders` | User-Agent de navegador + `Referer: baseUrl/`. Sobrescríbelo si el sitio lo exige (ver MangaDex). |
| `request(url, opts)` | `fetch` con timeout (20 s), headers por defecto y error si el status no es 2xx. Úsalo si necesitas `res.url` (redirecciones). |
| `fetchText` / `fetchJson<T>` / `fetchHtml` | Atajos: texto, JSON tipado o documento cheerio (`$`). |
| `resolveUrl(href)` | Convierte `/manga/1` en `https://sitio.com/manga/1`. |
| `makeMediaId(url)` | Id estable `"${sourceId}::${url}"` para biblioteca e historial. |
| `toMeta()` | Genera el `ExtensionMeta` que muestra la pantalla de extensiones. |

### Utilidades del SDK (`packages/extension-sdk/index.ts`)

| Función | Ejemplo |
|---|---|
| `parseChapterNumber(text)` | `'Capítulo 103 - Final'` → `103`, `'Vol.3 Ch.27'` → `27`, `'Oneshot'` → `-1` |
| `normalizeStatus(text)` | `'Publicándose'` → `'ONGOING'`, `'Finalizado'` → `'COMPLETED'`, `'pausado'` → `'HIATUS'` |
| `cleanText(html)` | Quita etiquetas, decodifica `&amp;`, convierte `<br>` en saltos de línea, colapsa espacios |
| `parseDate(text)` | `'May-26-2019'`, `'hace 2 días'`, `'3 hours ago'`, `'ayer'` → epoch en ms |
| `withRetry(fn, opts)` / `isTransientNetworkError(e)` | Reintenta sólo errores de red (ECONNRESET, timeout), nunca 403/404. Lo usa `manhwaweb-es.ts` sobrescribiendo `request()` |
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

Todas estas fuentes se probaron en vivo de punta a punta: populares → ficha → capítulos → páginas, más la búsqueda.

### A) API JSON oficial: `mangadex-es.ts` / `mangadex-en.ts`

- En Mihon, MangaDex es **una** extensión con muchas fuentes (una por idioma) creadas con `MangaDexFactory`. Aquí lo replicamos: `mangadex/mangadex-base.ts` tiene toda la lógica y cada idioma es una subclase de 10 líneas que sólo define `mdLanguages = ['es', 'es-la']` o `['en']`.
- Endpoints: `GET /manga` (populares con `order[followedCount]=desc`, recientes con `order[latestUploadedChapter]=desc`, búsqueda con `title=`), `GET /manga/{id}`, `GET /manga/{id}/feed` (paginado de 500 en 500) y `GET /at-home/server/{chapterId}`.
- URL de cada página: `{baseUrl}/data/{hash}/{archivo}`, que es la calidad original.
- **Lección:** MangaDex rechaza peticiones con un User-Agent de navegador *falso* (responde *"if this isn't a browser, don't send a browser UA"*). Por eso la extensión sobrescribe `defaultHeaders` con un UA honesto (`Kaniyomi/0.1.0 …`). Eso no es saltarse ninguna protección: es justo lo que pide la API.
- **Lección:** algunos títulos licenciados (p. ej. *Solo Leveling* en inglés) sólo tienen capítulos externos (`externalUrl`, que apuntan a Webnovel o MangaPlus). Se omiten porque no tienen páginas en MangaDex, así que su lista sale vacía, y eso es correcto.

### B) API JSON “escondida” de una SPA: `manhwaweb-es.ts`

- El HTML de manhwaweb.com viene vacío porque es una aplicación React. Abriendo DevTools → **Network → Fetch/XHR** se ve que la web llama a `https://api.manhwaweb.com`.
- Endpoints: `/manhwa/library?buscar=&order_item=popularidad&page=0…`, `/manhwa/see/{id}` y `/chapters/see_new/{chapterId}`.
- **Lección (headers):** el CDN de imágenes responde **403** sin `Referer: https://manhwaweb.com/`. La extensión devuelve ese header en `MediaItem.headers` (portadas) y en `MangaPageImage.headers` (páginas). Es el equivalente a `headersBuilder()` en Mihon.
- **Lección (datos sucios):** algunas obras renombradas tienen `real_id` ≠ `_id`. La API sólo acepta `real_id`, también como prefijo de los capítulos. Esto se descubrió gracias al test en vivo, que hace la búsqueda y luego pide los capítulos y las páginas del resultado.
- Se filtra `erotico=no` porque la extensión se declara `nsfw = false`.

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

## 5. Paso a paso: crear tu propia extensión

1. **Investiga el sitio con un navegador.** Abre DevTools:
   - Pestaña **Network → Fetch/XHR**: si ves JSON, usa la API (tipo A o B). Es más estable que el HTML.
   - Si no hay JSON, mira el HTML con **Elements** y apunta los selectores CSS (tipo C).
2. **Prueba con una petición normal** (sin navegador):
   ```bash
   curl -s -A 'Mozilla/5.0' 'https://sitio.example/' | head -c 500
   ```
   Si recibes `Just a moment...`, `cf-chl`, Turnstile o un CAPTCHA, **descarta el sitio**. Kaniyomi **no** intenta saltarse Cloudflare, CAPTCHAs ni otras protecciones anti-bot.
3. **Genera la plantilla** con `createExtensionTemplate()` o con el botón *Scaffold* del Extension Studio.
4. **Rellena los TODO** método por método y prueba cada paso en el **Extension Studio** (popular → detalles → capítulos → contenido).
5. **Headers:** si las imágenes dan 403, añade `headers: { Referer: \`${this.baseUrl}/\` }` a cada `MangaPageImage` y a `MediaItem.headers`.
6. **Registra la extensión** (si es integrada) en `extensions/manga/index.ts`, tanto en `createMangaExtensions()` como en `MANGA_EXTENSION_FILES`.

### Reglas de oro

- `id` **estable**: si cambia, la biblioteca e historial de los usuarios pierden la referencia.
- `url` **absoluta** en `MediaItem` y `ChapterOrEpisode`; el resto de métodos la recibe tal cual.
- Capítulos **del más nuevo al más antiguo** (convención de Mihon).
- `number = -1` si no hay número (oneshots, extras).
- Lanza un `Error` claro si algo falla. La app lo muestra en el Studio; no devuelvas datos inventados.
- Respeta los límites del sitio: nada de bucles agresivos ni peticiones en paralelo masivas. MangaDex, por ejemplo, permite unas 5 peticiones por segundo.
- **Nunca** implementes bypass de Cloudflare, Turnstile, CAPTCHA ni ofuscación anti-bot.

---

## 6. Extensiones de anime (Aniyomi → `KaniyomiAnimeSource`)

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
    return src
      ? [{ url: this.resolveUrl(src), quality: '1080p', isHls: src.includes('.m3u8'),
           headers: { Referer: `${this.baseUrl}/` } }]
      : [];
  }
}
```

En Aniyomi, los servidores de vídeo de terceros (Filemoon, Streamtape…) se resuelven con *extractors* reutilizables. En Kaniyomi van en `extensions/extractors/`.

---

## 7. Probar tus extensiones desde la terminal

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
# → One Piece 1217 19 { index: 0, imageUrl: 'https://cdn…/1.png', headers: { Referer: 'https://mangapill.com/' } }
```

Para comprobar los tipos: `npx tsc --noEmit`.

---

## 8. Fuentes integradas (verificadas en vivo)

| id | Nombre | Idioma | Tipo | Notas |
|---|---|---|---|---|
| `mangadex-es` | MangaDex (Español) | es (`es`, `es-la`) | API oficial v5 | UA honesto obligatorio; imágenes MD@Home |
| `manhwaweb-es` | ManhwaWeb | es | API JSON de SPA | `Referer` obligatorio en imágenes; `real_id` |
| `mangadex-en` | MangaDex (English) | en | API oficial v5 | igual que la versión ES |
| `mangapill-en` | Mangapill | en | HTML (cheerio) | `Referer` obligatorio en imágenes |
| `mangakatana-en` | MangaKatana | en | HTML + array JS | Página real detectada por `data-src` |

Sitios descartados durante la investigación por usar Cloudflare/anti-bot o por no responder: weebcentral, inmanga, mangafire, comick, natomanga/mangakakalot (sus páginas internas muestran un challenge), leercapitulo, mangaread, y varios dominios de TMO/Olympus que no resolvían desde la red de prueba.
