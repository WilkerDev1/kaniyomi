/**
 * What the diagnostic log records of a full storage, `.json` backups, the sync server, core commands
 * and library updates, and that none of it changes how they work.
 *
 *   npx tsx tests/logs-coverage.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { readFileSync } from 'node:fs';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { BackupRestoreSummary, DiagnosticsEntryInput, KaniyomiApi, LibraryEntry, ProgressEntry } from '../shared/types.ts';

// The screens import pictures, which only Vite understands.
(Module as unknown as { _extensions: Record<string, (m: { exports: unknown }, file: string) => void> })._extensions['.svg'] = (m, path) => {
  m.exports = path;
};

/* ───────────── a browser with a small storage and a core that can fail ───────────── */

const storage = new Map<string, string>();
// Only what `restoreTachibk` needs.
(globalThis as { FileReader?: unknown }).FileReader = class {
  result = '';
  onload?: () => void;
  readAsDataURL(blob: Blob) {
    void blob.arrayBuffer().then((b) => {
      this.result = `data:;base64,${Buffer.from(b).toString('base64')}`;
      this.onload?.();
    });
  }
};
/** Keys that no longer fit. */
let full: (key: string) => boolean = () => false;
class QuotaExceededError extends Error {
  name = 'QuotaExceededError';
}
Object.assign(globalThis, {
  localStorage: {
    get length() {
      return storage.size;
    },
    key: (i: number) => [...storage.keys()][i] ?? null,
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (full(k)) throw new QuotaExceededError(`Setting the value of '${k}' exceeded the quota.`);
      storage.set(k, String(v));
    },
    removeItem: (k: string) => void storage.delete(k),
  },
});
storage.set('kaniyomi:social.session', JSON.stringify({ token: 'tok-secreto', user: { id: 'u1', username: 'ana' }, serverUrl: 'https://sync.example' }));

const title = (n: number, o: Partial<LibraryEntry> = {}): LibraryEntry => ({
  mediaId: `s${n}::/m/${n}`, sourceId: `s${n}`, type: 'manga', url: `/m/${n}`, title: `Título ${n}`, category: 'Default', addedAt: 1, lastUpdatedAt: 1, ...o,
});
const read = (n: number, o: Partial<ProgressEntry> = {}): ProgressEntry => ({
  mediaId: `s${n}::/m/${n}`, sourceId: `s${n}`, type: 'manga', mediaTitle: `Título ${n}`, mediaUrl: `/m/${n}`, itemUrl: `/c/${n}`, itemName: 'Capítulo 1', itemNumber: 1, position: 3, total: 20, completed: false, updatedAt: 1000, ...o,
});

const core: Record<string, (...args: never[]) => unknown> = {};
const byRow = <I,>(rows: readonly I[], write: (row: I) => unknown) =>
  Promise.all(rows.map(async (row) => ({ saved: await write(row) }))).catch((e: Error) => rows.map(() => ({ error: e.message })));
const resetCore = () => {
  for (const k of Object.keys(core)) delete core[k];
  Object.assign(core, {
    getAppInfo: async () => ({ platform: 'linux', proxyBaseUrl: '' }),
    getSettings: async () => ({ suwayomiEnabled: false, animeBridgeEnabled: false }),
    updateSettings: async (p: unknown) => p,
    getLibrary: async () => [],
    getHistory: async () => [],
    getProgressPage: async () => ({ entries: [], next: null, unreadable: [] }),
    getProgressForMedia: async () => [],
    // One by one through the calls that the tests replace.
    addLibraryRows: (rows: Array<{ item: never }>) => byRow(rows, (r) => core.addToLibrary(r.item)),
    saveProgressRows: (rows: never[]) => byRow(rows, (e) => core.saveProgress(e)),
    listExternalRepos: async () => [],
    listCategories: async () => [],
    listExtensions: async () => [{ id: 'mangapill-en', name: 'MangaPill', type: 'manga', lang: 'en', version: '1.2.0', baseUrl: 'https://mangapill.com' }],
    addToLibrary: async (item: { id: string }) => ({ ...item, mediaId: item.id, addedAt: 1, lastUpdatedAt: 1 }),
    saveProgress: async (p: object) => ({ ...p, updatedAt: 1 }),
    addExternalRepo: async (r: object) => r,
    listDownloads: async () => [],
    logDiagnostics: async () => undefined,
  });
};
resetCore();
(globalThis as { window?: unknown }).window = Object.assign(new EventTarget(), {
  kaniyomi: new Proxy(core as unknown as KaniyomiApi, { get: (t, k) => (t as unknown as Record<string, unknown>)[k as string] }),
  setTimeout: (fn: () => void, ms: number) => {
    const t = setTimeout(fn, ms);
    t.unref();
    return t;
  },
  clearTimeout,
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});
let clicks = 0;
(globalThis as { document?: unknown }).document = Object.assign(new EventTarget(), {
  documentElement: { style: { setProperty() {} }, classList: { toggle() {}, add() {}, remove() {} }, dataset: {}, setAttribute() {}, removeAttribute() {} },
  body: { appendChild() {} },
  createElement: () => ({ click: () => void clicks++, remove() {} }),
  querySelector: () => null,
  querySelectorAll: () => [],
});

