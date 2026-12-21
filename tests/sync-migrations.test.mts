/**
 * Migration records: what each device does with the migrations of the others. Two devices with the real
 * `applyMigration` and `runFullSync` against a server that keeps the records (see `sync-harness.mts`).
 * Both devices must end with the same library and with everything that was read.
 *
 *   npx tsx tests/sync-migrations.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DAY, Device, HOUR, M, OLD, S, Social, add, api, both, chaptersOf, clock, cloud, done, item, later, migrate, now, pageOf, range, rawApi, read, rowOf, runFullSync, settle, signIn, site, sync, tablesOf, titles, world, type Any } from './sync-harness.mts';

cloud.records = true;
const { settleLibrary } = await import('../src/views/settings/sync.tsx');

/** `n` chapters in every source, unless given. */
function open(lists: Record<string, number> = { a: 40, b: 40, c: 40 }): void {
  site.clear();
  for (const [source, n] of Object.entries(lists)) site.set(source, chaptersOf(source, n));
}
async function pair(lists?: Record<string, number>) {
  open(lists);
  return both();
}
const id = (source: string) => `${source}::/m`;
/** Chapters finished in any title of this device. */
const readAnywhere = (d: Device) => new Set([...d.db.progress.values()].filter((p) => p.completed).map((p) => p.itemNumber));
/** Rows of a title the server would still give to a device. */
const inCloud = (source: string, user = 'u1') =>
  [...tablesOf(user).progress.values()].map((r) => JSON.parse(r.data)).filter((p) => p.mediaId === id(source) && (p.completed || p.position > 0)).length;
const progressOf = (d: Device, source: string) => [...d.db.progress.values()].filter((p) => p.sourceId === source).length;

/** Both have only `source` in the library, with these chapters, and nothing under any other title. */
function endsIn(devices: readonly Device[], source: string, chapters: number[], story = '') {
  for (const d of devices) {
    assert.equal(titles(d), source, `${d.name}: library ${story}`);
    assert.deepEqual([...readAnywhere(d)].sort((a, b) => a - b), chapters, `${d.name}: read ${story}`);
    assert.equal(done(d, source), chapters.length, `${d.name}: in ${source} ${story}`);
    for (const other of 'abc'.replace(source, '')) assert.equal(progressOf(d, other), 0, `${d.name}: left under ${other} ${story}`);
  }
  for (const other of 'abc'.replace(source, '')) assert.equal(inCloud(other), 0, `the server still has ${other} ${story}`);
}

/* ───────────── 1 · without a session ───────────── */

test('1: migrated without a session, the old title does not come back when signing in', async () => {
  const [one, two] = await pair();
  Social.logout();
  await migrate(one, 'a', 'b');
  later(DAY);
  await signIn();
  await settle(one, two);
  endsIn([one, two], 'b', range(1, 20));
});

test('1: the same on a device that never had this account, which has read further in the old title', async () => {
  open();
  const [one, two] = await world();
  await add(two, 'a', OLD);
  await read(two, 'a', 1, 25, OLD);
  await sync(two);
  Social.logout();
  await add(one, 'a', OLD);
  await read(one, 'a', 1, 20, OLD);
  await migrate(one, 'a', 'b');
  await signIn();
  await settle(one, two);
  endsIn([one, two], 'b', range(1, 25));
});

test('5: friends see neither the title nor its chapters as something new, only what is really read or added later', async () => {
  for (const signedOut of [false, true]) {
    const [one, two] = await pair();
    // Read these days: old enough to be in B with its date, recent enough to be news.
    await read(one, 'a', 21, 23, now);
    await settle(one, two);
    await read(two, 'a', 24, 24, now);
    cloud.news = [];
    if (signedOut) Social.logout();
    await migrate(one, 'a', 'b');
    if (signedOut) await signIn();
    await settle(one, two, one);
    for (const d of [one, two]) assert.equal(done(d, 'b'), 24, d.name);
    assert.deepEqual(cloud.news.filter((n) => n !== '✓ /a/24'), [], 'after migrating');
    cloud.news = [];
    later(HOUR);
    await read(one, 'b', 25, 25, now);
    await add(one, 'c');
    await sync(one);
    assert.deepEqual(cloud.news.sort(), ['+ c::/m', '✓ /b/25']);
  }
});

