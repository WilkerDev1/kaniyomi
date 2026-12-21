import * as cheerio from 'cheerio';
import type {
  ChapterOrEpisode,
  CooldownReason,
  ExtensionMeta,
  LangCode,
  MangaPageImage,
  MediaItem,
  MediaPage,
  MediaType,
  SourceFilterList,
  VideoSource,
} from '../../shared/types';

export type CheerioAPI = ReturnType<typeof cheerio.load>;

export interface HttpRequestOptions {
  method?: 'GET' | 'POST' | 'HEAD';
  headers?: Record<string, string>;
  body?: string | URLSearchParams;
  timeoutMs?: number;
}

export const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

/** `Retry-After` (seconds or an HTTP date) in milliseconds. Here because the SDK is also used on its own. */
function parseRetryAfter(value: string | null): number | undefined {
  const text = value?.trim() ?? '';
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  // `Date.parse` also accepts things like "-5", so ask for the weekday every HTTP date starts with.
  if (!/^(?:mon|tue|wed|thu|fri|sat|sun)/i.test(text)) return undefined;
  const at = Date.parse(/(?:GMT|UTC)$/i.test(text) ? text : `${text} GMT`);
  return Number.isNaN(at) ? undefined : Math.max(at - Date.now(), 0);
}

/** An HTTP error answer, with what it says about when to come back. */
export class KaniyomiHttpError extends Error {
  readonly name = 'KaniyomiHttpError';
  /** Pause asked for with `Retry-After`. */
  readonly retryAfterMs?: number;
  /** Cloudflare asked for a browser check, which extensions must not try to pass. */
  readonly cfMitigated: boolean;
  /** Set when Kaniyomi paused the site: requests to it fail until then. */
  readonly cooldown?: { until: number; reason: CooldownReason };

  constructor(message: string, readonly status: number, readonly url: string, headers: Headers) {
    super(message);
    this.retryAfterMs = parseRetryAfter(headers.get('retry-after'));
    this.cfMitigated = /challenge/i.test(headers.get('cf-mitigated') ?? '');
    const [until, reason] = headers.get('x-kaniyomi-cooldown')?.split(';') ?? [];
    if (Number(until) && reason) this.cooldown = { until: Number(until), reason: reason as CooldownReason };
  }

  static async from(res: Response, url: string): Promise<KaniyomiHttpError> {
    let message = `HTTP ${res.status} ${res.statusText} for ${url}`;
    // The Android proxy explains a pause in the body, already in the form the interface reads.
    if (res.headers.has('x-kaniyomi-cooldown')) {
      const body = await res.text().catch(() => '');
      if (body.startsWith('[cooldown ')) message = body;
    } else {
      void res.body?.cancel().catch(() => {});
    }
    return new KaniyomiHttpError(message, res.status, url, res.headers);
  }
}

/** For the pauses between the requests of one operation. */
export const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** `Promise.all(items.map(fn))` with at most `limit` running at once. Keeps the order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await fn(items[index], index);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

export abstract class KaniyomiBaseSource {
  abstract readonly id: string;
  abstract readonly name: string;
  abstract readonly type: MediaType;
  abstract readonly lang: LangCode;
  abstract readonly version: string;
  abstract readonly baseUrl: string;
  readonly description: string = '';
  readonly iconUrl?: string;
  readonly supportsLatest: boolean = true;
  readonly nsfw: boolean = false;

  get defaultHeaders(): Record<string, string> {
    return {
      'User-Agent': DEFAULT_USER_AGENT,
      Referer: `${this.baseUrl}/`,
      Accept: '*/*',
    };
  }

  protected resolveUrl(rawUrl: string, base: string = this.baseUrl): string {
    if (!rawUrl) return '';
    try {
      return new URL(rawUrl, base).toString();
    } catch {
      return rawUrl;
    }
  }

  protected makeMediaId(url: string): string {
    return `${this.id}::${url}`;
  }

  protected async request(url: string, options: HttpRequestOptions = {}): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), options.timeoutMs ?? 20000);
    try {
      const headers = {
        ...this.defaultHeaders,
        ...(options.headers ?? {}),
      };
      const res = await fetch(url, {
        method: options.method ?? 'GET',
        headers,
        body: options.body,
        signal: controller.signal,
        redirect: 'follow',
      });
      if (!res.ok) throw await KaniyomiHttpError.from(res, url);
      return res;
    } finally {
      clearTimeout(timeout);
    }
  }

  protected async fetchText(url: string, options: HttpRequestOptions = {}): Promise<string> {
    const res = await this.request(url, options);
    return res.text();
  }

  protected async fetchJson<T>(url: string, options: HttpRequestOptions = {}): Promise<T> {
    const res = await this.request(url, {
      ...options,
      headers: {
        Accept: 'application/json',
        ...(options.headers ?? {}),
      },
    });
    return (await res.json()) as T;
  }

  protected async fetchHtml(url: string, options: HttpRequestOptions = {}): Promise<CheerioAPI> {
    const html = await this.fetchText(url, {
      ...options,
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        ...(options.headers ?? {}),
      },
    });
    return cheerio.load(html);
  }

  toMeta(extra: Partial<ExtensionMeta> = {}): ExtensionMeta {
    return {
      id: this.id,
      name: this.name,
      type: this.type,
      lang: this.lang,
      version: this.version,
      baseUrl: this.baseUrl,
      iconUrl: this.iconUrl,
      description: this.description,
      supportsLatest: this.supportsLatest,
      nsfw: this.nsfw,
      sourceOrigin: 'native',
      ...extra,
    };
  }

  abstract getPopular(page?: number): Promise<MediaPage>;
  abstract getLatest(page?: number): Promise<MediaPage>;
  abstract search(query: string, page?: number, filters?: SourceFilterList): Promise<MediaPage>;
  /** Mihon `getFilterList()`. Default: no structured filters. */
  getFilterList(): SourceFilterList | Promise<SourceFilterList> {
    return [];
  }
  abstract getDetails(mediaUrl: string): Promise<MediaItem>;
  abstract getChaptersOrEpisodes(mediaUrl: string): Promise<ChapterOrEpisode[]>;
}

/**
 * Mirrors Mihon's `HttpSource` / `ParsedHttpSource` contract for Manga extensions.
 */
export abstract class KaniyomiMangaSource extends KaniyomiBaseSource {
  readonly type: MediaType = 'manga';
  abstract getPageList(chapterUrl: string): Promise<MangaPageImage[]>;
}

/**
 * Mirrors Aniyomi's `AnimeHttpSource` contract for Anime extensions.
 */
export abstract class KaniyomiAnimeSource extends KaniyomiBaseSource {
  readonly type: MediaType = 'anime';
  abstract getVideoList(episodeUrl: string): Promise<VideoSource[]>;
}

export type AnyKaniyomiSource = KaniyomiMangaSource | KaniyomiAnimeSource;

export function isMangaSource(source: AnyKaniyomiSource): source is KaniyomiMangaSource {
  return source.type === 'manga';
}

export function isAnimeSource(source: AnyKaniyomiSource): source is KaniyomiAnimeSource {
  return source.type === 'anime';
}
