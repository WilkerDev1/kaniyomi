import * as cheerio from 'cheerio';
import type {
  ChapterOrEpisode,
  ExtensionMeta,
  LangCode,
  MangaPageImage,
  MediaItem,
  MediaPage,
  MediaType,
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
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
      }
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
  abstract search(query: string, page?: number): Promise<MediaPage>;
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
