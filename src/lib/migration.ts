/**
 * Source migration (Aniyomi / Mihon «Migrar»): moving a title to another source, or copying it.
 *
 *   plan  → reads the new title, its chapters and what the old one has (nothing is written).
 *   apply → writes the new title first and removes the old one last, so a failure never loses it.
 *   match → the smart search of mass migration: finds the title in the sources by priority.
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
import { copyChapterBookmarks, getBookmarks, removeChapterBookmarks } from '@/lib/bookmarks';
import { log } from '@/lib/diagnostics';
import { hostGate, sourceHealth } from '@/lib/sourceHealth';
import { queuePendingOp } from '@/lib/syncResolver';
import { bindingsFor, copyTrackerBindings, removeTrackerBindings } from '@/lib/trackerStore';
import { CONFIDENT_MATCH, MIN_MATCH, latestNumber, mapChapterUrls, mapChapters, smartQueries, titleSimilarity, type ChapterMapping } from '@/lib/migrationMatch';

export { CONFIDENT_MATCH, MIN_MATCH, SAME_TITLE, findDuplicates, hasNewChapters, titleSimilarity, latestNumber } from '@/lib/migrationMatch';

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
      try {
        if (key) localStorage.setItem(`kaniyomi:${key}`, JSON.stringify(v));
      } catch {
        /* storage blocked: it lasts until the app closes */
      }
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
  /** Mass migration: source ids in priority order. Sources missing from it go after, by name. */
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
      .catch(() => ({}))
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
 * Orders sources by the priority the user chose in mass migration; those not in it go after,
 * pinned first and then by name. Excluded ones are left out.
 */
/**
 * Default rank of a source when the user has not ordered them: MangaDex first (full catalogue, every
 * scanlation), official sites that only host the first and latest chapters (MANGA Plus) last.
 */
export function defaultSourceTier(source: Pick<ExtensionMeta, 'name'>): number {
  const name = source.name.toLowerCase();
  if (/mangadex/.test(name)) return 0;
  if (/manga\s*plus/.test(name)) return 2;
  return 1;
}