const { log } = await import('../src/lib/diagnostics.ts');
const { api } = await import('../src/lib/api.ts');
const S = await import('../src/lib/storage.ts');
const Social = await import('../src/lib/socialClient.ts');
const Backup = await import('../src/lib/backup.ts');
const Tombstones = await import('../src/lib/syncResolver.ts');
const { startUpdateLog } = await import('../src/lib/updateLog.ts');
const { answerOr } = await import('../src/views/settings/logExport.ts');
const { restoreFile, SkippedNote } = await import('../src/views/settings/data.tsx');
const { runFullSync } = await import('../src/views/settings/sync.tsx');
const { refreshLibrary } = await import('../src/views/UpdatesView.tsx');

let sent: DiagnosticsEntryInput[] = [];
log.setSender((entries) => void sent.push(...entries));
/** The entries that `job` leaves, and what it answered or threw. */
async function record<T>(job: () => T | Promise<T>): Promise<{ entries: DiagnosticsEntryInput[]; value?: T; error?: Error }> {
  await log.flush();
  sent = [];
  let out: { value?: T; error?: Error };
  try {
    out = { value: await job() };
  } catch (error) {
    out = { error: error as Error };
  }
  await log.flush();
  return { entries: sent, ...out };
}
const byEvent = (entries: DiagnosticsEntryInput[], event: string) => entries.filter((e) => e.event === event);
const stats = (e: DiagnosticsEntryInput | undefined) => e?.context?.stats as Record<string, any>;
const end = (entries: DiagnosticsEntryInput[]) => byEvent(entries, 'run.end')[0];

/** Answers of the server, by route. */
let answer: (url: string, init: RequestInit) => Response | Promise<Response>;
globalThis.fetch = (async (url: string, init: RequestInit) => answer(String(url), init)) as typeof fetch;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

/* ───────────── storage ───────────── */

test('a full storage is logged once per key until it works again, without the data', async () => {
  full = (k) => k === 'kaniyomi:bookmarks.v1';
  const heard: string[] = [];
  const stop = S.onStorageFailure((key) => heard.push(key));
  const { entries } = await record(() => {
    assert.equal(S.writeStored('kaniyomi:bookmarks.v1', { secreto: ['x'] }), false);
    assert.equal(S.writeStored('kaniyomi:bookmarks.v1', { secreto: ['x', 'y'] }), false);
    assert.equal(S.writeStored('kaniyomi:other', 1), true);
  });
  assert.deepEqual(heard, ['kaniyomi:bookmarks.v1', 'kaniyomi:bookmarks.v1'], 'listeners hear of every failure');
  assert.deepEqual(S.failingStorageKeys(), ['kaniyomi:bookmarks.v1']);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].count, undefined);
  assert.equal(entries[0].context?.step, 'bookmarks.v1');
  assert.ok(stats(entries[0]).storedItems >= 1 && stats(entries[0]).chars > 0);
  assert.match(entries[0].error!.message, /exceeded the quota/);
  assert.doesNotMatch(JSON.stringify(entries), /secreto/);
  full = () => false;
  assert.equal(S.writeStored('kaniyomi:bookmarks.v1', {}), true);
  assert.deepEqual(S.failingStorageKeys(), []);
  stop();
});

test('sync storage that does not fit stays in memory for the session', async () => {
  full = (k) => k.startsWith('kaniyomi:sync.');
  const { entries } = await record(() => Tombstones.recordTombstone('a::/1', 'acc', 5));
  assert.deepEqual(Tombstones.readTombstones('acc').map((t) => t.mediaId), ['a::/1']);
  assert.equal(entries[0].area, 'sync');
  full = () => false;
  Tombstones.saveTombstones([]);
  assert.ok(storage.has('kaniyomi:sync.tombstones'));
});

/* ───────────── sync ───────────── */

const snapshot = { library: [title(1, { sourceId: 'mangapill-en' }), title(2, { sourceId: 'mangapill-en' })], progress: [], externalRepos: [], deletedMediaIds: [], serverTime: Date.now() };

