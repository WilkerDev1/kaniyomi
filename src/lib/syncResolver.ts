/**
 * Cross-device sync: merge rules, conflict detection and source mapping.
 *
 * Everything above «Storage» is pure: no I/O, no clock unless `now` is left out, inputs are never
 * mutated and malformed rows are skipped instead of throwing. The rules are explained in
 * `docs/SYNC_EDGE_CASES.md`.
 *
 * Expected order for a full sync: fetch the snapshot → `reconcileSyncState` → write `plan.local`
 * → push `plan.push` → save tombstones, baseline and queue. Pushing before reconciling would let
 * the server's plain last-write-wins decide first.
 */
import type {
  ApkExtensionInstallInput,
  CategoryEntry,
  ChapterOrEpisode,
  ExtensionMeta,
  ExternalRepoExtension,
  LibraryEntry,
  MediaType,
  ProgressEntry,
} from '@shared/types';
import { joinProgress } from './joinProgress';
import { fitRecord, mergeRecords, parseRecord, recordsAbout, resolveMigrations, type LeftOut, type MigrationRecord } from './migrationRecords';
import { writeRaw } from './storage';
import { cleanLibraryEntry, cleanProgressEntry } from './syncRows';

export type { LeftOut, MigrationRecord } from './migrationRecords';

/* ───────────────────────── types ───────────────────────── */

export interface SyncTombstone {
  mediaId: string;
  /** In what the server gives and takes, never before the last update of the title: it compares those two dates. */
  deletedAt: number;
  /** When it was really removed. Reading the title elsewhere moves `deletedAt` past it. Older servers do not keep it. */
  removedAt?: number;
  /** Kept here after a sync: its date is already the server's, whatever this device's clock says. */
  agreed?: true;
  /** Account the deletion belongs to; without it, it applies to any. */
  account?: string;
}

/** The server stores and returns unknown fields, so these travel without changing it. */
export interface SyncProgressEntry extends ProgressEntry {
  /** When the user explicitly marked the item as unread. Older progress cannot bring it back. */
  resetAt?: number;
  /** Device that pushed this version. */
  deviceId?: string;
  /** When a migration brought it to this title: marked as unread before that, it still counts as read. */
  carriedAt?: number;
  /** When a migration chose this title to stay: what another one had taken out of it before is back. */
  keptAt?: number;
  /**
   * On a reset made by a migration, which moved the row to another title: when it ran and what it took
   * (position, or -1 when finished). There `resetAt` is only the date of the row taken, so anything
   * newer read on another device stays.
   */
  moved?: readonly [at: number, point: number];
}

export interface LocalSyncState {
  library: readonly LibraryEntry[];
  progress: readonly SyncProgressEntry[];
  categories?: readonly CategoryEntry[];
  tombstones?: readonly SyncTombstone[];
}

/** A `SyncSnapshot` from `socialClient` fits as is. */
export interface RemoteSyncState {
  library?: readonly LibraryEntry[];
  progress?: readonly SyncProgressEntry[];
  categories?: readonly CategoryEntry[];
  deletedMediaIds?: readonly SyncTombstone[];
  /** Absent when the server keeps none (an older one): then they are neither sent nor applied. */
  migrations?: readonly MigrationRecord[];
  serverTime?: number;
}

/** Library as this device last agreed it with the server. Same shape as `kaniyomi:sync.baseline`. */
export type SyncBaseline = Readonly<Record<string, readonly [updatedAt: number, category: string]>>;

/**
 * Original dates of rows received from the server. The local database stamps them again when it
 * saves them; without this, merely receiving a title would look like adding or reading it.
 */
export interface AppliedLedger {
  /** `localUpdated` is written only when it is not `localAdded`. */
  library: Record<string, [localAdded: number, addedAt: number, lastUpdatedAt: number, localUpdated?: number]>;
  progress: Record<string, [localStamp: number, updatedAt: number]>;
}

export interface SourceContext {
  isAndroid: boolean;
  suwayomiEnabled: boolean;
  animeBridgeEnabled?: boolean;
  /**
   * `false` while the Suwayomi server does not answer: its sources are unknown, not missing.
   * Left out when it cannot be asked, e.g. without a session.
   */
  suwayomiOnline?: boolean;
  /** The same for the Anime Bridge. */
  animeBridgeOnline?: boolean;
  /** Suwayomi is the one of a Kaniyomi server and there is no session there. */
  suwayomiBlocked?: 'login';
  /** Why this account cannot install in the Anime Bridge, when it cannot. */
  animeBridgeBlocked?: 'login' | 'admin';
  /** Entries of the user's repositories: names, APK links and the package behind a bare source id. */
  catalog?: readonly ExternalRepoExtension[];
  /** Names that restored backups gave to sources without an extension (`backup:<id>` → name). */
  backupNames?: Readonly<Record<string, string>>;
}

export interface SyncReconcileMeta {
  now?: number;
  /** Last completed sync **of this account**, local clock. Leave out on a fresh login. */
  lastSyncAt?: number;
  /** Defaults to `remote.serverTime`. */
  serverTime?: number;
  baseline?: SyncBaseline | null;
  applied?: AppliedLedger | null;
  pendingOps?: readonly PendingOp[];
  /** Migrations of this account made here and not uploaded yet. Without them (library left out of the sync) none is applied. */
  migrations?: readonly MigrationRecord[];
  deviceId?: string;
  /** Without both of these, sources are not checked. */
  installedExtensions?: readonly ExtensionMeta[];
  context?: SourceContext;
  /** Intervention ids the user postponed (`readSnoozedInterventions`). */
  snoozed?: Iterable<string>;
}

export type SyncActionKind =
  | 'install-apk'
  | 'install-suwayomi'
  | 'install-anime-bridge'
  | 'migrate-search'
  | 'keep-local'
  | 'use-remote'
  | 'merge'
  | 'keep-both';

export interface SyncInterventionAction {
  kind: SyncActionKind;
  label: string;
  primary?: boolean;
  pkg?: string;
  /** Ready for `installApkExtension` or the Anime bridge; absent when no configured repository lists the package. */
  apk?: ApkExtensionInstallInput;
  /** Title to look for in other sources. */
  query?: string;
}

interface InterventionBase {
  /** Stable across syncs, so the same problem is never listed twice. */
  id: string;
  type: MediaType;
  title: string;
  thumbnailUrl?: string;
  actions: SyncInterventionAction[];
}

export interface MissingExtensionIntervention extends InterventionBase {
  kind: 'missing-extension';
  sourceId: string;
  extensionName: string;
  pkg?: string;
  numericId?: string;
  /** Kind of device the source belongs to, worked out from its id. */
  origin: 'android' | 'desktop' | 'suwayomi' | 'backup' | 'unknown';
  /** Names of the sources, when one notice covers several (those of a restored backup). */
  sources?: string[];
  /** How many more there are that the backup gave no name to. */
  unnamed?: number;
  titles: string[];
  mediaIds: string[];
  /** Why there is no direct install, when there is none. */
  hint?: string;
}

export interface CategoryConflictIntervention extends InterventionBase {
  kind: 'category-conflict';
  mediaId: string;
  local: { category: string; updatedAt: number };
  remote: { category: string; updatedAt: number };
}

export interface ProgressConflictIntervention extends InterventionBase {
  kind: 'progress-conflict';
  mediaId: string;
  itemName: string;
  local: SyncProgressEntry;
  remote: SyncProgressEntry;
}

export interface DuplicateTitleIntervention extends InterventionBase {
  kind: 'duplicate-title';
  local: LibraryEntry;
  remote: LibraryEntry;
}

export type SyncInterventionItem =
  | MissingExtensionIntervention
  | CategoryConflictIntervention
  | ProgressConflictIntervention
  | DuplicateTitleIntervention;

export type SourceResolution =
  | { status: 'ready'; resolvedSourceId: string }
  | {
      status: 'auto-mapped';
      resolvedSourceId: string;
      reason: string;
      /** `url`: same extension code, the saved URL works. `title`: other URLs, find it by title. */
      lookup: 'url' | 'title';
    }
  /** The bridge is down, or it needs a session (`login`): nothing to conclude until it answers. */
  | { status: 'deferred'; reason: string; login?: boolean }
  | { status: 'missing'; intervention: MissingExtensionIntervention };

export type AutoResolutionKind =
  | 'clock-skew'
  | 'progress'
  | 'deletion'
  | 'restored'
  | 'wipe-protection'
  | 'category'
  | 'source-mapped'
  | 'migration'
  | 'pending-ops';

/** One line of the log in Ajustes → Sincronización. */
export interface AutoResolution {
  kind: AutoResolutionKind;
  message: string;
  at: number;
  mediaId?: string;
}

export interface SyncPlan {
  /** What to write in this device's database; everything else is already there. */
  local: {
    createCategories: Array<{ name: string; type: MediaType }>;
    addToLibrary: LibraryEntry[];
    removeFromLibrary: string[];
    setCategory: Array<{ mediaId: string; category: string }>;
    saveProgress: SyncProgressEntry[];
    /** Items marked as unread on another device: `deleteHistoryEntry`. */
    deleteProgress: Array<{ mediaId: string; itemUrl: string }>;
  };
  /** Body for `pushSnapshot`. Titles with an open category conflict are left out. */
  push: {
    library: LibraryEntry[];
    progress: SyncProgressEntry[];
    deletedMediaIds: Array<{ mediaId: string; deletedAt: number; removedAt: number }>;
    migrations: MigrationRecord[];
    /** Titles of `library` that friends must not see as just added: migrated, or restored from a backup. */
    quietMediaIds: string[];
  };
}

/** A migrated title whose progress, bookmarks and tracker, if this device still has any, belong to another one. */
export interface FollowMigration {
  from: string;
  to: LibraryEntry;
  /** When it was decided, in server time. */
  at: number;
  leave: readonly LeftOut[];
}

export interface SyncReconcileResult {
  autoResolved: AutoResolution[];
  interventions: SyncInterventionItem[];
  mergedLibrary: LibraryEntry[];
  mergedProgress: SyncProgressEntry[];
  /** Categories this device lacks have a negative id until `createCategory` gives them a real one. */
  mergedCategories: CategoryEntry[];
  tombstones: SyncTombstone[];
  /** Synced source id → source that serves it on this device. Saved ids are never rewritten. */
  sourceMappings: Record<string, { resolvedSourceId: string; lookup: 'url' | 'title' }>;
  /** Titles waiting for a category choice. */
  unsettledMediaIds: string[];
  /** Migrated titles, with where they are now. */
  follow: FollowMigration[];
  plan: SyncPlan;
}

/* ───────────────────────── small helpers ───────────────────────── */

const DEFAULT_CATEGORY = 'Default';
/** Differences below this are network latency, not a wrong clock. */
export const CLOCK_TOLERANCE_MS = 2 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const TOMBSTONE_TTL_MS = 180 * DAY_MS;
/** Going back less than this share of an item is normal reading. */
const REGRESSION_SHARE = 0.25;

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const text = (v: unknown): v is string => typeof v === 'string' && v !== '';
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export const progressKey = (p: { mediaId: string; itemUrl: string }): string => `${p.mediaId}|${p.itemUrl}`;

const isMediaType = (v: unknown): v is MediaType => v === 'manga' || v === 'anime';

const validEntries = (list: readonly LibraryEntry[] | undefined): LibraryEntry[] =>
  (Array.isArray(list) ? (list as LibraryEntry[]) : []).flatMap((row) => {
    const e = cleanLibraryEntry(row);
    return e ? { ...e, category: categoryName(e.category) } : [];
  });

const validProgress = (list: readonly SyncProgressEntry[] | undefined): SyncProgressEntry[] =>
  (Array.isArray(list) ? (list as SyncProgressEntry[]) : []).flatMap((p) => cleanProgressEntry(p) ?? []);

