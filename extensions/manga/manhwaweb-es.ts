/**
 * ManhwaWeb (Español) — https://manhwaweb.com
 *
 * ES: ManhwaWeb es una SPA (React). El HTML viene vacío, pero el frontend
 *     consume una API JSON pública en `https://api.manhwaweb.com`. En lugar de
 *     "scrapear" HTML (como un `ParsedHttpSource`), leemos ese JSON directamente,
 *     igual que hacen muchas extensiones modernas de Mihon que extienden
 *     `HttpSource` y parsean JSON con kotlinx.serialization.
 *
 *     Cómo se descubrieron los endpoints: abrir el sitio con las DevTools →
 *     pestaña Network → filtrar por "Fetch/XHR" y navegar por la web.
 *
 * EN: ManhwaWeb is a React SPA backed by a public JSON API. We call that API
 *     directly (HttpSource + JSON), no HTML scraping needed.
 *
 * Endpoints:
 *   GET /manhwa/library?buscar=&order_item=popularidad&order_dir=desc&page=0&erotico=no…
 *       → listado paginado (popular / recientes / búsqueda). `page` empieza en 0.
 *   GET /manhwa/see/{id}             → ficha + lista de capítulos
 *   GET /chapters/see_new/{chapId}   → imágenes del capítulo
 *
 * IMPORTANTE: el CDN de imágenes (img1mw.xyz / img2mw.xyz) responde 403 si no
 * enviamos `Referer: https://manhwaweb.com/`. Por eso devolvemos ese header en
 * cada `MediaItem` (portadas) y `MangaPageImage` (páginas), para que el lector
 * o el proxy de la app lo reenvíen. Es el equivalente a `headersBuilder()` en Mihon.
 *
 * Contenido +18: el sitio tiene obras eróticas; filtramos `erotico=no` porque
 * la extensión se declara `nsfw = false`.
 */
import {
  Filter,
  KaniyomiMangaSource,
  cleanText,
  findFilter,
  mergeFilterList,
  normalizeStatus,
  parseChapterNumber,
  triStateByName,
  withRetry,
  type HttpRequestOptions,
} from '../../packages/extension-sdk';
import type { ChapterOrEpisode, MangaPageImage, MediaItem, MediaPage, SourceFilterList } from '../../shared/types';

const MW_GENRES = ['Accion', 'Aventura', 'Comedia', 'Drama', 'Fantasia', 'Romance', 'Recuentos de la vida', 'Sobrenatural', 'Misterio', 'Horror', 'Deportes', 'Psicologico'];

// ── JSON shapes (sólo los campos que usamos) ─────────────────────────────

interface MwLibraryItem {
  _id: string;
  real_id?: string;
  _imagen: string;
  _status?: string;
  _erotico?: 'si' | 'no';
  _tipo?: string;
  the_real_name?: string;
  name_esp?: string;
}

interface MwLibraryResponse {
  data: MwLibraryItem[];
  next: boolean;
}

interface MwChapter {
  chapter: number;
  link: string; // https://manhwaweb.com/leer/{chapterId}
  create?: number;
}

interface MwDetails {
  _id: string;
  real_id?: string;
  _imagen: string;
  _status?: string;
  _sinopsis?: string;
  _tipo?: string;
  _erotico?: 'si' | 'no';
  _categoris?: Array<Record<string, string>>;
  _extras?: { autores?: string[] };
  the_real_name?: string;
  name_esp?: string;
  chapters?: MwChapter[];
}

interface MwChapterPages {
  name: string;
  chapter: number;
  img: string[];
}

type LibraryOrder = 'popularidad' | 'creacion' | 'alfabetico' | 'num_chapter';

