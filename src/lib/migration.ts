/**
 * Source migration (Aniyomi / Mihon «Migrar»): moving a title to another source, or copying it.
 *
 *   plan  → reads the new title, its chapters and what the old one has (nothing is written).
 *   apply → writes the new title first and removes the old one last, so a failure never loses it.
 *   match → the smart search of mass migration: finds the title in the sources by priority, and
 *           checks that what was read is there.
 *
 * What it carries, each behind a flag the user can turn off: reading / watching progress (with the
 * page or second, not only «read»), bookmarks, category, tracker links. The date it was added and
 * the reader settings of the title always follow it. Downloads of the old title can be deleted.
 *
 * The screens are in `src/views/migration/`.
 */
import { useSyncExternalStore } from 'react';
import type { ChapterOrEpisode, ExtensionMeta, LibraryEntry, MediaItem, MediaType, ProgressEntry } from '@shared/types';
import { api, errorMessage, rawApi, sourceContext, syncAccount } from '@/lib/api';
import { withReason } from '@/lib/plainErrors';
import { copyChapterBookmarks, getBookmarks, removeChapterBookmarks } from '@/lib/bookmarks';
import { log } from '@/lib/diagnostics';
import { hostGate, sourceHealth } from '@/lib/sourceHealth';
import { getDeviceId } from '@/lib/socialClient';
import { writeRaw, writeStored } from '@/lib/storage';
import { CLOCK_TOLERANCE_MS, changeTurn, forgetMigration, noteMigration, queuePendingOps, readAppliedLedger, readPendingOps, readTombstones, type LeftOut, type PendingOp } from '@/lib/syncResolver';
import { bindingsFor, copyTrackerBindings, removeTrackerBindings } from '@/lib/trackerStore';
import {
  CONFIDENT_MATCH,
  MIN_MATCH,
  SAME_TITLE,
  chaptersLeftBehind,
  comparableLatest,
  countChapters,
  latestNumber,
  mapChapterUrls,
  mapChapters,
  needsOldList,
  sameText,
  smartQueries,
  titleSimilarity,
  type ChapterMapping,
  type Coverage,
} from '@/lib/migrationMatch';
import { byCoverage, compareSources, hasGoodCoverage, pickMatch, protectedLast } from '@/lib/migrationSearch';

export { CONFIDENT_MATCH, MIN_MATCH, SAME_TITLE, countChapters, findDuplicates, hasNewChapters, sameText, titleSimilarity, latestNumber, type Coverage } from '@/lib/migrationMatch';

/* ═════════════════════ Small persisted stores ═════════════════════ */

export interface Store<T> {
  get: () => T;
  set: (v: T) => void;
  subscribe: (l: () => void) => () => void;
}

/**
 * With `key` the value is kept as `kaniyomi:<key>` in localStorage; without it, only in memory.
 * `parse` turns what was stored (any JSON at all) into a valid value.
 */
function persisted<T>(key: string | null, initial: T, parse?: (stored: unknown) => T): Store<T> {
  let value = initial;
  try {
    const raw = key ? localStorage.getItem(`kaniyomi:${key}`) : null;
    if (raw && parse) value = parse(JSON.parse(raw));
  } catch {
    /* storage blocked or bad JSON: defaults */
  }
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (v) => {
      value = v;
      // Without room it lasts until the app closes.
      if (key) writeStored(`kaniyomi:${key}`, v);
      listeners.forEach((l) => l());
    },
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
}

export function useMigrationStore<T>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

/* ═════════════════════ What to carry ═════════════════════ */

export interface MigrationFlags {
  /** Read / watched state, page or second, of every chapter / episode that has a counterpart. */
  progress: boolean;
  bookmarks: boolean;
  category: boolean;
  trackers: boolean;
  /** Delete the downloads of the old title (migrate only). */
  deleteDownloads: boolean;
}

export const DEFAULT_FLAGS: MigrationFlags = { progress: true, bookmarks: true, category: true, trackers: true, deleteDownloads: false };

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const bool = (v: unknown, fallback: boolean) => (typeof v === 'boolean' ? v : fallback);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** Stored flags, field by field. Deleting downloads needs a literal `true`: anything else is off. */
export function parseMigrationFlags(stored: unknown): MigrationFlags {
  const v = isRecord(stored) ? stored : {};
  return {
    progress: bool(v.progress, DEFAULT_FLAGS.progress),
    bookmarks: bool(v.bookmarks, DEFAULT_FLAGS.bookmarks),
    category: bool(v.category, DEFAULT_FLAGS.category),
    trackers: bool(v.trackers, DEFAULT_FLAGS.trackers),
    deleteDownloads: v.deleteDownloads === true,
  };
}

export const migrationFlagsStore = persisted<MigrationFlags>('migrate.flags', DEFAULT_FLAGS, parseMigrationFlags);

/** How sources are searched; shared by the single search and mass migration. */
export interface MigrationSearchPrefs {
  /** Search screen: every source of the languages in use, or only the pinned ones. */
  scope: 'all' | 'pinned';
  /** Search screen: hide sources without results. */
  onlyHits: boolean;
  /** Mass migration: source ids in priority order. Sources missing from it go after, in the default order. */
  order: string[];
  /** Mass migration: source ids left out. */
  excluded: string[];
  /** Mass migration: more queries per title (Mihon's «búsqueda avanzada»). Slower. */
  deep: boolean;
  /** Mass migration: pick the source with most chapters instead of the first by priority. */
  preferMoreChapters: boolean;
  /** Mass migration: leave out titles that found nothing. */
  hideUnmatched: boolean;
  /** Mass migration: leave out titles whose match has no chapter newer than the last one read. */
  onlyWithNewChapters: boolean;
}

export const DEFAULT_SEARCH_PREFS: MigrationSearchPrefs = {
  scope: 'all',
  onlyHits: false,
  order: [],
  excluded: [],
  deep: false,
  preferMoreChapters: false,
  hideUnmatched: false,
  onlyWithNewChapters: false,
};

/** Stored search preferences, field by field; anything of the wrong type is the default. */
export function parseMigrationSearchPrefs(stored: unknown): MigrationSearchPrefs {
  const v = isRecord(stored) ? stored : {};
  const d = DEFAULT_SEARCH_PREFS;
  return {
    scope: v.scope === 'pinned' || v.scope === 'all' ? v.scope : d.scope,
    onlyHits: bool(v.onlyHits, d.onlyHits),
    order: [...new Set(strings(v.order))],
    excluded: [...new Set(strings(v.excluded))],
    deep: bool(v.deep, d.deep),
    preferMoreChapters: bool(v.preferMoreChapters, d.preferMoreChapters),
    hideUnmatched: bool(v.hideUnmatched, d.hideUnmatched),
    onlyWithNewChapters: bool(v.onlyWithNewChapters, d.onlyWithNewChapters),
  };
}

export const migrationPrefsStore = persisted<MigrationSearchPrefs>('migrate.search', DEFAULT_SEARCH_PREFS, parseMigrationSearchPrefs);

