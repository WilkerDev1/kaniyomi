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
  const { updatedAt: _now, ...opened } = row();
  const reading = { ...opened, mediaId: target.id, sourceId: 'new' };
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
  assert.doesNotMatch(M.describeOutcome(outcome, 'Nueva'), /el progreso de/);
  assert.deepEqual(outcome.warnings, ['1 capítulo con progreso ya tenía otro progreso en el nuevo título. El anterior solo queda en el Historial']);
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
  assert.match(M.describeOutcome(outcome, 'Nueva'), /copiado a Nueva con el progreso de 1 capítulo$/);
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
    assert.deepEqual(outcome.warnings.filter((w) => w.includes('sigue en tu biblioteca')).length, 1);
    assert.ok(!outcome.warnings.some((w) => w.includes('disco lleno')), 'why goes to the logs');
    assert.equal(M.isKept(outcome), true);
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
  const read = api.getProgressForMedia;
  api.getProgressForMedia = async (id) => (id === base.subject.mediaId ? progress : read.call(api, id));
  const outcome = await M.applyMigration(plan, M.DEFAULT_FLAGS, 'copy').finally(() => void (api.getProgressForMedia = read));
  assert.equal(outcome.written, 3);
  const mine = new Map((await api.getProgressForMedia(target.id)).map((p) => [p.itemUrl, p.updatedAt]));
  assert.equal(mine.get('/new/c/3'), 5_000);
  // Inferred chapters go just before it, so the one read stays the latest of the title.
  assert.equal(mine.get('/new/c/1'), 4_999);
  assert.equal(mine.get('/new/c/2'), 4_999);
});

