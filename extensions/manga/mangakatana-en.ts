/**
 * MangaKatana (English) — https://mangakatana.com
 *
 * EN: HTML scraping source (Mihon `ParsedHttpSource` style) with one twist:
 *     the chapter reader does NOT put images in <img> tags. Instead the page
 *     ships several JavaScript arrays, e.g.
 *
 *       var ytaw=['https://…/0.jpg'];                 ← decoy
 *       var thzq=['https://…/0.jpg','https://…/1.jpg', …];  ← real pages
 *       …  $(el).attr('data-src', thzq[i]) …
 *
 *     Mihon's MangaKatana extension finds the real array by reading which
 *     variable is passed to `data-src`, then extracts the URLs with a regex.
 *     We do exactly the same in `getPageList`.
 *
 * ES: Fuente de scraping HTML. Las imágenes del capítulo no están en <img>,
 *     sino en un array de JavaScript; averiguamos cuál es el bueno leyendo la
 *     variable que se usa en `data-src` (igual que la extensión de Mihon).
 *
 * Endpoints:
 *   /manga/page/{n}?filter=1&order=numc         → popular (most chapters ≈ long-running hits;
 *                                                  `filter=1` is required or `order` is ignored)
 *   /latest/page/{n}                             → latest updates
 *   /page/{n}?search={q}&search_by=book_name     → search (a single exact hit may redirect
 *                                                  straight to the manga page — handled)
 *   /manga/{slug}.{id}                           → details + chapter table
 *   /manga/{slug}.{id}/c{n}                      → reader
 */
import {
  KaniyomiMangaSource,
  cleanText,
  normalizeStatus,
  parseChapterNumber,
  parseDate,
  type CheerioAPI,
} from '../../packages/extension-sdk';
import * as cheerio from 'cheerio';
import type { ChapterOrEpisode, MangaPageImage, MediaItem, MediaPage, SourceFilterList } from '../../shared/types';
import { Filter, findFilter, mergeFilterList, triStateByName } from '../../packages/extension-sdk';

const KATANA_GENRES = ['Action', 'Adventure', 'Comedy', 'Drama', 'Fantasy', 'Horror', 'Mystery', 'Romance', 'Sci-Fi', 'Slice of Life', 'Sports', 'Thriller'];

export class MangaKatanaEnSource extends KaniyomiMangaSource {
  readonly id = 'mangakatana-en';
  readonly name = 'MangaKatana';
  readonly lang = 'en';
  readonly version = '1.0.0';
  readonly baseUrl = 'https://mangakatana.com';
  readonly description = 'Large English manga library. Reader images are extracted from an inline JS array.';

  private get imageHeaders(): Record<string, string> {
    return { Referer: `${this.baseUrl}/` };
  }

  // ── Listings ──────────────────────────────────────────────────────────

  /** Mihon: popularMangaSelector = "#book_list > div.item" */
  private parseList($: CheerioAPI): MediaPage {
    const items: MediaItem[] = $('#book_list > div.item')
      .toArray()
      .map((el) => {
        const card = $(el);
        const link = card.find('h3.title a').first();
        const url = this.resolveUrl(link.attr('href') ?? '');
        return {
          id: this.makeMediaId(url),
          sourceId: this.id,
          type: 'manga' as const,
          url,
          title: cleanText(link.text()),
          thumbnailUrl: card.find('.wrap_img img').attr('src') || undefined,
          status: normalizeStatus(card.find('.status').text()),
          genres: card
            .find('.genres a')
            .toArray()
            .map((g) => cleanText($(g).text())),
          description: cleanText(card.find('.summary').html()) || undefined,
          lang: this.lang,
          headers: this.imageHeaders,
        };
      })
      .filter((i) => i.url && i.title);
    return { items, hasNextPage: $('a.next.page-numbers').length > 0 };
  }

  async getPopular(page = 1): Promise<MediaPage> {
    return this.parseList(await this.fetchHtml(`${this.baseUrl}/manga/page/${page}?filter=1&order=numc`));
  }

  async getLatest(page = 1): Promise<MediaPage> {
    return this.parseList(await this.fetchHtml(`${this.baseUrl}/latest/page/${page}`));
  }

  getFilterList(): SourceFilterList {
    return [
      Filter.Select('Order', ['Latest', 'Popular', 'Title']),
      Filter.Select('Status', ['Any', 'Ongoing', 'Completed']),
      Filter.Group('Genres', KATANA_GENRES.map((name) => Filter.TriState(name))),
    ];
  }