/* ═════════════════════ Subjects ═════════════════════ */

/** The title being migrated. */
export interface MigrationSubject {
  mediaId: string;
  sourceId: string;
  type: MediaType;
  url: string;
  title: string;
  thumbnailUrl?: string;
  headers?: Record<string, string>;
  author?: string;
  /** Its library row; absent when it is only in the history. */
  entry?: LibraryEntry;
}

export function subjectFromEntry(entry: LibraryEntry): MigrationSubject {
  return {
    mediaId: entry.mediaId,
    sourceId: entry.sourceId,
    type: entry.type,
    url: entry.url,
    title: entry.title,
    thumbnailUrl: entry.thumbnailUrl,
    headers: entry.headers,
    author: entry.author,
    entry,
  };
}

export function subjectFromMedia(media: MediaItem, entry?: LibraryEntry | null): MigrationSubject {
  return {
    mediaId: media.id,
    sourceId: media.sourceId,
    type: media.type,
    url: media.url,
    title: media.title,
    thumbnailUrl: media.thumbnailUrl,
    headers: media.headers,
    author: media.author,
    entry: entry ?? undefined,
  };
}

/* ═════════════════════ Source names ═════════════════════ */

let backupNames: Record<string, string> | null = null;
let backupNamesRequest: Promise<Record<string, string>> | null = null;
/** Bumped by every request: only the answer of the latest one is kept. */
let backupNamesSeq = 0;
const backupNameListeners = new Set<() => void>();

/** Names restored backups gave the sources without an extension (`backup:<id>`). Loaded once. */
export function loadBackupSourceNames(force = false): Promise<Record<string, string>> {
  if (backupNames && !force) return Promise.resolve(backupNames);
  if (!backupNamesRequest || force) {
    const seq = ++backupNamesSeq;
    backupNamesRequest = api()
      .getBackupSourceNames()
      .catch((err: unknown) => {
        log.warn('migration', 'migration.backup_names_failed', 'No se pudieron leer los nombres de las fuentes de la copia de seguridad', undefined, err);
        return {};
      })
      .then((names): Record<string, string> | Promise<Record<string, string>> => {
        // An older request answering after a forced reload must not overwrite the fresh names.
        if (seq !== backupNamesSeq) return backupNamesRequest ?? backupNames ?? {};
        backupNames = isRecord(names) ? Object.fromEntries(Object.entries(names).filter(([, n]) => typeof n === 'string')) as Record<string, string> : {};
        backupNameListeners.forEach((l) => l());
        return backupNames;
      });
  }
  return backupNamesRequest;
}

const EMPTY_NAMES: Record<string, string> = {};
export function useBackupSourceNames(): Record<string, string> {
  return useSyncExternalStore(
    (l) => {
      backupNameListeners.add(l);
      void loadBackupSourceNames();
      return () => backupNameListeners.delete(l);
    },
    () => backupNames ?? EMPTY_NAMES,
    () => backupNames ?? EMPTY_NAMES,
  );
}

/* ═════════════════════ Sources ═════════════════════ */

const SEARCH_TIMEOUT = 30_000;

/** Runs `job` through the per-host gate, honouring cooldowns and `signal`. */
export function gated<T>(sourceId: string, job: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  return hostGate.run(sourceHealth.hostOfSource(sourceId), job, {
    timeoutMs: SEARCH_TIMEOUT,
    guard: () => {
      if (signal?.aborted) throw new Error('Cancelado');
      sourceHealth.assertNotPaused(sourceId);
    },
  });
}

/**
 * Orders sources by the priority the user chose in mass migration; those not in it go after, in the
 * default order (see `compareSources`). Excluded ones are left out. `langs`: the user's, in order.
 */
export function orderSources(sources: readonly ExtensionMeta[], prefs: Pick<MigrationSearchPrefs, 'order' | 'excluded'>, pinned: readonly string[] = [], langs: readonly string[] = []): ExtensionMeta[] {
  const rank = new Map(prefs.order.map((id, i) => [id, i]));
  const excluded = new Set(prefs.excluded);
  return sources
    .filter((s) => !excluded.has(s.id))
    .sort((a, b) => {
      const ra = rank.get(a.id) ?? Infinity;
      const rb = rank.get(b.id) ?? Infinity;
      return ra !== rb ? ra - rb : compareSources(a, b, { pinned, langs });
    });
}

/* ═════════════════════ Plan ═════════════════════ */

export interface MigrationPlan {
  subject: MigrationSubject;
  /** The new title with its details read from the source. */
  target: MediaItem;
  chapters: ChapterOrEpisode[];
  /** Saved progress of the old title. */
  progress: ProgressEntry[];
  mapping: ChapterMapping;
  /** Bookmarked chapter of the old title → its chapter in the new one (those without one stay). */
  bookmarkMap: Map<string, string>;
  /** The old source did not list its chapters, so nothing says which one a bookmark without progress is. */
  oldSourceFailed?: boolean;
  /** Chapters of the old source, when they were read: they help to tell what its numbers mean. */
  oldChapters?: ChapterOrEpisode[];
  /** What the old title has, so the dialog only offers what applies. */
  has: { bookmarks: number; trackers: number; downloads: number; library: boolean };
  /** When the plan started reading: progress of the new title saved after it is never overwritten. */
  plannedAt: number;
  /** The downloads of the old title when planned: «Borrar descargas» deletes these and no other. */
  downloadIds: string[];
}

/**
 * Longest one read of the plan may take, waiting for its host included: `gated` only times the
 * request itself, and a host busy with other screens could keep the dialog reading forever.
 */
export const PLAN_READ_TIMEOUT = 45_000;

/** The old source may be gone, and here it only clears up a doubt: the user does not wait long for it. */
const DOUBT_TIMEOUT = 10_000;

/** `promise`, or an error after `ms` or as soon as `signal` aborts. */
export function withDeadline<T>(promise: Promise<T>, ms: number, signal?: AbortSignal, message = 'La fuente tardó demasiado en responder'): Promise<T> {
  if (signal?.aborted) return Promise.reject(new Error('Cancelado'));
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => finish(() => reject(new Error('Cancelado')));
    const timer = setTimeout(() => finish(() => reject(new Error(message))), ms);
    const finish = (settle: () => void) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      settle();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (v) => finish(() => resolve(v)),
      (err: unknown) => finish(() => reject(err)),
    );
  });
}

export interface PlanOptions {
  /** The new title's chapters, when a screen already has them (its detail screen, the smart search): not read again. */
  chapters?: readonly ChapterOrEpisode[];
  /** Per-read limit; `PLAN_READ_TIMEOUT` by default. */
  timeoutMs?: number;
}

/** A read that failed without stopping the migration: what was decided without it is then explained in the log. */
function logMissing(event: string, message: string, subject: Pick<MigrationSubject, 'mediaId' | 'title'>, sourceId: string, err: unknown): void {
  log.warn('migration', `migration.${event}`, message, { ...sourceContext(sourceId), 'media.id': subject.mediaId, 'media.title': subject.title }, err);
}