test('1: with the sources offline nothing is lost, and the old title leaves the library anyway', async () => {
  const [one, two] = await pair({});
  Social.logout();
  await migrate(one, 'a', 'b');
  await signIn();
  await settle(one, two);
  endsIn([one, two], 'b', range(1, 20));
});

test('1: migrated and then removed without a session: the old title does not come back', async () => {
  const [one, two] = await pair();
  Social.logout();
  await migrate(one, 'a', 'b');
  later(HOUR);
  one.use();
  await api().removeFromLibrary(id('b'));
  await signIn();
  await settle(one, two);
  for (const d of [one, two]) assert.equal(titles(d), '', d.name);
});

/* ───────────── 2 · two devices, two sources ───────────── */

for (const first of ['uno', 'dos'] as const) {
  test(`2: A→B on one device and A→C on the other, «${first}» syncs first: one stays, with what both had`, async () => {
    const [one, two] = await pair();
    await migrate(one, 'a', 'b');
    await read(one, 'b', 21, 22, now);
    await read(one, 'b', 30, 30, now, 7);
    later(HOUR);
    await migrate(two, 'a', 'c');
    await read(two, 'c', 24, 25, now);
    await settle(...(first === 'uno' ? [one, two] : [two, one]), one, two);
    // The latest decision wins, on every device.
    for (const d of [one, two]) {
      assert.equal(titles(d), 'c', d.name);
      assert.deepEqual([...readAnywhere(d)].sort((a, b) => a - b), [...range(1, 22), 24, 25], d.name);
      assert.equal(done(d, 'c'), 24, d.name);
      assert.equal(pageOf(d, 'c', 30), 7, `${d.name}: the page`);
      assert.equal(progressOf(d, 'a') + progressOf(d, 'b'), 0, d.name);
    }
    assert.equal(inCloud('a') + inCloud('b'), 0);
  });
}

test('2: the source of the one that stays does not answer: the other one is not hidden, and leaves Historial when it does', async () => {
  const [one, two] = await pair();
  await migrate(one, 'a', 'b');
  await read(one, 'b', 21, 23, now);
  later(HOUR);
  await migrate(two, 'a', 'c');
  site.delete('c');
  await settle(one, two);
  for (const d of [one, two]) {
    assert.equal(titles(d), 'c', d.name);
    // 21 to 23 are only there: nobody can tell yet which chapters of C they are.
    assert.equal(done(d, 'b'), 23, d.name);
    assert.equal(done(d, 'c'), 20, d.name);
  }
  open();
  later(DAY);
  await settle(one, two);
  endsIn([one, two], 'c', range(1, 23));
});

test('2: the one that stays has a source this device lacks: the other device moves the chapters', async () => {
  const [one, two] = await pair();
  one.db.sources.delete('c');
  await migrate(one, 'a', 'b');
  await read(one, 'b', 21, 23, now);
  later(HOUR);
  await migrate(two, 'a', 'c');
  await sync(two);
  await sync(one);
  assert.equal(titles(one), 'c');
  assert.deepEqual([...readAnywhere(one)].length, 23, 'nothing hidden meanwhile');
  await settle(two, one);
  endsIn([one, two], 'c', range(1, 23));
});

test('2: with the category, the bookmarks and the tracker of each', async () => {
  const [one, two] = await pair();
  const Bookmarks = await import('../src/lib/bookmarks.ts');
  await migrate(one, 'a', 'b');
  later(HOUR);
  one.use();
  await rawApi().setLibraryCategory(id('b'), 'Favoritos');
  assert.ok(Bookmarks.toggleChapterBookmark(id('b'), '/b/7'));
  later(HOUR);
  two.use();
  assert.ok(Bookmarks.toggleChapterBookmark(id('a'), '/a/9'));
  await migrate(two, 'a', 'c');
  await settle(one, two, one, two);
  endsIn([one, two], 'c', range(1, 20));
  for (const d of [one, two]) assert.equal(d.db.library.get(id('c'))?.category, 'Favoritos', d.name);
  one.use();
  assert.deepEqual(Bookmarks.getBookmarks()[id('c')], ['/c/7']);
  assert.equal(Bookmarks.getBookmarks()[id('b')], undefined);
  two.use();
  assert.deepEqual(Bookmarks.getBookmarks()[id('c')], ['/c/9']);
});