test('a sync whose state does not fit ends partial and tells the user', async () => {
  resetCore();
  answer = () => json(snapshot);
  full = (k) => k === 'kaniyomi:sync.baseline' || k === 'kaniyomi:sync.applied';
  const { entries, value } = await record(() => runFullSync());
  full = () => false;
  assert.equal(value!.ok, true);
  assert.match(value!.text, /2 obras recibidas · Sin espacio/);
  assert.equal(end(entries).context?.outcome, 'partial');
  assert.deepEqual(stats(end(entries)).byStep, { 'storage-applied': 1, 'storage-baseline': 1 });
  assert.equal(byEvent(entries, 'storage.write_failed').length, 2);
});

test('a sync with room for its state ends ok and says nothing', async () => {
  resetCore();
  core.getLibrary = async () => snapshot.library;
  answer = () => json(snapshot);
  const { entries, value } = await record(() => runFullSync());
  assert.equal(value!.text, 'Todo al día');
  assert.equal(end(entries).context?.outcome, 'ok');
});

test('an upload that times out says how much it was sending', async () => {
  resetCore();
  const library = Array.from({ length: 300 }, (_, i) => title(i + 10));
  core.getLibrary = async () => library;
  answer = (url) => {
    if (url.includes('/snapshot')) return json({ ...snapshot, library: [] });
    throw new DOMException('The operation was aborted.', 'AbortError');
  };
  const { entries, value } = await record(() => runFullSync());
  assert.equal(value!.ok, false);
  const [upload] = byEvent(entries, 'sync.upload_failed');
  assert.equal(upload.level, 'warn', 'kept at the Normal level');
  assert.equal(stats(upload).library, 300);
  assert.ok(stats(upload).chars > 300 * 100, String(stats(upload).chars));
  assert.equal(upload.error?.kind, 'network.timeout');
  assert.match(upload.error!.chain![0], /AbortError/);
  assert.equal(end(entries).context?.outcome, 'failed');
});

/* ───────────── server ───────────── */

test('migration: what a source did not answer is recorded, and the plan goes on without it', async () => {
  const M = await import('../src/lib/migration.ts');
  const chapter = { id: 'n::/m/1', sourceId: 'mangapill-en', mediaUrl: '/m', url: '/n/1', name: 'Capítulo 1', number: 1 };
  Object.assign(core, {
    getDetails: async () => {
      throw new Error('fetch bridge returned HTTP 500');
    },
    getChaptersOrEpisodes: async (id: string) => {
      if (id !== 'mangapill-en') throw new Error('fetch bridge returned HTTP 502');
      return [chapter];
    },
    listDownloads: async () => {
      throw new Error('Database error: busy');
    },
    search: async () => {
      throw new Error('fetch bridge returned HTTP 503');
    },
    getProgressForMedia: async () => {
      throw new Error('Database error: busy');
    },
  });
  storage.set('kaniyomi:bookmarks.v1', JSON.stringify({ 's1::/m/1': ['/c/1'] }));
  const subject = { mediaId: 's1::/m/1', sourceId: 's1', type: 'manga' as const, url: '/m/1', title: 'Título 1' };
  const result = { id: 'mangapill-en::/m', sourceId: 'mangapill-en', type: 'manga' as const, url: '/m', title: 'Título 1' };
  // The saved progress cannot be read: no plan, and one entry that says so.
  const stopped = await record(() => M.planMigration(subject, result));
  assert.match(stopped.error!.message, /busy/);
  assert.equal(byEvent(stopped.entries, 'migration.plan_failed').length, 1);
  assert.equal((await record(() => M.lastReadNumber('s1::/m/1'))).entries.filter((e) => e.event === 'migration.last_read_failed').length, 1);

  core.getProgressForMedia = async () => [read(1)];
  const { entries, value: plan } = await record(() => M.planMigration(subject, result));
  assert.equal(plan?.oldSourceFailed, true);
  for (const event of ['details_failed', 'downloads_failed', 'old_source_failed']) {
    const [entry] = byEvent(entries, `migration.${event}`);
    assert.equal(entry?.context?.['media.title'], 'Título 1', event);
    assert.ok(entry.error?.message, event);
  }
  // Nothing of the addresses of its chapters or bookmarks.
  assert.doesNotMatch(JSON.stringify(entries.filter((e) => e.event?.startsWith('migration.'))), /\/c\/1|\/n\/1/);

  const source = { id: 's9', name: 's9', type: 'manga', lang: 'es', version: '1', baseUrl: 'https://s9.example' } as Parameters<typeof M.findMatch>[1][number];
  const search = await record(() => M.findMatch(subject, [source], { deep: false, preferMoreChapters: false }));
  assert.match(search.error!.message, /no respondieron/);
  assert.equal(byEvent(search.entries, 'migration.search_failed')[0]?.context?.['source.id'], 's9');
  storage.delete('kaniyomi:bookmarks.v1');
  resetCore();
});