const validTombstones = (list: readonly SyncTombstone[] | undefined): SyncTombstone[] =>
  (Array.isArray(list) ? (list as SyncTombstone[]) : []).filter((t) => t && text(t.mediaId) && num(t.deletedAt) > 0);

/** `''`, `Por defecto` and `Default` are the same category. */
export function categoryName(name: string | undefined | null): string {
  const trimmed = (name ?? '').trim().normalize('NFC');
  return !trimmed || /^(default|por defecto)$/i.test(trimmed) ? DEFAULT_CATEGORY : trimmed;
}
const categoryKey = (name: string | undefined | null) => categoryName(name).toLowerCase();
const isDefault = (name: string) => categoryName(name) === DEFAULT_CATEGORY;
const categoryLabel = (name: string) => (isDefault(name) ? 'Por defecto' : name);

/** Comparable title: no case, accents, spaces or punctuation. Keeps kana, kanji and hangul. */
export function normalizeTitle(title: string): string {
  const key = title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}]/gu, '');
  return key || title.trim().toLowerCase();
}

/* ───────────────────────── 1 · clock ───────────────────────── */

export interface SyncClock {
  /** Server minus local clock, in ms. */
  offset: number;
  skewed: boolean;
  /** Latest believable date; anything later is clamped to it. */
  ceiling: number;
  /** Date written by this device → server time. */
  local(ts: number): number;
  /** Date received from the server. */
  remote(ts: number): number;
}

/**
 * A slow local clock is corrected, or its new progress would look old. A fast one is only capped:
 * shifting it back could put this device's latest progress behind what it uploaded earlier.
 */
export function createSyncClock(now: number, serverTime?: number): SyncClock {
  const server = num(serverTime) || now;
  const offset = server - now;
  const skewed = Math.abs(offset) > CLOCK_TOLERANCE_MS;
  const ceiling = skewed ? server : Math.max(server, now);
  const shift = skewed && offset > 0 ? offset : 0;
  return {
    offset,
    skewed,
    ceiling,
    local: (ts) => (num(ts) > 0 ? Math.min(num(ts) + shift, ceiling) : 0),
    remote: (ts) => Math.min(num(ts), ceiling),
  };
}

/* ───────────────────────── 1 · progress ───────────────────────── */

const samePoint = (a: SyncProgressEntry, b: SyncProgressEntry) => a.completed === b.completed && a.position === b.position && a.total === b.total;
const sameProgress = (a: SyncProgressEntry, b: SyncProgressEntry) =>
  samePoint(a, b) && num(a.resetAt) === num(b.resetAt) && num(a.carriedAt) === num(b.carriedAt) && num(a.keptAt) === num(b.keptAt);

/** Marked as unread: it must reach other devices, but it is not something the user has read. */
const isCleared = (p: SyncProgressEntry) => num(p.resetAt) > 0 && !p.completed && p.position === 0;

/** What erases a row: «Marcar como no leído», or a migration that took it to another title (`moved`). */
interface Reset {
  at: number;
  moved?: SyncProgressEntry['moved'];
}

/** Whether `reset` came after a migration had put the row here, or chosen its title to stay. */
const resetIsLater = (p: SyncProgressEntry, { at, moved }: Reset) => (moved ? Math.max(num(p.carriedAt), num(p.keptAt)) <= num(moved[0]) : num(p.carriedAt) <= at);

/** Whether `reset` erases `p`. A migration that took a half read row never erases a finished one. */
const erases = (reset: Reset, p: SyncProgressEntry) => p.updatedAt <= reset.at && resetIsLater(p, reset) && !(reset.moved && reset.moved[1] >= 0 && p.completed);

/** When the reset a row carries was decided: two of them may have the same `resetAt`, the date of the row they took. */
const decidedAt = (p: SyncProgressEntry) => Math.max(num(p.resetAt), num(p.moved?.[0]));

const latestOf = (a: number | undefined, b: number | undefined) => Math.max(num(a), num(b)) || undefined;

/**
 * Merges two versions of one chapter or episode, with dates already on the same clock:
 * an explicit reset discards what came before it, and the rest joins as the row of a backup does
 * (`joinProgress`): a finished item stays finished at its furthest point, and otherwise the newest
 * one that has a position wins (the furthest one on a tie).
 */
export function mergeProgressEntries(a: SyncProgressEntry, b: SyncProgressEntry): SyncProgressEntry {
  const order = num(a.resetAt) - num(b.resetAt) || decidedAt(a) - decidedAt(b);
  const last = order ? order > 0 : isCleared(a) || !isCleared(b);
  const [reset, other] = last ? [a, b] : [b, a];
  const resetAt = num(reset.resetAt);
  const withReset = (p: SyncProgressEntry): SyncProgressEntry => (resetAt ? { ...p, resetAt, moved: reset.moved } : p);
  if (resetAt) {
    if (order && erases({ at: resetAt, moved: reset.moved }, other)) return withReset(reset);
    // Read again since, or brought here by a migration: an empty row has nothing to add.
    if (isCleared(reset) && !isCleared(other)) return withReset(other);
  }
  const aFirst = (a.updatedAt - b.updatedAt || a.position - b.position || a.total - b.total) >= 0;
  const [newer, older] = aFirst ? [a, b] : [b, a];
  const merged: SyncProgressEntry = {
    ...newer,
    thumbnailUrl: newer.thumbnailUrl ?? older.thumbnailUrl,
    headers: newer.headers ?? older.headers,
    ...joinProgress(older, newer),
    carriedAt: latestOf(a.carriedAt, b.carriedAt),
    keptAt: latestOf(a.keptAt, b.keptAt),
  };
  return withReset(merged);
}

/* ───────────────────────── 3 · sources ───────────────────────── */

interface BuiltInSource {
  id: string;
  name: string;
  type: MediaType;
  lang: 'es' | 'en';
  /** Last segment of the extension package, or plain source name. */
  keys: string[];
  /** Mihon / Aniyomi ids: md5(`name/lang/version`), checked against the Keiyoushi and Yuzono indexes. */
  sourceIds: string[];
}

const BUILT_INS: readonly BuiltInSource[] = [
  // Spanish has two ids: es and es-419.
  { id: 'mangadex-es', name: 'MangaDex', type: 'manga', lang: 'es', keys: ['mangadex'], sourceIds: ['6400665728063187402', '4938773340256184018'] },
  { id: 'mangadex-en', name: 'MangaDex', type: 'manga', lang: 'en', keys: ['mangadex'], sourceIds: ['2499283573021220255'] },
  { id: 'mangaplus-es', name: 'MANGA Plus', type: 'manga', lang: 'es', keys: ['mangaplus', 'mangaplusbyshueisha'], sourceIds: ['1286073245950890830'] },
  { id: 'mangaplus-en', name: 'MANGA Plus', type: 'manga', lang: 'en', keys: ['mangaplus', 'mangaplusbyshueisha'], sourceIds: ['1998944621602463790'] },
  { id: 'manhwaweb-es', name: 'ManhwaWeb', type: 'manga', lang: 'es', keys: ['manhwaweb'], sourceIds: ['5943212552955476721'] },
  { id: 'mangapill-en', name: 'Mangapill', type: 'manga', lang: 'en', keys: ['mangapill'], sourceIds: ['8448310129093543312'] },
  { id: 'mangakatana-en', name: 'MangaKatana', type: 'manga', lang: 'en', keys: ['mangakatana'], sourceIds: ['3170561626848540385'] },
  { id: 'webtoon-en', name: 'WEBTOON', type: 'manga', lang: 'en', keys: ['webtoon', 'webtoons', 'webtoonscom'], sourceIds: ['2522335540328470744'] },
  { id: 'animeav1-es', name: 'AnimeAV1', type: 'anime', lang: 'es', keys: ['animeav1'], sourceIds: ['1563723619853520901'] },
  { id: 'jkanime-es', name: 'JKAnime', type: 'anime', lang: 'es', keys: ['jkanime'], sourceIds: ['6007374093317538838'] },
  // Its package (`tioanimeh`) also carries TioHentai, so there only the id tells them apart.
  { id: 'tioanime-es', name: 'TioAnime', type: 'anime', lang: 'es', keys: ['tioanime'], sourceIds: ['3109175441268108091'] },
  { id: 'miruro-en', name: 'Miruro', type: 'anime', lang: 'en', keys: ['miruro', 'mirurotv'], sourceIds: [] },
  { id: 'animeheaven-en', name: 'AnimeHeaven', type: 'anime', lang: 'en', keys: ['animeheaven'], sourceIds: [] },
];

export interface ParsedSourceId {
  /** `backup`: restored from a Mihon or Aniyomi backup without its extension. Only its number is known. */
  family: 'apk-manga' | 'apk-anime' | 'suwayomi' | 'aniyomi-bridge' | 'backup' | 'native';
  numericId?: string;
  pkg?: string;
}

/** The Rust core writes `suwayomi:<id>` with one colon; both spellings are accepted everywhere. */
export function parseSourceId(sourceId: string): ParsedSourceId {
  const apk = /^(apk-manga|apk-anime)::(.+)::([^:]+)$/.exec(sourceId);
  if (apk) return { family: apk[1] as 'apk-manga' | 'apk-anime', pkg: apk[2], numericId: apk[3] };
  const bridged = /^(suwayomi|aniyomi-bridge)::?(?:(.+)::)?([^:]+)$/.exec(sourceId);
  if (bridged) return { family: bridged[1] as 'suwayomi' | 'aniyomi-bridge', pkg: bridged[2], numericId: bridged[3] };
  const backup = /^backup:(-?\d+)$/.exec(sourceId);
  if (backup) return { family: 'backup', numericId: backup[1] };
  return { family: 'native' };
}

const nameKey = (name: string) =>
  name
    .toLowerCase()
    .replace(/^(?:tachiyomi|mihon|aniyomi|keiyoushi|yuzono)\s*:\s*/, '')
    .replace(/\s*\((?:en|es|english|español|spanish)\)\s*$/, '')
    .replace(/[^a-z0-9]/g, '');
const cleanName = (name: string) => name.replace(/^(?:tachiyomi|mihon|aniyomi|keiyoushi|yuzono)\s*:\s*/i, '').trim();
const langOf = (lang: string | undefined) => (lang ?? '').toLowerCase().split(/[-_]/)[0];

type CatalogHit = { ext: ExternalRepoExtension; source?: ExternalRepoExtension['sources'][number] };

function findInCatalog(parsed: ParsedSourceId, type: MediaType, catalog: SourceContext['catalog']): CatalogHit | undefined {
  let byPkg: CatalogHit | undefined;
  for (const ext of catalog ?? []) {
    if (ext?.type !== type) continue;
    const source = parsed.numericId ? ext.sources?.find((s) => String(s.id) === parsed.numericId) : undefined;
    if (source && (!parsed.pkg || parsed.pkg === ext.pkg)) return { ext, source };
    if (source || (parsed.pkg && ext.pkg === parsed.pkg)) byPkg ??= { ext, source };
  }
  return byPkg;
}

/** Built-in source for the same site **and language**; another language is not an equivalent. */
function findBuiltIn(parsed: ParsedSourceId, type: MediaType, hit: CatalogHit | undefined): BuiltInSource | undefined {
  const candidates = BUILT_INS.filter((b) => b.type === type);
  const byId = parsed.numericId && candidates.find((b) => b.sourceIds.includes(parsed.numericId as string));
  if (byId) return byId;
  if (hit?.source) {
    const { name, lang } = hit.source;
    return candidates.find((b) => b.lang === langOf(lang) && b.keys.includes(nameKey(name)));
  }
  const segments = (parsed.pkg ?? '').split('.');
  const lang = segments.at(-2);
  return candidates.find((b) => b.lang === lang && b.keys.includes(nameKey(segments.at(-1) ?? '')));
}