test('4: bookmarks and tracker of a device that did not migrate follow the title', async () => {
  const [one, two] = await pair();
  const Bookmarks = await import('../src/lib/bookmarks.ts');
  const Trackers = await import('../src/lib/trackerStore.ts');
  await migrate(one, 'a', 'b');
  await sync(one);
  two.use();
  assert.ok(Bookmarks.toggleChapterBookmark(id('a'), '/a/9'));
  await Trackers.bindTracker(id('a'), { provider: 'anilist', remoteId: 5, title: 'Título', type: 'manga' } as Any);
  await sync(two);
  assert.deepEqual(Bookmarks.getBookmarks(), { [id('b')]: ['/b/9'] });
  assert.deepEqual([Trackers.bindingsFor(id('a')).length, Trackers.bindingsFor(id('b')).length], [0, 1]);
});

/* ───────────── 3 · chains ───────────── */

for (const later3 of ['A→B', 'B→C'] as const) {
  test(`3: A→B on one device and B→C on the other (${later3} is the later one): everything ends in C`, async () => {
    for (const order of [0, 1]) {
      const [one, two] = await pair();
      await add(one, 'b', OLD);
      await read(one, 'b', 21, 23, OLD);
      await settle(one, two);
      if (later3 === 'B→C') await migrate(one, 'a', 'b');
      later(HOUR);
      await migrate(two, 'b', 'c');
      later(HOUR);
      if (later3 === 'A→B') await migrate(one, 'a', 'b');
      const devices = order ? [one, two] : [two, one];
      await settle(...devices, ...devices);
      endsIn([one, two], 'c', range(1, 23), `order ${order}`);
    }
  });
}

test('A→B→C on one device while the other still has A', async () => {
  const [one, two] = await pair();
  await migrate(one, 'a', 'b');
  await sync(one);
  await migrate(one, 'b', 'c');
  await sync(one);
  await read(two, 'a', 21, 21, now);
  await settle(two, one);
  endsIn([one, two], 'c', range(1, 21));
});

/* ───────────── 4 · the other device keeps reading the old title ───────────── */

test('4: what another device reads in A after the migration reaches B', async () => {
  const [one, two] = await pair();
  later(HOUR);
  await migrate(one, 'a', 'b');
  await sync(one);
  later(3 * DAY);
  await read(two, 'a', 21, 23, now);
  await read(two, 'a', 24, 24, now, 9);
  await sync(two);
  await sync(one);
  for (const d of [one, two]) {
    assert.equal(titles(d), 'b', d.name);
    assert.equal(done(d, 'b'), 23, d.name);
    assert.equal(pageOf(d, 'b', 24), 9, d.name);
    assert.equal(progressOf(d, 'a'), 0, d.name);
  }
  assert.ok(Math.abs((rowOf(one, 'b', 22)?.updatedAt ?? 0) - (rowOf(two, 'b', 22)?.updatedAt ?? 1)) < 1_000);
});

test('4: only what was read is marked: the chapters skipped in A stay unread in B', async () => {
  const [one, two] = await pair();
  await migrate(one, 'a', 'b');
  await sync(one);
  await read(two, 'a', 30, 30, now);
  await settle(two, one);
  endsIn([one, two], 'b', [...range(1, 20), 30]);
});

test('4: the new source does not answer: it stays visible under A, and moves when it does', async () => {
  const [one, two] = await pair();
  await migrate(one, 'a', 'b');
  await sync(one);
  await read(two, 'a', 21, 22, now);
  site.delete('b');
  await settle(two, one);
  for (const d of [one, two]) {
    assert.equal(titles(d), 'b', d.name);
    assert.equal(done(d, 'a'), 2, `${d.name}: still in Historial`);
    assert.equal(done(d, 'b'), 20, d.name);
  }
  open();
  later(DAY);
  await settle(two, one);
  endsIn([one, two], 'b', range(1, 22));
});

