/**
 * Kaniyomi Extension SDK — public entry point.
 *
 * ES: Este archivo re-exporta todo `base.ts` (las clases base que imitan
 *     `HttpSource` de Mihon y `AnimeHttpSource` de Aniyomi) y añade utilidades
 *     que casi todas las extensiones necesitan: parsear números de capítulo,
 *     normalizar estados, limpiar texto HTML, parsear fechas y generar una
 *     plantilla de extensión nueva.
 *
 * EN: Re-exports everything from `base.ts` (the base classes mirroring Mihon's
 *     `HttpSource` and Aniyomi's `AnimeHttpSource`) plus helpers that nearly
 *     every extension needs.
 *
 * Import from extensions like:
 *   import { KaniyomiMangaSource, parseChapterNumber } from '../../packages/extension-sdk';
 */
import type { MediaStatus, MediaType } from '../../shared/types';

// Explicit named re-exports keep CommonJS/ESM interop happy (Node's CJS lexer
// can't see names behind `export *` once a bundler turns it into `__reExport`).
export {
  DEFAULT_USER_AGENT,
  KaniyomiAnimeSource,
  KaniyomiBaseSource,
  KaniyomiMangaSource,
  isAnimeSource,
  isMangaSource,
} from './base';
export type { AnyKaniyomiSource, CheerioAPI, HttpRequestOptions } from './base';
// …and `export *` so anything added to base.ts later is re-exported automatically.
export * from './base';
export * from './filters';

// ─────────────────────────────────────────────────────────────────────────────
// parseChapterNumber
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Extracts the chapter/episode number from a free-form title.
 * Equivalent to Mihon's `ChapterRecognition.parseChapterNumber`, simplified.
 *
 *   parseChapterNumber('Chapter 12.5: The Return')   → 12.5
 *   parseChapterNumber('Capítulo 103 - Final')        → 103
 *   parseChapterNumber('Vol.3 Ch.27')                 → 27
 *   parseChapterNumber('Episodio 7')                  → 7
 *   parseChapterNumber('Oneshot')                     → -1
 *
 * Returns `-1` when no number can be found (same convention as Mihon).
 */
export function parseChapterNumber(input: string | number | null | undefined): number {
  if (typeof input === 'number') return Number.isFinite(input) ? input : -1;
  if (!input) return -1;
  const text = String(input).toLowerCase().replace(/,/g, '.');

  // 1) Keyword followed by a number (EN + ES + common abbreviations).
  const keyword =
    /(?:chapter|chap|ch|capitulo|capítulo|cap|episode|episodio|ep|#)\s*\.?\s*(\d+(?:\.\d+)?)/i.exec(text);
  if (keyword) return Number.parseFloat(keyword[1]);

  // 2) Strip volume / season markers so "Vol. 3 - 27" picks 27, not 3.
  const withoutVolume = text.replace(/(?:vol(?:ume|umen)?|tomo|season|temporada|s)\s*\.?\s*\d+(?:\.\d+)?/g, ' ');

  // 3) First standalone number left.
  const any = /(\d+(?:\.\d+)?)/.exec(withoutVolume);
  if (any) return Number.parseFloat(any[1]);

  return -1;
}

// ─────────────────────────────────────────────────────────────────────────────
// normalizeStatus
// ─────────────────────────────────────────────────────────────────────────────

const STATUS_PATTERNS: Array<[MediaStatus, RegExp]> = [
  // Order matters: "completed" must not match the "ongoing" bucket, etc.
  ['CANCELLED', /cancel|abandon|dropped|descontinuad|discontinu/],
  ['HIATUS', /hiatus|paus|on hold|en espera|suspend/],
  ['LICENSED', /licen/],
  ['COMPLETED', /complet|finished|finaliz|terminad|concluid|ended|^end$|finished airing/],
  ['ONGOING', /ongoing|publishing|en curso|en emisi|emisi[oó]n|public[aá]ndose|activo|airing|releasing|updating|en progreso|serializ/],
];

/**
 * Maps any site-specific status string (EN or ES) to Kaniyomi's `MediaStatus`.
 * Mirrors Mihon's `SManga.ONGOING / COMPLETED / ...` integer constants.
 *
 *   normalizeStatus('Publicándose') → 'ONGOING'
 *   normalizeStatus('Finalizado')   → 'COMPLETED'
 *   normalizeStatus('hiatus')       → 'HIATUS'
 */
export function normalizeStatus(raw: string | null | undefined): MediaStatus {
  if (!raw) return 'UNKNOWN';
  const value = raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '') // remove accents: "publicándose" → "publicandose"
    .trim();
  for (const [status, re] of STATUS_PATTERNS) {
    if (re.test(value)) return status;
  }
  return 'UNKNOWN';
}