  async search(query: string, page = 1, filters?: SourceFilterList): Promise<MediaPage> {
    const applied = mergeFilterList(this.getFilterList(), filters);
    const genres = triStateByName(applied, 'Genres');
    if (!query.trim() && (genres.include.length || (findFilter(applied, 'select', 'Status')?.state ?? 0) > 0 || (findFilter(applied, 'select', 'Order')?.state ?? 0) > 0)) {
      const order = ['latest', 'numc', 'title'][findFilter(applied, 'select', 'Order')?.state ?? 0] ?? 'latest';
      const params = new URLSearchParams({ filter: '1', order });
      for (const g of genres.include) params.append('include[]', g.toLowerCase());
      for (const g of genres.exclude) params.append('exclude[]', g.toLowerCase());
      const status = findFilter(applied, 'select', 'Status')?.state ?? 0;
      if (status === 1) params.set('status', 'ongoing');
      if (status === 2) params.set('status', 'completed');
      return this.parseList(await this.fetchHtml(`${this.baseUrl}/manga/page/${page}?${params}`));
    }
    const params = new URLSearchParams({ search: query.trim(), search_by: 'book_name' });
    // Use `request` (not fetchHtml) so we can see the final URL after redirects.
    const res = await this.request(`${this.baseUrl}/page/${page}?${params}`, {
      headers: { Accept: 'text/html,application/xhtml+xml' },
    });
    const finalUrl = res.url;
    const $ = cheerio.load(await res.text());
    // One exact match → the site redirects to the manga page itself.
    if (/\/manga\/[^/]+\.\d+\/?$/.test(new URL(finalUrl).pathname) && $('#book_list').length === 0) {
      return { items: [this.parseDetails($, finalUrl)], hasNextPage: false };
    }
    return this.parseList($);
  }

  // ── Details ───────────────────────────────────────────────────────────

  /** Reads "<div class="label">Status:</div><div class="value">Ongoing</div>" rows. */
  private metaValue($: CheerioAPI, label: string): ReturnType<CheerioAPI> {
    return $('ul.meta li')
      .filter((_, li) => cleanText($(li).find('.label').text()).toLowerCase().startsWith(label.toLowerCase()))
      .first()
      .find('.value');
  }

  private parseDetails($: CheerioAPI, url: string): MediaItem {
    const authors = this.metaValue($, 'Author')
      .find('a')
      .toArray()
      .map((a) => cleanText($(a).text()))
      .join(', ');
    return {
      id: this.makeMediaId(url),
      sourceId: this.id,
      type: 'manga',
      url,
      title: cleanText($('h1.heading').first().text()),
      thumbnailUrl: $('div.media div.cover img').attr('src') || undefined,
      author: authors || undefined,
      description: cleanText($('.summary > p').html()) || undefined,
      genres: $('.genres > a')
        .toArray()
        .map((g) => cleanText($(g).text())),
      status: normalizeStatus(this.metaValue($, 'Status').text()),
      lang: this.lang,
      headers: this.imageHeaders,
    };
  }

  async getDetails(mediaUrl: string): Promise<MediaItem> {
    const url = this.resolveUrl(mediaUrl);
    return this.parseDetails(await this.fetchHtml(url), url);
  }

  /** Mihon: chapterListSelector = "tr:has(.chapter)" */
  async getChaptersOrEpisodes(mediaUrl: string): Promise<ChapterOrEpisode[]> {
    const mediaAbs = this.resolveUrl(mediaUrl);
    const $ = await this.fetchHtml(mediaAbs);
    return $('.chapters tr:has(.chapter)')
      .toArray()
      .map((row) => {
        const link = $(row).find('.chapter a').first();
        const url = this.resolveUrl(link.attr('href') ?? '');
        const name = cleanText(link.text());
        return {
          id: this.makeMediaId(url),
          sourceId: this.id,
          mediaUrl: mediaAbs,
          url,
          name,
          number: parseChapterNumber(name),
          dateUpload: parseDate(cleanText($(row).find('.update_time').text())),
          lang: this.lang,
        };
      })
      .filter((c) => c.url);
  }

  // ── Pages ─────────────────────────────────────────────────────────────

  async getPageList(chapterUrl: string): Promise<MangaPageImage[]> {
    const html = await this.fetchText(this.resolveUrl(chapterUrl), {
      headers: { Accept: 'text/html,application/xhtml+xml' },
    });

    // 1) Which variable feeds `data-src`?  e.g.  .attr('data-src', thzq[i])
    const arrayName = /data-src['"]\s*,\s*(\w+)/.exec(html)?.[1];

    // 2) Collect every `var name = [ … ];` array literal on the page.
    const arrays = new Map<string, string[]>();
    for (const m of html.matchAll(/var\s+(\w+)\s*=\s*\[([^\]]*)\]/g)) {
      const urls = [...m[2].matchAll(/['"](https?:\/\/[^'"]+)['"]/g)].map((u) => u[1]);
      if (urls.length) arrays.set(m[1], urls);
    }

    // 3) Prefer the referenced array, else the longest one (defensive fallback).
    const urls =
      (arrayName && arrays.get(arrayName)) ||
      [...arrays.values()].sort((a, b) => b.length - a.length)[0] ||
      [];

    return urls.map((imageUrl, index) => ({ index, imageUrl, headers: this.imageHeaders }));
  }
}

export default MangaKatanaEnSource;
