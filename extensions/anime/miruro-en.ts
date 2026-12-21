/**
 * Miruro (English, SUB + DUB) — https://miruro.cx
 *
 * EN: Miruro is the source ani-cli itself uses since AllAnime locked its API
 *     behind client-side crypto. It is a SvelteKit app, so every page exposes
 *     its data at `<page>/__data.json` (decoded by `lib/sveltekit.ts`):
 *
 *       /search/__data.json?q=frieren&sort=-popularity → items[] + nextCursor
 *       /watch/<id>/<slug>/__data.json?ep=1            → media, episodesData, sourcesData
 *
 *     `sourcesData.tracks[]` already contains *direct* HLS playlists, grouped as
 *       track ("ssub" soft-subs, "sub" hard-subs, "dub")
 *         → provider ("sun", "bee", "hop"…)
 *           → server (with the Referer/Origin headers its CDN needs)
 *             → streams[] { url: "https://…m3u8", format: "hls" }
 *     plus subtitle tracks (WebVTT served with an image extension). So no
 *     embed extractor is needed — we only validate the playlists.
 *
 * ES: Miruro (inglés) es la fuente que usa ani-cli. Al ser SvelteKit, leemos
 *     `__data.json`; los streams HLS vienen directos con sus cabeceras.
 *
 * Notes:
 *  - Pagination is cursor-based (`nextCursor`), but Kaniyomi asks for page
 *    numbers. We remember the cursor of every page we have seen
 *    (`this.cursors`), exactly like Aniyomi sources keep state between calls.
 *  - "Latest" = currently airing shows sorted by popularity (`status=RELEASING`).
 */
import { Filter, KaniyomiAnimeSource, cleanText, findFilter, mergeFilterList, triStateByName } from '../../packages/extension-sdk';
import { delay, mapLimit } from '../../packages/extension-sdk/base';
import type { ChapterOrEpisode, MediaItem, MediaPage, MediaStatus, SourceFilterList, SubtitleTrack, VideoSource } from '../../shared/types';

const MIRURO_GENRES = ['Action', 'Adventure', 'Comedy', 'Drama', 'Fantasy', 'Horror', 'Mystery', 'Romance', 'Sci-Fi', 'Slice of Life', 'Sports', 'Thriller'];
import { hlsSources, label } from '../extractors';
import { fetchSvelteKitData } from './lib/sveltekit';

// ── JSON shapes (only fields we read) ─────────────────────────────────────

interface MiruroTitle {
  romaji?: string;
  english?: string;
  native?: string;
}
interface MiruroSearchItem {
  id: string;
  title: MiruroTitle;
  cover_url?: string;
  description?: string;
  status?: string;
}
interface MiruroSearchPage {
  items?: MiruroSearchItem[];
  nextCursor?: string | null;
  hasMore?: boolean;
}
interface MiruroMedia {
  id: string;
  title: MiruroTitle;
  description?: string;
  genres?: string[];
  status?: string;
  coverImage?: { extraLarge?: string; large?: string };
  /** AniList shape: { edges: [{ isMain, node: { name } }] } */
  studios?: { edges?: Array<{ isMain?: boolean; node?: { name?: string } }> };
}
interface MiruroEpisode {
  number: number;
  title?: string;
  airDate?: string;
  filler?: boolean;
}
interface MiruroSubtitle {
  language?: string;
  label?: string;
  file?: string;
  default?: boolean;
}
interface MiruroServer {
  server: string;
  headers?: Record<string, string>;
  streams?: Array<{ url?: string; format?: string; quality?: string | null }>;
}
interface MiruroProvider {
  provider: string;
  servers?: MiruroServer[];
  subtitles?: MiruroSubtitle[];
}
interface MiruroSources {
  tracks?: Array<{ track: string; providers?: MiruroProvider[] }>;
}

const TRACK_LABELS: Record<string, string> = { ssub: 'SUB', sub: 'SUB (hardsub)', dub: 'DUB' };

/** Playlists validated per track (ssub / sub / dub) — keeps getVideoList fast. */
const MAX_PER_TRACK = 4;
const MAX_CHECKS_AT_ONCE = 3;

/** Between the pages walked to reach a cursor we do not have. */
const CURSOR_DELAY_MS = 300;

export class MiruroEnSource extends KaniyomiAnimeSource {
  readonly id = 'miruro-en';
  readonly name = 'Miruro';
  readonly lang = 'en';
  readonly version = '1.0.0';
  readonly baseUrl = 'https://miruro.cx';
  readonly description = 'Huge English catalog (sub & dub) with direct HLS streams and subtitles. SvelteKit JSON.';

