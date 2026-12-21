/**
 * Mass migration with many titles: the queue that waits for paused sources, what a row means when some
 * source did not answer, and the filters of the list.
 *
 *   npx tsx tests/migration-batch.test.mts
 */
import { mock, test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChapterOrEpisode, ExtensionMeta, MediaItem } from '../shared/types.ts';

const storage = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (k: string) => storage.get(k) ?? null,
  setItem: (k: string, v: string) => void storage.set(k, String(v)),
  removeItem: (k: string) => void storage.delete(k),
  clear: () => storage.clear(),
};

const B = await import('../src/lib/migrationBatch.ts');
const M = await import('../src/lib/migration.ts');
const { rawApi } = await import('../src/lib/api.ts');
const { searchProblem, sourceHealth } = await import('../src/lib/sourceHealth.ts');

type Row = import('../src/lib/migrationBatch.ts').BatchRow;
type Hold = import('../src/lib/migrationBatch.ts').Hold;
type SearchEnd = import('../src/lib/migrationBatch.ts').SearchEnd;

const src = (id: string) => ({ id, name: id.toUpperCase(), type: 'manga', lang: 'es', version: '1', baseUrl: `https://${id}.example`, supportsLatest: true, isBuiltIn: false }) as ExtensionMeta;
const chapter = (n: number): ChapterOrEpisode => ({ id: `c${n}`, sourceId: 's', mediaUrl: '/m', url: `/c/${n}`, name: `Capítulo ${n}`, number: n });
const item = (id: string, title = 'Dandadan'): MediaItem => ({ id: `${id}::/0`, sourceId: id, type: 'manga', url: '/0', title });
const subject = M.subjectFromMedia({ id: 'old::/d', sourceId: 'old', type: 'manga', url: '/d', title: 'Dandadan' });
const found = (id: string, { score = 1, covered = 3, count = 3 } = {}) => ({
  ...M.matchOf(src(id), item(id), score, Array.from({ length: count }, (_, i) => chapter(i + 1)), []),
  coverage: { covered, total: 3 },
});
const row = (o: Partial<Row> = {}): Row => ({ subject, status: 'done', match: null, failures: [], ...o });
const fail = (id: string, kind: 'paused' | 'protected' | 'offline' | 'network' | 'error' = 'error') => ({ id, name: id.toUpperCase(), kind });

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

/* ───────────── queue ───────────── */

/** 60 titles on one source that pauses for `pause` ms after `every` searches. */
function pausing(every: number, pause: number, titles = 60) {
  let until = 0;
  let calls = 0;
  const holds: Hold[] = [];
  const asked: string[] = [];
  const answered: string[] = [];
  const gaveUp: string[][] = [];
  const q = B.createBatchQueue({
    concurrency: 2,
    holdOf: () => (until > Date.now() ? { reason: 'paused', until, names: ['A'] } : null),
    run: async (id): Promise<SearchEnd> => {
      asked.push(id);
      if (until > Date.now() || ++calls % (every + 1) === 0) {
        if (until <= Date.now()) until = Date.now() + pause;
        return 'again';
      }
      answered.push(id);
      return 'answered';
    },
    onHold: (h) => h && holds.push(h),
    onGiveUp: (ids) => gaveUp.push(ids),
  });
  q.add(Array.from({ length: titles }, (_, i) => `t${i}`));
  return { q, holds, asked, answered, gaveUp };
}

test('R2-6: a source that pauses holds the queue, which goes on by itself until every title is searched', async (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.after(() => mock.timers.reset());
  const run = pausing(10, 60_000);
  await flush();
  assert.equal(run.answered.length, 10);
  assert.deepEqual(run.holds, [{ reason: 'paused', until: 60_000, names: ['A'] }]);
  // Nothing is asked while it waits.
  const { length } = run.asked;
  mock.timers.tick(59_000);
  await flush();
  assert.equal(run.asked.length, length);
  for (let i = 0; i < 12; i++) {
    mock.timers.tick(61_000);
    await flush();
  }
  assert.equal(new Set(run.answered).size, 60);
  assert.equal(run.answered.length, 60);
  assert.deepEqual(run.gaveUp, []);
});

