/**
 * An account signs in on a device that holds the library of another one: nothing goes from one to the other until the
 * user says so. Devices with the real sync (see `sync-harness.mts`).
 *
 *   npx tsx tests/sync-owner.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { HOUR, M, OLD, S, Social, add, api, both, chaptersOf, cloud, done, g, later, migrate, read, runFullSync, item, settle, signIn, site, sync, tablesOf, titles, world, type Any, type Device } from './sync-harness.mts';

cloud.records = true;
const { getSyncState, isArriving, settleLibrary } = await import('../src/views/settings/sync.tsx');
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
  let id = 7;
  const all = () => categories.get(d) as Any[];
  d.db.api.listCategories = async () => all().map((c) => ({ ...c }));
  // As the core: after the others of its type, and by its order.
  d.db.api.createCategory = async ({ name, type }: Any) => {
    if (all().some((c) => c.name === name && c.type === type)) throw new Error('UNIQUE constraint failed');
    const c = { id: ++id, name, type, sortOrder: all().length, hidden: false };
    categories.set(d, [...all(), c]);
    return c;
  };
  d.db.api.updateCategory = async ({ id: which, ...patch }: Any) => Object.assign(all().find((c) => c.id === which), patch);
  d.db.api.reorderCategories = async (type: string, ids: number[]) => {
    const place = (c: Any) => (ids.includes(c.id) ? ids.indexOf(c.id) : ids.length);
    categories.set(d, [...all().filter((c) => c.type !== type), ...all().filter((c) => c.type === type).sort((a, b) => place(a) - place(b))]);
  };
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

test('«Unir»: friends see nothing of what was joined, not even when the upload is cut; what is read afterwards, they do', async () => {
  for (const cut of [false, true]) {
    const [one] = await meeting();
    await other('u1');
    // These days: old things are never news.
    await add(one, 'b');
    await read(one, 'b', 1, 3);
    await read(one, 'b', 4, 4, Date.now(), 7);
    await sync(one);
    await other('u2');
    assert.equal((await tryToSync(one)).asked, true);
    cloud.news = [];
    if (cut) cloud.failAfterPush = true;
    assert.equal((await settleLibrary('join')).ok, !cut);
    assert.equal(isArriving(), cut, 'cut halfway, it goes on by itself');
    cloud.failAfterPush = false;
    later(HOUR);
    await sync(one);
    assert.equal(isArriving(), false);
    assert.deepEqual([sizes('u2'), cloud.news, S.readPendingOps().length], [[3, 29], [], 0]);
    await read(one, 'b', 4, 5);
    await sync(one);
    assert.deepEqual(cloud.news.sort(), ['✓ /b/4', '✓ /b/5']);
  }
});

test('«Unir» decides nothing else: what the account had removed or marked as unread stays so', async () => {
  const [one, two] = await meeting();
  await other('u1');
  await add(one, 'c');
  await read(one, 'c', 1, 2);
  await sync(one);
  later(HOUR);
  await other('u2');
  two.use();
  await api().deleteHistoryEntry('c::/m', '/c/1');
  await sync(two);
  one.use();
  assert.equal((await tryToSync(one)).asked, true);
  assert.equal((await settleLibrary('join')).ok, true);
  await settle(one, two);
  for (const d of [one, two]) assert.deepEqual([done(d, 'c'), d.db.progress.has('c::/m|/c/1')], [4, false], d.name);
});

test('«Unir» with one half of the sync switched off: the other one is not news either when it goes up', () => {
  const op = { kind: 'joined', at: 5 } as const;
  const left = (library: boolean, history: boolean, half?: 'library' | 'history') => S.restoreLeft({ ...op, half }, { library, history, unread: new Set() });
  assert.deepEqual([left(true, true), left(true, false), left(false, true), left(true, true, 'history'), left(true, false, 'history')], [[], [{ ...op, half: 'history' }], [{ ...op, half: 'library' }], [], [{ ...op, half: 'history' }]]);
});

test('the categories of each account come back as they were: in their order, hidden and empty ones too, also after a cut', async () => {
  const [one] = await meeting();
  await other('u1');
  one.use();
  const names = () => (categories.get(one) as Any[]).map((c) => `${c.name}${c.hidden ? ' (oculta)' : ''}`);
  const make = async (...list: string[]) => {
    for (const name of list) await api().createCategory({ name, type: 'manga' });
  };
  categories.set(one, []);
  await make('Zeta', 'Vacía', 'Beta', 'Alfa');
  await api().updateCategory({ id: (categories.get(one) as Any[])[1].id, hidden: true });
  await add(one, 'b');
  await api().setLibraryCategory('a::/m', 'Alfa');
  await api().setLibraryCategory('b::/m', 'Zeta');
  await sync(one);
  const ana = ['Zeta', 'Vacía (oculta)', 'Beta', 'Alfa'];
  assert.deepEqual(names(), ana);

  await other('u2');
  assert.equal((await tryToSync(one)).asked, true);
  assert.equal((await settleLibrary('replace')).ok, true);
  assert.deepEqual(names(), [], 'the other account does not see them');
  await make('De Luis', 'Otra');

  await other('u1');
  assert.equal((await tryToSync(one)).asked, true);
  // Closed after removing one of those of u2, and asked again.
  const { deleteCategory } = one.db.api;
  let n = 0;
  one.db.api.deleteCategory = async (id: number) => (++n === 2 ? Promise.reject(new Error('se cerró la app')) : deleteCategory(id));
  await assert.rejects(settleLibrary('replace'), /se cerró/);
  one.db.api.deleteCategory = deleteCategory;
  assert.equal((await settleLibrary('replace')).ok, true);
  assert.deepEqual(names(), ana);
  assert.deepEqual([...one.db.library.values()].map((e) => `${e.sourceId} ${e.category}`).sort(), ['a Alfa', 'b Zeta']);

  await other('u2');
  assert.equal((await tryToSync(one)).asked, true);
  assert.equal((await settleLibrary('replace')).ok, true);
  assert.deepEqual(names(), ['De Luis', 'Otra']);
});

/* ───────────── trackers and bookmarks ───────────── */