  /** `${listingKey}|${page}` → cursor needed to load that page. */
  private readonly cursors = new Map<string, string>();

  private titleOf(t: MiruroTitle): string {
    return t.english || t.romaji || t.native || 'Untitled';
  }

  private slugify(text: string): string {
    return (
      text
        .normalize('NFD')
        .replace(/[̀-ͯ]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '') || 'x'
    );
  }

  private mediaUrl(id: string, title: MiruroTitle): string {
    // The slug is cosmetic: Miruro redirects any slug to the canonical one.
    return `${this.baseUrl}/watch/${id}/${this.slugify(title.romaji || this.titleOf(title))}`;
  }

  // ── Listings (cursor pagination) ─────────────────────────────────────────

  private async listing(params: Record<string, string>, page: number): Promise<MediaPage> {
    const key = new URLSearchParams(params).toString();
    // Walk forward from the last page we know a cursor for (page 1 needs none).
    let current = page;
    while (current > 1 && !this.cursors.has(`${key}|${current}`)) current--;

    let result: MiruroSearchPage = {};
    for (; current <= page; current++) {
      const qs = new URLSearchParams(params);
      const cursor = this.cursors.get(`${key}|${current}`);
      if (cursor) qs.set('cursor', cursor);
      const { page: data } = await fetchSvelteKitData(`${this.baseUrl}/search?${qs}`, this.defaultHeaders);
      result = data as MiruroSearchPage;
      if (result.nextCursor) this.cursors.set(`${key}|${current + 1}`, result.nextCursor);
      else if (current < page) return { items: [], hasNextPage: false };
      if (current < page) await delay(CURSOR_DELAY_MS);
    }

    const items: MediaItem[] = (result.items ?? []).map((it) => {
      const url = this.mediaUrl(it.id, it.title);
      return {
        id: this.makeMediaId(url),
        sourceId: this.id,
        type: this.type,
        url,
        title: this.titleOf(it.title),
        thumbnailUrl: it.cover_url,
        description: it.description ? cleanText(it.description) : undefined,
        lang: this.lang,
      };
    });
    return { items, hasNextPage: Boolean(result.hasMore && result.nextCursor) };
  }

  getPopular(page = 1): Promise<MediaPage> {
    return this.listing({ sort: '-popularity' }, page);
  }

  getLatest(page = 1): Promise<MediaPage> {
    return this.listing({ sort: '-popularity', status: 'RELEASING' }, page);
  }

  getFilterList(): SourceFilterList {
    return [
      Filter.Sort('Sort', ['Popularity', 'Score', 'Newest'], { index: 0, ascending: false }),
      Filter.Select('Status', ['Any', 'Releasing', 'Finished', 'Not yet released', 'Cancelled', 'Hiatus']),
      Filter.Select('Format', ['Any', 'TV', 'Movie', 'OVA', 'ONA', 'Special']),
      Filter.Group('Genres', MIRURO_GENRES.map((name) => Filter.TriState(name))),
    ];
  }

  search(query: string, page = 1, filters?: SourceFilterList): Promise<MediaPage> {
    const applied = mergeFilterList(this.getFilterList(), filters);
    const params: Record<string, string> = {};
    if (query.trim()) params.q = query.trim();
    const sort = findFilter(applied, 'sort');
    const keys = ['popularity', 'score', 'startDate'];
    const key = keys[sort?.state?.index ?? 0] ?? 'popularity';
    params.sort = `${sort?.state?.ascending ? '' : '-'}${key}`;
    const status = ['', 'RELEASING', 'FINISHED', 'NOT_YET_RELEASED', 'CANCELLED', 'HIATUS'][findFilter(applied, 'select', 'Status')?.state ?? 0];
    if (status) params.status = status;
    const format = ['', 'TV', 'MOVIE', 'OVA', 'ONA', 'SPECIAL'][findFilter(applied, 'select', 'Format')?.state ?? 0];
    if (format) params.format = format;
    const genres = triStateByName(applied, 'Genres').include;
    if (genres.length) params.genres = genres.join(',');
    return this.listing(params, page);
  }

  // ── Watch page data (details + episodes + sources in one payload) ────────

  private async watchData(mediaOrEpisodeUrl: string, episode?: number) {
    const u = new URL(this.resolveUrl(mediaOrEpisodeUrl));
    if (episode !== undefined) u.searchParams.set('ep', String(episode));
    else if (!u.searchParams.has('ep')) u.searchParams.set('ep', '1');
    const { page } = await fetchSvelteKitData(u.toString(), this.defaultHeaders);
    const media = page.media as MiruroMedia | undefined;
    if (!media) throw new Error('Miruro: media not found');
    return {
      media,
      episodes: ((page.episodesData as { episodes?: MiruroEpisode[] } | undefined)?.episodes ?? []) as MiruroEpisode[],
      sources: (page.sourcesData ?? {}) as MiruroSources,
    };
  }

