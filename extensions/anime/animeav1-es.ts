/**
 * AnimeAV1 (Español, SUB + DUB latino) — https://animeav1.com
 *
 * ES: AnimeAV1 está hecho con SvelteKit, así que en vez de raspar HTML leemos
 *     el JSON que cada página ya trae en `<url>/__data.json` (ver
 *     `lib/sveltekit.ts`). Es la forma más estable de hacer una extensión:
 *
 *       /catalogo/__data.json?order=popular&page=2 → results[] + pagination
 *       /media/<slug>/__data.json                  → media (sinopsis, géneros, episodes[])
 *       /media/<slug>/<n>/__data.json              → embeds { SUB: [...], DUB: [...] }
 *
 *     Servidores verificados: VOE (HLS + MP4), Mp4Upload, YourUpload, VidHide y
 *     Streamtape — todos vía `extensions/extractors/`. El servidor "HLS" propio
 *     (Zilla) se omite a propósito: sus segmentos están tras una regla anti-bot
 *     de Cloudflare (ver `extensions/extractors/index.ts`).
 *
 * EN: SvelteKit site → we read the page data JSON instead of scraping HTML.
 *     Episodes may have SUB and DUB (Latin-American Spanish) embeds.
 */
import { Filter, KaniyomiAnimeSource, cleanText, findFilter, mergeFilterList } from '../../packages/extension-sdk';
import type { ChapterOrEpisode, MediaItem, MediaPage, MediaStatus, SourceFilterList, VideoSource } from '../../shared/types';
import { extractAll, type EmbedRef } from '../extractors';
import { fetchSvelteKitData } from './lib/sveltekit';

/** Shapes of the JSON we use (only the fields we read). */
interface Av1CatalogItem {
  id: string | number;
  title: string;
  slug: string;
  synopsis?: string;
}
interface Av1Catalog {
  results: Av1CatalogItem[];
  pagination?: { currentPage: number; totalPages: number };
}
interface Av1Media {
  id: number;
  title: string;
  slug: string;
  synopsis?: string;
  status?: number; // 0 = finalizado, 1 = en emisión
  genres?: Array<{ name: string }>;
  episodes?: Array<{ id: number; number: number }>;
  aka?: Record<string, string>;
}
type Av1Embeds = Partial<Record<'SUB' | 'DUB', Array<{ server: string; url: string }>>>;

export class AnimeAv1EsSource extends KaniyomiAnimeSource {
  readonly id = 'animeav1-es';
  readonly name = 'AnimeAV1';
  readonly lang = 'es';
  readonly version = '1.0.0';
  readonly baseUrl = 'https://animeav1.com';
  readonly description = 'Anime en español (SUB y DUB latino). Datos JSON de SvelteKit; servidores VOE, Mp4Upload y más.';

  /** Covers live on a CDN keyed by the numeric media id. */
  private cover(id: string | number): string {
    return `https://cdn.animeav1.com/covers/${id}.jpg`;
  }

  private toItem(m: { id: string | number; slug: string; title: string; synopsis?: string }): MediaItem {
    const url = `${this.baseUrl}/media/${m.slug}`;
    return {
      id: this.makeMediaId(url),
      sourceId: this.id,
      type: this.type,
      url,
      title: m.title,
      thumbnailUrl: this.cover(m.id),
      description: m.synopsis ? cleanText(m.synopsis) : undefined,
      lang: this.lang,
    };
  }

  private async catalog(params: Record<string, string>, page: number): Promise<MediaPage> {
    const qs = new URLSearchParams({ ...params, page: String(page) });
    const { page: data } = await fetchSvelteKitData(`${this.baseUrl}/catalogo?${qs}`, this.defaultHeaders);
    const catalog = data as unknown as Av1Catalog;
    const p = catalog.pagination;
    return {
      items: (catalog.results ?? []).map((r) => this.toItem(r)),
      hasNextPage: p ? p.currentPage < p.totalPages : false,
    };
  }

  // ── Listados ─────────────────────────────────────────────────────────────

  getPopular(page = 1): Promise<MediaPage> {
    return this.catalog({ order: 'popular' }, page);
  }

