/**
 * «Novedades» (Aniyomi Updates screen) plus the Material 3 pieces and stores that
 * LibraryView and DetailView share with it: overlays, downloads and the library refresh.
 *
 * Window events consumed here:
 *   kaniyomi:download-progress   detail = DownloadTask        (Rust download manager)
 *   kaniyomi:more-flags-changed  «Solo descargados» toggled   (Más)
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  CalendarDays,
  Check,
  CircleAlert,
  CircleCheck,
  LoaderCircle,
  Minus,
  Plus,
  RotateCw,
  type LucideIcon,
} from 'lucide-react';
import type {
  CategoryEntry,
  ChapterOrEpisode,
  DownloadTask,
  LibraryEntry,
  MediaItem,
  MediaType,
  ProgressEntry,
  VideoSource,
} from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import type { M3Icon } from '@/components/m3';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { useAsync } from '@/lib/hooks';
import { cn } from '@/lib/cn';
import { connection } from '@/lib/connection';
import { formatNumber, formatRelative, formatTime, itemShort, normalizeTs, sortItemsAsc } from '@/lib/format';
import { FREQUENCY_MS, formatPreferredDate, getPreferences, usePreference } from '@/lib/preferences';
import { classifyError, hostGate, isDeviceOffline, sourceHealth, stripCooldownPrefix, throughCuts } from '@/lib/sourceHealth';
import { writeRaw } from '@/lib/storage';
import { startUpdateLog, type UpdateLog } from '@/lib/updateLog';
import { Cover } from '@/components/Cover';
import { VirtualList } from '@/components/VirtualList';
import { reuseEntries } from '@/lib/libraryQuery';

/* ═════════════════════════ Material 3 tokens ═════════════════════════ */

/** Scoped aliases of the `--md-*` tokens, with Kaniyomi orange (Yotsuba dark) as fallback. */
export const M3_VARS = {
  '--m-surface': 'var(--md-surface, #211a18)',
  '--m-container-low': 'var(--md-surface-container-low, #2b211e)',
  '--m-container': 'var(--md-surface-container, #332723)',
  '--m-container-high': 'var(--md-surface-container-high, #3d302b)',
  '--m-on-surface': 'var(--md-on-surface, #ede0dd)',
  '--m-on-variant': 'var(--md-on-surface-variant, #d8c2bc)',
  '--m-outline': 'var(--md-outline, #a08c87)',
  '--m-outline-variant': 'var(--md-outline-variant, #53433f)',
  '--m-primary': 'var(--md-primary, #ffb59d)',
  '--m-on-primary': 'var(--md-on-primary, #5f1600)',
  '--m-primary-container': 'var(--md-primary-container, #862200)',
  '--m-on-primary-container': 'var(--md-on-primary-container, #ffdbcf)',
  '--m-secondary-container': 'var(--md-secondary-container, #862200)',
  '--m-on-secondary-container': 'var(--md-on-secondary-container, #ffdbcf)',
  '--m-tertiary': 'var(--md-tertiary, #d7c68d)',
  '--m-on-tertiary': 'var(--md-on-tertiary, #3a3005)',
  '--m-error': 'var(--md-error, #ffb4ab)',
  '--m-inverse': 'var(--md-inverse-surface, #ede0dd)',
  '--m-on-inverse': 'var(--md-inverse-on-surface, #362f2d)',
  '--m-inverse-primary': 'var(--md-inverse-primary, #9c3410)',
} as CSSProperties;

const STATE_LAYER = 'transition-colors hover:bg-(--m-on-surface)/8 active:bg-(--m-on-surface)/12';

/* ═════════════════════════ Tiny shared stores ═════════════════════════ */

interface Store<T> {
  get: () => T;
  set: (next: T) => void;
  use: () => T;
}

function createStore<T>(initial: T, onSet?: (value: T) => void): Store<T> {
  let value = initial;
  const listeners = new Set<() => void>();
  const get = () => value;
  const subscribe = (l: () => void) => {
    listeners.add(l);
    return () => {
      listeners.delete(l);
    };
  };
  return {
    get,
    set: (next) => {
      value = next;
      onSet?.(next);
      listeners.forEach((l) => l());
    },
    use: () => useSyncExternalStore(subscribe, get, get),
  };
}

/** localStorage-backed store: every mounted view sees the same value (Anime and Manga tabs included). */
export function createStoredStore<T>(key: string, initial: T): Store<T> {
  const storageKey = `kaniyomi:${key}`;
  let start = initial;
  try {
    const raw = localStorage.getItem(storageKey);
    if (raw) start = JSON.parse(raw) as T;
  } catch {
    /* storage blocked or corrupt → defaults */
  }
  return createStore(start, (value) => {
    writeRaw(storageKey, JSON.stringify(value)); // when it does not fit, it stays in memory
  });
}

async function runPool<T>(items: T[], size: number, worker: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(
    Array.from({ length: Math.min(size, queue.length) }, async () => {
      for (let item = queue.shift(); item !== undefined; item = queue.shift()) await worker(item);
    }),
  );
}

/* ═════════════════════════ «Solo descargados» ═════════════════════════ */

const FLAGS_EVENT = 'kaniyomi:more-flags-changed';
const DOWNLOADED_ONLY_KEY = 'kaniyomi:downloadedOnly';

function readDownloadedOnly(): boolean {
  try {
    const raw = localStorage.getItem(DOWNLOADED_ONLY_KEY);
    return raw === 'true' || raw === '1';
  } catch {
    return false;
  }
}

function subscribeFlags(listener: () => void): () => void {
  window.addEventListener(FLAGS_EVENT, listener);
  window.addEventListener('storage', listener);
  return () => {
    window.removeEventListener(FLAGS_EVENT, listener);
    window.removeEventListener('storage', listener);
  };
}

/** Live value of Más → «Solo descargados». `override` wins when the shell passes it as a prop. */
export function useDownloadedOnly(override?: boolean): boolean {
  const stored = useSyncExternalStore(subscribeFlags, readDownloadedOnly, readDownloadedOnly);
  return override ?? stored;
}

/* ═════════════════════════ Downloads ═════════════════════════ */

interface DownloadsState {
  /** null until the first successful read. */
  tasks: DownloadTask[] | null;
  error: string | null;
  /** Items whose pages / video URL are being resolved before they can be enqueued. */
  resolving: ReadonlySet<string>;
}

const downloads = createStore<DownloadsState>({ tasks: null, error: null, resolving: new Set() });

export const downloadKey = (mediaId: string, itemUrl: string) => `${mediaId}|${itemUrl}`;
const isPending = (t: DownloadTask) => t.status === 'queued' || t.status === 'downloading';

async function reloadDownloads(): Promise<void> {
  try {
    downloads.set({ ...downloads.get(), tasks: await api().listDownloads(), error: null });
  } catch (err) {
    downloads.set({ ...downloads.get(), error: errorMessage(err) });
  }
}

function upsertDownload(patch: DownloadTask): void {
  const task = patch.error ? { ...patch, error: stripCooldownPrefix(patch.error) } : patch;
  const s = downloads.get();
  const tasks = s.tasks ?? [];
  const exists = tasks.some((t) => t.id === task.id);
  downloads.set({ ...s, tasks: exists ? tasks.map((t) => (t.id === task.id ? task : t)) : [...tasks, task] });
}

let downloadEventsBound = false;
function bindDownloadEvents(): void {
  if (downloadEventsBound) return;
  downloadEventsBound = true;
  window.addEventListener('kaniyomi:download-progress', (e) => {
    const task = (e as CustomEvent<DownloadTask | undefined>).detail;
    if (task?.id) upsertDownload(task);
  });
}