test('login and requests: route, status and cause, never credentials, names or bodies', async () => {
  const secrets = /hunter2|ana@example\.org|tok-secreto|pepita|cuerpo privado|INVITE9/;
  answer = () => json({ error: 'cuerpo privado' }, 401);
  let r = await record(() => Social.login('ana@example.org', 'hunter2', 'https://sync.example'));
  assert.match(r.error!.message, /cuerpo privado/, 'the user still reads what the server said');
  assert.equal(r.entries[0].message, 'POST /api/auth/login: HTTP 401');
  assert.equal(r.entries[0].context?.['http.status_code'], 401);
  assert.doesNotMatch(JSON.stringify(r.entries), secrets);

  answer = () => {
    throw new TypeError('fetch failed', { cause: new Error('connect ECONNREFUSED 10.0.0.2:443') });
  };
  r = await record(() => Social.register({ username: 'pepita', displayName: '', password: 'hunter2', inviteCode: 'INVITE9' }, 'https://sync.example'));
  assert.deepEqual(r.entries[0].error?.chain, ['TypeError: fetch failed', 'connect ECONNREFUSED 10.0.0.2:443']);
  assert.equal(r.entries[0].error?.kind, 'network.connection');
  assert.doesNotMatch(JSON.stringify(r.entries), secrets);

  answer = () => new Response('<html>cuerpo privado</html>', { status: 502, statusText: 'Bad Gateway' });
  r = await record(() => Social.getUserProfile('pepita'));
  assert.equal(r.error!.message, 'Bad Gateway', 'an HTML page is not a message');
  assert.equal(r.entries[0].context?.op, 'GET /api/users/:id/profile');
  assert.equal(r.entries[0].error?.kind, 'http.5xx');
  assert.doesNotMatch(JSON.stringify(r.entries), secrets);

  answer = () => new Response('<html>portal del hotel, cuerpo privado</html>');
  r = await record(() => Social.checkServerHealth('https://sync.example'));
  assert.equal(r.entries[0].event, 'server.bad_answer');
  assert.doesNotMatch(JSON.stringify(r.entries), secrets);
});

test('a server that stays down leaves one entry, not one per attempt', async () => {
  answer = () => {
    throw new TypeError('fetch failed');
  };
  const { entries } = await record(async () => {
    for (let i = 0; i < 20; i++) await Social.listFriends().catch(() => undefined);
  });
  assert.equal(entries.reduce((n, e) => n + (e.count ?? 1), 0), 1);
  answer = () => json([]);
  await Social.listFriends();
  answer = () => {
    throw new TypeError('fetch failed');
  };
  assert.equal((await record(() => Social.listFriends().catch(() => undefined))).entries.length, 1, 'down again after working');
});

/* ───────────── core commands ───────────── */

test('commands that fail say which title or source they were about', async () => {
  resetCore();
  await api().listExtensions();
  core.addToLibrary = async () => {
    throw new Error('Database error: boom');
  };
  let r = await record(() => api().addToLibrary({ id: 'mangapill-en::/m/1', sourceId: 'mangapill-en', type: 'manga', url: '/m/1', title: 'Berserk' }));
  assert.equal(r.error!.message, 'Database error: boom', 'the caller sees the same error');
  let c = r.entries[0].context!;
  assert.equal(c['media.title'], 'Berserk');
  assert.equal(c['media.id'], 'mangapill-en::/m/1');
  assert.equal(c['item.url'], '/m/1');
  assert.equal(c['source.name'], 'MangaPill');

  for (const [method, arg, expected] of [
    ['enqueueDownload', { mediaId: 'm', sourceId: 's', mediaTitle: 'Berserk', itemUrl: '/c/1', itemName: 'Cap 1', type: 'manga' }, { 'media.title': 'Berserk', 'item.name': 'Cap 1', 'source.id': 's' }],
    ['createCategory', { name: 'Leyendo', type: 'manga' }, { category: 'Leyendo', 'extension.name': undefined }],
    ['addExternalRepo', { name: 'Repo', url: 'https://r.example/index.json', type: 'manga' }, { 'item.name': 'Repo', 'item.url': 'https://r.example/index.json', 'extension.name': undefined }],
    ['uninstallApkExtension', 'eu.x.y', { 'extension.pkg': 'eu.x.y' }],
    ['restoreBackup', { dataBase64: 'AAAASECRET', fileName: 'copia.tachibk' }, { 'file.name': 'copia.tachibk' }],
  ] as const) {
    core[method] = async () => Promise.reject(new Error('boom'));
    r = await record(() => (api() as unknown as Record<string, (a: unknown) => Promise<unknown>>)[method](arg));
    c = r.entries[0].context!;
    for (const [key, value] of Object.entries(expected)) assert.equal(c[key], value, `${method}: ${key}`);
    assert.doesNotMatch(JSON.stringify(r.entries), /AAAASECRET/);
  }
});