export class ManhwaWebEsSource extends KaniyomiMangaSource {
  readonly id = 'manhwaweb-es';
  readonly name = 'ManhwaWeb';
  readonly lang = 'es';
  readonly version = '1.0.0';
  readonly baseUrl = 'https://manhwaweb.com';
  readonly apiUrl = 'https://api.manhwaweb.com';
  readonly description = 'Manhwa, manga y manhua en español desde la API JSON pública de ManhwaWeb.';

  /** Headers que necesita el CDN de imágenes (equivalente a `headersBuilder()`). */
  private get imageHeaders(): Record<string, string> {
    return { Referer: `${this.baseUrl}/` };
  }

  /**
   * La API a veces corta la conexión (ECONNRESET) de forma intermitente.
   * Reintentamos SÓLO errores de red (no 404/403) — como un interceptor de
   * reintentos de OkHttp en Mihon.
   */
  protected override request(url: string, options?: HttpRequestOptions): Promise<Response> {
    return withRetry(() => super.request(url, options));
  }

  // ── Helpers ───────────────────────────────────────────────────────────

  /** `https://manhwaweb.com/manhwa/<id>` → `<id>` (también acepta /manga/<id> o el id solo). */
  private extractId(url: string): string {
    const match = /\/(?:manhwa|manga|leer)\/([^/?#]+)/.exec(url);
    return decodeURIComponent(match ? match[1] : url.replace(/^\/+|\/+$/g, ''));
  }

  /**
   * OJO: algunas obras tienen `real_id` distinto de `_id` (p. ej. renombradas).
   * El endpoint `/manhwa/see/{id}` sólo acepta `real_id`, así que lo preferimos.
   */
  private toItem(entry: MwLibraryItem | MwDetails, id: string = entry.real_id || entry._id): MediaItem {
    const url = `${this.baseUrl}/manhwa/${id}`;
    return {
      id: this.makeMediaId(url),
      sourceId: this.id,
      type: 'manga',
      url,
      title: cleanText(entry.name_esp || entry.the_real_name || entry._id),
      thumbnailUrl: entry._imagen,
      status: normalizeStatus(entry._status),
      lang: this.lang,
      headers: this.imageHeaders,
    };
  }

  /** Listado común para popular / recientes / búsqueda. */
  override getFilterList(): SourceFilterList {
    return [
      Filter.Sort('Orden', ['Popularidad', 'Creación', 'Alfabético'], { index: 0, ascending: false }),
      Filter.Select('Estado', ['Cualquiera', 'En curso', 'Completado', 'Pausado', 'Cancelado']),
      Filter.Select('Tipo', ['Cualquiera', 'Manhwa', 'Manhua', 'Manga']),
      Filter.Select('Demografía', ['Cualquiera', 'Shonen', 'Shojo', 'Seinen', 'Josei']),
      Filter.Group('Géneros', MW_GENRES.map((name) => Filter.TriState(name))),
    ];
  }

  private async library(page: number, order: LibraryOrder, query = '', filters?: SourceFilterList): Promise<MediaPage> {
    const applied = mergeFilterList(this.getFilterList(), filters);
    const sort = findFilter(applied, 'sort');
    const orders: LibraryOrder[] = ['popularidad', 'creacion', 'alfabetico'];
    const orderItem = filters ? (orders[sort?.state?.index ?? 0] ?? order) : order;
    const estado = ['', 'ongoing', 'completed', 'hiatus', 'cancelled'][findFilter(applied, 'select', 'Estado')?.state ?? 0] ?? '';
    const tipo = ['', 'manhwa', 'manhua', 'manga'][findFilter(applied, 'select', 'Tipo')?.state ?? 0] ?? '';
    const demografia = ['', 'shonen', 'shojo', 'seinen', 'josei'][findFilter(applied, 'select', 'Demografía')?.state ?? 0] ?? '';
    const genres = triStateByName(applied, 'Géneros');
    const params = new URLSearchParams({
      buscar: query,
      estado,
      tipo,
      erotico: 'no',
      demografia,
      order_item: orderItem,
      order_dir: sort?.state ? (sort.state.ascending ? 'asc' : 'desc') : orderItem === 'alfabetico' ? 'asc' : 'desc',
      page: String(Math.max(1, page) - 1), // la API cuenta desde 0
      generes: genres.include.join(','),
    });
    const json = await this.fetchJson<MwLibraryResponse>(`${this.apiUrl}/manhwa/library?${params}`);
    return {
      items: json.data.filter((m) => m._erotico !== 'si').map((m) => this.toItem(m)),
      hasNextPage: Boolean(json.next),
    };
  }

  // ── Source API ────────────────────────────────────────────────────────

  async getPopular(page = 1): Promise<MediaPage> {
    return this.library(page, 'popularidad');
  }

  /** La API no expone "últimas actualizaciones" filtrables por +18, así que usamos las obras más recientes. */
  async getLatest(page = 1): Promise<MediaPage> {
    return this.library(page, 'creacion');
  }

  async search(query: string, page = 1, filters?: SourceFilterList): Promise<MediaPage> {
    return this.library(page, 'popularidad', query.trim(), filters);
  }

  /** Devuelve el id que funcionó (para mantener URLs estables) + el JSON. */
  private async fetchDetails(mediaUrl: string): Promise<{ id: string; d: MwDetails }> {
    const id = this.extractId(mediaUrl);
    const d = await this.fetchJson<MwDetails>(`${this.apiUrl}/manhwa/see/${encodeURIComponent(id)}`);
    return { id, d };
  }

  async getDetails(mediaUrl: string): Promise<MediaItem> {
    const { id, d } = await this.fetchDetails(mediaUrl);
    return {
      ...this.toItem(d, id),
      author: d._extras?.autores?.filter(Boolean).join(', ') || undefined,
      description: cleanText(d._sinopsis) || undefined,
      // `_categoris` llega como [{ "3": "Accion" }, { "23": "Fantasia" }, …]
      genres: [
        ...(d._tipo ? [d._tipo.charAt(0).toUpperCase() + d._tipo.slice(1)] : []),
        ...(d._categoris ?? []).flatMap((c) => Object.values(c)),
      ],
    };
  }

  async getChaptersOrEpisodes(mediaUrl: string): Promise<ChapterOrEpisode[]> {
    const { id, d } = await this.fetchDetails(mediaUrl);
    const mediaAbs = `${this.baseUrl}/manhwa/${id}`;
    return (d.chapters ?? [])
      .filter((c) => c.link)
      .map((c) => {
        const number = parseChapterNumber(c.chapter);
        // Los enlaces de capítulos usan `_id` como prefijo, pero en obras
        // renombradas la API de páginas sólo acepta el `real_id`:
        //   /leer/comic-el-chetado_169…-200_01  → 404
        //   /leer/comic-solo_leveling_169…-200_01 → 200
        const chapterId = this.extractId(c.link);
        const fixedId = d._id !== id && chapterId.startsWith(d._id) ? id + chapterId.slice(d._id.length) : chapterId;
        const url = `${this.baseUrl}/leer/${fixedId}`;
        return {
          id: this.makeMediaId(url),
          sourceId: this.id,
          mediaUrl: mediaAbs,
          url,
          name: `Capítulo ${c.chapter}`,
          number,
          dateUpload: c.create || undefined,
          lang: this.lang,
        };
      })
      .sort((a, b) => b.number - a.number); // más reciente primero (convención de Mihon)
  }

  async getPageList(chapterUrl: string): Promise<MangaPageImage[]> {
    const chapterId = this.extractId(chapterUrl);
    const json = await this.fetchJson<MwChapterPages>(`${this.apiUrl}/chapters/see_new/${encodeURIComponent(chapterId)}`);
    return (json.img ?? [])
      .filter(Boolean)
      .map((imageUrl, index) => ({ index, imageUrl, headers: this.imageHeaders }));
  }
}

export default ManhwaWebEsSource;
