/**
 * Mangapill (English) — https://mangapill.com
 *
 * EN: A classic *HTML scraping* source — the TypeScript twin of a Mihon
 *     `ParsedHttpSource`. Each step downloads a page, loads it with cheerio
 *     (our Jsoup) and reads values with CSS selectors.
 *
 *     Mihon (Kotlin / Jsoup)                       Kaniyomi (TypeScript / cheerio)
 *     ─────────────────────────────────────────    ─────────────────────────────────
 *     popularMangaSelector() = "div.grid > div"    $('div.grid > div:has(a[href^="/manga/"])')
 *     element.selectFirst("img")!!.attr("data-src") card.find('img').attr('data-src')
 *     document.select("#chapters a")               $('#chapters a')
 *
 * ES: Fuente de *scraping HTML* clásica — el gemelo TypeScript de un
 *     `ParsedHttpSource` de Mihon: descargamos HTML, lo cargamos con cheerio
 *     (nuestro Jsoup) y extraemos datos con selectores CSS.
 *
 * Notes:
 *  - The site has no popularity-sorted, paginated list. "Popular" uses the
 *    "Trending Mangas" block from the home page (one page) and "Latest" uses
 *    `/mangas/new` (newest series).
 *  - The image CDN returns 403 without `Referer: https://mangapill.com/`, so we
 *    attach that header to covers (`MediaItem.headers`) and pages.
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
  type CheerioAPI,
} from '../../packages/extension-sdk';
import type { ChapterOrEpisode, MangaPageImage, MediaItem, MediaPage, SourceFilterList } from '../../shared/types';

const PILL_GENRES = ['Action', 'Adventure', 'Comedy', 'Drama', 'Fantasy', 'Horror', 'Mystery', 'Romance', 'Sci-Fi', 'Slice of Life', 'Sports', 'Thriller'];

export class MangapillEnSource extends KaniyomiMangaSource {
  readonly id = 'mangapill-en';
  readonly name = 'Mangapill';
  readonly lang = 'en';
  readonly version = '1.0.0';
  readonly baseUrl = 'https://mangapill.com';
  readonly description = 'Fast, clean HTML manga reader (English). Covers & pages need a Referer header.';

  private get imageHeaders(): Record<string, string> {
    return { Referer: `${this.baseUrl}/` };
  }

  // ── Shared card parser (Mihon: popularMangaFromElement) ───────────────

  /**
   * Every listing on Mangapill (home, search, new) uses the same card:
   *   <div>
   *     <a href="/manga/2/one-piece"><figure><img data-src="…"></figure></a>
   *     <div> <a href="/manga/2/one-piece"><div class="font-black">One Piece</div></a> … </div>
   *   </div>
   */
  private parseCards($: CheerioAPI, cards: ReturnType<CheerioAPI> = $('div.grid > div')): MediaItem[] {
    const seen = new Set<string>();
    const items: MediaItem[] = [];
    cards.filter((_, el) => $(el).find('a[href^="/manga/"]').length > 0).each((_, el) => {
      const card = $(el);
      const href = card.find('a[href^="/manga/"]').first().attr('href');
      if (!href) return;
      const url = this.resolveUrl(href);
      if (seen.has(url)) return;
      seen.add(url);
      const title = cleanText(card.find('div.font-black').first().text());
      const img = card.find('img').first();
      const meta = card
        .find('div.text-xs')
        .toArray()
        .map((m) => cleanText($(m).text()));
      items.push({
        id: this.makeMediaId(url),
        sourceId: this.id,
        type: 'manga',
        url,
        title,
        thumbnailUrl: img.attr('data-src') || img.attr('src') || undefined,
        status: normalizeStatus(meta.find((m) => /publishing|finished|discontinued|hiatus/i.test(m))),
        lang: this.lang,
        headers: this.imageHeaders,
      });
    });
    return items.filter((i) => i.title);
  }

  // ── Listings ──────────────────────────────────────────────────────────

  /** "Trending Mangas" section of the home page. */
  async getPopular(page = 1): Promise<MediaPage> {
    if (page > 1) return { items: [], hasNextPage: false };
    const $ = await this.fetchHtml(`${this.baseUrl}/`);
    // <div><h4>Trending Mangas</h4><a>Surprise Me!</a></div>
    // <div class="grid …"> …cards… </div>   ← we want this grid
    const header = $('h4')
      .filter((_, h) => /trending/i.test($(h).text()))
      .first();
    const grid = header.parent().nextAll('div.grid').first();
    return { items: this.parseCards($, grid.children('div')), hasNextPage: false };
  }

  /** Newest series added to the site. */
  async getLatest(page = 1): Promise<MediaPage> {
    if (page > 1) return { items: [], hasNextPage: false };
    const $ = await this.fetchHtml(`${this.baseUrl}/mangas/new`);
    return { items: this.parseCards($), hasNextPage: false };
  }

  override getFilterList(): SourceFilterList {
    return [
      Filter.Select('Type', ['Any', 'Manga', 'Manhwa', 'Manhua', 'One-Shot', 'Doujinshi', 'Novel']),
      Filter.Select('Status', ['Any', 'Publishing', 'Finished', 'On Hiatus', 'Discontinued']),
      Filter.Group('Genres', PILL_GENRES.map((name) => Filter.TriState(name))),
    ];
  }

  /** Mihon: searchMangaRequest → GET /search?q=…&page=N */
  async search(query: string, page = 1, filters?: SourceFilterList): Promise<MediaPage> {
    const applied = mergeFilterList(this.getFilterList(), filters);
    const types = ['', 'manga', 'manhwa', 'manhua', 'one-shot', 'doujinshi', 'novel'];
    const statuses = ['', 'publishing', 'finished', 'on-hiatus', 'discontinued'];
    const params = new URLSearchParams({
      q: query.trim(),
      type: types[findFilter(applied, 'select', 'Type')?.state ?? 0] ?? '',
      status: statuses[findFilter(applied, 'select', 'Status')?.state ?? 0] ?? '',
      page: String(page),
    });
    for (const genre of triStateByName(applied, 'Genres').include) params.append('genre', genre);
    const $ = await this.fetchHtml(`${this.baseUrl}/search?${params}`);
    const hasNextPage = $('a.btn').filter((_, a) => cleanText($(a).text()) === 'Next').length > 0;
    return { items: this.parseCards($), hasNextPage };
  }

  // ── Details ───────────────────────────────────────────────────────────

  /** Reads a "<label>Status</label><div>publishing</div>" style field. */
  private labeledValue($: CheerioAPI, label: string): string {
    const el = $('label')
      .filter((_, l) => cleanText($(l).text()).toLowerCase() === label.toLowerCase())
      .first();
    return cleanText(el.next().text());
  }

  async getDetails(mediaUrl: string): Promise<MediaItem> {
    const url = this.resolveUrl(mediaUrl);
    const $ = await this.fetchHtml(url);
    const img = $('div.container img.lazy, div.container img').filter((_, i) => !!$(i).attr('data-src')).first();
    const type = this.labeledValue($, 'Type');
    return {
      id: this.makeMediaId(url),
      sourceId: this.id,
      type: 'manga',
      url,
      title: cleanText($('h1').first().text()),
      thumbnailUrl: img.attr('data-src') || undefined,
      description: cleanText($('h1').closest('div').parent().find('p').first().html()) || undefined,
      genres: [
        ...(type ? [type] : []),
        ...$('a[href^="/search?genre="]')
          .toArray()
          .map((g) => cleanText($(g).text())),
      ],
      status: normalizeStatus(this.labeledValue($, 'Status')),
      lang: this.lang,
      headers: this.imageHeaders,
    };
  }

  // ── Chapters & pages ──────────────────────────────────────────────────

  /** Mihon: chapterListSelector() = "#chapters > div > a" */
  async getChaptersOrEpisodes(mediaUrl: string): Promise<ChapterOrEpisode[]> {
    const mediaAbs = this.resolveUrl(mediaUrl);
    const $ = await this.fetchHtml(mediaAbs);
    return $('#chapters a[href^="/chapters/"]')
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
          lang: this.lang,
        };
      });
  }

  /** Mihon: pageListParse → `img.js-page` elements with lazy `data-src`. */
  async getPageList(chapterUrl: string): Promise<MangaPageImage[]> {
    const $ = await this.fetchHtml(this.resolveUrl(chapterUrl));
    return $('img.js-page')
      .toArray()
      .map((el) => $(el).attr('data-src') || $(el).attr('src') || '')
      .filter(Boolean)
      .map((imageUrl, index) => ({ index, imageUrl, headers: this.imageHeaders }));
  }
}

export default MangapillEnSource;
