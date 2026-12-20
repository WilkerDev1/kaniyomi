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
import { api, errorMessage, rawApi } from '@/lib/api';
import { clearChapterBookmarks, copyChapterBookmarks, getBookmarks } from '@/lib/bookmarks';
import { hostGate, sourceHealth } from '@/lib/sourceHealth';
import { bindingsFor, copyTrackerBindings } from '@/lib/trackerStore';
import { CONFIDENT_MATCH, MIN_MATCH, latestNumber, mapChapters, smartQueries, titleSimilarity, type ChapterMapping } from '@/lib/migrationMatch';

export { CONFIDENT_MATCH, MIN_MATCH, SAME_TITLE, titleSimilarity, latestNumber } from '@/lib/migrationMatch';

/* ═════════════════════ Small persisted stores ═════════════════════ */

export interface Store<T> {
  get: () => T;
  set: (v: T) => void;
  subscribe: (l: () => void) => () => void;
}

/** With `key` the value is kept as `kaniyomi:<key>` in localStorage; without it, only in memory. */
function persisted<T>(key: string | null, initial: T, merge = false): Store<T> {
  let value = initial;
  try {
    const raw = key ? localStorage.getItem(`kaniyomi:${key}`) : null;
    if (raw) {
      const stored = JSON.parse(raw) as T;
      value = merge && stored && typeof stored === 'object' ? { ...initial, ...stored } : stored;
    }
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
export const migrationFlagsStore = persisted<MigrationFlags>('migrate.flags', DEFAULT_FLAGS, true);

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

export const migrationPrefsStore = persisted<MigrationSearchPrefs>(
  'migrate.search',
  { scope: 'all', onlyHits: false, order: [], excluded: [], deep: false, preferMoreChapters: false, hideUnmatched: false, onlyWithNewChapters: false },
  true,
);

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
const backupNameListeners = new Set<() => void>();

/** Names restored backups gave the sources without an extension (`backup:<id>`). Loaded once. */
export function loadBackupSourceNames(force = false): Promise<Record<string, string>> {
  if (backupNames && !force) return Promise.resolve(backupNames);
  if (!backupNamesRequest || force) {
    backupNamesRequest = api()
      .getBackupSourceNames()
      .catch(() => ({}))
      .then((names) => {
        backupNames = names ?? {};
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
      return pa - pb || a.name.localeCompare(b.name, 'es');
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
  /** What the old title has, so the dialog only offers what applies. */
  has: { bookmarks: number; trackers: number; downloads: number; library: boolean };
}

/** Reads everything a migration needs. Nothing is written. */
export async function planMigration(subject: MigrationSubject, result: MediaItem, signal?: AbortSignal): Promise<MigrationPlan> {
  const [details, chapters, progress, downloads] = await Promise.all([
    gated(result.sourceId, () => api().getDetails(result.sourceId, result.url), signal).catch(() => null),
    gated(result.sourceId, () => api().getChaptersOrEpisodes(result.sourceId, result.url), signal),
    api().getProgressForMedia(subject.mediaId),
    api()
      .listDownloads()
      .then((all) => all.filter((t) => t.mediaId === subject.mediaId && t.status === 'completed').length)
      .catch(() => 0),
  ]);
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
    has: {
      bookmarks: getBookmarks()[subject.mediaId]?.length ?? 0,
      trackers: bindingsFor(subject.mediaId).length,
      downloads,
      library: Boolean(subject.entry),
    },
  };
}

/* ═════════════════════ Apply ═════════════════════ */

export type MigrationMode = 'migrate' | 'copy';

export interface MigrationOutcome {
  target: MediaItem;
  mode: MigrationMode;
  /** Progress rows carried over, inferred ones included. */
  written: number;
  matched: number;
  inferred: number;
  /** Saved rows without a counterpart: they stay with the old title. */
  unmatched: number;
  bookmarks: number;
  trackers: number;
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
 * Writes the migration. The new title is saved first and the old one is only removed once
 * everything else worked, so an error leaves at worst a copy, never a loss.
 *
 * Migrate also: keeps the old date added, moves tracker links instead of copying them, and clears
 * the old title's history and bookmarks when all of them found their place in the new one.
 */
export async function applyMigration(plan: MigrationPlan, flags: MigrationFlags, mode: MigrationMode, onStep?: (done: number, total: number) => void): Promise<MigrationOutcome> {
  const { subject, target, mapping } = plan;
  if (subject.mediaId === target.id) throw new Error('Es el mismo título de la misma fuente');

  const library = await api().getLibrary();
  const old = library.find((e) => e.mediaId === subject.mediaId) ?? subject.entry;
  const existing = library.find((e) => e.mediaId === target.id);
  const moves = flags.progress ? mapping.moves : [];
  const total = moves.length + 2;
  let done = 0;
  const step = () => onStep?.(++done, total);

  if (old || existing) {
    const category = flags.category && old ? old.category : existing?.category;
    await api().addToLibrary(target, category, mode === 'migrate' && old ? old.addedAt : undefined);
  }
  step();

  // What the new title already has wins over what is carried, except a chapter finished in the old one.
  const mine = new Map((await api().getProgressForMedia(target.id)).map((p) => [p.itemUrl, p]));
  let written = 0;
  for (const move of moves) {
    const here = mine.get(move.to.url);
    const skip = here && (here.completed || (!move.completed && (!move.from || here.updatedAt >= move.from.updatedAt)));
    if (!skip) {
      // rawApi: moving old progress is not new activity, so it must not be pushed to AniList / MAL.
      await rawApi().saveProgress({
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
      });
      written++;
    }
    step();
  }

  const bookmarks = flags.bookmarks ? copyChapterBookmarks(subject.mediaId, target.id, mapping.urlMap) : 0;
  const trackers = flags.trackers ? copyTrackerBindings(subject.mediaId, target.id, mode === 'migrate') : 0;
  copyReaderSettings(subject.mediaId, target.id);

  if (mode === 'migrate') {
    if (old) await api().removeFromLibrary(subject.mediaId);
    const allCarried = flags.progress && mapping.unmatched.length === 0;
    if (allCarried && plan.progress.length > 0) await api().deleteHistoryEntry(subject.mediaId).catch(() => undefined);
    if (flags.bookmarks && allCarried) clearChapterBookmarks(subject.mediaId);
    if (flags.deleteDownloads && plan.has.downloads > 0) await api().clearDownloads('all', subject.mediaId).catch(() => undefined);
  }
  step();

  return {
    target,
    mode,
    written,
    matched: flags.progress ? mapping.matched : 0,
    inferred: flags.progress ? mapping.inferred : 0,
    unmatched: flags.progress ? mapping.unmatched.length : plan.progress.length,
    bookmarks,
    trackers,
  };
}

/** One line for a toast. */
export function describeOutcome(o: MigrationOutcome, sourceName: string): string {
  const verb = o.mode === 'migrate' ? 'migrado' : 'copiado';
  const parts: string[] = [];
  if (o.matched || o.inferred) parts.push(`${o.matched + o.inferred} ${o.target.type === 'anime' ? 'episodios' : 'capítulos'} con progreso`);
  if (o.trackers) parts.push(o.trackers === 1 ? '1 tracker' : `${o.trackers} trackers`);
  if (o.bookmarks) parts.push(o.bookmarks === 1 ? '1 marcador' : `${o.bookmarks} marcadores`);
  return `«${o.target.title}» ${verb} a ${sourceName}${parts.length ? ` con ${parts.join(', ')}` : ''}`;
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

/** Best result of one source for `subject`, or null. Stops early on a confident match. */
async function bestInSource(subject: MigrationSubject, source: ExtensionMeta, opts: MatchOptions): Promise<{ item: MediaItem; score: number } | null> {
  let best: { item: MediaItem; score: number } | null = null;
  for (const query of smartQueries(subject.title, opts.deep, opts.extra)) {
    if (opts.signal?.aborted) return best;
    let items: MediaItem[] = [];
    try {
      items = (await gated(source.id, () => api().search(source.id, query, 1), opts.signal)).items;
    } catch {
      // A source that fails or is paused simply has no match.
      return best;
    }
    for (const item of items) {
      if (item.id === subject.mediaId || (item.sourceId === subject.sourceId && item.url === subject.url)) continue;
      const score = titleSimilarity(subject.title, item.title);
      if (score >= MIN_MATCH && (!best || score > best.score)) best = { item, score };
    }
    if (best && best.score >= CONFIDENT_MATCH) break;
  }
  return best;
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
      const found = await bestInSource(subject, source, opts);
      const match = found && (await withChapters(source, found, opts.signal));
      if (match) return match;
    }
    return null;
  }

  const results: Array<{ match: MatchResult; rank: number }> = [];
  const queue = sources.map((source, rank) => ({ source, rank }));
  const worker = async () => {
    for (let next = queue.shift(); next && !opts.signal?.aborted; next = queue.shift()) {
      opts.onSource?.(next.source);
      const found = await bestInSource(subject, next.source, opts);
      const match = found && (await withChapters(next.source, found, opts.signal));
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