export function useDownloads(enabled: boolean): DownloadsState & { byItem: Map<string, DownloadTask> } {
  const state = downloads.use();
  useEffect(() => {
    if (!enabled) return;
    bindDownloadEvents();
    void reloadDownloads();
  }, [enabled]);

  // Slow poll while something is running, in case the platform drops progress events.
  const pending = Boolean(state.tasks?.some(isPending));
  useEffect(() => {
    if (!enabled || !pending) return;
    const timer = window.setInterval(() => void reloadDownloads(), 4000);
    return () => window.clearInterval(timer);
  }, [enabled, pending]);

  const byItem = useMemo(() => new Map((state.tasks ?? []).map((t) => [downloadKey(t.mediaId, t.itemUrl), t])), [state.tasks]);
  return { ...state, byItem };
}

/** Same preference as the player: closest quality to the chosen one; plain files before HLS. */
function pickVideo(list: VideoSource[]): VideoSource {
  const wanted = getPreferences().playerQuality;
  const height = (v: VideoSource) => Number(/(\d{3,4})\s*p?/i.exec(v.quality)?.[1] ?? 0);
  const target = wanted === 'auto' ? 1080 : parseInt(wanted, 10);
  const rank = (v: VideoSource) => (height(v) ? Math.abs(height(v) - target) : 400) + (v.isHls || v.url.includes('.m3u8') ? 50 : 0);
  return [...list].sort((a, b) => rank(a) - rank(b))[0];
}

type DownloadableMedia = Pick<MediaItem, 'id' | 'sourceId' | 'type' | 'title' | 'url'>;

async function startDownload(media: DownloadableMedia, item: { url: string; name: string }): Promise<void> {
  const key = downloadKey(media.id, item.url);
  if (downloads.get().resolving.has(key)) return;
  const setResolving = (on: boolean) => {
    const resolving = new Set(downloads.get().resolving);
    if (on) resolving.add(key);
    else resolving.delete(key);
    downloads.set({ ...downloads.get(), resolving });
  };
  /** Tapping twenty chapters in a row must not open twenty requests: they wait for their turn. */
  const resolve = <T,>(job: () => Promise<T>) =>
    hostGate.run(sourceHealth.hostOfSource(media.sourceId), job, { guard: () => sourceHealth.assertNotPaused(media.sourceId) });
  setResolving(true);
  try {
    const base = {
      mediaId: media.id,
      sourceId: media.sourceId,
      type: media.type,
      mediaTitle: media.title,
      mediaUrl: media.url,
      itemUrl: item.url,
      itemName: item.name,
    };
    if (media.type === 'manga') {
      const pages = await resolve(() => api().getMangaPages(media.sourceId, item.url));
      if (!pages.length) throw new Error('La fuente no devolvió páginas para este capítulo');
      upsertDownload(await api().enqueueDownload({ ...base, pages, headers: pages[0].headers }));
    } else {
      const videos = await resolve(() => api().getAnimeVideos(media.sourceId, item.url));
      if (!videos.length) throw new Error('La fuente no devolvió vídeos para este episodio');
      const video = pickVideo(videos);
      upsertDownload(await api().enqueueDownload({ ...base, videoUrl: video.url, headers: video.headers }));
    }
  } finally {
    setResolving(false);
  }
}

/** Starts a download, or stops it when it is already queued / running. */
export async function toggleDownload(media: DownloadableMedia, item: { url: string; name: string }): Promise<void> {
  const task = downloads.get().tasks?.find((t) => t.mediaId === media.id && t.itemUrl === item.url);
  if (task && isPending(task)) {
    await api().cancelDownload(task.id);
    await reloadDownloads();
  } else if (task?.status !== 'completed') {
    await startDownload(media, item);
  }
}