test('commands that answer with an error leave an entry too', async () => {
  resetCore();
  Object.assign(core, {
    testSuwayomiConnection: async () => ({ ok: false, error: 'connection refused' }),
    testAnimeBridge: async () => ({ ok: false }),
    checkForUpdates: async () => ({ available: false, error: 'HTTP 403 rate limit' }),
  });
  let r = await record(() => api().testSuwayomiConnection('http://user:pw@naski:4567', 'tok-secreto'));
  assert.deepEqual(r.value, { ok: false, error: 'connection refused' });
  assert.equal(r.entries[0].event, 'bridge.unreachable');
  assert.equal(r.entries[0].error?.kind, 'network.connection');
  assert.equal(r.entries[0].context?.['url.host'], 'naski');
  assert.doesNotMatch(JSON.stringify(r.entries), /tok-secreto|pw/);
  assert.equal((await record(() => api().testAnimeBridge())).entries.length, 1);
  r = await record(() => api().checkForUpdates());
  assert.equal(r.entries[0].event, 'app.update_check_failed');
  core.checkForUpdates = async () => ({ available: true, error: 'sin firma' });
  core.testSuwayomiConnection = async () => ({ ok: true });
  assert.equal((await record(() => api().checkForUpdates())).entries.length, 0);
  assert.equal((await record(() => api().testSuwayomiConnection('http://naski:4567'))).entries.length, 0);
});

/* ───────────── .json backups ───────────── */

const NO_SETTINGS = async () => undefined;
const file = (value: unknown) => new Blob([typeof value === 'string' ? value : JSON.stringify(value)]);
const restore = (value: unknown, name = 'copia.json') => record(() => Backup.restoreBackupFile(file(value), name, NO_SETTINGS));
const backupOf = (o: object) => ({ format: 'kaniyomi-backup', version: 1, library: [], progress: [], history: [], externalRepos: [], ...o });

test('an incomplete backup is still created, and says what it lacks', async () => {
  resetCore();
  core.getLibrary = async () => [title(1), title(2), title(3)];
  const bad = (n: number) => ({ mediaId: title(n).mediaId, error: 'Database error: Invalid column type' });
  core.getProgressPage = async () => ({ entries: [read(1)], next: null, unreadable: [bad(2), bad(3), bad(3)] });
  core.getSettings = async () => Promise.reject(new Error('nope'));
  const before = clicks;
  const { value, entries } = await record(() => Backup.exportBackup());
  assert.equal(clicks, before + 1);
  assert.deepEqual(value!.missing, ['El progreso de 2 obras', 'Los ajustes de la app']);
  assert.equal(end(entries).context?.outcome, 'partial');
  assert.deepEqual(stats(end(entries)).unread, { progress: 2, settings: 1 });
  resetCore();
  const whole = await record(() => Backup.exportBackup());
  assert.deepEqual(whole.value!.missing, []);
  assert.equal(end(whole.entries).context?.outcome, 'ok');
});

/** The core, with `rows` of progress and pages of `size`. */
const paged = (rows: ProgressEntry[], size = 1000) => async (after = 0) => ({ entries: rows.slice(after, after + size), next: after + size < rows.length ? after + size : null, unreadable: [] });