test('R2-6: the user can stop it while it waits, and go on later', async (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.after(() => mock.timers.reset());
  const run = pausing(3, 60_000, 6);
  await flush();
  run.q.stop();
  mock.timers.tick(300_000);
  await flush();
  assert.equal(run.answered.length, 3);
  run.q.add(['t4', 't5']);
  await flush();
  assert.equal(run.answered.length, 5);
});

test('R2-6: a source that never comes back does not hold it for ever', async (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.after(() => mock.timers.reset());
  const run = pausing(0, 60_000, 5);
  for (let i = 0; i < 8; i++) {
    await flush();
    mock.timers.tick(61_000);
  }
  await flush();
  assert.equal(run.gaveUp.length, 1);
  assert.equal(run.gaveUp[0].length, 5);
  assert.equal(run.holds.length, B.MAX_IDLE_HOLDS);
});

test('offline: waits without an end or a limit, and goes on when the connection is back', async (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.after(() => mock.timers.reset());
  let offline = true;
  const done: string[] = [];
  const holds: Array<Hold | null> = [];
  const q = B.createBatchQueue({
    concurrency: 2,
    holdOf: () => B.holdOf([src('a')], { cooldownForSource: () => undefined }, offline),
    run: async (id) => (done.push(id), 'answered'),
    onHold: (h) => holds.push(h),
    onGiveUp: () => assert.fail('gave up while offline'),
  });
  q.add(['1', '2', '3']);
  mock.timers.tick(24 * 3_600_000);
  await flush();
  assert.deepEqual(done, []);
  assert.deepEqual(holds, [{ reason: 'offline', until: null, names: [] }]);
  offline = false;
  q.wake(true);
  await flush();
  assert.deepEqual(done, ['1', '2', '3']);
  assert.equal(holds.at(-1), null);
});

test('nothing answers though the device says it is online: it waits longer each time, then stops trying', async (t) => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.after(() => mock.timers.reset());
  const waits: number[] = [];
  let gaveUp: string[] = [];
  const q = B.createBatchQueue({
    concurrency: 1,
    holdOf: () => null,
    run: async () => 'again',
    onHold: (h) => h && waits.push(h.until! - Date.now()),
    onGiveUp: (ids) => (gaveUp = ids),
  });
  q.add(['1', '2']);
  for (let i = 0; i < 6; i++) {
    await flush();
    mock.timers.tick(120_100);
  }
  assert.deepEqual(waits, B.NETWORK_WAITS_MS);
  assert.deepEqual(gaveUp.sort(), ['1', '2']);
});

test('one title that never gets an answer does not stop the others', async () => {
  const done: string[] = [];
  const q = B.createBatchQueue({
    concurrency: 1,
    holdOf: () => null,
    run: async (id) => (id === 'bad' ? 'again' : (done.push(id), 'answered')),
    onHold: () => undefined,
    onGiveUp: () => undefined,
  });
  q.add(['bad', '1', '2', '3']);
  await flush();
  assert.deepEqual(done, ['1', '2', '3']);
  q.dispose();
});

test('titles whose sources work go on while others wait; a removed one does not come back', async () => {
  const done: string[] = [];
  let hold: Hold | null = null;
  let release: (end: SearchEnd) => void = () => undefined;
  const q = B.createBatchQueue({
    concurrency: 2,
    holdOf: (id) => (id.startsWith('p') ? { reason: 'paused', until: Date.now() + 60_000, names: ['P'] } : null),
    run: (id) => (done.push(id), id === 'slow' ? new Promise((r) => (release = r)) : Promise.resolve('answered')),
    onHold: (h) => (hold = h),
    onGiveUp: () => undefined,
  });
  q.add(['p1', 'slow', 'a', 'b']);
  await flush();
  assert.deepEqual(done, ['slow', 'a', 'b']);
  assert.equal(hold, null);
  q.remove('slow');
  release('again');
  await flush();
  assert.deepEqual(done, ['slow', 'a', 'b']);
  assert.equal((hold as Hold | null)?.reason, 'paused');
  q.remove('p1');
  assert.equal(hold, null);
  q.dispose();
});

test('holdOf: only when every source is paused, until the first one is back', () => {
  const health = (pauses: Record<string, number>) => ({ cooldownForSource: (id: string) => (pauses[id] ? ({ until: pauses[id] } as never) : undefined) });
  assert.equal(B.holdOf([src('a'), src('b')], health({ a: 100 }), false), null);
  assert.deepEqual(B.holdOf([src('a'), src('b')], health({ a: 200, b: 100 }), false), { reason: 'paused', until: 100, names: ['A', 'B'] });
  assert.equal(B.holdOf([], health({}), true), null);
});

