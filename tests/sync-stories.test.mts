/**
 * Random stories of two and three devices: each with its own clock, and with what happens in the middle of a sync
 * (another account signs in, a title is migrated, a chapter is read, the connection is cut).
 * `RUNS` and `SEED` look further, `ONLY` repeats one story.
 *
 *   npx tsx tests/sync-stories.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DAY, Device, HOUR, S, Social, add, api, both, chaptersOf, clock, cloud, done, g, item, later, migrate, range, read, runFullSync, signIn, site, sync, tablesOf, titles, type Any } from './sync-harness.mts';

cloud.records = true;
'abc'.split('').forEach((s) => site.set(s, chaptersOf(s, 40)));

const readAnywhere = (d: Device) => new Set([...d.db.progress.values()].filter((p) => p.completed).map((p) => p.itemNumber));
/** What a sync asks its device and the server. */
const CALLS = ['getLibrary', 'getProgressPage', 'listExtensions', 'saveProgress', 'deleteProgressRows', 'addToLibrary', 'removeFromLibrary', 'setLibraryCategory'];
const MINUTE = 60_000;

/** `visits`: another account not only signs in, it also syncs on that device before the first one is back. */
async function story(seed: number, visits: boolean): Promise<void> {
  let next = seed;
  const random = (n: number) => {
    next = (next * 1_103_515_245 + 12_345) & 0x7fffffff;
    return (next >> 8) % n;
  };
  random(2);
  Social.logout();
  const devices: Device[] = [...(await both())];
  if (random(2)) {
    devices.push(new Device('tres'));
    await sync(devices[2]);
  }
  const skew = devices.map(() => [0, 0, (random(5) - 2) * 45_000, (random(25) - 12) * HOUR][random(4)]);
  const user = devices.map(() => 'u1');
  const log = [`clocks ${skew.map((ms) => ms / MINUTE)}`];
  const expected = new Set(range(1, 20));
  const told = () => `seed ${seed}${visits ? ' with visits' : ''}: ${log.join(', ')}`;

  const enter = async (d: Device, as: string) => {
    user[devices.indexOf(d)] = as;
    if (Social.getSession()?.token === as) return;
    Social.logout();
    await signIn(as);
  };
  const on = async (d: Device, job: () => Promise<unknown>) => {
    Date.now = () => clock() + skew[devices.indexOf(d)];
    try {
      d.use();
      await enter(d, user[devices.indexOf(d)]);
      await job();
    } finally {
      Date.now = clock;
    }
  };
  /** Syncs, and runs `job` before one of the calls it makes. */
  const syncWith = async (d: Device, job: () => Promise<unknown>) => {
    const real = Object.fromEntries(CALLS.map((m) => [m, d.db.api[m]]));
    const { fetch } = g;
    const at = random(14);
    let calls = 0;
    let started: Promise<unknown> | undefined;
    const back = () => {
      Object.assign(d.db.api, real);
      g.fetch = fetch;
    };
    const step = () => {
      if (calls++ !== at) return;
      back();
      started = job();
    };
    for (const m of CALLS) d.db.api[m] = (...args: Any[]) => (step(), real[m](...args));
    g.fetch = async (url: string, init: Any) => {
      step();
      // Somebody who signs in does it before the answer comes.
      if (started && url.includes('/api/sync/')) await Promise.race([started, new Promise((r) => setTimeout(r, 2))]);
      return fetch(url, init);
    };
    try {
      await runFullSync();
    } finally {
      back();
    }
    await (started ?? job());
  };

  for (let i = 0; i < 14; i++) {
    const d = devices[random(devices.length)];
    const here = titles(d);
    const source = here[random(here.length)];
    const other = 'abc'[random(3)];
    const what = random(20);
    const middle = random(2) === 1;
    const during = (job: () => Promise<unknown>) => on(d, () => (middle ? syncWith(d, job) : job()));
    const when = middle ? ' in a sync' : '';
    later(random(5) * (random(2) ? HOUR : MINUTE));
    if (what < 5 && source && source !== other) {
      log.push(`${d.name} ${source}→${other}${when}`);
      await during(() => migrate(d, source, other));
    } else if (what < 9) {
      log.push(`${d.name} syncs`);
      await on(d, () => runFullSync());
    } else if (what < 12 && source) {
      const n = 21 + random(15);
      log.push(`${d.name} reads ${source}${n}${when}`);
      await during(() => read(d, source, n, n));
      expected.add(n);
    } else if (what === 12 && source) {
      log.push(`${d.name} removes ${source}${when}`);
      await during(() => api().removeFromLibrary(item(source).id));
    } else if (what === 13) {
      log.push(`${d.name} adds ${other}${when}`);
      await during(() => add(d, other));
    } else if (what === 14 && source && source !== other) {
      log.push(`${d.name} copies ${source} to ${other}`);
      await on(d, () => migrate(d, source, other, 'copy'));
    } else if (what === 15) {
      log.push(`${d.name} is cut`);
      cloud.failAfterPush = true;
      await on(d, () => runFullSync());
      cloud.failAfterPush = false;
    } else if (what === 16) {
      d.db.offline = !d.db.offline;
      log.push(`${d.name} sources ${d.db.offline ? 'off' : 'on'}`);
    } else if (what > 16) {
      const as = user[devices.indexOf(d)] === 'u1' ? 'u2' : 'u1';
      log.push(`${d.name} is ${as}${when}`);
      await during(() => enter(d, as));
      if (visits) await on(d, () => runFullSync());
      else if (as === 'u2') {
        assert.deepEqual([tablesOf('u2').library.size, tablesOf('u2').progress.size, tablesOf('u2').migrations.size], [0, 0, 0], `nothing reaches the other account. ${told()}`);
        // Something done with the other account, before it leaves without syncing.
        if (source && random(2)) await on(d, () => read(d, source, 36, 36)).then(() => expected.add(36));
        await enter(d, 'u1');
      }
    }
    // A migration marks the chapters before the last one read. The sync never does.
    if (what < 5 || what === 14) readAnywhere(d).forEach((n) => expected.add(n));
    for (const n of readAnywhere(d)) assert.ok(expected.has(n), `${n} was never read. ${told()}`);
  }

  for (const d of devices) {
    d.db.offline = false;
    d.use();
    await enter(d, 'u1');
  }
  for (let i = 0; i < 6; i++) {
    later(20 * DAY);
    for (const d of devices) await on(d, () => sync(d));
  }
  const [first] = devices;
  if (!log.some((l) => l.includes(' removes '))) assert.notEqual(titles(first), '', `migrating never leaves the library empty. ${told()}`);
  for (const d of devices) {
    assert.equal(titles(d), titles(first), `${d.name}: library. ${told()}`);
    assert.deepEqual([...readAnywhere(d)].sort((a, b) => a - b), [...expected].sort((a, b) => a - b), `${d.name}: read. ${told()}`);
    for (const s of 'abc') assert.equal(done(d, s), done(first, s), `${d.name}: ${s}. ${told()}`);
    d.use();
    assert.equal(S.readPendingOps().filter((op) => !op.account?.endsWith('|u2')).length, 0, `nothing waits. ${told()}`);
  }
  const uploads = cloud.pushes;
  for (const d of devices) await on(d, () => sync(d));
  assert.equal(cloud.pushes, uploads, `nothing left to say. ${told()}`);
}

for (const visits of [false, true]) {
  test(`every device ends the same and nothing read is lost, whatever happens in the middle of a sync${visits ? ', also with two accounts on them' : ''}`, async () => {
    const from = Number(process.env.ONLY ?? process.env.SEED ?? 1);
    const runs = process.env.ONLY ? 1 : Number(process.env.RUNS ?? 60);
    const failed: string[] = [];
    for (let seed = from; seed < from + runs; seed++) await story(seed * 7919, visits).catch((e: Error) => failed.push(`[${seed}] ${e.message}`));
    assert.equal(failed.length, 0, `${failed.length} of ${runs}\n${failed.slice(0, 6).join('\n')}`);
  });
}
