import { Filter, KaniyomiAnimeSource, cleanText, findFilter, mergeFilterList, parseChapterNumber, parseDate, type CheerioAPI } from '../../packages/extension-sdk';
import type { ChapterOrEpisode, MediaItem, MediaPage, SourceFilterList, VideoSource } from '../../shared/types';

const PAGE_SIZE = 30;
const EPISODE_KEY = /^[a-f\d]{32}$/i;
const AGE_UNITS: Record<string, string> = { min: 'minute', h: 'hour', d: 'day' };

export class AnimeHeavenEnSource extends KaniyomiAnimeSource {
  readonly id = 'animeheaven-en';
  readonly name = 'AnimeHeaven';
  readonly lang = 'en';
  readonly version = '1.0.0';
  readonly baseUrl = 'https://animeheaven.me';

  private listing($: CheerioAPI, page: number): MediaPage {
    const items = new Map<string, MediaItem>();
    $('a[href^="anime.php?"] > img.coverimg').each((_, element) => {
      const image = $(element);
      const url = this.resolveUrl(image.parent().attr('href') ?? '');
      const title = cleanText(image.attr('alt'));
      if (!url || !title || items.has(url)) return;
      items.set(url, {
        id: this.makeMediaId(url), sourceId: this.id, type: this.type, lang: this.lang, url, title,
        thumbnailUrl: this.resolveUrl(image.attr('src') ?? '') || undefined,
      });
    });
    const start = (Math.max(page, 1) - 1) * PAGE_SIZE;
    return { items: [...items.values()].slice(start, start + PAGE_SIZE), hasNextPage: start + PAGE_SIZE < items.size };
  }

  async getPopular(page = 1): Promise<MediaPage> {
    return this.listing(await this.fetchHtml(`${this.baseUrl}/popular.php`), page);
  }

  async getLatest(page = 1): Promise<MediaPage> {
    return this.listing(await this.fetchHtml(`${this.baseUrl}/new.php`), page);
  }

  getFilterList(): SourceFilterList {
    return [Filter.Select('Genre', ['Any', 'Action', 'Adventure', 'Comedy', 'Drama', 'Fantasy', 'Romance'])];
  }

  async search(query: string, page = 1, filters?: SourceFilterList): Promise<MediaPage> {
    const genre = ['', 'Action', 'Adventure', 'Comedy', 'Drama', 'Fantasy', 'Romance'][findFilter(mergeFilterList(this.getFilterList(), filters), 'select', 'Genre')?.state ?? 0];
    if (!query.trim() && genre) return this.listing(await this.fetchHtml(`${this.baseUrl}/tags.php?tag=${encodeURIComponent(genre)}`), page);
    if (!query.trim()) return this.getPopular(page);
    const url = `${this.baseUrl}/search.php?s=${encodeURIComponent(query.trim())}`;
    return this.listing(await this.fetchHtml(url), page);
  }

  async getDetails(mediaUrl: string): Promise<MediaItem> {
    const url = this.resolveUrl(mediaUrl);
    const $ = await this.fetchHtml(url);
    const title = cleanText($('.infotitle').first().text());
    if (!title) throw new Error('AnimeHeaven did not return a series title');
    return {
      id: this.makeMediaId(url), sourceId: this.id, type: this.type, lang: this.lang, url, title,
      thumbnailUrl: this.resolveUrl($('.infoimg img').first().attr('src') ?? '') || undefined,
      description: cleanText($('.infodes').first().text()) || undefined,
      genres: $('.infotags a').toArray().map((element) => cleanText($(element).text())).filter(Boolean),
    };
  }

  async getChaptersOrEpisodes(mediaUrl: string): Promise<ChapterOrEpisode[]> {
    const url = this.resolveUrl(mediaUrl);
    const $ = await this.fetchHtml(url);
    return $('a[href="gate.php"][id]').toArray().flatMap((element): ChapterOrEpisode[] => {
      const episode = $(element);
      const key = episode.attr('id') ?? '';
      if (!EPISODE_KEY.test(key)) return [];
      // The public player identifies the episode via a cookie set by the episode link.
      const episodeUrl = `${this.baseUrl}/gate.php#${key}`;
      const numberLabel = cleanText(episode.find('.watch2').text());
      const label = cleanText(episode.find('.watch1').first().text());
      const name = [label, numberLabel].filter(Boolean).join(' ');
      const relative = /^(\d+) (min|h|d) ago$/.exec(episode.find('.watch1').last().text().trim());
      return [{
        id: this.makeMediaId(episodeUrl), sourceId: this.id, mediaUrl: url, lang: this.lang,
        url: episodeUrl, name, number: parseChapterNumber(name),
        dateUpload: relative ? parseDate(`${relative[1]} ${AGE_UNITS[relative[2]]} ago`) : undefined,
      }];
    });
  }

  async getVideoList(episodeUrl: string): Promise<VideoSource[]> {
    const key = new URL(episodeUrl, this.baseUrl).hash.slice(1);
    if (!EPISODE_KEY.test(key)) throw new Error('Invalid AnimeHeaven episode URL');
    const playerUrl = `${this.baseUrl}/gate.php`;
    const $ = await this.fetchHtml(playerUrl, { headers: { Cookie: `key=${key}` } });
    const headers = { ...this.defaultHeaders, Referer: playerUrl, Origin: this.baseUrl };
    const videos = new Map<string, VideoSource>();
    $('#vid source[type="video/mp4"][src]').each((_, element) => {
      const url = this.resolveUrl($(element).attr('src') ?? '', playerUrl);
      if (!url || videos.has(url)) return;
      const stream = new URL(url);
      if (stream.protocol !== 'https:' || !stream.hostname.endsWith('.animeheaven.me')) return;
      videos.set(url, {
        url, quality: 'MP4', server: stream.hostname.split('.')[0].toUpperCase(), isHls: false, headers,
      });
    });
    return [...videos.values()];
  }
}

export default AnimeHeavenEnSource;
