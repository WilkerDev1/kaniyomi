export type MediaType = 'manga' | 'anime';
export type LangCode = 'es' | 'en' | 'all' | 'ja' | string;

export type MediaStatus =
  | 'UNKNOWN'
  | 'ONGOING'
  | 'COMPLETED'
  | 'LICENSED'
  | 'HIATUS'
  | 'CANCELLED';

export interface ExtensionMeta {
  id: string;
  name: string;
  type: MediaType;
  lang: LangCode;
  version: string;
  baseUrl: string;
  iconUrl?: string;
  description?: string;
  supportsLatest: boolean;
  nsfw?: boolean;
  isBuiltIn?: boolean;
  enabled?: boolean;
  filePath?: string;
  sourceOrigin?: 'native' | 'suwayomi';
}

export interface MediaItem {
  id: string; // stable unique key: `${sourceId}::${url}`
  sourceId: string;
  type: MediaType;
  url: string;
  title: string;
  thumbnailUrl?: string;
  author?: string;
  artist?: string;
  description?: string;
  genres?: string[];
  status?: MediaStatus;
  lang?: LangCode;
  headers?: Record<string, string>;
}

export interface MediaPage {
  items: MediaItem[];
  hasNextPage: boolean;
}

export interface ChapterOrEpisode {
  id: string;
  sourceId: string;
  mediaUrl: string;
  url: string;
  name: string;
  number: number;
  dateUpload?: number;
  scanlator?: string;
  lang?: LangCode;
}

export interface MangaPageImage {
  index: number;
  imageUrl: string;
  headers?: Record<string, string>;
}

export interface SubtitleTrack {
  url: string;
  lang: string;
  label: string;
}

export interface VideoSource {
  url: string;
  quality: string;
  server?: string;
  isHls?: boolean;
  headers?: Record<string, string>;
  subtitles?: SubtitleTrack[];
}

export interface LibraryEntry {
  mediaId: string;
  sourceId: string;
  type: MediaType;
  url: string;
  title: string;
  thumbnailUrl?: string;
  author?: string;
  status?: MediaStatus;
  category: string;
  addedAt: number;
  lastUpdatedAt: number;
  unreadCount?: number;
  /** Request headers the source attached to the saved item (absent for synced/shared entries). */
  headers?: Record<string, string>;
}

export interface ProgressEntry {
  mediaId: string;
  sourceId: string;
  type: MediaType;
  mediaTitle: string;
  mediaUrl: string;
  thumbnailUrl?: string;
  itemUrl: string;
  itemName: string;
  itemNumber: number;
  /** For manga: 0-based page index; for anime: playback seconds */
  position: number;
  /** For manga: total pages; for anime: duration seconds */
  total: number;
  completed: boolean;
  updatedAt: number;
  /** Request headers of the media item, so its cover loads like it did in the source. */
  headers?: Record<string, string>;
}

export interface ExternalRepoConfig {
  id: string;
  name: string;
  url: string;
  type: MediaType;
  format: 'pb' | 'json';
  enabled: boolean;
  addedAt: number;
}

export interface ExternalRepoExtension {
  repoId: string;
  repoName: string;
  name: string;
  pkg: string;
  apk: string;
  apkUrl: string;
  iconUrl?: string;
  lang: string;
  version: string;
  code: number;
  nsfw: boolean;
  type: MediaType;
  sources: Array<{
    name: string;
    lang: string;
    id: string;
    baseUrl: string;
  }>;
}

export interface AppSettings {
  preferredLangs: LangCode[];
  readerMode: 'vertical' | 'single' | 'double';
  readerDirection: 'ltr' | 'rtl';
  playerAutoNext: boolean;
  suwayomiEnabled: boolean;
  suwayomiUrl: string;
  /** Session token sent to `suwayomiUrl` when it is a sync server's authenticated bridge; '' otherwise. */
  suwayomiToken: string;
  userExtensionsDir: string;
  proxyPort: number;
}

export interface ExtensionTestResult {
  step: 'popular' | 'latest' | 'search' | 'details' | 'chapters' | 'content';
  ok: boolean;
  durationMs: number;
  data?: unknown;
  error?: string;
}

export interface ScaffoldExtensionInput {
  name: string;
  id: string;
  type: MediaType;
  lang: 'es' | 'en' | 'all';
  baseUrl: string;
}

export type ExtensionHealthState = 'online' | 'degraded' | 'offline' | 'unknown';

export interface ExtensionHealth {
  id: string;
  status: ExtensionHealthState;
  latencyMs: number;
  httpStatus?: number;
  message?: string;
  checkedAt: number;
}

