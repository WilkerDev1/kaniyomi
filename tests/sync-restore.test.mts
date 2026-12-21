/**
 * What a sync does after something was lost, restored or cleared: restored backups, databases that start
 * again, «Borrar historial», and what this device remembers of the sync with a huge library.
 * Two devices with the real sync (see `sync-harness.mts`).
 *
 *   npx tsx tests/sync-restore.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LibraryEntry, ProgressEntry } from '../shared/types.ts';
import { DAY, Device, HOUR, OLD, S, Social, add, api, both, clock, cloud, done, item, later, now, pageOf, range, rawApi, read, runFullSync, settle, signIn, sync, titles, world, type Any } from './sync-harness.mts';

cloud.records = true;
const id = (source: string) => `${source}::/m`;

interface Copy {
  library: LibraryEntry[];
  progress: ProgressEntry[];
}
const backup = (d: Device): Copy => structuredClone({ library: [...d.db.library.values()], progress: [...d.db.progress.values()] });
/** What both restores do: rows keep their old dates, and what is here and newer or finished stays. */
function restore(d: Device, copy: Copy): void {
  d.use();
  const libraryWasEmpty = d.db.library.size === 0;
  for (const e of copy.library) if (!d.db.library.has(e.mediaId)) d.db.library.set(e.mediaId, { ...e });
  for (const p of copy.progress) {
    const here = d.db.progress.get(d.db.key(p));
    if (!here || (!here.completed && here.updatedAt < p.updatedAt)) d.db.progress.set(d.db.key(p), { ...p });
  }
  S.noteRestore({ at: Date.now(), mediaIds: [...new Set([...copy.library, ...copy.progress].map((r) => r.mediaId))], libraryWasEmpty });
}
/** Loses everything the user had here, as a corrupt database does. */
function lose(d: Device): void {
  d.db.library.clear();
  d.db.progress.clear();
}
async function removeAll(d: Device, source: string) {
  d.use();
  await api().deleteHistoryEntry(id(source));
  await api().removeFromLibrary(id(source));
}

/* ───────────── S1 ───────────── */

test('S1: titles removed, synced, restored from a backup and synced: they are back on both devices with what was read', async () => {
  const [one, two] = await both();
  const copy = backup(one);
  await removeAll(one, 'a');
  await settle(one, two);
  assert.equal(titles(two), '');
  later(HOUR);
  restore(one, copy);
  await settle(one, two);
  for (const d of [one, two]) {
    assert.equal(titles(d), 'a', d.name);
    assert.equal(done(d, 'a'), 20, d.name);
  }
  assert.equal(S.readPendingOps().length, 0, 'nothing is left waiting');
});

test('S1: the same without syncing between the removal and the restore', async () => {
  const [one, two] = await both();
  const copy = backup(one);
  await removeAll(one, 'a');
  restore(one, copy);
  await settle(one, two);
  for (const d of [one, two]) assert.deepEqual([titles(d), done(d, 'a')], ['a', 20], d.name);
});

test('S1: on a new device, before its first sync and without a session', async () => {
  const [one, two] = await both();
  const copy = backup(one);
  await removeAll(one, 'a');
  await settle(one, two);
  Social.logout();
  const fresh = new Device('nuevo');
  restore(fresh, copy);
  later(DAY);
  await signIn();
  await settle(fresh, one, two);
  for (const d of [fresh, one, two]) assert.deepEqual([titles(d), done(d, 'a')], ['a', 20], d.name);
});

test('S1: with the sync cut, and restoring twice, it ends the same', async () => {
  const [one, two] = await both();
  const copy = backup(one);
  await removeAll(one, 'a');
  await settle(one, two);
  restore(one, copy);
  cloud.failAfterPush = true;
  one.use();
  assert.equal((await runFullSync()).ok, false);
  cloud.failAfterPush = false;
  restore(one, copy);
  cloud.offline = true;
  assert.equal((await runFullSync()).ok, false);
  cloud.offline = false;
  await settle(one, two);
  for (const d of [one, two]) assert.deepEqual([titles(d), done(d, 'a')], ['a', 20], d.name);
  // Removed after the restore: that decision is newer.
  later(HOUR);
  await removeAll(one, 'a');
  await settle(one, two);
  for (const d of [one, two]) assert.deepEqual([titles(d), done(d, 'a')], ['', 0], d.name);
});

test('S1: a restore never sets back what another device read or marked later', async () => {
  const [one, two] = await both();
  await read(one, 'a', 21, 21, now, 4);
  await settle(one, two);
  const copy = backup(one);
  later(DAY);
  await read(two, 'a', 21, 21, now, 15);
  await read(two, 'a', 22, 24, now);
  await sync(two);
  restore(one, copy);
  later(HOUR);
  two.use();
  await api().deleteHistoryEntry(id('a'), '/a/3');
  await settle(two, one);
  for (const d of [one, two]) {
    assert.equal(done(d, 'a'), 22, d.name);
    assert.equal(pageOf(d, 'a', 21), 15, d.name);
    assert.equal(pageOf(d, 'a', 3), undefined, `${d.name}: marked as unread after the restore`);
  }
});