const T = await import('../src/lib/trackerStore.ts');
const B = await import('../src/lib/bookmarks.ts');
const { asideOf, createKeeper, parseAside } = await import('../src/lib/keeper.ts');
/** The store as it starts with what the storage has now. By `require`: Node 22 gives nothing for an address with `?`. */
function trackersAgain(): typeof T {
  const load = createRequire(import.meta.url);
  delete load.cache[load.resolve('../src/lib/trackerStore.ts')];
  return load('../src/lib/trackerStore.ts') as typeof T;
}
const TRACKERS = 'kaniyomi:trackers.v1';
const BOOKMARKS = 'kaniyomi:bookmarks.v1';

/** What AniList and MyAnimeList are asked: whose token, and whether it writes in a list. `beforeAnswer` runs with each. */
let asked: Array<{ token: string; writes: boolean }> = [];
let beforeAnswer: (url: string) => void | Promise<void> = () => undefined;
const withoutTrackers = g.fetch;
g.fetch = async (url: string, init: Any = {}) => {
  if (!/anilist\.co|myanimelist\.net/.test(url)) return withoutTrackers(url, init);
  const token = String(init.headers?.Authorization ?? '').slice(7);
  asked.push({ token, writes: /SaveMediaListEntry/.test(init.body ?? '') || init.method === 'PATCH' });
  await beforeAnswer(url);
  const json = (body: unknown) => new Response(JSON.stringify(body));
  if (url.includes('oauth2/token')) return json({ access_token: /refresh/.test(init.body) ? 'mal-new' : 'mal-old', refresh_token: 'again', expires_in: /refresh/.test(init.body) ? 3600 : -1e9 });
  if (url.includes('myanimelist')) return json({ id: 5, name: 'ana-mal', title: 'T' });
  const entry = { id: 1, mediaId: 30, status: 'CURRENT', progress: 1, score: 0 };
  return json({ data: { Viewer: { id: 9, name: token, siteUrl: '' }, Media: { id: 30, title: {}, mediaListEntry: null }, SaveMediaListEntry: entry } });
};
const link = (mediaId: string, provider: 'anilist' | 'mal' = 'anilist') => T.importTrackerBindings([{ provider, remoteId: 30, type: 'manga', localMediaId: mediaId }]);
/** Logins, links and bookmarks in use, in one line. */
const inUse = () => [T.getTrackerState().credentials.anilist?.accessToken, Object.keys(T.getTrackerState().bindings).join(), JSON.stringify(B.getBookmarks())];
const NOTHING = [undefined, '', '{}'];
const OF_ANA = ['ana', 'a::/m', '{"a::/m":["/a/3"]}'];

