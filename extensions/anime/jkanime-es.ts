/**
 * JKAnime (Español, subtitulado) — https://jkanime.net
 *
 * ES: Fuente HTML con dos detalles interesantes para estudiar:
 *
 *  1. **Episodios vía AJAX con CSRF (Laravel).** La página del anime no lista
 *     los episodios; el navegador los pide con
 *       POST /ajax/episodes/<animeId>/<pagina>   body: _token=<csrf>
 *     y Laravel exige la cookie de sesión que llegó con la página. Por eso
 *     guardamos las cookies `Set-Cookie` del GET y las reenviamos en el POST.
 *     Es lo mismo que hace OkHttp con su CookieJar en Aniyomi.
 *     La respuesta está paginada (16 por página): leemos la primera y la última
 *     página para saber el rango (p. ej. One Piece: 1…1180) y generamos la lista.
 *
 *  2. **Reproductor propio + mirrors.** El episodio trae
 *       video[0] = '<iframe src="https://jkanime.net/jkplayer/um?e=…">'   ← "Desu" (HLS propio)
 *       var servers = [{"remote":"<base64 url>","server":"VOE","lang":1}, …]
 *     El jkplayer imprime la URL `.m3u8` directamente; los `servers` son embeds
 *     (VOE, Streamwish, Mixdrop, Streamtape, Mp4upload…) que
 *     resolvemos con `extensions/extractors/`.
 *
 * EN: HTML source; episode list via a CSRF-protected AJAX endpoint (needs the
 *     session cookie), own HLS player plus many mirror hosts.
 *
 * Notas / Notes:
 *  - "Popular" = `/top/` (ranking, una sola página). "Latest" = portada.
 *  - La búsqueda `/buscar/<q>/` devuelve todo en una página.
 */
import { Filter, KaniyomiAnimeSource, cleanText, findFilter, mergeFilterList, normalizeStatus, type CheerioAPI } from '../../packages/extension-sdk';
import { delay, mapLimit } from '../../packages/extension-sdk/base';
import * as cheerio from 'cheerio';
import type { ChapterOrEpisode, MediaItem, MediaPage, SourceFilterList, VideoSource } from '../../shared/types';
import { extractAll, hlsSources, type EmbedRef } from '../extractors';

interface JkEpisodePage {
  current_page: number;
  last_page: number;
  total: number;
  data: Array<{ id: number; number: number; title: string; timestamp?: string }>;
}

/** `lang` codes used by JKAnime's `servers` array. */
const JK_LANGS: Record<number, string> = { 1: 'SUB', 3: 'Latino' };

export class JkAnimeEsSource extends KaniyomiAnimeSource {
  readonly id = 'jkanime-es';
  readonly name = 'JKAnime';
  readonly lang = 'es';
  readonly version = '1.0.0';
  readonly baseUrl = 'https://jkanime.net';
  readonly description = 'Anime subtitulado al español. Reproductor HLS propio + VOE, Streamwish, Mixdrop, Streamtape…';

  private item(url: string, title: string, thumbnailUrl?: string): MediaItem {
    return {
      id: this.makeMediaId(url),
      sourceId: this.id,
      type: this.type,
      url,
      title: cleanText(title),
      thumbnailUrl,
      lang: this.lang,
    };
  }

  // ── Listados ─────────────────────────────────────────────────────────────

  async getPopular(): Promise<MediaPage> {
    // <div class="col toplist"><div class="card"><a href="…/one-piece/"><img src alt>…<h5 class="card-title">
    const $ = await this.fetchHtml(`${this.baseUrl}/top/`);
    const items = $('.toplist .card > a[href]')
      .toArray()
      .map((el) => {
        const a = $(el);
        return this.item(a.attr('href') ?? '', a.find('h5.card-title').text(), a.find('img').attr('src'));
      })
      .filter((i) => i.url && i.title);
    return { items, hasNextPage: false };
  }