function extensionName(parsed: ParsedSourceId, sourceId: string, hit: CatalogHit | undefined): string {
  if (hit) return cleanName(hit.source?.name || hit.ext.name);
  const raw = parsed.pkg?.split('.').at(-1) ?? (parsed.family === 'native' ? sourceId.replace(/-[a-z]{2,3}$/, '') : '');
  if (raw) return raw.charAt(0).toUpperCase() + raw.slice(1);
  return parsed.family === 'backup' ? 'una fuente de tu copia de seguridad' : `Fuente ${parsed.numericId}`;
}

/** What `installApkExtension` and the Anime bridge need from a repository entry. */
export function apkInstallInput(ext: ExternalRepoExtension): ApkExtensionInstallInput | undefined {
  const { apkUrl, pkg, name, type, lang, version, iconUrl } = ext;
  return apkUrl ? { apkUrl, pkg, name: cleanName(name), type, lang, version, iconUrl } : undefined;
}

function missingExtension(
  entry: { sourceId: string; type: MediaType; title: string },
  parsed: ParsedSourceId,
  hit: CatalogHit | undefined,
  context: SourceContext,
): MissingExtensionIntervention {
  const { isAndroid, suwayomiEnabled, suwayomiBlocked, animeBridgeEnabled, animeBridgeBlocked } = context;
  const pkg = parsed.pkg ?? hit?.ext.pkg;
  const name = context.backupNames?.[entry.sourceId] ?? extensionName(parsed, entry.sourceId, hit);
  const actions: SyncInterventionAction[] = [];

  const apk = hit && hit.ext.pkg === pkg ? apkInstallInput(hit.ext) : undefined;
  if (pkg && isAndroid) actions.push({ kind: 'install-apk', label: 'Instalar APK en este dispositivo', pkg, apk });
  if (pkg && entry.type === 'manga' && suwayomiEnabled && !suwayomiBlocked) actions.push({ kind: 'install-suwayomi', label: 'Instalar en Suwayomi', pkg });
  if (pkg && entry.type === 'anime' && animeBridgeEnabled && !animeBridgeBlocked) {
    actions.push({ kind: 'install-anime-bridge', label: 'Instalar en Anime Bridge', pkg, apk });
  }

  let hint: string | undefined;
  if (actions.length === 0) {
    if (parsed.family === 'backup' && !pkg) hint = 'Instala su extensión desde Extensiones o migra sus obras a otra fuente.';
    else if (parsed.family === 'native') hint = 'Es una extensión propia: impórtala desde Extensiones o busca la obra en otra fuente.';
    else if (!pkg) hint = 'Ningún repositorio configurado incluye esta fuente. Añade el suyo en Extensiones para poder instalarla.';
    else if (entry.type === 'manga' && !suwayomiEnabled) hint = 'Para usar esta extensión en el ordenador, activa Suwayomi en Ajustes → Sincronización.';
    else if (entry.type === 'manga') hint = 'Para usar esta extensión en el ordenador, inicia sesión en Comunidad: la ejecuta Suwayomi en tu servidor.';
    else if (!animeBridgeEnabled) hint = 'Para usar esta extensión en el ordenador, activa Anime Bridge en Ajustes → Sincronización.';
    else if (animeBridgeBlocked === 'login') hint = 'Para usar esta extensión en el ordenador, inicia sesión en Comunidad: la ejecuta Anime Bridge en tu servidor.';
    else hint = 'Pide a un administrador de tu servidor que la instale en Anime Bridge. Aparecerá aquí sola.';
  }
  actions.push({ kind: 'migrate-search', label: 'Buscar alternativa / Migrar', query: entry.title });
  actions[0].primary = true;

  return {
    id: `missing:${entry.sourceId}`,
    kind: 'missing-extension',
    type: entry.type,
    title: name,
    thumbnailUrl: hit?.ext.iconUrl,
    sourceId: entry.sourceId,
    extensionName: name,
    pkg,
    numericId: parsed.numericId,
    origin:
      parsed.family === 'apk-manga' || parsed.family === 'apk-anime' ? 'android'
      : parsed.family === 'aniyomi-bridge' ? 'desktop'
      : parsed.family === 'suwayomi' ? 'suwayomi'
      : parsed.family === 'backup' ? 'backup'
      : 'unknown',
    titles: [entry.title],
    mediaIds: [],
    hint,
    actions,
  };
}

const unavailable = (bridge: string, login: boolean): SourceResolution => ({
  status: 'deferred',
  reason: login ? `Inicia sesión en Comunidad para usar las fuentes de ${bridge}.` : `${bridge} no responde: se comprobará en la próxima sincronización.`,
  login,
});

/** Finds which installed source can open an entry that was saved on another device. */
export function resolveCrossDeviceSource(
  entry: { sourceId: string; type: MediaType; title: string; url: string },
  installedExtensions: readonly ExtensionMeta[],
  context: SourceContext,
): SourceResolution {
  if (installedExtensions.some((e) => e.id === entry.sourceId)) return { status: 'ready', resolvedSourceId: entry.sourceId };

  const parsed = parseSourceId(entry.sourceId);
  const { numericId } = parsed;
  // Switched-off sources still work, but one that is on is the better target.
  const installed = installedExtensions
    .filter((e) => e.type === entry.type)
    .sort((a, b) => Number(b.enabled !== false) - Number(a.enabled !== false));
  const sibling = (family: ParsedSourceId['family']) =>
    numericId === undefined
      ? undefined
      : installed.find((e) => {
          const other = parseSourceId(e.id);
          return other.family === family && other.numericId === numericId;
        });

  const apkFamily = entry.type === 'manga' ? 'apk-manga' : 'apk-anime';
  const onApk = sibling(apkFamily);
  if (onApk) {
    const sameCode = parsed.family !== 'suwayomi';
    return { status: 'auto-mapped', resolvedSourceId: onApk.id, reason: `${onApk.name} está instalada como APK en este dispositivo.`, lookup: sameCode ? 'url' : 'title' };
  }
  if (entry.type === 'manga') {
    const onSuwayomi = sibling('suwayomi');
    if (onSuwayomi) {
      // `suwayomi:1` and `suwayomi::1` are the same source; otherwise Suwayomi numbers titles its own way.
      const lookup = parsed.family === 'suwayomi' ? 'url' : 'title';
      return { status: 'auto-mapped', resolvedSourceId: onSuwayomi.id, reason: `${onSuwayomi.name} está disponible a través de Suwayomi.`, lookup };
    }
  } else {
    const onBridge = sibling('aniyomi-bridge');
    if (onBridge) {
      return { status: 'auto-mapped', resolvedSourceId: onBridge.id, reason: `${onBridge.name} está disponible a través de Anime Bridge.`, lookup: 'url' };
    }
  }

  const hit = findInCatalog(parsed, entry.type, context.catalog);
  const builtIn = parsed.family === 'native' ? undefined : findBuiltIn(parsed, entry.type, hit);
  if (builtIn && installed.some((e) => e.id === builtIn.id)) {
    return { status: 'auto-mapped', resolvedSourceId: builtIn.id, reason: `Kaniyomi incluye ${builtIn.name} de serie.`, lookup: 'title' };
  }

  // With Suwayomi down its sources vanish from the list, which is not the same as uninstalled.
  if (entry.type === 'manga' && context.suwayomiEnabled) {
    const noneListed = !installed.some((e) => parseSourceId(e.id).family === 'suwayomi');
    const down = context.suwayomiOnline === false || (context.suwayomiOnline === undefined && noneListed);
    const dependsOnIt = parsed.family === 'suwayomi' || (context.suwayomiOnline === false && (parsed.family === 'apk-manga' || parsed.family === 'backup') && !context.isAndroid);
    if (down && dependsOnIt) return unavailable('Suwayomi', context.suwayomiBlocked === 'login');
  }
  if (entry.type === 'anime' && context.animeBridgeEnabled) {
    const noneListed = !installed.some((e) => parseSourceId(e.id).family === 'aniyomi-bridge');
    const down = context.animeBridgeOnline === false || (context.animeBridgeOnline === undefined && noneListed);
    const dependsOnIt = parsed.family === 'aniyomi-bridge' || (context.animeBridgeOnline === false && (parsed.family === 'apk-anime' || parsed.family === 'backup') && !context.isAndroid);
    if (down && dependsOnIt) return unavailable('Anime Bridge', context.animeBridgeBlocked === 'login');
  }
  return { status: 'missing', intervention: missingExtension(entry, parsed, hit, context) };
}

/** A backup may bring dozens of sources without an extension: one notice for all of the same type. */
function groupBackupSources(items: readonly MissingExtensionIntervention[]): MissingExtensionIntervention[] {
  const out = items.filter((i) => i.origin !== 'backup');
  for (const type of ['manga', 'anime'] as const) {
    const mine = items.filter((i) => i.origin === 'backup' && i.type === type);
    if (mine.length < 2) {
      out.push(...mine);
      continue;
    }
    const titles = mine.flatMap((i) => i.titles);
    const nameless = extensionName({ family: 'backup' }, '', undefined);
    const sources = mine.flatMap((i) => (i.extensionName === nameless ? [] : [i.extensionName]));
    out.push({
      id: `missing:backup:${type}`,
      kind: 'missing-extension',
      type,
      title: `${mine.length} extensiones`,
      extensionName: `${mine.length} extensiones`,
      sourceId: 'backup',
      origin: 'backup',
      sources,
      unnamed: mine.length - sources.length,
      titles,
      mediaIds: mine.flatMap((i) => i.mediaIds),
      hint: 'Instálalas desde Extensiones o migra sus obras a otra fuente.',
      actions: [{ kind: 'migrate-search', label: 'Migrar', primary: true, query: titles[0] }],
    });
  }
  return out;
}

/* ───────────────────────── 4 · categories ───────────────────────── */

interface CategoryInput {
  local: LibraryEntry;
  remote: LibraryEntry;
  /** Category both sides agreed on last time, when known. */
  base?: string;
  /** Last sync in server time; 0 when this account never synced here. */
  since: number;
}
interface CategoryDecision {
  winner: 'same' | 'local' | 'remote' | 'conflict';
}

function decideCategory({ local, remote, base, since }: CategoryInput): CategoryDecision {
  if (categoryKey(local.category) === categoryKey(remote.category)) return { winner: 'same' };
  const known = base !== undefined;
  const changed = (e: LibraryEntry) => (known ? categoryKey(e.category) !== categoryKey(base) : since > 0 && e.lastUpdatedAt > since);
  const mine = changed(local);
  const theirs = changed(remote);
  // Only one side moved it since they last agreed: an edit, not a conflict. This is also what lets
  // the user take a title out of a category on purpose.
  if (known && mine !== theirs) return { winner: mine ? 'local' : 'remote' };
  if (isDefault(local.category)) return { winner: 'remote' };
  if (isDefault(remote.category)) return { winner: 'local' };
  if (mine && theirs) return { winner: 'conflict' };
  if (mine !== theirs) return { winner: mine ? 'local' : 'remote' };
  return { winner: local.lastUpdatedAt > remote.lastUpdatedAt ? 'local' : 'remote' };
}

function mergeCategories(local: LocalSyncState['categories'], remote: RemoteSyncState['categories'], library: LibraryEntry[]) {
  const merged: CategoryEntry[] = [];
  const known = new Map<string, CategoryEntry>();
  const key = (type: MediaType, name: string) => `${type}|${categoryKey(name)}`;
  const lastOrder: Record<MediaType, number> = { manga: -1, anime: -1 };
  const keep = (c: CategoryEntry) => {
    known.set(key(c.type, c.name), c);
    merged.push(c);
    lastOrder[c.type] = Math.max(lastOrder[c.type], num(c.sortOrder));
  };
  for (const c of local ?? []) if (c && text(c.name) && isMediaType(c.type) && !known.has(key(c.type, c.name))) keep(c);

  const created: Array<{ name: string; type: MediaType }> = [];
  const create = (type: MediaType, name: string, hidden: boolean) => {
    if (isDefault(name) || known.has(key(type, name))) return;
    created.push({ name: categoryName(name), type });
    keep({ id: -created.length, name: categoryName(name), type, sortOrder: lastOrder[type] + 1, hidden });
  };
  for (const c of [...(remote ?? [])].sort((a, b) => num(a?.sortOrder) - num(b?.sortOrder))) {
    if (c && text(c.name) && isMediaType(c.type)) create(c.type, c.name, Boolean(c.hidden));
  }
  for (const e of library) create(e.type, e.category, false);
  return { merged, created, spelling: (e: LibraryEntry) => (isDefault(e.category) ? DEFAULT_CATEGORY : (known.get(key(e.type, e.category))?.name ?? e.category)) };
}