/** Aniyomi's circular download indicator: ↓ · spinner · progress ring · ✓ */
export function DownloadButton({
  task,
  resolving,
  disabled,
  onClick,
}: {
  task?: DownloadTask;
  resolving?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  if (task?.status === 'completed') {
    return (
      <span role="img" aria-label="Descargado" title="Descargado" className="flex size-12 shrink-0 items-center justify-center text-(--m-on-variant)">
        <CircleCheck size={22} className="fill-(--m-on-variant) text-(--m-surface)" />
      </span>
    );
  }
  const running = task?.status === 'downloading' && task.total > 0;
  const waiting = resolving || task?.status === 'queued' || (task?.status === 'downloading' && !running);
  const failed = task?.status === 'failed';
  const label = running || waiting ? 'Cancelar descarga' : failed ? 'Reintentar descarga' : 'Descargar';
  const ratio = running ? Math.min(1, task.progress / task.total) : 0;
  const circumference = 2 * Math.PI * 9;
  return (
    <button
      type="button"
      aria-label={label}
      title={failed && task.error ? `${label}: ${task.error}` : label}
      disabled={disabled || resolving}
      onClick={(e) => {
        e.stopPropagation();
        onClick();
      }}
      className={cn('flex size-12 shrink-0 items-center justify-center rounded-full text-(--m-on-variant) disabled:opacity-40', STATE_LAYER)}
    >
      {waiting ? (
        <LoaderCircle size={22} className="animate-spin text-(--m-primary)" />
      ) : failed ? (
        <CircleAlert size={22} className="text-(--m-error)" />
      ) : (
        <svg viewBox="0 0 22 22" className="size-[22px]" fill="none" strokeWidth={2} aria-hidden>
          <circle cx="11" cy="11" r="9" stroke="currentColor" opacity={running ? 0.3 : 0.85} />
          {running && (
            <circle
              cx="11"
              cy="11"
              r="9"
              className="stroke-(--m-primary)"
              strokeDasharray={circumference}
              strokeDashoffset={circumference * (1 - ratio)}
              transform="rotate(-90 11 11)"
            />
          )}
          <path d="M11 6.5v8M7.6 11.4 11 14.8l3.4-3.4" stroke="currentColor" opacity={0.85} />
        </svg>
      )}
    </button>
  );
}

/* ═════════════════════════ Library refresh engine ═════════════════════════ */

const DAY = 86_400_000;
const FIRST_CHECK_WINDOW = 30 * DAY;
const FEED_WINDOW = 90 * DAY;
const FEED_LIMIT = 600;
const SOURCE_TIMEOUT = 45_000;
const MAX_PARALLEL_HOSTS = 5;
/** From here on an update takes minutes, because requests to the same site are spaced. */
const MANY_TITLES = 60;
/** Unanswered requests in a row after which a site is left for the next update. */
const MAX_SILENT = 3;

/** What the last check of a title saw. Item URLs are kept as short hashes to stay small. */
interface KnownItems {
  /** Space-joined hashes of the items currently listed by the source. */
  h: string;
  /** Hashes seen before that the source no longer lists (never announced twice). */
  x?: string;
  /** Latest upload date, and days between releases when there are enough dates to tell. */
  l?: number;
  i?: number;
}

interface FeedItem {
  mediaId: string;
  type: MediaType;
  url: string;
  name: string;
  number: number;
  at: number;
}

interface UpdatesFeed {
  items: FeedItem[];
  last: Partial<Record<MediaType, number>>;
}

interface RefreshState {
  running: boolean;
  done: number;
  total: number;
  /** Why this run is slow, while it lasts. */
  notice: string | null;
  /** Result line shown in the snackbar once finished. */
  message: string | null;
}

const knownStore = createStoredStore<Record<string, KnownItems>>('updates.known.v1', {});
const feedStore = createStoredStore<UpdatesFeed>('updates.feed.v1', { items: [], last: {} });
const refreshStore = createStore<RefreshState>({ running: false, done: 0, total: 0, notice: null, message: null });

export const useKnownItems = knownStore.use;
export const useLibraryRefresh = refreshStore.use;

function hashUrl(url: string): string {
  let a = 5381;
  let b = 52711;
  for (let i = 0; i < url.length; i++) {
    const c = url.charCodeAt(i);
    a = (a * 33) ^ c;
    b = (b * 31) ^ c;
  }
  return ((a >>> 0) * 1024 + ((b >>> 0) & 1023)).toString(36);
}

const splitHashes = (s?: string) => (s ? s.split(' ') : []);

/** Unread items of a title, or undefined when it has never been checked. */
export function countUnread(known: KnownItems | undefined, progress: ProgressEntry[] | undefined): number | undefined {
  if (!known || !progress) return undefined;
  const done = new Set(progress.filter((p) => p.completed).map((p) => hashUrl(p.itemUrl)));
  return splitHashes(known.h).filter((h) => !done.has(h)).length;
}

/** Release rhythm from the last upload days (port of Aniyomi's FetchInterval). */
function releaseRhythm(items: ChapterOrEpisode[], now: number): Pick<KnownItems, 'l' | 'i'> {
  const dates = items.flatMap((c) => (c.dateUpload ? [normalizeTs(c.dateUpload)] : [])).filter((t) => t <= now);
  if (!dates.length) return {};
  const days = [...new Set(dates.map((t) => new Date(t).setHours(0, 0, 0, 0)))].sort((a, b) => b - a).slice(0, 8);
  const latest = Math.max(...days);
  if (days.length < 3) return { l: latest };
  const interval = Math.floor(Math.round((days[0] - days[days.length - 1]) / DAY) / (days.length - 1));
  return { l: latest, i: Math.min(28, Math.max(1, interval)) };
}

/** Compares a fresh chapter list with what we knew and returns what is new. Pure. */
function diffItems(entry: LibraryEntry, items: ChapterOrEpisode[], prev: KnownItems | undefined, now: number) {
  const current = items.map((item) => ({ item, hash: hashUrl(item.url) }));
  const listed = new Set(current.map((c) => c.hash));
  const seen = new Set([...splitHashes(prev?.h), ...splitHashes(prev?.x)]);
  // No overlap at all means the source changed its URLs: start over instead of announcing everything.
  const rebased = Boolean(prev) && !current.some((c) => seen.has(c.hash));

  let fresh: FeedItem[] = [];
  const toFeed = (c: ChapterOrEpisode, at: number): FeedItem => ({
    mediaId: entry.mediaId,
    type: entry.type,
    url: c.url,
    name: c.name,
    number: c.number,
    at,
  });
  if (!prev) {
    const since = Math.max(normalizeTs(entry.addedAt), now - FIRST_CHECK_WINDOW);
    fresh = items.flatMap((c) => {
      const at = c.dateUpload ? normalizeTs(c.dateUpload) : 0;
      return at > since && at <= now + DAY ? [toFeed(c, Math.min(at, now))] : [];
    });
  } else if (!rebased) {
    fresh = current.filter((c) => !seen.has(c.hash)).map((c) => toFeed(c.item, now));
  }
  const gone = rebased ? [] : [...seen].filter((h) => !listed.has(h));
  const known: KnownItems = {
    h: [...listed].join(' '),
    ...(gone.length ? { x: gone.join(' ') } : {}),
    ...releaseRhythm(items, now),
  };
  return { known, fresh };
}

function addToFeed(fresh: FeedItem[], now: number): void {
  if (!fresh.length) return;
  const feed = feedStore.get();
  const have = new Set(feed.items.map((i) => downloadKey(i.mediaId, i.url)));
  const items = [...fresh.filter((i) => !have.has(downloadKey(i.mediaId, i.url))), ...feed.items]
    .filter((i) => now - i.at < FEED_WINDOW)
    .sort((a, b) => b.at - a.at || b.number - a.number)
    .slice(0, FEED_LIMIT);
  feedStore.set({ ...feed, items });
}

/** Feeds «Novedades» and the unread badges with a list some screen already fetched (Detail). */
export function recordItems(entry: LibraryEntry, items: ChapterOrEpisode[]): void {
  if (!items.length) return;
  const now = Date.now();
  const prev = knownStore.get()[entry.mediaId];
  const { known, fresh } = diffItems(entry, items, prev, now);
  if (prev && prev.h === known.h && prev.l === known.l) return;
  knownStore.set({ ...knownStore.get(), [entry.mediaId]: known });
  addToFeed(fresh, now);
}

interface UpdateRun {
  learned: Record<string, KnownItems>;
  found: FeedItem[];
  /** Titles whose chapters were read. */
  checked: number;
  /** Requests a site answered, whatever the answer was: the device is online. */
  reached: number;
  /** Nobody answered: the site or the device is offline. */
  silent: number;
  failed: number;
  /** Not asked because their site is in cooldown. */
  deferred: number;
  /** The device lost its connection half way. */
  offline: boolean;
}

/**
 * Asks for the chapters of every title, 5 sites at once and one title at a time in each, with a random
 * pause in between. A site that starts refusing is left alone for the rest of the run.
 */
async function checkTitles(targets: LibraryEntry[], now: number, diary: UpdateLog, onProgress: (checked: number) => void): Promise<UpdateRun> {
  const run: UpdateRun = { learned: {}, found: [], checked: 0, reached: 0, silent: 0, failed: 0, deferred: 0, offline: false };
  const byHost = new Map<string, LibraryEntry[]>();
  for (const e of targets) {
    const host = sourceHealth.hostOfSource(e.sourceId);
    const list = byHost.get(host);
    if (list) list.push(e);
    else byHost.set(host, [e]);
  }

  const checkHost = async (host: string, entries: LibraryEntry[]) => {
    let silentInARow = 0;
    for (const [i, entry] of entries.entries()) {
      const left = entries.length - i;
      await connection.whenBack(); // in the background: it goes on when the app is in view again
      if (run.offline || isDeviceOffline()) {
        run.offline = true;
        diary.failed(entries.slice(i), 'Sin conexión: el dispositivo se quedó sin red');
        return;
      }
      try {
        const items = await throughCuts(() =>
          hostGate.run(host, () => api().getChaptersOrEpisodes(entry.sourceId, entry.url), {
            timeoutMs: SOURCE_TIMEOUT,
            guard: () => sourceHealth.assertNotPaused(entry.sourceId),
          }),
        );
        run.checked += 1;
        run.reached += 1;
        silentInARow = 0;
        if (items.length) {
          const { known, fresh } = diffItems(entry, items, knownStore.get()[entry.mediaId], now);
          run.learned[entry.mediaId] = known;
          run.found.push(...fresh);
        } else diary.empty(entry);
      } catch (err) {
        const { kind } = classifyError(err);
        if (kind === 'cooldown' || kind === 'blocked') {
          diary.failed(entries.slice(i), err);
          // A pause that began during this run: the site did answer.
          if (kind === 'blocked' || (sourceHealth.cooldownForSource(entry.sourceId)?.since ?? 0) >= now) run.reached += 1;
          run.deferred += left;
          onProgress(left);
          return;
        }
        // Also an answer that came too late: the request may still end well, but this update did not see it.
        diary.failed([entry], err);
        if (kind === 'network') {
          run.silent += 1;
          silentInARow += 1;
          if (silentInARow >= MAX_SILENT) {
            if (left > 1) diary.failed(entries.slice(i + 1), err);
            run.silent += left - 1;
            onProgress(left);
            return;
          }
        } else {
          if (kind !== 'other') run.reached += 1;
          run.failed += 1;
          silentInARow = 0;
        }
      }
      onProgress(1);
    }
  };

  // The longest first: they decide how long the whole update takes.
  const hosts = [...byHost].sort((a, b) => b[1].length - a[1].length);
  await runPool(hosts, MAX_PARALLEL_HOSTS, async ([host, entries]) => {
    await checkHost(host, entries);
    // A request that timed out here may still be running: the next site waits for it.
    await hostGate.whenIdle(host);
  });
  return run;
}

/** Tells why a big update is slow, or null when none of its sites has that many titles. */
function slowNotice(targets: LibraryEntry[]): string | null {
  const counts = new Map<string, { n: number; name: string }>();
  for (const { sourceId } of targets) {
    const host = sourceHealth.hostOfSource(sourceId);
    counts.set(host, { n: (counts.get(host)?.n ?? 0) + 1, name: sourceHealth.nameOf(sourceId) ?? host });
  }
  const most = [...counts.values()].sort((a, b) => b.n - a.n)[0];
  return most && most.n > MANY_TITLES ? `${most.n} títulos son de ${most.name}. Kaniyomi espacia las peticiones para proteger la fuente, así que tardará un poco.` : null;
}

/** Checks every library title of `type` for new chapters / episodes. One run at a time, app-wide. */
export async function refreshLibrary(type: MediaType | 'all', hasSource: (sourceId: string) => boolean, trigger: 'manual' | 'auto' = 'manual'): Promise<void> {
  if (refreshStore.get().running) return;
  refreshStore.set({ running: true, done: 0, total: 0, notice: null, message: null });
  let message: string;
  const diary = startUpdateLog(trigger, type);
  try {
    const library = await api().getLibrary();
    const ofType = library.filter((e) => type === 'all' || e.type === type);
    const before = knownStore.get();
    const reachable = ofType.filter((e) => hasSource(e.sourceId));
    for (const e of ofType) if (!hasSource(e.sourceId)) diary.withoutSource(e);
    // Like Aniyomi, finished titles are only read once.
    const targets = reachable.filter((e) => !(before[e.mediaId] && (e.status === 'COMPLETED' || e.status === 'CANCELLED')));
    const missing = ofType.length - reachable.length;
    refreshStore.set({ ...refreshStore.get(), total: targets.length, notice: slowNotice(targets) });

    const now = Date.now();
    const { learned, found, checked, reached, silent, failed, deferred, offline } = await checkTitles(targets, now, diary, (n) => {
      const s = refreshStore.get();
      refreshStore.set({ ...s, done: s.done + n });
    });

    const alive = new Set(library.map((e) => e.mediaId));
    knownStore.set(Object.fromEntries(Object.entries({ ...knownStore.get(), ...learned }).filter(([id]) => alive.has(id))));
    addToFeed(found, now);
    // Without connection, or with every site in cooldown, nothing was checked: the next automatic update must not wait for days.
    const noConnection = offline || (reached === 0 && silent > 0);
    if (!noConnection && (checked + failed > 0 || targets.length === 0)) {
      const last = { ...feedStore.get().last };
      if (type !== 'manga') last.anime = now;
      if (type !== 'anime') last.manga = now;
      feedStore.set({ ...feedStore.get(), last });
    }

    diary.end({ library: ofType.length, total: targets.length, finished: reachable.length - targets.length, checked, found: found.length, silent, failed, deferred, offline });
    const nothing = targets.length > 0 && checked === 0;
    message = [
      !ofType.length
        ? 'Tu biblioteca está vacía'
        : noConnection
          ? nothing
            ? 'Sin conexión: no se actualizó la biblioteca'
            : 'Se perdió la conexión: actualización incompleta'
          : '',
      !ofType.length || nothing
        ? ''
        : found.length === 0
          ? 'Sin novedades'
          : found.length === 1
            ? '1 novedad'
            : `${found.length} novedades`,
      deferred ? `${deferred} ${deferred === 1 ? 'aplazado' : 'aplazados'} (en pausa)` : '',
      missing ? `${missing} sin fuente instalada` : '',
      !noConnection && silent ? `${silent} sin respuesta` : '',
      failed ? `${failed} con error` : '',
    ]
      .filter(Boolean)
      .join(' · ');
  } catch (err) {
    diary.abort(err);
    message = `No se pudo actualizar: ${errorMessage(err)}`;
  }
  refreshStore.set({ running: false, done: 0, total: 0, notice: null, message });
  window.setTimeout(() => {
    const s = refreshStore.get();
    if (!s.running && s.message === message) refreshStore.set({ ...s, message: null });
  }, 6000);
}

/**
 * Runs «Actualización automática» (Ajustes → Biblioteca). Mount once in the app shell; it stays
 * idle while the preference is «manual».
 */
export function useScheduledLibraryRefresh(): void {
  const { extensionById, extensions } = useApp();
  const every = FREQUENCY_MS[usePreference('globalUpdateFrequency')];
  const ready = extensions.length > 0;
  useEffect(() => {
    if (!every || !ready) return;
    const check = () => {
      if (isDeviceOffline()) return;
      const { anime = 0, manga = 0 } = feedStore.get().last;
      if (Date.now() - Math.min(anime, manga) >= every) void refreshLibrary('all', (id) => Boolean(extensionById(id)), 'auto');
    };
    const first = window.setTimeout(check, 15_000);
    const timer = window.setInterval(check, 15 * 60_000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [every, ready, extensionById]);
}

/** Next expected release, or undefined for titles without a rhythm or that stopped publishing. */
function nextRelease(known: KnownItems | undefined, now: number): number | undefined {
  if (!known?.l || !known.i) return undefined;
  const since = Math.floor((now - known.l) / DAY);
  if (since > Math.max(45, known.i * 4)) return undefined;
  return known.l + (Math.floor(since / known.i) + 1) * known.i * DAY;
}

/** From how many titles on their progress is read whole, in pages: a call for each one would be thousands. */
const ALL_PROGRESS_FROM = 60;

async function readAllProgress(mediaIds: string[]): Promise<Map<string, ProgressEntry[]>> {
  const out = new Map<string, ProgressEntry[]>(mediaIds.map((id) => [id, []]));
  let after: number | undefined;
  do {
    const page = await api().getProgressPage(after, 2000);
    for (const entry of page.entries) out.get(entry.mediaId)?.push(entry);
    after = page.next ?? undefined;
  } while (after !== undefined);
  return out;
}

/** All saved progress per title (the history endpoint only returns the latest row of each one). */
export function useProgressMap(mediaIds: string[], version: number, enabled: boolean): Map<string, ProgressEntry[]> | undefined {
  return useAsync(
    async () => {
      if (mediaIds.length >= ALL_PROGRESS_FROM) return readAllProgress(mediaIds);
      const out = new Map<string, ProgressEntry[]>();
      await runPool(mediaIds, 8, async (id) => {
        try {
          out.set(id, await api().getProgressForMedia(id));
        } catch {
          /* no badge for this title */
        }
      });
      return out;
    },
    [mediaIds.join('\n'), version],
    enabled,
  ).data;
}

/* ═════════════════════════ Material 3 pieces ═════════════════════════ */

export function BarButton({
  icon: Icon,
  label,
  active,
  spin,
  ...rest
}: {
  icon: LucideIcon | M3Icon;
  label: string;
  active?: boolean;
  spin?: boolean;
  disabled?: boolean;
  onClick: (e: ReactMouseEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={cn(
        'flex size-12 shrink-0 items-center justify-center rounded-full disabled:opacity-40',
        active ? 'text-(--m-primary)' : 'text-(--m-on-variant)',
        STATE_LAYER,
      )}
      {...rest}
    >
      <Icon size={23} className={spin ? 'animate-spin' : undefined} />
    </button>
  );
}

export interface TabOption<T extends string> {
  value: T;
  label: string;
  count?: number;
}

/** Primary tabs: equal columns, or a scrollable row for categories. 3px indicator as wide as the label. */
export function PrimaryTabs<T extends string>({
  value,
  options,
  onChange,
  scrollable,
  label,
}: {
  value: T;
  options: TabOption<T>[];
  onChange: (v: T) => void;
  scrollable?: boolean;
  label: string;
}) {
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (scrollable) listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [value, scrollable]);

  const onKeyDown = (e: ReactKeyboardEvent) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const index = (options.findIndex((o) => o.value === value) + step + options.length) % options.length;
    onChange(options[index].value);
    listRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')[index]?.focus();
  };

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-label={label}
      onKeyDown={onKeyDown}
      className={cn('flex h-12 shrink-0 border-b border-(--m-outline-variant)', scrollable && 'k-noscroll overflow-x-auto overflow-y-hidden px-2')}
    >
      {options.map((o) => {
        const on = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            role="tab"
            aria-selected={on}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(o.value)}
            className={cn(
              'flex h-full items-center justify-center text-[14px] font-medium',
              scrollable ? 'shrink-0 px-4' : 'flex-1',
              on ? 'text-(--m-primary)' : 'text-(--m-on-surface)',
              STATE_LAYER,
            )}
          >
            <span className="relative flex h-full items-center gap-1.5 whitespace-nowrap">
              {o.label}
              {o.count !== undefined && (
                <span className="rounded-full bg-(--m-container-high) px-1.5 text-[11px] leading-[18px] text-(--m-on-variant)">{o.count}</span>
              )}
              {on && <span className="absolute inset-x-0 bottom-0 h-[3px] rounded-t-full bg-(--m-primary)" />}
            </span>
          </button>
        );
      })}
    </div>
  );
}