  async getLatest(): Promise<MediaPage> {
    // Home page → latestEpisodes[] = { number, media: { id, slug, title } }
    const { page } = await fetchSvelteKitData(`${this.baseUrl}/`, this.defaultHeaders);
    const latest = (page.latestEpisodes ?? []) as Array<{ media: { id: number; slug: string; title: string } }>;
    const seen = new Set<string>();
    const items = latest
      .map((e) => e.media)
      .filter((m) => m && !seen.has(m.slug) && seen.add(m.slug))
      .map((m) => this.toItem(m));
    return { items, hasNextPage: false };
  }

  getFilterList(): SourceFilterList {
    return [
      Filter.Select('Orden', ['Popular', 'Recientes', 'Valoración']),
      Filter.Select('Estado', ['Cualquiera', 'En emisión', 'Finalizado']),
      Filter.Select('Tipo', ['Cualquiera', 'TV', 'Película', 'OVA', 'Especial']),
      Filter.Select('Género', ['Cualquiera', 'Acción', 'Aventura', 'Comedia', 'Drama', 'Fantasía', 'Romance', 'Ciencia ficción']),
    ];
  }

  search(query: string, page = 1, filters?: SourceFilterList): Promise<MediaPage> {
    const applied = mergeFilterList(this.getFilterList(), filters);
    const params: Record<string, string> = {};
    if (query.trim()) params.search = query.trim();
    const order = ['popular', 'latest', 'score'][findFilter(applied, 'select', 'Orden')?.state ?? 0];
    if (order) params.order = order;
    const status = findFilter(applied, 'select', 'Estado')?.state ?? 0;
    if (status === 1) params.status = '1';
    if (status === 2) params.status = '0';
    const type = ['', 'tv', 'movie', 'ova', 'special'][findFilter(applied, 'select', 'Tipo')?.state ?? 0];
    if (type) params.type = type;
    const genre = ['', 'accion', 'aventura', 'comedia', 'drama', 'fantasia', 'romance', 'ciencia-ficcion'][findFilter(applied, 'select', 'Género')?.state ?? 0];
    if (genre) params.genre = genre;
    return this.catalog(params, page);
  }

  // ── Detalles y episodios ─────────────────────────────────────────────────

  private async media(mediaUrl: string): Promise<Av1Media> {
    const { page } = await fetchSvelteKitData(this.resolveUrl(mediaUrl), this.defaultHeaders);
    const media = page.media as Av1Media | undefined;
    if (!media) throw new Error('AnimeAV1: media not found');
    return media;
  }

  async getDetails(mediaUrl: string): Promise<MediaItem> {
    const m = await this.media(mediaUrl);
    const status: MediaStatus = m.status === 1 ? 'ONGOING' : m.status === 0 ? 'COMPLETED' : 'UNKNOWN';
    const english = m.aka?.['en-us'];
    return {
      ...this.toItem(m),
      description: [cleanText(m.synopsis), english ? `English title: ${english}` : '']
        .filter(Boolean)
        .join('\n\n'),
      genres: (m.genres ?? []).map((g) => g.name),
      status,
    };
  }

  async getChaptersOrEpisodes(mediaUrl: string): Promise<ChapterOrEpisode[]> {
    const m = await this.media(mediaUrl);
    const mediaAbs = `${this.baseUrl}/media/${m.slug}`;
    return (m.episodes ?? [])
      .slice()
      .sort((a, b) => b.number - a.number) // newest first
      .map((ep) => {
        const url = `${mediaAbs}/${ep.number}`;
        return {
          id: this.makeMediaId(url),
          sourceId: this.id,
          mediaUrl: mediaAbs,
          url,
          name: `Episodio ${ep.number}`,
          number: ep.number,
          lang: this.lang,
        };
      });
  }

  // ── Videos ───────────────────────────────────────────────────────────────

  async getVideoList(episodeUrl: string): Promise<VideoSource[]> {
    const { page } = await fetchSvelteKitData(this.resolveUrl(episodeUrl), this.defaultHeaders);
    const embeds = (page.embeds ?? {}) as Av1Embeds;
    const refs: EmbedRef[] = [];
    for (const [lang, prefix] of [
      ['SUB', 'SUB'],
      ['DUB', 'DUB Latino'],
    ] as const) {
      for (const e of embeds[lang] ?? []) refs.push({ url: e.url, prefix });
    }
    return extractAll(refs, { referer: `${this.baseUrl}/` });
  }
}

export default AnimeAv1EsSource;
