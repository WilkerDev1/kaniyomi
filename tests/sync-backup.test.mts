/**
 * Restoring a backup and syncing, with the real `restoreTachibk` and `restoreBackupFile`: signed in or not,
 * stopped halfway, twice, over a lost database, with a sync in the middle and with 5 000 titles.
 * Two devices with the real sync (see `sync-harness.mts`).
 *
 *   npx tsx tests/sync-backup.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { ExtensionMeta, LibraryEntry, ProgressEntry } from '../shared/types.ts';
import { DAY, Device, HOUR, OLD, S, Social, add, api, both, cloud, done, item, later, now, pageOf, range, read, rowOf, runFullSync, settle, signIn, sync, titles, world } from './sync-harness.mts';

cloud.records = true;
const { restoreBackupFile, RestoreStopped } = await import('../src/lib/backup.ts');
const { restoreTachibk } = await import('../src/views/settings/backups.ts');
const id = (source: string) => `${source}::/m`;

interface Copy {
  library: LibraryEntry[];
  progress: ProgressEntry[];
}
const backup = (d: Device): Copy => structuredClone({ library: [...d.db.library.values()], progress: [...d.db.progress.values()] });
type Kind = '.tachibk' | '.json';
const KINDS: Kind[] = ['.tachibk', '.json'];
async function restore(d: Device, kind: Kind, copy: Copy, extensions: Array<Pick<ExtensionMeta, 'id' | 'type'>> = []) {
  d.use();
  const file = new Blob([JSON.stringify({ format: 'kaniyomi-backup', version: 1, ...copy })]);
  return kind === '.json' ? restoreBackupFile(file, 'copia.json', async () => undefined) : restoreTachibk(file, 'copia.tachibk', extensions);
}
function lose(d: Device): void {
  d.db.library.clear();
  d.db.progress.clear();
}
async function removeAll(d: Device, source: string) {
  d.use();
  await api().deleteHistoryEntry(id(source));
  await api().removeFromLibrary(id(source));
}
const same = (devices: Device[], library: string, read: number, why = '') => {
  for (const d of devices) assert.deepEqual([titles(d), done(d, 'a')], [library, read], `${d.name} ${why}`);
};
/** Devices with A removed everywhere, and the copy from before. */
async function removedEverywhere() {
  const [one, two] = await both();
  const copy = backup(one);
  await removeAll(one, 'a');
  await settle(one, two);
  same([one, two], '', 0);
  later(HOUR);
  return { one, two, copy };
}