test('holdOf: nobody waits for a source protected by its site', () => {
  const health = (pauses: Record<string, number>, closed: string[]) => ({
    cooldownForSource: (id: string) => (pauses[id] ? ({ until: pauses[id] } as never) : undefined),
    isProtected: (id: string) => closed.includes(id),
  });
  assert.equal(B.holdOf([src('a')], health({ a: 100 }, ['a']), false), null);
  // The other one does come back.
  assert.deepEqual(B.holdOf([src('a'), src('b')], health({ a: 100, b: 200 }, ['a']), false), { reason: 'paused', until: 200, names: ['B'] });
  assert.equal(B.holdOf([src('a')], health({}, ['a']), true)?.reason, 'offline');
});

/* ───────────── sources that failed ───────────── */

/** Runs the search with sources that answer, are empty, or fail at `search` or `chapters`. */
async function search(kinds: Record<string, 'ok' | 'empty' | 'search' | 'chapters' | 'paused'>) {
  const api = rawApi();
  const { search: s, getChaptersOrEpisodes } = api;
  const failures = new Map<string, unknown>();
  api.search = async (id) => {
    if (kinds[id] === 'search') throw new Error('HTTP 500');
    if (kinds[id] === 'paused') throw new Error(`[cooldown host=${id}.example until=${Date.now() + 60_000} reason=rate_limited] en pausa`);
    return { items: kinds[id] === 'empty' ? [] : [item(id)], hasNextPage: false };
  };
  api.getChaptersOrEpisodes = async (id) => {
    if (kinds[id] === 'chapters') throw new Error('HTTP 500');
    return [chapter(1)];
  };
  try {
    const match = await M.findMatch(subject, Object.keys(kinds).map(src), { deep: false, preferMoreChapters: false, onFailed: (x, err) => failures.set(x.id, err) }).catch(() => null);
    return { match, failures: [...failures].map(([id, err]) => B.failureOf(src(id), err, { cooldownForSource: () => undefined }, false)) };
  } finally {
    Object.assign(api, { search: s, getChaptersOrEpisodes });
  }
}

test('R2-7: a failed chapter list counts as no answer, not as «sin alternativa»', async () => {
  const chapters = await search({ c1: 'chapters', c2: 'empty' });
  assert.equal(chapters.match, null);
  assert.deepEqual(chapters.failures, [{ id: 'c1', name: 'C1', kind: 'error' }]);
  assert.equal(B.groupOf(row(chapters), true), 'noAnswer');
  assert.equal(B.canRetry(row(chapters)), true);
});

test('R2-7: one paused and one empty source: no answer, and searched again by itself', async () => {
  const partial = await search({ d1: 'paused', d2: 'empty' });
  assert.deepEqual(partial.failures, [{ id: 'd1', name: 'D1', kind: 'paused' }]);
  assert.equal(B.groupOf(row(partial), true), 'noAnswer');
  assert.equal(B.searchAgain(partial.match, partial.failures, 2), true);
  const none = await search({ d3: 'empty', d4: 'empty' });
  assert.equal(B.groupOf(row(none), true), 'noMatch');
  assert.equal(B.canRetry(row(none)), false);
  assert.equal(B.searchAgain(none.match, none.failures, 2), false);
});

test('R2-7: a first source that failed is reported although a later one has the title', async () => {
  const lower = await search({ f1: 'search', f2: 'ok', f3: 'search' });
  assert.equal(lower.match?.source.id, 'f2');
  assert.deepEqual(lower.failures.map((f) => f.id), ['f1']);
  assert.equal(B.canRetry(row(lower)), true);
  assert.equal(B.groupOf(row(lower), false), 'ready');
});

