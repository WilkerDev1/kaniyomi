/**
 * Uploads in pieces and servers that ask for a newer app: a cut at any point, a server with a small limit, a huge
 * library, and an app that is refused. Devices with the real sync (see `sync-harness.mts`).
 *
 *   npx tsx tests/sync-upload.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DAY, Device, HOUR, OLD, S, Social, add, both, chaptersOf, cloud, done, g, later, migrate, now, range, read, runFullSync, settle, site, sync, titles, world, type Any } from './sync-harness.mts';
import { RECORD_LIMITS, fitRecord, parseRecord, resolveMigrations, type MigrationRecord } from '../src/lib/migrationRecords.ts';

cloud.records = true;
const { UPLOAD_LIMITS } = await import('../src/lib/syncUpload.ts');
const chaptersRead = (d: Device) => [...new Set([...d.db.progress.values()].filter((p) => p.completed).map((p) => p.itemNumber))].sort((a, b) => a - b);
const openSources = () => 'abc'.split('').forEach((s) => site.set(s, chaptersOf(s, 40)));
const rawSync = (d: Device) => (later(1_000), d.use(), runFullSync());

test('60 000 rows go up in pieces of a bounded size, and a cut one goes on where it was', async () => {
  const [one, two] = await world();
  await add(one, 'a', OLD);
  await read(one, 'a', 1, 60_000, OLD);
  cloud.cutAfter = 9;
  assert.equal((await rawSync(one)).ok, false);
  const accepted = cloud.progress.size;
  assert.ok(accepted > 10_000 && accepted < 60_000, `${accepted} rows before the cut`);
  cloud.cutAfter = Infinity;
  const before = cloud.batches.length;
  await sync(one);
  assert.equal(cloud.progress.size, 60_000);
  assert.equal(cloud.batches.slice(before).reduce((n, b) => n + b.rows, 0), 60_000 - accepted, 'only what was missing');
  for (const b of cloud.batches) assert.ok(b.chars < 1_200_000 && b.rows <= UPLOAD_LIMITS.rows, `${b.rows} rows, ${b.chars} characters`);
  await sync(two);
  assert.equal(done(two, 'a'), 60_000);
  const uploads = cloud.pushes;
  await settle(one, two);
  assert.equal(cloud.pushes, uploads, 'and nothing is sent again');
});

test('a server, or a proxy before it, with a smaller limit: the pieces shrink until they fit', async () => {
  const [one, two] = await world();
  await add(one, 'a', OLD);
  await read(one, 'a', 1, 6_000, OLD);
  cloud.maxBody = 150_000;
  await sync(one);
  assert.equal(cloud.progress.size, 6_000);
  assert.ok(cloud.batches.every((b) => b.chars <= 150_000));
  await sync(two);
  assert.equal(done(two, 'a'), 6_000);
});

test('the upload of a migration cut after any row, and that device never comes back: the other still has everything', async () => {
  openSources();
  const { rows } = UPLOAD_LIMITS;
  UPLOAD_LIMITS.rows = 1;
  try {
    let cuts = 0;
    for (let keep = 0; ; keep += 3) {
      const [one, two] = await both();
      await migrate(one, 'a', 'b');
      await read(one, 'b', 21, 23, now);
      cloud.cutAfter = cloud.pushes + keep;
      const finished = (await rawSync(one)).ok;
      cloud.cutAfter = Infinity;
      await settle(two);
      assert.ok(titles(two).length >= 1, `after ${keep}: the title is somewhere (${titles(two)})`);
      for (const n of range(1, 20)) assert.ok(chaptersRead(two).includes(n), `after ${keep}: chapter ${n}`);
      // And if it does come back, both end the same.
      await settle(one, two);
      for (const d of [one, two]) assert.deepEqual([titles(d), chaptersRead(d)], ['b', range(1, 23)], `${d.name}, after ${keep}`);
      if (finished) break;
      cuts++;
    }
    assert.ok(cuts > 10, `${cuts} cuts`);
  } finally {
    UPLOAD_LIMITS.rows = rows;
  }
});

test('a cut answer, or the page of a captive portal, does not pass for an empty cloud', async () => {
  const [one] = await both();
  const realFetch = g.fetch;
  try {
    for (const body of ['{"library":[{"media', '<html>Conéctate a la red</html>', '{}', '']) {
      g.fetch = async () => new Response(body, { status: 200 });
      assert.equal((await rawSync(one)).ok, false, body);
    }
  } finally {
    g.fetch = realFetch;
  }
  assert.equal(titles(one), 'a');
});

/* ───────────── a server that asks for a newer app ───────────── */

test('426: the session, the library and the queue stay, it says so once, and everything goes up when it is accepted again', async () => {
  openSources();
  const { syncScreen } = await import('../src/views/settings/sync.tsx');
  const [one, two] = await both();
  cloud.minProtocol = 99;
  await migrate(one, 'a', 'b');
  later(HOUR);
  const queued = S.readPendingOps().length;
  assert.ok(queued > 0);
  const r = await rawSync(one);
  assert.deepEqual([r.ok, r.text], [false, 'Actualiza Kaniyomi para seguir sincronizando']);
  assert.ok(Social.getSession(), 'still signed in');
  assert.deepEqual([titles(one), done(one, 'b'), S.readPendingOps().length], ['b', 20, queued]);
  assert.equal(cloud.migrations.size, 0);
  const automatic = () => (syncScreen.build({ settings: null, app: {} } as Any) as Any[]).flatMap((s) => s.items ?? s.rows ?? []).find((i) => i?.title === 'Sincronización automática');
  automatic().onChange(true);
  assert.match(automatic().subtitle, /En pausa hasta que actualices/);
  automatic().onChange(false);
  await read(one, 'b', 21, 21, now);
  cloud.minProtocol = 0;
  await settle(one, two);
  for (const d of [one, two]) assert.deepEqual([titles(d), chaptersRead(d)], ['b', range(1, 21)], d.name);
});