// ─────────────────────────────────────────────────────────────────────────────
// cleanText
// ─────────────────────────────────────────────────────────────────────────────

const HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  rsquo: '’',
  lsquo: '‘',
  rdquo: '”',
  ldquo: '“',
};

/** Decodes the most common named + numeric HTML entities. */
export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (match, code: string) => {
    if (code[0] === '#') {
      const n = code[1].toLowerCase() === 'x' ? Number.parseInt(code.slice(2), 16) : Number.parseInt(code.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : match;
    }
    return HTML_ENTITIES[code.toLowerCase()] ?? match;
  });
}

/**
 * Normalises descriptions / titles scraped from HTML or JSON:
 *  - converts `<br>` and `</p>` to line breaks and strips any other tag,
 *  - decodes HTML entities,
 *  - collapses runs of spaces/tabs, trims each line,
 *  - keeps at most one empty line between paragraphs.
 */
export function cleanText(input: string | null | undefined): string {
  if (!input) return '';
  let text = String(input)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');
  text = decodeHtmlEntities(text)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t ]+/g, ' ')
    .split('\n')
    .map((line) => line.trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n');
  return text.trim();
}

// ─────────────────────────────────────────────────────────────────────────────
// parseDate
// ─────────────────────────────────────────────────────────────────────────────

const RELATIVE_UNITS: Array<[RegExp, number]> = [
  [/^(?:second|segundo|sec|seg)s?$/, 1000],
  [/^(?:minute|minuto|min)s?$/, 60_000],
  [/^(?:hour|hora|hr|h)s?$/, 3_600_000],
  [/^(?:day|d[ií]a)s?$/, 86_400_000],
  [/^(?:week|semana)s?$/, 604_800_000],
  [/^(?:month|mes|meses)s?$/, 2_592_000_000],
  [/^(?:year|a[ñn]o)s?$/, 31_536_000_000],
];

/**
 * Parses absolute ("May-26-2019", "2024-01-31T10:00:00Z") or relative
 * ("3 days ago", "hace 2 horas", "yesterday", "ayer") dates to epoch millis.
 * Returns `undefined` when the string can't be understood.
 */
export function parseDate(input: string | number | null | undefined, now: number = Date.now()): number | undefined {
  if (input === null || input === undefined || input === '') return undefined;
  if (typeof input === 'number') {
    // Heuristic: seconds vs milliseconds.
    return input < 10_000_000_000 ? input * 1000 : input;
  }
  const text = input.trim().toLowerCase();
  if (/^(?:today|hoy|just now|ahora)$/.test(text)) return now;
  if (/^(?:yesterday|ayer)$/.test(text)) return now - 86_400_000;

  const rel = /(\d+|an?|un[ao]?)\s+([a-zñí]+)/.exec(text.replace(/^hace\s+/, ''));
  if (rel && (/ago$/.test(text) || /^hace\s/.test(text))) {
    const amount = /^\d+$/.test(rel[1]) ? Number.parseInt(rel[1], 10) : 1;
    const unit = RELATIVE_UNITS.find(([re]) => re.test(rel[2]));
    if (unit) return now - amount * unit[1];
  }

  // "May-26-2019" → "May 26 2019" so Date.parse can read it.
  const parsed = Date.parse(input.replace(/^([A-Za-z]{3})-(\d{1,2})-(\d{4})$/, '$1 $2 $3'));
  return Number.isNaN(parsed) ? undefined : parsed;
}

