/**
 * What happens while a sync is running: another account signs in, a title is migrated, a chapter is read.
 * Devices with the real sync (see `sync-harness.mts`).
 *
 *   npx tsx tests/sync-races.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OLD, S, Social, add, api, both, chaptersOf, cloud, done, g, item, later, migrate, range, read, runFullSync, settle, signIn, site, sync, tablesOf, titles, world, type Any, type Device } from './sync-harness.mts';

cloud.records = true;
const { UPLOAD_LIMITS } = await import('../src/lib/syncUpload.ts');
const openSources = () => 'abc'.split('').forEach((s) => site.set(s, chaptersOf(s, 40)));
const rawSync = (d: Device) => (later(1_000), d.use(), runFullSync());

/** Runs `job` just before the request number `at` that matches is answered. */
async function during(match: RegExp, at: number, job: () => unknown, run: () => Promise<unknown>) {
  const { fetch } = g;
  let n = 0;
  g.fetch = async (url: string, init: Any) => {
    if (match.test(url) && ++n === at) await job();
    return fetch(url, init);
  };
  try {
    return await run();
  } finally {
    g.fetch = fetch;
  }
}
const small = async (run: () => Promise<void>) => {
  const { rows } = UPLOAD_LIMITS;
  UPLOAD_LIMITS.rows = 5;
  try {
    await run();
  } finally {
    UPLOAD_LIMITS.rows = rows;
  }
};
const sizes = (user: string) => (({ library, progress, migrations }) => [library.size, progress.size, migrations.size])(tablesOf(user));

/* ───────────── H1 · another account signs in ───────────── */

test('H1: another account signs in during any piece of an upload: it gets nothing, and the first one keeps its queue', () =>
  small(async () => {
    openSources();
    for (let piece = 1; ; piece++) {
      const [one] = await both();
      await migrate(one, 'a', 'b');
      await api().removeFromLibrary(item('b').id);
      await add(one, 'c');
      const queued = JSON.stringify(S.readPendingOps());
      const pushes = cloud.pushes;
      const result = (await during(/\/push/, piece, () => signIn('u2'), () => rawSync(one))) as { ok: boolean; text: string };
      if (cloud.pushes - pushes < piece) {
        assert.ok(piece > 5, `${piece} pieces`);
        assert.equal(result.ok, true);
        break;
      }
      assert.equal(result.ok, false, `piece ${piece}`);
      assert.match(result.text, /La sesión cambió/);
      assert.deepEqual(sizes('u2'), [0, 0, 0], `piece ${piece}: nothing reaches the other account`);
      assert.equal(JSON.stringify(S.readPendingOps()), queued, `piece ${piece}: the queue waits for its owner`);
      Social.logout();
      await signIn();
      await sync(one);
      assert.deepEqual([S.readPendingOps().length, titles(one)], [0, 'c']);
      assert.equal(JSON.parse(cloud.library.get(item('c').id)?.data ?? '{}').mediaId, item('c').id);
      assert.equal(cloud.library.get(item('a').id)?.deleted, true);
    }
  }));

test('H1: another account signs in while the download is on its way, or while it is written: nothing more of the first is written', async () => {
  openSources();
  const [one, two] = await both();
  await read(one, 'a', 21, 30);
  await sync(one);
  assert.equal(((await during(/\/snapshot/, 1, () => signIn('u2'), () => rawSync(two))) as { ok: boolean }).ok, false);
  assert.equal(done(two, 'a'), 20, 'nothing received is written');
  assert.deepEqual(sizes('u2'), [0, 0, 0]);

  Social.logout();
  await signIn();
  const { saveProgress } = two.db.api;
  let writes = 0;
  two.db.api.saveProgress = async (e: Any) => {
    if (++writes === 4) await signIn('u2');
    return saveProgress(e);
  };
  try {
    assert.equal((await rawSync(two)).ok, false);
  } finally {
    two.db.api.saveProgress = saveProgress;
  }
  assert.equal(writes, 4);
  assert.deepEqual(sizes('u2'), [0, 0, 0]);
  Social.logout();
  await signIn();
  await settle(one, two);
  assert.equal(done(two, 'a'), 30);
});

test('H1: another account signs in between the two rounds of a sync: what the first one migrated does not go to it', async () => {
  openSources();
  const [one, two] = await both();
  await migrate(one, 'a', 'b');
  await sync(one);
  await read(two, 'a', 25, 26);
  // The first round moves A to B here; the chapters of B are asked for after it.
  const { getChaptersOrEpisodes } = two.db.api;
  two.db.api.getChaptersOrEpisodes = async (...args: [string]) => {
    await signIn('u2');
    return getChaptersOrEpisodes(...args);
  };
  try {
    await rawSync(two);
  } finally {
    two.db.api.getChaptersOrEpisodes = getChaptersOrEpisodes;
  }
  assert.deepEqual(sizes('u2'), [0, 0, 0]);
  assert.ok(!S.readPendingOps().some((op) => op.account?.endsWith('|u2')), 'nothing is queued for the other account');
  Social.logout();
  await signIn();
  await settle(two, one);
  for (const d of [one, two]) assert.deepEqual([titles(d), done(d, 'b')], ['b', 22], d.name);
});

test('H1: a late answer about the first account does not replace the second one, nor close its session', async () => {
  await world();
  for (const answer of [new Response(JSON.stringify({ id: 'u1', username: 'u1' })), new Response('{}', { status: 401 })]) {
    Social.logout();
    await signIn();
    const { fetch } = g;
    g.fetch = async (url: string, init: Any) => {
      if (!url.endsWith('/me')) return fetch(url, init);
      g.fetch = fetch;
      await signIn('u2');
      return answer;
    };
    await Social.fetchMe().catch(() => undefined);
    assert.deepEqual([Social.getSession()?.token, Social.getSession()?.user.id], ['u2', 'u2']);
  }
});