/** Reads everything a migration needs. Nothing is written. Every read gives up after `PLAN_READ_TIMEOUT`. */
export async function planMigration(subject: MigrationSubject, result: MediaItem, signal?: AbortSignal, opts: PlanOptions = {}): Promise<MigrationPlan> {
  const plannedAt = Date.now();
  const bookmarked = getBookmarks()[subject.mediaId] ?? [];
  const limit = <T,>(p: Promise<T>) => withDeadline(p, opts.timeoutMs ?? PLAN_READ_TIMEOUT, signal);
  const known = opts.chapters?.length ? [...opts.chapters] : null;
  let oldSourceFailed = false;
  const missing = (event: string, message: string, sourceId: string, err: unknown) => {
    if (!signal?.aborted) logMissing(event, message, subject, sourceId, err);
  };
  const readOld = () => gated(subject.sourceId, () => api().getChaptersOrEpisodes(subject.sourceId, subject.url), signal);
  const [details, chapters, progress, downloadIds, bookmarkChapters] = await Promise.all([
    limit(gated(result.sourceId, () => api().getDetails(result.sourceId, result.url), signal)).catch((err: unknown) => {
      missing('details_failed', 'La nueva fuente no dio los detalles del título', result.sourceId, err);
      return null;
    }),
    known ? Promise.resolve(known) : limit(gated(result.sourceId, () => api().getChaptersOrEpisodes(result.sourceId, result.url), signal)),
    limit(api().getProgressForMedia(subject.mediaId)),
    // Every download of the title, queued or finished: the ones «Borrar descargas» would delete.
    limit(api().listDownloads())
      .then((all) => all.filter((t) => t.mediaId === subject.mediaId).map((t) => t.id))
      .catch((err: unknown): string[] => {
        missing('downloads_failed', 'No se pudieron leer las descargas del título anterior', subject.sourceId, err);
        return [];
      }),
    // Bookmarks are bare URLs: the old source's list says which chapter each one is, if it still answers.
    bookmarked.length
      ? limit(readOld()).catch((err: unknown) => {
          oldSourceFailed = true;
          missing('old_source_failed', 'La fuente anterior no dio sus capítulos: algunos marcadores pueden quedarse', subject.sourceId, err);
          return [] as ChapterOrEpisode[];
        })
      : Promise.resolve([] as ChapterOrEpisode[]),
  ]).catch((err: unknown) => {
    log.error('migration', 'migration.plan_failed', 'No se pudo preparar la migración', { ...sourceContext(result.sourceId), 'media.id': subject.mediaId, 'media.title': subject.title }, err);
    throw err;
  });
  const oldChapters =
    bookmarkChapters.length || oldSourceFailed || !needsOldList(progress, chapters)
      ? bookmarkChapters
      : await withDeadline(readOld(), Math.min(DOUBT_TIMEOUT, opts.timeoutMs ?? DOUBT_TIMEOUT), signal).catch((err: unknown) => {
          missing('old_source_failed', 'La fuente anterior no dio sus capítulos: los números de sus tomos se toman como seguidos', subject.sourceId, err);
          return [] as ChapterOrEpisode[];
        });
  if (signal?.aborted) throw new Error('Cancelado');
  const target: MediaItem = {
    ...result,
    ...details,
    // The library key must stay the one Browse uses, or the title would not show as saved.
    id: result.id,
    sourceId: result.sourceId,
    url: result.url,
    type: subject.type,
    title: details?.title || result.title,
    thumbnailUrl: details?.thumbnailUrl || result.thumbnailUrl,
    headers: details?.headers ?? result.headers,
  };
  return {
    subject,
    target,
    chapters,
    progress,
    mapping: mapChapters(progress, chapters, { old: oldChapters, titles: [target.title] }),
    bookmarkMap: new Map(
      [...mapChapterUrls([...progress.map((p) => ({ url: p.itemUrl, itemNumber: p.itemNumber, itemName: p.itemName, mediaTitle: p.mediaTitle })), ...oldChapters], chapters, [target.title])].filter(([url]) =>
        bookmarked.includes(url),
      ),
    ),
    has: {
      bookmarks: bookmarked.length,
      trackers: bindingsFor(subject.mediaId).length,
      downloads: downloadIds.length,
      library: Boolean(subject.entry),
    },
    plannedAt,
    oldChapters,
    downloadIds,
    ...(oldSourceFailed ? { oldSourceFailed } : null),
  };
}

/* ═════════════════════ Apply ═════════════════════ */

export type MigrationMode = 'migrate' | 'copy';

export interface MigrationOutcome {
  target: MediaItem;
  mode: MigrationMode;
  /** Chapters of the new title whose progress this migration wrote, inferred ones included. */
  written: number;
  /** The same counting each chapter once, however many uploads of it the new source lists. */
  writtenChapters: number;
  /** Old progress rows now represented in the new title (written, or already there and as far). */
  carried: number;
  /** Saved rows that found their chapter in the new source (duplicates included; see `written`). */
  matched: number;
  /** Chapters planned to be marked read because a later one was read. */
  inferred: number;
  /** Saved rows without a counterpart: they stay with the old title. */
  unmatched: number;
  /**
   * Saved chapters the new title does not stand for (each counted once), whatever the reason: not in
   * the new source, or it already had other progress there. Their rows are never deleted: once the old
   * title leaves the library, only Historial shows them. A migration with any has a warning.
   */
  leftBehind: number;
  bookmarks: number;
  trackers: number;
  /**
   * Migrate: whether the old title left the library (or was never in it) and lost what was carried.
   * False when it stays as it was: copy mode, or its removal failed (see `warnings`).
   */
  oldRemoved: boolean;
  /** Things that did not work after the title itself was migrated (it still counts as done). */
  warnings: string[];
}

const READER_KEYS = ['reader.mode.', 'reader.dir.'];

export function copyReaderSettings(from: string, to: string): void {
  try {
    for (const prefix of READER_KEYS) {
      const value = localStorage.getItem(`kaniyomi:${prefix}${from}`);
      if (value !== null && localStorage.getItem(`kaniyomi:${prefix}${to}`) === null) writeRaw(`kaniyomi:${prefix}${to}`, value);
    }
  } catch {
    /* storage blocked: the new title uses the defaults */
  }
}

/**
 * Whether `now`, the row the new title has after carrying `from`, stands for it: finished if it was,
 * else finished or at least as far. Only then may the old row be deleted; the database may have
 * refused the write (a row finished, newer or read meanwhile), and then the old one stays.
 */
export function carriesProgress(from: Pick<ProgressEntry, 'completed' | 'position'>, now: Pick<ProgressEntry, 'completed' | 'position'> | null | undefined): boolean {
  if (!now) return false;
  if (from.completed) return now.completed;
  return now.completed || now.position >= from.position;
}

