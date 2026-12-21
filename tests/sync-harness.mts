/**
 * Devices that sync, for the tests: each with its own database (a port of `src-tauri/src/db.rs`) and storage,
 * running the real `applyMigration` and `runFullSync` against a server that merges like `sync-server/src/db.rs`.
 * `cloud.records` says which server: with migration records, or the one before them. Not a test by itself.
 */
import assert from 'node:assert/strict';
import Module from 'node:module';
import type { BackupRestoreSummary, ChapterOrEpisode, InstalledSource, LibraryEntry, MediaItem, ProgressEntry } from '../shared/types.ts';
import { copyTime, joinProgress } from '../src/lib/joinProgress.ts';

/* ───────────── just enough browser to load the sync screen ───────────── */

export type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
export const g = globalThis as Any;
const noop = () => undefined;
class Storage {
  items = new Map<string, string>();
  quota = Infinity;
  getItem = (k: string) => this.items.get(k) ?? null;
  setItem = (k: string, v: string) => {
    const others = [...this.items].reduce((n, [key, value]) => n + (key === k ? 0 : key.length + value.length), 0);
    if (others + k.length + v.length > this.quota) throw new Error('QuotaExceededError');
    this.items.set(k, String(v));
  };
  removeItem = (k: string) => void this.items.delete(k);
}
const element = (): Any => ({ style: { setProperty: noop }, dataset: {}, classList: { add: noop, remove: noop, toggle: noop }, setAttribute: noop, appendChild: noop, addEventListener: noop });
g.localStorage = new Storage();
g.window = Object.assign(g, { addEventListener: noop, removeEventListener: noop, matchMedia: () => ({ matches: false, addEventListener: noop, removeEventListener: noop }) });
g.document = { documentElement: element(), body: element(), head: element(), createElement: element, addEventListener: noop, querySelector: () => null, getElementById: () => null, hidden: false };
g.FileReader = class {
  result = '';
  onload?: () => void;
  readAsDataURL = (blob: Blob) => void blob.arrayBuffer().then((b) => ((this.result = `data:;base64,${Buffer.from(b).toString('base64')}`), this.onload?.()));
};
(Module as Any)._extensions['.svg'] = (Module as Any)._extensions['.css'] = (m: Any) => void (m.exports = '');

/* ───────────── clock ───────────── */

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export let now = Date.UTC(2026, 11, 1);
let tick = performance.now();
/** Real time plus what `later` adds. Every reading moves it a little, so nothing happens at the same instant. */
export const clock = () => {
  const t = performance.now();
  now += 1 + Math.floor(t - tick);
  tick = t;
  return now;
};
Date.now = clock;
export const later = (ms: number) => void (now += ms);
/** The date of a real server is not in our hands: against one, the devices are given a date near its own. */
export const setNow = (ms: number) => void (now = ms);

/* ───────────── database (src-tauri/src/db.rs) ───────────── */

/** Chapters each source lists. Empty: none of them answers. */
export const site = new Map<string, ChapterOrEpisode[]>();

/** As the core: a row that fails does not stop the others. */
export async function byRow<I>(rows: readonly I[], write: (row: I) => Promise<Any>): Promise<Any[]> {
  const out: Any[] = [];
  for (const row of rows) out.push(await write(row).then((saved) => ({ saved }), (e: Any) => ({ error: String(e?.message ?? e) })));
  return out;
}