/* ───────────────────────── 6 · offline queue ───────────────────────── */

interface PendingBase {
  /** Local clock. */
  at: number;
  account?: string;
  /** Result of a choice in the popup: wins over the other side without asking again. */
  decided?: boolean;
}

export type PendingOp = PendingBase &
  (
    | { kind: 'library-upsert'; entry: LibraryEntry }
    | { kind: 'library-delete'; mediaId: string }
    | { kind: 'category-set'; mediaId: string; category: string }
    | { kind: 'progress'; entry: SyncProgressEntry }
    | { kind: 'progress-reset'; mediaId: string; itemUrl: string }
    /** «Borrar historial»: everything read of this type until `at`, here and in the account. */
    | { kind: 'progress-cleared'; type: MediaType }
    /* Migrations: one entry per title, however many chapters it has. */
    /** The title was added by a migration, which keeps its old date: for deletions it counts as added at `at`. */
    | { kind: 'library-carried'; mediaId: string }
    /** Its progress was carried here at `at`, with its old dates. `except`: what this title already had of its own. */
    | { kind: 'progress-carried'; mediaId: string; except?: readonly string[] }
    /** Rows taken from here to another title: URL, date and position (-1: finished) of each. */
    | { kind: 'progress-moved'; mediaId: string; items: ReadonlyArray<readonly [itemUrl: string, updatedAt: number, point: number]> }
    /**
     * A backup was restored: its titles, and what was read in them, are back since `at` with their old dates.
     * One entry for all of them, by the part of the id they share. `half`: the only one still to be synced.
     */
    | { kind: 'restored'; ids: ReadonlyArray<readonly [shared: string, rest: readonly string[]]>; half?: 'library' | 'history' }
    /** «Unir las dos bibliotecas»: what is here until `at` goes to the account, but it is no news for its friends. */
    | { kind: 'joined'; half?: 'library' | 'history' }
  );

/** Titles of a restore, each under what its id shares with others (its source): thousands fit in little space. */
const groupIds = (mediaIds: Iterable<string>): Array<[string, string[]]> => {
  const groups = new Map<string, string[]>();
  for (const id of new Set(mediaIds)) {
    const cut = id.lastIndexOf('::') + 2;
    const shared = cut > 1 ? id.slice(0, cut) : '';
    const rest = groups.get(shared);
    if (rest) rest.push(id.slice(shared.length));
    else groups.set(shared, [id.slice(shared.length)]);
  }
  return [...groups];
};
export const restoredIds = (op: Extract<PendingOp, { kind: 'restored' }>): string[] => op.ids.flatMap(([shared, rest]) => rest.map((r) => shared + r));

/** When each title was last restored from a backup, among the queued changes. `withProgress`: only if its progress came too. */
function restoreDates(ops: readonly PendingOp[], withProgress = false): Map<string, number> {
  const dates = new Map<string, number>();
  for (const op of ops) if (op.kind === 'restored' && !(withProgress && op.half === 'library')) for (const id of restoredIds(op)) dates.set(id, Math.max(op.at, dates.get(id) ?? 0));
  return dates;
}

/** Whether it belongs to the reading history rather than to the library (each half can be left out of the sync). */
export const isHistoryOp = (op: Pick<PendingOp, 'kind'>): boolean => op.kind.startsWith('progress');

const opTarget = (op: PendingOp) => {
  if (op.kind === 'progress') return `progress|${progressKey(op.entry)}`;
  if (op.kind === 'progress-reset') return `progress|${progressKey(op)}`;
  // Each migration keeps its own: a later one of the same title says nothing about the rows of the first.
  if (op.kind === 'progress-carried' || op.kind === 'progress-moved') return `${op.kind}|${op.mediaId}|${op.at}`;
  if (op.kind === 'restored') return `restored|${op.at}`;
  if (op.kind === 'progress-cleared') return `${op.kind}|${op.type}`;
  if (op.kind === 'joined') return op.kind;
  return `${op.kind === 'category-set' ? 'category' : 'library'}|${op.kind === 'library-upsert' ? op.entry.mediaId : op.mediaId}`;
};

function isPendingOp(v: unknown): v is PendingOp {
  const op = v as Partial<Record<string, unknown>> | null;
  if (!op || typeof op !== 'object' || num(op.at) <= 0) return false;
  const entry = op.entry as Partial<SyncProgressEntry> | undefined;
  switch (op.kind) {
    case 'library-upsert':
      return text(entry?.mediaId);
    case 'progress':
      return text(entry?.mediaId) && text(entry?.itemUrl);
    case 'progress-reset':
      return text(op.mediaId) && text(op.itemUrl);
    case 'category-set':
      return text(op.mediaId) && typeof op.category === 'string';
    case 'library-delete':
    case 'library-carried':
      return text(op.mediaId);
    case 'progress-carried':
      return text(op.mediaId) && (op.except === undefined || Array.isArray(op.except));
    case 'progress-moved':
      return text(op.mediaId) && Array.isArray(op.items) && op.items.every((i) => Array.isArray(i) && text(i[0]) && num(i[1]) > 0);
    case 'progress-cleared':
      return isMediaType(op.type);
    case 'joined':
      return true;
    case 'restored':
      return Array.isArray(op.ids) && op.ids.every((g) => Array.isArray(g) && typeof g[0] === 'string' && Array.isArray(g[1]) && g[1].every((r) => typeof r === 'string'));
    default:
      return false;
  }
}

const opKey = (op: Pick<PendingOp, 'account'>, target: string) => `${op.account ?? ''}\n${target}`;

/** Adds `op`, dropping what it replaces. Adding the same one twice changes nothing. */
export const enqueuePendingOp = (queue: readonly PendingOp[], op: PendingOp): PendingOp[] => enqueuePendingOps(queue, [op]);

/** The same for many at once, going through the queue only one time. */
export function enqueuePendingOps(queue: readonly PendingOp[], ops: readonly PendingOp[]): PendingOp[] {
  const next = new Map(queue.map((q) => [opKey(q, opTarget(q)), q]));
  for (const op of ops) {
    const key = opKey(op, opTarget(op));
    const q = next.get(key);
    if (op.kind === 'restored') {
      // Only the last restore of a title counts.
      const again = new Set(restoredIds(op));
      for (const [k, old] of next) {
        // One without its progress says nothing about the progress that an earlier one brought.
        if (old.kind === 'restored' && op.half === 'library' && old.half !== 'library') continue;
        if (old.kind !== 'restored' || old.account !== op.account || old.at >= op.at) continue;
        const left = restoredIds(old).filter((id) => !again.has(id));
        if (left.length) next.set(k, { ...old, ids: groupIds(left) });
        else next.delete(k);
      }
    }
    let added = op;
    if (op.kind === 'progress' && q) {
      if (q.kind === 'progress') added = { ...op, entry: op.decided ? op.entry : mergeProgressEntries(op.entry, q.entry) };
      else if (q.kind === 'progress-reset') added = { ...op, entry: { ...op.entry, resetAt: Math.max(num(op.entry.resetAt), q.at) } };
    }
    // Removing a title also cancels its queued category.
    if (op.kind === 'library-delete') next.delete(opKey(op, `category|${op.mediaId}`));
    next.delete(key);
    next.set(key, added);
  }
  return [...next.values()];
}

/** Removes what the server confirmed. An item changed again while it was being sent stays queued. */
export function acknowledgePendingOps(queue: readonly PendingOp[], sent: readonly PendingOp[]): PendingOp[] {
  const done = new Set(sent.map((op) => `${op.account ?? ''}|${opTarget(op)}|${op.kind}|${op.at}`));
  return queue.filter((op) => !done.has(`${op.account ?? ''}|${opTarget(op)}|${op.kind}|${op.at}`));
}

/** Dates the rows that a queued migration or restore brought to a title, or found there (`carriedAt`, `keptAt`). */
function markCarried(progress: Map<string, SyncProgressEntry>, ops: readonly PendingOp[], restored: ReadonlyMap<string, number>): void {
  const none: ReadonlySet<string> = new Set();
  const byMedia = new Map([...restored].map(([id, at]) => [id, [{ at, except: none }]]));
  for (const op of ops) {
    if (op.kind !== 'progress-carried') continue;
    byMedia.set(op.mediaId, [...(byMedia.get(op.mediaId) ?? []), { at: op.at, except: new Set(op.except) }]);
  }
  if (!byMedia.size) return;
  for (const [key, p] of progress) {
    // What was read after the migration needs no help.
    const mine = (byMedia.get(p.mediaId) ?? []).filter((m) => p.updatedAt <= m.at);
    if (!mine.length) continue;
    const latestAt = (list: typeof mine) => Math.max(0, ...list.map((m) => m.at)) || undefined;
    progress.set(key, { ...p, keptAt: latestAt(mine), carriedAt: latestAt(mine.filter((m) => !m.except.has(p.itemUrl))) });
  }
}

/** Local state with the queued changes on top. Applying them again gives the same result. */
export function applyPendingOps(state: LocalSyncState, queued: readonly PendingOp[]): LocalSyncState {
  const ops = queued.filter(isPendingOp);
  const library = new Map(state.library.map((e) => [e.mediaId, e]));
  const progress = new Map(state.progress.map((p) => [progressKey(p), p]));
  const tombstones = new Map((state.tombstones ?? []).map((t) => [t.mediaId, t]));
  /** The title counts as added at `at`, whatever its date says. */
  const addedSince = (mediaId: string, at: number) => {
    // Not in the library: removed since, or the app closed before writing it. Nothing to say then.
    const current = library.get(mediaId);
    if (!current) return;
    library.set(mediaId, { ...current, addedAt: Math.max(num(current.addedAt), at) });
    if (num(tombstones.get(mediaId)?.deletedAt) < at) tombstones.delete(mediaId);
  };
  const reset = (key: string, at: number) => {
    const current = progress.get(key);
    if (current && erases({ at }, current)) progress.set(key, { ...current, position: 0, completed: false, updatedAt: at, resetAt: at });
  };
  // First of all: whether a deletion or a reset came before or after them depends on it.
  const restored = restoreDates(ops);
  markCarried(progress, ops, restoreDates(ops, true));
  for (const [mediaId, at] of restored) addedSince(mediaId, at);
  for (const op of ops) {
    if (op.kind === 'progress-carried' || op.kind === 'progress-moved' || op.kind === 'restored' || op.kind === 'joined') continue;
    if (op.kind === 'library-carried') {
      addedSince(op.mediaId, op.at);
    } else if (op.kind === 'library-upsert') {
      const current = library.get(op.entry.mediaId);
      // Queued means added by the user just now, even if a restored backup carries an older date.
      library.set(op.entry.mediaId, { ...op.entry, ...current, addedAt: Math.max(num(op.entry.addedAt), num(current?.addedAt), op.at) });
      if (num(tombstones.get(op.entry.mediaId)?.deletedAt) < op.at) tombstones.delete(op.entry.mediaId);
    } else if (op.kind === 'library-delete') {
      const current = library.get(op.mediaId);
      if (current && num(current.addedAt) > op.at) continue;
      library.delete(op.mediaId);
      tombstones.set(op.mediaId, { mediaId: op.mediaId, deletedAt: Math.max(op.at, num(tombstones.get(op.mediaId)?.deletedAt)) });
    } else if (op.kind === 'category-set') {
      const current = library.get(op.mediaId);
      if (current) library.set(op.mediaId, { ...current, category: categoryName(op.category), lastUpdatedAt: Math.max(num(current.lastUpdatedAt), op.at) });
    } else if (op.kind === 'progress') {
      const current = progress.get(progressKey(op.entry));
      progress.set(progressKey(op.entry), current && !op.decided ? mergeProgressEntries(current, op.entry) : op.entry);
    } else if (op.kind === 'progress-reset') reset(progressKey(op), op.at);
    else for (const [key, p] of progress) if (p.type === op.type) reset(key, op.at);
  }
  return { ...state, library: [...library.values()], progress: [...progress.values()], tombstones: [...tombstones.values()] };
}

