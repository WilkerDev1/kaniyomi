/**
 * Mock-safe Kaniyomi API used only when `window.kaniyomi` is absent
 * (plain-browser preview through Vite). Everything is in-memory and synthetic.
 */
import type {
  AppSettings,
  ChapterOrEpisode,
  ExtensionMeta,
  ExternalRepoConfig,
  ExternalRepoExtension,
  KaniyomiApi,
  LibraryEntry,
  MediaItem,
  MediaPage,
  MediaType,
  ProgressEntry,
  UpdateInfo,
  UpdateProgressEvent,
} from '@shared/types';
import { DEFAULT_SUWAYOMI_URL } from './socialClient';

const wait = (ms = 280 + Math.random() * 320) => new Promise((r) => setTimeout(r, ms));

const svgUri = (svg: string) => `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

function escapeXml(s: string): string {
  return s.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]!);
}

function coverSvg(title: string, hue: number, glyph: string): string {
  const t = escapeXml(title);
  return svgUri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 450">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue} 55% 22%)"/><stop offset="1" stop-color="hsl(${(hue + 40) % 360} 40% 8%)"/></linearGradient></defs>
<rect width="300" height="450" fill="url(#g)"/>
<circle cx="230" cy="110" r="70" fill="hsl(${(hue + 18) % 360} 90% 58%)" opacity=".85"/>
<text x="150" y="300" font-size="170" text-anchor="middle" fill="#f5efe9" opacity=".12" font-family="serif">${glyph}</text>
<rect x="22" y="352" width="256" height="1" fill="#f5efe9" opacity=".25"/>
<text x="24" y="390" font-size="24" fill="#f5efe9" font-family="sans-serif" font-weight="700">${t.slice(0, 20)}</text>
<text x="24" y="416" font-size="13" fill="#f5efe9" opacity=".6" font-family="monospace">KANIYOMI · DEMO</text>
</svg>`);
}