test('a source protected by its site is asked last, keeps its priority, and is not waited for', async () => {
  const api = rawApi();
  const { search: s, getChaptersOrEpisodes } = api;
  const asked: string[] = [];
  const has = new Set(['g1']);
  api.search = async (id) => {
    asked.push(id);
    return { items: has.has(id) ? [item(id)] : [], hasNextPage: false };
  };
  api.getChaptersOrEpisodes = async () => [chapter(1)];
  const list = ['g1', 'g2', 'g3'].map(src);
  const challenge = `[cooldown host=g1.example until=${Date.now() + 60_000} reason=challenge] protegida`;
  try {
    sourceHealth.setSources(list);
    sourceHealth.failed(sourceHealth.begin('g1'), challenge);
    assert.deepEqual(B.failureOf(list[0], new Error(challenge), sourceHealth, false), { id: 'g1', name: 'G1', kind: 'protected' });
    sourceHealth.applyEvent({ host: 'g1.example', cleared: true });
    const match = await M.findMatch(subject, list, { deep: false, preferMoreChapters: false });
    assert.deepEqual([...new Set(asked)], ['g2', 'g3', 'g1']);
    assert.deepEqual([match?.source.id, match?.rank], ['g1', 0]);
    // It answered, so it is one more again.
    assert.equal(sourceHealth.isProtected('g1'), false);
    // With the title in another one, a protected source is not even asked.
    asked.length = 0;
    const others = ['h1', 'h2'].map(src);
    sourceHealth.setSources(others);
    sourceHealth.failed(sourceHealth.begin('h1'), 'HTTP 403 captcha');
    for (const { id } of others) has.add(id);
    assert.equal((await M.findMatch(subject, others, { deep: false, preferMoreChapters: false }))?.source.id, 'h2');
    assert.deepEqual([...new Set(asked)], ['h2']);
  } finally {
    Object.assign(api, { search: s, getChaptersOrEpisodes });
    sourceHealth.forgetProtected();
    sourceHealth.setSources([]);
  }
  assert.equal(B.searchAgain(null, [fail('a', 'protected')], 1), false);
  assert.equal(B.canRetry(row({ failures: [fail('a', 'protected')] })), true);
});

test('searchAgain: a site with errors is not waited for; no network at all is', () => {
  assert.equal(B.searchAgain(null, [fail('a')], 1), false);
  assert.equal(B.searchAgain(null, [fail('a', 'network')], 1), true);
  assert.equal(B.searchAgain(null, [fail('a', 'network')], 2), false);
  assert.equal(B.searchAgain(found('b'), [fail('a', 'paused')], 2), false);
});

test('betterMatch: what a source says when it is back only replaces the match if it is better', () => {
  const order = ['a', 'b'];
  const pick = (old: ReturnType<typeof found> | null, next: ReturnType<typeof found> | null, more = false) => B.betterMatch(old, next, order, more)?.source.id;
  assert.equal(pick(found('b'), found('a')), 'a');
  assert.equal(pick(found('b'), null), 'b');
  assert.equal(pick(null, found('a')), 'a');
  // More priority, but without what was read, or another work.
  assert.equal(pick(found('b'), found('a', { covered: 0 })), 'b');
  assert.equal(pick(found('b'), found('a', { score: 0.6 })), 'b');
  assert.equal(pick(found('b', { count: 90 }), found('a'), true), 'b');
});

test('failureText: plain words, never the error', () => {
  assert.equal(B.failureText([fail('a', 'paused')]), 'A está en pausa');
  assert.equal(B.failureText([fail('a', 'paused'), fail('b')]), 'A y B no respondieron');
  assert.equal(B.failureText([fail('a'), fail('b'), fail('c'), fail('d')]), 'A, B y 2 más no respondieron');
  assert.equal(B.failureText([fail('a', 'protected')]), 'A está protegida por su web');
  assert.equal(B.failureText([fail('a', 'protected'), fail('b', 'protected')]), 'A y B están protegidas por su web');
  assert.equal(B.failureText([fail('a', 'offline')]), 'Sin conexión a internet');
  assert.equal(searchProblem('network', true), 'Sin conexión a internet');
  assert.equal(searchProblem('other', false), 'No se pudo buscar en esta fuente');
});

/* ───────────── rows ───────────── */