/** One migration at a time, app-wide: two that share a title must not read each other's half-writes. */
let applying: Promise<unknown> = Promise.resolve();
/** Runs `job` when nothing else is writing the library (a migration, a sync, a restore), and makes the next ones wait for it. */
export function betweenMigrations<T>(job: () => Promise<T>): Promise<T> {
  const run = applying.then(() => changeTurn(job));
  applying = run.catch(() => undefined);
  return run;
}
const A_MOMENT_MS = 400;
/** Migrations queued or running, by `old → new`: a second tap gets the same one. */
const applyingPairs = new Map<string, Promise<MigrationOutcome>>();

/**
 * Writes the migration. The new title is saved first and the old one is only removed once
 * everything else worked, so an error leaves at worst a copy, never a loss.
 *
 * - Progress is carried by the database in one step that never overwrites a finished chapter of
 *   the new title, a newer one, or one read after the plan; inferred chapters never touch one that
 *   has progress.
 * - Migrate keeps the old date added, then removes the old title. Only after that does the old
 *   title lose what was carried: the progress rows the new title now stands for (if unchanged since
 *   the plan), the bookmarks that moved and its tracker links. Whatever had no counterpart stays.
 * - Tracker links the new title already has with another entry are kept.
 * - The sync is told apart (see `carriedOps` and `clearCarriedHistory`), since the dates stay the old ones.
 * - The same `old → new` asked again while queued or running returns the same promise.
 * - While a sync or a restore writes, it waits: `onWait` hears of it, unless it is only a moment.
 */
export function applyMigration(plan: MigrationPlan, flags: MigrationFlags, mode: MigrationMode, onStep?: (done: number, total: number) => void, onWait?: () => void): Promise<MigrationOutcome> {
  const key = `${plan.subject.mediaId} → ${plan.target.id}`;
  const pending = applyingPairs.get(key);
  if (pending) return pending;
  const waiting = onWait && setTimeout(onWait, A_MOMENT_MS);
  const run = betweenMigrations(() => {
    clearTimeout(waiting);
    return logged(plan, mode, () => writeMigration(plan, flags, mode, onStep));
  });
  applyingPairs.set(key, run);
  const done = () => {
    if (applyingPairs.get(key) === run) applyingPairs.delete(key);
  };
  run.then(done, done);
  return run;
}

/** Leaves the migration, its warnings and its totals in the diagnostic log. */
async function logged({ subject, target }: MigrationPlan, mode: MigrationMode, job: () => Promise<MigrationOutcome>): Promise<MigrationOutcome> {
  const context = { ...sourceContext(target.sourceId), 'media.id': subject.mediaId, 'media.title': subject.title };
  const run = log.startRun('migration', mode === 'migrate' ? 'Migración' : 'Copia a otra fuente', context);
  try {
    const outcome = await job();
    for (const warning of outcome.warnings) run.warn('migration.warning', warning, context);
    const { written, carried, matched, inferred, unmatched, bookmarks, trackers, oldRemoved } = outcome;
    run.end(hasWarnings(outcome) ? 'partial' : 'ok', { written, carried, matched, inferred, unmatched, bookmarks, trackers, oldRemoved });
    return outcome;
  } catch (err) {
    run.error('migration.failed', 'La migración no se completó', context, err);
    run.end('failed');
    throw err;
  }
}

/**
 * The progress of the old title as it is now, and where it goes. The dialog may have been open for a while: another
 * migration may have brought rows (two copies of one title in the same batch), which would be left behind, and a sync
 * may have marked chapters as unread, which must not come back in the new title.
 */
async function currentProgress(plan: MigrationPlan): Promise<Pick<MigrationPlan, 'progress' | 'mapping'>> {
  const progress = await api().getProgressForMedia(plan.subject.mediaId);
  const planned = new Map(plan.progress.map((p) => [p.itemUrl, p]));
  const same = (now: ProgressEntry) => {
    const before = planned.get(now.itemUrl);
    return before !== undefined && before.completed === now.completed && before.position === now.position && before.updatedAt === now.updatedAt;
  };
  if (progress.length === planned.size && progress.every(same)) return plan;
  return { progress, mapping: mapChapters(progress, plan.chapters, { old: plan.oldChapters, titles: [plan.target.title] }) };
}

/** Date of the last change noted here, on the clock of this device: the next one is always after it. */
export const queueClock = { last: 0 };
/**
 * The first moment after a date of the server. One far ahead only says that this clock is slow, which the sync puts
 * right by itself: followed from here, it would be counted twice.
 */
const afterServer = (date: number) => (date - Date.now() <= CLOCK_TOLERANCE_MS ? date + 1 : 0);

/**
 * What the sync must know of the new title. Its dates are the old ones, so without this a removal, or a
 * «Marcar como no leído», older than the migration would erase it. `already`: chapters it had of its own.
 * `account`: the one signed in when it started writing, like in the other two.
 */
export function carriedOps(account: string | undefined, targetId: string, inLibrary: boolean, moves: readonly { to: { url: string } }[], already: readonly ProgressEntry[]): PendingOp[] {
  const removed = readTombstones().reduce((at, t) => (t.mediaId === targetId ? Math.max(at, t.agreed ? afterServer(t.deletedAt) : t.deletedAt + 1) : at), 0);
  // Always after what came before it, even within the same millisecond.
  queueClock.last = Math.max(Date.now(), queueClock.last + 1, removed);
  const op = { mediaId: targetId, at: queueClock.last, ...(account ? { account } : null) };
  const carried = new Set(moves.map((m) => m.to.url));
  const except = already.map((p) => p.itemUrl).filter((url) => !carried.has(url));
  return [
    ...(inLibrary ? [{ kind: 'library-carried' as const, ...op }] : []),
    ...(moves.length || already.length ? [{ kind: 'progress-carried' as const, ...op, ...(except.length ? { except } : null) }] : []),
  ];
}

const newRecordId = (): string => {
  const bytes = globalThis.crypto?.getRandomValues?.(new Uint8Array(12)) ?? Array.from({ length: 12 }, () => Math.floor(Math.random() * 256));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
};

/**
 * The durable record of a migration, for this user's other devices. Written just before the old title is
 * removed and dated after everything known about both, so nothing done until now looks like a later decision.
 */
export function recordMigration(account: string | undefined, { subject, target }: { subject: Pick<MigrationPlan['subject'], 'mediaId'>; target: MediaItem }, flags: MigrationFlags, category: string | undefined): { id: string; stored: boolean } {
  const known = readAppliedLedger().library;
  queueClock.last = Math.max(Date.now(), queueClock.last + 1, ...[subject.mediaId, target.id].flatMap((id) => (known[id] ? [known[id][0] + 1, afterServer(known[id][1])] : [])));
  const { sourceId, type, url, title, thumbnailUrl, author, status, headers } = target;
  const leave = (['progress', 'bookmarks', 'category', 'trackers'] as const satisfies readonly LeftOut[]).filter((f) => !flags[f]);
  // Covers inside the address (`data:`) are too long for a record; the title gets its own when it is opened.
  const extra = { thumbnailUrl: thumbnailUrl && thumbnailUrl.length < 2_048 ? thumbnailUrl : undefined, author, status, headers };
  const entry = { sourceId, type, url, title, ...(JSON.stringify(extra).length < 4_096 ? extra : null) };
  const id = newRecordId();
  const stored = noteMigration({
    id,
    from: subject.mediaId,
    to: target.id,
    at: queueClock.last,
    device: getDeviceId(),
    ...(category === undefined ? null : { category }),
    ...(leave.length ? { leave } : null),
    entry,
  }, account);
  return { id, stored };
}