class Database {
  library = new Map<string, LibraryEntry>();
  progress = new Map<string, ProgressEntry>();
  /** Installed sources, and whether they answer (they also need chapters in `site`). */
  sources = new Set(['a', 'b', 'c']);
  offline = false;
  /** Chapter lists asked for. */
  requests = 0;
  /** Rows that cannot be read. */
  damaged = new Set<string>();
  /** Runs before each write: to fail, to sync in the middle… */
  beforeWrite: (row: { mediaId: string }) => void | Promise<void> = noop;
  key = (p: { mediaId: string; itemUrl: string }) => `${p.mediaId}|${p.itemUrl}`;
  upsert(out: ProgressEntry, force: boolean, keepCompleted: boolean) {
    const here = this.progress.get(this.key(out));
    if (here && !force && out.updatedAt < here.updatedAt) return;
    this.progress.set(this.key(out), { ...out, completed: out.completed || (keepCompleted && Boolean(here?.completed)) });
    const lib = this.library.get(out.mediaId);
    if (lib) lib.lastUpdatedAt = Math.max(lib.lastUpdatedAt, out.updatedAt);
  }
  /** A row of a copy joins the one that is here (`JOIN_PROGRESS`). */
  join(copy: ProgressEntry): ProgressEntry {
    const here = this.progress.get(this.key(copy));
    const out = here ? { ...copy, ...here, ...joinProgress(here, copy) } : copy;
    this.progress.set(this.key(copy), out);
    const lib = this.library.get(out.mediaId);
    if (lib) lib.lastUpdatedAt = Math.max(lib.lastUpdatedAt, out.updatedAt);
    return out;
  }
  rowOf(e: Any, updatedAt: number): ProgressEntry {
    const { mediaId, sourceId, type, mediaTitle, mediaUrl, thumbnailUrl, itemUrl, itemName, itemNumber, position, total, completed, headers } = e;
    return { mediaId, sourceId, type, mediaTitle, mediaUrl, thumbnailUrl, itemUrl, itemName, itemNumber, position, total, completed, updatedAt, headers };
  }
  api: Any = {
    getAppInfo: async () => ({ platform: 'linux', proxyBaseUrl: '' }),
    getSettings: async () => ({ suwayomiEnabled: false, animeBridgeEnabled: false, suwayomiUrl: '', animeBridgeUrl: '' }),
    listExtensions: async () => [...this.sources].map((id) => ({ id, name: id, type: 'manga', lang: 'es', version: '1', baseUrl: '', supportsLatest: true, enabled: true })),
    listExternalRepos: async () => [],
    listCategories: async () => [],
    createCategory: async (c: Any) => c,
    listDownloads: async () => [],
    getChaptersOrEpisodes: async (sourceId: string) => {
      this.requests++;
      const list = site.get(sourceId);
      if (!list || this.offline || !this.sources.has(sourceId)) throw new Error('sin conexión');
      return structuredClone(list);
    },
    getDetails: async () => null,
    getLibrary: async () => [...this.library.values()].map((e) => ({ ...e })),
    addToLibrary: async (item: MediaItem, category = 'Default', addedAt?: number, lastUpdatedAt?: number) => {
      await this.beforeWrite({ mediaId: item.id });
      const at = Date.now();
      const past = (date?: number) => (date && date > 0 && date <= at ? date : at);
      const old = this.library.get(item.id);
      const entry = { mediaId: item.id, sourceId: item.sourceId, type: item.type, url: item.url, title: item.title, category, addedAt: old?.addedAt ?? past(addedAt), lastUpdatedAt: old ? at : past(lastUpdatedAt) } as LibraryEntry;
      this.library.set(item.id, entry);
      return { ...entry };
    },
    setLibraryCategory: async (id: string, category: string) => Object.assign(this.library.get(id) as LibraryEntry, { category }),
    removeFromLibrary: async (id: string) => void this.library.delete(id),
    // The core does each of these in one go. Here they go one by one through the calls above, which the tests watch and stop.
    addLibraryRows: (rows: Any[]) => byRow(rows, (r) => this.api.addToLibrary(r.item, r.category, r.addedAt, r.lastUpdatedAt)),
    saveProgressRows: (entries: Any[]) => byRow(entries, (e) => this.api.saveProgress(e)),
    clearLibrary: async () => {
      for (const id of [...this.library.keys()]) await this.api.removeFromLibrary(id);
      await this.api.clearHistory();
      for (const { id } of await this.api.listCategories()) await this.api.deleteCategory(id);
    },
    /** What Kaniyomi 0.4.2 used instead of the pages: the last row of each title, newest first. */
    getHistory: async (limit = 100, type?: string) => {
      const last = new Map<string, ProgressEntry>();
      for (const p of this.progress.values()) if ((!type || p.type === type) && p.updatedAt >= (last.get(p.mediaId)?.updatedAt ?? 0)) last.set(p.mediaId, p);
      return [...last.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit).map((p) => ({ ...p }));
    },
    // Few rows per page, so every test crosses several.
    getProgressPage: async (after = 0) => {
      const all = [...this.progress.values()];
      const size = all.length > 1_000 ? 5_000 : 7;
      const page = all.slice(after, after + size);
      return {
        entries: page.filter((p) => !this.damaged.has(this.key(p))).map((p) => ({ ...p })),
        next: after + size < all.length ? after + size : null,
        unreadable: page.filter((p) => this.damaged.has(this.key(p))).map(({ mediaId }) => ({ mediaId, error: 'Database error: Invalid column type' })),
      };
    },
    getProgressForMedia: async (id: string) => [...this.progress.values()].filter((p) => p.mediaId === id).map((p) => ({ ...p })),
    saveProgress: async (e: Any) => {
      if (e.merge) {
        await this.beforeWrite(e);
        return { ...this.join(this.rowOf(e, copyTime(e.updatedAt))) };
      }
      const at = e.updatedAt > 0 ? e.updatedAt : undefined;
      const row = this.rowOf(e, at ?? Date.now());
      this.upsert(row, Boolean(e.reset), at === undefined && !e.reset);
      return { ...(this.progress.get(this.key(row)) as ProgressEntry) };
    },
    deleteHistoryEntry: async (id: string, url?: string) => {
      for (const [k, p] of this.progress) if (p.mediaId === id && (!url || p.itemUrl === url)) this.progress.delete(k);
    },
    carryProgress: async (e: Any, guard: Any) => {
      const at = Date.now();
      const row = this.rowOf(e, guard.at > 0 ? Math.min(guard.at, at) : at);
      const here = this.progress.get(this.key(row));
      const written = !here || (!here.completed && here.updatedAt <= guard.notAfter && guard.sourceUpdatedAt !== undefined && (row.completed || here.updatedAt < guard.sourceUpdatedAt));
      if (written) this.upsert(row, true, false);
      return { written, entry: { ...(this.progress.get(this.key(row)) as ProgressEntry) } };
    },
    /** All or nothing, as the core: `backup:<id>` titles go to the extension of this device with that source. */
    restoreBackup: async ({ dataBase64, installedSources = [] }: { dataBase64: string; installedSources?: InstalledSource[] }): Promise<BackupRestoreSummary> => {
      const copy = JSON.parse(Buffer.from(dataBase64, 'base64').toString()) as { library: LibraryEntry[]; progress: ProgressEntry[] };
      const libraryWasEmpty = this.library.size === 0;
      const here = <T extends { mediaId: string; sourceId: string }>(row: T): T => {
        const source = installedSources.find((s) => row.sourceId === `backup:${s.id}`)?.sourceId;
        return source ? { ...row, sourceId: source, mediaId: source + row.mediaId.slice(row.sourceId.length) } : { ...row };
      };
      const [library, progress] = [copy.library.map(here), copy.progress.map(here)];
      for (const e of library) if (!this.library.has(e.mediaId)) this.library.set(e.mediaId, e);
      for (const p of progress) this.join(p);
      return {
        format: 'mihon', mangaCount: library.length, animeCount: 0, categoriesCount: 0, progressCount: progress.length, sourcesMapped: 0, warnings: [], skippedTitles: 0, skippedItems: 0, skippedChapters: 0,
        skipped: [], skippedUnlisted: 0, reposCount: 0, restoredIds: [...new Set([...library, ...progress].map((e) => e.mediaId))], libraryWasEmpty, bookmarks: [], tracking: [],
      };
    },
    clearHistory: async (type?: string) => {
      for (const [k, p] of this.progress) if (!type || p.type === type) this.progress.delete(k);
    },
    deleteProgressIfUnchanged: async (id: string, url: string, updatedAt: number) => {
      const k = `${id}|${url}`;
      return this.progress.get(k)?.updatedAt === updatedAt && this.progress.delete(k);
    },
    deleteProgressRows: async (rows: Array<[string, string, number]>) => {
      const gone = rows.filter(([id, url, updatedAt]) => this.progress.get(`${id}|${url}`)?.updatedAt === updatedAt);
      for (const [id, url] of gone) this.progress.delete(`${id}|${url}`);
      return gone.length;
    },
  };
}

