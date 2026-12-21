/**
 * What happens while a sync is running: another account signs in, a title is migrated, a chapter is read.
 * Devices with the real sync (see `sync-harness.mts`).
 *
 *   npx tsx tests/sync-races.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OLD, S, Social, add, api, both, chaptersOf, clock, cloud, done, g, item, later, migrate, pageOf, range, read, runFullSync, settle, signIn, site, sync, tablesOf, titles, world, type Any, type Device } from './sync-harness.mts';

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
  await read(one, 'a', 21, 500);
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
  assert.equal(writes, 200, 'only the batch that was already on its way');
  assert.deepEqual(sizes('u2'), [0, 0, 0]);
  Social.logout();
  await signIn();
  await settle(one, two);
  assert.equal(done(two, 'a'), 500);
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

/* ───────────── M1 · a migration while the sync runs ───────────── */

const chaptersRead = (d: Device) => [...new Set([...d.db.progress.values()].filter((p) => p.completed).map((p) => p.itemNumber))].sort((a, b) => a - b);
const WRITES = ['saveProgress', 'deleteHistoryEntry', 'deleteProgressIfUnchanged', 'deleteProgressRows', 'addToLibrary', 'removeFromLibrary'];
const READS = ['getLibrary', 'getProgressPage', 'listExtensions'];
/** Runs `job` once, before the call number `at` that this device's sync makes to its database. */
function atCall(d: Device, methods: string[], at: number, job: () => void): { calls: number; restore: () => void } {
  const real = Object.fromEntries(methods.map((m) => [m, d.db.api[m]]));
  const seen = { calls: 0, restore: () => void Object.assign(d.db.api, real) };
  for (const m of methods)
    d.db.api[m] = async (...args: Any[]) => {
      if (++seen.calls === at) job();
      return real[m](...args);
    };
  return seen;
}

for (const [what, methods] of [['written', WRITES], ['read', READS]] as const) {
  test(`M1: A→C pressed at any moment while C→A of the other device is being ${what}: nothing read is lost`, async () => {
    openSources();
    for (let at = 1, step = 1; ; at += step) {
      const [one, two] = await both();
      await migrate(one, 'a', 'c');
      await settle(one, two);
      await migrate(one, 'c', 'a');
      await sync(one);
      let migrating: Promise<unknown> | undefined;
      const seen = atCall(two, [...methods], at, () => void (migrating = migrate(two, 'a', 'c')));
      await sync(two);
      seen.restore();
      const started = migrating !== undefined;
      await migrating;
      await settle(two, one, two);
      for (const d of [one, two]) {
        assert.equal(titles(d).length, 1, `${d.name}, call ${at}: ${titles(d)}`);
        assert.deepEqual(chaptersRead(d), range(1, 20), `${d.name}, call ${at}`);
      }
      assert.equal(titles(one), titles(two));
      if (!started) break;
      if (at > 12) step = 7;
    }
  });
}

test('M1: opposite migrations, one of them pressed while the other is being applied', async () => {
  openSources();
  for (let at = 1; ; at += at > 12 ? 7 : 1) {
    const [one, two] = await both();
    await migrate(one, 'a', 'c');
    await sync(one);
    let migrating: Promise<unknown> | undefined;
    const seen = atCall(two, WRITES, at, () => void (migrating = migrate(two, 'a', 'b')));
    await sync(two);
    seen.restore();
    const started = migrating !== undefined;
    await migrating;
    await settle(two, one, two);
    for (const d of [one, two]) assert.deepEqual([titles(d), chaptersRead(d)], [titles(one), range(1, 20)], `${d.name}, call ${at}`);
    if (!started) break;
  }
});

