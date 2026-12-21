/**
 * MangaDex — base compartida para todas las variantes de idioma.
 * MangaDex — shared base for every language variant.
 *
 * ES: En Mihon, MangaDex es UNA extensión con muchas "fuentes" (una por idioma)
 *     creadas desde `MangaDexFactory`. Aquí hacemos lo mismo: esta clase
 *     abstracta contiene toda la lógica de la API v5 y cada archivo
 *     (`mangadex-es.ts`, `mangadex-en.ts`) sólo indica sus idiomas.
 *
 * EN: In Mihon, MangaDex is ONE extension with many sources (one per language)
 *     built by `MangaDexFactory`. We do the same: this abstract class holds all
 *     the API v5 logic and each language file only declares its languages.
 *
 * API docs: https://api.mangadex.org/docs/
 *
 * Endpoints usados / used:
 *   GET /manga                      → popular, latest, search (with filters & order)
 *   GET /manga/{id}                 → details (+ includes[]=cover_art,author,artist)
 *   GET /manga/{id}/feed            → chapter list (paginated, max 500 per request)
 *   GET /at-home/server/{chapterId} → MD@Home image server + file names for pages
 *
 * IMPORTANT: MangaDex rejects requests that use a *fake browser* User-Agent
 * ("if this isn't a browser, don't send a browser UA"). We therefore override
 * `defaultHeaders` with an honest app User-Agent. This is not a bypass — it is
 * exactly what the MangaDex API rules ask API clients to do.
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
} from '../../../packages/extension-sdk';
import type {
  ChapterOrEpisode,
  MangaPageImage,
  MediaItem,
  MediaPage,
  MediaStatus,
  SourceFilterList,
} from '../../../shared/types';

// ── Minimal typings for the parts of the MangaDex JSON we read ─────────────

type LocalizedString = Record<string, string>;

interface MdRelationship {
  id: string;
  type: 'cover_art' | 'author' | 'artist' | 'scanlation_group' | 'manga' | 'user' | string;
  attributes?: {
    fileName?: string;
    name?: string;
  };
}

interface MdManga {
  id: string;
  type: 'manga';
  attributes: {
    title: LocalizedString;
    altTitles: LocalizedString[];
    description: LocalizedString;
    status: 'ongoing' | 'completed' | 'hiatus' | 'cancelled' | null;
    originalLanguage: string;
    contentRating: string;
    tags: Array<{ attributes: { name: LocalizedString; group: string } }>;
  };
  relationships: MdRelationship[];
}

interface MdChapter {
  id: string;
  type: 'chapter';
  attributes: {
    title: string | null;
    volume: string | null;
    chapter: string | null;
    pages: number;
    translatedLanguage: string;
    externalUrl: string | null;
    isUnavailable?: boolean;
    publishAt: string;
    readableAt: string;
  };
  relationships: MdRelationship[];
}

interface MdCollection<T> {
  result: 'ok' | 'error';
  data: T[];
  limit: number;
  offset: number;
  total: number;
}

interface MdEntity<T> {
  result: 'ok' | 'error';
  data: T;
}

interface MdAtHome {
  result: 'ok' | 'error';
  baseUrl: string;
  chapter: { hash: string; data: string[]; dataSaver: string[] };
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const PAGE_SIZE = 20;
const MD_GENRES: Array<[en: string, es: string, id: string]> = [
  ['Action', 'Acción', '391b0423-d847-456f-aff0-8b0cfc03066b'],
  ['Adventure', 'Aventura', '87cc87cd-a395-47af-b27a-93258283bbc6'],
  ['Comedy', 'Comedia', '4d32cc48-9f00-4cca-9b5a-a839f0764984'],
  ['Drama', 'Drama', 'b9af3a63-f058-46de-a9a0-e0c13906197a'],
  ['Fantasy', 'Fantasía', 'cdc58593-87dd-415e-bbc0-2ec27bf404cc'],
  ['Horror', 'Horror', 'cdad7e68-1419-41dd-bdce-27753074a640'],
  ['Mystery', 'Misterio', 'ee968100-4191-4968-93d3-f82d72be7e46'],
  ['Romance', 'Romance', '423e2eae-a7a2-4a8b-ac03-a8351462d71d'],
  ['Sci-Fi', 'Ciencia ficción', '256c8bd9-4904-4360-bf4f-508a76d67183'],
  ['Slice of Life', 'Recuentos de la vida', 'e5301a23-ebd9-49dd-a0cb-2add944c7fe9'],
  ['Sports', 'Deportes', '69964a64-2f90-4d33-beeb-f3ed2875eb4c'],
  ['Thriller', 'Thriller', '07251805-a27e-4d59-b488-f0bfbec15168'],
];
const FEED_LIMIT = 500; // maximum allowed by /manga/{id}/feed
const MAX_FEED_REQUESTS = 20; // safety net: 20 × 500 = 10 000 chapters

export abstract class MangaDexBaseSource extends KaniyomiMangaSource {
  readonly baseUrl = 'https://mangadex.org';
  readonly iconUrl = 'https://mangadex.org/favicon.ico';
  readonly apiUrl = 'https://api.mangadex.org';
  readonly coverUrl = 'https://uploads.mangadex.org/covers';

  /** Languages passed as `translatedLanguage[]` / `availableTranslatedLanguage[]`. */
  protected abstract readonly mdLanguages: string[];

  /** Content ratings shown. Erotica/pornographic are excluded (nsfw = false). */
  protected readonly contentRatings = ['safe', 'suggestive'];

  /** Honest API-client UA — see the note at the top of the file. */
  override get defaultHeaders(): Record<string, string> {
    return {
      'User-Agent': 'Kaniyomi/0.4.2 (desktop manga reader; MangaDex API v5 client)',
      Referer: `${this.baseUrl}/`,
      Accept: 'application/json',
    };
  }

  /** Headers required for MangaDex covers & MD@Home pages (honest UA avoids browser verification). */
  protected get imageHeaders(): Record<string, string> {
    return {
      'User-Agent': 'Kaniyomi/0.4.2 (desktop manga reader; MangaDex API v5 client)',
      Referer: `${this.baseUrl}/`,
    };
  }

  // ── Helpers ─────────────────────────────────────────────────────────────

  /** Builds `?a=1&b[]=x&b[]=y` query strings (MangaDex uses PHP-style arrays). */
  protected buildQuery(params: Record<string, string | number | Array<string | number>>): string {
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (Array.isArray(value)) value.forEach((v) => qs.append(key, String(v)));
      else qs.append(key, String(value));
    }
    return qs.toString();
  }

  /** Accepts `https://mangadex.org/title/<uuid>`, `/manga/<uuid>` or a bare UUID. */
  protected extractUuid(url: string): string {
    const match = UUID_RE.exec(url);
    if (!match) throw new Error(`MangaDex: no UUID found in "${url}"`);
    return match[0].toLowerCase();
  }

  /** Picks the best title for this source's language, falling back sensibly. */
  protected pickLocalized(map: LocalizedString | undefined, alt: LocalizedString[] = []): string {
    const prefs = [...this.mdLanguages, 'en', 'ja-ro', 'ja', 'ko-ro', 'zh-ro'];
    if (map) {
      for (const lang of prefs) if (map[lang]) return map[lang];
    }
    // Alt titles are an array of {lang: title}; prefer one in our language.
    for (const lang of this.mdLanguages) {
      const hit = alt.find((t) => t[lang]);
      if (hit) return hit[lang];
    }
    const first = map ? Object.values(map)[0] : undefined;
    return first ?? Object.values(alt[0] ?? {})[0] ?? '';
  }

  protected mapStatus(status: MdManga['attributes']['status']): MediaStatus {
    return normalizeStatus(status ?? '');
  }

  /** Converts an API manga object into Kaniyomi's `MediaItem`. */
  protected mangaToItem(manga: MdManga): MediaItem {
    const url = `${this.baseUrl}/title/${manga.id}`;
    const cover = manga.relationships.find((r) => r.type === 'cover_art')?.attributes?.fileName;
    const names = (type: string) =>
      manga.relationships
        .filter((r) => r.type === type && r.attributes?.name)
        .map((r) => r.attributes!.name!)
        .join(', ') || undefined;

    return {
      id: this.makeMediaId(url),
      sourceId: this.id,
      type: 'manga',
      url,
      title: cleanText(this.pickLocalized(manga.attributes.title, manga.attributes.altTitles)),
      // `.512.jpg` is the official medium-size thumbnail served by MangaDex.
      thumbnailUrl: cover ? `${this.coverUrl}/${manga.id}/${cover}.512.jpg` : undefined,
      author: names('author'),
      artist: names('artist'),
      description: cleanText(this.pickLocalized(manga.attributes.description)) || undefined,
      genres: manga.attributes.tags.map((t) => this.pickLocalized(t.attributes.name)).filter(Boolean),
      status: this.mapStatus(manga.attributes.status),
      lang: this.lang,
      headers: this.imageHeaders,
    };
  }

  /** Shared implementation for popular / latest / search. */
  protected async fetchMangaList(page: number, extra: Record<string, string | string[]>): Promise<MediaPage> {
    const offset = (Math.max(1, page) - 1) * PAGE_SIZE;
    const query = this.buildQuery({
      limit: PAGE_SIZE,
      offset,
      'includes[]': ['cover_art'],
      'availableTranslatedLanguage[]': this.mdLanguages,
      hasAvailableChapters: 'true',
      'contentRating[]': extra['contentRating[]'] ?? this.contentRatings,
      ...extra,
    });
    const json = await this.fetchJson<MdCollection<MdManga>>(`${this.apiUrl}/manga?${query}`);
    return {
      items: json.data.map((m) => this.mangaToItem(m)),
      hasNextPage: json.offset + json.data.length < json.total,
    };
  }

  // ── Source API (HttpSource equivalents) ─────────────────────────────────

  /** Mihon: popularMangaRequest → most followed titles with chapters in our languages. */
  async getPopular(page = 1): Promise<MediaPage> {
    return this.fetchMangaList(page, { 'order[followedCount]': 'desc' });
  }

  /** Mihon: latestUpdatesRequest → titles whose latest chapter was uploaded most recently. */
  async getLatest(page = 1): Promise<MediaPage> {
    return this.fetchMangaList(page, { 'order[latestUploadedChapter]': 'desc' });
  }

  override getFilterList(): SourceFilterList {
    const es = this.lang === 'es';
    const t = (en: string, spanish: string) => (es ? spanish : en);
    return [
      Filter.Sort(t('Sort', 'Orden'), [t('Relevance', 'Relevancia'), t('Latest', 'Recientes'), t('Follows', 'Seguidores'), t('Rating', 'Valoración'), t('Title', 'Título')], { index: 0, ascending: false }),
      Filter.Select(t('Status', 'Estado'), [t('Any', 'Cualquiera'), t('Ongoing', 'En curso'), t('Completed', 'Completado'), t('Hiatus', 'En pausa'), t('Cancelled', 'Cancelado')]),
      Filter.Select(t('Demographic', 'Demografía'), [t('Any', 'Cualquiera'), 'Shounen', 'Shoujo', 'Seinen', 'Josei']),
      Filter.Select(t('Content rating', 'Clasificación'), [t('Safe + suggestive', 'Seguro + sugerente'), t('Safe', 'Seguro'), t('Suggestive', 'Sugerente'), t('Erotica', 'Erótico'), t('Pornographic', 'Pornográfico')]),
      Filter.Text(t('Year', 'Año')),
      Filter.Group(t('Genres', 'Géneros'), MD_GENRES.map(([en, spanish]) => Filter.TriState(t(en, spanish)))),
    ];
  }

  /** Mihon: searchMangaRequest → `title=` full-text search ordered by relevance. */
  async search(query: string, page = 1, filters?: SourceFilterList): Promise<MediaPage> {
    // Pasting a MangaDex link/UUID jumps straight to that title (Mihon does this too).
    const uuid = UUID_RE.exec(query)?.[0];
    if (uuid) {
      return { items: [await this.getDetails(uuid)], hasNextPage: false };
    }
    const applied = mergeFilterList(this.getFilterList(), filters);
    const extra: Record<string, string | string[]> = {};
    if (query.trim()) extra.title = query.trim();
    const sort = findFilter(applied, 'sort');
    const orderKeys = ['relevance', 'latestUploadedChapter', 'followedCount', 'rating', 'title'] as const;
    const order = orderKeys[sort?.state?.index ?? 0] ?? (query.trim() ? 'relevance' : 'followedCount');
    extra[`order[${order}]`] = sort?.state?.ascending ? 'asc' : 'desc';
    const status = findFilter(applied, 'select', this.lang === 'es' ? 'Estado' : 'Status');
    const statuses = ['', 'ongoing', 'completed', 'hiatus', 'cancelled'];
    if (status && statuses[status.state]) extra['status[]'] = statuses[status.state];
    const demo = findFilter(applied, 'select', this.lang === 'es' ? 'Demografía' : 'Demographic');
    const demos = ['', 'shounen', 'shoujo', 'seinen', 'josei'];
    if (demo && demos[demo.state]) extra['publicationDemographic[]'] = demos[demo.state];
    const rating = findFilter(applied, 'select', this.lang === 'es' ? 'Clasificación' : 'Content rating');
    if (rating?.state === 1) extra['contentRating[]'] = ['safe'];
    if (rating?.state === 2) extra['contentRating[]'] = ['suggestive'];
    if (rating?.state === 3) extra['contentRating[]'] = ['erotica'];
    if (rating?.state === 4) extra['contentRating[]'] = ['pornographic'];
    const year = findFilter(applied, 'text')?.state.trim() ?? '';
    if (/^\d{4}$/.test(year)) extra.year = year;
    const genres = triStateByName(applied, this.lang === 'es' ? 'Géneros' : 'Genres');
    const idOf = (name: string) => MD_GENRES.find(([en, es]) => en === name || es === name)?.[2];
    const included = genres.include.map(idOf).filter((id): id is string => Boolean(id));
    const excluded = genres.exclude.map(idOf).filter((id): id is string => Boolean(id));
    if (included.length) extra['includedTags[]'] = included;
    if (excluded.length) extra['excludedTags[]'] = excluded;
    return this.fetchMangaList(page, extra);
  }

  /** Mihon: mangaDetailsRequest + mangaDetailsParse. */
  async getDetails(mediaUrl: string): Promise<MediaItem> {
    const id = this.extractUuid(mediaUrl);
    const query = this.buildQuery({ 'includes[]': ['cover_art', 'author', 'artist'] });
    const json = await this.fetchJson<MdEntity<MdManga>>(`${this.apiUrl}/manga/${id}?${query}`);
    return this.mangaToItem(json.data);
  }

  /**
   * Mihon: chapterListRequest + chapterListParse.
   * The feed is paginated (500 max) so we loop until `offset >= total`.
   * Chapters hosted on external sites (`externalUrl`, e.g. MangaPlus/Webnovel)
   * or flagged `isUnavailable` have no pages on MangaDex, so we skip them.
   * NOTE: some very popular licensed titles (e.g. Solo Leveling in English)
   * ONLY have external chapters → their chapter list is legitimately empty.
   */
  async getChaptersOrEpisodes(mediaUrl: string): Promise<ChapterOrEpisode[]> {
    const mangaId = this.extractUuid(mediaUrl);
    const mediaAbs = `${this.baseUrl}/title/${mangaId}`;
    const chapters: ChapterOrEpisode[] = [];

    for (let i = 0, offset = 0; i < MAX_FEED_REQUESTS; i++) {
      const query = this.buildQuery({
        limit: FEED_LIMIT,
        offset,
        'translatedLanguage[]': this.mdLanguages,
        'contentRating[]': ['safe', 'suggestive', 'erotica', 'pornographic'], // rating is per-manga; don't hide chapters
        'includes[]': ['scanlation_group'],
        'order[volume]': 'desc',
        'order[chapter]': 'desc',
        includeFuturePublishAt: 0,
        includeEmptyPages: 0,
        includeExternalUrl: 0,
      });
      const json = await this.fetchJson<MdCollection<MdChapter>>(`${this.apiUrl}/manga/${mangaId}/feed?${query}`);

      for (const ch of json.data) {
        const a = ch.attributes;
        if (a.externalUrl || a.isUnavailable || a.pages === 0) continue;
        const url = `${this.baseUrl}/chapter/${ch.id}`;
        const prefix = [a.volume ? `Vol.${a.volume}` : '', a.chapter ? `Ch.${a.chapter}` : 'Oneshot']
          .filter(Boolean)
          .join(' ');
        const groups = ch.relationships
          .filter((r) => r.type === 'scanlation_group' && r.attributes?.name)
          .map((r) => r.attributes!.name!);
        chapters.push({
          id: this.makeMediaId(url),
          sourceId: this.id,
          mediaUrl: mediaAbs,
          url,
          name: a.title ? `${prefix} - ${cleanText(a.title)}` : prefix,
          number: a.chapter ? parseChapterNumber(a.chapter) : -1,
          dateUpload: Date.parse(a.readableAt || a.publishAt) || undefined,
          scanlator: groups.join(' & ') || undefined,
          lang: a.translatedLanguage,
        });
      }

      offset += json.data.length;
      if (json.data.length === 0 || offset >= json.total) break;
    }
    return chapters;
  }

  /**
   * Mihon: pageListRequest + pageListParse.
   * `/at-home/server/{id}` returns a (temporary) MD@Home node plus the file
   * names. Full quality: `{baseUrl}/data/{hash}/{file}`;
   * data-saver: `{baseUrl}/data-saver/{hash}/{file}`.
   */
  async getPageList(chapterUrl: string): Promise<MangaPageImage[]> {
    const chapterId = this.extractUuid(chapterUrl);
    const json = await this.fetchJson<MdAtHome>(`${this.apiUrl}/at-home/server/${chapterId}`);
    const { hash, data } = json.chapter;
    return data.map((file, index) => ({
      index,
      imageUrl: `${json.baseUrl}/data/${hash}/${file}`,
      headers: this.imageHeaders,
    }));
  }
}
