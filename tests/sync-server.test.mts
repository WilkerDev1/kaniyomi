/**
 * The sync of the app against the real server, compiled and running on this machine: with today's app, with
 * Kaniyomi 0.4.2 (its own code, from the git tag) and, when it is there, with the server of that version too.
 *
 *   cargo build --manifest-path sync-server/Cargo.toml
 *   npx tsx tests/sync-server.test.mts
 *
 * KANIYOMI_SYNC_BIN: the server (by default, the one just built). KANIYOMI_OLD_SYNC_BIN: the one of 0.4.2.
 * Without the first, without the tag or without the second, what needs it is skipped; not in CI.
 */
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DAY, Device, S, Social, add, chaptersOf, done, g, later, migrate, pageOf, read, realFetch, runFullSync, setNow, settle, site, sync, titles, type Any } from './sync-harness.mts';

const root = resolve(import.meta.dirname, '..');
const built = ['debug', 'release'].map((p) => join(root, 'sync-server/target', p, 'kaniyomi-sync'));
const NEW = process.env.KANIYOMI_SYNC_BIN ?? built.find(existsSync);
const OLD = process.env.KANIYOMI_OLD_SYNC_BIN;
const TAG = 'v0.4.2';
const hasTag = (() => {
  try {
    execFileSync('git', ['cat-file', '-e', `${TAG}^{commit}`], { cwd: root, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();
const needs = (what: Array<[unknown, string]>) => {
  const missing = what.filter(([there]) => !there).map(([, name]) => name);
  if (missing.length && process.env.CI) throw new Error(`Missing in CI: ${missing.join(', ')}`);
  return missing.length ? { skip: `needs ${missing.join(' and ')}` } : {};
};
const server = needs([[NEW, 'the server: cargo build --manifest-path sync-server/Cargo.toml']]);
const oldApp = needs([[NEW, 'the server'], [hasTag, `the tag ${TAG}`]]);
const oldServer = needs([[NEW, 'the server'], [OLD, 'KANIYOMI_OLD_SYNC_BIN']]);

const work = mkdtempSync(join(tmpdir(), 'kaniyomi-sync-'));
const running = new Set<ChildProcess>();
after(() => {
  for (const p of running) p.kill('SIGKILL');
  rmSync(work, { recursive: true, force: true });
});

/* ───────────── server ───────────── */

const freePort = () =>
  new Promise<number>((done) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => done(port));
    });
  });

class Server {
  data = mkdtempSync(join(work, 'data-'));
  url = '';
  port = 0;
  child?: ChildProcess;
  /** The same data and address each time, as in a deployment. */
  async start(bin = NEW as string, env: Record<string, string> = {}): Promise<this> {
    await this.stop();
    this.port ||= await freePort();
    this.url = `http://127.0.0.1:${this.port}`;
    this.child = spawn(bin, [], {
      stdio: 'ignore',
      env: { KANIYOMI_DATA_DIR: this.data, KANIYOMI_LISTEN: `127.0.0.1:${this.port}`, KANIYOMI_MIRROR_ENABLED: 'false', KANIYOMI_INVITE_CODE: 'invitación', ...env },
    });
    running.add(this.child);
    for (let i = 0; i < 100; i++) {
      if (await realFetch(`${this.url}/api/health`).then((r) => r.ok, () => false)) return this;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('the server did not start');
  }
  async stop(signal: NodeJS.Signals = 'SIGTERM') {
    const { child } = this;
    this.child = undefined;
    if (!child || child.exitCode !== null) return;
    const gone = new Promise((r) => child.once('exit', r));
    child.kill(signal);
    await gone;
    running.delete(child);
  }
  get = async (path: string, token?: string) => (await realFetch(this.url + path, token ? { headers: { Authorization: `Bearer ${token}` } } : {})).json() as Promise<Any>;
}

/** Uploads accepted before the connection is lost. */
let cutAfter = Infinity;
let pushes = 0;
let sent: Array<{ chars: number }> = [];
let onPush: () => Promise<void> | void = () => undefined;
g.fetch = async (url: string, init: Any = {}) => {
  if (!url.includes('/api/sync/push')) return realFetch(url, init);
  if (pushes >= cutAfter) throw new Error('se cortó la conexión');
  pushes++;
  sent.push({ chars: init.body.length });
  const answer = await realFetch(url, init);
  await onPush();
  return answer;
};

const PASSWORD = 'una clave larga';
/** A new account, and the devices without anything in them. Sources `a`, `b` and `c` have 40 chapters each. */
async function account(s: Server, user: string) {
  [cutAfter, pushes, sent, onPush] = [Infinity, 0, [], () => undefined];
  site.clear();
  for (const source of ['a', 'b', 'c']) site.set(source, chaptersOf(source, 40));
  setNow(Math.floor(performance.timeOrigin + performance.now()));
  const session = await Social.register({ username: user, password: PASSWORD, displayName: user, inviteCode: 'invitación' }, s.url);
  return session.token as string;
}
/** Two devices with A and 20 chapters read a year ago. */
async function pair(s: Server, user: string) {
  const token = await account(s, user);
  const [one, two] = [new Device('uno'), new Device('dos')];
  const longAgo = Date.now() - 400 * DAY;
  await add(one, 'a', longAgo);
  await read(one, 'a', 1, 20, longAgo);
  await settle(one, two);
  same([one, two], 'a', 'a', 20);
  return { one, two, token };
}
function same(devices: Device[], library: string, source: string, chapters: number, why = '') {
  for (const d of devices) assert.deepEqual([titles(d), done(d, source)], [library, chapters], `${d.name} ${why}`);
}
const rowsOf = async (s: Server, token: string, query = '?protocol=2') => {
  const v = await s.get(`/api/sync/snapshot${query}`, token);
  return { library: v.library.map((e: Any) => e.mediaId.split('::')[0]).sort().join(''), progress: v.progress.length, migrations: v.migrations?.length, gone: v.deletedMediaIds.map((t: Any) => t.mediaId.split('::')[0]).sort().join('') };
};

/* ───────────── 0.4.2 ───────────── */

let oldRoot = '';
/** The sources of that version, once. */
function oldSources(): string {
  if (oldRoot) return oldRoot;
  oldRoot = join(work, 'app-0.4.2');
  mkdirSync(join(oldRoot, 'tests'), { recursive: true });
  const tar = execFileSync('git', ['archive', TAG, 'src', 'assets', 'shared', 'packages', 'package.json', 'tsconfig.json'], { cwd: root, maxBuffer: 1 << 29 });
  execFileSync('tar', ['-x', '-C', oldRoot], { input: tar });
  symlinkSync(join(root, 'node_modules'), join(oldRoot, 'node_modules'));
  for (const f of ['sync-harness.mts', 'old-app.mts']) cpSync(join(root, 'tests', f), join(oldRoot, 'tests', f));
  // The harness asks for these two, which are later than that version. The old app does not use them.
  cpSync(join(root, 'src/lib/joinProgress.ts'), join(oldRoot, 'src/lib/joinProgress.ts'));
  writeFileSync(join(oldRoot, 'src/lib/migration.ts'), 'export const DEFAULT_FLAGS = {};\n');
  return oldRoot;
}
interface OldSync {
  ok: boolean;
  text: string;
  requests: number;
  session: boolean;
  queued: number;
}
/** Kaniyomi 0.4.2 opens on this device, does that and closes. Returns what each sync said. */
function withOldApp(d: Device, steps: unknown[][]): OldSync[] {
  const cwd = oldSources();
  const file = join(work, `${d.name}.json`);
  writeFileSync(file, JSON.stringify({ library: [...d.db.library], progress: [...d.db.progress], storage: [...d.storage.items] }));
  const out = execFileSync(process.execPath, ['--import', 'tsx', 'tests/old-app.mts', file, String(Date.now()), JSON.stringify(steps)], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, DEVICE_STORAGE: JSON.stringify([...d.storage.items]) } });
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  d.db.library = new Map(saved.library);
  d.db.progress = new Map(saved.progress);
  d.storage.items = new Map(saved.storage);
  // The time it was open. Little more than the real one: the clock of the server is not in our hands.
  later(steps.length * 1_000 + 500);
  return JSON.parse(out.split('RESULT ')[1]);
}