/* ───────────── server (sync-server/src/db.rs, last write wins) ───────────── */

type Row = { at: number; deleted: boolean; data: string };
type Tables = { library: Map<string, Row>; progress: Map<string, Row>; migrations: Map<string, Any> };
const emptyTables = (): Tables => ({ library: new Map(), progress: new Map(), migrations: new Map() });
const others = new Map<string, Tables>();
export const cloud = {
  /** Tables of `u1`; those of any other user are in `tablesOf`. */
  ...emptyTables(),
  /** Keeps and serves migration records. Off: the server before them. */
  records: false,
  /** Lowest sync protocol accepted (0: any). */
  minProtocol: 0,
  offline: false,
  pushes: 0,
  /** Rows of each upload, and its size. */
  batches: [] as Array<{ rows: number; chars: number }>,
  failAfterPush: false,
  /** What friends would see: titles added and chapters finished in the last days (`added_library`, `completed_item`). */
  news: [] as string[],
  /** Uploads accepted before the connection is cut. */
  cutAfter: Infinity,
  /** Largest body accepted, in characters. */
  maxBody: Infinity,
  /** Something else it does not accept. */
  refuses: (_body: Any): boolean => false,
};
export const tablesOf = (user: string): Tables => {
  if (user === 'u1') return cloud;
  if (!others.has(user)) others.set(user, emptyTables());
  return others.get(user) as Tables;
};
export function resetCloud(): void {
  for (const t of [cloud.library, cloud.progress, cloud.migrations]) t.clear();
  others.clear();
  Object.assign(cloud, { offline: false, pushes: 0, batches: [], news: [], failAfterPush: false, cutAfter: Infinity, maxBody: Infinity, minProtocol: 0, refuses: () => false });
}
const put = (table: Map<string, Row>, id: string, at: number, data: string) => {
  const cur = table.get(id);
  if (!cur || at > cur.at || (at === cur.at && !cur.deleted)) table.set(id, { at, deleted: false, data });
};
const serverTime = () => now;
/** What the types of `sync-server/src/models.rs` refuse: one value like these and the whole body gets a 422. */
const STATUSES = ['UNKNOWN', 'ONGOING', 'COMPLETED', 'LICENSED', 'HIATUS', 'CANCELLED'];
const whole = (v: Any) => Number.isSafeInteger(v);
const optional = (v: Any, valid: (v: Any) => boolean) => v === undefined || v === null || valid(v);
const isText = (v: Any) => typeof v === 'string';
const texts = (row: Any, ...fields: string[]) => fields.every((f) => isText(row[f]));
const kind = (v: Any) => v === 'manga' || v === 'anime';
const ACCEPTS: Record<string, (row: Any) => boolean> = {
  library: (e) => texts(e, 'mediaId', 'sourceId', 'url', 'title', 'category') && kind(e.type) && optional(e.thumbnailUrl, isText) && optional(e.author, isText) && optional(e.status, (s) => STATUSES.includes(s)) && whole(e.addedAt) && whole(e.lastUpdatedAt) && optional(e.unreadCount, whole),
  progress: (p) => texts(p, 'mediaId', 'sourceId', 'mediaTitle', 'mediaUrl', 'itemUrl', 'itemName') && kind(p.type) && optional(p.thumbnailUrl, isText) && ['itemNumber', 'position', 'total'].every((f) => typeof p[f] === 'number') && typeof p.completed === 'boolean' && whole(p.updatedAt),
  externalRepos: (r) => texts(r, 'id', 'name', 'url') && kind(r.type) && (r.format === 'pb' || r.format === 'json') && typeof r.enabled === 'boolean' && whole(r.addedAt),
  deletedMediaIds: (d) => isText(d) || (isText(d.mediaId) && optional(d.deletedAt, whole) && optional(d.removedAt, whole)),
};
/** Half of an emoji, which `serde_json` does not take. */
const halfEmoji = (raw: string) => /(?<!\\)(?:\\\\)*\\ud[89a-f]/i.test(raw);
const refuse = (status: number, error: string) => ({ status, body: { ok: false, error } });
function answer(url: URL, user: string, raw: string | undefined): { status: number; body: Any } {
  const path = url.pathname;
  const body = raw ? JSON.parse(raw) : undefined;
  if (path.endsWith('/login')) return { status: 200, body: { token: body.username, user: { id: body.username, username: body.username, displayName: body.username, role: 'user' } } };
  if (path.startsWith('/api/sync/') && Number(url.searchParams.get('protocol') ?? 1) < cloud.minProtocol) return refuse(426, 'Actualiza Kaniyomi para seguir sincronizando');
  const t = tablesOf(user);
  if (path.endsWith('/snapshot')) {
    const live = [...t.library].filter(([, r]) => !r.deleted);
    return {
      status: 200,
      body: {
        library: live.map(([, r]) => JSON.parse(r.data)),
        progress: [...t.progress.values()].map((r) => JSON.parse(r.data)),
        deletedMediaIds: [...t.library].filter(([, r]) => r.deleted).map(([mediaId, r]) => ({ mediaId, deletedAt: r.at, ...(r.data ? { removedAt: Number(r.data) } : null) })),
        externalRepos: [],
        ...(cloud.records ? { migrations: structuredClone([...t.migrations.values()]) } : null),
        serverTime: serverTime(),
      },
    };
  }
  if (path.endsWith('/push')) {
    if ((raw?.length ?? 0) > cloud.maxBody) return refuse(413, 'length limit exceeded');
    if (cloud.pushes >= cloud.cutAfter) throw new Error('se cortó la conexión');
    if (halfEmoji(raw ?? '')) return refuse(400, 'Failed to parse the request body as JSON');
    if (Object.entries(ACCEPTS).some(([list, valid]) => (body[list] ?? []).some((row: Any) => !valid(row))) || cloud.refuses(body)) return refuse(422, 'Failed to deserialize the JSON body into the target type');
    cloud.pushes++;
    const rows = (['library', 'progress', 'deletedMediaIds', 'migrations'] as const).reduce((n, k) => n + (body[k]?.length ?? 0), 0);
    cloud.batches.push({ rows, chars: raw?.length ?? 0 });
    for (const m of (cloud.records && body.migrations) || []) if (!t.migrations.has(m.id)) t.migrations.set(m.id, { ...m, at: Math.min(m.at, serverTime() + 300_000) });
    const recent = (at: number) => at >= serverTime() - 3 * DAY;
    for (const e of body.library ?? []) if (t.library.get(e.mediaId)?.deleted !== false && !body.quietMediaIds?.includes(e.mediaId) && recent(e.addedAt)) cloud.news.push(`+ ${e.mediaId}`);
    for (const p of body.progress ?? []) {
      const was = t.progress.get(`${p.mediaId}|${p.itemUrl}`);
      if (p.completed && !(was && JSON.parse(was.data).completed) && !(p.carriedAt >= p.updatedAt) && recent(p.updatedAt)) cloud.news.push(`✓ ${p.itemUrl}`);
    }
    for (const e of body.library ?? []) put(t.library, e.mediaId, e.lastUpdatedAt, JSON.stringify(e));
    for (const d of body.deletedMediaIds ?? []) {
      const cur = t.library.get(d.mediaId);
      if (!cur || (cur.deleted ? d.deletedAt > cur.at : d.deletedAt >= cur.at)) t.library.set(d.mediaId, { at: d.deletedAt, deleted: true, data: cloud.records && d.removedAt ? String(d.removedAt) : '' });
    }
    for (const p of body.progress ?? []) put(t.progress, `${p.mediaId}|${p.itemUrl}`, p.updatedAt, JSON.stringify(p));
    if (cloud.failAfterPush) throw new Error('se cortó la conexión');
    const stats = {};
    // The server before the records answers with everything it has, whatever was asked.
    return { status: 200, body: cloud.records && url.searchParams.get('reply') === 'stats' ? { stats, serverTime: serverTime() } : { stats, library: [], progress: [], serverTime: serverTime() } };
  }
  return { status: 200, body: {} };
}
/** The one that uses the network. */
export const realFetch = g.fetch as typeof fetch;
g.fetch = async (url: string, init: Any = {}) => {
  if (cloud.offline) throw new Error('offline');
  const { status, body } = answer(new URL(url), /^Bearer (.+)$/.exec(init.headers?.Authorization ?? '')?.[1] ?? '', init.body);
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
};