test('4: B has no such chapter yet: nothing is dropped, it is not asked for at every sync, and it moves when it appears', async () => {
  const [one, two] = await pair({ a: 40, b: 21, c: 40 });
  await migrate(one, 'a', 'b');
  await sync(one);
  await read(two, 'a', 21, 23, now);
  await settle(two, one);
  for (const d of [one, two]) {
    assert.equal(done(d, 'b'), 21, d.name);
    assert.deepEqual([22, 23].map((n) => rowOf(d, 'a', n)?.completed), [true, true], d.name);
  }
  const asked = [one.db.requests, two.db.requests];
  await settle(one, two);
  assert.deepEqual([one.db.requests, two.db.requests], asked, 'not asked again right away');
  open();
  later(40 * DAY);
  await settle(one, two);
  endsIn([one, two], 'b', range(1, 23));
});

test('4: neither device has the source of B any more: A stays visible on both', async () => {
  const [one, two] = await pair();
  await migrate(one, 'a', 'b');
  await sync(one);
  for (const d of [one, two]) d.db.sources.delete('b');
  await read(two, 'a', 21, 22, now);
  await settle(two, one, two);
  for (const d of [one, two]) {
    assert.equal(done(d, 'a'), 2, d.name);
    assert.equal(done(d, 'b'), 20, d.name);
  }
});

test('4: a chapter further in B than in A is not set back', async () => {
  const [one, two] = await pair();
  await migrate(one, 'a', 'b');
  await sync(one);
  await read(two, 'a', 21, 22, now, 5);
  later(HOUR);
  await read(one, 'b', 21, 21, now);
  await read(one, 'b', 22, 22, now, 12);
  await settle(two, one);
  for (const d of [one, two]) {
    assert.equal(rowOf(d, 'b', 21)?.completed, true, d.name);
    assert.equal(pageOf(d, 'b', 22), 12, d.name);
    assert.equal(progressOf(d, 'a'), 0, d.name);
  }
});

/* ───────────── what the user does on purpose ───────────── */

test('2: the same title from two sources, and «Combinar» pressed on both devices before syncing: one stays, with everything read', async () => {
  const { applyChoice } = await import('../src/components/SyncInterventionModal.tsx');
  const { syncAccount } = await import('../src/lib/api.ts');
  open();
  const [one, two] = await world();
  await add(one, 'a');
  await read(one, 'a', 1, 5);
  await add(two, 'b');
  await read(two, 'b', 4, 9);
  await sync(one);
  const choices: Array<[Device, Any]> = [];
  for (const d of [two, one]) {
    await sync(d);
    const asked = (S.readSyncStorage(S.SYNC_STORAGE_KEYS.interventions) as Any[]).find((i: Any) => i.kind === 'duplicate-title');
    assert.ok(asked, `${d.name} is asked`);
    choices.push([d, asked]);
  }
  for (const [d, asked] of choices) {
    d.use();
    later(1_000);
    await applyChoice(asked, 'merge', syncAccount(), { step: 'start' });
  }
  assert.deepEqual([titles(one), titles(two)], ['a', 'b'], 'each device kept its own');
  await settle(one, two, one);
  assert.equal(titles(one).length, 1, 'only one stays');
  endsIn([one, two], titles(one), range(1, 9));
});

test('«Copiar» is not a migration: both stay, and what is read later in A stays in A', async () => {
  const [one, two] = await pair();
  await migrate(one, 'a', 'b', 'copy');
  await sync(one);
  await read(two, 'a', 21, 21, now);
  await settle(two, one);
  for (const d of [one, two]) {
    assert.equal(titles(d), 'ab', d.name);
    assert.deepEqual([done(d, 'a'), done(d, 'b')], [21, 20], d.name);
  }
  assert.equal(cloud.migrations.size, 0);
});