/* ───────────────────────── 7 · reconcile ───────────────────────── */

const pickNewer = (a: LibraryEntry, b: LibraryEntry): LibraryEntry => {
  const [newer, older] = a.lastUpdatedAt >= b.lastUpdatedAt ? [a, b] : [b, a];
  return {
    ...newer,
    thumbnailUrl: newer.thumbnailUrl ?? older.thumbnailUrl,
    author: newer.author ?? older.author,
    status: newer.status ?? older.status,
    headers: newer.headers ?? older.headers,
    // The later of the two, so a deletion older than a re-add cannot win afterwards.
    addedAt: Math.max(a.addedAt, b.addedAt),
    lastUpdatedAt: newer.lastUpdatedAt,
  };
};

const latest = <T>(list: readonly T[], key: (v: T) => string, merge: (a: T, b: T) => T) => {
  const map = new Map<string, T>();
  for (const v of list) {
    const before = map.get(key(v));
    map.set(key(v), before ? merge(before, v) : v);
  }
  return map;
};

/** Merges this device with the server snapshot. See the file header for what to do with the result. */
export function reconcileSyncState(local: LocalSyncState, remote: RemoteSyncState, meta: SyncReconcileMeta = {}): SyncReconcileResult {
  const now = num(meta.now) || Date.now();
  const clock = createSyncClock(now, meta.serverTime ?? remote.serverTime);
  const firstSync = !num(meta.lastSyncAt);
  const since = firstSync ? 0 : clock.local(num(meta.lastSyncAt));
  const baseline = firstSync ? null : (meta.baseline ?? null);
  const ops = (meta.pendingOps ?? []).filter(isPendingOp);

  const autoResolved: AutoResolution[] = [];
  const log = (kind: AutoResolutionKind, message: string, mediaId?: string) => void autoResolved.push({ kind, message, at: now, mediaId });
  const interventions: SyncInterventionItem[] = [];
  const plan: SyncPlan = {
    local: { createCategories: [], addToLibrary: [], removeFromLibrary: [], setCategory: [], saveProgress: [], deleteProgress: [] },
    push: { library: [], progress: [], deletedMediaIds: [], migrations: [], quietMediaIds: [] },
  };

  if (clock.skewed) {
    const minutes = Math.round(Math.abs(clock.offset) / 60_000);
    log('clock-skew', `El reloj de este dispositivo va ${plural(minutes, 'minuto', 'minutos')} ${clock.offset > 0 ? 'atrasado' : 'adelantado'}; las fechas se ajustaron a la hora del servidor.`);
  }
  const queued = ops.filter((op) => op.kind !== 'joined').length;
  if (queued) log('pending-ops', `Se ${queued === 1 ? 'recuperó' : 'recuperaron'} ${plural(queued, 'cambio hecho', 'cambios hechos')} sin conexión.`);
  /** What was here when two libraries were joined goes up without becoming news. It changes nothing of what wins. */
  const joinedAt = clock.local(Math.max(0, ...ops.flatMap((op) => (op.kind === 'joined' ? [op.at] : []))));

  /* Everything on the server's clock. `rawLibrary` / `rawProgress` say what the database holds. */
  const rawLibrary = new Map(validEntries(local.library).map((e) => [e.mediaId, e]));
  const rawProgress = new Map(validProgress(local.progress).map((p) => [progressKey(p), p]));
  const opState = applyPendingOps(
    { library: [...rawLibrary.values()], progress: [...rawProgress.values()], tombstones: validTombstones(local.tombstones) },
    ops,
  );
  const mine = new Map(
    validEntries(opState.library).map((e) => {
      const seen = meta.applied?.library?.[e.mediaId];
      const restored = (ts: number, stamp: number | undefined, original: number) => (ts === stamp ? clock.remote(original) : clock.local(ts));
      return [e.mediaId, { ...e, addedAt: restored(e.addedAt, seen?.[0], seen?.[1] ?? 0), lastUpdatedAt: restored(e.lastUpdatedAt, seen?.[3] ?? seen?.[0], seen?.[2] ?? 0) }];
    }),
  );
  const remoteStamp = new Map(validProgress(remote.progress).map((p) => [progressKey(p), p.updatedAt]));
  /** A date of this device's database in server time. The rows it received keep the one they came with. */
  const stampOf = (key: string, ts: number) => {
    const seen = meta.applied?.progress?.[key];
    if (seen && ts === seen[0]) return clock.remote(seen[1]);
    return ts === remoteStamp.get(key) ? clock.remote(ts) : clock.local(ts);
  };
  const onClock = (p: SyncProgressEntry, at: (ts: number) => number) => ({
    ...(p.resetAt ? { resetAt: at(p.resetAt) } : null),
    ...(p.carriedAt ? { carriedAt: at(p.carriedAt) } : null),
    ...(p.keptAt ? { keptAt: at(p.keptAt) } : null),
    ...(Array.isArray(p.moved) ? { moved: [at(num(p.moved[0])), num(p.moved[1])] as const } : null),
  });
  const myProgress = new Map(
    validProgress(opState.progress).map((p) => [progressKey(p), { ...p, updatedAt: stampOf(progressKey(p), p.updatedAt), ...onClock(p, clock.local) }]),
  );
  const theirs = latest(
    validEntries(remote.library).map((e) => ({ ...e, addedAt: clock.remote(e.addedAt), lastUpdatedAt: clock.remote(e.lastUpdatedAt) })),
    (e) => e.mediaId,
    pickNewer,
  );
  const theirProgress = latest(
    validProgress(remote.progress).map((p) => ({ ...p, updatedAt: clock.remote(p.updatedAt), ...onClock(p, clock.remote) })),
    progressKey,
    mergeProgressEntries,
  );
  const remoteLibraryStamp = new Map(validEntries(remote.library).map((e) => [e.mediaId, e.lastUpdatedAt]));

  /* ── 2 · deletions ── */
  const localDeleted = new Map<string, number>();
  const bury = (id: string, at: number) => localDeleted.set(id, Math.max(at, localDeleted.get(id) ?? 0));
  for (const t of opState.tombstones ?? []) bury(t.mediaId, t.agreed ? clock.remote(t.deletedAt) : clock.local(t.deletedAt));
  // Gone since the last sync without a tombstone: this device lost them (a damaged database, an old
  // copy restored). Every way the user has to remove a title leaves one, so a loss never deletes.
  const protectedIds = new Set(Object.keys(baseline ?? {}).filter((id) => !mine.has(id) && !localDeleted.has(id)));
  if (firstSync) {
    // The first sync with an account only adds: these deletions were never about its library.
    for (const id of localDeleted.keys()) if (theirs.has(id)) protectedIds.add(id);
    localDeleted.clear();
  }
  const restoredCount = [...protectedIds].filter((id) => theirs.has(id)).length;
  if (restoredCount) {
    log('wipe-protection', !firstSync
      ? `A este dispositivo le ${restoredCount === 1 ? 'faltaba una obra' : 'faltaban obras'} sin que la${restoredCount === 1 ? '' : 's'} quitaras: se ${restoredCount === 1 ? 'recuperó' : 'recuperaron'} ${plural(restoredCount, 'obra', 'obras')} de la nube en lugar de borrar${restoredCount === 1 ? 'la' : 'las'}.`
      : `Primera sincronización con esta cuenta: se ${restoredCount === 1 ? 'conservó' : 'conservaron'} ${plural(restoredCount, 'obra', 'obras')} de la nube que aquí se habían quitado.`);
  }
  const remoteDeleted = new Map<string, number>();
  /** The date a row has to get past on the server to replace the tombstone. */
  const tombstoneStamp = new Map<string, number>();
  for (const t of validTombstones(remote.deletedMediaIds)) {
    remoteDeleted.set(t.mediaId, Math.max(clock.remote(num(t.removedAt) || t.deletedAt), remoteDeleted.get(t.mediaId) ?? 0));
    tombstoneStamp.set(t.mediaId, Math.max(t.deletedAt, tombstoneStamp.get(t.mediaId) ?? 0));
  }
  const deletion = (mediaId: string, removedAt: number) => {
    const stamp = tombstoneStamp.get(mediaId);
    return { mediaId, deletedAt: Math.max(removedAt, remoteLibraryStamp.get(mediaId) ?? 0, stamp ? stamp + 1 : 0), removedAt };
  };

  const tombstones = new Map<string, number>();
  const addedAt = (e: LibraryEntry | undefined) => (e ? e.addedAt || e.lastUpdatedAt : 0);

  /* ── library ── */
  const merged = new Map<string, LibraryEntry>();
  const unsettled = new Set<string>();
  const decidedCategories = new Set(ops.flatMap((op) => (op.kind === 'category-set' && op.decided ? [op.mediaId] : [])));

  for (const id of new Set([...mine.keys(), ...theirs.keys(), ...localDeleted.keys(), ...remoteDeleted.keys()])) {
    const l = mine.get(id);
    const r = theirs.get(id);
    // A title that is in this library was not deleted here, whatever an old local tombstone says.
    const deletedHere = l ? 0 : (localDeleted.get(id) ?? 0);
    const deletedThere = remoteDeleted.get(id) ?? 0;
    const deletedAt = Math.max(deletedHere, deletedThere);
    const title = l?.title ?? r?.title ?? '';

    if (deletedAt && Math.max(addedAt(l), addedAt(r)) <= deletedAt) {
      if (!r && deletedThere >= deletedHere && !l && now - deletedAt > TOMBSTONE_TTL_MS) continue;
      tombstones.set(id, deletedAt);
      if (rawLibrary.has(id)) plan.local.removeFromLibrary.push(id);
      // The server compares with the last update, and reading elsewhere moves that past the deletion.
      if (r || deletedHere > deletedThere) plan.push.deletedMediaIds.push(deletion(id, deletedAt));
      if (l) log('deletion', `«${title}» se quitó en otro dispositivo y también se quitó aquí.`, id);
      else if (r) log('deletion', `«${title}» sigue eliminada: la quitaste en este dispositivo.`, id);
      continue;
    }
    if (!l && !r) continue;
    if (deletedAt) log('restored', `«${title}» se volvió a añadir después de eliminarla, así que se conserva.`, id);

    if (!l || !r) {
      const only = (l ?? r) as LibraryEntry;
      // The server only revives a deleted title when its last update is later than the deletion.
      const entry = l && deletedThere ? { ...only, lastUpdatedAt: Math.max(only.lastUpdatedAt, only.addedAt, (tombstoneStamp.get(id) ?? deletedThere) + 1) } : only;
      merged.set(id, entry);
      if (l) plan.push.library.push(entry);
      continue;
    }

    const entry: LibraryEntry = { ...pickNewer(l, r), unreadCount: l.unreadCount ?? r.unreadCount };
    const decision: CategoryDecision = decidedCategories.has(id) ? { winner: 'local' } : decideCategory({ local: l, remote: r, base: baseline?.[id]?.[1], since });
    entry.category = decision.winner === 'remote' ? r.category : l.category;
    const differs = categoryKey(l.category) !== categoryKey(r.category);
    if (decision.winner === 'conflict') {
      unsettled.add(id);
      interventions.push({
        id: `category:${id}`,
        kind: 'category-conflict',
        type: l.type,
        title,
        thumbnailUrl: entry.thumbnailUrl,
        mediaId: id,
        local: { category: l.category, updatedAt: l.lastUpdatedAt },
        remote: { category: r.category, updatedAt: r.lastUpdatedAt },
        // A title belongs to exactly one category, so there is nothing to combine.
        actions: [
          { kind: 'keep-local', label: 'Mantener este dispositivo', primary: true },
          { kind: 'use-remote', label: 'Usar la nube' },
        ],
      });
    } else if (differs) {
      // Changing category does not touch the local date; other devices need one to notice it.
      if (decision.winner === 'local') entry.lastUpdatedAt = Math.max(entry.lastUpdatedAt, clock.ceiling);
      log('category', `«${title}» queda en «${categoryLabel(entry.category)}» (${decision.winner === 'local' ? 'la nube' : 'este dispositivo'} tenía «${categoryLabel(decision.winner === 'local' ? r.category : l.category)}»).`, id);
    }
    merged.set(id, entry);
    // A date far in the future says nothing: read as «now», it would be newer than the server's at every sync.
    const here = rawLibrary.get(id);
    const impossible = Math.max(num(here?.addedAt), num(here?.lastUpdatedAt)) > now + DAY_MS;
    const pushes = (decision.winner === 'local' && differs) || (!impossible && (entry.lastUpdatedAt > r.lastUpdatedAt || entry.addedAt > r.addedAt));
    if (pushes && !unsettled.has(id)) plan.push.library.push({ ...entry, lastUpdatedAt: Math.max(entry.lastUpdatedAt, remoteLibraryStamp.get(id) ?? 0) });
  }

  /* ── 9 · migrations ── */
  const follow: FollowMigration[] = [];
  /** When each title came back or became another one: its `addedAt` says that date, but the user added nothing. */
  const cameBack = new Map([...restoreDates(ops)].map(([id, at]) => [id, clock.local(at)]));
  if (meta.migrations && Array.isArray(remote.migrations)) {
    const stored = remote.migrations.flatMap((r) => parseRecord(r) ?? []).map((r) => ({ ...r, at: clock.remote(r.at) }));
    const inCloud = new Set(stored.map((r) => r.id));
    const records = mergeRecords(stored, meta.migrations.map((r) => ({ ...r, at: clock.local(r.at) })));
    plan.push.migrations = records.filter((r) => !inCloud.has(r.id));
    const { redirects, arrivals } = resolveMigrations(records);
    for (const [id, { at }] of arrivals) cameBack.set(id, Math.max(at, cameBack.get(id) ?? 0));
    const removed = new Set<string>();
    const repush = (e: LibraryEntry) => {
      plan.push.library = [...plan.push.library.filter((p) => p.mediaId !== e.mediaId), { ...e, lastUpdatedAt: Math.max(e.lastUpdatedAt, remoteLibraryStamp.get(e.mediaId) ?? 0) }];
    };
    /** The new title, where this device knows it only from the record. Null: the user removed it later. */
    const appear = (id: string, old: Pick<LibraryEntry, 'category' | 'lastUpdatedAt'>): LibraryEntry | null | undefined => {
      const { at, by } = arrivals.get(id) ?? { at: 0, by: undefined };
      const deletedAt = Math.max(localDeleted.get(id) ?? 0, remoteDeleted.get(id) ?? 0);
      if (deletedAt >= at) return null;
      const entry = by?.entry ?? records.find((r) => r.to === id && r.entry)?.entry;
      if (!entry) return undefined;
      const added: LibraryEntry = { ...entry, mediaId: id, category: old.category, addedAt: at, lastUpdatedAt: Math.max(at, old.lastUpdatedAt, (tombstoneStamp.get(id) ?? 0) + 1) };
      merged.set(id, added);
      tombstones.delete(id);
      plan.push.deletedMediaIds = plan.push.deletedMediaIds.filter((d) => d.mediaId !== id);
      plan.local.removeFromLibrary = plan.local.removeFromLibrary.filter((m) => m !== id);
      repush(added);
      return added;
    };
    for (const [from, { end, by, at }] of redirects) {
      const old = merged.get(from);
      // Added again after it was migrated: the user wants both.
      if (old && old.addedAt > at && old.addedAt > (arrivals.get(from)?.at ?? 0)) continue;
      const own = by.from === from;
      // Opposite ones on two devices: each removed what the other kept, and the one that lost had removed the title that stays.
      const lost = !old && !merged.has(end) && (localDeleted.has(end) || remoteDeleted.has(end)) ? records.find((r) => r.from === end) : undefined;
      if (lost) appear(end, { category: lost.category ?? by.category ?? DEFAULT_CATEGORY, lastUpdatedAt: at });
      if (old) {
        const target = merged.get(end) ?? appear(end, old);
        if (target === undefined) continue; // nothing says what the new title is: the old one stays
        const changed = own && by.category !== undefined ? categoryKey(old.category) !== categoryKey(by.category) : true;
        const free = target && (isDefault(target.category) || (own && by.category !== undefined && categoryKey(target.category) === categoryKey(by.category)));
        if (target && free && changed && !isDefault(old.category) && !by.leave?.includes('category')) {
          target.category = old.category;
          target.lastUpdatedAt = Math.max(target.lastUpdatedAt, clock.ceiling);
          repush(target);
        }
        merged.delete(from);
        removed.add(from);
        const deletedAt = Math.max(at, old.addedAt);
        tombstones.set(from, deletedAt);
        if (theirs.has(from)) plan.push.deletedMediaIds.push(deletion(from, deletedAt));
        if (rawLibrary.has(from)) plan.local.removeFromLibrary.push(from);
        log('migration', target ? `«${old.title}» se migró a otra fuente: solo queda la nueva, con el avance de todos tus dispositivos.` : `«${old.title}» se migró y después se quitó en otro dispositivo.`, from);
      }
      const to = merged.get(end);
      if (to) follow.push({ from, to, at, leave: own ? (by.leave ?? []) : [] });
    }
    if (removed.size) {
      plan.push.library = plan.push.library.filter((e) => !removed.has(e.mediaId));
      removed.forEach((id) => unsettled.delete(id));
      interventions.splice(0, interventions.length, ...interventions.filter((i) => !('mediaId' in i && removed.has(i.mediaId))));
    }
  }

  plan.push.quietMediaIds = plan.push.library.filter((e) => e.addedAt <= Math.max(joinedAt, cameBack.get(e.mediaId) ?? 0)).map((e) => e.mediaId);

  const categories = mergeCategories(local.categories, remote.categories, [...merged.values()]);
  // Without the local list there is no telling which ones are missing.
  if (local.categories) plan.local.createCategories = categories.created;
  for (const [id, entry] of merged) {
    entry.category = categories.spelling(entry);
    const here = rawLibrary.get(id);
    if (!here) plan.local.addToLibrary.push(entry);
    else if (categoryKey(here.category) !== categoryKey(entry.category)) plan.local.setCategory.push({ mediaId: id, category: entry.category });
  }

  /* ── 1 · progress ── */
  const mergedProgress: SyncProgressEntry[] = [];
  const decidedProgress = new Set(ops.flatMap((op) => (op.kind === 'progress' && op.decided ? [progressKey(op.entry)] : [])));
  // Marking as unread, or migrating, deletes the local row, so the reset may have nothing local to sit on.
  const resets = new Map<string, Reset[]>();
  const addReset = (key: string, reset: Reset) => void resets.set(key, [...(resets.get(key) ?? []), reset]);
  for (const op of ops) {
    if (op.kind === 'progress-reset') addReset(progressKey(op), { at: clock.local(op.at) });
    if (op.kind !== 'progress-moved') continue;
    for (const [itemUrl, updatedAt, point] of op.items) {
      const key = progressKey({ mediaId: op.mediaId, itemUrl });
      addReset(key, { at: stampOf(key, updatedAt), moved: [clock.local(op.at), num(point)] });
    }
  }
  /** The whole history of each type: one date for all its rows. */
  const cleared = new Map(ops.flatMap((op) => (op.kind === 'progress-cleared' ? [[op.type, { at: clock.local(op.at) } as Reset] as const] : [])));
  const resetsOf = (key: string, p: SyncProgressEntry): Reset[] => {
    const all = cleared.get(p.type);
    return [...(resets.get(key) ?? []), ...(all ? [all] : [])];
  };
  /** The reset of `r` that applies, if any. One made by a migration also covers a later row that says nothing new. */
  const resetOf = (key: string, r: SyncProgressEntry): Reset | undefined =>
    (isCleared(r) ? (resets.get(key) ?? []) : resetsOf(key, r))
      .map((reset): Reset => {
        const [at, point] = reset.moved ?? [0, 0];
        const known = reset.moved && r.updatedAt <= at && (point < 0 || (!r.completed && r.position <= point));
        return known ? { ...reset, at: Math.max(reset.at, r.updatedAt) } : reset;
      })
      .filter((reset) => erases(reset, r))
      .sort((a, b) => b.at - a.at)[0];
  const kept = new Map<string, { title: string; items: number }>();

  for (const key of new Set([...myProgress.keys(), ...theirProgress.keys()])) {
    let l = myProgress.get(key);
    const r = theirProgress.get(key);
    const reset = !l && r ? resetOf(key, r) : undefined;
    if (r && reset) l = { ...r, position: 0, completed: false, updatedAt: reset.at, resetAt: Math.max(reset.at, num(r.resetAt)), moved: reset.moved, carriedAt: undefined, keptAt: undefined };
    else if (l && !l.resetAt) {
      // Started again after marking it as unread, or brought back by another migration.
      const last = resetsOf(key, l).reduce((a, b) => (b.at > a.at ? b : a), { at: 0 } as Reset);
      if (last.at) l = { ...l, resetAt: last.at, moved: last.moved };
    }
    const decided = decidedProgress.has(key);
    const entry = l && r ? (decided ? { ...l, updatedAt: Math.max(l.updatedAt, r.updatedAt) } : mergeProgressEntries(l, r)) : ((l ?? r) as SyncProgressEntry);

    if (l && (!r || !sameProgress(entry, r))) {
      const updatedAt = Math.max(entry.updatedAt, remoteStamp.get(key) ?? 0);
      const joined = updatedAt <= joinedAt && !isCleared(entry);
      plan.push.progress.push({ ...entry, updatedAt, ...(joined ? { carriedAt: Math.max(joinedAt, num(entry.carriedAt)) } : null), ...(meta.deviceId ? { deviceId: meta.deviceId } : null) });
    }
    const here = rawProgress.get(key);
    if (isCleared(entry)) {
      if (here) plan.local.deleteProgress.push({ mediaId: entry.mediaId, itemUrl: entry.itemUrl });
      continue;
    }
    mergedProgress.push(entry);
    if (!here || !samePoint(here, entry)) plan.local.saveProgress.push(entry);
    if (!l || !r || samePoint(l, r)) continue;

    const summary = kept.get(entry.mediaId) ?? { title: entry.mediaTitle, items: 0 };
    kept.set(entry.mediaId, { ...summary, items: summary.items + 1 });

    // Worth asking only when *another* device got clearly further and this would silently undo it.
    const [newer, older] = l.updatedAt >= r.updatedAt ? [l, r] : [r, l];
    const otherDevice = Boolean(meta.deviceId && r.deviceId && r.deviceId !== meta.deviceId);
    const concurrent = since > 0 && l.updatedAt > since && r.updatedAt > since;
    if (decided || entry.completed || entry.resetAt || !otherDevice || !concurrent) continue;
    if (older.position - newer.position <= Math.max(l.total, r.total) * REGRESSION_SHARE) continue;
    interventions.push({
      id: `progress:${key}`,
      kind: 'progress-conflict',
      type: entry.type,
      title: entry.mediaTitle,
      thumbnailUrl: entry.thumbnailUrl,
      mediaId: entry.mediaId,
      itemName: entry.itemName,
      local: l,
      remote: r,
      actions: [
        { kind: 'merge', label: 'Combinar', primary: true },
        { kind: 'keep-local', label: 'Mantener este dispositivo' },
        { kind: 'use-remote', label: 'Usar la nube' },
      ],
    });
  }
  for (const [mediaId, { title, items }] of kept) {
    log('progress', `«${title}»: se combinó el avance de ${plural(items, 'capítulo o episodio', 'capítulos o episodios')} sin perder lo ya terminado.`, mediaId);
  }

  /* ── 5 · the same title from two sources ── */
  const titleKey = (e: LibraryEntry) => `${e.type}|${normalizeTitle(e.title)}`;
  const byTitle = new Map<string, LibraryEntry>();
  for (const [id, e] of merged) if (mine.has(id) && !byTitle.has(titleKey(e))) byTitle.set(titleKey(e), e);
  for (const [id, incoming] of merged) {
    if (mine.has(id)) continue; // two that were already here are the user's own choice
    const here = byTitle.get(titleKey(incoming));
    if (!here || here.sourceId === incoming.sourceId) continue;
    interventions.push({
      id: `duplicate:${[here.mediaId, id].sort().join('|')}`,
      kind: 'duplicate-title',
      type: here.type,
      title: here.title,
      thumbnailUrl: here.thumbnailUrl ?? incoming.thumbnailUrl,
      local: here,
      remote: incoming,
      actions: [
        { kind: 'merge', label: 'Combinar', primary: true },
        { kind: 'keep-both', label: 'Conservar ambas' },
      ],
    });
  }

  /* ── 3 · sources ── */
  const sourceMappings: SyncReconcileResult['sourceMappings'] = {};
  if (meta.context && meta.installedExtensions?.length) {
    const groups = new Map<string, LibraryEntry[]>();
    for (const e of merged.values()) groups.set(e.sourceId, [...(groups.get(e.sourceId) ?? []), e]);
    const missing: MissingExtensionIntervention[] = [];
    for (const [sourceId, entries] of groups) {
      const resolution = resolveCrossDeviceSource(entries[0], meta.installedExtensions, meta.context);
      if (resolution.status === 'auto-mapped') {
        const { resolvedSourceId, lookup, reason } = resolution;
        sourceMappings[sourceId] = { resolvedSourceId, lookup };
        log('source-mapped', `${reason} Se usará para ${entries.length === 1 ? `«${entries[0].title}»` : `${entries.length} obras sincronizadas`}.`);
      } else if (resolution.status === 'missing') {
        missing.push({ ...resolution.intervention, titles: entries.map((e) => e.title), mediaIds: entries.map((e) => e.mediaId) });
      }
    }
    interventions.push(...groupBackupSources(missing));
  }

  const snoozed = new Set(meta.snoozed ?? []);
  return {
    autoResolved,
    interventions: interventions.filter((i) => !snoozed.has(i.id)),
    mergedLibrary: [...merged.values()].sort((a, b) => b.lastUpdatedAt - a.lastUpdatedAt),
    mergedProgress: mergedProgress.sort((a, b) => b.updatedAt - a.updatedAt),
    mergedCategories: categories.merged,
    tombstones: [...tombstones].map(([mediaId, deletedAt]) => ({ mediaId, deletedAt, agreed: true as const })),
    sourceMappings,
    unsettledMediaIds: [...unsettled],
    follow,
    plan,
  };
}