// ─────────────────────────────────────────────────────────────────────────────
// withRetry
// ─────────────────────────────────────────────────────────────────────────────

export interface RetryOptions {
  /** Extra attempts after the first one. Default 2 (→ 3 tries total). */
  retries?: number;
  /** Base delay; grows linearly (delay × attempt). Default 400 ms. */
  delayMs?: number;
  /** Decide whether an error is worth retrying. Default: `isTransientNetworkError`. */
  shouldRetry?: (error: unknown) => boolean;
}

/**
 * True for low-level network failures (connection reset, DNS hiccup, timeout)
 * — NOT for HTTP 4xx/5xx thrown by `request()`, which retrying won't fix.
 */
export function isTransientNetworkError(error: unknown): boolean {
  const e = error as { name?: string; message?: string; cause?: { code?: string } } | undefined;
  if (!e) return false;
  if (e.name === 'AbortError') return true; // our own timeout
  const code = e.cause?.code ?? '';
  if (/ECONNRESET|ETIMEDOUT|EAI_AGAIN|ECONNREFUSED|EPIPE|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT/.test(code)) return true;
  return e.message === 'fetch failed';
}

/**
 * Retries an async operation on transient failures. Similar in spirit to adding
 * an OkHttp retry interceptor in a Mihon extension.
 *
 *   protected override request(url: string, opts?: HttpRequestOptions) {
 *     return withRetry(() => super.request(url, opts));
 *   }
 */
export async function withRetry<T>(fn: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const retries = options.retries ?? 2;
  const delayMs = options.delayMs ?? 400;
  const shouldRetry = options.shouldRetry ?? isTransientNetworkError;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= retries || !shouldRetry(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delayMs * (attempt + 1)));
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// createExtensionTemplate
// ─────────────────────────────────────────────────────────────────────────────

export interface ExtensionTemplateInput {
  /** Human readable name, e.g. "Mi Fuente". */
  name: string;
  /** Stable unique id, e.g. "mi-fuente-es". */
  id: string;
  type: MediaType;
  lang: 'es' | 'en' | 'all' | string;
  baseUrl: string;
  /** Optional class name. Derived from `name` when omitted. */
  className?: string;
  /** Import path to the SDK from the generated file. Default: '../../packages/extension-sdk'. */
  sdkImportPath?: string;
  /** Import path to shared types from the generated file. Default: '../../shared/types'. */
  typesImportPath?: string;
}

function toClassName(name: string, type: MediaType): string {
  const base = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-zA-Z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');
  const safe = /^[A-Za-z]/.test(base) ? base : `Source${base}`;
  return `${safe || 'My'}${type === 'manga' ? 'MangaSource' : 'AnimeSource'}`;
}

/**
 * Returns the TypeScript source code of a ready-to-edit extension.
 *
 * The generated class follows the same lifecycle as a Kotlin extension:
 *
 *   Mihon `HttpSource`                     →  Kaniyomi `KaniyomiMangaSource`
 *   popularMangaRequest + popularMangaParse →  getPopular(page)
 *   latestUpdatesRequest + ...Parse         →  getLatest(page)
 *   searchMangaRequest + searchMangaParse   →  search(query, page)
 *   mangaDetailsRequest + mangaDetailsParse →  getDetails(mediaUrl)
 *   chapterListRequest + chapterListParse   →  getChaptersOrEpisodes(mediaUrl)
 *   pageListRequest + pageListParse         →  getPageList(chapterUrl)
 *
 *   Aniyomi `AnimeHttpSource`               →  Kaniyomi `KaniyomiAnimeSource`
 *   episodeListParse                        →  getChaptersOrEpisodes(mediaUrl)
 *   videoListParse                          →  getVideoList(episodeUrl)
 */