const QUEUE_FULL = 'No queda espacio para guardar los cambios pendientes de sincronizar: sincroniza antes de cerrar la app';

async function writeMigration(plan: MigrationPlan, flags: MigrationFlags, mode: MigrationMode, onStep?: (done: number, total: number) => void): Promise<MigrationOutcome> {
  const { subject, target } = plan;
  if (subject.mediaId === target.id) throw new Error('Es el mismo título de la misma fuente');

  // Another account may sign in before it ends: all of it is of this one.
  const account = syncAccount();
  const library = await api().getLibrary();
  const old = library.find((e) => e.mediaId === subject.mediaId) ?? subject.entry;
  const existing = library.find((e) => e.mediaId === target.id);
  const { progress, mapping } = flags.progress ? await currentProgress(plan) : plan;
  const moves = flags.progress ? mapping.moves : [];
  const total = moves.length + 2;
  let done = 0;
  const step = () => onStep?.(++done, total);
  const warnings: string[] = [];

  // Queued before writing, so the app closing halfway cannot leave the new title without it. It says
  // nothing of what is not there yet.
  const already = await api().getProgressForMedia(target.id);
  const announce = () => carriedOps(account, target.id, Boolean(old || existing), moves, already);
  const announced = announce();
  let queued = queuePendingOps(announced);

  if (old || existing) {
    const category = flags.category && old ? old.category : existing?.category;
    await api().addToLibrary(target, category, mode === 'migrate' && old ? old.addedAt : undefined);
  }
  step();

  /** Old progress rows now represented in the new title. */
  const carried = new Set<string>();
  /** Chapter of the new title → its row after carrying, to judge the other uploads of the same chapter. */
  const now = new Map<string, ProgressEntry>();
  const writtenTo = new Set<string>();
  // Carried rows keep the date they were read, so History does not show them as read today. Inferred
  // ones go just before the oldest real row: never the latest of the title.
  const dates = progress.map((p) => p.updatedAt).filter((t) => Number.isFinite(t) && t > 0);
  const inferredAt = dates.length ? Math.min(...dates) - 1 : undefined;
  for (const move of moves) {
    // rawApi: moving old progress is not new activity, so it must not be pushed to AniList / MAL.
    const result = await rawApi().carryProgress(
      {
        mediaId: target.id,
        sourceId: target.sourceId,
        type: target.type,
        mediaTitle: target.title,
        mediaUrl: target.url,
        thumbnailUrl: target.thumbnailUrl,
        itemUrl: move.to.url,
        itemName: move.to.name,
        itemNumber: move.to.number,
        position: move.completed ? 0 : move.position,
        total: move.total,
        completed: move.completed,
        headers: target.headers,
      },
      { notAfter: plan.plannedAt, sourceUpdatedAt: move.from?.updatedAt, at: move.from ? move.from.updatedAt : inferredAt },
    );
    if (result.written) writtenTo.add(move.to.url);
    now.set(move.to.url, result.entry);
    if (move.from && carriesProgress(move.from, result.entry)) carried.add(move.from.itemUrl);
    step();
  }
  // Again, now that it is written: a sync running meanwhile may have taken the first ones as done.
  queued = queuePendingOps(announce(), announced);

  // Storage helpers swallow their own errors; these guards are for the unexpected.
  const attempt = <T,>(what: string, fallback: T, job: () => T): T => {
    try {
      return job();
    } catch (err) {
      log.error('migration', 'migration.step_failed', what, { 'media.id': subject.mediaId, 'media.title': subject.title }, err);
      warnings.push(withReason(what, err));
      return fallback;
    }
  };
  const bookmarked = flags.bookmarks ? (getBookmarks()[subject.mediaId] ?? []) : [];
  const movedBookmarks = flags.bookmarks ? attempt('Los marcadores no se copiaron', [] as string[], () => copyChapterBookmarks(subject.mediaId, target.id, plan.bookmarkMap)) : [];
  const movedTrackers = flags.trackers ? attempt('El seguimiento no se copió', [] as ReturnType<typeof copyTrackerBindings>, () => copyTrackerBindings(subject.mediaId, target.id)) : [];
  copyReaderSettings(subject.mediaId, target.id);

  // From here on the new title is complete: nothing may throw, or the screen would say the migration
  // failed while the old title may already be gone. Every failure is a warning instead.
  let oldRemoved = false;
  if (mode === 'migrate') {
    oldRemoved = !old;
    const record = recordMigration(account, plan, flags, old?.category);
    queued &&= record.stored;
    if (old) {
      try {
        await api().removeFromLibrary(subject.mediaId);
        oldRemoved = true;
      } catch {
        // `api()` has logged why.
        forgetMigration(record.id);
        warnings.push('El título anterior sigue en tu biblioteca: no se pudo quitar. Puedes quitarlo a mano');
      }
    }
    // The old title stays whole if it could not leave the library: it is then a copy.
    if (oldRemoved) {
      if (movedTrackers.length) attempt('El seguimiento del título anterior no se quitó', undefined, () => removeTrackerBindings(subject.mediaId, movedTrackers));
      if (movedBookmarks.length) attempt('Los marcadores del título anterior no se quitaron', undefined, () => removeChapterBookmarks(subject.mediaId, movedBookmarks));
      if (carried.size) {
        const { failure, stored } = await clearCarriedHistory(account, subject.mediaId, progress, carried);
        queued &&= stored;
        if (failure) warnings.push(withReason('El historial del título anterior no se pudo limpiar', failure));
      }
      if (flags.deleteDownloads && plan.downloadIds.length) {
        try {
          await api().clearDownloads('all', subject.mediaId, plan.downloadIds);
        } catch (err) {
          warnings.push(withReason('No se borraron las descargas', err));
        }
      }
    }
  }
  step();

  // They stay with the old title: opening it again, or migrating it again, finds them.
  const leftBookmarks = bookmarked.filter((url) => !movedBookmarks.includes(url));
  if (leftBookmarks.length) warnings.push(...bookmarkWarnings(plan, leftBookmarks, progress));
  if (!queued && account) warnings.push(QUEUE_FULL);

  // Two uploads of one chapter share a row in the new title: both are represented by it.
  const represented = new Set(
    progress.filter((p) => carriesProgress(p, now.get(mapping.urlMap.get(p.itemUrl) ?? ''))).map((p) => p.itemUrl),
  );
  const left = chaptersLeftBehind(progress, represented);
  // Copying keeps the old title with its progress, and turning «Progreso» off is asking for this.
  if (mode === 'migrate' && flags.progress && left.length) {
    const missing = left.filter((p) => !mapping.urlMap.has(p.itemUrl)).length;
    const where = oldRemoved ? 'solo queda en el Historial' : 'sigue en el título anterior';
    if (missing) warnings.push(`${progressItems(target.type, missing)} no ${missing === 1 ? 'está' : 'están'} en la nueva fuente. Su progreso ${where}`);
    const refused = left.length - missing;
    if (refused) warnings.push(`${progressItems(target.type, refused)} ya ${refused === 1 ? 'tenía' : 'tenían'} otro progreso en el nuevo título. El anterior ${where}`);
  }

  return {
    target,
    mode,
    written: writtenTo.size,
    writtenChapters: countChapters(plan.chapters.filter((ch) => writtenTo.has(ch.url))),
    carried: carried.size,
    matched: flags.progress ? mapping.matched : 0,
    inferred: flags.progress ? mapping.inferred : 0,
    unmatched: flags.progress ? mapping.unmatched.length : progress.length,
    leftBehind: left.length,
    bookmarks: movedBookmarks.length,
    trackers: movedTrackers.length,
    oldRemoved,
    warnings,
  };
}