test('S1: with the history switched off the progress still waits for it', async () => {
  const { syncScreen } = await import('../src/views/settings/sync.tsx');
  const rows = () => (syncScreen.build({ settings: null, app: {} } as Any) as Any[]).flatMap((g) => g.items ?? g.rows ?? []);
  const historySwitch = () => rows().find((r) => r?.title === 'Sincronizar historial y progreso');
  const [one, two] = await both();
  const copy = backup(one);
  await removeAll(one, 'a');
  await settle(one, two);
  one.use();
  historySwitch().onChange(false);
  try {
    restore(one, copy);
    await sync(one);
  } finally {
    one.use();
    historySwitch().onChange(true);
  }
  await settle(one, two);
  for (const d of [one, two]) assert.deepEqual([titles(d), done(d, 'a')], ['a', 20], d.name);
});

test('S1: 6 000 restored titles are noted in little space', async () => {
  const [one] = await world();
  one.use();
  const ids = Array.from({ length: 6_000 }, (_, i) => `apk-manga::eu.kanade.tachiyomi.extension.es.tumangaonline::${4_146_344_224_513_899_730n + BigInt(i % 9)}::/library/manga/${10_000 + i}/un-titulo-cualquiera`);
  S.noteRestore({ at: Date.now(), mediaIds: ids, libraryWasEmpty: false });
  S.noteRestore({ at: Date.now(), mediaIds: ids, libraryWasEmpty: false });
  const size = one.storage.getItem('kaniyomi:sync.pendingOps')?.length ?? 0;
  assert.ok(size > 0 && size < 350_000, `${size} characters`);
  assert.equal(S.readPendingOps().length, 1);
});

/* ───────────── S2 ───────────── */

test('S2: the database is lost and an old copy restored: nothing is deleted from the cloud nor from the other device', async () => {
  const [one, two] = await both();
  const copy = backup(one);
  later(DAY);
  await add(one, 'b');
  await read(one, 'b', 1, 5, now);
  await add(one, 'c');
  await settle(one, two);
  lose(one);
  restore(one, copy);
  await settle(one, two);
  for (const d of [one, two]) {
    assert.equal(titles(d), 'abc', d.name);
    assert.deepEqual([done(d, 'a'), done(d, 'b')], [20, 5], d.name);
  }
});

test('S2: the same when nobody noted the restore, or the user added a title to the empty library', async () => {
  for (const how of ['restore', 'add']) {
    const [one, two] = await both();
    const row = structuredClone(one.db.library.get(id('a'))) as LibraryEntry;
    await add(one, 'b');
    await settle(one, two);
    lose(one);
    if (how === 'restore') one.db.library.set(row.mediaId, row);
    else await add(one, 'c');
    await settle(one, two);
    for (const d of [one, two]) assert.equal(titles(d), how === 'restore' ? 'ab' : 'abc', `${d.name}, ${how}`);
  }
});

test('S2: only some rows are lost: they come back, and what the user removed stays removed', async () => {
  const [one, two] = await both();
  await add(one, 'b');
  await add(one, 'c');
  await settle(one, two);
  one.db.library.delete(id('b'));
  one.use();
  await api().removeFromLibrary(id('c'));
  await settle(one, two);
  for (const d of [one, two]) assert.equal(titles(d), 'ab', d.name);
});

/* ───────────── random ───────────── */

test('removing, restoring and losing databases in any order: both end the same, and never by losing', async () => {
  let seed = 5;
  const random = (n: number) => {
    seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
    return (seed >> 8) % n;
  };
  for (let run = 0; run < 150; run++) {
    const devices = await both();
    let copies = [backup(devices[0])];
    /** Whether the user removed `a` and nobody brought it back later. */
    const log: string[] = [];
    let wanted = true;
    for (let i = 0; i < 9; i++) {
      const at = random(2);
      const d = devices[at];
      later(HOUR);
      const what = random(6);
      if (what === 0) {
        // Every device knows what the others did: the order of the decisions is the user's.
        await settle(...devices);
        await removeAll(d, 'a');
        wanted = false;
        log.push(`${d.name} removes`);
      } else if (what === 1) {
        restore(d, copies[random(copies.length)]);
        wanted = true;
        log.push(`${d.name} restores`);
      } else if (what === 2) {
        // What never reached the cloud has nowhere to come back from.
        await sync(d);
        lose(d);
        log.push(`${d.name} loses all`);
      } else if (what === 3) {
        await add(d, 'b');
        log.push(`${d.name} adds b`);
      } else if (what === 4) {
        copies = [...copies, backup(d)].filter((c) => c.library.some((e) => e.mediaId === id('a')));
        await sync(d);
        log.push(`${d.name} syncs`);
      } else {
        await sync(d);
        log.push(`${d.name} syncs`);
      }
    }
    await settle(...devices, ...devices);
    const story = `${run}: ${log.join(', ')}`;
    assert.equal(titles(devices[0]), titles(devices[1]), story);
    assert.equal(titles(devices[0]).includes('a'), wanted, story);
    for (const d of devices) assert.equal(done(d, 'a'), wanted ? 20 : 0, `${d.name}, ${story}`);
  }
});