export interface UpdateInfo {
  available: boolean;
  currentVersion: string;
  latestVersion: string;
  releaseName?: string;
  releaseNotes: string;
  publishedAt?: string;
  htmlUrl: string;
  platform: string;
  assetName?: string;
  assetUrl?: string;
  sizeBytes?: number;
  sha256?: string;
  signature?: string;
  signed?: boolean;
  error?: string;
}

export interface UpdateProgressEvent {
  stage: 'downloading' | 'verifying' | 'installing' | 'ready' | 'error';
  downloaded: number;
  total: number;
  percent: number;
  message?: string;
}

export interface UpdateInstallResult {
  ok: boolean;
  action: 'relaunched' | 'installer-launched' | 'android-installer' | 'downloaded-only';
  filePath?: string;
  message: string;
}

export interface KaniyomiApi {
  // App & environment
  getAppInfo(): Promise<{
    name: string;
    version: string;
    platform: string;
    proxyBaseUrl: string;
    userExtensionsDir: string;
  }>;
  getSettings(): Promise<AppSettings>;
  updateSettings(patch: Partial<AppSettings>): Promise<AppSettings>;
  openExternalUrl(url: string): Promise<void>;
  openExtensionsFolder(): Promise<void>;

  // Native (+ optional Suwayomi) Extensions
  listExtensions(): Promise<ExtensionMeta[]>;
  reloadExtensions(): Promise<ExtensionMeta[]>;
  toggleExtension(id: string, enabled: boolean): Promise<ExtensionMeta[]>;
  getExtensionSourceCode(id: string): Promise<{ filePath: string; code: string }>;
  scaffoldExtension(input: ScaffoldExtensionInput): Promise<{ filePath: string; extension: ExtensionMeta }>;
  installSharedExtension(input: { fileName: string; code: string }): Promise<{ filePath: string; extension?: ExtensionMeta }>;

  // Source operations (unified Manga & Anime)
  getPopular(sourceId: string, page?: number): Promise<MediaPage>;
  getLatest(sourceId: string, page?: number): Promise<MediaPage>;
  search(sourceId: string, query: string, page?: number): Promise<MediaPage>;
  getDetails(sourceId: string, mediaUrl: string): Promise<MediaItem>;
  getChaptersOrEpisodes(sourceId: string, mediaUrl: string): Promise<ChapterOrEpisode[]>;
  getMangaPages(sourceId: string, chapterUrl: string): Promise<MangaPageImage[]>;
  getAnimeVideos(sourceId: string, episodeUrl: string): Promise<VideoSource[]>;

  // Extension Studio testing
  runExtensionTest(params: {
    sourceId: string;
    step: ExtensionTestResult['step'];
    query?: string;
    targetUrl?: string;
  }): Promise<ExtensionTestResult>;

  // Library & History & Progress
  getLibrary(): Promise<LibraryEntry[]>;
  addToLibrary(item: MediaItem, category?: string): Promise<LibraryEntry>;
  removeFromLibrary(mediaId: string): Promise<void>;
  isInLibrary(mediaId: string): Promise<boolean>;
  getHistory(limit?: number): Promise<ProgressEntry[]>;
  getProgressForMedia(mediaId: string): Promise<ProgressEntry[]>;
  saveProgress(entry: Omit<ProgressEntry, 'updatedAt'>): Promise<ProgressEntry>;

  // External Mihon (index.pb) & Aniyomi (index.min.json) Repositories
  listExternalRepos(): Promise<ExternalRepoConfig[]>;
  addExternalRepo(input: { name: string; url: string; type: MediaType }): Promise<ExternalRepoConfig>;
  removeExternalRepo(repoId: string): Promise<void>;
  fetchExternalRepoCatalog(repoId: string): Promise<ExternalRepoExtension[]>;

  // Optional Suwayomi Bridge check & 1-click extension install + live health ping
  testSuwayomiConnection(url: string, token?: string): Promise<{ ok: boolean; version?: string; sourceCount?: number; error?: string }>;
  installSuwayomiExtension(pkgName: string): Promise<{ ok: boolean; name?: string; error?: string }>;
  pingExtensions(): Promise<ExtensionHealth[]>;

  // Built-in Mihon/Aniyomi-style auto-updater (Desktop Linux/Windows + Android)
  checkForUpdates(): Promise<UpdateInfo>;
  downloadAndInstallUpdate(input: {
    assetUrl: string;
    assetName?: string;
    expectedSha256?: string;
    signature?: string;
  }): Promise<UpdateInstallResult>;
}

declare global {
  interface Window {
    kaniyomi: KaniyomiApi;
  }
}