test('backups and sync carry the progress of more than 1,000 titles that are not in the library', async () => {
  resetCore();
  const rows = Array.from({ length: 2500 }, (_, i) => read(i + 1, { updatedAt: 1000 + i }));
  rows.push(read(1, { itemUrl: '/c/2', updatedAt: 9000 }));
  // What `getHistory` really does.
  core.getHistory = async (limit: number) => rows.slice(0, Math.min(limit, 1000));
  core.getProgressPage = paged(rows);
  const saved: Blob[] = [];
  const { createObjectURL } = URL;
  URL.createObjectURL = (blob: Blob) => (saved.push(blob), 'blob:x');
  const { value, entries } = await record(() => Backup.exportBackup());
  URL.createObjectURL = createObjectURL;
  assert.deepEqual(value!.missing, []);
  const copy = JSON.parse(await saved[0].text());
  assert.equal(copy.progress.length, 2501);
  assert.equal(copy.history.length, 2500, 'one per title');
  assert.equal(copy.history[0].itemUrl, '/c/2', 'the latest one, newest first');
  assert.equal(stats(end(entries)).history, 2500);

  let pushed: { progress: ProgressEntry[] } | undefined;
  answer = (url, init) => {
    if (url.includes('/snapshot')) return json({ ...snapshot, library: [] });
    if (url.includes('/push')) pushed = JSON.parse(String(init.body));
    return json({});
  };
  await record(() => runFullSync());
  assert.equal(pushed?.progress.length, 2501);
});

test('when the progress cannot be read in pages, the library is still asked title by title', async () => {
  resetCore();
  core.getLibrary = async () => [title(1), title(2)];
  core.getProgressPage = async (after: number) => (after ? Promise.reject(new Error('Database error: database disk image is malformed')) : { entries: [read(7)], next: 5, unreadable: [] });
  core.getProgressForMedia = async (id: string) => (id === title(1).mediaId ? [read(1)] : Promise.reject(new Error('boom')));
  const heard: string[] = [];
  const { progress } = await Social.collectLocalSyncData((what, _err, id) => heard.push(`${what} ${id ?? ''}`.trim()));
  assert.deepEqual(progress.map((p) => p.mediaId), [read(7).mediaId, read(1).mediaId]);
  assert.deepEqual(heard, ['history', `progress ${title(2).mediaId}`]);
});

test('the restore dialog shows what the core says it left out', async () => {
  resetCore();
  // `the_summary_reaches_the_screen_as_it_expects` in `db.rs` checks that the core answers exactly this.
  const summary = JSON.parse(readFileSync(new URL('./restore-summary.json', import.meta.url), 'utf8')) as BackupRestoreSummary;
  core.restoreBackup = async () => summary;
  core.getBackupSourceNames = async () => ({});
  const result = await restoreFile(new Blob(['x']), 'copia.tachibk', {} as never);
  assert.deepEqual([result.skippedTitles, result.skippedItems, result.skipped], [summary.skippedTitles, summary.skippedItems, summary.skipped]);
  const html = renderToStaticMarkup(createElement(SkippedNote, { result, ctx: {} as never }));
  assert.match(html, /2 títulos no se pudieron restaurar/);
  assert.match(html, /1 capítulo o episodio/);
  for (const { title: name, source, reason } of summary.skipped) assert.ok(name && reason && html.includes(name) && html.includes([source, reason].filter(Boolean).join(' · ')), html);
});

test('the note counts chapters apart and only says «más» when the list is cut', () => {
  const note = (result: object) => renderToStaticMarkup(createElement(SkippedNote, { result: { skippedTitles: 0, skippedItems: 0, skippedChapters: 0, skippedUnlisted: 0, skipped: [], ...result } as never, ctx: {} as never }));
  const one = [{ title: 'Con daños', source: '', reason: '2 capítulos y 1 entrada del historial con datos dañados' }];
  const html = note({ skippedTitles: 1, skippedItems: 3, skippedChapters: 2, skipped: [{ title: 'Rota', source: '', reason: 'Está dañada' }, ...one] });
  assert.match(html, /Tampoco 2 capítulos o episodios ni 1 dato de historial o seguimiento de otros/);
  assert.doesNotMatch(html, /Y [0-9.]+ más/);
  assert.match(note({ skippedItems: 3, skippedChapters: 2, skipped: one }), />2 capítulos o episodios y 1 dato de historial o seguimiento no se pudieron restaurar</);
  assert.match(note({ skippedItems: 1, skipped: one }), />1 dato de historial o seguimiento no se pudo restaurar</);
  assert.match(note({ skippedItems: 1, skippedChapters: 1, skipped: one }), />1 capítulo o episodio no se pudo restaurar</);
  assert.match(note({ skippedTitles: 150, skippedUnlisted: 50, skipped: one }), /Y 50 más/);
});

test('a backup that cannot read the library fails, inside its run', async () => {
  resetCore();
  core.getLibrary = async () => Promise.reject(new Error('Database error: disk I/O error'));
  const { error, entries } = await record(() => Backup.exportBackup());
  assert.match(error!.message, /disk I\/O/);
  assert.equal(end(entries).context?.outcome, 'failed');
});

