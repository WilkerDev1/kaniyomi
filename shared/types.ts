export type MediaType = 'manga' | 'anime';
export type LangCode = 'es' | 'en' | 'all' | 'ja' | string;

export type MediaStatus =
  | 'UNKNOWN'
  | 'ONGOING'
  | 'COMPLETED'
  | 'LICENSED'
  | 'HIATUS'
  | 'CANCELLED';

/** `aniyomi-bridge`: an Aniyomi APK that runs on the sync server; `apk`: one that runs on this device. */
export type SourceOrigin = 'native' | 'suwayomi' | 'apk' | 'aniyomi-bridge';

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
  sourceOrigin?: SourceOrigin;
  /** Android package name when loaded from an Aniyomi/Mihon extension APK. */
  apkPkg?: string;
  /** It has settings of its own: `getSourcePreferences` works. */
  configurable?: boolean;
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

/** See `KaniyomiApi.carryProgress`. */
export interface CarryProgressGuard {
  /** When the migration was planned: rows changed after it are never touched. */
  notAfter: number;
  /** `updatedAt` of the progress carried; absent for a chapter inferred as read. */
  sourceUpdatedAt?: number;
  /**
   * Date given to the row written: when the old title was really read, so History keeps it. Absent,
   * zero or in the future: now. It plays no part in deciding whether to write.
   */
  at?: number;
}