export function KaomojiEmpty({ face, title, children }: { face: string; title: string; children?: ReactNode }) {
  return (
    <div className="flex min-h-full flex-col items-center justify-center px-6 py-10 text-center">
      <span aria-hidden className="text-[48px] leading-none whitespace-nowrap text-(--m-on-variant)/80">
        {face}
      </span>
      <p className="mt-6 max-w-[320px] text-[14px] leading-5 text-(--m-on-variant)">{title}</p>
      {children && <div className="mt-5 flex flex-wrap justify-center gap-2">{children}</div>}
    </div>
  );
}

export function M3Button({
  icon: Icon,
  children,
  tone = 'tonal',
  ...rest
}: {
  icon?: LucideIcon;
  children: ReactNode;
  tone?: 'tonal' | 'text' | 'danger';
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={cn(
        'flex h-10 items-center justify-center gap-2 rounded-full text-[14px] font-medium transition-[filter,background-color] disabled:opacity-40',
        tone === 'tonal'
          ? 'bg-(--m-secondary-container) px-5 text-(--m-on-secondary-container) hover:brightness-110'
          : cn('px-4', tone === 'danger' ? 'text-(--m-error)' : 'text-(--m-primary)', STATE_LAYER),
      )}
      {...rest}
    >
      {Icon && <Icon size={18} />}
      {children}
    </button>
  );
}

