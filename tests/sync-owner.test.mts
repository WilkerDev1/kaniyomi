/**
 * An account signs in on a device that holds the library of another one: nothing goes from one to the other until the
 * user says so. Devices with the real sync (see `sync-harness.mts`).
 *
 *   npx tsx tests/sync-owner.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { M, S, Social, add, api, both, chaptersOf, cloud, done, g, later, migrate, read, runFullSync, settle, signIn, site, sync, tablesOf, titles, type Any, type Device } from './sync-harness.mts';

cloud.records = true;
const { getSyncState, settleLibrary } = await import('../src/views/settings/sync.tsx');
const { createBackup } = await import('../src/views/settings/backups.ts');
const open = () => 'abc'.split('').forEach((s) => site.set(s, chaptersOf(s, 40)));

/* Just enough IndexedDB to keep the copies. */
let copies: Any[] = [];
let full = false;
const request = (result: Any): Any => ({ result });
g.indexedDB = {
  open: () => {
    const req = request({
      close: () => undefined,
      transaction: () => {
        const tx: Any = { error: null };
        tx.objectStore = () => ({
          getAll: () => request(copies.slice()),
          add: (c: Any) => (full ? ((tx.error = new Error('sin espacio')), setTimeout(() => tx.onabort())) : copies.push({ ...c, id: copies.length + 1 }), request(1)),
          delete: (id: number) => ((copies = copies.filter((c) => c.id !== id)), request(undefined)),
        });
        setTimeout(() => tx.error || tx.oncomplete());
        return tx;
      },
    });
    setTimeout(() => req.onsuccess());
    return req;
  },
};
g.CustomEvent ??= class {};
g.dispatchEvent ??= () => true;

const categories = new Map<Device, Any[]>();
function prepare(d: Device) {
  categories.set(d, [{ id: 7, name: 'De Ana', type: 'manga' }]);
  d.db.api.listCategories = async () => categories.get(d);
  d.db.api.deleteCategory = async (id: number) => void categories.set(d, (categories.get(d) as Any[]).filter((c) => c.id !== id));
  d.db.api.createBackup = async () => ({ dataBase64: Buffer.from(titles(d)).toString('base64'), mangaCount: d.db.library.size, animeCount: 0, categoriesCount: 0, bookmarksLeftOut: 0 });
}
const sizes = (user: string) => (({ library, progress }) => [library.size, progress.size])(tablesOf(user));
const tryToSync = (d: Device) => (later(1_000), d.use(), runFullSync());
const other = async (user: string) => (Social.logout(), await signIn(user));

/** `one` has the library of u1 (A, 20 chapters). u2 has C, with 5, from `two`. Now u2 signs in on `one`. */
async function meeting() {
  open();
  copies = [];
  full = false;
  const [one, two] = await both();
  await other('u2');
  two.storage.items.clear();
  two.db.library.clear();
  two.db.progress.clear();
  await add(two, 'c');
  await read(two, 'c', 1, 5);
  await signIn('u2');
  await sync(two);
  assert.deepEqual(sizes('u2'), [1, 5]);
  one.use();
  await signIn('u1');
  await sync(one);
  prepare(one);
  await other('u2');
  return [one, two] as const;
}

test('another account signs in: a sync asks, and until it is answered nothing goes up or down', async () => {
  const [one] = await meeting();
  const pushes = cloud.pushes;
  for (let i = 0; i < 2; i++) {
    const r = await tryToSync(one);
    assert.deepEqual([r.ok, r.asked], [false, true]);
  }
  const { otherLibrary, asking, outcome } = getSyncState();
  assert.deepEqual([otherLibrary?.username, otherLibrary?.owner, otherLibrary?.titles, asking, outcome], ['u2', 'u1', 1, true, null]);
  assert.deepEqual([cloud.pushes, sizes('u2'), titles(one)], [pushes, [1, 5], 'a']);

  // The owner comes back: nothing to ask, and it goes on where it was.
  await other('u1');
  await sync(one);
  assert.deepEqual([titles(one), done(one, 'a'), getSyncState().otherLibrary], ['a', 20, null]);
});