for (const kind of KINDS) {
  test(`${kind}: signed in, what had been removed is back on both devices`, async () => {
    const { one, two, copy } = await removedEverywhere();
    cloud.news = [];
    const s = await restore(one, kind, copy);
    assert.deepEqual([...s.restoredIds], [id('a')]);
    await settle(one, two);
    assert.deepEqual(cloud.news, [], 'friends do not see it as just added');
    same([one, two], 'a', 20);
    assert.equal(S.readPendingOps().length, 0, 'nothing is left waiting');
    assert.equal(rowOf(one, 'a', 5)?.updatedAt, copy.progress[4].updatedAt, 'with the dates of the copy');
  });

  test(`${kind}: into another account, with what was read these days: no news for its friends, until something is read`, async () => {
    const [one] = await world();
    await add(one, 'a');
    await read(one, 'a', 1, 3);
    await read(one, 'a', 4, 4, Date.now(), 7);
    const copy = backup(one);
    lose(one);
    later(HOUR);
    await restore(one, kind, copy);
    await sync(one);
    assert.deepEqual([cloud.library.size, cloud.progress.size, cloud.news], [1, 4, []]);
    await read(one, 'a', 4, 4);
    await sync(one);
    assert.deepEqual(cloud.news, ['✓ /a/4']);
  });

  test(`${kind}: signed out, and signing in later`, async () => {
    const { one, two, copy } = await removedEverywhere();
    Social.logout();
    const fresh = new Device('nuevo');
    for (const d of [fresh, one]) await restore(d, kind, copy);
    later(DAY);
    await signIn();
    await settle(fresh, one, two);
    same([fresh, one, two], 'a', 20);
  });

  test(`${kind}: twice in a row, with a sync that is cut in between`, async () => {
    const { one, two, copy } = await removedEverywhere();
    await restore(one, kind, copy);
    await restore(one, kind, copy);
    cloud.failAfterPush = true;
    assert.equal((await runFullSync()).ok, false);
    cloud.failAfterPush = false;
    await restore(one, kind, copy);
    await settle(one, two);
    same([one, two], 'a', 20);
    const uploads = cloud.pushes;
    await settle(one, two);
    assert.equal(cloud.pushes, uploads, 'nothing goes around again');
    later(HOUR);
    await removeAll(two, 'a');
    await settle(two, one);
    same([one, two], '', 0, 'removed after the restore');
  });

  test(`${kind}: over a lost database with an old copy, nothing is deleted from the cloud`, async () => {
    const [one, two] = await both();
    const copy = backup(one);
    later(DAY);
    await add(one, 'b');
    await read(one, 'a', 21, 25, now);
    await settle(one, two);
    lose(one);
    assert.equal((await restore(one, kind, copy)).libraryWasEmpty, true);
    await settle(one, two);
    same([one, two], 'ab', 25);
  });

  test(`${kind}: what another device read or removed later still counts`, async () => {
    const [one, two] = await both();
    await add(one, 'b');
    await read(one, 'a', 21, 21, now, 4);
    await settle(one, two);
    const copy = backup(one);
    await removeAll(one, 'a');
    await restore(one, kind, copy);
    later(HOUR);
    await read(two, 'a', 21, 21, now, 15);
    await removeAll(two, 'b');
    await settle(two, one);
    same([one, two], 'a', 20);
    for (const d of [one, two]) assert.equal(pageOf(d, 'a', 21), 15, d.name);
  });

  test(`${kind}: a sync waits for the restore instead of undoing the half that is written`, async () => {
    const { one, two, copy } = await removedEverywhere();
    const syncs: Array<Promise<{ ok: boolean }>> = [];
    one.db.beforeWrite = async () => {
      if (syncs.length > 3) return;
      syncs.push(runFullSync());
      await new Promise((r) => setTimeout(r, 20));
    };
    one.use();
    // One that had already read the database when the restore started.
    const { getLibrary } = one.db.api;
    let restoring: Promise<unknown> | undefined;
    one.db.api.getLibrary = async () => {
      const rows = await getLibrary();
      one.db.api.getLibrary = getLibrary;
      restoring = restore(one, kind, copy);
      await new Promise((r) => setTimeout(r, 20));
      return rows;
    };
    assert.equal((await runFullSync()).ok, true);
    await restoring;
    for (const s of syncs) assert.equal((await s).ok, true);
    await settle(one, two);
    same([one, two], 'a', 20);
  });

  test(`${kind}: 5 000 titles and 20 000 chapters that had been removed`, async () => {
    const [one, two] = await world();
    const copy: Copy = { library: [], progress: [] };
    for (let i = 0; i < 5_000; i++) {
      const [mediaId, url] = [`a::/t/${i}`, `/t/${i}`];
      copy.library.push({ mediaId, sourceId: 'a', type: 'manga', url, title: `Título ${i}`, category: 'Default', addedAt: OLD, lastUpdatedAt: OLD });
      for (const n of range(1, 4)) copy.progress.push({ mediaId, sourceId: 'a', type: 'manga', mediaTitle: `Título ${i}`, mediaUrl: url, itemUrl: `${url}/${n}`, itemName: `${n}`, itemNumber: n, position: 0, total: 0, completed: true, updatedAt: OLD + n });
      cloud.library.set(mediaId, { at: now, deleted: true, data: '' });
    }
    later(HOUR);
    const from = performance.now();
    await restore(one, kind, copy);
    await settle(one, two);
    for (const d of [one, two]) assert.deepEqual([d.db.library.size, d.db.progress.size], [5_000, 20_000], d.name);
    assert.ok(performance.now() - from < 20_000, `${Math.round(performance.now() - from)} ms`);
    assert.ok([...one.storage.items.values()].reduce((n, v) => n + v.length, 0) < 3_000_000);
  });
}

test('.json stopped halfway: what was written stays on every device, and the rest arrives with the second try', async () => {
  const [one, two] = await both();
  for (const s of ['b', 'c']) await add(one, s, OLD);
  await settle(one, two);
  const copy = backup(one);
  for (const s of ['a', 'b', 'c']) await removeAll(one, s);
  await settle(one, two);
  same([one, two], '', 0);
  later(HOUR);
  // The disk fills up at the seventh chapter; then, at the second title.
  let left = 3 + 7;
  one.db.beforeWrite = () => {
    if (!left--) throw new Error('database or disk is full');
  };
  await assert.rejects(restore(one, '.json', copy), (err) => err instanceof RestoreStopped && err.restoredIds.length === 3);
  one.db.beforeWrite = () => undefined;
  await settle(one, two);
  same([one, two], 'abc', 7);
  await restore(one, '.json', copy);
  await settle(one, two);
  same([one, two], 'abc', 20);
});