/** Floating inverse-surface bar. Positioned against the nearest `relative` view, above the bottom nav. */
export function Snackbar({
  message,
  action,
  className,
}: {
  message: ReactNode;
  action?: { label: string; onClick: () => void };
  className?: string;
}) {
  return (
    <div
      role="status"
      className={cn(
        'm3-view-snackbar absolute inset-x-3 bottom-3 z-30 mx-auto flex min-h-12 max-w-[600px] animate-fade-up items-center gap-3 rounded-[4px] bg-(--m-inverse) py-1 pr-2 pl-4 text-[14px] text-(--m-on-inverse) shadow-lg',
        className,
      )}
    >
      <span className="min-w-0 flex-1 py-2">{message}</span>
      {action && (
        <button
          type="button"
          onClick={action.onClick}
          className="min-h-12 shrink-0 rounded-full px-3 font-medium text-(--m-inverse-primary) hover:bg-(--m-on-inverse)/8"
        >
          {action.label}
        </button>
      )}
    </div>
  );
}

export function RefreshSnackbar() {
  const refresh = useLibraryRefresh();
  if (refresh.running) {
    return (
      <Snackbar
        message={
          <>
            <span className="flex items-center justify-between gap-3">
              Actualizando biblioteca…
              {refresh.total > 0 && (
                <span className="pr-2 tabular-nums opacity-70">
                  {refresh.done} de {refresh.total}
                </span>
              )}
            </span>
            {refresh.notice && <span className="mt-0.5 block pr-2 text-[12.5px] leading-[18px] opacity-80">{refresh.notice}</span>}
          </>
        }
      />
    );
  }
  return refresh.message ? <Snackbar message={refresh.message} /> : null;
}

const TABBABLE = ['a[href]', 'button:not(:disabled)', 'input:not(:disabled)', 'select:not(:disabled)', 'textarea:not(:disabled)', '[tabindex]']
  .map((s) => `${s}:not([tabindex="-1"])`)
  .join(',');

/** Keeps Tab / Shift+Tab inside `overlay`, or inside the dialog opened from it. */
function trapTab(e: KeyboardEvent, overlay: HTMLElement): void {
  const current = document.activeElement;
  // Another layer opened on top owns the focus and has its own trap.
  if (!overlay.contains(current) && current?.closest('[role="dialog"], [role="menu"]')) return;
  const scope = [...overlay.querySelectorAll<HTMLElement>('[role="dialog"]')].at(-1) ?? overlay;
  const nodes = [...scope.querySelectorAll<HTMLElement>(TABBABLE)].filter((n) => n.getClientRects().length > 0);
  const edge = e.shiftKey ? nodes[0] : nodes.at(-1);
  // `scope` itself holds the focus right after opening: Shift+Tab from there would leave.
  if (nodes.length > 0 && scope.contains(current) && current !== edge && !(e.shiftKey && current === scope)) return;
  e.preventDefault();
  (e.shiftKey ? nodes.at(-1) : nodes[0])?.focus();
}

/** Escape or the system Back closes the overlay and Tab stays in it; focus moves in and returns to the opener afterwards. */
function useOverlay(onClose: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useBackHandler(true, BACK_PRIORITY.MODAL, () => {
    onClose();
    return true;
  });
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    ref.current?.focus({ preventScroll: true });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Tab' && ref.current) trapTab(e, ref.current);
      // A dialog opened from inside this one (tracker search) handles its own Escape first.
      if (e.key !== 'Escape' || ref.current?.querySelector('[role="dialog"]')) return;
      e.stopPropagation();
      close.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('keydown', onKey, true);
      opener?.focus?.({ preventScroll: true });
    };
  }, []);
  return ref;
}

