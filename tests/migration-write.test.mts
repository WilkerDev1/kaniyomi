/**
 * Write path of «Migrar»: what may be deleted from the old title, tracker links, stored settings
 * and the apply itself against the in-memory mock API.
 *
 *   npx tsx tests/migration-write.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChapterOrEpisode, MediaItem, ProgressEntry } from '../shared/types.ts';
import type { TrackerBinding } from '../packages/trackers/index.ts';

/* The modules read localStorage when they load: give them one first. */
const storage = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => storage.get(k) ?? null,
  setItem: (k: string, v: string) => void storage.set(k, String(v)),
  removeItem: (k: string) => void storage.delete(k),
  clear: () => storage.clear(),
};
storage.set(
  'kaniyomi:trackers.v1',
  JSON.stringify({ credentials: { anilist: { provider: 'anilist', accessToken: 't' } }, bindings: {}, autoSync: true }),
);

const M = await import('../src/lib/migration.ts');
const T = await import('../src/lib/trackerStore.ts');
const B = await import('../src/lib/bookmarks.ts');
const { rawApi } = await import('../src/lib/api.ts');
const { mapChapters } = await import('../src/lib/migrationMatch.ts');

const row = (o: Partial<ProgressEntry> = {}): ProgressEntry => ({
  mediaId: 'old::/m',
  sourceId: 'old',
  type: 'manga',
  mediaTitle: 'Título',
  mediaUrl: '/m',
  itemUrl: '/c/1',
  itemName: 'Capítulo 1',
  itemNumber: 1,
  position: 5,
  total: 20,
  completed: false,
  updatedAt: 1_000,
  ...o,
});

const binding = (o: Partial<TrackerBinding> = {}): TrackerBinding => ({ provider: 'anilist', remoteId: 123, type: 'manga', ...o });

/* ───────────── EC-1: only progress the new title stands for may leave the old one ───────────── */

test('carriesProgress: a refused write keeps the old row', () => {
  // Old chapter finished; SQLite kept the new title's newer, unfinished row instead.
  assert.equal(M.carriesProgress(row({ completed: true }), row({ completed: false, position: 19, updatedAt: 9e15 })), false);
  assert.equal(M.carriesProgress(row({ completed: true }), null), false);
  assert.equal(M.carriesProgress(row({ completed: true }), row({ completed: true, position: 0 })), true);
  // Unfinished: finished, or at least as far.
  assert.equal(M.carriesProgress(row({ position: 5 }), row({ position: 5 })), true);
  assert.equal(M.carriesProgress(row({ position: 5 }), row({ position: 9 })), true);
  assert.equal(M.carriesProgress(row({ position: 5 }), row({ position: 0, completed: true })), true);
  assert.equal(M.carriesProgress(row({ position: 5 }), row({ position: 2 })), false);
  assert.equal(M.carriesProgress(row({ position: 5 }), undefined), false);
});

/* ───────────── EC-21: corrupted storage ───────────── */

test('migration flags: bad shapes fall back, deleting downloads needs a literal true', () => {
  for (const bad of [null, 42, 'x', [], [true], { progress: 'yes' }]) {
    assert.deepEqual(M.parseMigrationFlags(bad), M.DEFAULT_FLAGS, JSON.stringify(bad));
  }
  for (const truthy of ['false', 'true', 1, {}, [1]]) {
    assert.equal(M.parseMigrationFlags({ deleteDownloads: truthy }).deleteDownloads, false, JSON.stringify(truthy));
  }
  assert.equal(M.parseMigrationFlags({ deleteDownloads: true }).deleteDownloads, true);
  assert.deepEqual(M.parseMigrationFlags({ progress: false, bookmarks: 0, category: null, trackers: false }), {
    ...M.DEFAULT_FLAGS,
    progress: false,
    trackers: false,
  });
});