/** As `meeting`, and u1 has a login, a link and a bookmark. */
async function withThings() {
  [asked, beforeAnswer] = [[], () => undefined];
  const devices = await meeting();
  const [one] = devices;
  one.storage.items.delete(BOOKMARKS);
  // The store also lives in memory, with what the tests before this one left to each account.
  for (const user of ['u2', 'u1']) {
    T.trackerKeeper.handOver('nobody', user);
    T.disconnectTracker('anilist');
    T.disconnectTracker('mal');
    T.updateTrackerConfig({ malClientId: '' });
    for (const id of Object.keys(T.getTrackerState().bindings)) for (const p of ['anilist', 'mal'] as const) T.unbindTracker(id, p);
  }
  await T.connectAniList('ana');
  link('a::/m');
  B.toggleChapterBookmark('a::/m', '/a/3');
  assert.deepEqual(inUse(), OF_ANA);
  return devices;
}
const chapterRead = () => T.handleProgressSaved({ mediaId: 'a::/m', itemNumber: 21, completed: true } as Any);
const replace = async (d: Device) => {
  assert.equal((await tryToSync(d)).asked, true);
  assert.equal((await settleLibrary('replace')).ok, true);
};

test('«Usar solo lo de esta cuenta»: logins, links and bookmarks are put aside, and each account finds its own when it comes back', async () => {
  const [one] = await withThings();
  await replace(one);
  assert.deepEqual(inUse(), NOTHING);
  asked = [];
  link('a::/m');
  await chapterRead();
  assert.deepEqual(asked, [], 'reading the same title does not reach the list of the other person');
  assert.ok(!JSON.stringify(T.getTrackerState()).includes('ana'), 'nor a screen or a backup sees it');
  T.unbindTracker('a::/m', 'anilist');
  await T.connectAniList('luis');
  link('c::/m');
  B.toggleChapterBookmark('c::/m', '/c/1');

  await other('u1');
  await replace(one);
  assert.deepEqual(inUse(), OF_ANA);
  await other('u2');
  await replace(one);
  assert.deepEqual(inUse(), ['luis', 'c::/m', '{"c::/m":["/c/1"]}']);
});

test('«Unir», or the same person signing in again: everything stays, and what they had put aside comes back too', async () => {
  const [one] = await withThings();
  await other('u1');
  await sync(one);
  const before = [TRACKERS, BOOKMARKS].map((k) => one.storage.items.get(k));
  Social.logout();
  await signIn('u1');
  await sync(one);
  assert.deepEqual([TRACKERS, BOOKMARKS].map((k) => one.storage.items.get(k)), before, 'not a byte');

  await other('u2');
  await replace(one);
  link('c::/m');
  B.toggleChapterBookmark('c::/m', '/c/1');
  await other('u1');
  await replace(one);
  await other('u2');
  assert.equal((await tryToSync(one)).asked, true);
  assert.equal((await settleLibrary('join')).ok, true);
  assert.deepEqual([inUse()[0], ...inUse().slice(1).map((v) => [...String(v)].sort().join(''))], ['ana', ...['a::/m,c::/m', '{"a::/m":["/a/3"],"c::/m":["/c/1"]}'].map((v) => [...v].sort().join(''))]);
  await chapterRead();
  assert.equal(asked.at(-1)?.token, 'ana', 'and it goes on updating their list');
});