test('migrated back, B→A: A stays, also with what the other device read meanwhile in either', async () => {
  const [one, two] = await pair();
  await migrate(one, 'a', 'b');
  await settle(one, two);
  await read(two, 'b', 21, 21, now);
  later(HOUR);
  await migrate(one, 'b', 'a');
  await settle(one, two);
  endsIn([one, two], 'a', range(1, 21));
});

test('migrated there and back without syncing, while the other keeps reading A', async () => {
  const [one, two] = await pair();
  await migrate(one, 'a', 'b');
  await migrate(one, 'b', 'a');
  await read(two, 'a', 21, 21, now);
  await settle(two, one);
  endsIn([one, two], 'a', range(1, 21));
});

test('A added again on purpose after migrating it: both stay, and A keeps what is read in it', async () => {
  for (const where of [0, 1]) {
    const devices = await pair();
    const [one, two] = devices;
    await migrate(one, 'a', 'b');
    await settle(one, two);
    later(HOUR);
    devices[where].use();
    await api().addToLibrary(item('a'));
    await read(devices[where], 'a', 1, 3, now);
    await settle(devices[where], devices[1 - where]);
    for (const d of devices) {
      assert.equal(titles(d), 'ab', d.name);
      assert.deepEqual([done(d, 'a'), done(d, 'b')], [3, 20], d.name);
    }
    // And migrated again, somewhere else: B was the user's choice and stays.
    later(HOUR);
    await migrate(devices[where], 'a', 'c');
    await settle(devices[where], devices[1 - where]);
    for (const d of devices) assert.equal(titles(d), 'bc', d.name);
  }
});

test('B removed later: neither A nor B come back, on any device, and what was read stays in Historial', async () => {
  const [one, two] = await pair();
  await migrate(one, 'a', 'b');
  await sync(one);
  later(HOUR);
  one.use();
  await api().removeFromLibrary(id('b'));
  await sync(one);
  // This one has been away: it still has A.
  await read(two, 'a', 21, 21, now);
  await settle(two, one);
  for (const d of [one, two]) {
    assert.equal(titles(d), '', d.name);
    assert.equal(readAnywhere(d).size, 21, d.name);
  }
});

test('progress left out of the migration stays under A, also what is read later', async () => {
  const [one, two] = await pair();
  later(1_000);
  one.use();
  const entry = one.db.library.get(id('a'));
  const plan = await M.planMigration(M.subjectFromMedia(item('a'), entry), item('b'), undefined, { chapters: chaptersOf('b', 40) });
  await M.applyMigration(plan, { ...M.DEFAULT_FLAGS, progress: false }, 'migrate');
  await sync(one);
  await read(two, 'a', 21, 21, now);
  await settle(two, one);
  for (const d of [one, two]) {
    assert.equal(titles(d), 'b', d.name);
    assert.deepEqual([done(d, 'a'), done(d, 'b')], [21, 0], d.name);
  }
});

/* ───────────── accounts and servers ───────────── */

/** The library here is of another account: the user puts both together. */
async function joinHere(d: Device) {
  d.use();
  assert.equal((await runFullSync()).asked, true);
  assert.equal((await settleLibrary('join')).ok, true);
}

test('another account on this device never gets the migrations of the first', async () => {
  const [one] = await pair();
  await migrate(one, 'a', 'b');
  Social.logout();
  await signIn('u2');
  await joinHere(one);
  assert.equal(tablesOf('u2').migrations.size, 0);
  Social.logout();
  await signIn();
  await joinHere(one);
  assert.equal(cloud.migrations.size, 1);
  assert.equal(tablesOf('u2').migrations.size, 0);
});

test('a migration made without a session belongs to the first account it was sent to, even if that was cut', async () => {
  const [one] = await pair();
  Social.logout();
  await migrate(one, 'a', 'b');
  await signIn();
  cloud.failAfterPush = true;
  one.use();
  assert.equal((await runFullSync()).ok, false);
  cloud.failAfterPush = false;
  Social.logout();
  await signIn('u2');
  await joinHere(one);
  assert.equal(tablesOf('u2').migrations.size, 0);
});