test('filters: each row in one group; one included while reviewing stays under «Por revisar»', () => {
  const id = (n: string) => ({ ...subject, mediaId: n });
  const rows = [
    row({ subject: id('ready'), match: found('a') }),
    row({ subject: id('review'), match: found('a', { covered: 1 }) }),
    row({ subject: id('accepted'), match: found('a', { covered: 1 }), accepted: true }),
    row({ subject: id('failed'), failures: [fail('a')] }),
    row({ subject: id('stopped'), stopped: true }),
    row({ subject: id('none') }),
    row({ subject: id('empty'), noChapters: true }),
    row({ subject: id('queued'), status: 'queued' }),
  ];
  assert.deepEqual(B.tally(rows, true), { pending: 1, ready: 2, review: 1, noAnswer: 1, notSearched: 1, noMatch: 2 });
  const shown = (f: Parameters<typeof B.filterRows>[1], progress = true) => B.filterRows(rows, f, progress).map((r) => r.subject.mediaId);
  assert.deepEqual(shown('review'), ['review', 'accepted']);
  assert.deepEqual(shown('noAnswer'), ['failed']);
  assert.deepEqual(shown('notSearched'), ['stopped']);
  assert.deepEqual(shown('noMatch'), ['none', 'empty']);
  assert.equal(shown('all').length, 8);
  // Without «Progreso» what is missing does not matter.
  assert.deepEqual(shown('review', false), []);
});

test('«Detener»: what was never searched is told apart from what had no answer', () => {
  const failed = row({ failures: [fail('a')] });
  const stopped = row({ stopped: true });
  const notice = (...rows: ReturnType<typeof row>[]) => B.pendingNotice(rows, true);
  assert.deepEqual(notice(stopped, stopped, stopped), { text: '3 títulos sin buscar.', action: 'Buscar', count: 3 });
  assert.deepEqual(notice(failed), { text: 'A 1 título le falta la respuesta de alguna fuente.', action: 'Reintentar', count: 1 });
  assert.deepEqual(notice(failed, failed, stopped), { text: 'A 2 títulos les falta la respuesta de alguna fuente. Otro sin buscar.', action: 'Reintentar', count: 3 });
  assert.equal(notice(row({}), row({ match: found('a') })), null);
  // Found in one source, with a better one still to answer: it is an answer missing, never «sin buscar».
  assert.match(notice(row({ match: found('a'), failures: [fail('b')], stopped: true }))!.text, /falta la respuesta/);
});

test('end summary: a title whose old copy stayed is not counted as migrated', () => {
  const end = (over: object) => B.endSummary({ mode: 'migrate', ok: 0, kept: 0, warned: 0, failed: 0, review: 0, left: 0, ...over });
  assert.equal(end({ ok: 2 }).text, '2 títulos migrados');
  assert.deepEqual(end({ ok: 3, kept: 1, warned: 1 }), { title: 'Migrado con avisos', text: '2 títulos migrados · 1 añadido sin quitar el anterior · 1 con avisos' });
  assert.deepEqual(end({ ok: 1, kept: 1 }), { title: 'Migración incompleta', text: '1 título añadido sin quitar el anterior' });
  assert.equal(end({ ok: 2, kept: 2, failed: 1 }).text, '2 títulos añadidos sin quitar el anterior · 1 con error');
  assert.equal(end({ failed: 2, review: 1, left: 4 }).text, 'Ningún título migrado · 2 con error · 1 por revisar · 4 sin hacer');
  assert.deepEqual(end({ mode: 'copy', ok: 1, warned: 1 }), { title: 'Copiado con avisos', text: '1 título copiado · 1 con avisos' });
});

test('R2-11: progress is announced three times at most, and never for a short list', () => {
  const said = (total: number) => new Set(Array.from({ length: total + 1 }, (_, i) => B.announcedQuarter(i, total)).filter(Boolean));
  assert.deepEqual([...said(300)], [25, 50, 75]);
  assert.equal(said(12).size, 0);
});

test('R2-8: «Migrar» from a title shown over the batch goes back to its row, and keeps the batch', () => {
  M.startMigration([subject, { ...subject, mediaId: 'old::/e' }]);
  assert.equal(M.returnToBatchRow(), false);
  const batch = M.migrationRequestStore.get();
  M.previewFromMigration({ sourceId: 'a', url: '/0', rowId: 'old::/e' });
  assert.equal(M.returnToBatchRow(), true);
  assert.equal(M.migrationRowStore.get(), 'old::/e');
  assert.equal(M.migrationRequestStore.get(), batch);
  // Over the search for one title it is a new search, as before.
  M.startMigration(subject);
  M.previewFromMigration({ sourceId: 'a', url: '/0' });
  assert.equal(M.returnToBatchRow(), false);
  M.closeMigration();
});