  async getDetails(mediaUrl: string): Promise<MediaItem> {
    const { media } = await this.watchData(mediaUrl);
    const url = this.mediaUrl(media.id, media.title);
    const statusMap: Record<string, MediaStatus> = {
      FINISHED: 'COMPLETED',
      RELEASING: 'ONGOING',
      HIATUS: 'HIATUS',
      CANCELLED: 'CANCELLED',
    };
    const edges = Array.isArray(media.studios?.edges) ? media.studios!.edges! : [];
    const studio = (edges.find((e) => e.isMain) ?? edges[0])?.node?.name;
    return {
      id: this.makeMediaId(url),
      sourceId: this.id,
      type: this.type,
      url,
      title: this.titleOf(media.title),
      thumbnailUrl: media.coverImage?.extraLarge ?? media.coverImage?.large,
      author: studio,
      description: cleanText(media.description),
      genres: media.genres ?? [],
      status: statusMap[media.status ?? ''] ?? 'UNKNOWN',
      lang: this.lang,
    };
  }

  async getChaptersOrEpisodes(mediaUrl: string): Promise<ChapterOrEpisode[]> {
    const { media, episodes } = await this.watchData(mediaUrl);
    const base = this.mediaUrl(media.id, media.title);
    return episodes
      .slice()
      .sort((a, b) => b.number - a.number)
      .map((ep) => {
        const url = `${base}?ep=${ep.number}`;
        return {
          id: this.makeMediaId(url),
          sourceId: this.id,
          mediaUrl: base,
          url,
          name: `Episode ${ep.number}${ep.title ? `: ${ep.title}` : ''}${ep.filler ? ' (filler)' : ''}`,
          number: ep.number,
          dateUpload: ep.airDate ? Date.parse(ep.airDate) || undefined : undefined,
          lang: this.lang,
        };
      });
  }

  // ── Videos ───────────────────────────────────────────────────────────────

  async getVideoList(episodeUrl: string): Promise<VideoSource[]> {
    const { sources } = await this.watchData(episodeUrl);

    // Flatten track → provider → server → stream into candidates (site order).
    const candidates: Array<{
      track: string;
      url: string;
      quality: string;
      server: string;
      headers: Record<string, string>;
      subtitles: SubtitleTrack[];
    }> = [];
    for (const track of sources.tracks ?? []) {
      for (const provider of track.providers ?? []) {
        const subtitles: SubtitleTrack[] = (provider.subtitles ?? [])
          .filter((s) => s.file)
          .map((s) => ({ url: s.file!, lang: s.language ?? 'und', label: s.label ?? s.language ?? 'Subtitles' }));
        (provider.servers ?? []).forEach((server, serverIndex) => {
          for (const stream of server.streams ?? []) {
            if (!stream.url || (stream.format && stream.format !== 'hls')) continue;
            candidates.push({
              track: track.track,
              url: stream.url,
              // Server ids are long hashes, so we label them "sun #1", "sun #2"…
              quality: label(TRACK_LABELS[track.track] ?? track.track.toUpperCase(), `${provider.provider} #${serverIndex + 1}`),
              server: `${provider.provider}/${server.server}`,
              headers: { 'User-Agent': this.defaultHeaders['User-Agent'], ...(server.headers ?? {}) },
              subtitles,
            });
          }
        });
      }
    }

    // Keep a few candidates of EACH track (SUB, hardsub, DUB) so dubs are not
    // crowded out, then validate them a few at a time (dead CDNs are dropped).
    const perTrack = new Map<string, number>();
    const selected = candidates.filter((c) => {
      const n = perTrack.get(c.track) ?? 0;
      perTrack.set(c.track, n + 1);
      return n < MAX_PER_TRACK;
    });
    const checked = await mapLimit(selected, MAX_CHECKS_AT_ONCE, async (c) => {
      try {
        const [hls] = await hlsSources(c.url, { headers: c.headers, server: c.server });
        return { ...hls, quality: `${c.quality} · ${hls.quality.split(' · ').pop()}`, subtitles: c.subtitles };
      } catch {
        return null;
      }
    });
    return checked.filter((v): v is NonNullable<typeof v> => v !== null);
  }
}

export default MiruroEnSource;