test('search prefs: every field is checked on its own', () => {
  for (const bad of [null, 1, 'x', [], { order: null }, { order: 'a,b' }, { excluded: { a: 1 } }]) {
    const prefs = M.parseMigrationSearchPrefs(bad);
    assert.ok(Array.isArray(prefs.order) && Array.isArray(prefs.excluded), JSON.stringify(bad));
    // orderSources must not crash on it.
    assert.deepEqual(M.orderSources([], prefs), []);
  }
  const prefs = M.parseMigrationSearchPrefs({ scope: 'everything', onlyHits: 'true', order: ['a', 3, null, 'b', 'a'], excluded: ['c', {}], deep: true, hideUnmatched: 1 });
  assert.deepEqual(prefs, { ...M.DEFAULT_SEARCH_PREFS, order: ['a', 'b'], excluded: ['c'], deep: true });
  assert.equal(M.parseMigrationSearchPrefs({ scope: 'pinned' }).scope, 'pinned');
});

test('tracker state: bad shapes never break bindingsFor and the like', () => {
  const shapes = [
    'not json',
    'null',
    '[]',
    '{"bindings":null}',
    '{"bindings":[]}',
    '{"bindings":{"a":null,"b":"x","c":[null,1,{"provider":"kitsu","remoteId":1,"type":"manga"},{"provider":"mal","remoteId":"9","type":"manga"}]}}',
    '{"credentials":null,"viewers":[],"autoSync":"no","malClientId":7}',
    '{"credentials":{"anilist":"token","mal":{"accessToken":5}}}',
  ];
  for (const raw of shapes) {
    const s = T.parseTrackerState(raw);
    assert.deepEqual(s.bindings, {}, raw);
    assert.deepEqual(s.credentials, {}, raw);
    assert.equal(typeof s.autoSync, 'boolean', raw);
    assert.equal(typeof s.malClientId, 'string', raw);
    assert.equal(typeof s.anilistClientId, 'string', raw);
  }
  const ok = T.parseTrackerState(
    JSON.stringify({
      bindings: { a: [{ provider: 'mal', remoteId: 9, type: 'anime', lastProgress: '3', status: 'WATCHING', score: 7 }] },
      credentials: { mal: { provider: 'mal', accessToken: 'tok' } },
      autoSync: false,
    }),
  );
  assert.deepEqual(ok.bindings, { a: [{ provider: 'mal', remoteId: 9, type: 'anime', score: 7 }] });
  assert.equal(ok.credentials.mal?.accessToken, 'tok');
  assert.equal(ok.autoSync, false);
});

test('bookmarks: only lists of URLs survive', () => {
  assert.deepEqual(B.parseBookmarks('{"a":["/1",2,null,"/1",""],"b":"x","c":[],"d":null}'), { a: ['/1'] });
  for (const raw of ['[]', 'null', '"x"', '{', null]) assert.deepEqual(B.parseBookmarks(raw), {}, String(raw));
});

/* ───────────── Trackers: EC-4, EC-16, EC-17 ───────────── */

/** Replaces every binding of the live state (the store has no bulk setter; this is test-only). */
const setBindings = (bindings: Record<string, TrackerBinding[]>) => {
  const live = T.getTrackerState().bindings;
  for (const id of Object.keys(live)) delete live[id];
  Object.assign(live, structuredClone(bindings));
};

test('EC-4: removing the old links spares one changed meanwhile', () => {
  setBindings({ old: [binding({ remoteId: 123 }), binding({ provider: 'mal', remoteId: 7 })] });
  const copied = T.copyTrackerBindings('old', 'new');
  assert.deepEqual(
    copied.map((b) => [b.provider, b.remoteId]),
    [
      ['anilist', 123],
      ['mal', 7],
    ],
  );
  // The old title is linked to another AniList entry before the cleanup runs.
  setBindings({ old: [binding({ remoteId: 456 }), binding({ provider: 'mal', remoteId: 7 })], new: T.bindingsFor('new') });
  T.removeTrackerBindings('old', copied);
  assert.deepEqual(
    T.bindingsFor('old').map((b) => [b.provider, b.remoteId]),
    [['anilist', 456]],
  );
});

