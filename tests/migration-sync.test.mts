/**
 * Migrating titles on devices that sync: the real `applyMigration` and the real `runFullSync` (which runs
 * `reconcileSyncState`), on two devices with their own database and storage, against a server that
 * merges like `sync-server/src/db.rs` (see `sync-harness.mts`). Nothing read may be lost, whatever the order.
 * Everything runs twice: with the server before migration records, and with the one that keeps them.
 * Sources never answer here; `sync-migrations.test.mts` covers what needs them.
 *
 *   npx tsx tests/migration-sync.test.mts
 */
import { test as run } from 'node:test';
import assert from 'node:assert/strict';
import type { LibraryEntry, ProgressEntry } from '../shared/types.ts';
import { DAY, HISTORY_FLAGS, HOUR, M, OLD, S, Social, add, api, both, clock, cloud, done, later, migrate, now, pageOf, plan, range, read, rowOf, runFullSync, settle, signIn, sync, titles, world, type Any, type Device } from './sync-harness.mts';

const test = (name: string, job: () => Promise<void>): void => {
  for (const records of [false, true]) {
    void run(`${name} (${records ? 'server with records' : 'server before them'})`, async () => {
      cloud.records = records;
      await job();
    });
  }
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