function pageSvg(n: number, total: number, hue: number): string {
  return svgUri(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 1200">
<rect width="800" height="1200" fill="#f3ece4"/>
<rect x="40" y="40" width="720" height="520" fill="hsl(${hue} 30% 82%)" stroke="#1b1512" stroke-width="6"/>
<rect x="40" y="590" width="350" height="570" fill="hsl(${hue} 25% 88%)" stroke="#1b1512" stroke-width="6"/>
<rect x="410" y="590" width="350" height="570" fill="hsl(${(hue + 30) % 360} 25% 86%)" stroke="#1b1512" stroke-width="6"/>
<circle cx="400" cy="300" r="120" fill="#ff6a1a" opacity=".85"/>
<text x="400" y="330" font-size="90" text-anchor="middle" fill="#1b1512" font-family="sans-serif" font-weight="700">${n}</text>
<text x="215" y="880" font-size="34" text-anchor="middle" fill="#1b1512" font-family="sans-serif">Página ${n}</text>
<text x="585" y="880" font-size="28" text-anchor="middle" fill="#1b1512" font-family="monospace">de ${total}</text>
</svg>`);
}

const GLYPHS = ['蟹', '月', '海', '刀', '夢', '桜', '炎', '風', '星', '影', '雨', '龍'];

const MANGA_TITLES = [
  'Marea de Tinta', 'El Último Ronin', 'Hojas de Otoño', 'Ciudad Neón', 'Cangrejo Celeste', 'Sombras de Edo',
  'Pétalos y Acero', 'La Torre Sin Fin', 'Café Kitsune', 'Cartógrafa Lunar', 'Ruta del Té', 'Ecos del Abismo',
  'Faro Carmesí', 'Archivo Prohibido', 'Viento del Norte', 'Jardín de Ceniza', 'Pluma de Grulla', 'Noche Eterna',
];
const ANIME_TITLES = [
  'Kani Quest', 'Tidebreakers', 'Ramen Samurai', 'Stellar Drift', 'Fox Lantern', 'Iron Blossom',
  'Moonlit Courier', 'Deep Current', 'Paper Dragons', 'Crimson Harbor', 'Silent Bell', 'Echo Garden',
];

const extensions: ExtensionMeta[] = [
  { id: 'demo.manga.tintaroja', name: 'Tinta Roja', type: 'manga', lang: 'es', version: '1.2.0', baseUrl: 'https://tintaroja.example', supportsLatest: true, isBuiltIn: true, enabled: true, sourceOrigin: 'native', description: 'Fuente demo de manga en español.' },
  { id: 'demo.manga.inkharbor', name: 'Ink Harbor', type: 'manga', lang: 'en', version: '0.9.3', baseUrl: 'https://inkharbor.example', supportsLatest: true, isBuiltIn: true, enabled: true, sourceOrigin: 'native', description: 'English demo manga source.' },
  { id: 'demo.manga.multiscan', name: 'MultiScan', type: 'manga', lang: 'all', version: '2.0.1', baseUrl: 'https://multiscan.example', supportsLatest: false, isBuiltIn: false, enabled: true, sourceOrigin: 'native' },
  { id: 'demo.anime.cinekani', name: 'Cine Kani', type: 'anime', lang: 'es', version: '1.0.4', baseUrl: 'https://cinekani.example', supportsLatest: true, isBuiltIn: true, enabled: true, sourceOrigin: 'native', description: 'Fuente demo de anime en español.' },
  { id: 'demo.anime.nightreel', name: 'Night Reel', type: 'anime', lang: 'en', version: '0.4.0', baseUrl: 'https://nightreel.example', supportsLatest: false, isBuiltIn: false, enabled: true, sourceOrigin: 'native' },
];

const extById = (id: string) => extensions.find((e) => e.id === id) ?? extensions[0];

function makeItem(sourceId: string, idx: number): MediaItem {
  const ext = extById(sourceId);
  const titles = ext.type === 'manga' ? MANGA_TITLES : ANIME_TITLES;
  const title = titles[idx % titles.length] + (idx >= titles.length ? ` ${Math.floor(idx / titles.length) + 1}` : '');
  const url = `/obra/${idx}`;
  const hue = (idx * 47 + (ext.type === 'anime' ? 180 : 10)) % 360;
  return {
    id: `${sourceId}::${url}`,
    sourceId,
    type: ext.type,
    url,
    title,
    thumbnailUrl: coverSvg(title, hue, GLYPHS[idx % GLYPHS.length]),
    author: ['Aoi Kanda', 'Rin Maeda', 'Studio Hama', 'Kenji Oda'][idx % 4],
    genres: [['Acción', 'Aventura'], ['Drama', 'Slice of Life'], ['Fantasía', 'Misterio'], ['Comedia', 'Romance']][idx % 4],
    status: (['ONGOING', 'COMPLETED', 'HIATUS', 'ONGOING'] as const)[idx % 4],
    lang: ext.lang,
  };
}

function pageOf(sourceId: string, page: number, offset = 0, query = ''): MediaPage {
  const size = 24;
  let items = Array.from({ length: size }, (_, i) => makeItem(sourceId, (page - 1) * size + i + offset));
  if (query) items = items.filter((it) => it.title.toLowerCase().includes(query.toLowerCase())).concat(makeItem(sourceId, 3));
  return { items, hasNextPage: !query && page < 4 };
}

function idxFromUrl(url: string): number {
  const m = url.match(/(\d+)/);
  return m ? Number(m[1]) : 0;
}

function chaptersFor(sourceId: string, mediaUrl: string): ChapterOrEpisode[] {
  const ext = extById(sourceId);
  const count = ext.type === 'manga' ? 28 : 12;
  return Array.from({ length: count }, (_, i) => {
    const n = count - i;
    return {
      id: `${sourceId}::${mediaUrl}/c/${n}`,
      sourceId,
      mediaUrl,
      url: `${mediaUrl}/c/${n}`,
      name: ext.type === 'manga' ? `Capítulo ${n}${n % 5 === 0 ? ' — La marea sube' : ''}` : `Episodio ${n}`,
      number: n,
      dateUpload: Date.now() - i * 86_400_000 * 6,
      scanlator: ext.type === 'manga' ? ['Kani Scans', 'Marea Fansub'][n % 2] : undefined,
    };
  });
}

const SAMPLE_CODE = `import { KaniyomiMangaSource } from '@sdk/base';
import type { ChapterOrEpisode, MangaPageImage, MediaItem, MediaPage } from '@shared/types';
import { DEFAULT_SUWAYOMI_URL } from './socialClient';

/**
 * Tinta Roja — ejemplo de fuente nativa (equivale a un ParsedHttpSource de Mihon).
 */
export default class TintaRoja extends KaniyomiMangaSource {
  readonly id = 'demo.manga.tintaroja';
  readonly name = 'Tinta Roja';
  readonly lang = 'es';
  readonly version = '1.2.0';
  readonly baseUrl = 'https://tintaroja.example';
  readonly supportsLatest = true;

  // Mihon: popularMangaRequest(page) + popularMangaParse(response)
  async getPopular(page = 1): Promise<MediaPage> {
    const $ = await this.fetchHtml(\`\${this.baseUrl}/populares?page=\${page}\`);
    const items: MediaItem[] = $('.manga-card').map((_, el) => {
      const url = $(el).find('a').attr('href') ?? '';
      return {
        id: this.makeMediaId(url),
        sourceId: this.id,
        type: 'manga',
        url,
        title: $(el).find('.title').text().trim(),
        thumbnailUrl: this.resolveUrl($(el).find('img').attr('data-src') ?? ''),
      } satisfies MediaItem;
    }).get();
    return { items, hasNextPage: $('.pagination .next').length > 0 };
  }

  // Mihon: latestUpdatesRequest + latestUpdatesParse
  async getLatest(page = 1): Promise<MediaPage> {
    return this.getPopular(page);
  }

  // Mihon: searchMangaRequest(page, query, filters) + searchMangaParse
  async search(query: string, page = 1): Promise<MediaPage> {
    const $ = await this.fetchHtml(\`\${this.baseUrl}/buscar?q=\${encodeURIComponent(query)}&page=\${page}\`);
    return { items: [], hasNextPage: false };
  }

  // Mihon: mangaDetailsParse(document)
  async getDetails(mediaUrl: string): Promise<MediaItem> {
    const $ = await this.fetchHtml(this.resolveUrl(mediaUrl));
    return {
      id: this.makeMediaId(mediaUrl),
      sourceId: this.id,
      type: 'manga',
      url: mediaUrl,
      title: $('h1').text().trim(),
      description: $('.synopsis').text().trim(),
      genres: $('.genres a').map((_, a) => $(a).text()).get(),
      status: 'ONGOING',
    };
  }

  // Mihon: chapterListParse(response)
  async getChaptersOrEpisodes(mediaUrl: string): Promise<ChapterOrEpisode[]> {
    const $ = await this.fetchHtml(this.resolveUrl(mediaUrl));
    return $('.chapter-list li').map((i, li) => ({
      id: \`\${this.id}::\${$(li).find('a').attr('href')}\`,
      sourceId: this.id,
      mediaUrl,
      url: $(li).find('a').attr('href') ?? '',
      name: $(li).find('.name').text().trim(),
      number: parseFloat($(li).attr('data-number') ?? '-1'),
    })).get();
  }

  // Mihon: pageListParse(document) (+ imageUrlParse)
  async getPageList(chapterUrl: string): Promise<MangaPageImage[]> {
    const $ = await this.fetchHtml(this.resolveUrl(chapterUrl));
    return $('.reader img').map((index, img) => ({
      index,
      imageUrl: this.resolveUrl($(img).attr('data-src') ?? ''),
      headers: this.defaultHeaders,
    })).get();
  }
}
`;

export function createMockApi(): KaniyomiApi {
  let settings: AppSettings = {
    preferredLangs: ['es', 'en'],
    readerMode: 'vertical',
    readerDirection: 'rtl',
    playerAutoNext: true,
    suwayomiEnabled: false,
    suwayomiUrl: DEFAULT_SUWAYOMI_URL,
    suwayomiToken: '',
    userExtensionsDir: '~/.config/kaniyomi/extensions',
    proxyPort: 0,
  };

  const library = new Map<string, LibraryEntry>();
  const progress = new Map<string, ProgressEntry>(); // key: mediaId|itemUrl

  // seed a cosy preview
  [makeItem('demo.manga.tintaroja', 1), makeItem('demo.manga.tintaroja', 4), makeItem('demo.anime.cinekani', 2), makeItem('demo.manga.inkharbor', 7)].forEach((it, i) => {
    library.set(it.id, {
      mediaId: it.id, sourceId: it.sourceId, type: it.type, url: it.url, title: it.title, thumbnailUrl: it.thumbnailUrl,
      author: it.author, status: it.status, category: 'Por defecto', addedAt: Date.now() - i * 3_600_000, lastUpdatedAt: Date.now() - i * 3_600_000,
    });
  });
  {
    const m = makeItem('demo.manga.tintaroja', 1);
    progress.set(`${m.id}|${m.url}/c/3`, { mediaId: m.id, sourceId: m.sourceId, type: 'manga', mediaTitle: m.title, mediaUrl: m.url, thumbnailUrl: m.thumbnailUrl, itemUrl: `${m.url}/c/3`, itemName: 'Capítulo 3', itemNumber: 3, position: 5, total: 14, completed: false, updatedAt: Date.now() - 40 * 60_000 });
    const a = makeItem('demo.anime.cinekani', 2);
    progress.set(`${a.id}|${a.url}/c/2`, { mediaId: a.id, sourceId: a.sourceId, type: 'anime', mediaTitle: a.title, mediaUrl: a.url, thumbnailUrl: a.thumbnailUrl, itemUrl: `${a.url}/c/2`, itemName: 'Episodio 2', itemNumber: 2, position: 312, total: 634, completed: false, updatedAt: Date.now() - 26 * 3_600_000 });
  }

  const repos: ExternalRepoConfig[] = [
    { id: 'keiyoushi', name: 'Keiyoushi (Mihon)', url: 'https://raw.githubusercontent.com/keiyoushi/extensions/repo/index.pb', type: 'manga', format: 'pb', enabled: true, addedAt: Date.now() },
    { id: 'yuzono', name: 'Yuzono (Aniyomi)', url: 'https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.min.json', type: 'anime', format: 'json', enabled: true, addedAt: Date.now() },
  ];

  const catalogFor = (repo: ExternalRepoConfig): ExternalRepoExtension[] => {
    const langs = ['es', 'en', 'all', 'pt-BR', 'ja', 'fr', 'id'];
    const names = repo.type === 'manga'
      ? ['MangaDex', 'TuMangaOnline', 'Comick', 'Asura Scans', 'LectorManga', 'Batoto', 'MangaPlus', 'Webtoons', 'Olympus Scans', 'Manhwaweb', 'Kagane', 'NHentai']
      : ['AnimeFLV', 'JKAnime', 'Gogoanime', 'AllAnime', 'AnimeOnlineNinja', 'Hianime', 'Monoschinos', 'TioAnime', 'AnimePahe', 'Jellyfin'];
    return Array.from({ length: repo.type === 'manga' ? 64 : 28 }, (_, i) => {
      const lang = langs[i % langs.length];
      const name = `${names[i % names.length]}${i >= names.length ? ` ${lang.toUpperCase()}` : ''}`;
      const pkg = `eu.kanade.tachiyomi.${repo.type === 'manga' ? '' : 'anime'}extension.${lang.replace('-', '')}.${names[i % names.length].toLowerCase().replace(/\s/g, '')}`;
      return {
        repoId: repo.id, repoName: repo.name, name, pkg, apk: `${pkg}-v1.4.${i}.apk`,
        apkUrl: `${repo.url.replace(/index\.(pb|min\.json)$/, '')}apk/${pkg}-v1.4.${i}.apk`,
        lang, version: `1.4.${i}`, code: 100 + i, nsfw: i % 11 === 10, type: repo.type,
        sources: [{ name, lang, id: String(1_000_000 + i * 7919), baseUrl: `https://${names[i % names.length].toLowerCase().replace(/\s/g, '')}.example` }],
      };
    });
  };

  const api: KaniyomiApi = {
    async getAppInfo() {
      return { name: 'Kaniyomi', version: '0.1.0', platform: 'web-preview', proxyBaseUrl: '', userExtensionsDir: settings.userExtensionsDir };
    },
    async getSettings() { return settings; },
    async updateSettings(patch) { settings = { ...settings, ...patch }; return settings; },
    async openExternalUrl(url) { window.open(url, '_blank', 'noopener'); },
    async openExtensionsFolder() { /* not available in preview */ },

    async listExtensions() { await wait(150); return extensions.map((e) => ({ ...e })); },
    async reloadExtensions() { await wait(500); return extensions.map((e) => ({ ...e })); },
    async toggleExtension(id, enabled) {
      const e = extensions.find((x) => x.id === id);
      if (e) e.enabled = enabled;
      return extensions.map((x) => ({ ...x }));
    },
    async getExtensionSourceCode(id) {
      await wait(200);
      return { filePath: `${settings.userExtensionsDir}/${id}.ts`, code: SAMPLE_CODE.replace(/demo\.manga\.tintaroja/g, id) };
    },
    async scaffoldExtension(input) {
      await wait(400);
      const meta: ExtensionMeta = { id: input.id, name: input.name, type: input.type, lang: input.lang, version: '0.0.1', baseUrl: input.baseUrl, supportsLatest: true, enabled: true, sourceOrigin: 'native', isBuiltIn: false };
      extensions.push(meta);
      return { filePath: `${settings.userExtensionsDir}/${input.id}.ts`, extension: meta };
    },
    async installSharedExtension(input) {
      await wait(250);
      return { filePath: `${settings.userExtensionsDir}/${input.fileName}` };
    },

    async getPopular(sourceId, page = 1) { await wait(); return pageOf(sourceId, page); },
    async getLatest(sourceId, page = 1) { await wait(); return pageOf(sourceId, page, 9); },
    async search(sourceId, query, page = 1) { await wait(); return pageOf(sourceId, page, 0, query); },
    async getDetails(sourceId, mediaUrl) {
      await wait(250);
      const it = makeItem(sourceId, idxFromUrl(mediaUrl));
      return {
        ...it,
        description:
          'En un puerto donde la marea trae historias olvidadas, una joven cartógrafa descubre que cada mapa que dibuja altera el mundo real. Acompañada por un cangrejo parlanchín con debilidad por el ramen, deberá navegar entre clanes rivales, mareas imposibles y la verdad sobre su propia tinta.\n\nVista previa sin backend: estos datos son sintéticos.',
        genres: [...(it.genres ?? []), 'Sobrenatural', 'Seinen'],
      };
    },
    async getChaptersOrEpisodes(sourceId, mediaUrl) { await wait(220); return chaptersFor(sourceId, mediaUrl); },
    async getMangaPages(_sourceId, chapterUrl) {
      await wait(300);
      const n = 14;
      const hue = (idxFromUrl(chapterUrl) * 37) % 360;
      return Array.from({ length: n }, (_, i) => ({ index: i, imageUrl: pageSvg(i + 1, n, hue) }));
    },
    async getAnimeVideos() {
      await wait(400);
      return [
        { url: 'https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8', quality: 'Auto (HLS)', server: 'Mux Test', isHls: true },
        { url: 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4', quality: '720p', server: 'MDN MP4' },
      ];
    },

    async runExtensionTest({ sourceId, step, query, targetUrl }) {
      const start = performance.now();
      try {
        let data: unknown;
        const ext = extById(sourceId);
        if (step === 'popular') data = await api.getPopular(sourceId, 1);
        else if (step === 'latest') data = await api.getLatest(sourceId, 1);
        else if (step === 'search') data = await api.search(sourceId, query || 'marea', 1);
        else if (step === 'details') data = await api.getDetails(sourceId, targetUrl || '/obra/1');
        else if (step === 'chapters') data = await api.getChaptersOrEpisodes(sourceId, targetUrl || '/obra/1');
        else data = ext.type === 'manga' ? await api.getMangaPages(sourceId, targetUrl || '/obra/1/c/1') : await api.getAnimeVideos(sourceId, targetUrl || '/obra/1/c/1');
        return { step, ok: true, durationMs: Math.round(performance.now() - start), data };
      } catch (e) {
        return { step, ok: false, durationMs: Math.round(performance.now() - start), error: String(e) };
      }
    },

    async getLibrary() { await wait(150); return [...library.values()].sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt); },
    async addToLibrary(item, category = 'Por defecto') {
      const entry: LibraryEntry = { mediaId: item.id, sourceId: item.sourceId, type: item.type, url: item.url, title: item.title, thumbnailUrl: item.thumbnailUrl, author: item.author, status: item.status, category, addedAt: Date.now(), lastUpdatedAt: Date.now(), ...(item.headers ? { headers: item.headers } : {}) };
      library.set(item.id, entry);
      return entry;
    },
    async removeFromLibrary(mediaId) { library.delete(mediaId); },
    async isInLibrary(mediaId) { return library.has(mediaId); },
    async getHistory(limit = 50) {
      await wait(120);
      return [...progress.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
    },
    async getProgressForMedia(mediaId) { return [...progress.values()].filter((p) => p.mediaId === mediaId); },
    async saveProgress(entry) {
      const full: ProgressEntry = { ...entry, updatedAt: Date.now() };
      progress.set(`${entry.mediaId}|${entry.itemUrl}`, full);
      const lib = library.get(entry.mediaId);
      if (lib) lib.lastUpdatedAt = Date.now();
      return full;
    },

    async listExternalRepos() { return repos.map((r) => ({ ...r })); },
    async addExternalRepo(input: { name: string; url: string; type: MediaType }) {
      const repo: ExternalRepoConfig = { id: `repo-${Date.now()}`, name: input.name, url: input.url, type: input.type, format: input.url.endsWith('.pb') ? 'pb' : 'json', enabled: true, addedAt: Date.now() };
      repos.push(repo);
      return repo;
    },
    async removeExternalRepo(repoId) {
      const i = repos.findIndex((r) => r.id === repoId);
      if (i >= 0) repos.splice(i, 1);
    },
    async fetchExternalRepoCatalog(repoId) {
      await wait(700);
      const repo = repos.find((r) => r.id === repoId);
      if (!repo) throw new Error('Repositorio no encontrado');
      return catalogFor(repo);
    },
    async testSuwayomiConnection() {
      await wait(600);
      return { ok: false, error: 'Vista previa web: el puente Suwayomi solo funciona dentro de la app de escritorio.' };
    },
    async installSuwayomiExtension() {
      await wait(400);
      return { ok: false, error: 'Vista previa web: requiere la app de escritorio conectada a Suwayomi.' };
    },
    async pingExtensions() {
      await wait(200);
      const now = Date.now();
      return extensions.map((e) => ({
        id: e.id,
        status: 'online' as const,
        latencyMs: 42,
        httpStatus: 200,
        message: 'Activa · 42 ms',
        checkedAt: now,
      }));
    },

    // Built-in updater (preview): pretends a signed v0.2.0 exists so the dialog can be designed.
    async checkForUpdates(): Promise<UpdateInfo> {
      await wait(700);
      const narrow = typeof window !== 'undefined' && window.matchMedia?.('(max-width: 767px)').matches;
      return {
        available: true,
        currentVersion: '0.1.0',
        latestVersion: '0.2.0',
        releaseName: 'Kaniyomi v0.2.0 — Marea alta',
        publishedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
        htmlUrl: 'https://github.com/WilkerDev1/kaniyomi/releases/tag/v0.2.0',
        platform: narrow ? 'android' : 'linux',
        assetName: narrow ? 'kaniyomi-0.2.0-arm64-v8a.apk' : 'kaniyomi_0.2.0_amd64.AppImage',
        assetUrl: 'https://github.com/WilkerDev1/kaniyomi/releases/download/v0.2.0/kaniyomi-preview.bin',
        sizeBytes: narrow ? 38_412_288 : 92_274_688,
        sha256: '9f2c4e7a1b3d5f60718293a4b5c6d7e8f9012a3b4c5d6e7f8091a2b3c4d5e6f7',
        signed: true,
        signature: 'preview-signature',
        releaseNotes: [
          '## Novedades',
          '- **Interfaz móvil** al estilo Mihon / Aniyomi con barra de navegación inferior.',
          '- Actualizador integrado con verificación de firma y `SHA-256`.',
          '- Selector de fuentes deslizable en Explorar.',
          '',
          '## Correcciones',
          '- El lector recuerda el ajuste de imagen por obra.',
          '- Los subtítulos ASS ya no se desincronizan al cambiar de servidor.',
          '',
          '### Notas',
          'Vista previa web: esta versión es ficticia y sirve para probar el diálogo.',
        ].join('\n'),
      };
    },
    async downloadAndInstallUpdate(input) {
      const total = 38_412_288;
      const emit = (detail: UpdateProgressEvent) =>
        window.dispatchEvent(new CustomEvent<UpdateProgressEvent>('kaniyomi:update-progress', { detail }));
      for (let i = 0; i <= 20; i++) {
        const downloaded = Math.round((total * i) / 20);
        emit({ stage: 'downloading', downloaded, total, percent: Math.round((downloaded / total) * 100) });
        await wait(110);
      }
      emit({ stage: 'verifying', downloaded: total, total, percent: 100, message: 'Comprobando SHA-256 y firma…' });
      await wait(900);
      emit({ stage: 'installing', downloaded: total, total, percent: 100 });
      await wait(700);
      emit({ stage: 'ready', downloaded: total, total, percent: 100 });
      return {
        ok: true,
        action: 'downloaded-only' as const,
        filePath: `~/Descargas/${input.assetName ?? 'kaniyomi-update.bin'}`,
        message: 'Vista previa web: la descarga es simulada, no se instaló nada.',
      };
    },
  };
  return api;
}