/** Bottom sheet on phones, centered dialog on larger windows. Mount it only while open. */
export function Sheet({
  label,
  title,
  onClose,
  children,
  footer,
  wide,
}: {
  label: string;
  title?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  const { isMobile } = useApp();
  const ref = useOverlay(onClose);
  return createPortal(
    <div
      style={M3_VARS}
      className={cn('fixed inset-0 z-[65] flex justify-center font-sans text-(--m-on-surface)', isMobile ? 'items-end' : 'items-center p-6')}
    >
      <div className="absolute inset-0 animate-fade-in bg-black/50" onClick={onClose} />
      {/* fill-mode backwards: a lingering transform would trap `fixed` dialogs opened from inside. */}
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-label={label}
        tabIndex={-1}
        className={cn(
          'relative flex w-full flex-col bg-(--m-container-low) shadow-2xl outline-none [animation-fill-mode:backwards]!',
          wide ? 'max-w-[640px]' : 'max-w-[440px]',
          isMobile ? 'max-h-[85%] max-w-none animate-sheet-up rounded-t-[28px] pb-(--safe-bottom)' : 'max-h-[80%] animate-fade-up rounded-[28px]',
        )}
      >
        {isMobile && <span aria-hidden className="mx-auto mt-3 h-1 w-8 shrink-0 rounded-full bg-(--m-on-variant)/40" />}
        {title && <div className="shrink-0 px-6 pt-5 pb-3 text-[20px] leading-7">{title}</div>}
        <div className="k-scroll min-h-0 flex-1 overflow-y-auto pb-4">{children}</div>
        {footer && <div className="flex shrink-0 flex-wrap justify-end gap-1 px-4 pb-4">{footer}</div>}
      </div>
    </div>,
    document.body,
  );
}

export interface MenuItem {
  label: string;
  icon?: LucideIcon;
  danger?: boolean;
  onClick: () => void;
}

export interface MenuAnchor {
  x: number;
  y: number;
}

export const anchorBelow = (e: ReactMouseEvent<HTMLElement>): MenuAnchor => {
  const r = e.currentTarget.getBoundingClientRect();
  return { x: r.right, y: r.bottom };
};

/** Dropdown menu opened at a point, growing towards the side of the window with room. */
export function Menu({ anchor, items, onClose, label }: { anchor: MenuAnchor; items: MenuItem[]; onClose: () => void; label: string }) {
  const ref = useOverlay(onClose);
  const { innerWidth: w, innerHeight: h } = window;
  const position: CSSProperties = {
    ...(anchor.x > w / 2 ? { right: Math.max(8, w - anchor.x) } : { left: Math.max(8, anchor.x) }),
    ...(anchor.y > h * 0.6 ? { bottom: Math.max(8, h - anchor.y) } : { top: anchor.y }),
  };
  const onKeyDown = (e: ReactKeyboardEvent) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const nodes = [...(ref.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const at = nodes.indexOf(document.activeElement as HTMLElement);
    const next = e.key === 'ArrowDown' ? at + 1 : at < 0 ? nodes.length - 1 : at - 1;
    nodes[(next + nodes.length) % nodes.length]?.focus();
  };
  return createPortal(
    <div style={M3_VARS} className="fixed inset-0 z-[65] font-sans">
      <div
        className="absolute inset-0"
        onClick={onClose}
        onContextMenu={(e) => {
          e.preventDefault();
          onClose();
        }}
      />
      <div
        ref={ref}
        role="menu"
        aria-label={label}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        style={position}
        className="absolute min-w-[200px] animate-fade-in rounded-[4px] bg-(--m-container) py-2 shadow-xl outline-none"
      >
        {items.map((item) => (
          <MenuRow key={item.label} item={item} onClose={onClose} />
        ))}
      </div>
    </div>,
    document.body,
  );
}

export function MenuRow({ item, onClose }: { item: MenuItem; onClose: () => void }) {
  const Icon = item.icon;
  return (
    <button
      type="button"
      role="menuitem"
      onClick={() => {
        onClose();
        item.onClick();
      }}
      className={cn(
        'flex h-12 w-full items-center gap-3 px-4 text-left text-[14px]',
        item.danger ? 'text-(--m-error)' : 'text-(--m-on-surface)',
        STATE_LAYER,
      )}
    >
      {Icon && <Icon size={20} className={item.danger ? undefined : 'text-(--m-on-variant)'} />}
      {item.label}
    </button>
  );
}

/** 0 = ignore, 1 = only these, 2 = exclude these (Aniyomi's three-state filters). */
export type TriState = 0 | 1 | 2;
export const matchesTri = (state: TriState, value: boolean) => state === 0 || (state === 1) === value;

export function TriStateRow({ label, value, onChange, locked }: { label: string; value: TriState; onChange: (v: TriState) => void; locked?: boolean }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={value === 0 ? false : value === 1 ? true : 'mixed'}
      aria-label={value === 2 ? `${label} (excluir)` : label}
      disabled={locked}
      onClick={() => onChange(((value + 1) % 3) as TriState)}
      className={cn('flex h-12 w-full items-center gap-6 px-6 text-left text-[14px] disabled:opacity-50', STATE_LAYER)}
    >
      <span
        className={cn(
          'flex size-[18px] items-center justify-center rounded-[3px] border-2',
          value === 0 ? 'border-(--m-on-variant)' : 'border-(--m-primary) bg-(--m-primary) text-(--m-on-primary)',
        )}
      >
        {value === 1 && <Check size={14} strokeWidth={3.5} />}
        {value === 2 && <Minus size={14} strokeWidth={3.5} />}
      </span>
      {label}
    </button>
  );
}

export function SortRow({ label, direction, onClick }: { label: string; direction: 'asc' | 'desc' | null; onClick: () => void }) {
  const Arrow = direction === 'asc' ? ArrowUp : ArrowDown;
  return (
    <button
      type="button"
      aria-pressed={direction !== null}
      onClick={onClick}
      className={cn('flex h-12 w-full items-center gap-6 px-6 text-left text-[14px]', STATE_LAYER)}
    >
      <span className="flex size-[20px] items-center justify-center">
        {direction && <Arrow size={20} className="text-(--m-primary)" aria-label={direction === 'asc' ? 'Ascendente' : 'Descendente'} />}
      </span>
      {label}
    </button>
  );
}

export const SheetHeading = ({ children }: { children: ReactNode }) => (
  <p className="px-6 pt-4 pb-2 text-[14px] font-medium text-(--m-primary)">{children}</p>
);

/** Lifting the finger after a long press still clicks whatever is now under it (the new scrim): eat that click. */
function swallowReleaseClick(): void {
  const swallow = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };
  window.addEventListener('click', swallow, { capture: true, once: true });
  window.addEventListener('pointerdown', () => window.removeEventListener('click', swallow, true), { capture: true, once: true });
}

/** Long press on touch, right click / menu key elsewhere. Spread the result on the pressable element. */
export function useLongPress(onLongPress: (at: MenuAnchor) => void) {
  const timer = useRef(0);
  const start = useRef<MenuAnchor>({ x: 0, y: 0 });
  const fired = useRef(false);
  const stop = () => window.clearTimeout(timer.current);
  useEffect(() => stop, []);
  return {
    onPointerDown: (e: ReactPointerEvent) => {
      fired.current = false;
      if (e.pointerType === 'mouse') return;
      start.current = { x: e.clientX, y: e.clientY };
      stop();
      timer.current = window.setTimeout(() => {
        fired.current = true;
        swallowReleaseClick();
        navigator.vibrate?.(15);
        onLongPress(start.current);
      }, 450);
    },
    onPointerMove: (e: ReactPointerEvent) => {
      if (Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 10) stop();
    },
    onPointerUp: stop,
    onPointerCancel: stop,
    onContextMenu: (e: ReactMouseEvent) => {
      e.preventDefault();
      stop();
      if (fired.current) return;
      // Keyboard-triggered menus report no coordinates.
      const r = e.currentTarget.getBoundingClientRect();
      onLongPress(e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : { x: r.left + 16, y: r.top + 16 });
    },
  };
}

/* ═════════════════════════ Categories ═════════════════════════ */