/* ───────────── devices ───────────── */

let queueClock: { last: number } | undefined;
let inUse: Device | undefined;
export class Device {
  db = new Database();
  storage = new Storage();
  /** As in a real one, which knows nothing of the clocks of the others (`queueClock`). */
  lastQueued = 0;
  constructor(readonly name: string) {}
  use() {
    if (queueClock) {
      if (inUse) inUse.lastQueued = queueClock.last;
      queueClock.last = this.lastQueued;
    }
    inUse = this;
    g.localStorage = this.storage;
    g.kaniyomi = this.db.api;
    return this;
  }
}
const opened = new Device('load').use();
/** The storage the app finds when it opens, as `Device.storage` saved as JSON. */
if (process.env.DEVICE_STORAGE) opened.storage.items = new Map(JSON.parse(process.env.DEVICE_STORAGE) as Array<[string, string]>);
export const M = await import('../src/lib/migration.ts');
queueClock = M.queueClock;
export const { api, rawApi } = await import('../src/lib/api.ts');
export const { runFullSync } = await import('../src/views/settings/sync.tsx');
export const Social = await import('../src/lib/socialClient.ts');
export const S = await import('../src/lib/syncResolver.ts');
export const signIn = (user = 'u1') => Social.login(user, 'x', 'https://sync.example');
export const HISTORY_FLAGS = { ...M.DEFAULT_FLAGS };

