/**
 * Mock-safe Kaniyomi API used only when `window.kaniyomi` is absent
 * (plain-browser preview through Vite). Everything is in-memory and synthetic.
 */
import type {
  ApkInstallProgress,
  AppSettings,
  BackupContents,
  BackupCreateResult,
  BackupParts,
  BackupRestoreSummary,
  CategoryEntry,
  ChapterOrEpisode,
  CustomExtensionRecord,
  DownloadTask,
  ExtensionMeta,
  ExternalRepoConfig,
  ExternalRepoExtension,
  KaniyomiApi,
  LibraryEntry,
  MediaItem,
  MediaPage,
  MediaType,
  ProgressEntry,
  RowResult,
  UpdateInfo,
  UpdateProgressEvent,
} from '@shared/types';
import { USUAL_PARTS, normalizeParts } from './backupParts';
import { copyTime, joinProgress } from './joinProgress';
import { createMockDiagnostics } from './mockDiagnostics';
import { assertMockConfigured, getMockPreferences, mockConfigurableSource, setMockPreference } from './mockSourcePreferences';
import { DEFAULT_ANIME_BRIDGE_URL, DEFAULT_SUWAYOMI_URL } from './socialClient';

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
  { ...mockConfigurableSource },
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

const SAMPLE_CODE = `import { KaniyomiMangaSource } from '@kaniyomi/extension-sdk';
import type { ChapterOrEpisode, MangaPageImage, MediaItem, MediaPage } from '@kaniyomi/types';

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

/** A copy made by the preview. */
interface PreviewCopy {
  kaniyomiPreview: 1;
  createdAt?: number;
  /** To try the screen with a copy of another app. */
  format?: BackupContents['format'];
  sourceNames?: Record<string, string>;
  library: LibraryEntry[];
  progress: ProgressEntry[];
  categories: CategoryEntry[];
  repos: ExternalRepoConfig[];
  bookmarks: Array<[string, string[]]>;
  tracking: BackupRestoreSummary['tracking'];
  settings?: unknown;
  sourceSettings?: unknown;
  logins?: unknown;
}

function readPreview(dataBase64: string): PreviewCopy {
  try {
    const data = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(dataBase64), (c) => c.charCodeAt(0)))) as PreviewCopy;
    if (data.kaniyomiPreview !== 1) throw new Error('unknown format');
    return { ...data, repos: data.repos ?? [], bookmarks: data.bookmarks ?? [], tracking: data.tracking ?? [] };
  } catch {
    throw new Error('La vista previa web solo restaura sus propias copias. Abre los .tachibk de Aniyomi o Mihon en la app.');
  }
}

/** As `ParsedBackup::keep_only` of the core. */
function keepOfPreview(copy: PreviewCopy, parts: BackupParts): PreviewCopy {
  const kept = parts.library ? copy.library : [];
  const inLibrary = new Set(kept.map((e) => e.mediaId));
  const wanted = (id: string) => parts.outside || inLibrary.has(id);
  return {
    ...copy,
    library: kept.map((e) => (parts.categories ? e : { ...e, category: 'Default' })),
    progress: parts.progress ? copy.progress.filter((p) => wanted(p.mediaId)) : [],
    categories: parts.categories ? copy.categories : [],
    repos: parts.repos ? copy.repos : [],
    bookmarks: parts.bookmarks ? copy.bookmarks.filter(([id]) => wanted(id)) : [],
    tracking: parts.tracking ? copy.tracking.filter((t) => wanted(t.localMediaId)) : [],
    settings: parts.settings ? copy.settings : undefined,
    sourceSettings: parts.sourceSettings ? copy.sourceSettings : undefined,
    logins: parts.logins ? copy.logins : undefined,
  };
}

/** Like Rust: one that fails does not stop the others. */
async function byRow<I, T>(rows: readonly I[], write: (row: I) => Promise<T>): Promise<Array<RowResult<T>>> {
  const out: Array<RowResult<T>> = [];
  for (const row of rows) out.push(await write(row).then((saved) => ({ saved }), (e: unknown) => ({ error: e instanceof Error ? e.message : String(e) })));
  return out;
}

export function createMockApi(): KaniyomiApi {
  const diagnostics = createMockDiagnostics('0.5.0');
  let settings: AppSettings = {
    preferredLangs: ['es', 'en'],
    readerMode: 'single',
    readerDirection: 'rtl',
    playerAutoNext: true,
    suwayomiEnabled: false,
    suwayomiUrl: DEFAULT_SUWAYOMI_URL,
    suwayomiToken: '',
    animeBridgeEnabled: true,
    animeBridgeUrl: DEFAULT_ANIME_BRIDGE_URL,
    animeBridgeToken: '',
    userExtensionsDir: '~/.config/kaniyomi/extensions',
    proxyPort: 0,
  };

  const library = new Map<string, LibraryEntry>();
  const progress = new Map<string, ProgressEntry>(); // key: mediaId|itemUrl

  /** Like Rust: a row of a copy joins the one that is here. */
  const joinRow = (here: ProgressEntry | undefined, copy: ProgressEntry): ProgressEntry => (here ? { ...copy, ...here, ...joinProgress(here, copy) } : copy);

  // seed a cosy preview
  [makeItem('demo.manga.tintaroja', 1), makeItem('demo.manga.tintaroja', 4), makeItem('demo.anime.cinekani', 2), makeItem('demo.manga.inkharbor', 7)].forEach((it, i) => {
    library.set(it.id, {
      mediaId: it.id, sourceId: it.sourceId, type: it.type, url: it.url, title: it.title, thumbnailUrl: it.thumbnailUrl,
      author: it.author, status: it.status, category: ['Leyendo', 'Default', 'Viendo', 'Pendiente'][i], addedAt: Date.now() - i * 3_600_000, lastUpdatedAt: Date.now() - i * 3_600_000,
    });
  });
  {
    const m = makeItem('demo.manga.tintaroja', 1);
    progress.set(`${m.id}|${m.url}/c/3`, { mediaId: m.id, sourceId: m.sourceId, type: 'manga', mediaTitle: m.title, mediaUrl: m.url, thumbnailUrl: m.thumbnailUrl, itemUrl: `${m.url}/c/3`, itemName: 'Capítulo 3', itemNumber: 3, position: 5, total: 14, completed: false, updatedAt: Date.now() - 40 * 60_000 });
    const a = makeItem('demo.anime.cinekani', 2);
    progress.set(`${a.id}|${a.url}/c/2`, { mediaId: a.id, sourceId: a.sourceId, type: 'anime', mediaTitle: a.title, mediaUrl: a.url, thumbnailUrl: a.thumbnailUrl, itemUrl: `${a.url}/c/2`, itemName: 'Episodio 2', itemNumber: 2, position: 312, total: 634, completed: false, updatedAt: Date.now() - 26 * 3_600_000 });
  }

  // Like the Rust core, the default category is not a row: titles without one store `Default`.
  let categorySeq = 0;
  const makeCategory = (name: string, type: MediaType, sortOrder: number): CategoryEntry => ({ id: ++categorySeq, name, type, sortOrder, hidden: false });
  const categories: CategoryEntry[] = [
    ...['Leyendo', 'Pendiente', 'Favoritos', 'Completado'].map((n, i) => makeCategory(n, 'manga', i)),
    ...['Viendo', 'Pendiente', 'En emisión', 'Completado'].map((n, i) => makeCategory(n, 'anime', i)),
  ];
  const categoriesOf = (type?: MediaType) =>
    categories
      .filter((c) => !type || c.type === type)
      .sort((a, b) => a.type.localeCompare(b.type) || a.sortOrder - b.sortOrder)
      .map((c) => ({ ...c }));
  const categoryById = (id: number) => {
    const c = categories.find((x) => x.id === id);
    if (!c) throw new Error('La categoría ya no existe');
    return c;
  };
  const checkedCategoryName = (raw: string, type: MediaType, ownId?: number) => {
    const name = raw.trim();
    if (!name) throw new Error('La categoría necesita un nombre');
    if (categories.some((c) => c.id !== ownId && c.type === type && c.name.toLowerCase() === name.toLowerCase())) {
      throw new Error(`Ya existe la categoría «${name}»`);
    }
    return name;
  };
  const moveEntries = (type: MediaType, from: string, to: string) => {
    for (const e of library.values()) if (e.type === type && e.category === from) e.category = to;
  };

  const custom = new Map<string, CustomExtensionRecord>();

  const MB = 1024 * 1024;
  const PAGE_BYTES = 420 * 1024;
  let chapterCacheBytes = 184 * MB;
  const downloads = new Map<string, DownloadTask>();
  {
    const m = makeItem('demo.manga.tintaroja', 1);
    [1, 2].forEach((n) => {
      const id = `${m.id}|${m.url}/c/${n}`;
      downloads.set(id, { id, mediaId: m.id, sourceId: m.sourceId, type: 'manga', mediaTitle: m.title, mediaUrl: m.url, itemUrl: `${m.url}/c/${n}`, itemName: `Capítulo ${n}`, status: 'completed', progress: 14, total: 14, bytesDownloaded: 14 * PAGE_BYTES, localPath: `demo/${n}`, createdAt: Date.now() - n * 3_600_000 });
    });
  }
  const emitDownload = (task: DownloadTask) => window.dispatchEvent(new CustomEvent<DownloadTask>('kaniyomi:download-progress', { detail: { ...task } }));
  let downloading = false;
  /** One task at a time, like a phone on mobile data: enough to watch the queue move. */
  const pumpDownloads = async () => {
    if (downloading) return;
    downloading = true;
    for (let task = nextQueued(); task; task = nextQueued()) {
      task.status = 'downloading';
      while (task.progress < task.total && downloads.get(task.id) === task) {
        await wait(220);
        task.progress += 1;
        task.bytesDownloaded += PAGE_BYTES;
        if (task.progress === task.total) Object.assign(task, { status: 'completed', localPath: `demo/${encodeURIComponent(task.itemUrl)}` });
        if (downloads.get(task.id) === task) emitDownload(task);
      }
    }
    downloading = false;
  };
  const nextQueued = () => [...downloads.values()].find((t) => t.status === 'queued');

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

  /** Same id the repository lists for the package, so it stops showing as available. */
  const numericIdOf = (pkg: string) => repos.flatMap(catalogFor).find((e) => e.pkg === pkg)?.sources[0]?.id ?? '1';

  const api: KaniyomiApi = {
    async getAppInfo() {
      return { name: 'Kaniyomi', version: '0.5.0', platform: 'web-preview', proxyBaseUrl: '', userExtensionsDir: settings.userExtensionsDir };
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
      const filePath = `${settings.userExtensionsDir}/${input.fileName}`;
      const field = (name: string) => new RegExp(`\\b${name}\\s*[=:]\\s*['"]([^'"]+)['"]`).exec(input.code)?.[1];
      const id = field('id') ?? input.fileName.replace(/\.[cm]?[jt]s$/, '');
      if (extensions.some((e) => e.id === id && e.isBuiltIn)) return { filePath };
      const extension: ExtensionMeta = {
        id,
        name: field('name') ?? id,
        type: /KaniyomiAnimeSource/.test(input.code) ? 'anime' : 'manga',
        lang: field('lang') ?? 'all',
        version: field('version') ?? '1.0.0',
        baseUrl: field('baseUrl') ?? '',
        supportsLatest: true,
        isBuiltIn: false,
        enabled: true,
        sourceOrigin: 'native',
        filePath,
      };
      const at = extensions.findIndex((e) => e.id === id);
      if (at >= 0) extensions[at] = extension;
      else extensions.push(extension);
      custom.set(id, { id, fileName: input.fileName, code: input.code, enabled: true });
      return { filePath, extension: { ...extension } };
    },
    async getInstalledCustomExtensions() {
      return [...custom.values()].map((c) => ({ ...c, enabled: extensions.find((e) => e.id === c.id)?.enabled !== false }));
    },
    async uninstallExtension(id) {
      await wait(200);
      const i = extensions.findIndex((e) => e.id === id);
      if (i < 0) return;
      if (extensions[i].isBuiltIn || extensions[i].sourceOrigin === 'aniyomi-bridge') extensions[i].enabled = false;
      else extensions.splice(i, 1);
      custom.delete(id);
    },

    async getPopular(sourceId, page = 1) { await wait(); assertMockConfigured(sourceId); return pageOf(sourceId, page); },
    async getLatest(sourceId, page = 1) { await wait(); assertMockConfigured(sourceId); return pageOf(sourceId, page, 9); },
    async search(sourceId, query, page = 1) { await wait(); assertMockConfigured(sourceId); return pageOf(sourceId, page, 0, query); },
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
    async addToLibrary(item, category = 'Default', addedAt, lastUpdatedAt) {
      const now = Date.now();
      const old = library.get(item.id);
      // Like Rust: a date only counts when it is a real one in the past; an existing row keeps its own.
      const past = (at?: number) => (at && at > 0 && at <= now ? at : now);
      const kept = old?.addedAt ?? past(addedAt);
      // Like Rust: an update without some detail (the source failed) keeps the one saved.
      const keep = <T,>(next: T | undefined, prev: T | undefined): T | undefined => (next === undefined || next === null || (next as unknown) === '' ? prev : next);
      const headers = item.headers && Object.keys(item.headers).length ? item.headers : old?.headers;
      const entry: LibraryEntry = {
        mediaId: item.id,
        sourceId: item.sourceId,
        type: item.type,
        url: item.url,
        title: item.title,
        thumbnailUrl: keep(item.thumbnailUrl, old?.thumbnailUrl),
        author: keep(item.author, old?.author),
        status: keep(item.status, old?.status),
        category: category || 'Default',
        addedAt: kept,
        lastUpdatedAt: old ? now : past(lastUpdatedAt),
        ...(headers ? { headers } : {}),
      };
      library.set(item.id, entry);
      return entry;
    },
    async removeFromLibrary(mediaId) { library.delete(mediaId); },
    async clearLibrary() {
      library.clear();
      progress.clear();
      categories.length = 0;
    },
    async addLibraryRows(rows) { return byRow(rows, (r) => api.addToLibrary(r.item, r.category, r.addedAt, r.lastUpdatedAt)); },
    async isInLibrary(mediaId) { return library.has(mediaId); },
    async setLibraryCategory(mediaId, category) {
      const entry = library.get(mediaId);
      if (!entry) throw new Error('El título no está en la biblioteca');
      entry.category = category.trim() || 'Default';
      return { ...entry };
    },
    async getHistory(limit = 50, type) {
      await wait(120);
      return [...progress.values()].filter((p) => !type || p.type === type).sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
    },
    async getProgressPage(after = 0, limit = 1000) {
      const all = [...progress.values()];
      const end = after + limit;
      return { entries: all.slice(after, end), next: end < all.length ? end : null, unreadable: [] };
    },
    async getProgressForMedia(mediaId) { return [...progress.values()].filter((p) => p.mediaId === mediaId); },
    async saveProgress({ updatedAt, reset, merge, ...entry }) {
      const key = `${entry.mediaId}|${entry.itemUrl}`;
      const here = progress.get(key);
      const dated = updatedAt !== undefined && updatedAt > 0;
      let full: ProgressEntry;
      if (merge) full = joinRow(here, { ...entry, updatedAt: copyTime(updatedAt) });
      else {
        full = { ...entry, completed: entry.completed || (!dated && !reset && Boolean(here?.completed)), updatedAt: dated ? updatedAt : Date.now() };
        if (here && here.updatedAt > full.updatedAt && !reset) return { ...here };
      }
      progress.set(key, full);
      const lib = library.get(entry.mediaId);
      if (lib) lib.lastUpdatedAt = Math.max(lib.lastUpdatedAt, full.updatedAt);
      return { ...full };
    },
    async saveProgressRows(entries) { return byRow(entries, (e) => api.saveProgress(e)); },
    async deleteHistoryEntry(mediaId, itemUrl) {
      for (const [key, p] of progress) if (p.mediaId === mediaId && (!itemUrl || p.itemUrl === itemUrl)) progress.delete(key);
    },
    async carryProgress(entry, guard) {
      const key = `${entry.mediaId}|${entry.itemUrl}`;
      const here = progress.get(key);
      const written =
        !here ||
        (!here.completed && here.updatedAt <= guard.notAfter && guard.sourceUpdatedAt !== undefined && (entry.completed || here.updatedAt < guard.sourceUpdatedAt));
      if (written) {
        const now = Date.now();
        const at = guard.at !== undefined && Number.isFinite(guard.at) && guard.at > 0 ? Math.min(guard.at, now) : now;
        progress.set(key, { ...entry, updatedAt: at });
        const lib = library.get(entry.mediaId);
        if (lib) lib.lastUpdatedAt = Date.now();
      }
      return { written, entry: { ...progress.get(key)! } };
    },
    async deleteProgressIfUnchanged(mediaId, itemUrl, updatedAt) {
      const key = `${mediaId}|${itemUrl}`;
      if (progress.get(key)?.updatedAt !== updatedAt) return false;
      progress.delete(key);
      return true;
    },
    async deleteProgressRows(rows) {
      const unchanged = rows.filter(([mediaId, itemUrl, updatedAt]) => progress.get(`${mediaId}|${itemUrl}`)?.updatedAt === updatedAt);
      for (const [mediaId, itemUrl] of unchanged) progress.delete(`${mediaId}|${itemUrl}`);
      return unchanged.length;
    },
    async clearHistory(type) {
      for (const [key, p] of progress) if (!type || p.type === type) progress.delete(key);
    },

    async listCategories(type) { await wait(90); return categoriesOf(type); },
    async createCategory({ name, type }) {
      const category = makeCategory(checkedCategoryName(name, type), type, Math.max(-1, ...categoriesOf(type).map((c) => c.sortOrder)) + 1);
      categories.push(category);
      return { ...category };
    },
    async updateCategory({ id, name, hidden, sortOrder }) {
      const category = categoryById(id);
      if (name !== undefined) {
        const next = checkedCategoryName(name, category.type, id);
        moveEntries(category.type, category.name, next);
        category.name = next;
      }
      if (hidden !== undefined) category.hidden = hidden;
      if (sortOrder !== undefined) category.sortOrder = sortOrder;
      return { ...category };
    },
    async deleteCategory(id) {
      const category = categoryById(id);
      moveEntries(category.type, category.name, 'Default');
      categories.splice(categories.indexOf(category), 1);
    },
    async reorderCategories(type, orderedIds) {
      orderedIds.forEach((id, i) => { categoryById(id).sortOrder = i; });
      return categoriesOf(type);
    },

    // The preview's copies are JSON: real .tachibk files (gzip + protobuf) need the Rust core.
    async createBackup({ parts: picked = USUAL_PARTS, ...extras } = {}): Promise<BackupCreateResult> {
      await wait(400);
      const parts = normalizeParts(picked);
      const copy = keepOfPreview(
        {
          kaniyomiPreview: 1,
          createdAt: Date.now(),
          library: [...library.values()],
          progress: [...progress.values()],
          categories: categories.map((c) => ({ ...c })),
          repos: repos.map((r) => ({ ...r })),
          bookmarks: Object.entries(extras.bookmarks ?? {}).map(([id, urls]) => [id, [...urls]]),
          tracking: (extras.tracking ?? []) as PreviewCopy['tracking'],
          settings: extras.settings,
          sourceSettings: extras.sourceSettings,
          logins: extras.logins,
        },
        parts,
      );
      const bytes = new TextEncoder().encode(JSON.stringify(copy));
      const count = (type: MediaType) => copy.library.filter((e) => e.type === type).length;
      return {
        fileName: `kaniyomi-${Date.now()}.tachibk`,
        dataBase64: btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join('')),
        mangaCount: count('manga'),
        animeCount: count('anime'),
        categoriesCount: copy.categories.length,
        bookmarksLeftOut: 0,
      };
    },
    async inspectBackup({ dataBase64 }) {
      await wait(300);
      const copy = readPreview(dataBase64);
      const inLibrary = new Set(copy.library.map((e) => e.mediaId));
      const read = copy.progress.filter((p) => !inLibrary.has(p.mediaId));
      const sources = new Map<string, BackupContents['sources'][number]>();
      for (const { sourceId, type } of [...copy.library, ...new Map(read.map((p) => [p.mediaId, p])).values()]) {
        const entry = sources.get(sourceId) ?? { sourceId, type, name: copy.sourceNames?.[sourceId] ?? '', titles: 0 };
        sources.set(sourceId, { ...entry, titles: entry.titles + 1 });
      }
      return {
        format: copy.format ?? 'kaniyomi',
        createdAt: copy.createdAt,
        manga: copy.library.filter((e) => e.type === 'manga').length,
        anime: copy.library.filter((e) => e.type === 'anime').length,
        outside: new Set(read.map((p) => p.mediaId)).size,
        progress: copy.progress.length,
        bookmarks: copy.bookmarks.reduce((n, [, urls]) => n + urls.length, 0),
        tracking: copy.tracking.length,
        categories: copy.categories.length,
        repos: copy.repos.length,
        settings: copy.settings !== undefined,
        sourceSettings: Object.keys(copy.sourceSettings ?? {}).length,
        logins: Object.keys(copy.logins ?? {}),
        foreignSettings: copy.format !== undefined && copy.format !== 'kaniyomi',
        damaged: 0,
        sources: [...sources.values()],
      };
    },
    async restoreBackup({ dataBase64, parts = USUAL_PARTS }) {
      await wait(600);
      const data = keepOfPreview(readPreview(dataBase64), normalizeParts(parts));
      const libraryWasEmpty = library.size === 0;
      for (const e of data.library) {
        const here = library.get(e.mediaId);
        library.set(e.mediaId, here ? { ...e, ...here, category: here.category === 'Default' ? e.category : here.category } : e);
      }
      for (const p of data.progress) {
        const key = `${p.mediaId}|${p.itemUrl}`;
        progress.set(key, joinRow(progress.get(key), p));
      }
      const missing = data.categories.filter((c) => !categories.some((x) => x.type === c.type && x.name === c.name));
      missing.forEach((c) => categories.push(makeCategory(c.name, c.type, c.sortOrder)));
      const newRepos = data.repos.filter((r) => !repos.some((x) => x.url === r.url));
      repos.push(...newRepos);
      return {
        format: data.format ?? 'kaniyomi',
        mangaCount: data.library.filter((e) => e.type === 'manga').length,
        animeCount: data.library.filter((e) => e.type === 'anime').length,
        categoriesCount: missing.length,
        progressCount: data.progress.length,
        sourcesMapped: new Set(data.library.map((e) => e.sourceId)).size,
        warnings: [],
        skippedTitles: 0,
        skippedItems: 0,
        skippedChapters: 0,
        skipped: [],
        skippedUnlisted: 0,
        reposCount: newRepos.length,
        restoredIds: [...new Set([...data.library, ...data.progress].map((e) => e.mediaId))],
        libraryWasEmpty,
        bookmarks: data.bookmarks,
        tracking: data.tracking,
        settings: data.settings,
        sourceSettings: data.sourceSettings,
        logins: data.logins,
      };
    },

    async listDownloads() { await wait(80); return [...downloads.values()].map((t) => ({ ...t })); },
    async enqueueDownload({ pages, videoUrl: _videoUrl, headers: _headers, ...item }) {
      const id = `${item.mediaId}|${item.itemUrl}`;
      const existing = downloads.get(id);
      if (existing && existing.status !== 'failed') return { ...existing };
      const task: DownloadTask = { ...item, id, status: 'queued', progress: 0, total: pages?.length || (item.type === 'anime' ? 40 : 14), bytesDownloaded: 0, createdAt: Date.now() };
      downloads.set(id, task);
      emitDownload(task);
      void pumpDownloads();
      return { ...task };
    },
    async cancelDownload(id) { downloads.delete(id); },
    async clearDownloads(status = 'all', mediaId, ids) {
      for (const [id, t] of downloads) if ((status === 'all' || t.status === status) && (!mediaId || t.mediaId === mediaId) && (!ids || ids.includes(id))) downloads.delete(id);
    },
    async getBackupSourceNames() { return {}; },
    async getStorageStats() {
      await wait(120);
      return {
        dataDir: '~/.local/share/kaniyomi',
        cacheBytes: chapterCacheBytes,
        downloadsBytes: [...downloads.values()].reduce((sum, t) => sum + t.bytesDownloaded, 0),
        dbBytes: 2.4 * MB,
        availableBytes: 48_211 * MB,
        totalBytes: 119_276 * MB,
      };
    },
    async clearChapterCache() {
      await wait(300);
      const freedBytes = chapterCacheBytes;
      chapterCacheBytes = 0;
      return { freedBytes };
    },

    async getPlayerCapabilities() { return { available: false, backend: 'webview' }; },
    async playNativeVideo() {
      return { ok: false, positionSec: 0, durationSec: 0, completed: false, backend: 'webview', error: 'Vista previa web: no hay reproductor nativo.' };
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

    // APK extensions: only a phone can load them. The preview acts as one so the flow can be seen.
    async installApkExtension(input) {
      const report = (detail: Omit<ApkInstallProgress, 'pkg'>) =>
        window.dispatchEvent(new CustomEvent<ApkInstallProgress>('kaniyomi:apk-install-progress', { detail: { pkg: input.pkg, ...detail } }));
      const total = 1_480_000;
      await wait(20); // the real events also arrive after the call returns
      for (const received of [0, 420_000, 1_050_000]) {
        report({ stage: 'download', received, total: received ? total : null });
        await wait(350);
      }
      report({ stage: 'verify' });
      await wait(350);
      report({ stage: 'load' });
      await wait(500);
      if (!input.apkUrl || !input.pkg) return { ok: false, installed: false, sources: [], error: 'Falta la dirección o el paquete del APK.' };
      const source: ExtensionMeta = {
        id: `apk-${input.type}::${input.pkg}::${numericIdOf(input.pkg)}`,
        name: input.name,
        type: input.type,
        lang: input.lang ?? 'all',
        version: input.version ?? '1.0.0',
        baseUrl: `https://${input.pkg.split('.').at(-1)}.example`,
        iconUrl: input.iconUrl,
        supportsLatest: true,
        isBuiltIn: false,
        enabled: true,
        sourceOrigin: 'apk',
        apkPkg: input.pkg,
      };
      const at = extensions.findIndex((e) => e.id === source.id);
      if (at >= 0) extensions[at] = source;
      else extensions.push(source);
      return { ok: true, installed: true, sources: [{ ...source }], message: 'Vista previa web: la instalación es simulada.' };
    },
    async uninstallApkExtension(pkg) {
      await wait(200);
      for (let i = extensions.length - 1; i >= 0; i--) if (extensions[i].sourceOrigin === 'apk' && extensions[i].apkPkg === pkg) extensions.splice(i, 1);
    },
    async listApkExtensions() {
      await wait(90);
      return extensions.filter((e) => e.sourceOrigin === 'apk').map((e) => ({ ...e }));
    },
    async getSourcePreferences(sourceId) {
      await wait(120);
      return getMockPreferences(sourceId);
    },
    async setSourcePreference(sourceId, id, value) {
      await wait(200);
      return setMockPreference(sourceId, id, value);
    },
    async minimizeAndroidApp() { /* a browser tab cannot minimize itself */ },
    async setSystemBars() { /* a browser tab has no system bars */ },

    async testSuwayomiConnection() {
      await wait(600);
      return { ok: false, error: 'Vista previa web: el puente Suwayomi solo funciona dentro de la app de escritorio.' };
    },
    async installSuwayomiExtension() {
      await wait(400);
      return { ok: false, error: 'Vista previa web: requiere la app de escritorio conectada a Suwayomi.' };
    },
    // Simulated like the APKs, so the flow can be seen.
    async testAnimeBridge() {
      await wait(600);
      return { ok: true, version: 'kaniyomi-anime-bridge 0.1.0', sourceCount: extensions.filter((e) => e.sourceOrigin === 'aniyomi-bridge').length };
    },
    async installAnimeBridgeExtension(input) {
      await wait(1200);
      if (!input.apkUrl || !input.pkg) return { ok: false, pkg: input.pkg, sources: [], error: 'Falta la dirección o el paquete del APK.' };
      const id = `aniyomi-bridge::${numericIdOf(input.pkg)}`;
      const at = extensions.findIndex((e) => e.id === id);
      const source: ExtensionMeta = {
        id,
        name: input.name ?? input.pkg,
        type: 'anime',
        lang: input.lang ?? 'all',
        version: input.version ?? '1.0.0',
        baseUrl: `https://${input.pkg.split('.').at(-1)}.example`,
        iconUrl: input.iconUrl,
        supportsLatest: true,
        isBuiltIn: false,
        enabled: extensions[at]?.enabled ?? true,
        sourceOrigin: 'aniyomi-bridge',
        apkPkg: input.pkg,
      };
      if (at >= 0) extensions[at] = source;
      else extensions.push(source);
      return { ok: true, pkg: input.pkg, sources: [{ ...source }] };
    },
    async uninstallAnimeBridgeExtension(pkg) {
      await wait(400);
      for (let i = extensions.length - 1; i >= 0; i--) if (extensions[i].sourceOrigin === 'aniyomi-bridge' && extensions[i].apkPkg === pkg) extensions.splice(i, 1);
    },
    async pingExtensions(extraTargets = []) {
      await wait(200);
      const now = Date.now();
      const ids = new Set([...extensions.filter((e) => e.enabled !== false), ...extraTargets].map((t) => t.id));
      return [...ids].map((id) => ({
        id,
        status: 'online' as const,
        latencyMs: 42,
        httpStatus: 200,
        message: 'Activa · 42 ms',
        checkedAt: now,
        source: 'probe' as const,
      }));
    },
    async getHostCooldowns() {
      return [];
    },
    async clearHostCooldown() {},

    // Built-in updater (preview): pretends a signed v0.5.0 exists so the dialog can be designed.
    async checkForUpdates(): Promise<UpdateInfo> {
      await wait(700);
      const narrow = typeof window !== 'undefined' && window.matchMedia?.('(max-width: 839px)').matches;
      return {
        available: true,
        currentVersion: '0.5.0',
        latestVersion: '0.5.0',
        releaseName: 'Kaniyomi v0.5.0 — Marea alta',
        publishedAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
        htmlUrl: 'https://github.com/WilkerDev1/kaniyomi/releases/tag/v0.5.0',
        platform: narrow ? 'android' : 'linux',
        assetName: narrow ? 'kaniyomi-0.5.0-arm64-v8a.apk' : 'kaniyomi_0.5.0_amd64.AppImage',
        assetUrl: 'https://github.com/WilkerDev1/kaniyomi/releases/download/v0.5.0/kaniyomi-preview.bin',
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
    // The browser's own storage is enough here.
    journalWrite: async () => undefined,
    journalRead: async () => [],
    logDiagnostics: diagnostics.logDiagnostics,
    getDiagnosticsStatus: diagnostics.getDiagnosticsStatus,
    setDiagnosticsConfig: diagnostics.setDiagnosticsConfig,
    exportDiagnostics: diagnostics.exportDiagnostics,
    shareDiagnostics: diagnostics.shareDiagnostics,
    async saveFile() { throw new Error('Vista previa web: el archivo se descarga.'); },
    clearDiagnostics: diagnostics.clearDiagnostics,
  };
  return api;
}