/* ───────────── today's app and server ───────────── */

test('contradictory migrations made offline, reading in the old title and another migration on top: both end the same', server, async () => {
  const s = await new Server().start();
  const { one, two, token } = await pair(s, 'ana');
  await migrate(one, 'a', 'b');
  await read(one, 'b', 21, 22);
  await read(two, 'a', 23, 23);
  await migrate(two, 'a', 'c');
  await read(two, 'c', 24, 24, Date.now(), 7);
  await settle(one, two, one);
  same([one, two], 'c', 'c', 23);
  for (const d of [one, two]) assert.equal(pageOf(d, 'c', 24), 7, d.name);
  await migrate(one, 'c', 'b');
  await settle(one, two, one);
  same([one, two], 'b', 'b', 23);
  const there = await rowsOf(s, token);
  assert.deepEqual([there.library, there.migrations], ['b', 3]);
  const uploads = pushes;
  await settle(one, two);
  assert.equal(pushes, uploads, 'nothing goes around again');
});

test('migrated without a session and signed in later, with another account on the same server that sees nothing', server, async () => {
  const s = await new Server().start();
  const { one, two } = await pair(s, 'ana');
  Social.logout();
  await migrate(one, 'a', 'b');
  const other = await account(s, 'berta');
  const hers = new Device('de Berta');
  await add(hers, 'a');
  await sync(hers);
  assert.deepEqual(await rowsOf(s, other), { library: 'a', progress: 0, migrations: 0, gone: '' });
  await Social.login('ana', PASSWORD, s.url);
  await settle(one, two);
  same([one, two], 'b', 'b', 20);
  assert.deepEqual(await rowsOf(s, other), { library: 'a', progress: 0, migrations: 0, gone: '' });
});