test('M1: mass migration, a restore and syncs at the same time: nobody waits for ever, and the sync does not download again and again', async () => {
  openSources();
  const { restoreTurn } = S;
  const [one, two] = await both();
  await migrate(two, 'a', 'b');
  await sync(two);
  let downloads = 0;
  const { fetch } = g;
  g.fetch = (url: string, init: Any) => ((downloads += Number(url.includes('/snapshot'))), fetch(url, init));
  let going = true;
  let migrations = 0;
  one.use();
  const batch = (async () => {
    while (going) {
      const here = titles(one)[0];
      await migrate(one, here, here === 'a' ? 'c' : 'a');
      migrations++;
      await new Promise((r) => setTimeout(r, 0));
    }
  })();
  const restore = restoreTurn(async () => void (await rawSleep()));
  const result = await Promise.race([rawSync(one), new Promise((r) => setTimeout(() => r('hangs'), 10_000).unref())]);
  going = false;
  await Promise.all([batch, restore]);
  g.fetch = fetch;
  assert.equal((result as { ok: boolean }).ok, true, JSON.stringify(result));
  assert.ok(migrations > 0);
  assert.ok(downloads <= 4, `${downloads} downloads`);
  await settle(one, two, one);
  for (const d of [one, two]) assert.deepEqual(chaptersRead(d), range(1, 20), d.name);
});
const rawSleep = (ms = 20) => new Promise((r) => setTimeout(r, ms));

const MANY = 3_000;
/** `two` has not received a long history of A yet, and has B, that the user is going to migrate. */
async function longDownload() {
  openSources();
  const [one, two] = await both();
  await read(one, 'a', 21, MANY, OLD);
  await sync(one);
  await add(two, 'b', OLD);
  return [one, two] as const;
}

test('M1: a migration asked in the middle of a long download does not wait for the rest of it', async () => {
  const [one, two] = await longDownload();
  const waited: number[] = [];
  let migrating: Promise<unknown> = Promise.resolve();
  const move = (from: string, to: string) => {
    const asked = seen.calls;
    migrating = migrate(two, from, to).then(() => void waited.push(seen.calls - asked));
    return migrating;
  };
  // The second one arrives when the round keeps the turn from the reading on.
  const seen = atCall(two, ['saveProgress'], 100, () => void move('b', 'c').then(() => atCall(two, ['saveProgress'], 100, () => void move('c', 'b'))));
  later(1_000);
  two.use();
  const { ok, text } = (await runFullSync()) as { ok: boolean; text: string };
  await migrating;
  assert.deepEqual([ok, waited.length], [true, 2], text);
  assert.ok(waited[0] <= 200, `the first one waited for ${waited[0]} rows`);
  assert.ok(waited[1] < MANY / 2, `the second one waited for ${waited[1]} rows`);
  assert.match(text.replace(/\D/g, ' '), new RegExp(`\\b${MANY - 20}\\b`), `it counts what every attempt received: ${text}`);
  await settle(two, one);
  for (const d of [one, two]) assert.deepEqual([titles(d), done(d, 'a')], ['ab', MANY], d.name);
});

test('M1: a mass migration during a long download: both end, and it is downloaded at most twice', async () => {
  const [one, two] = await longDownload();
  let downloads = 0;
  const { fetch } = g;
  g.fetch = (url: string, init: Any) => ((downloads += Number(url.includes('/snapshot'))), fetch(url, init));
  let going = true;
  let migrations = 0;
  two.use();
  const batch = (async () => {
    for (; going; migrations++) await migrate(two, migrations % 2 ? 'c' : 'b', migrations % 2 ? 'b' : 'c');
  })();
  const result = await Promise.race([rawSync(two), new Promise((r) => setTimeout(() => r('hangs'), 30_000).unref())]);
  going = false;
  await batch;
  g.fetch = fetch;
  assert.equal((result as { ok: boolean }).ok, true, JSON.stringify(result));
  assert.ok(migrations > 2, `${migrations} migrations`);
  assert.ok(downloads <= 4, `${downloads} downloads`);
  await settle(two, one);
  for (const d of [one, two]) assert.deepEqual([titles(d), done(d, 'a')], [titles(one), MANY], d.name);
});

test('M1: what the sync had to ask is still asked when it gives way after writing that row', async () => {
  openSources();
  const [one, two] = await both();
  await read(one, 'a', 25, 25, Date.now(), 15);
  await settle(one, two);
  // Further on this device, and later but further back on the other one: the later one is written here.
  await read(two, 'a', 25, 25, Date.now(), 19);
  later(60_000);
  await read(one, 'a', 25, 25, Date.now(), 2);
  await read(one, 'a', 26, 400);
  await sync(one);
  await add(two, 'b', OLD);
  let there: unknown[] = [];
  let migrating: Promise<unknown> | undefined;
  const seen = atCall(two, ['saveProgress'], 100, () => void (migrating = migrate(two, 'b', 'c').then(() => (there = [pageOf(two, 'a', 25), done(two, 'a') < 300]))));
  await sync(two);
  seen.restore();
  await migrating;
  assert.deepEqual(there, [2, true], 'migrated after that row was written, and before the rest');
  const asked = S.readSyncStorage(S.SYNC_STORAGE_KEYS.interventions) as Any[];
  assert.deepEqual(asked.filter((i) => i.kind === 'progress-conflict').map((i) => [i.local.position, i.remote.position]), [[19, 2]]);
});