test('EC-16: the same entry on both titles keeps the furthest progress', () => {
  setBindings({ old: [binding({ lastProgress: 10, status: 'PAUSED' })], new: [binding({ lastProgress: 50, status: 'CURRENT', localMediaId: 'new' })] });
  const copied = T.copyTrackerBindings('old', 'new');
  assert.equal(copied.length, 1);
  const [kept] = T.bindingsFor('new');
  assert.equal(kept.lastProgress, 50);
  assert.equal(kept.status, 'CURRENT');
  assert.equal(kept.localMediaId, 'new');
  // The other way round, the old one is ahead: its progress is taken.
  setBindings({ old: [binding({ lastProgress: 80, status: 'COMPLETED' })], new: [binding({ lastProgress: 50, localMediaId: 'new' })] });
  T.copyTrackerBindings('old', 'new');
  assert.equal(T.bindingsFor('new')[0].lastProgress, 80);
  assert.equal(T.bindingsFor('new')[0].status, 'COMPLETED');
  // Another entry on the new title: nothing copied, nothing to remove.
  setBindings({ old: [binding({ remoteId: 1 })], new: [binding({ remoteId: 2 })] });
  assert.deepEqual(T.copyTrackerBindings('old', 'new'), []);
  assert.equal(T.bindingsFor('new')[0].remoteId, 2);
});

test('EC-17: an answer arriving after the link was removed does not bring it back', async () => {
  const client = T.trackerClient('anilist');
  const original = { getEntry: client.getEntry, updateProgress: client.updateProgress };
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const item = { remoteId: 123, provider: 'anilist', type: 'manga', title: 'X', progress: 3, status: 'CURRENT' } as never;
  client.getEntry = (async () => {
    await gate;
    return item;
  }) as typeof client.getEntry;
  client.updateProgress = (async () => ({ ...(item as object), progress: 12 })) as typeof client.updateProgress;
  try {
    setBindings({ old: [binding({ lastProgress: 1 })] });
    const refreshing = T.refreshBinding('old', 'anilist');
    const syncing = T.syncMediaProgress('old', 12);
    // The migration removes the link while both calls wait for the network.
    T.removeTrackerBindings('old', [binding()]);
    release();
    await refreshing;
    await syncing;
    assert.deepEqual(T.bindingsFor('old'), []);

    // Still linked: the answer is saved as before.
    setBindings({ old: [binding({ lastProgress: 1 })] });
    await T.refreshBinding('old', 'anilist');
    assert.equal(T.bindingsFor('old')[0].lastProgress, 3);
    // Linked to another entry meanwhile: that link is not overwritten.
    let release2!: () => void;
    const gate2 = new Promise<void>((r) => (release2 = r));
    client.getEntry = (async () => {
      await gate2;
      return item;
    }) as typeof client.getEntry;
    const stale = T.refreshBinding('old', 'anilist');
    setBindings({ old: [binding({ remoteId: 999 })] });
    release2();
    await stale;
    assert.deepEqual(T.bindingsFor('old').map((b) => [b.remoteId, b.lastProgress]), [[999, undefined]]);
  } finally {
    Object.assign(client, original);
  }
});

/* ───────────── Apply, against the mock API ───────────── */

const chapter = (n: number): ChapterOrEpisode =>
  ({ id: `new::/c/${n}`, sourceId: 'new', mediaUrl: '/m', url: `/new/c/${n}`, name: `Capítulo ${n}`, number: n }) as ChapterOrEpisode;

async function setup(progress: ProgressEntry[], target: MediaItem) {
  const api = rawApi();
  // The mock keeps its state between tests: each one starts with only its own old progress.
  await api.deleteHistoryEntry('old::/m');
  for (const p of progress) await api.saveProgress(p);
  const saved = await api.getProgressForMedia('old::/m');
  const subject = M.subjectFromMedia({ id: 'old::/m', sourceId: 'old', type: 'manga', url: '/m', title: 'Título' });
  const chapters = [1, 2, 3].map(chapter);
  const plan: Parameters<typeof M.applyMigration>[0] = {
    subject,
    target,
    chapters,
    progress: saved,
    mapping: mapChapters(saved, chapters),
    bookmarkMap: new Map(),
    has: { bookmarks: 0, trackers: 0, downloads: 0, library: false },
    plannedAt: Date.now(),
    downloadIds: [],
  };
  return { api, plan };
}