/* ───────────── what the records mean, without devices ───────────── */

const rec = (id: string, from: string, to: string, at: number, after?: string[]): MigrationRecord => ({ id, from, to, at, ...(after ? { after } : null) });
const ends = (records: MigrationRecord[]) => Object.fromEntries([...resolveMigrations(records).redirects].map(([k, v]) => [k, v.end]).sort());

test('records: chains, returns, conflicts and additions on purpose', () => {
  assert.deepEqual(ends([rec('1', 'a', 'b', 1), rec('2', 'b', 'c', 2)]), { a: 'c', b: 'c' });
  assert.deepEqual(ends([rec('1', 'a', 'b', 1), rec('2', 'b', 'a', 2)]), { b: 'a' });
  assert.deepEqual(ends([rec('1', 'a', 'b', 1), rec('2', 'a', 'c', 2)]), { a: 'c', b: 'c' });
  assert.deepEqual(ends([rec('1', 'a', 'b', 1), rec('2', 'a', 'c', 2, ['1'])]), { a: 'c' }, 'it knew of B: B stays');
  assert.deepEqual(ends([rec('2', 'b', 'c', 1), rec('1', 'a', 'b', 2)]), { a: 'c', b: 'c' });
  assert.deepEqual(ends([rec('2', 'b', 'c', 1), rec('1', 'a', 'b', 2, ['2'])]), { a: 'b' }, 'it knew that B had left: B is back');
  assert.deepEqual(ends([rec('1', 'a', 'b', 5), rec('2', 'b', 'a', 1, ['1'])]), { b: 'a' }, 'the order it knew beats a wrong clock');
});

test('records: any order, repeated, with circles or damaged ones, the same answer for everybody', () => {
  let seed = 3;
  const random = (n: number) => ((seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff) >> 8) % n;
  for (let run = 0; run < 3_000; run++) {
    const records = Array.from({ length: 1 + random(9) }, (_, i) => {
      const from = 'abcde'[random(5)];
      const to = 'abcde'.replace(from, '')[random(4)];
      return rec(`r${i}`, from, to, 1 + random(6), Array.from({ length: random(3) }, () => `r${random(9)}`));
    });
    const expected = ends(records);
    for (const [from, end] of Object.entries(expected)) assert.ok(from !== end && !(end in expected), `${from} ends in a title that stays`);
    const shuffled = [...records].sort(() => random(3) - 1);
    assert.deepEqual(ends(shuffled), expected, JSON.stringify(records));
    assert.deepEqual(ends([...records, ...shuffled]), expected, JSON.stringify(records));
  }
});

test('records: 5 000 of them take a moment, and nothing invalid gets in', () => {
  const many = Array.from({ length: 5_000 }, (_, i) => rec(`r${i}`, `s::/${i % 900}`, `s::/${(i * 7 + 1) % 900}`, i + 1, i ? [`r${i - 1}`] : []));
  const from = performance.now();
  resolveMigrations(many);
  assert.ok(performance.now() - from < 1_500, `${Math.round(performance.now() - from)} ms`);
  for (const bad of [null, 1, {}, rec('', 'a', 'b', 1), rec('1', 'a', 'a', 1), rec('1', 'a', 'b', NaN), rec('1', 'a', 'b'.repeat(3_000), 1), { ...rec('1', 'a', 'b', 1), at: '5' }]) assert.equal(parseRecord(bad), null);
  assert.deepEqual(parseRecord({ ...rec('1', 'a', 'b', 1), leave: ['progress', 'x'], after: [1, 'z'], entry: { title: 'only' }, other: 1 }), { ...rec('1', 'a', 'b', 1, ['z']), leave: ['progress'] });
});

test('a record is never longer than what the server takes: it loses what other devices can ask for', () => {
  const long = (n: number, x = 'x') => x.repeat(n);
  const make = (id: number, extra: number, title = 'Título'): MigrationRecord => ({
    id: 'r', from: long(id, 'a'), to: long(id, 'b'), at: 1, after: Array.from({ length: 20 }, (_, i) => long(23) + (i % 10)),
    entry: { sourceId: 'b', type: 'manga', url: long(id - 3, 'c'), title, thumbnailUrl: long(extra / 2), headers: { Cookie: long(extra / 2) } },
  });
  const size = (r: MigrationRecord) => JSON.stringify(r).length;
  const small = make(100, 200);
  assert.equal(fitRecord(small), small);
  const codex = make(1_430, 3_800);
  assert.ok(size(codex) > RECORD_LIMITS.chars);
  const fitted = fitRecord(codex);
  assert.ok(size(fitted) <= RECORD_LIMITS.chars);
  assert.deepEqual([fitted.entry?.thumbnailUrl, fitted.entry?.headers, fitted.entry?.title], [undefined, codex.entry?.headers, 'Título']);
  const huge = fitRecord(make(2_048, 4_000, long(2_000)));
  assert.ok(size(huge) <= RECORD_LIMITS.chars);
  assert.deepEqual([huge.entry, huge.after?.length, parseRecord(huge)?.to], [undefined, 20, huge.to]);
});
