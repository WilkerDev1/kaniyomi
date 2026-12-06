import { DEFAULT_USER_AGENT, KaniyomiMangaSource, cleanText, parseChapterNumber, parseDate } from '../../packages/extension-sdk';
import type { ChapterOrEpisode, MangaPageImage, MediaItem, MediaPage } from '../../shared/types';
import { MangaPlusMessage } from './mangaplus-protobuf';

const API_URL = 'https://jumpg-webapi.tokyo-cdn.com/api';
const SESSION_KEY = 'kaniyomi:mangaplus-session';
const PAGE_SIZE = 30;
const CACHE_TTL_MS = 5 * 60 * 1000;
let sessionToken: string | undefined;

function anonymousSession(): string {
  if (sessionToken) return sessionToken;
  try {
    if (globalThis.document) sessionToken = globalThis.localStorage?.getItem(SESSION_KEY) || undefined;
  } catch {
    // Storage can be unavailable in the extension host or in private WebViews.
  }
  if (!sessionToken) {
    sessionToken = globalThis.crypto.randomUUID();
    try {
      if (globalThis.document) globalThis.localStorage?.setItem(SESSION_KEY, sessionToken);
    } catch {
      // Reuse the in-memory session for this process.
    }
  }
  return sessionToken;
}

function searchKey(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

function paginate(items: MediaItem[], page: number): MediaPage {
  const start = (Math.max(1, page) - 1) * PAGE_SIZE;
  return { items: items.slice(start, start + PAGE_SIZE), hasNextPage: start + PAGE_SIZE < items.length };
}

export abstract class MangaPlusBaseSource extends KaniyomiMangaSource {
  abstract readonly lang: 'es' | 'en';
  readonly version = '1.0.0';
  readonly baseUrl = 'https://mangaplus.shueisha.co.jp';
  readonly description = 'MANGA Plus by SHUEISHA';
  private homeCache?: { expiresAt: number; loading: Promise<MangaPlusMessage> };
  private catalogCache?: { expiresAt: number; loading: Promise<MediaItem[]> };

  private get apiLanguage(): 'esp' | 'eng' {
    return this.lang === 'es' ? 'esp' : 'eng';
  }

  private async fetchView(endpoint: string, viewField: number, params: Record<string, string> = {}): Promise<MangaPlusMessage> {
    // The current official web client requests protobuf and uses an anonymous session.
    const query = new URLSearchParams({ avif_enable: 'no', ...params });
    const response = await this.request(`${API_URL}/${endpoint}?${query}`, {
      headers: {
        Accept: 'application/x-protobuf',
        Origin: this.baseUrl,
        'Session-Token': anonymousSession(),
      },
    });
    const message = new MangaPlusMessage(new Uint8Array(await response.arrayBuffer()));
    const error = message.message(2);
    if (error) {
      const popup = error.message(this.lang === 'es' ? 3 : 2) ?? error.message(2);
      throw new Error(popup?.text(1) || 'MANGA Plus could not serve this request');
    }
    const view = message.message(1)?.message(viewField);
    if (!view) throw new Error(`MANGA Plus returned an incomplete response for ${endpoint}`);
    return view;
  }

  private home(): Promise<MangaPlusMessage> {
    if (this.homeCache && this.homeCache.expiresAt > Date.now()) return this.homeCache.loading;
    const loading = this.fetchView('web/web_homeV4', 38, { lang: this.apiLanguage, clang: this.apiLanguage })
      .catch((error: unknown) => {
        if (this.homeCache?.loading === loading) this.homeCache = undefined;
        throw error;
      });
    this.homeCache = { expiresAt: Date.now() + CACHE_TTL_MS, loading };
    return loading;
  }

  private toMedia(title: MangaPlusMessage): MediaItem {
    const url = this.resolveUrl(`/titles/${title.number(1)}`);
    return {
      id: this.makeMediaId(url),
      sourceId: this.id,
      type: this.type,
      url,
      title: cleanText(title.text(2)),
      author: cleanText(title.text(3)) || undefined,
      thumbnailUrl: title.text(4) || title.text(5) || undefined,
      lang: this.lang,
    };
  }

  private localizedTitles(titles: MangaPlusMessage[]): MediaItem[] {
    const language = this.lang === 'es' ? 1 : 0;
    const items = new Map<number, MediaItem>();
    for (const title of titles) {
      const id = title.number(1);
      if (id && !items.has(id) && title.number(7) === language) items.set(id, this.toMedia(title));
    }
    return [...items.values()];
  }

  async getPopular(page = 1): Promise<MediaPage> {
    const home = await this.home();
    return paginate(this.localizedTitles(home.messages(3).flatMap((group) => group.messages(2))), page);
  }

  async getLatest(page = 1): Promise<MediaPage> {
    const home = await this.home();
    const titles = home.messages(2).flatMap((day) => day.messages(2))
      .flatMap((group) => group.messages(3)).flatMap((release) => release.messages(1));
    return paginate(this.localizedTitles(titles), page);
  }

  private catalog(): Promise<MediaItem[]> {
    if (this.catalogCache && this.catalogCache.expiresAt > Date.now()) return this.catalogCache.loading;
    const loading = this.fetchView('title_list/allV2', 25)
      .then((view) => this.localizedTitles(view.messages(1).flatMap((group) => group.messages(2))))
      .catch((error: unknown) => {
        if (this.catalogCache?.loading === loading) this.catalogCache = undefined;
        throw error;
      });
    this.catalogCache = { expiresAt: Date.now() + CACHE_TTL_MS, loading };
    return loading;
  }

  async search(query: string, page = 1): Promise<MediaPage> {
    const keyword = searchKey(query.trim());
    const results = (await this.catalog()).filter(({ title, author }) =>
      searchKey(title).includes(keyword) || searchKey(author ?? '').includes(keyword),
    );
    return paginate(results, page);
  }

  private resourceId(url: string, resource: 'titles' | 'viewer'): string {
    const path = new URL(url, this.baseUrl).pathname;
    const id = new RegExp(`^/${resource}/(\\d+)/?$`).exec(path)?.[1];
    if (!id) throw new Error(`Invalid MANGA Plus ${resource} URL`);
    return id;
  }

  private details(url: string): Promise<MangaPlusMessage> {
    return this.fetchView('title_detailV4', 8, {
      title_id: this.resourceId(url, 'titles'),
      clang: this.apiLanguage,
    });
  }

  async getDetails(mediaUrl: string): Promise<MediaItem> {
    const detail = await this.details(mediaUrl);
    const title = detail.message(1);
    if (!title) throw new Error('MANGA Plus did not return a title');
    const item = this.toMedia(title);
    return {
      ...item,
      thumbnailUrl: detail.text(2) || item.thumbnailUrl,
      description: cleanText(detail.text(3)) || undefined,
      genres: detail.messages(31).map((tag) => cleanText(tag.text(1))).filter(Boolean),
      status: detail.number(6) ? 'ONGOING' : 'UNKNOWN',
    };
  }

  async getChaptersOrEpisodes(mediaUrl: string): Promise<ChapterOrEpisode[]> {
    const detail = await this.details(mediaUrl);
    const groups = detail.messages(28).flatMap((group) => [2, 3, 4].flatMap((field) => group.messages(field)));
    const content = detail.messages(47).flatMap((entry) => entry.messages(1));
    const chapters = [
      ...detail.messages(9), ...detail.messages(10), ...groups, ...detail.messages(38), ...content,
    ];
    const seen = new Set<number>();
    const canonicalUrl = this.resolveUrl(`/titles/${this.resourceId(mediaUrl, 'titles')}`);
    return chapters.flatMap((chapter): ChapterOrEpisode[] => {
      const id = chapter.number(2);
      // ChapterType.FREE is readable on the web without a subscription or the mobile app.
      if (!id || seen.has(id) || chapter.number(16) !== 0) return [];
      seen.add(id);
      const url = this.resolveUrl(`/viewer/${id}`);
      const name = cleanText(chapter.text(3));
      const subtitle = cleanText(chapter.text(4));
      return [{
        id: this.makeMediaId(url),
        sourceId: this.id,
        mediaUrl: canonicalUrl,
        url,
        name: [name, subtitle].filter(Boolean).join(' · '),
        number: parseChapterNumber(name),
        dateUpload: parseDate(chapter.number(6) || undefined),
        lang: this.lang,
      }];
    }).sort((a, b) => b.number - a.number || (b.dateUpload ?? 0) - (a.dateUpload ?? 0));
  }

  async getPageList(chapterUrl: string): Promise<MangaPageImage[]> {
    const view = await this.fetchView('manga_viewer_v3', 10, {
      chapter_id: this.resourceId(chapterUrl, 'viewer'),
      split: 'no',
      img_quality: 'high',
      clang: this.apiLanguage,
    });
    const viewerToken = view.text(19);
    const pages: MangaPageImage[] = [];
    for (const page of view.messages(1)) {
      const image = page.message(1);
      const imageUrl = image?.text(1);
      if (!imageUrl) continue;
      const headers: Record<string, string> = {
        'User-Agent': DEFAULT_USER_AGENT,
        Referer: `${this.baseUrl}/`,
        Origin: this.baseUrl,
      };
      if (viewerToken) headers['Plus-Vw-Token'] = viewerToken;
      const key = image?.text(5);
      if (key && /^(?:[\da-f]{2})+$/i.test(key)) headers['X-Kaniyomi-Xor-Key'] = key;
      pages.push({ index: pages.length, imageUrl, headers });
    }
    return pages;
  }
}