test('apply: a write the database refuses keeps the old row (EC-1, EC-3)', async () => {
  const target: MediaItem = { id: 'new::/m', sourceId: 'new', type: 'manga', url: '/m', title: 'Título' };
  const { api, plan } = await setup([row({ itemUrl: '/c/1', completed: true, position: 0 }), row({ itemUrl: '/c/2', itemNumber: 2, itemName: 'Capítulo 2', position: 7 })], target);
  // Read in the new title after the plan: page 50 of chapter 2, chapter 1 just opened.
  await new Promise((r) => setTimeout(r, 5));
  const reading = { ...row(), mediaId: target.id, sourceId: 'new' };
  await api.saveProgress({ ...reading, itemUrl: '/new/c/1', itemNumber: 1, position: 1, completed: false });
  await api.saveProgress({ ...reading, itemUrl: '/new/c/2', itemNumber: 2, position: 50, completed: false });

  const outcome = await M.applyMigration(plan, M.DEFAULT_FLAGS, 'migrate');
  assert.equal(outcome.written, 0);
  assert.equal(outcome.oldRemoved, true);
  const mine = new Map((await api.getProgressForMedia(target.id)).map((p) => [p.itemUrl, p]));
  assert.equal(mine.get('/new/c/2')?.position, 50);
  assert.equal(mine.get('/new/c/1')?.completed, false);
  // Chapter 2 is further in the new title: carried. Chapter 1's finished mark is not: it stays.
  assert.deepEqual((await api.getProgressForMedia('old::/m')).map((p) => p.itemUrl), ['/c/1']);
  assert.doesNotMatch(M.describeOutcome(outcome, 'Nueva'), /con progreso/);
});

test('apply: the same pair tapped twice runs once (P-2)', async () => {
  const target: MediaItem = { id: 'new::/p2', sourceId: 'new', type: 'manga', url: '/p2', title: 'Título' };
  const { api, plan } = await setup([row({ itemUrl: '/c/3', itemNumber: 3, itemName: 'Capítulo 3', position: 4, updatedAt: 2_000 })], target);
  const first = M.applyMigration(plan, M.DEFAULT_FLAGS, 'copy');
  const second = M.applyMigration(plan, M.DEFAULT_FLAGS, 'copy');
  assert.equal(first, second);
  const outcome = await first;
  assert.equal(outcome.written, 1);
  assert.equal(outcome.oldRemoved, false);
  assert.match(M.describeOutcome(outcome, 'Nueva'), /copiado a Nueva con 1 capítulo con progreso/);
  // Once done, a new request runs again.
  assert.notEqual(M.applyMigration(plan, M.DEFAULT_FLAGS, 'copy'), first);
  await api.getLibrary();
});

test('apply: an old title that cannot leave the library is not stripped (EC-20)', async () => {
  const target: MediaItem = { id: 'new::/e20', sourceId: 'new', type: 'manga', url: '/e20', title: 'Nuevo' };
  const { api, plan } = await setup([row({ itemUrl: '/c/1', completed: true, updatedAt: 3_000 })], target);
  await api.addToLibrary({ id: 'old::/m', sourceId: 'old', type: 'manga', url: '/m', title: 'Título' });
  const remove = api.removeFromLibrary;
  api.removeFromLibrary = async () => {
    throw new Error('disco lleno');
  };
  try {
    const outcome = await M.applyMigration(plan, M.DEFAULT_FLAGS, 'migrate');
    assert.equal(outcome.oldRemoved, false);
    assert.ok(outcome.warnings.some((w) => w.includes('disco lleno')));
    // Its progress was not deleted: it is now a copy.
    assert.equal((await api.getProgressForMedia('old::/m')).filter((p) => p.itemUrl === '/c/1').length, 1);
    assert.match(M.describeOutcome(outcome, 'Nueva'), /el título anterior no se quitó/);
  } finally {
    api.removeFromLibrary = remove;
    await api.removeFromLibrary('old::/m');
  }
});

test('mock addToLibrary: no future date, details kept (mirrors Rust)', async () => {
  const api = rawApi();
  const item: MediaItem = { id: 's::/z', sourceId: 's', type: 'manga', url: '/z', title: 'Z', author: 'Autora', thumbnailUrl: 'https://img/z' };
  const future = await api.addToLibrary(item, undefined, Date.now() + 86_400_000);
  assert.ok(future.addedAt <= Date.now());
  const again = await api.addToLibrary({ ...item, author: '', thumbnailUrl: undefined });
  assert.equal(again.author, 'Autora');
  assert.equal(again.thumbnailUrl, 'https://img/z');
  assert.equal(again.addedAt, future.addedAt);
});

/* ───────────── R1: history dates, known chapters, deadlines, wording ───────────── */