export function createExtensionTemplate(input: ExtensionTemplateInput): string {
  const className = input.className ?? toClassName(input.name, input.type);
  const sdk = input.sdkImportPath ?? '../../packages/extension-sdk';
  const types = input.typesImportPath ?? '../../shared/types';
  const baseUrl = input.baseUrl.replace(/\/+$/, '');
  const isManga = input.type === 'manga';
  const es = input.lang === 'es';
  const q = (s: string) => JSON.stringify(s);

  const header = es
    ? `/**
 * ${input.name} — extensión de ${isManga ? 'manga' : 'anime'} para Kaniyomi.
 *
 * Equivale a una clase Kotlin que extiende \`${isManga ? 'HttpSource' : 'AnimeHttpSource'}\` en ${isManga ? 'Mihon' : 'Aniyomi'}.
 * Rellena los selectores CSS (TODO) mirando el HTML real del sitio con las
 * herramientas de desarrollador del navegador y prueba cada paso en Extension Studio.
 */`
    : `/**
 * ${input.name} — ${isManga ? 'manga' : 'anime'} extension for Kaniyomi.
 *
 * Equivalent to a Kotlin class extending \`${isManga ? 'HttpSource' : 'AnimeHttpSource'}\` in ${isManga ? 'Mihon' : 'Aniyomi'}.
 * Fill in the CSS selectors (TODO) by inspecting the real site HTML with your
 * browser dev tools, then test every step in the Extension Studio.
 */`;

  const finalMethod = isManga
    ? `  // Mihon: pageListRequest() + pageListParse()
  async getPageList(chapterUrl: string): Promise<MangaPageImage[]> {
    const $ = await this.fetchHtml(this.resolveUrl(chapterUrl));
    return $('TODO-reader img') // TODO
      .toArray()
      .map((el, index) => ({
        index,
        imageUrl: this.resolveUrl($(el).attr('data-src') ?? $(el).attr('src') ?? ''),
        headers: { Referer: \`\${this.baseUrl}/\` },
      }))
      .filter((p) => p.imageUrl);
  }`
    : `  // Aniyomi: videoListRequest() + videoListParse()
  async getVideoList(episodeUrl: string): Promise<VideoSource[]> {
    const $ = await this.fetchHtml(this.resolveUrl(episodeUrl));
    const videos: VideoSource[] = [];
    $('TODO-player source, TODO-player video').each((_, el) => { // TODO
      const url = $(el).attr('src');
      if (!url) return;
      const abs = this.resolveUrl(url);
      videos.push({
        url: abs,
        quality: $(el).attr('label') ?? 'default',
        isHls: abs.includes('.m3u8'),
        headers: { Referer: \`\${this.baseUrl}/\` },
      });
    });
    return videos;
  }`;

  const typeImports = isManga
    ? 'ChapterOrEpisode, MangaPageImage, MediaItem, MediaPage'
    : 'ChapterOrEpisode, MediaItem, MediaPage, VideoSource';
  const baseClass = isManga ? 'KaniyomiMangaSource' : 'KaniyomiAnimeSource';

  return `${header}
import {
  ${baseClass},
  cleanText,
  normalizeStatus,
  parseChapterNumber,
  parseDate,
  type CheerioAPI,
} from ${q(sdk)};
import type { ${typeImports} } from ${q(types)};

export class ${className} extends ${baseClass} {
  readonly id = ${q(input.id)};
  readonly name = ${q(input.name)};
  readonly lang = ${q(input.lang)};
  readonly version = '0.1.0';
  readonly baseUrl = ${q(baseUrl)};
  readonly description = ${q(es ? `Extensión ${input.name}` : `${input.name} extension`)};

  // ── Listings ────────────────────────────────────────────────────────────
  // Mihon: popularMangaRequest(page) + popularMangaParse(response)
  async getPopular(page = 1): Promise<MediaPage> {
    const $ = await this.fetchHtml(\`\${this.baseUrl}/TODO-popular?page=\${page}\`); // TODO
    return this.parseListing($);
  }

  // Mihon: latestUpdatesRequest(page) + latestUpdatesParse(response)
  async getLatest(page = 1): Promise<MediaPage> {
    const $ = await this.fetchHtml(\`\${this.baseUrl}/TODO-latest?page=\${page}\`); // TODO
    return this.parseListing($);
  }

  // Mihon: searchMangaRequest(page, query, filters) + searchMangaParse(response)
  async search(query: string, page = 1): Promise<MediaPage> {
    const url = \`\${this.baseUrl}/TODO-search?q=\${encodeURIComponent(query)}&page=\${page}\`; // TODO
    return this.parseListing(await this.fetchHtml(url));
  }

  /** Shared parser for popular / latest / search (Mihon: *FromElement + *Selector). */
  protected parseListing($: CheerioAPI): MediaPage {
    const items: MediaItem[] = $('TODO-card') // TODO: one element per series
      .toArray()
      .map((el) => {
        const card = $(el);
        const url = this.resolveUrl(card.find('a').attr('href') ?? '');
        return {
          id: this.makeMediaId(url),
          sourceId: this.id,
          type: this.type,
          url,
          title: cleanText(card.find('TODO-title').text()), // TODO
          thumbnailUrl: this.resolveUrl(card.find('img').attr('data-src') ?? card.find('img').attr('src') ?? ''),
          lang: this.lang,
        };
      })
      .filter((item) => item.url && item.title);
    const hasNextPage = $('TODO-next-page').length > 0; // TODO
    return { items, hasNextPage };
  }

  // ── Details ─────────────────────────────────────────────────────────────
  // Mihon: mangaDetailsRequest(manga) + mangaDetailsParse(response)
  async getDetails(mediaUrl: string): Promise<MediaItem> {
    const url = this.resolveUrl(mediaUrl);
    const $ = await this.fetchHtml(url);
    return {
      id: this.makeMediaId(url),
      sourceId: this.id,
      type: this.type,
      url,
      title: cleanText($('h1').first().text()),
      thumbnailUrl: this.resolveUrl($('TODO-cover img').attr('src') ?? ''), // TODO
      description: cleanText($('TODO-description').html()), // TODO
      genres: $('TODO-genres a').toArray().map((g) => cleanText($(g).text())), // TODO
      status: normalizeStatus($('TODO-status').text()), // TODO
      lang: this.lang,
    };
  }

  // ── ${isManga ? 'Chapters' : 'Episodes'} ─────────────────────────────────────────────────────────
  // ${isManga ? 'Mihon: chapterListRequest(manga) + chapterListParse(response)' : 'Aniyomi: episodeListRequest(anime) + episodeListParse(response)'}
  async getChaptersOrEpisodes(mediaUrl: string): Promise<ChapterOrEpisode[]> {
    const mediaAbs = this.resolveUrl(mediaUrl);
    const $ = await this.fetchHtml(mediaAbs);
    return $('TODO-${isManga ? 'chapter' : 'episode'}-list a') // TODO
      .toArray()
      .map((el) => {
        const url = this.resolveUrl($(el).attr('href') ?? '');
        const name = cleanText($(el).text());
        return {
          id: this.makeMediaId(url),
          sourceId: this.id,
          mediaUrl: mediaAbs,
          url,
          name,
          number: parseChapterNumber(name),
          dateUpload: parseDate($(el).find('TODO-date').text()),
          lang: this.lang,
        };
      })
      .filter((c) => c.url);
  }

${finalMethod}
}

export default ${className};
`;
}