test('a file that is not a backup leaves a failed run, without its text', async () => {
  resetCore();
  for (const [text, message] of [
    ['{"library": [{"title": "Título privado"', /dañado/],
    ['Título privado', /dañado/],
    ['{"titulo":"Título privado"}', /no parece un respaldo/],
  ] as const) {
    const { error, entries } = await restore(text, 'roto.json');
    assert.match(error!.message, message);
    assert.match(error!.message, /No se cambió nada en tu biblioteca$/);
    assert.equal(byEvent(entries, 'run.start')[0].context?.['file.name'], 'roto.json');
    assert.equal(byEvent(entries, 'restore.failed')[0].context?.step, 'parse');
    assert.equal(end(entries).context?.outcome, 'failed');
    assert.doesNotMatch(JSON.stringify(entries), /privado/);
  }
});

test('damaged rows are skipped, counted and listed; the rest is restored', async () => {
  resetCore();
  const added: string[] = [];
  core.getLibrary = async () => [title(9)];
  core.addToLibrary = async (item: { id: string; title: string }) => {
    if (item.title === 'Título 3') throw new Error('addToLibrary: invalid MediaItem');
    added.push(item.title);
    return item;
  };
  core.saveProgress = async (p: ProgressEntry) => (p.itemUrl === '/c/2' ? Promise.reject(new Error('constraint failed')) : p);
  const bad = { ...read(4), itemUrl: undefined };
  const { value, entries } = await restore(
    backupOf({
      library: [title(1), title(2, { title: '' }), title(3), title(9), null, 'x', title(5, { type: 'novela' as never }), title(6)],
      history: [bad],
      progress: [read(1), read(2), bad],
      externalRepos: { not: 'a list' },
    }),
  );
  assert.deepEqual(added, ['Título 1', '2', 'Título 6']);
  assert.equal(value!.library, 3);
  assert.equal(value!.existing, 1, 'what was already here is not a failure');
  assert.equal(value!.progress, 1);
  assert.equal(value!.skippedTitles, 4);
  assert.equal(value!.skippedItems, 2, 'the same row in the history counts once');
  assert.deepEqual([value!.skippedChapters, value!.skippedUnlisted], [2, 0]);
  assert.deepEqual(
    value!.skipped.map((s) => [s.title, s.reason]),
    [
      ['Sin título', 'No tiene identificador'],
      ['Sin título', 'No tiene identificador'],
      ['Título 5', 'No es ni manga ni anime'],
      ['Título 3', 'No se pudo guardar en la biblioteca'],
      ['Título 4', 'No indica el capítulo o episodio'],
      ['Título 2 · Capítulo 1', 'No se pudo guardar su progreso'],
    ],
  );
  assert.match(value!.warnings[0], /repositorios/);
  assert.equal(value!.warnings[1], '1 obra no tenía nombre en la copia. Ahora se llama «2»');
  assert.equal(end(entries).context?.outcome, 'partial');
  assert.equal(stats(end(entries)).skippedTitles, 4);
  assert.deepEqual(stats(end(entries)).byStep, { 'repositories-damaged': 1, 'library-damaged': 3, 'progress-damaged': 1, 'library-add': 1, progress: 1 });
});

test('the list holds 100 at most, titles first', async () => {
  resetCore();
  const { value } = await restore(backupOf({ library: Array.from({ length: 250 }, (_, i) => title(i, { url: '' })), progress: [{ ...read(1), itemUrl: '' }] }));
  assert.equal(value!.skippedTitles, 250);
  assert.equal(value!.skipped.length, Backup.MAX_SKIPPED);
  assert.equal(value!.skippedUnlisted, 151);
  const few = (await restore(backupOf({ library: [title(1, { url: '' })], progress: [{ ...read(1), itemUrl: '' }] }))).value!;
  assert.deepEqual(few.skipped.map((s) => s.title), ['Título 1', 'Título 1']);
});

test('a database that cannot be written stops the restore and says so', async () => {
  resetCore();
  let calls = 0;
  core.addToLibrary = async (item: object) => {
    if (++calls > 2) throw new Error('Database error: database or disk is full');
    return item;
  };
  const { error, entries } = await restore(backupOf({ library: Array.from({ length: 50 }, (_, i) => title(i)) }));
  assert.equal(calls, 3);
  assert.match(error!.message, /la restauración se detuvo.*se conserva/);
  assert.equal(byEvent(entries, 'restore.failed')[0].context?.step, 'library');
  assert.equal(stats(byEvent(entries, 'restore.stopped')[0]).library, 2, 'how far it got');
  assert.equal(stats(byEvent(entries, 'restore.stopped')[0]).file.library, 50);

  core.getLibrary = async () => Promise.reject(new Error('Database error: unable to open database file'));
  assert.match((await restore(backupOf({ library: [title(1)] }))).error!.message, /no se restauró nada/);
});