test('apply: carried rows keep when they were read (History)', async () => {
  const target: MediaItem = { id: 'new::/h', sourceId: 'new', type: 'manga', url: '/h', title: 'Título' };
  const { api, plan: base } = await setup([row({ itemUrl: '/c/3', itemNumber: 3, itemName: 'Capítulo 3', completed: true, position: 0 })], target);
  // The mock dates every save «now»: give the old row the date it was really read.
  const progress = base.progress.map((p) => ({ ...p, updatedAt: 5_000 }));
  const plan = { ...base, progress, mapping: mapChapters(progress, base.chapters) };
  const outcome = await M.applyMigration(plan, M.DEFAULT_FLAGS, 'copy');
  assert.equal(outcome.written, 3);
  const mine = new Map((await api.getProgressForMedia(target.id)).map((p) => [p.itemUrl, p.updatedAt]));
  assert.equal(mine.get('/new/c/3'), 5_000);
  // Inferred chapters go just before it, so the one read stays the latest of the title.
  assert.equal(mine.get('/new/c/1'), 4_999);
  assert.equal(mine.get('/new/c/2'), 4_999);
});

test('plan: chapters a screen already has are not read again', async () => {
  const api = rawApi();
  const read = api.getChaptersOrEpisodes;
  let asked = 0;
  api.getChaptersOrEpisodes = async (...args) => {
    asked++;
    return read.apply(api, args);
  };
  try {
    const subject = M.subjectFromMedia({ id: 'old::/k', sourceId: 'old', type: 'manga', url: '/k', title: 'Título' });
    const result: MediaItem = { id: 'new::/k', sourceId: 'new', type: 'manga', url: '/k', title: 'Título' };
    const known = [1, 2].map(chapter);
    const plan = await M.planMigration(subject, result, undefined, { chapters: known });
    assert.equal(asked, 0);
    assert.deepEqual(plan.chapters, known);
  } finally {
    api.getChaptersOrEpisodes = read;
  }
});

test('plan: a read that never answers ends in an error, and Cancelar ends it at once (B2)', async () => {
  const api = rawApi();
  const progress = api.getProgressForMedia;
  api.getProgressForMedia = () => new Promise<ProgressEntry[]>(() => undefined);
  try {
    const subject = M.subjectFromMedia({ id: 'old::/t', sourceId: 'old', type: 'manga', url: '/t', title: 'Título' });
    const result: MediaItem = { id: 'new::/t', sourceId: 'new', type: 'manga', url: '/t', title: 'Título' };
    const started = Date.now();
    await assert.rejects(M.planMigration(subject, result, undefined, { chapters: [chapter(1)], timeoutMs: 60 }), /tardó demasiado/);
    assert.ok(Date.now() - started < 2_000);
    const ctrl = new AbortController();
    const pending = M.planMigration(subject, result, ctrl.signal, { chapters: [chapter(1)] });
    ctrl.abort();
    await assert.rejects(pending, /Cancelado/);
  } finally {
    api.getProgressForMedia = progress;
  }
});

test('describeOutcome: one episode is «1 episodio»; warnings are flagged (B5)', () => {
  const target: MediaItem = { id: 'new::/a', sourceId: 'new', type: 'anime', url: '/a', title: 'Frieren' };
  const outcome = { target, mode: 'migrate' as const, written: 1, carried: 1, matched: 1, inferred: 0, unmatched: 0, bookmarks: 0, trackers: 0, oldRemoved: true, warnings: [] };
  assert.match(M.describeOutcome(outcome, 'Nueva'), /con 1 episodio con progreso$/);
  assert.match(M.describeOutcome({ ...outcome, written: 2 }, 'Nueva'), /con 2 episodios con progreso$/);
  assert.match(M.describeOutcome({ ...outcome, target: { ...target, type: 'manga' } }, 'Nueva'), /con 1 capítulo con progreso$/);
  assert.equal(M.hasWarnings(outcome), false);
  assert.equal(M.hasWarnings({ ...outcome, oldRemoved: false }), true);
  assert.equal(M.hasWarnings({ ...outcome, mode: 'copy', oldRemoved: false }), false);
  assert.equal(M.hasWarnings({ ...outcome, warnings: ['Los trackers no se copiaron: x'] }), true);
});