test('M1: a migration that has to wait for the sync says so, and goes on', async () => {
  openSources();
  const { M, HISTORY_FLAGS, plan } = await import('./sync-harness.mts');
  const [one] = await both();
  one.use();
  const p = await plan(one, 'a', 'b');
  let free: () => void = () => undefined;
  const busy = S.databaseTurn(() => new Promise<void>((r) => (free = r)));
  const said: string[] = [];
  const outcome = M.applyMigration(p, HISTORY_FLAGS, 'migrate', (done, total) => said.push(`${done}/${total}`), () => said.push('waits'));
  await rawSleep(500);
  assert.deepEqual(said, ['waits']);
  free();
  await busy;
  assert.equal((await outcome).oldRemoved, true);
  assert.ok(said.length > 2);
  const quiet: string[] = [];
  await M.applyMigration(await plan(one, 'b', 'a'), HISTORY_FLAGS, 'migrate', undefined, () => quiet.push('waits'));
  assert.deepEqual(quiet, [], 'not when nobody is writing');
});

test('a title removed while the sync of a fast clock runs: added again later on the other device, it stays', async () => {
  openSources();
  const HOURS = 5 * 3_600_000;
  let sent = 0;
  for (let at = 1, inTime = true; inTime; at++) {
    const [one, two] = await both();
    const fast = async (job: () => Promise<unknown>) => {
      Date.now = () => clock() + HOURS;
      try {
        await job();
      } finally {
        Date.now = clock;
      }
    };
    let removing: Promise<unknown> | undefined;
    const seen = atCall(two, READS, at, () => void (removing = api().removeFromLibrary(item('a').id)));
    await fast(() => sync(two));
    seen.restore();
    inTime = removing !== undefined;
    if (!inTime) break;
    await removing;
    if (!cloud.library.get(item('a').id)?.deleted) {
      // Too late for that round: it goes in the next one.
      await fast(() => sync(two));
      await sync(one);
      assert.deepEqual([titles(one), titles(two)], ['', ''], `call ${at}`);
      continue;
    }
    sent++;
    await sync(one);
    assert.equal(titles(one), '', `call ${at}`);
    later(60_000);
    await add(one, 'a');
    await sync(one);
    later(10 * HOURS);
    await fast(() => sync(two));
    await sync(one);
    assert.deepEqual([titles(one), titles(two)], ['a', 'a'], `call ${at}`);
  }
  assert.ok(sent > 0);
});

/* ───────────── M2 · a chapter read while the sync deletes ───────────── */

test('M2: «Borrar historial» arrives while chapters are being read: what is read stays, on both devices', async () => {
  for (const methods of [READS, WRITES]) {
    for (let at = 1; ; at++) {
      const [one, two] = await both();
      later(1_000);
      one.use();
      await api().clearHistory('manga');
      await sync(one);
      let reading: Promise<unknown> | undefined;
      const seen = atCall(two, methods, at, () => {
        seen.restore();
        reading = read(two, 'a', 5, 5, Date.now()).then(() => read(two, 'a', 25, 25, Date.now()));
      });
      await sync(two);
      seen.restore();
      const started = reading !== undefined;
      await reading;
      await settle(two, one);
      for (const d of [one, two]) assert.deepEqual(chaptersRead(d), started ? [5, 25] : [], `${d.name}, ${methods[0]} ${at}`);
      if (!started) break;
    }
  }
});

test('M2: clearing a history of 50 000 chapters takes a few calls', async () => {
  const [one, two] = await world();
  await add(one, 'a', OLD);
  await read(one, 'a', 1, 50_000, OLD);
  await settle(one, two);
  later(1_000);
  one.use();
  await api().clearHistory('manga');
  await sync(one);
  const seen = atCall(two, WRITES, Infinity, () => undefined);
  await sync(two);
  seen.restore();
  assert.equal(two.db.progress.size, 0);
  assert.ok(seen.calls <= 60, `${seen.calls} calls`);
});