test('«Unir» when both have a login: the one who joins goes on with their own, and the other one finds theirs when they come back', async () => {
  const [one] = await withThings();
  await replace(one);
  await T.connectAniList('luis');
  link('c::/m');
  await other('u1');
  await replace(one);
  await other('u2');
  assert.equal((await tryToSync(one)).asked, true);
  assert.equal((await settleLibrary('join')).ok, true);
  assert.deepEqual([inUse()[0], T.getTrackerState().viewers.anilist?.name], ['luis', 'luis']);
  assert.deepEqual(Object.keys(T.getTrackerState().bindings).sort(), ['a::/m', 'c::/m']);
  asked = [];
  await chapterRead();
  assert.ok(asked.length && asked.every((x) => x.token === 'luis'), 'nothing is written in the list of the other person');
  await other('u1');
  await replace(one);
  assert.equal(inUse()[0], 'ana');
});

test('a title keeps the date it was added in the account, here and after going to another one and back', async () => {
  const [one, two] = await world();
  [one, two].forEach(prepare);
  await add(one, 'a', OLD);
  await sync(one);
  await sync(two);
  const date = (d: Device) => d.db.library.get(item('a').id)?.addedAt;
  assert.deepEqual([date(one), date(two)], [OLD, OLD]);
  const uploads = cloud.pushes;
  await settle(two, one);
  assert.equal(cloud.pushes, uploads, 'receiving it is no news');
  await signIn('u2');
  await replace(two);
  assert.equal(two.db.library.size, 0);
  await other('u1');
  await sync(two);
  assert.equal(date(two), OLD);
});

test('while the library is of another account no login can be added, and it is said why', async () => {
  const { loginsMustWait } = await import('../src/lib/syncOwner.ts');
  const [one] = await withThings();
  assert.match(loginsMustWait() ?? '', /biblioteca de otra cuenta/);
  await replace(one);
  assert.equal(loginsMustWait(), null);
  Social.logout();
  assert.equal(loginsMustWait(), null);
});

test('an empty library asks nothing, and the trackers of whoever left are not used either', async () => {
  const [one] = await withThings();
  await other('u1');
  await api().removeFromLibrary('a::/m');
  await api().clearHistory();
  await other('u2');
  await sync(one);
  assert.deepEqual(inUse(), NOTHING);
});

test('nobody has synced here yet: what there is belongs to the first one who does', async () => {
  const [one] = await withThings();
  one.storage.items.delete('kaniyomi:sync.owner');
  one.storage.items.delete('kaniyomi:sync.lastSync');
  await sync(one);
  assert.deepEqual(inUse(), OF_ANA);
});

test('the app closes at any point of the change: no login is ever in use for the other one, and none is lost', async () => {
  for (const how of ['replace', 'join'] as const) {
    const [one] = await withThings();
    assert.equal((await tryToSync(one)).asked, true);
    const { setItem, removeItem } = one.storage;
    const moments: Array<Map<string, string>> = [];
    const noted = <A extends string[]>(write: (...a: A) => void) => (...a: A) => (write(...a), void moments.push(new Map(one.storage.items)));
    [one.storage.setItem, one.storage.removeItem] = [noted(setItem), noted(removeItem)];
    assert.equal((await settleLibrary(how)).ok, true);
    [one.storage.setItem, one.storage.removeItem] = [setItem, removeItem];
    assert.ok(moments.length > 5, String(moments.length));
    const distinct = [...new Map(moments.map((m) => [[TRACKERS, BOOKMARKS, 'kaniyomi:sync.owner'].map((k) => m.get(k)).join('\n'), m])).values()];
    assert.ok(distinct.length >= 2, how);
    for (const [i, items] of distinct.entries()) {
      for (const back of ['u1', 'u2']) {
        // As it finds the storage when it opens again, with `back` signed in.
        one.storage.items = new Map(items);
        const again = trackersAgain();
        const owner = JSON.parse(items.get('kaniyomi:sync.owner') as string).account.split('|')[1] as string;
        for (const k of [again.trackerKeeper, B.bookmarkKeeper]) assert.equal(k.handOver(owner, back), true);
        const found = [again.getTrackerState().credentials.anilist?.accessToken, Object.keys(B.getBookmarks()).join()];
        // After joining they are of whoever has the library.
        const theirs = how === 'join' && owner === 'u2' ? 'u2' : 'u1';
        assert.deepEqual(found, back === theirs ? ['ana', 'a::/m'] : [undefined, ''], `${how}, moment ${i}, ${back} comes back`);
      }
    }
    one.storage.items = new Map(moments.at(-1));
  }
});