test('«Usar solo lo de esta cuenta»: a copy is kept, this device has only its things, and neither account changes', async () => {
  const [one, two] = await meeting();
  const [ana, luis] = ['u1', 'u2'].map((u) => JSON.stringify([...tablesOf(u).library, ...tablesOf(u).progress]));
  // Removed without a session, and restored: nothing of it may reach the account.
  Social.logout();
  one.use();
  await add(one, 'c');
  await api().removeFromLibrary('c::/m');
  await signIn('u2');
  assert.equal((await tryToSync(one)).asked, true);
  assert.equal((await settleLibrary('replace')).ok, true);
  assert.deepEqual([titles(one), done(one, 'a'), done(one, 'c')], ['c', 0, 5]);
  assert.deepEqual(categories.get(one), []);
  assert.deepEqual(copies.map((c) => [c.kind, c.entries]), [['switch', 1]]);
  assert.deepEqual([getSyncState().otherLibrary, getSyncState().asking], [null, false]);
  assert.deepEqual([S.readPendingOps().length, S.readTombstones().length], [0, 0]);
  await settle(one, two);
  assert.deepEqual(['u1', 'u2'].map((u) => JSON.stringify([...tablesOf(u).library, ...tablesOf(u).progress])), [ana, luis], 'neither lost nor gained anything');

  // And back again.
  await other('u1');
  assert.equal((await tryToSync(one)).asked, true);
  assert.equal((await settleLibrary('replace')).ok, true);
  assert.deepEqual([titles(one), done(one, 'a')], ['a', 20]);
  assert.deepEqual(['u1', 'u2'].map((u) => JSON.stringify([...tablesOf(u).library, ...tablesOf(u).progress])), [ana, luis]);
});

test('«Unir las dos bibliotecas»: the account gets both, and what was removed without a session is not removed from it', async () => {
  const [one, two] = await meeting();
  Social.logout();
  one.use();
  await add(one, 'c');
  await api().removeFromLibrary('c::/m');
  await signIn('u2');
  assert.equal((await tryToSync(one)).asked, true);
  assert.equal((await settleLibrary('join')).ok, true);
  await settle(one, two);
  for (const d of [one, two]) assert.deepEqual([titles(d), done(d, 'a'), done(d, 'c')], ['ac', 20, 5], d.name);
  assert.deepEqual(sizes('u1'), [1, 20], 'the first account keeps its own');
  assert.equal(copies.length, 0);
});

test('without a connection, or without room for the copy, nothing is removed and it can be asked again', async () => {
  const [one] = await meeting();
  assert.equal((await tryToSync(one)).asked, true);
  const mine = JSON.stringify([...one.db.library, ...one.db.progress]);
  cloud.offline = true;
  await assert.rejects(settleLibrary('replace'));
  cloud.offline = false;
  full = true;
  await assert.rejects(settleLibrary('replace'));
  full = false;
  assert.equal(JSON.stringify([...one.db.library, ...one.db.progress]), mine);
  assert.equal(getSyncState().asking, true);
  assert.equal((await settleLibrary('replace')).ok, true);
  assert.equal(titles(one), 'c');
});

test('the app closes while it is being emptied: no account takes what is missing as removed', async () => {
  const [one, two] = await meeting();
  await other('u1');
  await add(one, 'b');
  await read(one, 'b', 1, 3);
  await sync(one);
  // Received here later than they were added: only the notes of this device tell their dates.
  one.db.library.clear();
  one.db.progress.clear();
  one.storage.items.clear();
  await sync(one);
  const dates = () => [...cloud.library.values()].map((r) => ((e) => [e.mediaId, e.addedAt, e.lastUpdatedAt])(JSON.parse(r.data))).sort();
  const before = dates();
  await other('u2');
  assert.equal((await tryToSync(one)).asked, true);
  const { removeFromLibrary } = one.db.api;
  let n = 0;
  one.db.api.removeFromLibrary = async (id: string) => {
    if (++n === 2) throw new Error('se cerró la app');
    return removeFromLibrary(id);
  };
  await assert.rejects(settleLibrary('replace'), /se cerró/);
  one.db.api.removeFromLibrary = removeFromLibrary;
  assert.equal(titles(one).length, 1);
  assert.equal((await tryToSync(one)).asked, true, 'it asks again');

  await other('u1');
  await settle(one);
  assert.deepEqual([titles(one), done(one, 'a'), done(one, 'b')], ['ab', 20, 3], 'the first one has everything back');
  assert.ok([...cloud.library.values()].every((r) => !r.deleted));
  assert.deepEqual(dates(), before, 'with the dates they had');
  await other('u2');
  await sync(two);
  assert.equal(titles(two), 'c');
});