test('the update arrives before the server: everything as today, and the records are sent once it takes them', async () => {
  cloud.records = false;
  try {
    const [one, two] = await pair();
    await migrate(one, 'a', 'b');
    later(HOUR);
    await migrate(two, 'a', 'c');
    await settle(one, two);
    for (const d of [one, two]) assert.equal(titles(d), 'bc', d.name);
    cloud.records = true;
    later(DAY);
    await settle(one, two);
    endsIn([one, two], 'c', range(1, 20));
  } finally {
    cloud.records = true;
  }
});

test('opposite migrations against the server before the records: neither title is lost', async () => {
  cloud.records = false;
  try {
    const [one, two] = await pair();
    await add(one, 'b', OLD);
    await settle(one, two);
    await migrate(one, 'a', 'b');
    later(HOUR);
    await migrate(two, 'b', 'a');
    await settle(one, two);
    for (const d of [one, two]) assert.equal(titles(d).length, 1, d.name);
  } finally {
    cloud.records = true;
  }
});

test('the server is restored to the one before the records: nothing breaks, and it goes on when it is back', async () => {
  const [one, two] = await pair();
  await migrate(one, 'a', 'b');
  await sync(one);
  cloud.records = false;
  await read(two, 'a', 21, 21, now);
  await settle(two, one);
  for (const d of [one, two]) assert.equal(readAnywhere(d).size, 21, d.name);
  await migrate(two, 'b', 'c');
  cloud.records = true;
  later(DAY);
  await settle(two, one);
  endsIn([one, two], 'c', range(1, 21));
});

/* ───────────── cuts ───────────── */

test('the upload is accepted but the answer never arrives, or the app closes: the next sync ends the same', async () => {
  const [one, two] = await pair();
  await migrate(one, 'a', 'b');
  await read(two, 'a', 21, 21, now);
  cloud.failAfterPush = true;
  for (const d of [one, two]) {
    d.use();
    await runFullSync();
  }
  cloud.failAfterPush = false;
  await settle(one, two);
  endsIn([one, two], 'b', range(1, 21));
  assert.equal(cloud.migrations.size, 1);
});

test('a clock two hours slow or fast on one of the devices', async () => {
  for (const skew of [-2 * HOUR, 2 * HOUR]) {
    const [one, two] = await pair();
    later(5 * HOUR);
    const wrong = async <T,>(job: () => Promise<T>) => {
      Date.now = () => clock() + skew;
      try {
        return await job();
      } finally {
        Date.now = clock;
      }
    };
    await wrong(() => migrate(one, 'a', 'b'));
    later(HOUR);
    await migrate(two, 'a', 'c');
    for (let i = 0; i < 3; i++) {
      await wrong(() => sync(one));
      await sync(two);
    }
    assert.equal(titles(one), titles(two), `${skew / HOUR} h`);
    endsIn([one, two], titles(one), range(1, 20), `${skew / HOUR} h`);
    // There and back again on the wrong clock: its own order still counts.
    const [left] = titles(one);
    const other = left === 'b' ? 'c' : 'b';
    await wrong(async () => {
      await migrate(one, left, other);
      await migrate(one, other, left);
    });
    for (let i = 0; i < 2; i++) {
      await wrong(() => sync(one));
      await sync(two);
    }
    endsIn([one, two], left, range(1, 20), `${skew / HOUR} h, there and back`);
  }
});

test('L1: a title received from a device with the right time, migrated on one with a slow clock: its record has the date of here', async () => {
  const [one, two] = await pair();
  await add(two, 'b');
  await sync(two);
  Date.now = () => clock() - 2 * HOUR;
  try {
    await sync(one);
    await migrate(one, 'b', 'c');
    const [record] = S.unsentMigrations('https://sync.example|u1');
    assert.ok(record.at <= Date.now(), `${Math.round((record.at - Date.now()) / 60_000)} min ahead of its own clock`);
    await sync(one);
  } finally {
    Date.now = clock;
  }
  const [sent] = [...cloud.migrations.values()] as Any[];
  assert.ok(Math.abs(sent.at - now) < HOUR / 2, 'and the right one on the server');
});