test('.json that restores nothing: what was removed stays removed everywhere, and the note of an earlier restore is still there', async () => {
  for (const fail of ['disk I/O error', 'fila rara']) {
    const { one, two, copy } = await removedEverywhere();
    const { addToLibrary, saveProgress } = one.db.api;
    const broken = async () => {
      throw new Error(fail);
    };
    Object.assign(one.db.api, { addToLibrary: broken, saveProgress: broken });
    await restore(one, '.json', copy).catch(() => undefined);
    Object.assign(one.db.api, { addToLibrary, saveProgress });
    assert.equal(S.readPendingOps().length, 0, fail);
    await settle(one, two);
    same([one, two], '', 0, fail);

    // One that works, and another that does not before the next sync.
    later(HOUR);
    await restore(one, '.json', copy);
    const noted = JSON.stringify(S.readPendingOps());
    lose(one);
    later(HOUR);
    Object.assign(one.db.api, { addToLibrary: broken, saveProgress: broken });
    await restore(one, '.json', copy).catch(() => undefined);
    Object.assign(one.db.api, { addToLibrary, saveProgress });
    assert.equal(JSON.stringify(S.readPendingOps()), noted, fail);
  }
});

test('.json with the app closed halfway: nobody was told, and what was written stays', async () => {
  const { one, two, copy } = await removedEverywhere();
  // What is on the disk at that moment; the other one goes on by itself.
  const again = new Device('uno');
  let left = 1 + 7;
  one.db.beforeWrite = () => {
    if (left--) return;
    again.db.library = structuredClone(one.db.library);
    again.db.progress = structuredClone(one.db.progress);
    again.storage.items = new Map(one.storage.items);
  };
  await restore(one, '.json', copy);
  assert.equal(done(again, 'a'), 7);
  await settle(again, two);
  same([again, two], 'a', 7);
});

test('a .tachibk that fails restores nothing, and the sync goes on as before', async () => {
  const { one, two, copy } = await removedEverywhere();
  one.db.api.restoreBackup = async () => {
    throw new Error('La base de datos está ocupada y no se restauró nada');
  };
  await assert.rejects(restore(one, '.tachibk', copy), /no se restauró nada/);
  await add(one, 'b');
  await settle(one, two);
  same([one, two], 'b', 0);
});

test('.tachibk: the titles that go to an installed extension are noted with the id they got', async () => {
  const source = 'apk-manga::eu.x::77';
  const [one, two] = await world();
  await add(one, 'a', OLD);
  const [entry] = one.db.library.values();
  const moved = `${source}::/m`;
  const old = 'backup:77';
  const copy: Copy = {
    library: [{ ...entry, sourceId: old, mediaId: `${old}::/m` }],
    progress: range(1, 5).map((n) => ({ ...entry, sourceId: old, mediaId: `${old}::/m`, mediaTitle: 'Título', mediaUrl: '/m', itemUrl: `/${n}`, itemName: `${n}`, itemNumber: n, position: 0, total: 0, completed: true, updatedAt: OLD + n })),
  };
  await removeAll(one, 'a');
  // Both had it from the extension, and it was removed.
  cloud.library.set(moved, { at: now, deleted: true, data: '' });
  later(HOUR);
  const s = await restore(one, '.tachibk', copy, [{ id: source, type: 'manga' }]);
  assert.deepEqual([...s.restoredIds], [moved]);
  await settle(one, two);
  for (const d of [one, two]) assert.deepEqual([[...d.db.library.keys()], d.db.progress.size], [[moved], 5], d.name);
});

test('two versions of a chapter join in the sync as they do in a restore', () => {
  const { rows } = JSON.parse(readFileSync(new URL('./restore-progress-vectors.json', import.meta.url), 'utf8')) as { rows: Array<[string, ...Array<[number, number, boolean, number]>]> };
  const row = ([position, total, completed, updatedAt]: [number, number, boolean, number]) => ({ mediaId: id('a'), sourceId: 'a', type: 'manga', mediaTitle: item('a').title, mediaUrl: '/m', itemUrl: '/1', itemName: '1', itemNumber: 1, position, total, completed, updatedAt }) as ProgressEntry;
  for (const [name, here, copy, expected] of rows) {
    for (const [x, y] of [[here, copy], [copy, here]]) {
      const m = S.mergeProgressEntries(row(x), row(y));
      assert.deepEqual([m.position, m.total, m.completed, m.updatedAt], expected, name);
    }
  }
});