/** Name shown for titles without a category. The database stores it as `Default`. */
export const DEFAULT_CATEGORY = 'Por defecto';
const STORED_DEFAULT = 'Default';

/** Display name of a stored category. */
export const categoryName = (stored: string | undefined) => (!stored || stored === STORED_DEFAULT ? DEFAULT_CATEGORY : stored);
/** Value to save for a display name. */
export const categoryValue = (name: string) => (name === DEFAULT_CATEGORY ? STORED_DEFAULT : name);

/** User categories in order, without the built-in default one. */
export async function loadCategories(type?: MediaType): Promise<CategoryEntry[]> {
  const list = await api().listCategories(type);
  return list.filter((c) => categoryName(c.name) !== DEFAULT_CATEGORY).sort((a, b) => a.sortOrder - b.sortOrder);
}

export function CategoryPicker({
  type,
  value,
  confirmLabel = 'Aceptar',
  onPick,
  onManage,
  onClose,
}: {
  type: MediaType;
  /** Display name (see `categoryName`); `onPick` returns one too. */
  value: string;
  confirmLabel?: string;
  onPick: (category: string) => void;
  onManage: () => void;
  onClose: () => void;
}) {
  const categories = useAsync(async () => loadCategories(type), [type]);
  const [selected, setSelected] = useState(value);
  const names = [...new Set([DEFAULT_CATEGORY, ...(categories.data ?? []).map((c) => c.name), value])];
  return (
    <Sheet
      label="Elegir categoría"
      title="Elegir categoría"
      onClose={onClose}
      footer={
        <>
          <M3Button
            tone="text"
            onClick={() => {
              onClose();
              onManage();
            }}
          >
            Editar
          </M3Button>
          <span className="flex-1" />
          <M3Button tone="text" onClick={onClose}>
            Cancelar
          </M3Button>
          <M3Button
            tone="text"
            onClick={() => {
              onClose();
              onPick(selected);
            }}
          >
            {confirmLabel}
          </M3Button>
        </>
      }
    >
      <div role="radiogroup" aria-label="Categoría">
        {names.map((name) => (
          <button
            key={name}
            type="button"
            role="radio"
            aria-checked={selected === name}
            onClick={() => setSelected(name)}
            className={cn('flex h-12 w-full items-center gap-4 px-6 text-left text-[14px]', STATE_LAYER)}
          >
            <span
              className={cn(
                'flex size-5 items-center justify-center rounded-full border-2',
                selected === name ? 'border-(--m-primary)' : 'border-(--m-on-variant)',
              )}
            >
              {selected === name && <span className="size-2.5 rounded-full bg-(--m-primary)" />}
            </span>
            <span className="truncate">{name}</span>
          </button>
        ))}
      </div>
      {categories.error && <p className="px-6 pt-2 text-[13px] text-(--m-error)">No se pudieron cargar las categorías: {categories.error}</p>}
    </Sheet>
  );
}

/* ═════════════════════════ Novedades ═════════════════════════ */

const tabStore = createStoredStore<MediaType>('updates.tab', 'anime');

export interface UpdatesViewProps {
  active: boolean;
  /** Shows the ← button, when it is opened on top of another screen. */
  onBack?: () => void;
}

export function UpdatesView({ active, onBack }: UpdatesViewProps) {
  const { dataVersion, extensionById, extensions, extensionsLoading, openDetail, openPlayback, toast } = useApp();
  const tab = tabStore.use();
  const feed = feedStore.use();
  const refresh = useLibraryRefresh();
  const showNsfw = usePreference('showNsfw');
  const [scheduleOpen, setScheduleOpen] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);

  const library = useAsync(async () => api().getLibrary(), [dataVersion], active, reuseEntries);
  const { byItem, resolving } = useDownloads(active);

  const entries = useMemo(
    () => new Map((library.data ?? []).filter((e) => showNsfw || !extensionById(e.sourceId)?.nsfw).map((e) => [e.mediaId, e])),
    [library.data, showNsfw, extensionById],
  );
  const rows = useMemo(
    () =>
      feed.items.flatMap((item) => {
        const entry = item.type === tab ? entries.get(item.mediaId) : undefined;
        return entry ? [{ item, entry }] : [];
      }),
    [feed.items, entries, tab],
  );
  const progress = useProgressMap(useMemo(() => [...new Set(rows.map((r) => r.entry.mediaId))], [rows]), dataVersion, active);

  /** Day headings and items, in one list. */
  const lines = useMemo(() => {
    const out: Array<string | (typeof rows)[number]> = [];
    let shown: string | undefined;
    rows.forEach((row) => {
      const day = formatPreferredDate(row.item.at);
      if (day !== shown) out.push((shown = day));
      out.push(row);
    });
    return out;
  }, [rows]);
  const kindOf = useCallback((i: number) => (typeof lines[i] === 'string' ? 'day' : 'item'), [lines]);

  const toDetail = (e: LibraryEntry) => openDetail({ sourceId: e.sourceId, url: e.url, seed: seedOf(e) });

  const play = async (entry: LibraryEntry, item: FeedItem, saved?: ProgressEntry) => {
    const key = downloadKey(entry.mediaId, item.url);
    if (opening) return;
    // Saved on another device with a source this one lacks: the detail finds an equivalent.
    if (extensions.length > 0 && !extensionById(entry.sourceId)) return toDetail(entry);
    setOpening(key);
    try {
      const items = sortItemsAsc(await api().getChaptersOrEpisodes(entry.sourceId, entry.url));
      const index = items.findIndex((c) => c.url === item.url);
      if (index < 0) toDetail(entry);
      else openPlayback({ ...seedOf(entry), sourceId: entry.sourceId, url: entry.url }, items, index, saved && !saved.completed ? saved.position : 0);
    } catch (err) {
      toast(`No se pudo abrir: ${errorMessage(err)}`, 'error');
    } finally {
      setOpening(null);
    }
  };

  const loadingSources = extensionsLoading && extensions.length === 0;
  const last = feed.last[tab];

  return (
    <div style={M3_VARS} className="relative flex h-full flex-col bg-(--m-surface) font-sans text-(--m-on-surface)">
      <header className={cn('flex min-h-16 shrink-0 items-center py-1 pr-1', onBack ? 'pl-1' : 'pl-4')}>
        {onBack && <BarButton icon={ArrowLeft} label="Volver" onClick={onBack} />}
        <h1 className={cn('line-clamp-2 min-w-0 flex-1 font-sans text-[22px] leading-7 break-words font-normal tracking-normal', onBack && 'pl-1')}>Novedades</h1>
        <BarButton icon={CalendarDays} label="Calendario de estrenos" onClick={() => setScheduleOpen(true)} />
        <BarButton
          icon={RotateCw}
          label="Actualizar biblioteca"
          spin={refresh.running}
          disabled={refresh.running || loadingSources}
          onClick={() => void refreshLibrary(tab, (id) => Boolean(extensionById(id)))}
        />
      </header>
      <PrimaryTabs
        label="Tipo de contenido"
        value={tab}
        onChange={tabStore.set}
        options={[
          { value: 'anime', label: 'Anime' },
          { value: 'manga', label: 'Manga' },
        ]}
      />

      <div className="k-scroll min-h-0 flex-1 overflow-y-auto">
        {library.error ? (
          <KaomojiEmpty face="(>_<)" title={`No se pudo leer la biblioteca: ${library.error}`}>
            <M3Button icon={RotateCw} onClick={library.reload}>
              Reintentar
            </M3Button>
          </KaomojiEmpty>
        ) : !library.data ? null : rows.length === 0 ? (
          <KaomojiEmpty face={tab === 'anime' ? '(╥﹏╥)' : '(·Д·。)'} title="Sin actualizaciones recientes" />
        ) : (
          <div className="mx-auto max-w-[960px] pb-24">
            {last && <p className="px-4 pt-3 text-[12px] text-(--m-on-variant) italic">La biblioteca se actualizó {formatRelative(last)}</p>}
            <VirtualList
              label="Novedades"
              count={lines.length}
              estimate={64}
              resetKey={tab}
              kindOf={kindOf}
              keyOf={(i) => {
                const line = lines[i];
                return typeof line === 'string' ? line : downloadKey(line.entry.mediaId, line.item.url);
              }}
              renderItem={(i) => {
                const line = lines[i];
                if (typeof line === 'string') {
                  return <h2 className="px-4 pt-4 pb-2 font-sans text-[14px] font-semibold tracking-normal text-(--m-on-variant) first-letter:uppercase">{line}</h2>;
                }
                const { item, entry } = line;
                const key = downloadKey(entry.mediaId, item.url);
                const saved = progress?.get(entry.mediaId)?.find((p) => p.itemUrl === item.url);
                return (
                  <UpdateRow
                    item={item}
                    entry={entry}
                    saved={saved}
                    busy={opening === key}
                    onOpen={() => void play(entry, item, saved)}
                    onCover={() => toDetail(entry)}
                    download={
                      <DownloadButton
                        task={byItem.get(key)}
                        resolving={resolving.has(key)}
                        onClick={() =>
                          void toggleDownload({ ...seedOf(entry), sourceId: entry.sourceId, url: entry.url }, item).catch((err) =>
                            toast(`No se pudo descargar: ${errorMessage(err)}`, 'error'),
                          )
                        }
                      />
                    }
                  />
                );
              }}
            />
          </div>
        )}
      </div>

      <RefreshSnackbar />
      {active && scheduleOpen && (
        <ReleaseSchedule
          entries={[...entries.values()].filter((e) => e.type === tab)}
          onOpen={(e) => {
            setScheduleOpen(false);
            toDetail(e);
          }}
          onClose={() => setScheduleOpen(false)}
        />
      )}
    </div>
  );
}