test('L1: a clock one minute slow, which the sync does not correct: what was just received, or just removed, and then migrated stays migrated', async () => {
  const [one, two] = await pair();
  const slow = async (job: () => Promise<unknown>) => {
    Date.now = () => clock() - 60_000;
    try {
      await job();
    } finally {
      Date.now = clock;
    }
  };
  await add(two, 'b');
  await sync(two);
  await slow(() => sync(one).then(() => migrate(one, 'b', 'c')).then(() => sync(one)));
  await settle(two);
  await slow(() => sync(one));
  for (const d of [one, two]) assert.equal(titles(d), 'ac', d.name);
  two.use();
  await api().removeFromLibrary(id('c'));
  await sync(two);
  await slow(() => sync(one).then(() => migrate(one, 'a', 'c')).then(() => sync(one)));
  await settle(two);
  await slow(() => sync(one));
  endsIn([one, two], 'c', range(1, 20));
});

/* ───────────── random: `RUNS` and `SEED` in the environment look further ───────────── */

test('everything at once, also removing, adding again, copying, cut uploads and wrong clocks: every device ends the same', async () => {
  let seed = Number(process.env.SEED ?? 11) + 1;
  const random = (n: number) => {
    seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
    return (seed >> 8) % n;
  };
  for (let run = 0; run < Number(process.env.RUNS ?? 80); run++) {
    const [one, two] = await pair();
    const three = new Device('tres');
    await sync(three);
    const devices = [one, two, three];
    const skew = [0, 0, random(3) ? 0 : (random(9) - 4) * HOUR];
    const log: string[] = [`clock ${skew[2] / HOUR}`];
    const expected = new Set(range(1, 20));
    const on = async (d: Device, job: () => Promise<unknown>) => {
      Date.now = () => clock() + skew[devices.indexOf(d)];
      try {
        d.use();
        await job();
      } finally {
        Date.now = clock;
      }
    };
    for (let i = 0; i < 14; i++) {
      const d = devices[random(3)];
      const here = titles(d);
      const source = here[random(here.length)];
      const other = 'abc'[random(3)];
      const what = random(16);
      later(random(5) * HOUR);
      if (what < 4 && source && source !== other) {
        log.push(`${d.name} ${source}→${other}`);
        await on(d, () => migrate(d, source, other));
        readAnywhere(d).forEach((n) => expected.add(n));
      } else if (what < 8) {
        log.push(`${d.name} syncs`);
        await on(d, () => sync(d));
      } else if (what < 10 && source) {
        const n = 21 + random(15);
        log.push(`${d.name} reads ${source}${n}`);
        await on(d, () => read(d, source, n, n));
        expected.add(n);
      } else if (what === 10 && source) {
        log.push(`${d.name} removes ${source}`);
        await on(d, () => api().removeFromLibrary(id(source)));
      } else if (what === 11) {
        log.push(`${d.name} adds ${other}`);
        await on(d, () => api().addToLibrary(item(other)));
      } else if (what === 12 && source && source !== other) {
        log.push(`${d.name} copies ${source} to ${other}`);
        await on(d, () => migrate(d, source, other, 'copy'));
        readAnywhere(d).forEach((n) => expected.add(n));
      } else if (what === 13) {
        log.push(`${d.name} is cut`);
        cloud.failAfterPush = true;
        await on(d, () => runFullSync());
        cloud.failAfterPush = false;
      } else if (what === 14) {
        d.db.offline = !d.db.offline;
        log.push(`${d.name} sources ${d.db.offline ? 'off' : 'on'}`);
      }
    }
    for (const d of devices) d.db.offline = false;
    for (let i = 0; i < 6; i++) {
      later(20 * DAY);
      for (const d of devices) await on(d, () => sync(d));
    }
    const story = `${run}: ${log.join(', ')}`;
    const seen = (d: Device) => [...readAnywhere(d)].sort((a, b) => a - b);
    if (!story.includes(' removes ')) assert.notEqual(titles(one), '', `migrating never leaves the library empty. ${story}`);
    for (const d of devices) {
      assert.equal(titles(d), titles(one), `${d.name}: library. ${story}`);
      assert.deepEqual(seen(d), [...expected].sort((a, b) => a - b), `${d.name}: read. ${story}`);
      for (const s of 'abc') assert.equal(done(d, s), done(one, s), `${d.name}: ${s}. ${story}`);
      d.use();
      assert.equal(S.readPendingOps().length, 0, `nothing waits. ${story}`);
    }
    const uploads = cloud.pushes;
    for (const d of devices) await on(d, () => sync(d));
    assert.equal(cloud.pushes, uploads, `nothing left to say. ${story}`);
  }
});