  async getLatest(): Promise<MediaPage> {
    // Portada: <div class="dir1"><div class="card"><a href="…/kyoufu-collector/9/"><img data-animepic=…>
    const $ = await this.fetchHtml(`${this.baseUrl}/`);
    const seen = new Set<string>();
    const items: MediaItem[] = [];
    $('.dir1 .card > a[href]').each((_, el) => {
      const a = $(el);
      const m = /^(https:\/\/jkanime\.net\/[^/]+\/)\d+\/?$/.exec(a.attr('href') ?? '');
      if (!m || seen.has(m[1])) return;
      seen.add(m[1]);
      items.push(this.item(m[1], a.find('h5.card-title').text(), a.find('img').attr('data-animepic')));
    });
    return { items, hasNextPage: false };
  }

  getFilterList(): SourceFilterList {
    return [Filter.Select('Género', ['Cualquiera', 'Acción', 'Aventura', 'Comedia', 'Drama', 'Fantasía', 'Romance', 'Ciencia ficción'])];
  }

  async search(query: string, _page = 1, filters?: SourceFilterList): Promise<MediaPage> {
    const genre = ['', 'accion', 'aventura', 'comedia', 'drama', 'fantasia', 'romance', 'ciencia-ficcion'][findFilter(mergeFilterList(this.getFilterList(), filters), 'select', 'Género')?.state ?? 0];
    if (!query.trim() && genre) {
      return { items: this.parseAnimeItems(await this.fetchHtml(`${this.baseUrl}/genero/${genre}/`)), hasNextPage: false };
    }
    const slug = encodeURIComponent(query.trim().replace(/\s+/g, '_'));
    return { items: this.parseAnimeItems(await this.fetchHtml(`${this.baseUrl}/buscar/${slug}/`)), hasNextPage: false };
  }

  /** Search / directory card: <div class="anime__item"><a href><div data-setbg>…<h5><a>Title</a></h5> */
  private parseAnimeItems($: CheerioAPI): MediaItem[] {
    return $('.anime__item')
      .toArray()
      .map((el) => {
        const card = $(el);
        const link = card.find('h5 a').first();
        return this.item(link.attr('href') ?? '', link.text(), card.find('[data-setbg]').attr('data-setbg'));
      })
      .filter((i) => i.url && i.title);
  }

  // ── Detalles ─────────────────────────────────────────────────────────────

  async getDetails(mediaUrl: string): Promise<MediaItem> {
    const url = this.resolveUrl(mediaUrl);
    const $ = await this.fetchHtml(url);
    const info = $('.anime_info').first();
    const data = $('.anime_data').first();
    const field = (name: string) =>
      data
        .find('li')
        .filter((_, li) => $(li).find('span').first().text().toLowerCase().includes(name))
        .first();
    return {
      ...this.item(url, info.find('h3').first().text(), info.find('img').first().attr('src')),
      description: cleanText(info.find('p.scroll').first().text()),
      genres: field('genero')
        .find('a')
        .toArray()
        .map((g) => cleanText($(g).text())),
      status: normalizeStatus(field('estado').text()), // "En emision" / "Concluido"
    };
  }

  // ── Episodios (AJAX + CSRF + cookies) ────────────────────────────────────

