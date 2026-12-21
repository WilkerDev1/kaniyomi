/**
 * TioAnime (Español, subtitulado) — https://tioanime.com
 *
 * ES: Fuente de *scraping HTML* clásica, el gemelo TypeScript de un
 *     `ParsedAnimeHttpSource` de Aniyomi. Todo el sitio responde por HTTP
 *     normal (sin Cloudflare) y guarda los datos importantes en variables JS:
 *
 *       Página del anime:    var anime_info = ["3896","sousou-no-frieren","Sousou no Frieren"]
 *                            var episodes   = [28,27,26,…,1]
 *       Página del episodio: var videos = [["Voe","https://voe.sx/e/…",0,0],
 *                                          ["YourUpload","https://www.yourupload.com/embed/…",0,0], …]
 *
 *     `getVideoList()` pasa cada embed a los extractores compartidos de
 *     `extensions/extractors/` (VOE → HLS+MP4, YourUpload → MP4…). Los
 *     servidores que no son streams (Mega) se descartan solos.
 *
 * EN: Classic HTML source. Anime + episode data live in inline JS arrays;
 *     embeds are resolved by the shared extractor library.
 *
 * Notas / Notes:
 *  - El sitio no tiene orden por popularidad: "Popular" = directorio completo
 *    (`/directorio?p=N`, más recientes primero) y "Latest" = "Últimos Episodios"
 *    de la portada, convertidos a su anime.
 */
import { Filter, KaniyomiAnimeSource, cleanText, findFilter, mergeFilterList, normalizeStatus, type CheerioAPI } from '../../packages/extension-sdk';
import type { ChapterOrEpisode, MediaItem, MediaPage, SourceFilterList, VideoSource } from '../../shared/types';
import { extractAll } from '../extractors';

export class TioAnimeEsSource extends KaniyomiAnimeSource {
  readonly id = 'tioanime-es';
  readonly name = 'TioAnime';
  readonly lang = 'es';
  readonly version = '1.0.0';
  readonly baseUrl = 'https://tioanime.com';
  readonly description = 'Anime subtitulado al español. HTML simple; servidores VOE, YourUpload y más.';

  // ── Listados (Aniyomi: popularAnimeRequest/Parse…) ───────────────────────

  async getPopular(page = 1): Promise<MediaPage> {
    return this.parseDirectory(await this.fetchHtml(`${this.baseUrl}/directorio?p=${page}`), page);
  }