test('both accounts have things and the app closes before the library changes hands: they are never mixed', () => {
  let saved = '{"mine":["luis"],"others":{"ana":["ana"]}}';
  const keeper = createKeeper<string[]>({
    read: () => {
      const { mine, ...aside } = JSON.parse(saved);
      return { mine, ...parseAside(aside, (v) => v as string[]) };
    },
    write: ({ mine, ...aside }) => ((saved = JSON.stringify({ mine, ...asideOf(aside) })), true),
    empty: [],
    join: (mine, theirs) => [...mine, ...theirs],
  });
  const mine = () => JSON.parse(saved).mine;
  assert.ok(keeper.handOver('luis', 'ana'));
  assert.deepEqual(mine(), ['ana']);
  // The library is still said to be of Luis.
  assert.ok(keeper.handOver('luis', 'luis'));
  assert.deepEqual(mine(), ['luis']);
  assert.ok(keeper.handOver('luis', 'ana') && keeper.handOver('luis', 'ana'));
  assert.deepEqual(mine(), ['ana']);
});

test('closed halfway, whoever comes back reads with their own trackers even without syncing', async () => {
  const [one] = await withThings();
  assert.equal((await tryToSync(one)).asked, true);
  const { removeFromLibrary } = one.db.api;
  one.db.api.removeFromLibrary = async () => Promise.reject(new Error('se cerró la app'));
  await assert.rejects(settleLibrary('replace'), /se cerró/);
  one.db.api.removeFromLibrary = removeFromLibrary;
  assert.deepEqual(inUse(), NOTHING);
  await other('u1');
  (await import('../src/lib/syncOwner.ts')).keepWithLibrary();
  assert.deepEqual(inUse(), OF_ANA);
});

test('an update on its way when the account changes: nothing else is sent, and the login renewed meanwhile is not lost', async () => {
  const [one] = await withThings();
  await other('u1');
  T.updateTrackerConfig({ malClientId: 'x' });
  T.startMalAuth();
  await T.finishMalAuth('code');
  link('a::/m', 'mal');
  await other('u2');
  assert.equal((await tryToSync(one)).asked, true);
  asked = [];
  // AniList is about to say what the list has, and MyAnimeList to renew an expired login.
  let answer = () => undefined as void;
  const waiting = new Promise<void>((r) => (answer = r));
  beforeAnswer = () => waiting;
  const update = chapterRead();
  assert.equal((await settleLibrary('replace')).ok, true);
  beforeAnswer = () => undefined;
  answer();
  assert.deepEqual(await update, []);
  assert.ok(asked.length === 2 && asked.every((a) => !a.writes), JSON.stringify(asked));
  assert.deepEqual(inUse(), NOTHING);
  assert.deepEqual(T.getTrackerState().credentials, {});
  await other('u1');
  await replace(one);
  assert.equal(T.getTrackerState().credentials.mal?.accessToken, 'mal-new', 'the old one no longer works');
});

test('no room to put them aside: nothing is removed nor changes hands, and it can be asked again', async () => {
  const [one] = await withThings();
  assert.equal((await tryToSync(one)).asked, true);
  one.storage.quota = 0;
  await assert.rejects(settleLibrary('replace'), /espacio/);
  assert.deepEqual([titles(one), inUse()], ['a', OF_ANA]);
  one.storage.quota = Infinity;
  assert.equal((await settleLibrary('replace')).ok, true);
  assert.deepEqual([titles(one), inUse()], ['c', NOTHING]);
});