  async getChaptersOrEpisodes(mediaUrl: string): Promise<ChapterOrEpisode[]> {
    const mediaAbs = this.resolveUrl(mediaUrl).replace(/\/?$/, '/');

    // 1) GET the anime page, keeping its cookies (XSRF-TOKEN + session).
    const res = await this.request(mediaAbs);
    const cookies = res.headers
      .getSetCookie()
      .map((c) => c.split(';')[0])
      .join('; ');
    const html = await res.text();
    const token = /name="csrf-token" content="([^"]+)"/.exec(html)?.[1];
    const animeId = /ajax\/episodes\/(\d+)\//.exec(html)?.[1];
    if (!token || !animeId) throw new Error('JKAnime: csrf token / anime id not found');

    // 2) POST /ajax/episodes/<id>/<page> with the same cookies.
    const fetchPage = (page: number) =>
      this.fetchJson<JkEpisodePage>(`${this.baseUrl}/ajax/episodes/${animeId}/${page}`, {
        method: 'POST',
        body: new URLSearchParams({ _token: token }),
        headers: {
          Cookie: cookies,
          Referer: mediaAbs,
          'X-Requested-With': 'XMLHttpRequest',
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        },
      });
    const first = await fetchPage(1);
    if (!first.total) return [];
    let last = first;
    if (first.last_page > 1) {
      await delay(250);
      last = await fetchPage(first.last_page);
    }

    const numbers = [...first.data, ...last.data].map((e) => e.number);
    const min = Math.min(...numbers);
    const max = Math.max(...numbers);
    const dates = new Map([...first.data, ...last.data].map((e) => [e.number, e.timestamp]));

    const episodes: ChapterOrEpisode[] = [];
    for (let n = max; n >= min; n--) {
      const url = `${mediaAbs}${n}/`;
      const ts = dates.get(n);
      episodes.push({
        id: this.makeMediaId(url),
        sourceId: this.id,
        mediaUrl: mediaAbs,
        url,
        name: `Episodio ${n}`,
        number: n,
        dateUpload: ts ? Date.parse(ts.replace(' ', 'T') + 'Z') || undefined : undefined,
        lang: this.lang,
      });
    }
    return episodes;
  }

  // ── Videos ───────────────────────────────────────────────────────────────

  async getVideoList(episodeUrl: string): Promise<VideoSource[]> {
    const url = this.resolveUrl(episodeUrl);
    const html = await this.fetchText(url);
    const videos: VideoSource[] = [];

    // A) Own players: video[n] = '<iframe … src="https://jkanime.net/jkplayer/um?e=…">'
    const players = [...html.matchAll(/video\[\d+\]\s*=\s*'<iframe[^>]+src="([^"]+)"/g)].map((m) =>
      this.resolveUrl(m[1]),
    );
    const own = await mapLimit(players, 2, (p) => this.extractJkPlayer(p, url).catch(() => []));
    videos.push(...own.flat());

    // B) Mirrors: var servers = [{"remote":"<base64>","server":"VOE","lang":1}, …]
    const serversJson = /var servers = (\[.*?\]);/s.exec(html)?.[1];
    if (serversJson) {
      const servers = JSON.parse(serversJson) as Array<{ remote: string; server: string; lang: number }>;
      const refs: EmbedRef[] = servers.map((s) => ({
        url: atob(s.remote).trim(),
        prefix: JK_LANGS[s.lang] ?? 'SUB',
      }));
      videos.push(...(await extractAll(refs, { referer: `${this.baseUrl}/` })));
    }

    const seen = new Set<string>();
    return videos.filter((v) => (seen.has(v.url) ? false : (seen.add(v.url), true)));
  }

  /** jkplayer/um prints `url: '…m3u8'`; jkplayer/umv prints `<source src='…m3u8'>`. */
  private async extractJkPlayer(playerUrl: string, episodeUrl: string): Promise<VideoSource[]> {
    const html = await this.fetchText(playerUrl, { headers: { Referer: episodeUrl } });
    const $ = cheerio.load(html);
    const m3u8 =
      /url:\s*'(https?:\/\/[^']+\.m3u8[^']*)'/.exec(html)?.[1] ??
      $('source[src*=".m3u8"]').attr('src') ??
      /(https?:\/\/[^'"\s]+\.m3u8[^'"\s]*)/.exec(html)?.[1];
    if (!m3u8) return [];
    const kind = playerUrl.includes('/umv') ? 'Desu 2' : 'Desu';
    return hlsSources(m3u8, {
      prefix: 'SUB',
      server: `JKPlayer ${kind}`,
      headers: { 'User-Agent': this.defaultHeaders['User-Agent'], Referer: `${this.baseUrl}/` },
    });
  }
}

export default JkAnimeEsSource;