/**
 * Baseline for the next sync. Pass what `getLibrary()` returns **after** writing the plan, not
 * `mergedLibrary`: a title the database refused would otherwise look deleted next time. Titles with
 * an open conflict keep their old baseline, so the conflict is found again until it is settled.
 */
export function buildSyncBaseline(stored: readonly LibraryEntry[], unsettledMediaIds: readonly string[] = [], previous: SyncBaseline | null = null): SyncBaseline {
  const open = new Set(unsettledMediaIds);
  const next: Record<string, readonly [number, string]> = {};
  for (const e of stored) {
    if (!open.has(e.mediaId)) next[e.mediaId] = [e.lastUpdatedAt, e.category];
    else if (previous?.[e.mediaId]) next[e.mediaId] = previous[e.mediaId];
  }
  return next;
}

export const emptyAppliedLedger = (): AppliedLedger => ({ library: {}, progress: {} });

/** Remembers the original dates of the rows that were just written with `addToLibrary`. */
export function recordAppliedLibrary(ledger: AppliedLedger, rows: ReadonlyArray<{ saved: LibraryEntry; original: LibraryEntry }>): AppliedLedger {
  const library = { ...ledger.library };
  for (const { saved, original } of rows) {
    const dates = [saved.addedAt, original.addedAt, original.lastUpdatedAt] as const;
    library[saved.mediaId] = saved.lastUpdatedAt === saved.addedAt ? [...dates] : [...dates, saved.lastUpdatedAt];
  }
  return { ...ledger, library };
}