/** Detail / playback seed built from a library row. */
export function seedOf(e: LibraryEntry) {
  return {
    id: e.mediaId,
    title: e.title,
    thumbnailUrl: e.thumbnailUrl,
    headers: e.headers,
    author: e.author,
    type: e.type,
    status: e.status,
  };
}

/** «Página 5» / «12:04», or '' when there is nothing to resume. */
export function progressText(p: ProgressEntry | undefined): string {
  if (!p || p.completed || p.position <= 0) return '';
  return p.type === 'manga' ? `Página ${p.position + 1}` : formatTime(p.position);
}

function UpdateRow({
  item,
  entry,
  saved,
  busy,
  onOpen,
  onCover,
  download,
}: {
  item: FeedItem;
  entry: LibraryEntry;
  saved?: ProgressEntry;
  busy: boolean;
  onOpen: () => void;
  onCover: () => void;
  download: ReactNode;
}) {
  const done = Boolean(saved?.completed);
  const resume = progressText(saved);
  return (
    <div className={cn('flex h-16 items-center pr-1 pl-4', STATE_LAYER)}>
      <button type="button" onClick={onCover} aria-label={`Ver ${entry.title}`} className="shrink-0">
        <Cover url={entry.thumbnailUrl} headers={entry.headers} sourceId={entry.sourceId} title={entry.title} className="relative size-12 rounded-[4px]" />
      </button>
      <button type="button" onClick={onOpen} className={cn('flex h-full min-w-0 flex-1 flex-col justify-center gap-0.5 px-4 text-left', done && 'opacity-45')}>
        <span className="w-full truncate text-[14px] leading-5">{entry.title}</span>
        <span className="flex w-full min-w-0 items-center text-[12px] leading-4 text-(--m-on-variant)">
          {!done && <span aria-label={entry.type === 'manga' ? 'Sin leer' : 'Sin ver'} role="img" className="mr-1.5 size-2 shrink-0 rounded-full bg-(--m-primary)" />}
          <span className="truncate">{item.name || `${itemShort(item.type)} ${formatNumber(item.number)}`}</span>
          {resume && <span className="shrink-0 opacity-70">&nbsp;• {resume}</span>}
        </span>
      </button>
      {busy ? (
        <span className="flex size-12 items-center justify-center">
          <LoaderCircle size={22} className="animate-spin text-(--m-primary)" aria-label="Abriendo" />
        </span>
      ) : (
        download
      )}
    </div>
  );
}

const scheduleDay = new Intl.DateTimeFormat('es', { weekday: 'long', day: 'numeric', month: 'long' });

function ReleaseSchedule({ entries, onOpen, onClose }: { entries: LibraryEntry[]; onOpen: (e: LibraryEntry) => void; onClose: () => void }) {
  const known = useKnownItems();
  const days = useMemo(() => {
    const now = Date.now();
    const out = new Map<number, LibraryEntry[]>();
    entries
      .filter((e) => e.status !== 'COMPLETED' && e.status !== 'CANCELLED')
      .forEach((e) => {
        const next = nextRelease(known[e.mediaId], now);
        if (next === undefined) return;
        const day = new Date(next).setHours(0, 0, 0, 0);
        out.set(day, [...(out.get(day) ?? []), e]);
      });
    return [...out].sort(([a], [b]) => a - b);
  }, [entries, known]);

  return (
    <Sheet label="Calendario de estrenos" title="Calendario de estrenos" onClose={onClose}>
      {days.length === 0 ? (
        <p className="px-6 py-4 text-[14px] leading-5 text-(--m-on-variant)">
          Aún no hay fechas previstas. Actualiza la biblioteca para calcularlas a partir del ritmo de publicación de cada obra.
        </p>
      ) : (
        <>
          <p className="px-6 text-[13px] leading-5 text-(--m-on-variant)">Fechas estimadas según el ritmo de publicación de cada obra.</p>
          {days.map(([day, list]) => (
            <section key={day}>
              <h3 className="px-6 pt-4 pb-1 font-sans text-[14px] font-medium tracking-normal text-(--m-primary) first-letter:uppercase">
                {scheduleDay.format(new Date(day))}
              </h3>
              {list.map((e) => (
                <button key={e.mediaId} type="button" onClick={() => onOpen(e)} className={cn('flex h-14 w-full items-center gap-4 px-6 text-left', STATE_LAYER)}>
                  <Cover url={e.thumbnailUrl} headers={e.headers} sourceId={e.sourceId} title={e.title} className="relative size-10 shrink-0 rounded-[4px]" />
                  <span className="truncate text-[14px]">{e.title}</span>
                </button>
              ))}
            </section>
          ))}
        </>
      )}
    </Sheet>
  );
}

/* Extended FAB, shared so Detail matches the tokens used here. */
export function ExtendedFab({ icon: Icon = Plus, label, onClick, className }: { icon?: LucideIcon; label: string; onClick: () => void; className?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'm3-fab absolute z-20 flex items-center gap-3 rounded-2xl bg-(--m-primary-container) px-5 py-3.5 text-[14px] leading-7 font-medium text-(--m-on-primary-container) shadow-lg transition-[filter] hover:brightness-110',
        className,
      )}
    >
      <Icon size={20} fill="currentColor" />
      {label}
    </button>
  );
}

/** Latest-callback helper: stable identity for memoized rows, always calls the newest closure. */
export function useStable<A extends unknown[]>(fn: (...args: A) => void): (...args: A) => void {
  const ref = useRef(fn);
  ref.current = fn;
  return useCallback((...args: A) => ref.current(...args), []);
}