/** Why some bookmarks were not moved, one line per reason. */
function bookmarkWarnings(plan: MigrationPlan, left: readonly string[], progress: readonly ProgressEntry[]): string[] {
  const read = new Set(progress.map((p) => p.itemUrl));
  const unsaved = left.filter((url) => plan.bookmarkMap.has(url)).length;
  const unknown = left.filter((url) => !plan.bookmarkMap.has(url) && plan.oldSourceFailed && !read.has(url)).length;
  const line = (n: number, why: string) => `${n === 1 ? '1 marcador no se pasó' : `${n} marcadores no se pasaron`}: ${why}. ${n === 1 ? 'Sigue' : 'Siguen'} en el título anterior`;
  const missing = left.length - unsaved - unknown;
  const chapter = plan.target.type === 'anime' ? ['su episodio no está', 'sus episodios no están'] : ['su capítulo no está', 'sus capítulos no están'];
  return [
    ...(unsaved ? [line(unsaved, 'no queda espacio en el almacenamiento')] : []),
    ...(unknown ? [line(unknown, 'no se pudo consultar la fuente anterior')] : []),
    ...(missing ? [line(missing, `${chapter[missing === 1 ? 0 : 1]} en la nueva fuente`)] : []),
  ];
}

/** Characters the queue may take before anyone signs in. */
const MAX_UNOWNED_QUEUE = 400_000;

/**
 * Deletes the old progress rows that were carried, each only if it is still the row the plan read
 * (progress synced or read in meanwhile stays). The sync hears of them in one entry, with the date and point
 * of each: other devices keep whatever they read past it. Returns the first error, if any, and whether
 * that entry was stored.
 */
export async function clearCarriedHistory(account: string | undefined, mediaId: string, planned: readonly ProgressEntry[], carried: ReadonlySet<string>): Promise<{ failure: string | null; stored: boolean }> {
  let failure: string | null = null;
  const items: Array<[string, number, number]> = [];
  for (const row of planned) {
    if (!carried.has(row.itemUrl)) continue;
    try {
      if (await api().deleteProgressIfUnchanged(mediaId, row.itemUrl, row.updatedAt)) items.push([row.itemUrl, row.updatedAt, row.completed ? -1 : row.position]);
    } catch (err) {
      failure ??= errorMessage(err);
      log.error('migration', 'migration.history_not_cleared', 'Un avance del título anterior no se pudo quitar', { 'media.id': mediaId, 'media.title': row.mediaTitle, 'item.name': row.itemName }, err);
    }
  }
  queueClock.last = Math.max(Date.now(), queueClock.last + 1);
  // Without a session it waits for the first one, while it takes little room. Past that nothing is lost: those
  // rows come back from the cloud to this title and the sync moves them again (`migrationFollow.ts`).
  const room = Boolean(account) || (items.length > 0 && JSON.stringify(readPendingOps()).length + JSON.stringify(items).length < MAX_UNOWNED_QUEUE);
  const stored = queuePendingOps(room && items.length ? [{ kind: 'progress-moved', mediaId, items, at: queueClock.last, ...(account ? { account } : null) }] : []);
  return { failure, stored };
}

/** «1 capítulo», «3 episodios». */
export function countItems(type: MediaType, n: number): string {
  return `${n} ${type === 'anime' ? (n === 1 ? 'episodio' : 'episodios') : n === 1 ? 'capítulo' : 'capítulos'}`;
}

/** «3 capítulos con progreso»: read, or started. «Leído hasta el 12» may go with 13 of them. */
export const progressItems = (type: MediaType, n: number): string => `${countItems(type, n)} con progreso`;

/** The new title is there, but the old one could not leave the library. */
export const isKept = (o: Pick<MigrationOutcome, 'mode' | 'oldRemoved'>): boolean => o.mode === 'migrate' && !o.oldRemoved;

/** Whether the outcome needs a second look: a warning, or a migration that left the old title in place. */
export function hasWarnings(o: Pick<MigrationOutcome, 'mode' | 'oldRemoved' | 'warnings'>): boolean {
  return o.warnings.length > 0 || isKept(o);
}