test('what the first account had not sent does not go up later either, after its library was replaced', async () => {
  const [one] = await meeting();
  await other('u1');
  one.use();
  await migrate(one, 'a', 'b');
  assert.ok(S.unsentMigrations(Social.syncPeer()?.account ?? '').length);
  await other('u2');
  assert.equal((await tryToSync(one)).asked, true);
  assert.equal((await settleLibrary('replace')).ok, true);
  await other('u1');
  assert.equal((await tryToSync(one)).asked, true);
  assert.equal((await settleLibrary('replace')).ok, true);
  assert.deepEqual([titles(one), done(one, 'a')], ['a', 20], 'as it is in the account, whole');
});

test('nothing to mix: no question', async () => {
  const [one] = await meeting();
  // The same user through another address of the server.
  await other('u1');
  await Social.login('u1', 'x', 'https://otro.example');
  await sync(one);
  // The first account left nothing here.
  await api().removeFromLibrary('a::/m');
  await api().clearHistory();
  await other('u2');
  await sync(one);
  assert.deepEqual([titles(one), done(one, 'c')], ['c', 5]);
  assert.ok([...cloud.library.values()].every((r) => !r.deleted), 'and what it removed waits no more');
});

test('a device that last synced with 0.4.2, which did not write down whose library it is, asks too', async () => {
  const [one] = await meeting();
  one.storage.items.delete('kaniyomi:sync.owner');
  assert.equal((await tryToSync(one)).asked, true);
  assert.deepEqual([getSyncState().otherLibrary?.owner, titles(one), sizes('u2')], [undefined, 'a', [1, 5]]);
});

test('only history, which counts as an empty library: it is copied before it goes, and automatic copies do not push it out', async () => {
  const [one] = await meeting();
  await other('u1');
  await api().removeFromLibrary('a::/m');
  await other('u2');
  assert.equal((await tryToSync(one)).asked, true);
  assert.equal((await settleLibrary('replace')).ok, true);
  assert.deepEqual(copies.map((c) => c.kind), ['switch']);
  for (let i = 0; i < 5; i++) await createBackup('auto');
  assert.equal(copies.filter((c) => c.kind === 'switch').length, 1);
});

test('the history is cleared while the question waits, and then joined: the account keeps its own', async () => {
  const [one, two] = await meeting();
  assert.equal((await tryToSync(one)).asked, true);
  await read(one, 'c', 1, 2);
  await api().deleteHistoryEntry('c::/m');
  await api().clearHistory();
  assert.equal((await settleLibrary('join')).ok, true);
  await settle(one, two);
  for (const d of [one, two]) assert.equal(done(d, 'c'), 5, d.name);
});

test('a title that was being migrated does not come back with the new library', async () => {
  const [one] = await meeting();
  one.use();
  const [entry] = await api().getLibrary();
  M.startMigration(M.subjectFromMedia({ id: entry.mediaId, ...entry }, entry));
  assert.equal((await tryToSync(one)).asked, true);
  assert.equal((await settleLibrary('replace')).ok, true);
  assert.equal(M.migrationRequestStore.get(), null);
});

test('one single user is never asked: not after a session that 0.4.2 stored without its user', async () => {
  const [one] = await meeting();
  await other('u1');
  one.use();
  one.storage.items.delete('kaniyomi:sync.owner');
  const marks = JSON.parse(one.storage.items.get('kaniyomi:sync.lastSync') as string);
  one.storage.items.set('kaniyomi:sync.lastSync', JSON.stringify({ ...marks, 'https://sync.example|undefined': { library: Date.now(), history: Date.now() } }));
  await sync(one);
});

test('no room to write down the answer: nothing goes up, and it can be asked again', async () => {
  const [one] = await meeting();
  one.storage.items.delete('kaniyomi:sync.log');
  one.storage.items.set('kaniyomi:sync.owner', JSON.stringify({ account: Social.syncPeer()?.account.replace('u2', 'u1') }));
  assert.equal((await tryToSync(one)).asked, true);
  one.storage.quota = 0;
  await assert.rejects(settleLibrary('join'), /espacio/);
  assert.equal((await tryToSync(one)).asked, true);
  assert.deepEqual(sizes('u2'), [1, 5]);
  one.storage.quota = Infinity;
  assert.equal((await settleLibrary('join')).ok, true);
  assert.deepEqual(sizes('u2'), [2, 25]);
});