/** Whether a row stored with its original date needs writing down: a slow clock would move that date forward. */
const needsNote = ([stored, original]: readonly [number, number], clockIsSlow: boolean) => stored !== original || clockIsSlow;

/** The same for those written with `saveProgress`, which keeps the date they came with: only the exceptions are noted. */
export function recordAppliedProgress(
  ledger: AppliedLedger,
  rows: ReadonlyArray<{ saved: ProgressEntry; original: ProgressEntry }>,
  clockIsSlow = false,
): AppliedLedger {
  const progress = { ...ledger.progress };
  for (const { saved, original } of rows) {
    const dates = [saved.updatedAt, original.updatedAt] as [number, number];
    if (needsNote(dates, clockIsSlow)) progress[progressKey(saved)] = dates;
    else delete progress[progressKey(saved)];
  }
  return { ...ledger, progress };
}

/**
 * Leaves only the notes that still say something: those of rows that changed since, that are gone or that
 * kept their date do not. Thousands of them would fill the storage. Give it everything the database holds.
 */
export function pruneAppliedLedger(ledger: AppliedLedger, stored: Pick<LocalSyncState, 'library' | 'progress'>, clockIsSlow: boolean): AppliedLedger {
  const out = emptyAppliedLedger();
  for (const e of stored.library) {
    const seen = ledger.library[e.mediaId];
    if (seen && (seen[0] === e.addedAt || (seen[3] ?? seen[0]) === e.lastUpdatedAt)) out.library[e.mediaId] = seen;
  }
  for (const p of stored.progress) {
    const seen = ledger.progress[progressKey(p)];
    if (seen && seen[0] === p.updatedAt && needsNote(seen, clockIsSlow)) out.progress[progressKey(p)] = seen;
  }
  return out;
}
export const appliedLedgerSize = (l: AppliedLedger): number => Object.keys(l.library).length + Object.keys(l.progress).length;

/* ───────────────────────── user choices ───────────────────────── */

export interface InterventionChoicePlan {
  setCategory?: { mediaId: string; category: string };
  saveProgress: SyncProgressEntry[];
  /** Only after `saveProgress` succeeded. */
  removeFromLibrary: string[];
  /** To upload with the next sync. */
  ops: PendingOp[];
  /** Progress with no matching chapter in the kept source. It stays in the history. */
  unmatched: SyncProgressEntry[];
}

/**
 * Writes needed for a conflict or duplicate choice. `merge` on a duplicate keeps this device's copy;
 * `data` brings the progress of both copies and the chapter list of the kept one, which is what
 * allows moving progress between sources with different URLs (matched by number).
 */
export function planInterventionChoice(
  item: Exclude<SyncInterventionItem, MissingExtensionIntervention>,
  choice: SyncActionKind,
  now: number = Date.now(),
  data: { progress?: readonly SyncProgressEntry[]; targetItems?: readonly ChapterOrEpisode[] } = {},
): InterventionChoicePlan {
  const out: InterventionChoicePlan = { saveProgress: [], removeFromLibrary: [], ops: [], unmatched: [] };
  if (item.kind === 'category-conflict') {
    if (choice !== 'keep-local' && choice !== 'use-remote') return out;
    const { category } = choice === 'keep-local' ? item.local : item.remote;
    out.setCategory = { mediaId: item.mediaId, category };
    out.ops.push({ kind: 'category-set', mediaId: item.mediaId, category, at: now, decided: true });
    return out;
  }
  if (item.kind === 'progress-conflict') {
    const { local, remote } = item;
    const base = choice === 'keep-local' ? local : choice === 'use-remote' ? remote : choice === 'merge' ? (local.position >= remote.position ? local : remote) : null;
    if (!base) return out;
    const entry: SyncProgressEntry = { ...base, updatedAt: now, deviceId: undefined };
    out.saveProgress.push(entry);
    out.ops.push({ kind: 'progress', entry, at: now, decided: true });
    return out;
  }
  if (choice !== 'merge') return out;

  const { local: keep, remote: drop } = item;
  const progress = validProgress(data.progress);
  const number = (n: number) => num(n).toFixed(2);
  const targets = new Map<string, { url: string; name: string; number: number }>();
  for (const i of data.targetItems ?? []) if (i.number >= 0 && !targets.has(number(i.number))) targets.set(number(i.number), i);
  const existing = new Map<string, SyncProgressEntry>();
  for (const p of progress) {
    if (p.mediaId !== keep.mediaId) continue;
    existing.set(p.itemUrl, p);
    if (p.itemNumber >= 0 && !targets.has(number(p.itemNumber))) targets.set(number(p.itemNumber), { url: p.itemUrl, name: p.itemName, number: p.itemNumber });
  }
  for (const p of progress.filter((e) => e.mediaId === drop.mediaId).sort((a, b) => a.updatedAt - b.updatedAt)) {
    const target = p.itemNumber >= 0 ? targets.get(number(p.itemNumber)) : undefined;
    if (!target) {
      out.unmatched.push(p);
      continue;
    }
    const moved: SyncProgressEntry = {
      ...p,
      mediaId: keep.mediaId,
      sourceId: keep.sourceId,
      mediaTitle: keep.title,
      mediaUrl: keep.url,
      thumbnailUrl: keep.thumbnailUrl,
      headers: keep.headers,
      itemUrl: target.url,
      itemName: target.name,
      itemNumber: target.number,
    };
    const before = existing.get(target.url);
    const entry = before ? mergeProgressEntries(before, moved) : moved;
    if (before && sameProgress(before, entry)) continue;
    existing.set(target.url, entry);
    out.saveProgress = [...out.saveProgress.filter((s) => s.itemUrl !== target.url), entry];
  }
  out.removeFromLibrary.push(drop.mediaId);
  out.ops.push(...out.saveProgress.map((entry): PendingOp => ({ kind: 'progress', entry, at: now })), { kind: 'library-delete', mediaId: drop.mediaId, at: now });
  return out;
}

/* ───────────────────────── Storage ───────────────────────── */

export const SYNC_STORAGE_KEYS = {
  tombstones: 'kaniyomi:sync.tombstones',
  pendingOps: 'kaniyomi:sync.pendingOps',
  applied: 'kaniyomi:sync.applied',
  snoozed: 'kaniyomi:sync.snoozed',
  interventions: 'kaniyomi:sync.interventions',
  migrations: 'kaniyomi:sync.migrations',
} as const;
type StorageKey = (typeof SYNC_STORAGE_KEYS)[keyof typeof SYNC_STORAGE_KEYS];

/** Values that did not fit or could not be stored: kept for this session. */
const memory = new Map<StorageKey, string>();