export function orderSources(sources: readonly ExtensionMeta[], prefs: Pick<MigrationSearchPrefs, 'order' | 'excluded'>, pinned: readonly string[] = []): ExtensionMeta[] {
  const rank = new Map(prefs.order.map((id, i) => [id, i]));
  const excluded = new Set(prefs.excluded);
  return sources
    .filter((s) => !excluded.has(s.id))
    .sort((a, b) => {
      const ra = rank.get(a.id) ?? Infinity;
      const rb = rank.get(b.id) ?? Infinity;
      if (ra !== rb) return ra - rb;
      const pa = pinned.includes(a.id) ? 0 : 1;
      const pb = pinned.includes(b.id) ? 0 : 1;
      return pa - pb || defaultSourceTier(a) - defaultSourceTier(b) || a.name.localeCompare(b.name, 'es');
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

/** Reads everything a migration needs. Nothing is written. Every read gives up after `PLAN_READ_TIMEOUT`. */
export async function planMigration(subject: MigrationSubject, result: MediaItem, signal?: AbortSignal, opts: PlanOptions = {}): Promise<MigrationPlan> {
  const plannedAt = Date.now();
  const bookmarked = getBookmarks()[subject.mediaId] ?? [];
  const limit = <T,>(p: Promise<T>) => withDeadline(p, opts.timeoutMs ?? PLAN_READ_TIMEOUT, signal);
  const known = opts.chapters?.length ? [...opts.chapters] : null;
  const [details, chapters, progress, downloadIds, oldChapters] = await Promise.all([
    limit(gated(result.sourceId, () => api().getDetails(result.sourceId, result.url), signal)).catch(() => null),
    known ? Promise.resolve(known) : limit(gated(result.sourceId, () => api().getChaptersOrEpisodes(result.sourceId, result.url), signal)),
    limit(api().getProgressForMedia(subject.mediaId)),
    // Every download of the title, queued or finished: the ones «Borrar descargas» would delete.
    limit(api().listDownloads())
      .then((all) => all.filter((t) => t.mediaId === subject.mediaId).map((t) => t.id))
      .catch(() => [] as string[]),
    // Bookmarks are bare URLs: the old source's list says which chapter each one is, if it still answers.
    bookmarked.length
      ? limit(gated(subject.sourceId, () => api().getChaptersOrEpisodes(subject.sourceId, subject.url), signal)).catch(() => [] as ChapterOrEpisode[])
      : Promise.resolve([] as ChapterOrEpisode[]),
  ]).catch((err: unknown) => {
    log.error('migration', 'migration.plan_failed', 'No se pudo preparar la migración', { ...sourceContext(result.sourceId), 'media.id': subject.mediaId, 'media.title': subject.title }, err);
    throw err;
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
    mapping: mapChapters(progress, chapters),
    bookmarkMap: new Map(
      [...mapChapterUrls([...progress.map((p) => ({ url: p.itemUrl, itemNumber: p.itemNumber, itemName: p.itemName })), ...oldChapters], chapters)].filter(([url]) =>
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
    downloadIds,
  };
}

/* ═════════════════════ Apply ═════════════════════ */

export type MigrationMode = 'migrate' | 'copy';

export interface MigrationOutcome {
  target: MediaItem;
  mode: MigrationMode;
  /** Chapters of the new title whose progress this migration wrote, inferred ones included. */
  written: number;
  /** Old progress rows now represented in the new title (written, or already there and as far). */
  carried: number;
  /** Saved rows that found their chapter in the new source (duplicates included; see `written`). */
  matched: number;
  /** Chapters planned to be marked read because a later one was read. */
  inferred: number;
  /** Saved rows without a counterpart: they stay with the old title. */
  unmatched: number;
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

function copyReaderSettings(from: string, to: string): void {
  try {
    for (const prefix of READER_KEYS) {
      const value = localStorage.getItem(`kaniyomi:${prefix}${from}`);
      if (value !== null && localStorage.getItem(`kaniyomi:${prefix}${to}`) === null) localStorage.setItem(`kaniyomi:${prefix}${to}`, value);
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
 * - The same `old → new` asked again while queued or running returns the same promise.
 */
export function applyMigration(plan: MigrationPlan, flags: MigrationFlags, mode: MigrationMode, onStep?: (done: number, total: number) => void): Promise<MigrationOutcome> {
  const key = `${plan.subject.mediaId} → ${plan.target.id}`;
  const pending = applyingPairs.get(key);
  if (pending) return pending;
  const run = applying.then(() => logged(plan, mode, () => writeMigration(plan, flags, mode, onStep)));
  applying = run.catch(() => undefined);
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

async function writeMigration(plan: MigrationPlan, flags: MigrationFlags, mode: MigrationMode, onStep?: (done: number, total: number) => void): Promise<MigrationOutcome> {
  const { subject, target, mapping } = plan;
  if (subject.mediaId === target.id) throw new Error('Es el mismo título de la misma fuente');

  const library = await api().getLibrary();
  const old = library.find((e) => e.mediaId === subject.mediaId) ?? subject.entry;
  const existing = library.find((e) => e.mediaId === target.id);
  const moves = flags.progress ? mapping.moves : [];
  const total = moves.length + 2;
  let done = 0;
  const step = () => onStep?.(++done, total);
  const warnings: string[] = [];

  if (old || existing) {
    const category = flags.category && old ? old.category : existing?.category;
    await api().addToLibrary(target, category, mode === 'migrate' && old ? old.addedAt : undefined);
  }
  step();

  /** Old progress rows now represented in the new title. */
  const carried = new Set<string>();
  const writtenTo = new Set<string>();
  // Carried rows keep the date they were read, so History does not show them as read today. Inferred
  // ones go just before the oldest real row: never the latest of the title.
  const dates = plan.progress.map((p) => p.updatedAt).filter((t) => Number.isFinite(t) && t > 0);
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
    if (move.from && carriesProgress(move.from, result.entry)) carried.add(move.from.itemUrl);
    step();
  }

  // Storage helpers swallow their own errors; these guards are for the unexpected.
  const attempt = <T,>(what: string, fallback: T, job: () => T): T => {
    try {
      return job();
    } catch (err) {
      warnings.push(`${what}: ${errorMessage(err)}`);
      return fallback;
    }
  };
  const movedBookmarks = flags.bookmarks ? attempt('Los marcadores no se copiaron', [] as string[], () => copyChapterBookmarks(subject.mediaId, target.id, plan.bookmarkMap)) : [];
  const movedTrackers = flags.trackers ? attempt('Los trackers no se copiaron', [] as ReturnType<typeof copyTrackerBindings>, () => copyTrackerBindings(subject.mediaId, target.id)) : [];
  copyReaderSettings(subject.mediaId, target.id);

  // From here on the new title is complete: nothing may throw, or the screen would say the migration
  // failed while the old title may already be gone. Every failure is a warning instead.
  let oldRemoved = false;
  if (mode === 'migrate') {
    oldRemoved = !old;
    if (old) {
      try {
        await api().removeFromLibrary(subject.mediaId);
        oldRemoved = true;
      } catch (err) {
        warnings.push(`«${subject.title}» sigue en la biblioteca: ${errorMessage(err)}`);
      }
    }
    // The old title stays whole if it could not leave the library: it is then a copy.
    if (oldRemoved) {
      if (movedTrackers.length) attempt('Los trackers del título anterior no se quitaron', undefined, () => removeTrackerBindings(subject.mediaId, movedTrackers));
      if (movedBookmarks.length) attempt('Los marcadores del título anterior no se quitaron', undefined, () => removeChapterBookmarks(subject.mediaId, movedBookmarks));
      if (carried.size) {
        const failure = await clearCarriedHistory(subject.mediaId, plan.progress, carried);
        if (failure) warnings.push(`El historial del título anterior no se pudo limpiar: ${failure}`);
      }
      if (flags.deleteDownloads && plan.downloadIds.length) {
        try {
          await api().clearDownloads('all', subject.mediaId, plan.downloadIds);
        } catch (err) {
          warnings.push(`No se borraron las descargas: ${errorMessage(err)}`);
        }
      }
    }
  }
  step();

  return {
    target,
    mode,
    written: writtenTo.size,
    carried: carried.size,
    matched: flags.progress ? mapping.matched : 0,
    inferred: flags.progress ? mapping.inferred : 0,
    unmatched: flags.progress ? mapping.unmatched.length : plan.progress.length,
    bookmarks: movedBookmarks.length,
    trackers: movedTrackers.length,
    oldRemoved,
    warnings,
  };
}

/**
 * Deletes the old progress rows that were carried, each only if it is still the row the plan read
 * (progress synced or read in meanwhile stays). The sync hears of each one deleted, like
 * «Marcar como no leído». Returns the first error, if any.
 */
async function clearCarriedHistory(mediaId: string, planned: readonly ProgressEntry[], carried: ReadonlySet<string>): Promise<string | null> {
  const account = syncAccount();
  let failure: string | null = null;
  for (const row of planned) {
    if (!carried.has(row.itemUrl)) continue;
    try {
      const deleted = await api().deleteProgressIfUnchanged(mediaId, row.itemUrl, row.updatedAt);
      if (deleted && account) queuePendingOp({ kind: 'progress-reset', mediaId, itemUrl: row.itemUrl, at: Date.now(), account });
    } catch (err) {
      failure ??= errorMessage(err);
    }
  }
  return failure;
}

/** «1 capítulo», «3 episodios». */
export function countItems(type: MediaType, n: number): string {
  return `${n} ${type === 'anime' ? (n === 1 ? 'episodio' : 'episodios') : n === 1 ? 'capítulo' : 'capítulos'}`;
}

/** Whether the outcome needs a second look: a warning, or a migration that left the old title in place. */
export function hasWarnings(o: Pick<MigrationOutcome, 'mode' | 'oldRemoved' | 'warnings'>): boolean {
  return o.warnings.length > 0 || (o.mode === 'migrate' && !o.oldRemoved);
}

/** One line for a toast. */
export function describeOutcome(o: MigrationOutcome, sourceName: string): string {
  const parts: string[] = [];
  if (o.written) parts.push(`${countItems(o.target.type, o.written)} con progreso`);
  if (o.trackers) parts.push(o.trackers === 1 ? '1 tracker' : `${o.trackers} trackers`);
  if (o.bookmarks) parts.push(o.bookmarks === 1 ? '1 marcador' : `${o.bookmarks} marcadores`);
  const carriedWith = parts.length ? ` con ${parts.join(', ')}` : '';
  const warning = o.warnings.length ? `. ${o.warnings.join('. ')}` : '';
  if (o.mode === 'migrate' && !o.oldRemoved) {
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
  /** Highest chapter number of `chapters`, or -1. */
  latest: number;
}

export interface MatchOptions {
  deep: boolean;
  /** Words added to every query. */
  extra?: string;
  preferMoreChapters: boolean;
  signal?: AbortSignal;
  /** Called when a source starts being searched (for the «Buscando en …» line). */
  onSource?: (source: ExtensionMeta) => void;
}

/** Candidates of one source to try, best first. */
const CANDIDATES_PER_SOURCE = 3;

/** Best results of one source for `subject`, best first (at most three). Stops early on a confident match. */
async function bestInSource(subject: MigrationSubject, source: ExtensionMeta, opts: MatchOptions): Promise<Array<{ item: MediaItem; score: number }>> {
  const found = new Map<string, { item: MediaItem; score: number }>();
  const ranked = () => [...found.values()].sort((a, b) => b.score - a.score).slice(0, CANDIDATES_PER_SOURCE);
  for (const query of smartQueries(subject.title, opts.deep, opts.extra)) {
    if (opts.signal?.aborted) break;
    let items: MediaItem[] = [];
    try {
      items = (await gated(source.id, () => api().search(source.id, query, 1), opts.signal)).items;
    } catch {
      // A source that fails or is paused simply has no (more) matches.
      break;
    }
    for (const item of items) {
      if (item.id === subject.mediaId || (item.sourceId === subject.sourceId && item.url === subject.url)) continue;
      const score = titleSimilarity(subject.title, item.title);
      const key = item.id || `${item.sourceId}::${item.url}`;
      if (score >= MIN_MATCH && score > (found.get(key)?.score ?? -1)) found.set(key, { item, score });
    }
    if ((ranked()[0]?.score ?? 0) >= CONFIDENT_MATCH) break;
  }
  return ranked();
}

async function withChapters(source: ExtensionMeta, found: { item: MediaItem; score: number }, signal?: AbortSignal): Promise<MatchResult | null> {
  try {
    const chapters = await gated(source.id, () => api().getChaptersOrEpisodes(source.id, found.item.url), signal);
    // A match without chapters cannot carry any progress (Mihon drops it too).
    if (!chapters.length) return null;
    return { source, item: { ...found.item, type: found.item.type ?? source.type }, score: found.score, chapters, latest: latestNumber(chapters) };
  } catch {
    return null;
  }
}

/** The best candidate of a source that has chapters: an empty first one does not hide the next. */
async function matchInSource(subject: MigrationSubject, source: ExtensionMeta, opts: MatchOptions): Promise<MatchResult | null> {
  for (const candidate of await bestInSource(subject, source, opts)) {
    if (opts.signal?.aborted) return null;
    const match = await withChapters(source, candidate, opts.signal);
    if (match) return match;
  }
  return null;
}

/**
 * Finds `subject` in `sources` (already in priority order).
 *
 * - Default: the first source by priority with a good match wins.
 * - `preferMoreChapters`: every source is searched (three at a time, one request per host at a
 *   time) and the match with most chapters wins; ties go to the better title, then to priority.
 */
export async function findMatch(subject: MigrationSubject, sources: readonly ExtensionMeta[], opts: MatchOptions): Promise<MatchResult | null> {
  if (!opts.preferMoreChapters) {
    for (const source of sources) {
      if (opts.signal?.aborted) return null;
      opts.onSource?.(source);
      const match = await matchInSource(subject, source, opts);
      if (match) return match;
    }
    return null;
  }

  const results: Array<{ match: MatchResult; rank: number }> = [];
  const queue = sources.map((source, rank) => ({ source, rank }));
  const worker = async () => {
    for (let next = queue.shift(); next && !opts.signal?.aborted; next = queue.shift()) {
      opts.onSource?.(next.source);
      const match = await matchInSource(subject, next.source, opts);
      if (match) results.push({ match, rank: next.rank });
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, queue.length) }, worker));
  results.sort((a, b) => b.match.chapters.length - a.match.chapters.length || b.match.score - a.match.score || a.rank - b.rank);
  return results[0]?.match ?? null;
}

/** Latest chapter number read in a title, or -1 (to tell whether a match has newer chapters). */
export async function lastReadNumber(mediaId: string): Promise<number> {
  const progress = await api()
    .getProgressForMedia(mediaId)
    .catch(() => []);
  return latestNumber(progress.filter((p) => p.completed).map((p) => ({ number: p.itemNumber, name: p.itemName })));
}

/* ═════════════════════ Opening the screens ═════════════════════ */

export type MigrationRequest =
  | { kind: 'single'; subject: MigrationSubject; query?: string; nonce: number }
  | { kind: 'batch'; subjects: MigrationSubject[]; nonce: number };

/** What the migration overlay shows; null when closed. Rendered by `MigrationHost`. */
export const migrationRequestStore = persisted<MigrationRequest | null>(null, null);
let nonce = 0;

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