/** «a, b y c». */
export const listed = (parts: readonly string[]): string => (parts.length < 2 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} y ${parts[parts.length - 1]}`);

/** One line for a toast. */
export function describeOutcome(o: MigrationOutcome, sourceName: string): string {
  const parts: string[] = [];
  if (o.writtenChapters) parts.push(`el progreso de ${countItems(o.target.type, o.writtenChapters)}`);
  if (o.trackers) parts.push('el seguimiento');
  if (o.bookmarks) parts.push(o.bookmarks === 1 ? '1 marcador' : `${o.bookmarks} marcadores`);
  const carriedWith = parts.length ? ` con ${listed(parts)}` : '';
  const warning = o.warnings.length ? `. ${o.warnings.join('. ')}` : '';
  if (isKept(o)) {
    // The new title was added, but the old one is still there: say so instead of «migrado».
    return `«${o.target.title}» añadido desde ${sourceName}${carriedWith}, pero el título anterior no se quitó${warning}`;
  }
  return `«${o.target.title}» ${o.mode === 'migrate' ? 'migrado' : 'copiado'} a ${sourceName}${carriedWith}${warning}`;
}

/* ═════════════════════ Smart search (mass migration) ═════════════════════ */

export interface MatchResult {
  source: ExtensionMeta;
  item: MediaItem;
  score: number;
  chapters: ChapterOrEpisode[];
  /** When `chapters` was read: an old list is read again before migrating (see `freshChapters`). */
  readAt: number;
  /** Different chapters in `chapters` (uploads of the same one count once). */
  count: number;
  /** Highest chapter number of `chapters`; -1 when it says nothing about what was read (see `comparableLatest`). */
  latest: number;
  /** How much of the saved progress has its chapter here. */
  coverage: Coverage;
}

/** What is known of a result once its chapters are read. */
export function matchOf(source: ExtensionMeta, item: MediaItem, score: number, chapters: ChapterOrEpisode[], progress: readonly ProgressEntry[]): MatchResult {
  return {
    source,
    item: { ...item, type: item.type ?? source.type },
    score,
    chapters,
    readAt: Date.now(),
    count: countChapters(chapters),
    latest: comparableLatest(chapters, progress),
    coverage: mapChapters(progress, chapters, { titles: [item.title] }).coverage,
  };
}

/** Saved chapters a migration would leave behind. */
export const missingOf = (c: Coverage): number => c.total - c.covered;

/**
 * Why a row of mass migration is not migrated until the user includes it, or null when nothing is wrong: part of what
 * was read is not in the new source, or the title may be another work. With «Progreso» off nothing
 * read was going to be carried, so only the title counts.
 */
export function reviewReason({ subject, match }: { subject: MigrationSubject; match: MatchResult | null }, carriesProgress: boolean): string | null {
  if (!match) return null;
  const { covered, total } = match.coverage;
  if (carriesProgress && covered < total) return `${covered} de ${progressItems(subject.type, total)} ${covered === 1 ? 'está' : 'están'} aquí`;
  return match.score < CONFIDENT_MATCH ? 'El título no coincide del todo' : null;
}

/** Whether «Migrar» and «Copiar» take the row: it has a match, and nothing to review or the user accepted it. */
export function isIncluded(row: { subject: MigrationSubject; match: MatchResult | null; accepted?: boolean }, carriesProgress: boolean): boolean {
  return row.match !== null && (Boolean(row.accepted) || reviewReason(row, carriesProgress) === null);
}

/** Whether, read again to migrate it, the match leaves more progress behind than the row said when it was accepted. */
export const losesMore = (plan: Pick<MigrationPlan, 'mapping'>, match: MatchResult): boolean => missingOf(plan.mapping.coverage) > missingOf(match.coverage);

/** The match as its plan found it. What it leaves behind is what the plan says: it may have asked the old source, which the search does not. */
export const matchOfPlan = (plan: Pick<MigrationPlan, 'mapping' | 'chapters' | 'progress'>, { source, item, score }: MatchResult): MatchResult => ({
  ...matchOf(source, item, score, plan.chapters, plan.progress),
  coverage: plan.mapping.coverage,
});

/** Longest a chapter list read by the search is trusted when migrating. */
const CHAPTERS_FRESH_MS = 10 * 60_000;

/** The chapters of the match for `planMigration`, or undefined when they are old and must be read again. */
export const freshChapters = (match: MatchResult, now = Date.now()): ChapterOrEpisode[] | undefined => (now - match.readAt < CHAPTERS_FRESH_MS ? match.chapters : undefined);

export interface MatchOptions {
  deep: boolean;
  /** Words added to every query. */
  extra?: string;
  preferMoreChapters: boolean;
  /** Library ids that are never a destination: the other titles of the same batch, which may leave the library in it. */
  exclude?: ReadonlySet<string>;
  signal?: AbortSignal;
  /** Called when a source starts being searched (for the «Buscando en …» line). */
  onSource?: (source: ExtensionMeta) => void;
  /**
   * Called when a source did not answer: a search or a chapter list of it failed. What it has is then
   * unknown, so a null result is not «no alternative» (see `src/lib/migrationBatch.ts`).
   */
  onFailed?: (source: ExtensionMeta, err: unknown) => void;
}

const NO_ANSWER = 'Las fuentes no respondieron';

/** Candidates of one source to try, best first. */
const CANDIDATES_PER_SOURCE = 3;

/** Best results of one source for `subject`, best first (at most three). Stops early on a confident match. */
async function bestInSource(subject: MigrationSubject, source: ExtensionMeta, opts: MatchOptions): Promise<Array<{ item: MediaItem; score: number }>> {
  const found = new Map<string, { item: MediaItem; score: number }>();
  // Of two that say the same, the one without notes: «Title» before «Title (Something)».
  const notes = ({ item }: { item: MediaItem }) => Number(!sameText(subject.title, item.title));
  const ranked = () => [...found.values()].sort((a, b) => b.score - a.score || notes(a) - notes(b)).slice(0, CANDIDATES_PER_SOURCE);
  for (const query of smartQueries(subject.title, opts.deep, opts.extra)) {
    if (opts.signal?.aborted) break;
    let items: MediaItem[] = [];
    try {
      items = (await gated(source.id, () => api().search(source.id, query, 1), opts.signal)).items;
    } catch (err) {
      // A source that fails or is paused has no (more) matches, but it did not say it has none.
      if (!opts.signal?.aborted) {
        logMissing('search_failed', 'Una fuente no respondió a la búsqueda', subject, source.id, err);
        opts.onFailed?.(source, err);
      }
      break;
    }
    for (const item of items) {
      if (opts.exclude?.has(item.id) || item.id === subject.mediaId || (item.sourceId === subject.sourceId && item.url === subject.url)) continue;
      const score = titleSimilarity(subject.title, item.title);
      const key = item.id || `${item.sourceId}::${item.url}`;
      if (score >= MIN_MATCH && score > (found.get(key)?.score ?? -1)) found.set(key, { item, score });
    }
    if ((ranked()[0]?.score ?? 0) >= CONFIDENT_MATCH) break;
  }
  return ranked();
}

interface Candidate {
  source: ExtensionMeta;
  /** Position of its source in the priority order. */
  rank: number;
  item: MediaItem;
  score: number;
}

type Ranked = MatchResult & { rank: number };

async function readCandidate(subject: MigrationSubject, c: Candidate, progress: readonly ProgressEntry[], { signal, onFailed }: MatchOptions): Promise<Ranked | null> {
  if (signal?.aborted) return null;
  try {
    const chapters = await gated(c.source.id, () => api().getChaptersOrEpisodes(c.source.id, c.item.url), signal);
    // A match without chapters cannot carry any progress (Mihon drops it too).
    return chapters.length ? { ...matchOf(c.source, c.item, c.score, chapters, progress), rank: c.rank } : null;
  } catch (err) {
    if (!signal?.aborted) {
      logMissing('chapters_failed', 'Una fuente no dio los capítulos de un resultado', subject, c.source.id, err);
      onFailed?.(c.source, err);
    }
    return null;
  }
}

/**
 * Reads the chapters of the confident results of one source, best title first, until one covers what
 * was read. An empty or incomplete first one does not hide the next. The doubtful ones are left for later: they
 * only matter, and are only worth a request, when no source has a confident title.
 */
async function searchSource(subject: MigrationSubject, source: ExtensionMeta, rank: number, progress: readonly ProgressEntry[], opts: MatchOptions): Promise<{ confident: Ranked[]; doubtful: Candidate[] }> {
  const candidates = (await bestInSource(subject, source, opts)).map((c) => ({ ...c, source, rank }));
  const confident: Ranked[] = [];
  for (const c of candidates.filter((x) => x.score >= CONFIDENT_MATCH)) {
    const match = await readCandidate(subject, c, progress, opts);
    if (match) confident.push(match);
    if (match && hasGoodCoverage(match)) break;
  }
  return { confident, doubtful: candidates.filter((x) => x.score < CONFIDENT_MATCH) };
}

/** Doubtful results whose chapters are read, at most, when nothing better exists. */
const MAX_DOUBTFUL_READS = 6;

/** Best of the doubtful results: the most alike title, and among equally alike ones the best coverage. */
async function bestDoubtful(subject: MigrationSubject, candidates: readonly Candidate[], progress: readonly ProgressEntry[], opts: MatchOptions): Promise<MatchResult | null> {
  const sorted = [...candidates].sort((a, b) => b.score - a.score || a.rank - b.rank).slice(0, MAX_DOUBTFUL_READS);
  let best: Ranked | null = null;
  for (const c of sorted) {
    if (best && c.score < best.score) break;
    const match = await readCandidate(subject, c, progress, opts);
    if (match && (!best || byCoverage(match, best) < 0)) best = match;
    if (best && hasGoodCoverage(best)) break;
  }
  return best;
}

/**
 * Finds `subject` in `sources` (already in priority order).
 *
 * - Default: the first source by priority with the exact title and most of what was read
 *   (`GOOD_COVERAGE`) wins, and the search stops there. If none has, every source was asked and
 *   `pickMatch` chooses among the confident ones (the title written another way). A title that is not
 *   confident is only returned when no source has a confident one.
 * - Sources protected by their site are asked last, whatever their priority.
 * - `preferMoreChapters`: every source is searched (three at a time, one request per host at a
 *   time) and the confident match with most chapters wins; ties go to the coverage, then to the better title,
 *   then to priority.
 *
 * A title without saved progress has nothing to cover, so any source with chapters is good. Fails
 * if the saved progress cannot be read (it must not be taken for none), and if no source answered:
 * without a connection the title is not missing from them. When only some failed the result stands, and
 * `onFailed` says which.
 */
export async function findMatch(subject: MigrationSubject, sources: readonly ExtensionMeta[], opts: MatchOptions): Promise<MatchResult | null> {
  const progress = await api().getProgressForMedia(subject.mediaId);
  const confident: Ranked[] = [];
  const doubtful: Candidate[] = [];
  const queue = protectedLast(sources.map((source, rank) => ({ source, rank })), ({ source }) => sourceHealth.isProtected(source.id));
  let found: Ranked | undefined;
  const failed = new Set<string>();
  const searchOpts: MatchOptions = {
    ...opts,
    onFailed: (source, err) => {
      failed.add(source.id);
      opts.onFailed?.(source, err);
    },
  };
  const worker = async () => {
    for (let next = queue.shift(); next && !found && !opts.signal?.aborted; next = queue.shift()) {
      opts.onSource?.(next.source);
      const result = await searchSource(subject, next.source, next.rank, progress, searchOpts);
      confident.push(...result.confident);
      doubtful.push(...result.doubtful);
      // Only the exact title ends the search: a later source may have it when this one spells it another way.
      if (!opts.preferMoreChapters) found = result.confident.find((m) => m.score >= SAME_TITLE && hasGoodCoverage(m));
    }
  };
  // By priority they go one by one, or a slower first source could lose to the second.
  await Promise.all(Array.from({ length: opts.preferMoreChapters ? Math.min(3, queue.length) : 1 }, worker));
  if (opts.signal?.aborted) return null;
  if (found) return found;
  if (confident.length) return opts.preferMoreChapters ? confident.sort((a, b) => b.count - a.count || byCoverage(a, b))[0] : pickMatch(confident);
  const best = await bestDoubtful(subject, doubtful, progress, searchOpts);
  if (!best && sources.length > 0 && failed.size === sources.length && !opts.signal?.aborted) throw new Error(NO_ANSWER);
  return best;
}

/** Latest chapter number read in a title, or -1 (to tell whether a match has newer chapters). */
export async function lastReadNumber(mediaId: string): Promise<number> {
  const progress = await api()
    .getProgressForMedia(mediaId)
    .catch((err: unknown): ProgressEntry[] => {
      log.warn('migration', 'migration.last_read_failed', 'No se pudo leer el último capítulo leído', { 'media.id': mediaId }, err);
      return [];
    });
  return latestNumber(progress.filter((p) => p.completed).map((p) => ({ number: p.itemNumber, name: p.itemName })));
}

/* ═════════════════════ Opening the screens ═════════════════════ */

export type MigrationRequest =
  | { kind: 'single'; subject: MigrationSubject; query?: string; nonce: number }
  | { kind: 'batch'; subjects: MigrationSubject[]; nonce: number };

/** What the migration overlay shows; null when closed. Rendered by `MigrationHost`. */
export const migrationRequestStore = persisted<MigrationRequest | null>(null, null);
let nonce = 0;

/** Row of the batch list whose manual search has to open; `BatchScreen` takes it and sets it back to null. */
export const migrationRowStore = persisted<string | null>(null, null);

/**
 * «Migrar» in the detail screen of a title shown from the batch list: that row's own search is what was
 * asked for, and a new one would lose the batch. True when it applies; the caller closes the detail screen.
 */
export function returnToBatchRow(): boolean {
  const preview = migrationPreviewStore.get();
  if (!preview || migrationRequestStore.get()?.kind !== 'batch') return false;
  // Without a row it was opened from the manual search itself, which is still there behind it.
  if (preview.rowId) migrationRowStore.set(preview.rowId);
  return true;
}

/** Opens the search for one title, or mass migration for several. */
export function startMigration(subjects: MigrationSubject | MigrationSubject[], query?: string): void {
  const list = Array.isArray(subjects) ? subjects : [subjects];
  if (!list.length) return;
  // Started from a title shown with «Ver»: the new search must not open hidden behind it.
  migrationPreviewStore.set(null);
  migrationRequestStore.set(list.length === 1 ? { kind: 'single', subject: list[0], query, nonce: ++nonce } : { kind: 'batch', subjects: list, nonce: ++nonce });
}

export function closeMigration(): void {
  migrationRequestStore.set(null);
  migrationPreviewStore.set(null);
}

/** A title shown with its detail screen while the migration screens wait behind it. */
export interface MigrationPreview {
  sourceId: string;
  url: string;
  seed?: Partial<MediaItem>;
  /** The batch row it was opened from (its old title's media id). */
  rowId?: string;
}
export const migrationPreviewStore = persisted<MigrationPreview | null>(null, null);

/**
 * Opens the detail screen of a title from the migration screens. They hide meanwhile and come
 * back, as they were, when that screen is closed. Use it instead of `openDetail` there.
 */
export function previewFromMigration(target: MigrationPreview): void {
  migrationPreviewStore.set(target);
}

export { errorMessage };