test('what this device cannot read during a restore is recorded, and the restore goes on', async () => {
  resetCore();
  core.getLibrary = async () => Promise.reject(new Error('Database error: Invalid column type Text at index 3'));
  core.getProgressForMedia = async () => Promise.reject(new Error('boom'));
  core.listExternalRepos = async () => Promise.reject(new Error('boom'));
  const { value, entries } = await restore(backupOf({ library: [title(1)], progress: [read(1)], externalRepos: [{ name: 'r', url: 'https://r.example', type: 'manga' }] }));
  assert.deepEqual([value!.library, value!.progress, value!.repos], [1, 1, 1]);
  assert.deepEqual(stats(end(entries)).byStep, { 'read-library': 1, 'read-progress': 1, 'read-repositories': 1 });
});

test('a whole backup restores as before', async () => {
  resetCore();
  const { value, entries } = await restore(backupOf({ library: [title(1)], progress: [read(1)] }));
  assert.deepEqual([value!.skippedTitles, value!.skippedItems, value!.skipped, value!.warnings], [0, 0, [], []]);
  assert.equal(end(entries).context?.outcome, 'ok');
  assert.equal(stats(end(entries)).file.library, 1);
});

/* ───────────── library updates ───────────── */

test('a library update is a run: totals, failures by source and what has no source', async () => {
  resetCore();
  core.getLibrary = async () => [title(1), title(2), title(3), title(4), title(5, { sourceId: 'backup:77' })];
  core.getChaptersOrEpisodes = async (id: string) => {
    if (id === 's2') throw new Error('HTTP 404 Not Found');
    if (id === 's3') return [];
    return [{ url: '/c/1', name: 'Cap 1', number: 1 }];
  };
  const { entries } = await record(() => refreshLibrary('all', (id) => !id.startsWith('backup:'), 'auto'));
  const [failed] = byEvent(entries, 'library.source_failed');
  assert.equal(failed.context?.['source.id'], 's2');
  assert.deepEqual((failed.context!.samples as unknown[])[0], { 'media.id': 's2::/m/2', 'media.title': 'Título 2', 'item.url': '/m/2', reason: 'HTTP 404 Not Found' });
  const s = stats(end(entries));
  assert.equal(end(entries).context?.outcome, 'partial');
  assert.deepEqual([s.library, s.total, s.checked, s.failed, s.notChecked], [5, 4, 3, 1, 1]);
  assert.deepEqual(s.withoutSource, { count: 1, bySource: { 'backup:77': 1 } });
  assert.deepEqual(s.empty, { count: 1, bySource: { s3: 1 } });
  assert.deepEqual(s.bySource, { s2: 1 });
  assert.equal(byEvent(entries, 'run.start')[0].context?.reason, 'auto');
});

test('an update that cannot read the library fails', async () => {
  resetCore();
  core.getLibrary = async () => Promise.reject(new Error('Database error: boom'));
  const { entries } = await record(() => refreshLibrary('all', () => true));
  assert.equal(end(entries).context?.outcome, 'failed');
  assert.equal(byEvent(entries, 'library.update_failed').length, 1);
});

test('slow answers count as failures; 10,000 failing titles are one entry per source and cheap', async () => {
  const at = performance.now();
  const { entries } = await record(() => {
    const diary = startUpdateLog('manual', 'all');
    for (let i = 0; i < 10_000; i++) diary.failed([title(i, { sourceId: `s${i % 30}` })], new Error('La fuente tardó demasiado en responder'));
    diary.end({ total: 10_000, checked: 0 });
  });
  const took = performance.now() - at;
  assert.equal(entries.length, 32, 'start, 30 sources and end');
  assert.equal(end(entries).context?.outcome, 'failed');
  assert.deepEqual(stats(end(entries)).byKind, { 'network.timeout': 10_000 });
  assert.equal((entries[1].context!.samples as unknown[]).length, 10);
  assert.ok(took < 1000, `${Math.round(took)} ms`);
});

/* ───────────── export ───────────── */

test('an export never waits for a core that fails or does not answer', async () => {
  assert.equal(await answerOr(async () => 1, 0), 1);
  assert.equal(await answerOr(async () => Promise.reject(new Error('x')), 0), 0);
  assert.equal(await answerOr(() => { throw new Error('x'); }, 0), 0);
  const keepAlive = setTimeout(() => undefined, 1000);
  assert.equal(await answerOr(() => new Promise<number>(() => undefined), 7, 20), 7);
  clearTimeout(keepAlive);
});
