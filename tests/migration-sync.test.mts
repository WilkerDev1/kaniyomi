/**
 * Migrating titles on devices that sync: the real `applyMigration` and the real `runFullSync` (which runs
 * `reconcileSyncState`), on two devices with their own database and storage, against a server that
 * merges like `sync-server/src/db.rs`. Nothing read may be lost, whatever the order.
 *
 *   npx tsx tests/migration-sync.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import type { ChapterOrEpisode, LibraryEntry, MediaItem, ProgressEntry } from '../shared/types.ts';

/* ───────────── just enough browser to load the sync screen ───────────── */

type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const g = globalThis as Any;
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
(Module as Any)._extensions['.svg'] = (Module as Any)._extensions['.css'] = (m: Any) => void (m.exports = '');

/* ───────────── clock ───────────── */

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
let now = Date.UTC(2026, 11, 1);
let tick = performance.now();
/** Real time plus what `later` adds. Every reading moves it a little, so nothing happens at the same instant. */
const clock = () => {
  const t = performance.now();
  now += 1 + Math.floor(t - tick);
  tick = t;
  return now;
};
Date.now = clock;
const later = (ms: number) => void (now += ms);

/* ───────────── database (src-tauri/src/db.rs) ───────────── */

class Database {
  library = new Map<string, LibraryEntry>();
  progress = new Map<string, ProgressEntry>();
  /** Rows that cannot be read. */
  damaged = new Set<string>();
  key = (p: { mediaId: string; itemUrl: string }) => `${p.mediaId}|${p.itemUrl}`;
  upsert(out: ProgressEntry, force: boolean, keepCompleted: boolean) {
    const here = this.progress.get(this.key(out));
    if (here && !force && out.updatedAt < here.updatedAt) return;
    this.progress.set(this.key(out), { ...out, completed: out.completed || (keepCompleted && Boolean(here?.completed)) });
    const lib = this.library.get(out.mediaId);
    if (lib) lib.lastUpdatedAt = Math.max(lib.lastUpdatedAt, out.updatedAt);
  }
  rowOf(e: Any, updatedAt: number): ProgressEntry {
    const { mediaId, sourceId, type, mediaTitle, mediaUrl, thumbnailUrl, itemUrl, itemName, itemNumber, position, total, completed, headers } = e;
    return { mediaId, sourceId, type, mediaTitle, mediaUrl, thumbnailUrl, itemUrl, itemName, itemNumber, position, total, completed, updatedAt, headers };
  }
  api: Any = {
    getAppInfo: async () => ({ platform: 'linux', proxyBaseUrl: '' }),
    getSettings: async () => ({ suwayomiEnabled: false, animeBridgeEnabled: false, suwayomiUrl: '', animeBridgeUrl: '' }),
    listExtensions: async () => ['a', 'b', 'c'].map((id) => ({ id, name: id, type: 'manga', lang: 'es', version: '1', baseUrl: '', supportsLatest: true, enabled: true })),
    listExternalRepos: async () => [],
    listCategories: async () => [],
    createCategory: async (c: Any) => c,
    listDownloads: async () => [],
    getChaptersOrEpisodes: async () => {
      throw new Error('sin conexión');
    },
    getDetails: async () => null,
    getLibrary: async () => [...this.library.values()].map((e) => ({ ...e })),
    addToLibrary: async (item: MediaItem, category = 'Default', addedAt?: number) => {
      const at = Date.now();
      const old = this.library.get(item.id);
      const entry = { mediaId: item.id, sourceId: item.sourceId, type: item.type, url: item.url, title: item.title, category, addedAt: old?.addedAt ?? (addedAt && addedAt > 0 && addedAt <= at ? addedAt : at), lastUpdatedAt: at } as LibraryEntry;
      this.library.set(item.id, entry);
      return { ...entry };
    },
    setLibraryCategory: async (id: string, category: string) => Object.assign(this.library.get(id) as LibraryEntry, { category }),
    removeFromLibrary: async (id: string) => void this.library.delete(id),
    // Few rows per page, so every test crosses several.
    getProgressPage: async (after = 0) => {
      const all = [...this.progress.values()];
      const page = all.slice(after, after + 7);
      return {
        entries: page.filter((p) => !this.damaged.has(this.key(p))).map((p) => ({ ...p })),
        next: after + 7 < all.length ? after + 7 : null,
        unreadable: page.filter((p) => this.damaged.has(this.key(p))).map(({ mediaId }) => ({ mediaId, error: 'Database error: Invalid column type' })),
      };
    },
    getProgressForMedia: async (id: string) => [...this.progress.values()].filter((p) => p.mediaId === id).map((p) => ({ ...p })),
    saveProgress: async (e: Any) => {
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
    deleteProgressIfUnchanged: async (id: string, url: string, updatedAt: number) => {
      const k = `${id}|${url}`;
      return this.progress.get(k)?.updatedAt === updatedAt && this.progress.delete(k);
    },
  };
}

/* ───────────── server (sync-server/src/db.rs, last write wins) ───────────── */

type Row = { at: number; deleted: boolean; data: string };
const cloud = { library: new Map<string, Row>(), progress: new Map<string, Row>(), offline: false, pushes: 0, failAfterPush: false };
const put = (table: Map<string, Row>, id: string, at: number, data: string) => {
  const cur = table.get(id);
  if (!cur || at > cur.at || (at === cur.at && !cur.deleted)) table.set(id, { at, deleted: false, data });
};
const serverTime = () => now;
function answer(path: string, body: Any): Any {
  if (path.endsWith('/snapshot')) {
    const live = [...cloud.library].filter(([, r]) => !r.deleted);
    return {
      library: live.map(([, r]) => JSON.parse(r.data)),
      progress: [...cloud.progress.values()].map((r) => JSON.parse(r.data)),
      deletedMediaIds: [...cloud.library].filter(([, r]) => r.deleted).map(([mediaId, r]) => ({ mediaId, deletedAt: r.at })),
      externalRepos: [],
      serverTime: serverTime(),
    };
  }
  if (path.endsWith('/push')) {
    cloud.pushes++;
    for (const e of body.library ?? []) put(cloud.library, e.mediaId, e.lastUpdatedAt, JSON.stringify(e));
    for (const t of body.deletedMediaIds ?? []) {
      const cur = cloud.library.get(t.mediaId);
      if (!cur || (cur.deleted ? t.deletedAt > cur.at : t.deletedAt >= cur.at)) cloud.library.set(t.mediaId, { at: t.deletedAt, deleted: true, data: '' });
    }
    for (const p of body.progress ?? []) put(cloud.progress, `${p.mediaId}|${p.itemUrl}`, p.updatedAt, JSON.stringify(p));
    if (cloud.failAfterPush) throw new Error('se cortó la conexión');
    return {};
  }
  if (path.endsWith('/login')) return { token: 't', user: { id: 'u1', username: 'u1', displayName: 'u1', role: 'user' } };
  return {};
}
g.fetch = async (url: string, init: Any = {}) => {
  if (cloud.offline) throw new Error('offline');
  const out = answer(new URL(url).pathname, init.body ? JSON.parse(init.body) : undefined);
  return { ok: true, status: 200, statusText: 'OK', text: async () => JSON.stringify(out) };
};

/* ───────────── devices ───────────── */

class Device {
  db = new Database();
  storage = new Storage();
  constructor(readonly name: string) {}
  use() {
    g.localStorage = this.storage;
    g.kaniyomi = this.db.api;
    return this;
  }
}
new Device('load').use();
const M = await import('../src/lib/migration.ts');
const { api, rawApi } = await import('../src/lib/api.ts');
const { runFullSync } = await import('../src/views/settings/sync.tsx');
const Social = await import('../src/lib/socialClient.ts');
const S = await import('../src/lib/syncResolver.ts');
const signIn = () => Social.login('u1', 'x', 'https://sync.example');
const HISTORY_FLAGS = { ...M.DEFAULT_FLAGS };

const item = (source: string): MediaItem => ({ id: `${source}::/m`, sourceId: source, type: 'manga', url: '/m', title: 'Título' });
const chaptersOf = (source: string, n: number): ChapterOrEpisode[] =>
  Array.from({ length: n }, (_, i) => ({ id: `${source}::/m/${i + 1}`, sourceId: source, mediaUrl: '/m', url: `/${source}/${i + 1}`, name: `Capítulo ${i + 1}`, number: i + 1 }));
const CHAPTERS = 30;
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** When the first title was added and read: more than a year before anything else. */
let OLD = 0;

/** Two devices with an empty account. */
async function world() {
  OLD = Date.now();
  later(400 * DAY);
  cloud.library.clear();
  cloud.progress.clear();
  Object.assign(cloud, { offline: false, pushes: 0, failAfterPush: false });
  await signIn();
  return [new Device('uno'), new Device('dos')] as const;
}
async function add(d: Device, source: string, addedAt = Date.now()) {
  d.use();
  await rawApi().addToLibrary(item(source), 'Default', addedAt);
}
/** Reads in `source`, at a date. `page` leaves it half read. */
async function read(d: Device, source: string, from: number, to: number, at = Date.now(), page?: number) {
  d.use();
  for (let n = from; n <= to; n++) {
    const it = item(source);
    await rawApi().saveProgress({ mediaId: it.id, sourceId: source, type: 'manga', mediaTitle: it.title, mediaUrl: it.url, itemUrl: `/${source}/${n}`, itemName: `Capítulo ${n}`, itemNumber: n, position: page ?? 0, total: 20, completed: page === undefined, updatedAt: at + n } as Any);
  }
}
async function plan(d: Device, from: string, to: string, chapters = CHAPTERS) {
  d.use();
  const entry = (await api().getLibrary()).find((e) => e.mediaId === item(from).id);
  return M.planMigration(M.subjectFromMedia(item(from), entry), item(to), undefined, { chapters: chaptersOf(to, chapters) });
}
async function migrate(d: Device, from: string, to: string, mode: 'migrate' | 'copy' = 'migrate') {
  later(1_000);
  return M.applyMigration(await plan(d, from, to), HISTORY_FLAGS, mode);
}
async function sync(d: Device) {
  later(1_000);
  d.use();
  const r = await runFullSync();
  assert.equal(r.ok, true, `${d.name}: ${r.text}`);
}
const titles = (d: Device) => [...d.db.library.keys()].map((id) => id.split('::')[0]).sort().join('');
/** Chapters finished in a title, and the pages of the half read ones. */
const done = (d: Device, source: string) => [...d.db.progress.values()].filter((p) => p.sourceId === source && p.completed).length;
const pageOf = (d: Device, source: string, n: number) => d.db.progress.get(`${source}::/m|/${source}/${n}`)?.position;
const rowOf = (d: Device, source: string, n: number) => d.db.progress.get(`${source}::/m|/${source}/${n}`);

/** Both devices with A and 20 chapters read long ago, synced. */
async function both() {
  const [one, two] = await world();
  await add(one, 'a', OLD);
  await read(one, 'a', 1, 20, OLD);
  await sync(one);
  await sync(two);
  assert.equal(titles(two), 'a');
  assert.equal(done(two, 'a'), 20);
  return [one, two] as const;
}
const settle = async (...devices: Device[]) => {
  for (let i = 0; i < 2; i++) for (const d of devices) await sync(d);
};

/* ───────────── R2-1 ───────────── */

test('A→B, sync, B→A, sync: A and its 20 chapters are still there, with their dates, on both devices', async () => {
  const [one, two] = await both();
  await migrate(one, 'a', 'b');
  await sync(one);
  await sync(two);
  assert.equal(titles(two), 'b');
  assert.equal(done(two, 'b'), 20);
  await migrate(one, 'b', 'a');
  await settle(one, two);
  for (const d of [one, two]) {
    assert.equal(titles(d), 'a', d.name);
    assert.equal(done(d, 'a'), 20, d.name);
    assert.equal(done(d, 'b'), 0, d.name);
    assert.ok(Math.abs((rowOf(d, 'a', 7)?.updatedAt ?? 0) - (OLD + 7)) < 1_000, `${d.name}: Historial keeps the date`);
  }
  assert.equal(one.db.library.get('a::/m')?.addedAt, OLD, 'date added');
});

test('A→B→A without a sync in between: A keeps its chapters', async () => {
  const [one, two] = await both();
  await migrate(one, 'a', 'b');
  await migrate(one, 'b', 'a');
  await settle(one, two);
  for (const d of [one, two]) {
    assert.equal(titles(d), 'a', d.name);
    assert.equal(done(d, 'a'), 20, d.name);
  }
});

test('B removed from the library after A was added, then A→B: B stays', async () => {
  const [one, two] = await both();
  await add(one, 'b');
  await sync(one);
  later(HOUR);
  one.use();
  await api().removeFromLibrary('b::/m');
  await settle(one, two);
  await migrate(one, 'a', 'b');
  await settle(one, two);
  for (const d of [one, two]) {
    assert.equal(titles(d), 'b', d.name);
    assert.equal(done(d, 'b'), 20, d.name);
  }
});

test('the same with «Copiar» over a title another device had removed', async () => {
  const [one, two] = await both();
  await add(one, 'b', OLD);
  await settle(one, two);
  later(HOUR);
  two.use();
  await api().removeFromLibrary('b::/m');
  await sync(two);
  await migrate(one, 'a', 'b', 'copy');
  await settle(one, two);
  for (const d of [one, two]) assert.equal(titles(d), 'ab', d.name);
});

test('chapters marked as unread long ago in B do not empty it when A is migrated to it', async () => {
  const [one, two] = await both();
  await read(one, 'b', 1, 20, OLD);
  await sync(one);
  one.use();
  await api().deleteHistoryEntry('b::/m');
  await settle(one, two);
  await read(one, 'a', 21, 21, OLD, 9);
  await migrate(one, 'a', 'b');
  await settle(one, two);
  for (const d of [one, two]) {
    assert.equal(done(d, 'b'), 20, d.name);
    assert.equal(pageOf(d, 'b', 21), 9, d.name);
  }
});

test('rows that cannot be read are not taken as deleted, nor lose what the migration said of them', async () => {
  const [one, two] = await both();
  await read(one, 'b', 1, 20, OLD);
  await sync(one);
  one.use();
  await api().deleteHistoryEntry('b::/m');
  await settle(one, two);
  await migrate(one, 'a', 'b');
  // Two syncs while the database cannot give them.
  for (let n = 1; n <= 10; n++) one.db.damaged.add(`b::/m|/b/${n}`);
  await sync(one);
  await sync(two);
  await sync(one);
  assert.equal(done(one, 'b'), 20);
  one.db.damaged.clear();
  await settle(one, two);
  for (const d of [one, two]) {
    assert.equal(titles(d), 'b', d.name);
    assert.equal(done(d, 'b'), 20, d.name);
  }
  assert.equal(S.readPendingOps().length, 0, 'nothing is left waiting');
});

test('another device offline for days: what it read in A since then is never deleted', async () => {
  const [one, two] = await both();
  await read(one, 'a', 21, 21, now, 3);
  later(DAY);
  // Read there before the migration and not uploaded: further than what is about to be carried.
  await read(two, 'a', 21, 22, now);
  later(HOUR);
  await migrate(one, 'a', 'b');
  await sync(one);
  later(3 * DAY);
  await read(two, 'a', 23, 24, now);
  await settle(two, one);
  for (const d of [one, two]) {
    assert.equal(titles(d), 'b', d.name);
    assert.equal(done(d, 'b'), 20, d.name);
    assert.equal(pageOf(d, 'b', 21), 3, d.name);
    // They stay in Historial, under A, on both devices.
    assert.deepEqual([21, 22, 23, 24].map((n) => rowOf(d, 'a', n)?.completed), [true, true, true, true], d.name);
    assert.equal(rowOf(d, 'a', 5), undefined, d.name);
  }
});

test('another device was further in B: the migration does not set it back', async () => {
  const [one, two] = await both();
  await read(one, 'a', 21, 22, OLD, 5);
  await add(one, 'b');
  await settle(one, two);
  later(HOUR);
  await read(two, 'b', 21, 21, now); // finished
  await read(two, 'b', 22, 22, now, 15); // page 15
  await read(two, 'b', 23, 23, now);
  later(HOUR);
  await migrate(one, 'a', 'b');
  await sync(one);
  await settle(two, one);
  for (const d of [one, two]) {
    assert.equal(titles(d), 'b', d.name);
    assert.equal(rowOf(d, 'b', 21)?.completed, true, d.name);
    assert.equal(pageOf(d, 'b', 22), 15, d.name);
    assert.equal(done(d, 'b'), 22, d.name);
  }
});

test('marked as unread on another device after the migration: it stays unread', async () => {
  const [one, two] = await both();
  await add(two, 'b');
  await settle(two, one);
  await migrate(one, 'a', 'b');
  await sync(one);
  await sync(two);
  later(HOUR);
  two.use();
  await api().deleteHistoryEntry('b::/m', '/b/20');
  await settle(two, one);
  for (const d of [one, two]) {
    assert.equal(done(d, 'b'), 19, d.name);
    assert.equal(rowOf(d, 'b', 20), undefined, d.name);
  }
});

test('each device migrates the other way round while offline: one title is left, with everything', async () => {
  for (const order of ['uno', 'dos']) {
    const [one, two] = await both();
    await add(one, 'b', OLD);
    await settle(one, two);
    await migrate(one, 'a', 'b');
    later(HOUR);
    await migrate(two, 'b', 'a');
    // B had nothing read on the second device: its A was only confirmed, not carried.
    await settle(...(order === 'uno' ? [one, two] : [two, one]));
    for (const d of [one, two]) {
      const [kept] = titles(d);
      assert.ok(kept, `${d.name}: something is left`);
      assert.equal(new Set([...titles(one), ...titles(two)]).size, titles(one).length, 'both agree');
      const seen = new Set([...d.db.progress.values()].filter((p) => p.completed).map((p) => p.itemNumber));
      assert.equal(seen.size, 20, `${d.name}: nothing read is lost (${order} first)`);
      assert.equal(done(d, kept), 20, `${d.name}: it is in the title that stays (${order} first)`);
    }
  }
});

test('no session when migrating: signing in later keeps the title and what was read', async () => {
  const [one, two] = await both();
  await add(one, 'b');
  await sync(one);
  one.use();
  await read(one, 'b', 1, 20, OLD);
  await sync(one);
  await api().deleteHistoryEntry('b::/m');
  await api().removeFromLibrary('b::/m');
  await settle(one, two);
  later(HOUR);
  Social.logout();
  await migrate(one, 'a', 'b');
  later(DAY);
  await signIn();
  await settle(one, two);
  for (const d of [one, two]) {
    assert.equal(titles(d), 'b', d.name);
    assert.equal(done(d, 'b'), 20, d.name);
  }
});

test('no session, and a first sync with an account that had removed B', async () => {
  const [one, two] = await world();
  await add(two, 'b');
  await read(two, 'b', 1, 20, OLD);
  await sync(two);
  await api().deleteHistoryEntry('b::/m');
  await api().removeFromLibrary('b::/m');
  await sync(two);
  Social.logout();
  await add(one, 'a', OLD);
  await read(one, 'a', 1, 20, OLD);
  await migrate(one, 'a', 'b');
  await signIn();
  await settle(one, two);
  for (const d of [one, two]) {
    assert.equal(titles(d), 'b', d.name);
    assert.equal(done(d, 'b'), 20, d.name);
  }
});

test('the app closes at any point of the migration: the title is always in the library with its chapters', async () => {
  const steps = ['addToLibrary', 'carryProgress', 'removeFromLibrary', 'deleteProgressIfUnchanged'];
  for (const step of steps) {
    for (const when of ['before', 'after']) {
      const [one, two] = await both();
      // B was here before: removed, and its chapters marked as unread, everywhere.
      await add(one, 'b');
      await read(one, 'b', 1, 20, OLD);
      await sync(one);
      await api().deleteHistoryEntry('b::/m');
      await api().removeFromLibrary('b::/m');
      await settle(one, two);
      const p = await plan(one, 'a', 'b');
      later(1_000);
      const real = one.db.api[step];
      let calls = 0;
      // Closed: what the disk held at that call is all there is when it opens again.
      let disk: { library: LibraryEntry[]; progress: ProgressEntry[]; storage: Array<[string, string]> } | undefined;
      const save = () => (disk ??= structuredClone({ library: [...one.db.library.values()], progress: [...one.db.progress.values()], storage: [...one.storage.items] }));
      one.db.api[step] = async (...args: Any[]) => {
        const now = ++calls === (step === 'addToLibrary' || step === 'removeFromLibrary' ? 1 : 5);
        if (now && when === 'before') save();
        const out = await real(...args);
        if (now && when === 'after') save();
        return out;
      };
      await M.applyMigration(p, HISTORY_FLAGS, 'migrate');
      one.db.api[step] = real;
      assert.ok(disk, step);
      one.db.library = new Map(disk.library.map((e) => [e.mediaId, e]));
      one.db.progress = new Map(disk.progress.map((e) => [one.db.key(e), e]));
      one.storage.items = new Map(disk.storage);
      await settle(one, two);
      const kept = titles(one);
      assert.ok(kept.length >= 1, `${when} ${step}: something is left`);
      assert.equal(titles(two), kept, `${when} ${step}: both devices agree`);
      const best = Math.max(...[...kept].map((s) => done(one, s)));
      assert.equal(best, 20, `${when} ${step}: ${kept} has the 20 chapters`);
    }
  }
});

test('the upload is accepted but the answer never arrives: the next sync ends the same', async () => {
  const [one, two] = await both();
  await migrate(one, 'a', 'b');
  await sync(one);
  await migrate(one, 'b', 'a');
  cloud.failAfterPush = true;
  one.use();
  assert.equal((await runFullSync()).ok, false);
  cloud.failAfterPush = false;
  await settle(one, two);
  for (const d of [one, two]) {
    assert.equal(titles(d), 'a', d.name);
    assert.equal(done(d, 'a'), 20, d.name);
  }
});

test('migrated and then removed before syncing: it stays removed', async () => {
  const [one, two] = await both();
  await migrate(one, 'a', 'b');
  later(HOUR);
  one.use();
  await api().removeFromLibrary('b::/m');
  await add(one, 'c');
  await settle(one, two);
  for (const d of [one, two]) assert.equal(titles(d), 'c', d.name);
});

test('a clock two hours slow or fast on the device that migrates', async () => {
  for (const skew of [-2 * HOUR, 2 * HOUR]) {
    const [one, two] = await both();
    await migrate(one, 'a', 'b');
    await settle(one, two);
    // From here on this device lives in another hour; the server and the other device do not.
    later(5 * HOUR);
    Date.now = () => clock() + skew;
    await migrate(one, 'b', 'a');
    await sync(one);
    Date.now = clock;
    await sync(two);
    Date.now = () => clock() + skew;
    await sync(one);
    Date.now = clock;
    for (const d of [one, two]) {
      assert.equal(titles(d), 'a', `${d.name} ${skew / HOUR} h`);
      assert.equal(done(d, 'a'), 20, `${d.name} ${skew / HOUR} h`);
    }
  }
});

test('both copies of a title migrated one onto the other: the one left has everything', async () => {
  const [one, two] = await both();
  await add(one, 'b');
  await read(one, 'b', 25, 26, OLD);
  await sync(one);
  // Both plans are read before anything is written, as a batch could.
  const forth = await plan(one, 'a', 'b');
  const back = await plan(one, 'b', 'a');
  await M.applyMigration(forth, HISTORY_FLAGS, 'migrate');
  await M.applyMigration(back, HISTORY_FLAGS, 'migrate');
  await settle(one, two);
  for (const d of [one, two]) {
    assert.equal(titles(d), 'a', d.name);
    const seen = [...d.db.progress.values()].filter((p) => p.sourceId === 'a' && p.completed).map((p) => p.itemNumber);
    assert.ok([1, 20, 25, 26].every((n) => seen.includes(n)), `${d.name}: ${seen.join(',')}`);
  }
});

test('any order of migrating, reading and syncing on both devices: nothing read is lost, and both end the same', async () => {
  let seed = 7;
  const random = (n: number) => {
    seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
    return (seed >> 8) % n;
  };
  for (let run = 0; run < 80; run++) {
    const devices = await both();
    const read20 = new Set(range(1, 20));
    const log: string[] = [];
    for (let i = 0; i < 8; i++) {
      const d = devices[random(2)];
      const here = titles(d);
      const source = here[random(here.length)];
      const what = random(10);
      if (what < 4 && source) {
        const to = [...'abc'].filter((s) => s !== source)[random(2)];
        log.push(`${d.name} ${source}→${to}`);
        await migrate(d, source, to);
      } else if (what < 7) {
        log.push(`${d.name} syncs`);
        await sync(d);
      } else if (what < 9 && source) {
        const n = 21 + random(8);
        log.push(`${d.name} reads ${source}${n}`);
        await read(d, source, n, n);
        read20.add(n);
      } else later(DAY);
    }
    await settle(...devices, ...devices);
    const [one, two] = devices;
    const story = `${run}: ${log.join(', ')}`;
    assert.ok(titles(one), story);
    assert.equal(titles(one), titles(two), story);
    for (const d of devices) {
      const finished = [...d.db.progress.values()].filter((p) => p.completed);
      const anywhere = new Set(finished.map((p) => p.itemNumber));
      assert.deepEqual([...read20].filter((n) => !anywhere.has(n)), [], `${d.name}, ${story}`);
      const inLibrary = new Set(finished.filter((p) => d.db.library.has(p.mediaId)).map((p) => p.itemNumber));
      assert.deepEqual(range(1, 20).filter((n) => !inLibrary.has(n)), [], `${d.name} in the library, ${story}`);
    }
  }
});

/* ───────────── R2-9 ───────────── */

/** One device with `n` chapters read. */
async function bigTitle(n: number) {
  const [one] = await world();
  await add(one, 'a', OLD);
  await read(one, 'a', 1, n, OLD);
  return { one, chapters: n };
}

test('R2-9: 5 000 chapters are queued in under a second, in little space', async () => {
  const { one, chapters } = await bigTitle(5_000);
  const p = await plan(one, 'a', 'b', chapters);
  const t0 = performance.now();
  const outcome = await M.applyMigration(p, HISTORY_FLAGS, 'migrate');
  const ms = performance.now() - t0;
  assert.equal(outcome.carried, 5_000);
  assert.ok(ms < 1_000, `it took ${Math.round(ms)} ms`);
  const queue = one.storage.getItem('kaniyomi:sync.pendingOps') ?? '';
  assert.ok(queue.length < 5_000 * 60, `${queue.length} characters`);
  await sync(one);
  assert.equal(done(one, 'b'), 5_000);
  assert.equal(S.readPendingOps().length, 0);
  assert.equal([...cloud.progress.values()].filter((r) => JSON.parse(r.data).mediaId === 'b::/m').length, 5_000);
});

test('R2-9: with the storage full the migration says the queue only lasts until the app closes', async () => {
  const { one } = await bigTitle(30);
  const p = await plan(one, 'a', 'b');
  one.storage.quota = [...one.storage.items].reduce((n, [k, v]) => n + k.length + v.length, 0) + 10;
  const outcome = await M.applyMigration(p, HISTORY_FLAGS, 'migrate');
  assert.ok(outcome.warnings.some((w) => /sincroniza/i.test(w)), outcome.warnings.join(' | '));
  await sync(one);
  assert.equal(done(one, 'b'), 30);
});