export function readSyncStorage(key: StorageKey): unknown {
  try {
    const raw = memory.get(key) ?? (typeof localStorage === 'undefined' ? null : localStorage.getItem(key));
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

export function writeSyncStorage(key: StorageKey, value: unknown): void {
  const raw = JSON.stringify(value);
  if (writeRaw(key, raw)) memory.delete(key);
  else memory.set(key, raw);
}

const readList = (key: StorageKey): unknown[] => {
  const v = readSyncStorage(key);
  return Array.isArray(v) ? v : [];
};
const ofAccount = (account?: string) => (v: { account?: string }) => !account || !v.account || v.account === account;

export const readTombstones = (account?: string): SyncTombstone[] =>
  validTombstones(readList(SYNC_STORAGE_KEYS.tombstones) as SyncTombstone[]).filter(ofAccount(account));

/** Call after every `removeFromLibrary` the user asked for. */
export function recordTombstone(mediaId: string, account?: string, deletedAt: number = Date.now()): void {
  if (!mediaId) return;
  const others = readTombstones().filter((t) => t.mediaId !== mediaId || t.account !== account);
  writeSyncStorage(SYNC_STORAGE_KEYS.tombstones, [...others, { mediaId, deletedAt, account }]);
}

/** Replaces the account's tombstones with `result.tombstones`. */
export function saveTombstones(tombstones: readonly SyncTombstone[], account?: string): void {
  const others = account ? readTombstones().filter((t) => t.account && t.account !== account) : [];
  writeSyncStorage(SYNC_STORAGE_KEYS.tombstones, [...others, ...tombstones.map((t) => ({ ...t, account }))]);
}

export const readPendingOps = (account?: string): PendingOp[] => readList(SYNC_STORAGE_KEYS.pendingOps).filter(isPendingOp).filter(ofAccount(account));

export function queuePendingOp(op: PendingOp): void {
  queuePendingOps([op]);
}

/**
 * Queues many changes with one write; `replaced` leave the queue in the same step. Returns whether it
 * was stored: if not (no room), it only lasts until the app closes.
 */
export function queuePendingOps(ops: readonly PendingOp[], replaced: readonly PendingOp[] = []): boolean {
  if (ops.length || replaced.length) writeSyncStorage(SYNC_STORAGE_KEYS.pendingOps, enqueuePendingOps(acknowledgePendingOps(readPendingOps(), replaced), ops));
  return !memory.has(SYNC_STORAGE_KEYS.pendingOps);
}

let currentAccount: () => string | undefined = () => undefined;
/** Whose changes are written down from here. Set by `api.ts`, which knows the session. */
export const setSyncAccountSource = (source: () => string | undefined): void => void (currentAccount = source);

/** Same key as in `sync.tsx`, the only one that writes it. */
export const BASELINE_KEY = 'kaniyomi:sync.baseline';

/**
 * Call after restoring a backup, with every title that got something back (in the library or in the history).
 * The rows keep their old dates, so without this an older deletion or «no leído» would undo the restore in
 * the next sync. What was read or removed after `at`, here or elsewhere, still wins. Works without a session.
 * A restore that writes row by row calls it before the first one, with all of them: the app may close halfway. At the
 * end it calls what this returns, which leaves the queue without that note, and then again with what was restored.
 * `half: 'library'`: the user left the progress of the copy out, so that of here did not come back from anywhere.
 */
export function noteRestore({ at, mediaIds, libraryWasEmpty, half }: { at: number; mediaIds: readonly string[]; libraryWasEmpty: boolean; half?: 'library' }): () => void {
  // What was agreed with the server says nothing about a database that started again from an old copy.
  if (libraryWasEmpty) writeRaw(BASELINE_KEY, null);
  const ids = groupIds(mediaIds.filter(text));
  if (!ids.length) return () => undefined;
  const note: PendingOp = { kind: 'restored', at: num(at) || Date.now(), account: currentAccount(), ids, ...(half && { half }) };
  // Those of earlier restores lose the titles of this one, and have to get them back if it brings nothing.
  const earlier = readPendingOps().filter((op) => op.kind === 'restored' && op.at < note.at);
  queuePendingOp(note);
  return () => writeSyncStorage(SYNC_STORAGE_KEYS.pendingOps, [...earlier, ...acknowledgePendingOps(readPendingOps(), [note, ...earlier])]);
}

let turn: Promise<unknown> = Promise.resolve();
let changes = 0;
let waiting = 0;
/** One at a time: a restore, a migration, or a sync that is writing. Never one inside another: it would wait for itself. */
export function databaseTurn<T>(job: () => Promise<T>): Promise<T> {
  const run = turn.then(job);
  turn = run.catch(() => undefined);
  return run;
}
/**
 * Every restore, and every migration, runs in here. A sync in the middle would take the note of a restore as done with
 * half of the titles still to be written, and would write over a migration the plan it made without it.
 */
export function changeTurn<T>(job: () => Promise<T>): Promise<T> {
  changes++;
  waiting++;
  return databaseTurn(() => {
    waiting--;
    return job();
  });
}
export const restoreTurn = changeTurn;
/** Restores and migrations asked for since the app started: what a sync read before the last one is old. */
export const changesSoFar = (): number => changes;
/** Whether one of them is waiting for its turn right now. The user is looking at it: a long download gives way. */
export const isChangeWaiting = (): boolean => waiting > 0;

/** What remains of a restore, or of joining two libraries, after a sync that left out a half, or that could not read some titles. */
export function restoreLeft(op: PendingOp, synced: { library: boolean; history: boolean; unread: ReadonlySet<string> }): PendingOp[] {
  if (op.kind !== 'restored' && op.kind !== 'joined') return [];
  const waits = (half: 'library' | 'history') => !synced[half] && (!op.half || op.half === half);
  if (waits('history')) return [{ ...op, half: 'history' }];
  if (waits('library')) return [{ ...op, half: 'library' }];
  if (op.kind === 'joined' || op.half === 'library') return [];
  const ids = groupIds(restoredIds(op).filter((id) => synced.unread.has(id)));
  return ids.length ? [{ ...op, ids, half: 'history' }] : [];
}

/** Everything written down for the next sync, of any account. Only for a device whose library is about to be replaced. */
export function forgetChanges(): void {
  for (const key of ['tombstones', 'pendingOps'] as const) writeSyncStorage(SYNC_STORAGE_KEYS[key], []);
  writeSyncStorage(SYNC_STORAGE_KEYS.migrations, {});
}

/** Call with the same list given to `reconcileSyncState`, once the push was accepted. */
export function confirmPendingOps(sent: readonly PendingOp[]): void {
  writeSyncStorage(SYNC_STORAGE_KEYS.pendingOps, acknowledgePendingOps(readPendingOps(), sent));
}

/* Migration records, by the account they belong to. Those under '' were made without a session. */

/** `sent`: the server has it. It stays, without its details, to know what later migrations came after. */
type StoredRecord = MigrationRecord & { sent?: true };
/** Of each account, how many sent ones are kept, and how many of nobody's. */
const MAX_SENT_RECORDS = 2_000;
const MAX_UNOWNED_RECORDS = 3_000;

function recordBook(): Record<string, StoredRecord[]> {
  const v = readSyncStorage(SYNC_STORAGE_KEYS.migrations);
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
  const parse = (r: unknown): StoredRecord[] => {
    const record = parseRecord(r);
    return record ? [{ ...record, ...((r as StoredRecord).sent ? { sent: true as const } : null) }] : [];
  };
  return Object.fromEntries(Object.entries(v).map(([account, list]) => [account, Array.isArray(list) ? list.flatMap(parse) : []]));
}
const newest = (list: readonly StoredRecord[], size: number) => (list.length > size ? [...list].sort((a, b) => b.at - a.at).slice(0, size) : [...list]);

/** Migrations of `account` that the server does not have yet. */
export const unsentMigrations = (account: string): MigrationRecord[] => (recordBook()[account] ?? []).filter((r) => !r.sent).map(({ sent: _sent, ...r }) => r);

/** Writes down a migration of `account`, or of nobody yet. Returns whether it was stored for good. */
export function noteMigration(record: Omit<MigrationRecord, 'after'>, account = ''): boolean {
  const book = recordBook();
  const mine = book[account] ?? [];
  const after = recordsAbout([...mine, ...(account ? (book[''] ?? []) : [])], [record.from, record.to]);
  const list: StoredRecord[] = [...mine, fitRecord<StoredRecord>({ ...record, ...(after.length ? { after } : null) })];
  book[account] = account ? list : newest(list, MAX_UNOWNED_RECORDS);
  writeSyncStorage(SYNC_STORAGE_KEYS.migrations, book);
  return !memory.has(SYNC_STORAGE_KEYS.migrations);
}

/** The migration did not finish: nothing to tell the others. */
export function forgetMigration(id: string): void {
  writeSyncStorage(SYNC_STORAGE_KEYS.migrations, Object.fromEntries(Object.entries(recordBook()).map(([account, list]) => [account, list.filter((r) => r.id !== id || r.sent)])));
}

/** Before a sync sends anything: those made without a session are of this account from now on, and of no other. */
export function claimMigrations(account: string): void {
  const { '': unowned = [], ...book } = recordBook();
  if (unowned.length) writeSyncStorage(SYNC_STORAGE_KEYS.migrations, { ...book, [account]: [...(book[account] ?? []), ...unowned] });
}

/** Everything written down for `from` is of `to`. */
export function renameSyncAccount(from: string, to: string): void {
  const rename = <T extends { account?: string }>(v: T): T => (v.account === from ? { ...v, account: to } : v);
  const [tombstones, ops] = [readTombstones(), readPendingOps()];
  if (tombstones.some((t) => t.account === from)) writeSyncStorage(SYNC_STORAGE_KEYS.tombstones, tombstones.map(rename));
  if (ops.some((op) => op.account === from)) writeSyncStorage(SYNC_STORAGE_KEYS.pendingOps, enqueuePendingOps([], ops.map(rename)));
  const { [from]: records, ...book } = recordBook();
  if (records) writeSyncStorage(SYNC_STORAGE_KEYS.migrations, { ...book, [to]: mergeRecords(book[to] ?? [], records) });
}

/** After a sync: what the server has now. `inCloud`: the ones it had plus the ones it just accepted. */
export function saveSentMigrations(account: string, inCloud: readonly MigrationRecord[]): void {
  const book = recordBook();
  const sent = new Set(inCloud.map((r) => r.id));
  const waiting = (book[account] ?? []).filter((r) => !r.sent && !sent.has(r.id));
  const known = newest(inCloud.map(({ id, from, to, at, after }) => ({ id, from, to, at, ...(after ? { after } : null), sent: true })), MAX_SENT_RECORDS);
  const next = { ...book, [account]: [...known, ...waiting] };
  if (JSON.stringify(next) !== JSON.stringify(book)) writeSyncStorage(SYNC_STORAGE_KEYS.migrations, next);
}

export function readAppliedLedger(): AppliedLedger {
  const v = readSyncStorage(SYNC_STORAGE_KEYS.applied) as Partial<AppliedLedger> | null;
  return { library: { ...v?.library }, progress: { ...v?.progress } };
}
export const saveAppliedLedger = (ledger: AppliedLedger): void => writeSyncStorage(SYNC_STORAGE_KEYS.applied, ledger);

const SNOOZE_MS = 7 * 24 * 60 * 60_000;

function snoozes(now: number): Record<string, number> {
  const v = readSyncStorage(SYNC_STORAGE_KEYS.snoozed);
  if (!v || typeof v !== 'object') return {};
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter((e): e is [string, number] => num(e[1]) > now));
}
/** Ids the user chose to skip; they come back after a week. */
export const readSnoozedInterventions = (now: number = Date.now()): string[] => Object.keys(snoozes(now));
export function snoozeIntervention(id: string, now: number = Date.now()): void {
  writeSyncStorage(SYNC_STORAGE_KEYS.snoozed, { ...snoozes(now), [id]: now + SNOOZE_MS });
}