test('apply: what was marked as unread while the dialog was open does not come back (Codex)', async () => {
  const target: MediaItem = { id: 'new::/u', sourceId: 'new', type: 'manga', url: '/u', title: 'Título' };
  const read = (n: number) => row({ itemUrl: `/c/${n}`, itemNumber: n, itemName: `Capítulo ${n}`, completed: true, position: 0 });
  const { api, plan } = await setup([read(1), read(3)], target);
  assert.equal(plan.mapping.moves.length, 3);
  await api.deleteHistoryEntry(plan.subject.mediaId, '/c/3');
  await M.applyMigration(plan, M.DEFAULT_FLAGS, 'copy');
  assert.deepEqual((await api.getProgressForMedia(target.id)).map((p) => p.itemUrl), ['/new/c/1'], 'neither chapter 3 nor what it implied');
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

test('plan: the list of the old source is asked for when only it can tell what a number means (Codex)', async () => {
  const api = rawApi();
  const { getChaptersOrEpisodes: read, getProgressForMedia: progress } = api;
  const oldList = [1, 2].flatMap((v) => [1, 2, 3, 4, 5, 6, 7, 8].map((n) => ({ ...chapter(n), url: `/old/${v}/${n}`, name: `Tomo ${v} Capítulo ${n}` })));
  const saved = (volume: number, n: number) => [row({ mediaId: 'old::/v', itemUrl: `/old/${volume}/${n}`, itemName: `Tomo ${volume} Capítulo ${n}`, itemNumber: n, completed: true })];
  const subject = M.subjectFromMedia({ id: 'old::/v', sourceId: 'old', type: 'manga', url: '/v', title: 'Título' });
  const result: MediaItem = { id: 'new::/v', sourceId: 'new', type: 'manga', url: '/v', title: 'Título' };
  const known = range(1, 16).map(chapter);
  let asked = 0;
  let gone = false;
  api.getChaptersOrEpisodes = async () => {
    asked++;
    if (gone) throw new Error('ya no existe');
    return oldList;
  };
  const planned = async (rows: ProgressEntry[]) => {
    asked = 0;
    api.getProgressForMedia = async () => rows;
    const { mapping } = await M.planMigration(subject, result, undefined, { chapters: known });
    return [asked, mapping.matched, mapping.moves.length];
  };
  try {
    assert.deepEqual(await planned(saved(2, 3)), [1, 0, 0], 'it is not chapter 3 of the work, so it stays where it is');
    assert.deepEqual(await planned(saved(1, 3)), [0, 1, 3], 'there is no doubt in the first volume');
    assert.deepEqual(await planned([row({ itemName: 'Capítulo 3', itemNumber: 3, completed: true })]), [0, 1, 3]);
    gone = true;
    assert.deepEqual(await planned(saved(2, 12)), [1, 1, 12], 'without it, numbers that go on, as most sources do');
  } finally {
    Object.assign(api, { getChaptersOrEpisodes: read, getProgressForMedia: progress });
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
  const outcome = { target, mode: 'migrate' as const, written: 1, writtenChapters: 1, carried: 1, matched: 1, inferred: 0, unmatched: 0, leftBehind: 0, bookmarks: 0, trackers: 0, oldRemoved: true, warnings: [] };
  assert.match(M.describeOutcome(outcome, 'Nueva'), /con el progreso de 1 episodio$/);
  assert.match(M.describeOutcome({ ...outcome, writtenChapters: 2 }, 'Nueva'), /con el progreso de 2 episodios$/);
  assert.match(M.describeOutcome({ ...outcome, target: { ...target, type: 'manga' } }, 'Nueva'), /con el progreso de 1 capítulo$/);
  assert.match(M.describeOutcome({ ...outcome, bookmarks: 2, trackers: 1 }, 'Nueva'), /con el progreso de 1 episodio, el seguimiento y 2 marcadores$/);
  assert.equal(M.hasWarnings(outcome), false);
  assert.equal(M.hasWarnings({ ...outcome, oldRemoved: false }), true);
  assert.equal(M.hasWarnings({ ...outcome, mode: 'copy', oldRemoved: false }), false);
  assert.equal(M.hasWarnings({ ...outcome, warnings: ['El seguimiento no se copió: x'] }), true);
});

/* ───────────── R2: coverage — a migration never loses what was read in silence ───────────── */

type Ext = Parameters<typeof M.findMatch>[1][number];
interface FakeTitle {
  title: string;
  chapters: number[];
}

/**
 * Runs `job` with fake sources: every search of a source answers all its titles. `asked` counts the
 * requests as `search:<source>` and `chapters:<source>`.
 */
async function withSources(sources: Record<string, FakeTitle[]>, job: (list: Ext[], asked: string[]) => Promise<void>) {
  const api = rawApi();
  const { search, getChaptersOrEpisodes } = api;
  const asked: string[] = [];
  api.search = async (id) => {
    asked.push(`search:${id}`);
    return { items: sources[id].map((t, i): MediaItem => ({ id: `${id}::/${i}`, sourceId: id, type: 'manga', url: `/${i}`, title: t.title })), hasNextPage: false };
  };
  api.getChaptersOrEpisodes = async (id, url) => {
    asked.push(`chapters:${id}`);
    return sources[id][Number(url.slice(1))].chapters.map((n) => ({ ...chapter(n), sourceId: id, mediaUrl: url, id: `${id}::${url}/${n}`, url: `${url}/${n}` }));
  };
  try {
    await job(
      Object.keys(sources).map((id) => ({ id, name: id, type: 'manga', lang: 'es', version: '1', baseUrl: `https://${id}.example`, supportsLatest: true, isBuiltIn: false }) as Ext),
      asked,
    );
  } finally {
    Object.assign(api, { search, getChaptersOrEpisodes });
  }
}

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);
const OPTS = { deep: false, preferMoreChapters: false };

/** A title with chapters 1…`read` finished and, with `partial`, the next one half read. */
async function reader(title: string, read: number, partial = false) {
  const api = rawApi();
  const mediaId = `old::/${title}`;
  await api.deleteHistoryEntry(mediaId);
  for (const n of range(1, read + Number(partial))) {
    await api.saveProgress(row({ mediaId, mediaTitle: title, itemUrl: `/old/${n}`, itemNumber: n, itemName: `Capítulo ${n}`, completed: n <= read }));
  }
  return M.subjectFromMedia({ id: mediaId, sourceId: 'old', type: 'manga', url: `/${title}`, title });
}

test('B1: a first source with only the last chapters loses to a later one that has what was read', async () => {
  const subject = await reader('Dandadan', 12, true);
  await withSources({ b1a: [{ title: 'Dandadan', chapters: range(188, 194) }], b1b: [{ title: 'Dandadan', chapters: range(1, 190) }], b1c: [{ title: 'Dandadan', chapters: range(1, 194) }] }, async (list, asked) => {
    const match = await M.findMatch(subject, list, OPTS);
    assert.equal(match?.source.id, 'b1b');
    assert.deepEqual(match?.coverage, { covered: 13, total: 13 });
    // It stops at the first good one.
    assert.deepEqual(asked, ['search:b1a', 'chapters:b1a', 'search:b1b', 'chapters:b1b']);
  });
});

test('B2: a doujinshi on the first source loses to the exact title on a later one', async () => {
  const title = 'Sono Bisque Doll wa Koi wo Suru';
  const subject = await reader(title, 20);
  await withSources({ b2a: [{ title: `${title} - Pocky Game (Doujinshi)`, chapters: [1] }], b2b: [{ title, chapters: range(1, 115) }] }, async (list, asked) => {
    const match = await M.findMatch(subject, list, OPTS);
    assert.equal(match?.source.id, 'b2b');
    assert.equal(match?.score, 1);
    assert.equal(M.missingOf(match!.coverage), 0);
    // The doubtful title was not even read.
    assert.ok(!asked.includes('chapters:b2a'));
  });
  // Exact title but without the chapters, and the doujinshi first: still the exact one.
  await withSources({ b2c: [{ title: `${title} (Doujinshi)`, chapters: range(1, 20) }], b2d: [{ title, chapters: [114, 115] }] }, async (list) => {
    assert.equal((await M.findMatch(subject, list, OPTS))?.source.id, 'b2d');
  });
  // Nothing better anywhere: the doubtful one is offered, below confident.
  await withSources({ b2e: [], b2f: [{ title: `${title} (Doujinshi)`, chapters: [1] }] }, async (list) => {
    const match = await M.findMatch(subject, list, OPTS);
    assert.equal(match?.source.id, 'b2f');
    assert.ok(match!.score < M.CONFIDENT_MATCH);
  });
  // «Elegir la fuente con más capítulos» does not take another work for having more either.
  await withSources({ b2g: [{ title: `${title} (Doujinshi)`, chapters: range(1, 300) }], b2h: [{ title, chapters: range(1, 115) }] }, async (list) => {
    assert.equal((await M.findMatch(subject, list, { ...OPTS, preferMoreChapters: true }))?.source.id, 'b2h');
  });
});

test('R2-3: another work is never taken by itself, and the exact title wins from a later source', async () => {
  for (const [title, other] of [
    ['Dragon Ball', 'Dragon Ball Z'],
    ['Hunter x Hunter (1999)', 'Hunter x Hunter (2011)'],
    ['Black Clover', 'Black Lover'],
  ]) {
    const subject = await reader(title, 5);
    await withSources({ r3a: [{ title: other, chapters: range(1, 20) }], r3b: [{ title, chapters: range(1, 10) }] }, async (list) => {
      assert.equal((await M.findMatch(subject, list, OPTS))?.source.id, 'r3b', title);
      // Alone: offered, but to review.
      const match = await M.findMatch(subject, [list[0]], OPTS);
      assert.equal(match?.source.id, 'r3a', title);
      assert.equal(M.isIncluded({ subject, match }, false), false, title);
      assert.equal(M.reviewReason({ subject, match }, false), 'El título no coincide del todo');
    });
  }
  // Spelled another way first, exact later.
  const subject = await reader('Sono Bisque Doll wa Koi wo Suru', 5);
  await withSources({ r3c: [{ title: 'Sono Bisque Doll wa Koi o Suru', chapters: range(1, 20) }], r3d: [{ title: subject.title, chapters: range(1, 10) }] }, async (list) => {
    assert.equal((await M.findMatch(subject, list, OPTS))?.source.id, 'r3d');
    const match = await M.findMatch(subject, [list[0]], OPTS);
    assert.equal(M.isIncluded({ subject, match }, true), true);
  });
});

test('R2-1: another title of the same batch is not a destination', async () => {
  const subject = await reader('Dandadan', 5);
  await withSources({ x1: [{ title: 'Dandadan', chapters: range(1, 10) }], x2: [{ title: 'Dandadan', chapters: range(1, 10) }] }, async (list) => {
    assert.equal((await M.findMatch(subject, list, { ...OPTS, exclude: new Set(['x1::/0']) }))?.source.id, 'x2');
    assert.equal(await M.findMatch(subject, list, { ...OPTS, exclude: new Set(['x1::/0', 'x2::/0']) }), null);
    assert.equal((await M.findMatch(subject, list, OPTS))?.source.id, 'x1');
  });
});

test('no source has what was read: the best one is offered, short of coverage', async () => {
  const subject = await reader('Dandadan', 12, true);
  await withSources({ n1: [{ title: 'Dandadan', chapters: range(188, 194) }], n2: [{ title: 'Dandadan', chapters: [1, 2, 3, 192] }], n3: [{ title: 'Dandadan', chapters: [1, 2, 3] }] }, async (list) => {
    const match = await M.findMatch(subject, list, OPTS);
    assert.equal(match?.source.id, 'n2');
    assert.deepEqual(match?.coverage, { covered: 3, total: 13 });
    // This is what sends the row to review and leaves it out of «Migrar N».
    assert.equal(M.reviewReason({ subject, match }, true), '3 de 13 capítulos con progreso están aquí');
    assert.equal(M.reviewReason({ subject, match }, false), null);
    assert.equal(M.isIncluded({ subject, match }, true), false);
    assert.equal(M.isIncluded({ subject, match, accepted: true }, true), true);
    assert.equal(M.isIncluded({ subject, match: null, accepted: true }, true), false);
  });
});

test('reviewReason: titles under review, and clean ones', async () => {
  const subject = await reader('Dandadan', 2);
  await withSources({ i1: [{ title: 'Dandadan (Doujinshi)', chapters: [1, 2] }], i2: [{ title: 'Dandadan', chapters: [1, 2, 3] }] }, async ([doubtful, exact]) => {
    assert.equal(M.reviewReason({ subject, match: await M.findMatch(subject, [doubtful], OPTS) }, true), 'El título no coincide del todo');
    assert.equal(M.reviewReason({ subject, match: await M.findMatch(subject, [exact], OPTS) }, true), null);
    assert.equal(M.reviewReason({ subject, match: null }, true), null);
  });
});

test('a title with no progress takes the first source: nothing to cover', async () => {
  const subject = await reader('Dandadan', 0);
  await withSources({ p1: [{ title: 'Dandadan', chapters: range(188, 194) }], p2: [{ title: 'Dandadan', chapters: range(1, 194) }] }, async (list, asked) => {
    const match = await M.findMatch(subject, list, OPTS);
    assert.equal(match?.source.id, 'p1');
    assert.deepEqual(match?.coverage, { covered: 0, total: 0 });
    assert.deepEqual(asked, ['search:p1', 'chapters:p1']);
    assert.equal(M.reviewReason({ subject, match }, true), null);
  });
});

test('B3: no source answers: an error, never «no alternative»', async () => {
  const subject = await reader('Dandadan', 1);
  const api = rawApi();
  await withSources({ o1: [{ title: 'Dandadan', chapters: [1] }], o2: [], o3: [] }, async (list) => {
    const answer = api.search;
    const failing = (...ids: string[]) => {
      api.search = async (id, ...rest) => {
        if (ids.includes(id)) throw new Error('fetch bridge returned HTTP 502');
        return answer(id, ...rest);
      };
    };
    failing('o1', 'o2', 'o3');
    await assert.rejects(M.findMatch(subject, list, OPTS), /no respondieron/);
    // One that answered without it is an answer.
    failing('o1', 'o2');
    assert.equal(await M.findMatch(subject, list, OPTS), null);
    failing('o2');
    assert.equal((await M.findMatch(subject, list, OPTS))?.source.id, 'o1');
  });
});

test('orderSources: the order of the user first, then the default one with their languages', () => {
  const src = (id: string, name: string, lang: string) => ({ id, name, lang }) as Ext;
  const list = [src('p', 'MANGA Plus', 'en'), src('k', 'MangaKatana', 'en'), src('de', 'MangaDex', 'en'), src('ds', 'MangaDex', 'es')];
  const ids = (order: string[], pinned: string[] = [], excluded: string[] = []) => M.orderSources(list, { order, excluded }, pinned, ['es', 'en']).map((s) => s.id);
  assert.deepEqual(ids([]), ['ds', 'de', 'k', 'p']);
  assert.deepEqual(ids(['k', 'p']), ['k', 'p', 'ds', 'de']);
  assert.deepEqual(ids([], ['p'], ['de']), ['p', 'ds', 'k']);
});

test('unreadable progress is an error, never «nothing read»', async () => {
  const subject = await reader('Dandadan', 1);
  const api = rawApi();
  const read = api.getProgressForMedia;
  api.getProgressForMedia = async () => {
    throw new Error('base de datos ocupada');
  };
  try {
    await withSources({ e1: [{ title: 'Dandadan', chapters: [9] }] }, async (list) => {
      await assert.rejects(M.findMatch(subject, list, OPTS), /base de datos ocupada/);
    });
  } finally {
    api.getProgressForMedia = read;
  }
});

test('coverage counts chapters, not uploads', () => {
  const progress = [row({ itemUrl: '/a', itemNumber: 1 }), row({ itemUrl: '/b', itemNumber: 1, itemName: 'Ch. 1 (otro grupo)' }), row({ itemUrl: '/c', itemNumber: 2, itemName: 'Capítulo 2' })];
  assert.deepEqual(mapChapters(progress, [chapter(1)]).coverage, { covered: 1, total: 2 });
  assert.equal(M.countChapters([chapter(1), { ...chapter(1), url: '/otro' }, chapter(2), { ...chapter(-1), url: '/x', name: 'Extra' }]), 3);
});

test('losesMore: chapters gone from the source between the search and «Migrar»', async () => {
  const progress = [1, 2, 3].map((n) => row({ itemUrl: `/c/${n}`, itemNumber: n, itemName: `Capítulo ${n}`, completed: true }));
  const match = M.matchOf({ id: 's', type: 'manga' } as Ext, { id: 's::/1', sourceId: 's', type: 'manga', url: '/1', title: 'X' }, 1, [1, 2].map(chapter), progress);
  assert.equal(M.losesMore({ mapping: mapChapters(progress, [chapter(1)]) }, match), true);
  assert.equal(M.losesMore({ mapping: mapChapters(progress, [1, 2, 4].map(chapter)) }, match), false);
});

test('freshChapters: a list read long ago is asked again', async () => {
  const match = M.matchOf({ id: 's', type: 'manga' } as Ext, { id: 's::/1', sourceId: 's', type: 'manga', url: '/1', title: 'X' }, 1, [chapter(1)], []);
  assert.equal(M.freshChapters(match)?.length, 1);
  assert.equal(M.freshChapters(match, match.readAt + 11 * 60_000), undefined);
});

test('apply: progress left behind is a warning when migrating, and its rows stay (B1)', async () => {
  const target: MediaItem = { id: 'new::/left', sourceId: 'new', type: 'manga', url: '/left', title: 'Título' };
  const rows = [2, 50, 51].map((n) => row({ itemUrl: `/c/${n}`, itemNumber: n, itemName: `Capítulo ${n}`, completed: true }));
  const { api, plan } = await setup([...rows, row({ itemUrl: '/c/51-b', itemNumber: 51, itemName: 'Ch. 51' })], target);
  const copy = await M.applyMigration(plan, M.DEFAULT_FLAGS, 'copy');
  assert.equal(copy.leftBehind, 2);
  assert.equal(M.hasWarnings(copy), false, 'copying keeps the old title');

  const again: MediaItem = { ...target, id: 'new::/left2', url: '/left2' };
  const outcome = await M.applyMigration({ ...plan, target: again }, M.DEFAULT_FLAGS, 'migrate');
  assert.equal(outcome.leftBehind, 2);
  assert.equal(M.hasWarnings(outcome), true);
  assert.deepEqual(outcome.warnings, ['2 capítulos con progreso no están en la nueva fuente. Su progreso solo queda en el Historial']);
  // True to the text: the rows are still there, under the old id.
  assert.deepEqual((await api.getProgressForMedia('old::/m')).map((p) => p.itemUrl).sort(), ['/c/50', '/c/51', '/c/51-b']);
  assert.ok((await api.getHistory(1000)).some((p) => p.mediaId === 'old::/m'));
});

test('apply: with «Progreso» off nothing was promised, so nothing is warned', async () => {
  const target: MediaItem = { id: 'new::/off', sourceId: 'new', type: 'manga', url: '/off', title: 'Título' };
  const { plan } = await setup([row({ itemUrl: '/c/90', itemNumber: 90, itemName: 'Capítulo 90', completed: true })], target);
  const outcome = await M.applyMigration(plan, { ...M.DEFAULT_FLAGS, progress: false }, 'migrate');
  assert.equal(outcome.leftBehind, 1);
  assert.deepEqual(outcome.warnings, []);
});

test('apply: several uploads of one chapter are one in the toast', async () => {
  const target: MediaItem = { id: 'new::/dup', sourceId: 'new', type: 'manga', url: '/dup', title: 'Título' };
  const { plan: base } = await setup([row({ itemUrl: '/c/2', itemNumber: 2, itemName: 'Capítulo 2', completed: true })], target);
  const chapters = [1, 1, 2, 2].map((n, i) => ({ ...chapter(n), url: `/new/${i}` }));
  const outcome = await M.applyMigration({ ...base, chapters, mapping: mapChapters(base.progress, chapters) }, M.DEFAULT_FLAGS, 'migrate');
  assert.equal(outcome.writtenChapters, 2);
  assert.match(M.describeOutcome(outcome, 'Nueva'), /con el progreso de 2 capítulos$/);
});

/* ───────────── R2-2: bookmarks that cannot follow ───────────── */

const setBookmarks = (urls: string[]) => storage.set('kaniyomi:bookmarks.v1', JSON.stringify({ 'old::/m': urls }));

/** Plans a migration of «old::/m» with chapter 1 read; `oldChapters`: what the old source lists, or null when it is down. */
async function planWithBookmarks(urls: string[], oldChapters: number[] | null, id: string) {
  const { api } = await setup([row({ itemUrl: '/c/1', completed: true })], { id, sourceId: 'new', type: 'manga', url: id, title: 'Título' });
  setBookmarks(urls);
  const real = { chapters: api.getChaptersOrEpisodes, details: api.getDetails };
  api.getDetails = async () => ({}) as MediaItem;
  api.getChaptersOrEpisodes = async (source) => {
    if (source !== 'old') throw new Error('unexpected');
    if (!oldChapters) throw new Error('HTTP 502');
    return oldChapters.map((n) => ({ ...chapter(n), sourceId: 'old', url: `/c/${n}` }));
  };
  try {
    const subject = M.subjectFromMedia({ id: 'old::/m', sourceId: 'old', type: 'manga', url: '/m', title: 'Título' });
    return await M.planMigration(subject, { id, sourceId: 'new', type: 'manga', url: id, title: 'Título' }, undefined, { chapters: [1, 2, 3].map(chapter) });
  } finally {
    api.getChaptersOrEpisodes = real.chapters;
    api.getDetails = real.details;
  }
}

test('R2-2: the old source does not answer: the bookmarks that cannot move are said and kept', async () => {
  const plan = await planWithBookmarks(['/c/1', '/c/2', '/c/3'], null, 'new::/bm1');
  assert.equal(plan.oldSourceFailed, true);
  const outcome = await M.applyMigration(plan, M.DEFAULT_FLAGS, 'migrate');
  assert.equal(outcome.bookmarks, 1);
  assert.deepEqual(outcome.warnings, ['2 marcadores no se pasaron: no se pudo consultar la fuente anterior. Siguen en el título anterior']);
  assert.equal(M.hasWarnings(outcome), true);
  assert.deepEqual(B.getBookmarks()['old::/m'], ['/c/2', '/c/3']);
  assert.deepEqual(B.getBookmarks()['new::/bm1'], ['/new/c/1']);
});

test('R2-2: a bookmarked chapter the new source does not have', async () => {
  const plan = await planWithBookmarks(['/c/1', '/c/9'], [1, 2, 9], 'new::/bm2');
  assert.equal(plan.oldSourceFailed, undefined);
  const outcome = await M.applyMigration(plan, M.DEFAULT_FLAGS, 'migrate');
  assert.deepEqual(outcome.warnings, ['1 marcador no se pasó: su capítulo no está en la nueva fuente. Sigue en el título anterior']);
  assert.deepEqual(B.getBookmarks()['old::/m'], ['/c/9']);
  // All of them moved, or bookmarks switched off: nothing to say.
  const all = await M.applyMigration(await planWithBookmarks(['/c/1', '/c/2'], [1, 2], 'new::/bm3'), M.DEFAULT_FLAGS, 'migrate');
  assert.deepEqual([all.bookmarks, all.warnings], [2, []]);
  const off = await M.applyMigration(await planWithBookmarks(['/c/9'], [9], 'new::/bm4'), { ...M.DEFAULT_FLAGS, bookmarks: false }, 'migrate');
  assert.deepEqual(off.warnings, []);
  assert.deepEqual(B.getBookmarks()['old::/m'], ['/c/9']);
});

test('R2-2: storage full: none is saved, all stay and it is said', async () => {
  const plan = await planWithBookmarks(['/c/1', '/c/2'], [1, 2], 'new::/bm5');
  const local = (globalThis as unknown as { localStorage: { setItem: (k: string, v: string) => void } }).localStorage;
  const { setItem } = local;
  local.setItem = (k, v) => {
    if (k === 'kaniyomi:bookmarks.v1') throw new Error('QuotaExceededError');
    setItem(k, v);
  };
  try {
    const outcome = await M.applyMigration(plan, M.DEFAULT_FLAGS, 'migrate');
    assert.equal(outcome.bookmarks, 0);
    assert.deepEqual(outcome.warnings, ['2 marcadores no se pasaron: no queda espacio en el almacenamiento. Siguen en el título anterior']);
  } finally {
    local.setItem = setItem;
  }
  assert.deepEqual(B.getBookmarks()['old::/m'], ['/c/1', '/c/2']);
});

test('matchOfPlan: a row sent back to review says what the plan found, so it can be accepted and then migrated (Codex)', () => {
  const progress = [row({ itemUrl: '/old/2/3', itemName: 'Tomo 2 Capítulo 3', itemNumber: 3, completed: true })];
  const chapters = range(1, 16).map(chapter);
  const old = [1, 2].flatMap((v) => range(1, 8).map((n) => ({ ...chapter(n), url: `/old/${v}/${n}`, name: `Tomo ${v} Capítulo ${n}` })));
  const match = M.matchOf({ id: 's', type: 'manga' } as Ext, { id: 's::/1', sourceId: 's', type: 'manga', url: '/1', title: 'X' }, 1, chapters, progress);
  const plan = { chapters, progress, mapping: mapChapters(progress, chapters, { old, titles: ['X'] }) };
  assert.equal(M.losesMore(plan, match), true);
  const again = M.matchOfPlan(plan, match);
  const subject = M.subjectFromMedia({ id: 'old::/m', sourceId: 'old', type: 'manga', url: '/m', title: 'X' });
  assert.deepEqual(again.coverage, { covered: 0, total: 1 });
  assert.equal(M.isIncluded({ subject, match: again }, true), false, 'the user has to look at it');
  assert.equal(M.isIncluded({ subject, match: again, accepted: true }, true), true);
  assert.equal(M.losesMore(plan, again), false, 'and then it goes on');
});