export const item = (source: string): MediaItem => ({ id: `${source}::/m`, sourceId: source, type: 'manga', url: '/m', title: 'Título' });
export const chaptersOf = (source: string, n: number): ChapterOrEpisode[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${source}::/m/${i + 1}`, sourceId: source, mediaUrl: '/m', url: `/${source}/${i + 1}`, name: `Capítulo ${i + 1}`, number: i + 1 }));
export const CHAPTERS = 30;
export const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** When the first title was added and read: more than a year before anything else. */
export let OLD = 0;

/** Two devices with an empty account. */
export async function world() {
  OLD = Date.now();
  later(400 * DAY);
  resetCloud();
  await signIn();
  return [new Device('uno'), new Device('dos')] as const;
}
export async function add(d: Device, source: string, addedAt = Date.now()) {
  d.use();
  await rawApi().addToLibrary(item(source), 'Default', addedAt);
}
/** Reads in `source`, at a date. `page` leaves it half read. */
export async function read(d: Device, source: string, from: number, to: number, at = Date.now(), page?: number) {
  d.use();
  for (let n = from; n <= to; n++) {
    const it = item(source);
    await rawApi().saveProgress({ mediaId: it.id, sourceId: source, type: 'manga', mediaTitle: it.title, mediaUrl: it.url, itemUrl: `/${source}/${n}`, itemName: `Capítulo ${n}`, itemNumber: n, position: page ?? 0, total: 20, completed: page === undefined, updatedAt: at + n } as Any);
  }
}
export async function plan(d: Device, from: string, to: string, chapters = CHAPTERS) {
  d.use();
  const entry = (await api().getLibrary()).find((e) => e.mediaId === item(from).id);
  return M.planMigration(M.subjectFromMedia(item(from), entry), item(to), undefined, { chapters: chaptersOf(to, chapters) });
}
export async function migrate(d: Device, from: string, to: string, mode: 'migrate' | 'copy' = 'migrate') {
  later(1_000);
  return M.applyMigration(await plan(d, from, to), HISTORY_FLAGS, mode);
}
export async function sync(d: Device) {
  later(1_000);
  d.use();
  const r = await runFullSync();
  assert.equal(r.ok, true, `${d.name}: ${r.text}`);
}
export const titles = (d: Device) => [...d.db.library.keys()].map((id) => id.split('::')[0]).sort().join('');
/** Chapters finished in a title, and the pages of the half read ones. */
export const done = (d: Device, source: string) => [...d.db.progress.values()].filter((p) => p.sourceId === source && p.completed).length;
export const pageOf = (d: Device, source: string, n: number) => d.db.progress.get(`${source}::/m|/${source}/${n}`)?.position;
export const rowOf = (d: Device, source: string, n: number) => d.db.progress.get(`${source}::/m|/${source}/${n}`);

/** Both devices with A and 20 chapters read long ago, synced. */
export async function both() {
  const [one, two] = await world();
  await add(one, 'a', OLD);
  await read(one, 'a', 1, 20, OLD);
  await sync(one);
  await sync(two);
  assert.equal(titles(two), 'a');
  assert.equal(done(two, 'a'), 20);
  return [one, two] as const;
}
export const settle = async (...devices: Device[]) => {
  for (let i = 0; i < 2; i++) for (const d of devices) await sync(d);
};