/* ───────────── one title of the list as the destination of another ───────────── */

test('two titles of the same list never choose each other', async () => {
  // «Dandadan» is in the library from A and from B, and both are being migrated.
  const inA = M.subjectFromMedia(item('a'));
  const inB = M.subjectFromMedia(item('b'));
  const exclude = new Set([inA.mediaId, inB.mediaId]);
  const api = rawApi();
  const { search: s, getChaptersOrEpisodes } = api;
  api.search = async (id) => ({ items: [item(id)], hasNextPage: false });
  api.getChaptersOrEpisodes = async () => [chapter(1)];
  const opts = { deep: false, preferMoreChapters: false };
  try {
    assert.equal((await M.findMatch(inA, [src('b')], opts))?.item.id, inB.mediaId, 'without `exclude` it is chosen');
    assert.equal(await M.findMatch(inA, [src('b')], { ...opts, exclude }), null);
    assert.equal(await M.findMatch(inB, [src('a')], { ...opts, exclude }), null);
    assert.equal((await M.findMatch(inA, [src('b'), src('c')], { ...opts, exclude }))?.source.id, 'c');
  } finally {
    Object.assign(api, { search: s, getChaptersOrEpisodes });
  }
});

test('a title of the list picked by hand waits for «Incluir»', () => {
  const list = [subject, M.subjectFromMedia(item('b'))];
  assert.equal(B.isInList(item('b'), list), true);
  assert.equal(B.isInList({ ...item('b'), id: 'written another way' }, list), true);
  assert.equal(B.isInList(item('c'), list), false);

  const picked = row({ match: found('b'), manual: true, inList: true });
  // Said whatever is carried, before the other reasons, and never as safe.
  for (const carries of [true, false]) {
    assert.equal(B.reviewOf(picked, carries), 'También está en esta lista');
    assert.equal(B.groupOf(picked, carries), 'review');
    assert.equal(B.groupOf({ ...picked, accepted: true }, carries), 'ready');
    assert.deepEqual(B.filterRows([picked, row({ match: found('c') })], 'review', carries), [picked]);
  }
  assert.equal(B.reviewOf(row({ match: found('b', { covered: 1 }), inList: true }), true), 'También está en esta lista');
  assert.equal(B.reviewOf(row({ match: found('c', { covered: 1 }) }), true), '1 de 3 capítulos con progreso está aquí');
  assert.equal(B.reviewOf(row({ match: null, inList: true }), true), null);
});

/* ───────────── no connection ───────────── */

const hosts = { cooldownForSource: () => undefined, hostOfSource: (id: string) => `${id.replace(/\d$/, '')}.example` };

test('offline, a source that fails without an answer is the connection; one that answered is not', () => {
  const kind = (message: string, offline: boolean) => B.failureOf(src('a'), new Error(message), hosts, offline).kind;
  assert.equal(kind('error sending request for url', true), 'offline');
  assert.equal(kind('something nobody knows', true), 'offline');
  assert.equal(kind('something nobody knows', false), 'error');
  assert.equal(kind('HTTP 404', true), 'error');
});

test('it looks offline when no source could be reached and they are different sites, whatever the device says', () => {
  const looks = (failures: ReturnType<typeof fail>[], asked: number, offline = false) => B.looksOffline(failures, asked, hosts, offline);
  assert.equal(looks([fail('a', 'network'), fail('b', 'network')], 2), true);
  assert.equal(looks([fail('a', 'network'), fail('b', 'network')], 3), false, 'one answered');
  assert.equal(looks([fail('a', 'network'), fail('b', 'error')], 2), false, 'one answered with an error');
  assert.equal(looks([fail('a', 'network')], 1), false, 'one site can be down');
  assert.equal(looks([fail('a1', 'network'), fail('a2', 'network')], 2), false, 'two sources of one site');
  assert.equal(looks([fail('a', 'error')], 2, true), true, 'the device says so');
  assert.equal(looks([], 2, true), false);

  const told = B.explained([fail('a', 'network'), fail('b', 'network')], 2, hosts, false);
  assert.equal(B.failureText(told), 'Sin conexión a internet');
  assert.ok(told.every(B.endsByItself), 'so they are looked for again');
  assert.equal(B.failureText(B.explained([fail('a', 'network')], 1, hosts, false)), 'A no respondió');
});