export interface CarriedProgress {
  written: boolean;
  /** The row of the new title as it stands after the call. */
  entry: ProgressEntry;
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
  /** Anime Bridge: Aniyomi extension APKs that run on the sync server (`https://<server>/aniyomi`). */
  animeBridgeEnabled: boolean;
  animeBridgeUrl: string;
  /** Like `suwayomiToken`, for `animeBridgeUrl`. */
  animeBridgeToken: string;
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

export type CooldownReason = 'rate_limited' | 'challenge' | 'blocked';

export interface HostCooldown {
  host: string;
  until: number;
  reason: CooldownReason;
  strikes: number;
  httpStatus?: number;
  message?: string;
}

export interface HostHealthEvent {
  host: string;
  cooldown?: HostCooldown;
  cleared?: boolean;
  status?: ExtensionHealthState;
  httpStatus?: number;
  latencyMs?: number;
  message?: string;
  checkedAt?: number;
}

export type ExtensionHealthState = 'online' | 'degraded' | 'cooldown' | 'offline' | 'unknown';

export interface ExtensionHealth {
  id: string;
  status: ExtensionHealthState;
  latencyMs: number;
  httpStatus?: number;
  message?: string;
  checkedAt: number;
  cooldownUntil?: number;
  cooldownReason?: CooldownReason;
  host?: string;
  source?: 'passive' | 'probe';
  /** Its site asked for a browser check from the first request: waiting does not help. */
  protectedBySite?: boolean;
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

export interface CategoryEntry {
  id: number;
  name: string;
  type: MediaType;
  sortOrder: number;
  hidden: boolean;
}

export interface BackupRestoreSummary {
  format: 'aniyomi' | 'mihon' | 'kaniyomi';
  mangaCount: number;
  animeCount: number;
  categoriesCount: number;
  progressCount: number;
  sourcesMapped: number;
  warnings: string[];
  /** Titles of the backup that are damaged and were left out. */
  skippedTitles: number;
  /** Chapters, episodes, history rows and links to trackers left out of titles that were restored. */
  skippedItems: number;
  /** How many of `skippedItems` are chapters or episodes. */
  skippedChapters: number;
  /**
   * Titles left out, then those that lost rows, one line each. The first 100. `source` is empty
   * when the backup does not name it.
   */
  skipped: Array<{ title: string; source: string; reason: string }>;
  /** Lines that do not fit in `skipped`. */
  skippedUnlisted: number;
  /** Repositories of extensions added. */
  reposCount: number;
  /** Media id of every title written, or already here and in the copy. */
  restoredIds: string[];
  /** Whether the library had nothing before starting. */
  libraryWasEmpty: boolean;
  /** Bookmarked chapters by title, those of the library first. The database has no place for them. */
  bookmarks: Array<[mediaId: string, urls: string[]]>;
  /** Links to AniList and MyAnimeList, with the fields of `TrackerBinding`. Nor for these. */
  tracking: Array<{ localMediaId: string; provider: string; remoteId: number; type: MediaType; title: string; totalCount?: number; lastProgress: number; status?: string; score?: number }>;
  /** Of the copies of Kaniyomi, and only when they were picked: `src/lib/backupExtras.ts` puts them in place. */
  settings?: unknown;
  sourceSettings?: unknown;
  logins?: unknown;
}

/** What the user picks to save in a copy, or to recover from one (`src/lib/backupParts.ts`). */
export interface BackupParts {
  library: boolean;
  /** Chapters and episodes with their date: progress and history are the same thing here. */
  progress: boolean;
  /** Titles that were read and are not in the library. */
  outside: boolean;
  bookmarks: boolean;
  /** Links to AniList and MyAnimeList. */
  tracking: boolean;
  categories: boolean;
  repos: boolean;
  settings: boolean;
  sourceSettings: boolean;
  /** Accounts of trackers and passwords of sources. */
  logins: boolean;
}

/** What a copy has, read without restoring anything. */
export interface BackupContents {
  format: BackupRestoreSummary['format'];
  /** Only the copies of Kaniyomi say it. */
  createdAt?: number;
  manga: number;
  anime: number;
  /** Titles that were read and are not in the library. */
  outside: number;
  /** Chapters and episodes, also those of `outside`. */
  progress: number;
  bookmarks: number;
  tracking: number;
  categories: number;
  repos: number;
  settings: boolean;
  /** Sources with settings. */
  sourceSettings: number;
  /** Which logins there are, and nothing of them: `anilist`, `mal` and `sources`. */
  logins: string[];
  /** Settings of another app: they cannot be used here. */
  foreignSettings: boolean;
  /** Titles that cannot be read. */
  damaged: number;
  /** Where the titles come from. `name` is empty when the copy does not say it. */
  sources: Array<{ sourceId: string; type: MediaType; name: string; titles: number }>;
}

/** What only the renderer keeps of what goes in a copy. */
export interface BackupExtras {
  /** Chapters by media id. */
  bookmarks?: Readonly<Record<string, readonly string[]>>;
  tracking?: ReadonlyArray<{ provider: string; remoteId: number; type: MediaType; localMediaId?: string }>;
  settings?: unknown;
  sourceSettings?: unknown;
  logins?: unknown;
  /** Names by source id, to say them where they are not installed. */
  sourceNames?: Readonly<Record<string, string>>;
}

/** An extension of this device that can serve the titles of a copy. */
export interface InstalledSource {
  type: MediaType;
  /** Id of the Android source: 64 bits, so it is text. */
  id: string;
  /** The one Kaniyomi uses. */
  sourceId: string;
}

/** One row of `addLibraryRows` or `saveProgressRows`: what was saved, or why it was not. */
export interface RowResult<T> {
  saved?: T;
  error?: string;
}
/** The arguments of `addToLibrary`. */
export interface LibraryRowInput {
  item: MediaItem;
  category?: string;
  addedAt?: number;
  lastUpdatedAt?: number;
}

/** How `saveProgress` treats the row that is already there. */
export interface SaveProgressOptions {
  /** When it was read; now if it is missing. A row of an older date than the stored one is ignored. */
  updatedAt?: number;
  /** Allows taking `completed` away. */
  reset?: boolean;
  /** A row of a copy: it joins the one that is here and never takes anything away (`joinProgress`). */
  merge?: boolean;
}

export interface ProgressPage {
  entries: ProgressEntry[];
  /** `after` of the next page; null on the last one. */
  next: number | null;
  /** Rows of this page that are damaged in the database. */
  unreadable: Array<{ mediaId: string; error: string }>;
}

export interface BackupCreateResult {
  fileName: string;
  dataBase64: string;
  mangaCount: number;
  animeCount: number;
  categoriesCount: number;
  /** Bookmarks that are not in the copy: their title is not known here. */
  bookmarksLeftOut: number;
}

export interface DownloadTask {
  id: string;
  mediaId: string;
  sourceId: string;
  type: MediaType;
  mediaTitle: string;
  mediaUrl: string;
  itemUrl: string;
  itemName: string;
  status: 'queued' | 'downloading' | 'paused' | 'completed' | 'failed';
  progress: number;
  total: number;
  bytesDownloaded: number;
  localPath?: string;
  error?: string;
  createdAt: number;
}

export interface StorageStats {
  dataDir: string;
  cacheBytes: number;
  downloadsBytes: number;
  dbBytes: number;
  availableBytes: number;
  totalBytes: number;
}

export interface NativePlayerCapabilities {
  available: boolean;
  backend: 'mpv' | 'exoplayer' | 'webview';
  version?: string;
}

export interface NativePlayRequest {
  url: string;
  title: string;
  subtitle?: string;
  headers?: Record<string, string>;
  startPositionSec?: number;
  subtitles?: SubtitleTrack[];
  mpvConf?: string;
  inputConf?: string;
  hwdec?: string;
  preferredAudioLang?: string;
  preferredSubtitleLang?: string;
  playbackSpeed?: number;
  /**
   * Android may end the process of the page while the native player is open: then the core saves the
   * progress in its place. Left out in incognito.
   */
  ifPageDies?: { entry: Omit<ProgressEntry, 'updatedAt' | 'position' | 'total' | 'completed'>; watchedPercent: number };
}

export interface NativePlayResult {
  ok: boolean;
  positionSec: number;
  durationSec: number;
  completed: boolean;
  backend: string;
  error?: string;
}

export interface PingTarget {
  id: string;
  baseUrl: string;
}

export interface CustomExtensionRecord {
  id: string;
  fileName: string;
  code: string;
  enabled: boolean;
}

export interface ApkExtensionInstallInput {
  apkUrl: string;
  pkg: string;
  name: string;
  type: MediaType;
  lang?: string;
  version?: string;
  iconUrl?: string;
}

export interface ApkExtensionInstallResult {
  ok: boolean;
  installed: boolean;
  sources: ExtensionMeta[];
  message?: string;
  error?: string;
}

/** `version` is like «kaniyomi-anime-bridge 0.1.0». */
export interface AnimeBridgeStatus {
  ok: boolean;
  version?: string;
  sourceCount?: number;
  error?: string;
}

/** The optional fields only describe the extension. An `ApkExtensionInstallInput` also works. */
export interface AnimeBridgeInstallInput {
  pkg: string;
  apkUrl: string;
  name?: string;
  lang?: string;
  version?: string;
  iconUrl?: string;
}

export interface AnimeBridgeInstallResult {
  ok: boolean;
  pkg: string;
  /** Empty when `ok` is false. Their `enabled` is the one saved on this device. */
  sources: ExtensionMeta[];
  error?: string;
}

/**
 * `kaniyomi:apk-install-progress` DOM event while `installApkExtension` runs. `received` and `total`
 * (bytes) only come with `download`, and `total` only if the server sends it.
 */
export interface ApkInstallProgress {
  pkg: string;
  stage: 'download' | 'verify' | 'load';
  received?: number;
  total?: number | null;
}

interface SourcePreferenceBase {
  /** For `setSourcePreference`. The extension's key, or `#…` when the preference has none. */
  id: string;
  key?: string;
  title?: string;
  summary?: string;
  enabled: boolean;
  visible: boolean;
  /** Only in those that open a dialog: `text`, `list`, `multi` and `unsupported`. */
  dialogTitle?: string;
  dialogMessage?: string;
}

export interface SourcePreferenceOption {
  value: string;
  label: string;
}

/** How to type a `text` preference. */
export type SourcePreferenceInput = 'text' | 'password' | 'url' | 'email' | 'number' | 'decimal' | 'multiline';

/** One row of the settings that a Mihon/Aniyomi extension declares for a source. */
export type SourcePreference = SourcePreferenceBase &
  (
    | { type: 'category' | 'info' }
    /** A button: `setSourcePreference(sourceId, id, null)` presses it. */
    | { type: 'action' }
    /** A dialog of the extension's own, which cannot be shown. */
    | { type: 'unsupported' }
    | { type: 'text'; value: string; defaultValue?: string; input: SourcePreferenceInput; hint?: string }
    | { type: 'list'; value?: string; defaultValue?: string; options: SourcePreferenceOption[] }
    | { type: 'multi'; value: string[]; defaultValue?: string[]; options: SourcePreferenceOption[] }
    | { type: 'switch' | 'checkbox'; value: boolean; defaultValue?: boolean }
    | { type: 'slider'; value: number; defaultValue?: number; min: number; max: number; step: number }
  );

export type SourcePreferenceValue = string | string[] | boolean | number | null;

export interface SourcePreferenceChange {
  /** False when the extension refused the value, which is then not saved. */
  accepted: boolean;
  /** Why it was refused, if the extension says so. */
  message?: string;
  /** All of them: a change may enable, hide or rewrite others. */
  preferences: SourcePreference[];
}

/* ───────────── Diagnostic logs (Ajustes → Avanzado) ───────────── */

export type DiagnosticsLevel = 'error' | 'warn' | 'info' | 'debug';
export type DiagnosticsArea =
  | 'sync'
  | 'backup'
  | 'restore'
  | 'source'
  | 'extension'
  | 'download'
  | 'reader'
  | 'player'
  | 'tracker'
  | 'migration'
  | 'network'
  | 'ui'
  | 'app';

/** Something that happened before an error: a screen, a tap, a request. */
export interface DiagnosticsCrumb {
  ts: number;
  category: string;
  message: string;
  data?: Record<string, string | number | boolean>;
}

/** One entry as the renderer sends it. The core redacts and checks it again. */
export interface DiagnosticsEntryInput {
  ts: number;
  level: DiagnosticsLevel;
  area: DiagnosticsArea;
  /** Short stable code: `sync.entry_failed`, `source.details_failed`… */
  event: string;
  message: string;
  /** Allow-listed keys only (`source.id`, `media.id`, `http.status_code`…): the rest is dropped. */
  context?: Record<string, unknown>;
  error?: { kind?: string; message: string; chain?: string[]; stack?: string };
  runId?: string;
  traceId?: string;
  breadcrumbs?: DiagnosticsCrumb[];
  /** Occurrences grouped in the renderer, and the last one. */
  count?: number;
  lastTs?: number;
  /** Kept at the Normal level although it is `info`. */
  key?: boolean;
  /** Kept even with «Guardar registros» off. */
  crash?: boolean;
}

export interface DiagnosticsStatus {
  /** Off: only crashes are kept. */
  enabled: boolean;
  level: 'normal' | 'detailed';
  retentionDays: 1 | 2;
  bytes: number;
  entries: number;
  files: number;
  oldestTs: number | null;
  newestTs: number | null;
  sessionId: string;
  /** Why the log cannot be written now (disk full, no permission); null when all is well. */
  writeError: string | null;
  /** Entries of this launch that were lost because of it. */
  lostEntries: number;
}

export type DiagnosticsConfigPatch = Partial<Pick<DiagnosticsStatus, 'enabled' | 'level' | 'retentionDays'>>;

export interface DiagnosticsExportInput {
  /** `json` (default): the `kaniyomi-diagnostics` document. `ndjson`: the raw lines. */
  format?: 'json' | 'ndjson';
  webview?: string;
  /** Non-secret settings only. The core drops secret-looking keys again. */
  settingsSummary: Record<string, unknown>;
  extensions: Array<{ id: string; name: string; pkg?: string; version?: string; lang?: string; type?: MediaType; enabled?: boolean; sources?: number; origin?: string }>;
  library: { manga: number; anime: number; categories: number; unknownSources: Record<string, number> };
  /** State, latency, last error and pause of each source, as the renderer knows them. */
  sourceHealth?: ExtensionHealth[];
  /** Which halves are synced and when; never the account or the token. */
  sync?: { auto: boolean; library: boolean; history: boolean; lastSyncAt: number | null };
}

/** A write to localStorage: `value` null for a removed key; `stamp` always grows. */
export interface JournalEntry {
  key: string;
  value: string | null;
  stamp: number;
}

export interface KaniyomiApi {
  // App & environment
  getAppInfo(): Promise<{
    name: string;
    version: string;
    platform: string;
    proxyBaseUrl: string;
    apkImageToken?: string;
    userExtensionsDir: string;
    /** Android ended the process of the page before this one and the app opened it again. */
    pageRecovered?: boolean;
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

  // Library & History & Progress & Categories
  getLibrary(): Promise<LibraryEntry[]>;
  /** `addedAt`: date of a new row (a migrated title keeps the one of the title it replaces). `lastUpdatedAt`: the same, now if it is missing. */
  addToLibrary(item: MediaItem, category?: string, addedAt?: number, lastUpdatedAt?: number): Promise<LibraryEntry>;
  /** Names that restored backups gave the sources without an extension here: `backup:<id>` → name. */
  getBackupSourceNames(): Promise<Record<string, string>>;
  removeFromLibrary(mediaId: string): Promise<void>;
  /** Removes the whole library, the history and the categories, all or nothing. */
  clearLibrary(): Promise<void>;
  /** `addToLibrary` for many titles in one call, in the same order. One that fails does not stop the others. */
  addLibraryRows(rows: LibraryRowInput[]): Promise<Array<RowResult<LibraryEntry>>>;
  isInLibrary(mediaId: string): Promise<boolean>;
  setLibraryCategory(mediaId: string, category: string): Promise<LibraryEntry>;
  /**
   * Latest entry of each title, newest first: up to 1,000 titles. To read everything: `getProgressPage`.
   * `limit` counts only those of `type`, when given: ask for it whenever only one type is shown.
   */
  getHistory(limit?: number, type?: MediaType): Promise<ProgressEntry[]>;
  /** Every progress row, in pages of up to 2,000 (1,000 by default). `after` is the `next` of the page before. */
  getProgressPage(after?: number, limit?: number): Promise<ProgressPage>;
  getProgressForMedia(mediaId: string): Promise<ProgressEntry[]>;
  /** An item already `completed` stays so, even when saved as not completed. To undo it: `deleteHistoryEntry`. */
  saveProgress(entry: Omit<ProgressEntry, 'updatedAt'> & SaveProgressOptions): Promise<ProgressEntry>;
  /** The same for many rows in one call, in the same order. One that fails does not stop the others. */
  saveProgressRows(entries: Array<Omit<ProgressEntry, 'updatedAt'> & SaveProgressOptions>): Promise<Array<RowResult<ProgressEntry>>>;
  deleteHistoryEntry(mediaId: string, itemUrl?: string): Promise<void>;
  /**
   * Migration: carries one progress row to the new title, deciding and writing atomically. It is
   * written only if the new title has no row for that chapter, or has one that is not finished,
   * was not changed after `guard.notAfter` (the plan) and is older than `guard.sourceUpdatedAt`
   * (a finished chapter wins regardless of age). Without `sourceUpdatedAt` (inferred progress) an
   * existing row is never touched. Returns the row as it now stands and whether this call wrote it.
   */
  carryProgress(entry: Omit<ProgressEntry, 'updatedAt'>, guard: CarryProgressGuard): Promise<CarriedProgress>;
  /** Deletes one progress row only if it is still the one saved at `updatedAt`. True if it deleted it. */
  deleteProgressIfUnchanged(mediaId: string, itemUrl: string, updatedAt: number): Promise<boolean>;
  /** The same for many rows at once. Returns how many it deleted. */
  deleteProgressRows(rows: ReadonlyArray<readonly [mediaId: string, itemUrl: string, updatedAt: number]>): Promise<number>;
  clearHistory(type?: MediaType): Promise<void>;

  // Categories (Anime & Manga)
  listCategories(type?: MediaType): Promise<CategoryEntry[]>;
  createCategory(input: { name: string; type: MediaType }): Promise<CategoryEntry>;
  updateCategory(input: { id: number; name?: string; hidden?: boolean; sortOrder?: number }): Promise<CategoryEntry>;
  deleteCategory(id: number): Promise<void>;
  reorderCategories(type: MediaType, orderedIds: number[]): Promise<CategoryEntry[]>;

  // Backups (Aniyomi & Mihon .tachibk / .proto.gz compatible)
  /** `installedSources`: titles of a source that Kaniyomi does not have by itself go straight to its extension. */
  restoreBackup(input: { dataBase64: string; fileName?: string; installedSources?: InstalledSource[]; parts?: BackupParts }): Promise<BackupRestoreSummary>;
  /** Reads a copy to say what it has. It writes nothing. */
  inspectBackup(input: { dataBase64: string; fileName?: string; installedSources?: InstalledSource[] }): Promise<BackupContents>;
  /** Without `parts`, everything but the logins. */
  createBackup(input?: BackupExtras & { parts?: BackupParts }): Promise<BackupCreateResult>;

  // Offline Downloads & Storage
  listDownloads(): Promise<DownloadTask[]>;
  enqueueDownload(input: {
    mediaId: string;
    sourceId: string;
    type: MediaType;
    mediaTitle: string;
    mediaUrl: string;
    itemUrl: string;
    itemName: string;
    pages?: MangaPageImage[];
    videoUrl?: string;
    headers?: Record<string, string>;
  }): Promise<DownloadTask>;
  cancelDownload(id: string): Promise<void>;
  /** With `mediaId`, only the downloads of that title; with `ids`, only those tasks (an empty list clears nothing). */
  clearDownloads(status?: 'completed' | 'failed' | 'all', mediaId?: string, ids?: string[]): Promise<void>;
  getStorageStats(): Promise<StorageStats>;
  clearChapterCache(): Promise<{ freedBytes: number }>;

  // Native Rust/Media3 Video Player
  getPlayerCapabilities(): Promise<NativePlayerCapabilities>;
  playNativeVideo(input: NativePlayRequest): Promise<NativePlayResult>;

  // Custom / User Extensions (desktop + mobile)
  getInstalledCustomExtensions(): Promise<CustomExtensionRecord[]>;
  uninstallExtension(id: string): Promise<void>;

  // Android Native Aniyomi/Mihon APK Extension Loader (zero Suwayomi needed on Android!)
  installApkExtension(input: ApkExtensionInstallInput): Promise<ApkExtensionInstallResult>;
  uninstallApkExtension(pkg: string): Promise<void>;
  listApkExtensions(): Promise<ExtensionMeta[]>;
  /**
   * Settings of a `configurable` source, groups before their content. `refresh` reads again those on
   * screen, which an extension may change on its own, e.g. once a login has finished.
   */
  getSourcePreferences(sourceId: string, refresh?: boolean): Promise<SourcePreference[]>;
  /** The source uses the new value from its next request on. */
  setSourcePreference(sourceId: string, id: string, value: SourcePreferenceValue): Promise<SourcePreferenceChange>;

  // Android Back Navigation helper (minimizes instead of killing app on double-back at root)
  minimizeAndroidApp(): Promise<void>;
  /** Android: light icons in the status and navigation bars when the page behind them is `dark`. */
  setSystemBars(dark: boolean): Promise<void>;

  // External Mihon (index.pb) & Aniyomi (index.min.json) Repositories
  listExternalRepos(): Promise<ExternalRepoConfig[]>;
  addExternalRepo(input: { name: string; url: string; type: MediaType }): Promise<ExternalRepoConfig>;
  removeExternalRepo(repoId: string): Promise<void>;
  fetchExternalRepoCatalog(repoId: string): Promise<ExternalRepoExtension[]>;

  // Optional Suwayomi Bridge check & 1-click extension install + live health ping & host cooldowns
  testSuwayomiConnection(url: string, token?: string): Promise<{ ok: boolean; version?: string; sourceCount?: number; error?: string }>;
  installSuwayomiExtension(pkgName: string): Promise<{ ok: boolean; name?: string; error?: string }>;
  /** Without `url`, the saved one. Without `token`, the saved one if `url` is the saved bridge. */
  testAnimeBridge(url?: string, token?: string): Promise<AnimeBridgeStatus>;
  /** On the server, for all its users: admins only. It can take up to 4 minutes. */
  installAnimeBridgeExtension(input: AnimeBridgeInstallInput): Promise<AnimeBridgeInstallResult>;
  /** On the server, for all its users: admins only. `uninstallExtension(id)` only hides a source here. */
  uninstallAnimeBridgeExtension(pkg: string): Promise<void>;
  pingExtensions(extraTargets?: PingTarget[]): Promise<ExtensionHealth[]>;
  getHostCooldowns(): Promise<HostCooldown[]>;
  clearHostCooldown(host?: string, mode?: 'trial' | 'reset'): Promise<void>;

  // Built-in Mihon/Aniyomi-style auto-updater (Desktop Linux/Windows + Android)
  checkForUpdates(): Promise<UpdateInfo>;
  downloadAndInstallUpdate(input: {
    assetUrl: string;
    assetName?: string;
    expectedSha256?: string;
    signature?: string;
  }): Promise<UpdateInstallResult>;

  // Durable copy of localStorage, which the webview writes to disk late (`src/lib/storage.ts`)
  journalWrite(entries: JournalEntry[]): Promise<void>;
  /** What was written after `after`, oldest first. */
  journalRead(after: number): Promise<JournalEntry[]>;

  // Diagnostic logs: entries from the renderer, settings and the export (Ajustes → Avanzado)
  /** `flush`: written to disk before it resolves (the app goes to the background). */
  logDiagnostics(entries: DiagnosticsEntryInput[], flush?: boolean): Promise<void>;
  getDiagnosticsStatus(): Promise<DiagnosticsStatus>;
  setDiagnosticsConfig(patch: DiagnosticsConfigPatch): Promise<DiagnosticsStatus>;
  /** The file's bytes (UTF-8 JSON or NDJSON). */
  exportDiagnostics(input: DiagnosticsExportInput): Promise<ArrayBuffer>;
  /** Android: writes the export and opens the share sheet (its webview cannot save files). */
  shareDiagnostics(input: DiagnosticsExportInput, fileName: string): Promise<void>;
  /** Android: asks with the system picker where to save a file. False when the user closed it. Elsewhere it fails: use `saveFile` of `@/lib/saveFile`. */
  saveFile(fileName: string, mime: string, dataBase64: string): Promise<boolean>;
  clearDiagnostics(): Promise<DiagnosticsStatus>;
}

declare global {
  interface Window {
    kaniyomi: KaniyomiApi;
  }
}