test('three devices in any order, with sources that come and go: they end the same and nothing read is lost', async () => {
  let seed = Number(process.env.SEED ?? 11);
  const random = (n: number) => {
    seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
    return (seed >> 8) % n;
  };
  for (let run = 0; run < Number(process.env.RUNS ?? 120); run++) {
    const [one, two] = await pair();
    const three = new Device('tres');
    await sync(three);
    const devices = [one, two, three];
    const read20 = new Set(range(1, 20));
    const log: string[] = [];
    for (let i = 0; i < 12; i++) {
      const d = devices[random(3)];
      const here = titles(d);
      const source = here[random(here.length)];
      const what = random(12);
      if (what < 4 && source) {
        const to = [...'abc'].filter((s) => s !== source)[random(2)];
        log.push(`${d.name} ${source}→${to}`);
        await migrate(d, source, to);
        // The migration itself marks the chapters before the last one read. The sync never does.
        readAnywhere(d).forEach((n) => read20.add(n));
      } else if (what < 7) {
        log.push(`${d.name} syncs`);
        await sync(d);
      } else if (what < 9 && source) {
        const n = 21 + random(15);
        log.push(`${d.name} reads ${source}${n}`);
        await read(d, source, n, n);
        read20.add(n);
      } else if (what === 9) {
        d.db.offline = !d.db.offline;
        log.push(`${d.name} sources ${d.db.offline ? 'off' : 'on'}`);
      } else if (what === 10) {
        const s = 'abc'[random(3)];
        if (d.db.sources.has(s)) d.db.sources.delete(s);
        else d.db.sources.add(s);
        log.push(`${d.name} ${d.db.sources.has(s) ? 'installs' : 'uninstalls'} ${s}`);
      } else later(DAY);
      const seen = readAnywhere(d);
      for (const n of seen) assert.ok(read20.has(n), `${run}: ${n} was never read (${log.join(', ')})`);
    }
    for (const d of devices) {
      d.db.offline = false;
      d.db.sources = new Set('abc');
    }
    const story = `${run}: ${log.join(', ')}`;
    for (let i = 0; i < 3; i++) {
      later(40 * DAY);
      await settle(...devices);
    }
    const [kept] = titles(one);
    assert.equal(titles(one).length, 1, `one title, ${titles(one)}. ${story}`);
    endsIn(devices, kept, [...read20].sort((a, b) => a - b), story);
    for (const d of devices) {
      d.use();
      assert.equal(S.readPendingOps().length, 0, `nothing waits. ${story}`);
    }
  }
});

test('what another device read in a source whose volumes start again does not go to a wrong chapter (Codex)', async () => {
  const [one, two] = await both();
  site.set('b', chaptersOf('b', 40));
  site.set('a', [1, 2].flatMap((v) => range(1, 8).map((n) => ({ ...chaptersOf('a', 8)[n - 1], url: `/a/${v}/${n}`, name: `Tomo ${v} Capítulo ${n}` }))));
  for (const d of [one, two]) d.db.progress.clear();
  for (const t of [cloud.progress]) t.clear();
  await migrate(one, 'a', 'b');
  await sync(one);
  two.use();
  const it = item('a');
  await rawApi().saveProgress({ mediaId: it.id, sourceId: 'a', type: 'manga', mediaTitle: it.title, mediaUrl: it.url, itemUrl: '/a/2/3', itemName: 'Tomo 2 Capítulo 3', itemNumber: 3, position: 0, total: 20, completed: true, updatedAt: Date.now() } as Any);
  await settle(two, one);
  assert.deepEqual([titles(two), done(two, 'b'), done(two, 'a')], ['b', 0, 1], 'it stays in the history of the old one');
});
