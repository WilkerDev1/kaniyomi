/**
 * A library with damaged content: values the server does not accept, or that make no sense. One bad row never
 * stops the others. Devices with the real sync (see `sync-harness.mts`).
 *
 *   npx tsx tests/sync-broken.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OLD, S, add, chaptersOf, cloud, done, g, later, range, read, runFullSync, settle, site, sync, titles, world, type Any, type Device } from './sync-harness.mts';

cloud.records = true;
const { UPLOAD_LIMITS } = await import('../src/lib/syncUpload.ts');
const HALF = '😀'.slice(0, 1);
const libraryRow = (n: number, change: Any = {}): Any => ({ mediaId: `a::/t${n}`, sourceId: 'a', type: 'manga', url: `/t${n}`, title: `Obra ${n}`, category: 'Default', addedAt: OLD + n, lastUpdatedAt: OLD + n, ...change });
const progressRow = (n: number, change: Any = {}): Any => ({ mediaId: 'a::/m', sourceId: 'a', type: 'manga', mediaTitle: 'Título', mediaUrl: '/m', itemUrl: `/a/x${n}`, itemName: `Capítulo ${n}`, itemNumber: n, position: 3, total: 20, completed: false, updatedAt: OLD + n, ...change });
const put = (d: Device, library: Any[], progress: Any[] = []) => {
  for (const e of library) d.db.library.set(e.mediaId, e);
  for (const p of progress) d.db.progress.set(`${p.mediaId}|${p.itemUrl}`, p);
};
const logged = async (run: () => Promise<unknown>) => {
  const lines: Any[] = [];
  const { logDiagnostics } = g.kaniyomi;
  g.kaniyomi.logDiagnostics = async (entries: Any[]) => void lines.push(...entries);
  const { log } = await import('../src/lib/diagnostics.ts');
  await log.flush?.();
  lines.length = 0;
  await run();
  await log.flush?.();
  g.kaniyomi.logDiagnostics = logDiagnostics;
  return lines;
};

/** Values that can be put right: the row is uploaded. */
const LIBRARY_FIXED: Any[] = [
  { status: 'ongoing' }, { status: 'Canceled' }, { status: 'publishing' }, { status: 3 }, { status: '' }, { type: 'Manga' },
  { addedAt: NaN }, { addedAt: -5 }, { addedAt: 1.5 }, { lastUpdatedAt: Infinity }, { lastUpdatedAt: undefined }, { addedAt: 1e300 }, { addedAt: '12' },
  { unreadCount: NaN }, { unreadCount: 2.5 }, { unreadCount: -Infinity }, { author: 5 }, { author: `x${HALF}` }, { title: `Obra ${HALF}` }, { thumbnailUrl: {} },
  { category: undefined }, { category: null }, { url: undefined }, { headers: { Referer: `x${HALF}` } }, { headers: { n: NaN } }, { thumbnailUrl: `data:${'x'.repeat(3_000_000)}` },
];
/** Rows without what tells them apart: they stay here. */
const LIBRARY_LOST: Any[] = [{ type: 'novel' }, { sourceId: '' }, { sourceId: 7 }, { mediaId: `a::/t${HALF}` }];
const PROGRESS_FIXED: Any[] = [
  { position: NaN }, { position: -4 }, { position: Infinity }, { total: NaN }, { total: -1 }, { itemNumber: NaN }, { itemNumber: null }, { itemNumber: Infinity }, { updatedAt: NaN }, { updatedAt: 2.5 }, { updatedAt: -1 },
  { completed: undefined }, { completed: 1 }, { itemName: undefined }, { itemName: `Cap ${HALF}` }, { mediaTitle: null }, { mediaUrl: undefined }, { sourceId: undefined }, { thumbnailUrl: 4 }, { type: 'MANGA' },
];
const PROGRESS_LOST: Any[] = [{ type: undefined }, { type: 'novel' }, { itemUrl: `/a/${HALF}` }];

test('L3: damaged values are put right or their row stays here, and everything else goes up', async () => {
  const [one, two] = await world();
  await add(one, 'a', OLD);
  await read(one, 'a', 1, 20, OLD);
  put(one, [...LIBRARY_FIXED, ...LIBRARY_LOST].map((c, i) => libraryRow(i, c)), [...PROGRESS_FIXED, ...PROGRESS_LOST].map((c, i) => progressRow(i, c)));
  let result: Any;
  const lines = await logged(async () => {
    later(1_000);
    result = await (one.use(), runFullSync());
  });
  assert.equal(result.ok, true, result.text);
  assert.match(result.text, /7 elementos dañados/);
  for (const [i] of LIBRARY_FIXED.entries()) assert.ok(cloud.library.has(`a::/t${i}`), `library ${JSON.stringify(LIBRARY_FIXED[i]).slice(0, 60)}`);
  for (const [i] of PROGRESS_FIXED.entries()) assert.ok(cloud.progress.has(`a::/m|/a/x${i}`), `progress ${JSON.stringify(PROGRESS_FIXED[i])} ${i}`);
  assert.equal(cloud.library.size, 1 + LIBRARY_FIXED.length);
  assert.equal(cloud.progress.size, 20 + PROGRESS_FIXED.length);
  assert.equal(JSON.parse(cloud.library.get('a::/t0')?.data ?? '').status, 'ONGOING');
  assert.equal(JSON.parse(cloud.library.get('a::/t1')?.data ?? '').status, 'CANCELLED');
  assert.equal(lines.filter((l) => l.event === 'sync.row_left_out').reduce((n, l) => n + (l.count ?? 1), 0), 7);
  await sync(two);
  assert.equal(done(two, 'a'), 21, 'with the one whose «completed» was a 1');
  assert.equal(two.db.library.size, 1 + LIBRARY_FIXED.length);
  const uploads = cloud.pushes;
  const again = await logged(() => settle(one, two));
  assert.equal(cloud.pushes, uploads, 'nothing goes around');
  assert.equal(again.filter((l) => l.event === 'sync.row_left_out').length, 0, 'said once');
  one.use();
  assert.equal(S.readPendingOps().length, 0);
});

