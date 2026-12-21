import { Filter, KaniyomiMangaSource, cleanText, findFilter, mergeFilterList, parseChapterNumber, parseDate, type CheerioAPI } from '../../packages/extension-sdk';
import { delay } from '../../packages/extension-sdk/base';
import type { ChapterOrEpisode, MangaPageImage, MediaItem, MediaPage, SourceFilterList } from '../../shared/types';

const WEBTOON_GENRES = ['drama', 'fantasy', 'comedy', 'action', 'slice_of_life', 'romance', 'super_hero', 'sci_fi', 'thriller', 'horror'];

const PAGE_SIZE = 30;
/** 10 episodes each, far more than the longest series. Only stops a pagination that never ends. */
const MAX_EPISODE_PAGES = 300;
const PAGE_DELAY_MS = 150;

export class WebtoonEnSource extends KaniyomiMangaSource {
  readonly id = 'webtoon-en';
  readonly name = 'WEBTOON';
  readonly lang = 'en';
  readonly version = '1.0.0';
  readonly baseUrl = 'https://www.webtoons.com';
  readonly description = 'English WEBTOON Originals and CANVAS series';

  private listing($: CheerioAPI, selector: string, page: number): MediaPage {
    const items = new Map<string, MediaItem>();
    $(selector).each((_, element) => {
      const card = $(element);
      const url = this.resolveUrl(card.attr('href') ?? '');
      const title = cleanText(card.find('.title').text());
      if (!url || !title || items.has(url)) return;
      items.set(url, {
        id: this.makeMediaId(url), sourceId: this.id, type: this.type, lang: this.lang, url, title,
        thumbnailUrl: this.resolveUrl(card.find('img').first().attr('src') ?? '') || undefined,
        author: cleanText(card.find('.author').text()) || undefined,
        headers: this.defaultHeaders,
      });
    });
    const start = (Math.max(page, 1) - 1) * PAGE_SIZE;
    return { items: [...items.values()].slice(start, start + PAGE_SIZE), hasNextPage: start + PAGE_SIZE < items.size };
  }

  async getPopular(page = 1): Promise<MediaPage> {
    return this.listing(await this.fetchHtml(`${this.baseUrl}/en/ranking/popular`), 'a._ranking_title_a', page);
  }

  async getLatest(page = 1): Promise<MediaPage> {
    return this.listing(await this.fetchHtml(`${this.baseUrl}/en/dailySchedule`), 'a._originals_title_a', page);
  }

  getFilterList(): SourceFilterList {
    return [Filter.Select('Genre', ['Any', 'Drama', 'Fantasy', 'Comedy', 'Action', 'Slice of life', 'Romance', 'Superhero', 'Sci-fi', 'Thriller', 'Horror'])];
  }

  async search(query: string, page = 1, filters?: SourceFilterList): Promise<MediaPage> {
    const genre = WEBTOON_GENRES[(findFilter(mergeFilterList(this.getFilterList(), filters), 'select', 'Genre')?.state ?? 1) - 1];
    if (!query.trim() && genre) {
      return this.listing(await this.fetchHtml(`${this.baseUrl}/en/genres/${genre}`), 'a._card_item, a.genre_title_a, a', page);
    }
    if (!query.trim()) return this.getPopular(page);
    const url = `${this.baseUrl}/en/search?keyword=${encodeURIComponent(query.trim())}`;
    return this.listing(await this.fetchHtml(url), 'a._card_item', page);
  }

  async getDetails(mediaUrl: string): Promise<MediaItem> {
    const $ = await this.fetchHtml(this.resolveUrl(mediaUrl));
    const meta = (property: string) => $(`meta[property="${property}"]`).first().attr('content');
    const url = this.resolveUrl(meta('og:url') || mediaUrl);
    const title = cleanText(meta('og:title') || $('.detail_header h1').text());
    if (!title) throw new Error('WEBTOON did not return a series title');
    const genre = cleanText($('.detail_header .genre').text());
    return {
      id: this.makeMediaId(url), sourceId: this.id, type: this.type, lang: this.lang, url, title,
      thumbnailUrl: this.resolveUrl(meta('og:image') ?? '') || undefined,
      author: cleanText(meta('com-linewebtoon:webtoon:author')) || undefined,
      description: cleanText(meta('og:description')) || undefined,
      genres: genre ? [genre] : undefined,
      headers: this.defaultHeaders,
    };
  }

  async getChaptersOrEpisodes(mediaUrl: string): Promise<ChapterOrEpisode[]> {
    const canonical = new URL(mediaUrl, this.baseUrl);
    canonical.searchParams.delete('page');
    canonical.searchParams.delete('sort');
    const chapters = new Map<string, ChapterOrEpisode>();
    const url = new URL(canonical);

    for (let page = 1; ; page++) {
      if (page > 1) url.searchParams.set('page', String(page));
      const $ = await this.fetchHtml(url.href);
      const countBefore = chapters.size;
      $('a.detail_list_link[href*="episode_no="]').each((_, element) => {
        const row = $(element);
        const chapterUrl = this.resolveUrl(row.attr('href') ?? '');
        if (!chapterUrl || chapters.has(chapterUrl)) return;
        const name = cleanText(row.find('.subj').text());
        chapters.set(chapterUrl, {
          id: this.makeMediaId(chapterUrl), sourceId: this.id, mediaUrl: canonical.href,
          url: chapterUrl, name, number: parseChapterNumber(row.find('.tx').text().trim() || name),
          dateUpload: parseDate(row.find('.date').text().trim()), lang: this.lang,
        });
      });
      const hasNext = $('.paginate a.pg_next, .paginate a.pg_page')
        .toArray().some((el) => Number(new URL($(el).attr('href') || '#', url).searchParams.get('page')) > page);
      if (!hasNext || chapters.size === countBefore) break;
      if (page === MAX_EPISODE_PAGES) {
        console.warn(`WEBTOON: stopped after ${page} pages of ${canonical.href}`);
        break;
      }
      await delay(PAGE_DELAY_MS);
    }
    return [...chapters.values()];
  }

  async getPageList(chapterUrl: string): Promise<MangaPageImage[]> {
    const url = this.resolveUrl(chapterUrl);
    const $ = await this.fetchHtml(url);
    const headers = { ...this.defaultHeaders, Referer: url };
    return $('#_imageList img[data-url]').toArray()
      .map((element) => this.resolveUrl($(element).attr('data-url') ?? ''))
      .filter(Boolean)
      .map((imageUrl, index) => ({ index, imageUrl, headers }));
  }
}

export default WebtoonEnSource;