  async getLatest(): Promise<MediaPage> {
    // Portada → <ul class="episodes"><article class="episode"><a href="/ver/slug-9">…
    const $ = await this.fetchHtml(`${this.baseUrl}/`);
    const seen = new Set<string>();
    const items: MediaItem[] = [];
    $('ul.episodes article.episode a[href^="/ver/"]').each((_, el) => {
      const a = $(el);
      // "/ver/seitokai-ni-mo-ana-wa-aru-9" → "/anime/seitokai-ni-mo-ana-wa-aru"
      const slug = (a.attr('href') ?? '').replace(/^\/ver\//, '').replace(/-\d+(?:\.\d+)?$/, '');
      if (!slug || seen.has(slug)) return;
      seen.add(slug);
      const url = `${this.baseUrl}/anime/${slug}`;
      // Thumbnails share the anime id: /uploads/thumbs/4517.jpg ↔ /uploads/portadas/4517.jpg
      const thumb = (a.find('img').attr('src') ?? '').replace('/thumbs/', '/portadas/');
      items.push({
        id: this.makeMediaId(url),
        sourceId: this.id,
        type: this.type,
        url,
        title: cleanText(a.find('h3.title').text()).replace(/\s+\d+(?:\.\d+)?$/, ''),
        thumbnailUrl: this.resolveUrl(thumb),
        lang: this.lang,
      });
    });
    return { items, hasNextPage: false };
  }

  getFilterList(): SourceFilterList {
    return [
      Filter.Select('Estado', ['Cualquiera', 'En emisión', 'Finalizado']),
      Filter.Select('Tipo', ['Cualquiera', 'TV', 'Película', 'OVA', 'Especial']),
      Filter.Select('Género', ['Cualquiera', 'Acción', 'Aventura', 'Comedia', 'Drama', 'Fantasía', 'Romance']),
    ];
  }

  async search(query: string, page = 1, filters?: SourceFilterList): Promise<MediaPage> {
    const applied = mergeFilterList(this.getFilterList(), filters);
    const params = new URLSearchParams({ q: query, p: String(page) });
    const status = findFilter(applied, 'select', 'Estado')?.state ?? 0;
    if (status === 1) params.set('estado', '1');
    if (status === 2) params.set('estado', '2');
    const type = ['', 'tv', 'movie', 'ova', 'special'][findFilter(applied, 'select', 'Tipo')?.state ?? 0];
    if (type) params.set('tipo', type);
    const genre = ['', 'accion', 'aventura', 'comedia', 'drama', 'fantasia', 'romance'][findFilter(applied, 'select', 'Género')?.state ?? 0];
    if (genre) params.set('genero', genre);
    return this.parseDirectory(await this.fetchHtml(`${this.baseUrl}/directorio?${params}`), page);
  }

  /** `/directorio` card list: <ul class="animes"><article class="anime"><a href="/anime/slug">… */
  private parseDirectory($: CheerioAPI, page: number): MediaPage {
    const items: MediaItem[] = $('ul.animes article.anime a[href^="/anime/"]')
      .toArray()
      .map((el) => {
        const a = $(el);
        const url = this.resolveUrl(a.attr('href') ?? '');
        return {
          id: this.makeMediaId(url),
          sourceId: this.id,
          type: this.type,
          url,
          title: cleanText(a.find('h3.title').text()),
          thumbnailUrl: this.resolveUrl(a.find('img').attr('src') ?? ''),
          lang: this.lang,
        };
      })
      .filter((i) => i.title);
    const hasNextPage = $(`a[href*="p=${page + 1}"]`).length > 0;
    return { items, hasNextPage };
  }

  // ── Detalles ─────────────────────────────────────────────────────────────

  async getDetails(mediaUrl: string): Promise<MediaItem> {
    const url = this.resolveUrl(mediaUrl);
    const $ = await this.fetchHtml(url);
    return {
      id: this.makeMediaId(url),
      sourceId: this.id,
      type: this.type,
      url,
      title: cleanText($('h1.title').first().text()),
      thumbnailUrl: this.resolveUrl($('aside .thumb img').first().attr('src') ?? ''),
      description: cleanText($('p.sinopsis').first().text()),
      genres: $('p.genres a')
        .toArray()
        .map((g) => cleanText($(g).text()))
        .filter(Boolean),
      status: normalizeStatus($('a.status').first().text()), // "En emision" / "Finalizado"
      lang: this.lang,
    };
  }

  // ── Episodios (Aniyomi: episodeListParse) ────────────────────────────────

  async getChaptersOrEpisodes(mediaUrl: string): Promise<ChapterOrEpisode[]> {
    const mediaAbs = this.resolveUrl(mediaUrl);
    const html = await this.fetchText(mediaAbs);
    const info = JSON.parse(/var anime_info = (\[.*?\]);/.exec(html)?.[1] ?? '[]') as string[];
    const numbers = JSON.parse(/var episodes = (\[.*?\]);/.exec(html)?.[1] ?? '[]') as number[];
    const slug = info[1];
    if (!slug) throw new Error('TioAnime: anime_info not found');

    // The site already lists newest first (28, 27, … 1) — Aniyomi's convention.
    return numbers.map((n) => {
      const url = `${this.baseUrl}/ver/${slug}-${n}`;
      return {
        id: this.makeMediaId(url),
        sourceId: this.id,
        mediaUrl: mediaAbs,
        url,
        name: `Episodio ${n}`,
        number: Number(n),
        lang: this.lang,
      };
    });
  }

  // ── Videos (Aniyomi: videoListParse) ─────────────────────────────────────

  async getVideoList(episodeUrl: string): Promise<VideoSource[]> {
    const html = await this.fetchText(this.resolveUrl(episodeUrl));
    const raw = /var videos = (\[\[.*?\]\]);/.exec(html)?.[1];
    if (!raw) return [];
    // [["Voe","https:\/\/voe.sx\/e\/…",0,0], …]  (JSON.parse also un-escapes "\/")
    const servers = JSON.parse(raw) as Array<[string, string, number, number]>;
    return extractAll(
      servers.map(([, url]) => ({ url, prefix: 'SUB' })),
      { referer: `${this.baseUrl}/` },
    );
  }
}

export default TioAnimeEsSource;