test('two libraries joined: the friends of the account that gets both see nothing of it, only what is read later', server, async () => {
  const { settleLibrary } = await import('../src/views/settings/sync.tsx');
  const s = await new Server().start();
  const { one } = await pair(s, 'ana');
  await add(one, 'b');
  await read(one, 'b', 1, 3);
  await sync(one);
  Social.logout();
  const { token } = await Social.register({ username: 'luis', password: PASSWORD, displayName: 'luis', inviteCode: 'invitación' }, s.url);
  one.use();
  assert.equal((await runFullSync()).asked, true);
  assert.equal((await settleLibrary('join')).ok, true);
  assert.deepEqual(await rowsOf(s, token), { library: 'ab', progress: 23, migrations: 0, gone: '' });
  const news = async () => ((await s.get('/api/activity', token)) as Any[]).map((e) => `${e.kind} ${e.itemName}`);
  assert.deepEqual(await news(), []);
  await read(one, 'b', 4, 4);
  await sync(one);
  assert.deepEqual(await news(), ['completed_item Capítulo 4']);
  await s.stop();
});

test('signing out in one device: its token stops working at once, and the other device goes on', server, async () => {
  const s = await new Server().start();
  const { two, token: phone } = await pair(s, 'salida');
  const laptop = (await Social.login('salida', PASSWORD, s.url)).token;
  const status = (token: string) => realFetch(`${s.url}/api/auth/me`, { headers: { Authorization: `Bearer ${token}` } }).then((r) => r.status);
  assert.deepEqual([await status(phone), await status(laptop)], [200, 200]);
  Social.logout();
  for (let i = 0; i < 50 && (await status(laptop)) === 200; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual([await status(phone), await status(laptop)], [200, 401]);
  await Social.login('salida', PASSWORD, s.url);
  await sync(two);
  await s.stop();
});

test('friends see what was read, not the migration', server, async () => {
  const s = await new Server().start();
  const { one, two, token } = await pair(s, 'ana');
  await read(one, 'a', 21, 22, Date.now() - DAY);
  await sync(one);
  const news = async () => (await s.get('/api/activity', token)) as Any;
  const list = async () => ((v: Any) => (Array.isArray(v) ? v : v.activity ?? v.events ?? v.items) as Any[])(await news()).map((e) => [e.kind, e.mediaId.split('::')[0]].join(' ')).sort();
  const before = await list();
  assert.deepEqual(before, ['completed_item a', 'completed_item a']);
  await migrate(one, 'a', 'b');
  await settle(one, two);
  assert.deepEqual(await list(), before);
  await add(one, 'c');
  await read(one, 'b', 23, 23);
  await sync(one);
  assert.deepEqual(await list(), [...before, 'added_library c', 'completed_item b'].sort());
});

test('20 000 chapters: bounded uploads, and the server killed halfway loses nothing and repeats nothing', server, async () => {
  const s = await new Server().start(NEW, { KANIYOMI_MAX_BODY_MB: '2' });
  const token = await account(s, 'ana');
  const one = new Device('uno');
  await add(one, 'a');
  await read(one, 'a', 1, 20_000, Date.now() - 400 * DAY);
  onPush = () => (pushes === 3 ? s.stop('SIGKILL') : undefined);
  one.use();
  assert.equal((await runFullSync()).ok, false);
  await s.start(NEW, { KANIYOMI_MAX_BODY_MB: '2' });
  const saved = (await rowsOf(s, token)).progress;
  assert.ok(saved > 0 && saved < 20_000, `${saved} were already there`);
  [onPush, sent] = [() => undefined, []];
  await sync(one);
  assert.ok(sent.length <= 1 + Math.ceil((20_000 - saved) / 2_000), `${sent.length} more uploads: only what was missing`);
  assert.ok(sent.every((p) => p.chars <= 1_100_000));
  assert.equal((await rowsOf(s, token)).progress, 20_000);
  const two = new Device('dos');
  await sync(two);
  assert.equal(done(two, 'a'), 20_000);
});

test('a library with damaged values: the real server takes everything else', server, async () => {
  const s = await new Server().start();
  const token = await account(s, 'ana');
  const [one, two] = [new Device('uno'), new Device('dos')];
  await add(one, 'a');
  // A chapter is dated some milliseconds after the one before: none may still be to come when it syncs.
  await read(one, 'a', 1, 20, Date.now() - 1_000);
  const half = '😀'.slice(0, 1);
  const title = { sourceId: 'a', type: 'manga', url: '/x', title: 'Obra', category: 'Default', addedAt: 5, lastUpdatedAt: 5 };
  const chapter = { mediaId: 'a::/m', sourceId: 'a', type: 'manga', mediaTitle: 'Título', mediaUrl: '/m', itemName: 'Capítulo', itemNumber: 1, position: 3, total: 20, completed: false, updatedAt: 5 };
  [{ status: 'ongoing' }, { status: 'x' }, { addedAt: 1.5 }, { lastUpdatedAt: NaN }, { addedAt: 1e300 }, { unreadCount: 2.5 }, { title: `Obra ${half}` }, { author: 4 }, { headers: { a: half } }, { category: null }, { type: 'novel' }]
    .forEach((change, i) => one.db.library.set(`a::/t${i}`, { ...title, ...change, mediaId: `a::/t${i}` } as Any));
  [{ position: NaN }, { total: Infinity }, { itemNumber: null }, { updatedAt: 2.5 }, { completed: null }, { itemName: undefined }, { mediaTitle: half }, { type: null }]
    .forEach((change, i) => one.db.progress.set(`a::/m|/z${i}`, { ...chapter, ...change, itemUrl: `/z${i}` } as Any));
  one.use();
  const r = await runFullSync();
  assert.deepEqual([r.ok, /2 elementos dañados/.test(r.text)], [true, true], r.text);
  const there = await rowsOf(s, token);
  assert.deepEqual([there.library.length, there.progress], [11, 27]);
  await sync(two);
  assert.deepEqual([two.db.library.size, two.db.progress.size], [11, 27]);
  const uploads = pushes;
  await settle(one, two);
  assert.equal(pushes, uploads);
});

/* ───────────── 0.4.2 and the update ───────────── */

test('0.4.2 when the server asks to update: nothing is lost, the session stays, and after updating everything is uploaded', oldApp, async () => {
  const s = await new Server().start();
  const token = await account(s, 'ana');
  const [old, other] = [new Device('viejo'), new Device('nuevo')];
  const [first] = withOldApp(old, [['login', 'ana', PASSWORD, s.url], ['add', 'a'], ['add', 'c'], ['read', 'a', 1, 20], ['sync']]);
  assert.equal(first.ok, true, first.text);
  await sync(other);
  same([other], 'ac', 'a', 20, 'as long as the server does not ask');

  // Turned on. The old app goes on being used: it migrates, reads and removes.
  await s.start(NEW, { KANIYOMI_MIN_SYNC_PROTOCOL: '2' });
  const before = await rowsOf(s, token);
  const refused = withOldApp(old, [['migrate', 'a', 'b'], ['read', 'b', 21, 22], ['remove', 'c'], ['sync'], ['sync']]);
  for (const r of refused) {
    assert.deepEqual([r.ok, r.session], [false, true]);
    assert.match(r.text, /Actualiza Kaniyomi para seguir sincronizando/);
    assert.equal(r.requests, 1, 'it asks once and leaves it there');
  }
  assert.deepEqual([titles(old), done(old, 'b')], ['b', 22], 'everything is still on the device');
  assert.deepEqual(await rowsOf(s, token), before, 'nothing changed on the server');
  // Signing in, the profile and the friends keep working in it.
  withOldApp(old, [['login', 'ana', PASSWORD, s.url]]);
  assert.equal((await s.get('/api/auth/me', token)).username ?? 'ana', 'ana');

  // Updated: the same database and storage, with the new app.
  await sync(old);
  await settle(other, old);
  same([old, other], 'b', 'b', 22);
  assert.equal((await rowsOf(s, token)).library, 'b');

  // Turned off again, without rebuilding anything: the old app is served.
  await s.start();
  const [again] = withOldApp(new Device('otro viejo'), [['login', 'ana', PASSWORD, s.url], ['sync']]);
  assert.equal(again.ok, true, again.text);
});

test('0.4.2 and the new app together, before the server asks to update', oldApp, async () => {
  const s = await new Server().start();
  await account(s, 'ana');
  const [old, one] = [new Device('viejo'), new Device('uno')];
  withOldApp(old, [['login', 'ana', PASSWORD, s.url], ['add', 'a'], ['read', 'a', 1, 20], ['sync']]);
  await sync(one);
  await migrate(one, 'a', 'b');
  await sync(one);
  const [r] = withOldApp(old, [['sync'], ['read', 'b', 21, 21], ['sync']]);
  assert.equal(r.ok, true, r.text);
  await sync(one);
  same([old, one], 'b', 'b', 21);
});

/* ───────────── the server in production ───────────── */

test('the app is published before the server is deployed; then the server goes forward, back and forward again', oldServer, async () => {
  const s = await new Server().start(OLD);
  const { one, two, token } = await pair(s, 'ana');
  assert.equal((await rowsOf(s, token)).migrations, undefined, 'this one keeps no records');
  await migrate(one, 'a', 'b');
  await settle(one, two);
  same([one, two], 'b', 'b', 20, 'as until today');
  await read(two, 'b', 21, 21);

  await s.start(NEW);
  await settle(two, one);
  same([one, two], 'b', 'b', 21, 'deployed');
  assert.equal((await rowsOf(s, token)).migrations, 1, 'what was waiting arrives');
  await migrate(two, 'b', 'c');
  await settle(two, one);
  same([one, two], 'c', 'c', 21);

  await s.start(OLD);
  assert.equal((await rowsOf(s, token)).library, 'c');
  await read(one, 'c', 22, 22);
  await settle(one, two);
  same([one, two], 'c', 'c', 22, 'rolled back');
  await migrate(one, 'c', 'a');
  await settle(one, two);
  same([one, two], 'a', 'a', 22, 'migrated there');

  await s.start(NEW, { KANIYOMI_MIN_SYNC_PROTOCOL: '2' });
  await settle(one, two);
  same([one, two], 'a', 'a', 22, 'forward again');
  assert.equal((await rowsOf(s, token)).migrations, 3);
  assert.equal(S.unsentMigrations(Social.getSession()?.user.id ?? '').length, 0);
});