test('L3: a row refused for a reason nobody foresaw is found and left out, and is not sent again', async () => {
  const [one, two] = await world();
  await add(one, 'a', OLD);
  await read(one, 'a', 1, 3_000, OLD);
  const bad = new Set([7, 8, 1_500, 2_999].map((n) => `/a/${n}`));
  cloud.refuses = (body) => (body.progress ?? []).some((p: Any) => bad.has(p.itemUrl));
  let requests = 0;
  const { fetch } = g;
  g.fetch = (url: string, init: Any) => ((requests += Number(url.includes('/push'))), fetch(url, init));
  try {
    await sync(one);
    assert.equal(cloud.progress.size, 2_996);
    assert.ok(requests < 80, `${requests} requests`);
    requests = 0;
    await sync(one);
    assert.equal(requests, 0, 'not asked again');
  } finally {
    g.fetch = fetch;
  }
  await sync(two);
  assert.equal(done(two, 'a'), 2_996);
});

test('L3: one row larger than the server takes stays here; a server that refuses everything stops the sync', async () => {
  const [one] = await world();
  await add(one, 'a', OLD);
  put(one, [libraryRow(1, { note: 'x'.repeat(400_000) }), libraryRow(2)]);
  cloud.maxBody = 200_000;
  await sync(one);
  assert.deepEqual([...cloud.library.keys()].sort(), ['a::/m', 'a::/t2']);

  const [fresh] = await world();
  await add(fresh, 'a', OLD);
  await read(fresh, 'a', 1, 2_000, OLD);
  cloud.refuses = () => true;
  let requests = 0;
  const { fetch } = g;
  g.fetch = (url: string, init: Any) => (requests++, fetch(url, init));
  later(1_000);
  assert.equal((await runFullSync()).ok, false);
  g.fetch = fetch;
  assert.ok(requests < 200, `${requests} requests`);
  cloud.refuses = () => false;
  await sync(fresh);
  assert.equal(cloud.progress.size, 2_000);
});

test('L3: a repository and a migration with damaged values do not stop the sync', async () => {
  'abc'.split('').forEach((s) => site.set(s, chaptersOf(s, 40)));
  const [one, two] = await world();
  await add(one, 'a', OLD);
  await read(one, 'a', 1, 5, OLD);
  const { listExternalRepos } = one.db.api;
  const repo = { id: 'r', name: 'Repo', url: 'https://x/index.json', type: 'manga', format: 'json', enabled: true, addedAt: 5 };
  one.db.api.listExternalRepos = async () => [repo, { ...repo, id: 's', url: 'https://x/2/index.min.json', format: undefined, enabled: undefined, addedAt: NaN }, { ...repo, id: undefined, url: 'https://x/3' }, { ...repo, id: 't', url: 'https://x/4', type: 'novel' }];
  one.use();
  S.noteMigration({ id: 'm1', from: 'c::/m', to: 'a::/m', at: Date.now(), entry: { sourceId: 'a', type: 'manga', url: '/m', title: `T ${HALF}` } } as Any, 'https://sync.example|u1');
  let sent: Any[] = [];
  cloud.refuses = (body) => ((sent = [...sent, ...(body.externalRepos ?? [])]), false);
  await sync(one);
  one.db.api.listExternalRepos = listExternalRepos;
  assert.deepEqual(sent.map((r) => r.id), ['r', 's']);
  assert.equal(cloud.migrations.size, 1);
  await sync(two);
  assert.deepEqual([titles(two), done(two, 'a')], ['a', 5]);
});

test('L3: 60 000 rows with a damaged one in every hundred', async () => {
  const [one] = await world();
  await add(one, 'a', OLD);
  put(one, [], range(1, 60_000).map((n) => progressRow(n, n % 100 ? {} : { type: null })));
  const from = performance.now();
  await sync(one);
  assert.equal(cloud.progress.size, 59_400);
  for (const b of cloud.batches) assert.ok(b.rows <= UPLOAD_LIMITS.rows);
  assert.ok(performance.now() - from < 15_000);
});
