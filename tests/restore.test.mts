/**
 * Restoring a copy over what is already here: nothing read, bookmarked, categorised or linked is lost
 * without saying so. It uses the core of the web preview; the Rust one has the same cases in `db.rs`.
 *
 *   npx tsx tests/restore.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { readFileSync } from 'node:fs';
import type { BackupRestoreSummary, DiagnosticsEntryInput, KaniyomiApi, LibraryEntry, MediaItem, ProgressEntry } from '../shared/types.ts';

// The screens import pictures, which only Vite understands.
(Module as unknown as { _extensions: Record<string, (m: { exports: unknown }, file: string) => void> })._extensions['.svg'] = (m, path) => {
  m.exports = path;
};

/* ───────────── a browser with a storage of a given size ───────────── */

const storage = new Map<string, string>();
let quota = Infinity;
const used = (except = '') => [...storage].reduce((n, [k, v]) => (k === except ? n : n + k.length + v.length), 0);
Object.assign(globalThis, {
  localStorage: {
    get length() {
      return storage.size;
    },
    key: (i: number) => [...storage.keys()][i] ?? null,
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (used(k) + k.length + v.length > quota) throw Object.assign(new Error(`Setting the value of '${k}' exceeded the quota.`), { name: 'QuotaExceededError' });
      storage.set(k, String(v));
    },
    removeItem: (k: string) => void storage.delete(k),
  },
  FileReader: class {
    result = '';
    onload?: () => void;
    readAsDataURL(blob: Blob) {
      void blob.arrayBuffer().then((b) => {
        this.result = `data:;base64,${Buffer.from(b).toString('base64')}`;
        this.onload?.();
      });
    }
  },
});
let core: KaniyomiApi;
Object.assign(globalThis, {
  window: Object.assign(new EventTarget(), {
    kaniyomi: new Proxy({} as KaniyomiApi, { get: (_, k) => (core as unknown as Record<string | symbol, unknown>)[k], has: (_, k) => k in core }),
    setTimeout: (fn: () => void) => (queueMicrotask(fn), 0),
    clearTimeout: () => undefined,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  }),
  document: Object.assign(new EventTarget(), {
    documentElement: { style: { setProperty() {} }, classList: { toggle() {}, add() {}, remove() {} }, dataset: {}, setAttribute() {}, removeAttribute() {} },
    body: { appendChild() {} },
    createElement: () => ({ click() {}, remove() {} }),
    querySelector: () => null,
    querySelectorAll: () => [],
  }),
});

const { createMockApi } = await import('../src/lib/mockApi.ts');
const { log } = await import('../src/lib/diagnostics.ts');
const Backup = await import('../src/lib/backup.ts');
const Bookmarks = await import('../src/lib/bookmarks.ts');
const Trackers = await import('../src/lib/trackerStore.ts');
const { missingAdvice, resolveSavedSource } = await import('../src/lib/backupSource.ts');
const { restoreTachibk } = await import('../src/views/settings/backups.ts');

let logged: DiagnosticsEntryInput[] = [];
log.setSender((entries) => void logged.push(...entries));

const clear = () => {
  quota = Infinity;
  storage.clear();
  for (const id of Object.keys(Trackers.getTrackerState().bindings)) for (const p of ['anilist', 'mal'] as const) Trackers.unbindTracker(id, p);
  storage.clear();
  logged = [];
};
/** An app with nothing in it. */
const empty = async (): Promise<KaniyomiApi> => {
  core = createMockApi();
  for (const e of await core.getLibrary()) await core.removeFromLibrary(e.mediaId);
  await core.clearHistory();
  for (const c of await core.listCategories()) await core.deleteCategory(c.id);
  clear();
  return core;
};

const DAY = 86_400_000;
const title = (n: number, o: Partial<LibraryEntry> = {}): LibraryEntry => ({
  mediaId: `s::/m/${n}`, sourceId: 's', type: 'manga', url: `/m/${n}`, title: `Título ${n}`, category: 'Default', addedAt: 3 * DAY, lastUpdatedAt: 9 * DAY, ...o,
});
const read = (n: number, o: Partial<ProgressEntry> = {}): ProgressEntry => ({
  mediaId: `s::/m/${n}`, sourceId: 's', type: 'manga', mediaTitle: `Título ${n}`, mediaUrl: `/m/${n}`, itemUrl: '/c/1', itemName: 'Capítulo 1', itemNumber: 1, position: 3, total: 20, completed: false, updatedAt: 5 * DAY, ...o,
});
const item = (e: LibraryEntry): MediaItem => ({ id: e.mediaId, sourceId: e.sourceId, type: e.type, url: e.url, title: e.title });
const backupOf = (o: object) => ({ format: 'kaniyomi-backup', version: 1, library: [], progress: [], history: [], externalRepos: [], ...o });
const restoreJson = (value: object, apply: () => Promise<void> = async () => undefined) => Backup.restoreBackupFile(new Blob([JSON.stringify(value)]), 'copia.json', apply);
const point = (p: ProgressEntry) => [p.position, p.total, p.completed, p.updatedAt];

/* ───────────── .json ───────────── */

test('a .json copy keeps the date of everything', async () => {
  await empty();
  await restoreJson(backupOf({ library: [title(1)], progress: [read(1)] }));
  const [entry] = await core.getLibrary();
  assert.deepEqual([entry.addedAt, entry.lastUpdatedAt], [3 * DAY, 9 * DAY]);
  assert.equal((await core.getProgressForMedia('s::/m/1'))[0].updatedAt, 5 * DAY);
});

test('a .json copy joins the rows that are here by the shared rule', async () => {
  const { rows } = JSON.parse(readFileSync(new URL('./restore-progress-vectors.json', import.meta.url), 'utf8')) as { rows: Array<[string, ...Array<[number, number, boolean, number]>]> };
  assert.ok(rows.length > 10);
  const row = ([position, total, completed, updatedAt]: [number, number, boolean, number]) => read(1, { position, total, completed, updatedAt });
  for (const [name, here, copy, expected] of rows) {
    await empty();
    await core.saveProgress(row(here));
    await restoreJson(backupOf({ progress: [row(copy)] }));
    assert.deepEqual(point((await core.getProgressForMedia('s::/m/1'))[0]), expected, name);
  }
});

test('a title that is here keeps its category, unless it has none', async () => {
  await empty();
  await core.createCategory({ name: 'Leyendo', type: 'manga' });
  await core.addToLibrary(item(title(1)), 'Leyendo');
  await core.addToLibrary(item(title(2)));
  const s = await restoreJson(
    backupOf({
      library: [title(1, { category: 'Default' }), title(2, { category: 'Acción' }), title(3, { category: 'Oculta' })],
      categories: [
        { id: 1, name: 'Acción', type: 'manga', sortOrder: 0, hidden: false },
        { id: 2, name: 'Oculta', type: 'manga', sortOrder: 1, hidden: true },
        { id: 3, name: 'Vacía', type: 'anime', sortOrder: 0, hidden: false },
      ],
    }),
  );
  assert.deepEqual(Object.fromEntries((await core.getLibrary()).map((e) => [e.title, e.category])), { 'Título 1': 'Leyendo', 'Título 2': 'Acción', 'Título 3': 'Oculta' });
  assert.deepEqual((await core.listCategories()).map((c) => [c.type, c.name, c.hidden]), [['anime', 'Vacía', false], ['manga', 'Leyendo', false], ['manga', 'Acción', false], ['manga', 'Oculta', true]]);
  assert.deepEqual([s.library, s.existing], [1, 2]);

  // Two different ones: the one here stays, and it is said.
  const other = await restoreJson(backupOf({ library: [title(1, { category: 'Acción' })] }));
  assert.equal((await core.getLibrary()).find((e) => e.title === 'Título 1')!.category, 'Leyendo');
  assert.match(other.warnings.join(), /1 obra ya estaba en otra categoría/);
});

test('an old .json copy, without a list of categories, still has those of its titles', async () => {
  await empty();
  await restoreJson(backupOf({ library: [title(1, { category: 'Acción' }), title(2, { type: 'anime', category: 'Acción' })] }));
  assert.deepEqual((await core.listCategories()).map((c) => [c.type, c.name]), [['anime', 'Acción'], ['manga', 'Acción']]);
});

test('a .json copy goes out and comes back with everything', async () => {
  await empty();
  await core.createCategory({ name: 'Leyendo', type: 'manga' });
  await core.addToLibrary(item(title(1)), 'Leyendo', 3 * DAY, 9 * DAY);
  await core.saveProgress(read(1, { completed: true }));
  Bookmarks.toggleChapterBookmark('s::/m/1', '/c/1');
  Bookmarks.toggleChapterBookmark('s::/m/1', '/c/7');
  Trackers.importTrackerBindings([{ provider: 'mal', remoteId: 13, type: 'manga', localMediaId: 's::/m/1', title: 'Uno', lastProgress: 4, status: 'CURRENT' }]);
  const before = { library: await core.getLibrary(), progress: await core.getProgressForMedia('s::/m/1'), bindings: Trackers.bindingsFor('s::/m/1') };
  let copy: Blob | undefined;
  URL.createObjectURL = (blob: Blob) => ((copy = blob), 'blob:x');
  assert.deepEqual((await Backup.exportBackup()).missing, []);

  await empty();
  const s = await Backup.restoreBackupFile(copy!, 'copia.json', async () => undefined);
  assert.deepEqual(await core.getLibrary(), before.library);
  assert.deepEqual(JSON.parse(JSON.stringify(await core.getProgressForMedia('s::/m/1'))), before.progress);
  assert.deepEqual(Bookmarks.getBookmarks(), { 's::/m/1': ['/c/1', '/c/7'] });
  assert.deepEqual(Trackers.bindingsFor('s::/m/1'), before.bindings);
  assert.deepEqual([s.bookmarks, s.trackers, s.warnings], [2, 1, []]);
  assert.deepEqual([s.restoredIds, s.libraryWasEmpty], [['s::/m/1'], true]);
});

test('a .json restore tells which titles it touched, also when it stops halfway', async () => {
  await empty();
  await core.addToLibrary(item(title(1)));
  const copy = backupOf({ library: [title(1), title(2)], progress: [read(2), read(7)] });
  let s = await restoreJson(copy);
  assert.deepEqual([[...s.restoredIds].sort(), s.libraryWasEmpty], [['s::/m/1', 's::/m/2', 's::/m/7'], false]);
  s = await restoreJson(copy);
  assert.equal(s.restoredIds.length, 3, 'again, with nothing to write');

  await empty();
  const save = core.saveProgress;
  core = { ...core, saveProgress: async (e) => (e.mediaId === 's::/m/7' ? Promise.reject(new Error('Database error: database or disk is full')) : save(e)) };
  const stopped = await restoreJson(copy).then(
    () => assert.fail('it did not stop'),
    (e: unknown) => e,
  );
  assert.ok(stopped instanceof Backup.RestoreStopped);
  assert.deepEqual([[...stopped.restoredIds].sort(), stopped.libraryWasEmpty], [['s::/m/1', 's::/m/2'], true]);
  assert.doesNotMatch(stopped.message, /database|disk/i, 'the technical cause is in the log');
  await log.flush();
  assert.match(JSON.stringify(logged), /disk is full/);
});

test('settings that cannot be applied do not spoil the rest', async () => {
  await empty();
  const s = await restoreJson(backupOf({ library: [title(1)], settings: { suwayomiUrl: 'https://x.example' } }), async () => Promise.reject(new Error('boom')));
  assert.equal(s.library, 1);
  assert.deepEqual([s.settings, s.warnings], [false, ['Los ajustes de la copia no se pudieron aplicar']]);
});

test('odd values of a hand-edited .json copy do not reach the core', async () => {
  await empty();
  const s = await restoreJson(
    backupOf({
      library: [title(1, { addedAt: 'ayer' as never, author: 5 as never })],
      progress: [read(1, { position: null as never, total: '20' as never, updatedAt: 1_700_000_000, sourceId: undefined as never, mediaTitle: undefined as never })],
      bookmarks: { 's::/m/1': ['/c/1', 3, '', '/c/1'], bad: 'x' },
      tracking: { 's::/m/1': [{ provider: 'kitsu', remoteId: 1, type: 'manga' }, { provider: 'anilist', remoteId: 2, type: 'manga' }], bad: 4 },
      categories: 'x',
    }),
  );
  assert.deepEqual([s.library, s.progress, s.bookmarks, s.trackers, s.skipped], [1, 1, 1, 1, []]);
  const [row] = await core.getProgressForMedia('s::/m/1');
  assert.deepEqual([row.sourceId, row.position, row.updatedAt], ['s', 0, 1_700_000_000_000]);
});

/* ───────────── .tachibk ───────────── */

const summary: BackupRestoreSummary = {
  format: 'mihon', mangaCount: 1, animeCount: 0, categoriesCount: 0, progressCount: 0, sourcesMapped: 0, warnings: ['Aviso del núcleo'], skippedTitles: 0, skippedItems: 0, skippedChapters: 0, skipped: [], skippedUnlisted: 0,
  reposCount: 0, restoredIds: ['s::/m/1'], libraryWasEmpty: false,
  bookmarks: [['s::/m/1', ['/c/1', '/c/2']]],
  tracking: [
    { localMediaId: 's::/m/1', provider: 'anilist', remoteId: 5, type: 'manga', title: 'Uno', lastProgress: 7, status: 'CURRENT' },
    { localMediaId: 's::/m/1', provider: 'mal', remoteId: 6, type: 'manga', title: 'Uno', lastProgress: 7 },
  ],
};

test('bookmarks and links of a .tachibk join those that are here', async () => {
  await empty();
  Bookmarks.toggleChapterBookmark('s::/m/1', '/c/2');
  Bookmarks.toggleChapterBookmark('other', '/c/9');
  Trackers.importTrackerBindings([
    { provider: 'anilist', remoteId: 99, type: 'manga', localMediaId: 's::/m/1' },
    { provider: 'mal', remoteId: 6, type: 'manga', localMediaId: 's::/m/1', lastProgress: 12, score: 8 },
  ]);
  let input: { installedSources?: unknown } | undefined;
  core = { ...core, restoreBackup: async (i) => ((input = i), structuredClone(summary)) };
  const extension = (id: string, type: 'manga' | 'anime') => ({ id, type }) as never;
  const s = await restoreTachibk(new Blob(['x']), 'a.tachibk', [extension('apk-manga::org.x::-12', 'manga'), extension('aniyomi-bridge::7', 'anime'), extension('mangapill-en', 'manga'), extension('suwayomi:3', 'manga')]);
  assert.deepEqual(input!.installedSources, [
    { type: 'manga', id: '-12', sourceId: 'apk-manga::org.x::-12' },
    { type: 'anime', id: '7', sourceId: 'aniyomi-bridge::7' },
  ]);
  assert.deepEqual(Bookmarks.getBookmarks(), { 's::/m/1': ['/c/2', '/c/1'], other: ['/c/9'] });
  const links = Object.fromEntries(Trackers.bindingsFor('s::/m/1').map((b) => [b.provider, [b.remoteId, b.lastProgress, b.score]]));
  assert.deepEqual(links, { anilist: [99, undefined, undefined], mal: [6, 12, 8] }, 'another entry stays; the same one keeps the furthest');
  assert.deepEqual([s.bookmarks, s.trackers, s.restoredIds, s.libraryWasEmpty, s.warnings], [2, 1, ['s::/m/1'], false, ['Aviso del núcleo']]);
});

test('bookmarks that do not fit are counted, said and logged; the first ones and those here stay', async () => {
  await empty();
  Bookmarks.toggleChapterBookmark('mine', '/c/1');
  quota = 5_000_000;
  const many = Array.from({ length: 4000 }, (_, i) => [`backup:1234567890::/manga/un-titulo-largo-${i}`, Array.from({ length: 40 }, (_, c) => `/manga/un-titulo-largo-${i}/capitulo-${c}`)] as [string, string[]]);
  core = { ...core, restoreBackup: async () => ({ ...summary, warnings: [], tracking: [], bookmarks: many }) };
  const at = performance.now();
  const s = await restoreTachibk(new Blob(['x']), 'a.tachibk');
  assert.ok(performance.now() - at < 8000, `${Math.round(performance.now() - at)} ms`);
  // Only numbers from here on: an assertion that prints 160,000 entries takes 8 GB.
  assert.ok(typeof s.bookmarks === 'number');
  const here = Bookmarks.getBookmarks();
  assert.deepEqual(here.mine, ['/c/1']);
  const stored = Object.values(here).flat().length - 1;
  assert.equal(s.bookmarks, stored);
  assert.ok(stored > 50_000, `${stored} of 160,000`);
  assert.equal(here[many[0][0]]?.length, 40, 'in order');
  assert.match(s.warnings.join(), new RegExp(`${(160_000 - stored).toLocaleString('es')} marcadores no caben`));
  assert.ok(used() < quota - 400_000, 'and there is room left for the rest of the app');
  assert.equal(storage.has('kaniyomi:restore.room'), false);
  await log.flush();
  const [entry] = logged.filter((e) => e.event === 'restore.bookmarks_left_out');
  assert.equal((entry.context!.stats as { leftOut: number }).leftOut, 160_000 - stored);
  // A full storage changes nothing.
  quota = used();
  assert.deepEqual({ ...Bookmarks.importBookmarks([['new', ['/c/1']]]), titlesLeftOut: [] }, { kept: 0, leftOut: 1, titlesLeftOut: [] });
  assert.equal('new' in Bookmarks.getBookmarks(), false);
});

test('a file that cannot be read says so', async () => {
  await empty();
  const broken = { size: 1, text: async () => Promise.reject(Object.assign(new Error('The requested file could not be read'), { name: 'NotReadableError' })) } as unknown as Blob;
  await assert.rejects(Backup.restoreBackupFile(broken, 'x.json', async () => undefined), /^Error: No se pudo leer el archivo/);
});

/* ───────────── R6: titles whose source was not installed when they were restored ───────────── */

const PC = { isAndroid: false, suwayomiEnabled: true, animeBridgeEnabled: true, suwayomiOnline: true, animeBridgeOnline: true };
const PHONE = { isAndroid: true, suwayomiEnabled: false };
const extension = (id: string, type = 'manga') => ({ id, name: id, type, lang: 'es', version: '1', baseUrl: '', supportsLatest: true }) as never;
const saved = (type = 'manga') => ({ sourceId: 'backup:-691', type, title: 'Uno', url: '/m/1' }) as never;
const catalogOf = (type = 'manga') => [{ repoId: '', repoName: '', name: 'Olympus', pkg: 'x.es.olympus', apk: 'a.apk', apkUrl: 'https://h/a.apk', lang: 'es', version: '1', code: 1, nsfw: false, type, sources: [{ name: 'Olympus', lang: 'es', id: '-691', baseUrl: '' }] }] as never;

test('a title of a copy opens with the extension that has its exact source id, once installed', () => {
  for (const [type, id, lookup] of [
    ['manga', 'apk-manga::x.es.olympus::-691', 'url'],
    ['manga', 'suwayomi:-691', 'title'],
    ['anime', 'apk-anime::x.es.olympus::-691', 'url'],
    ['anime', 'aniyomi-bridge::-691', 'url'],
  ] as const) {
    const found = resolveSavedSource(saved(type), [extension(id, type)], PC) as { status: string; resolvedSourceId: string; lookup: string };
    assert.deepEqual([found.status, found.resolvedSourceId, found.lookup], ['auto-mapped', id, lookup]);
  }
  // Another source of the same package, another kind, or a similar id is not it.
  for (const [id, type] of [['apk-manga::x.es.olympus::691', 'manga'], ['apk-anime::x.es.olympus::-691', 'anime'], ['apk-manga::x.es.olympus::-6912', 'manga']]) {
    assert.equal(resolveSavedSource(saved(), [extension(id, type)], PC).status, 'missing', id);
  }
  // Ids that are not of a copy are looked up as always.
  assert.equal(resolveSavedSource({ ...(saved() as object), sourceId: 'mangadex-es' } as never, [extension('mangadex-es')], PC).status, 'ready');
});

test('without it, the advice is only what works', () => {
  const missing = (context: object) => {
    const found = resolveSavedSource(saved(), [extension('mangadex-es')], context as never);
    assert.equal(found.status, 'missing');
    return found.status === 'missing' ? found.intervention : (undefined as never);
  };
  const known = missing({ ...PHONE, catalog: catalogOf() });
  assert.deepEqual(known.actions.map((a) => a.kind), ['install-apk', 'migrate-search']);
  assert.deepEqual([known.pkg, known.sourceId, known.id], ['x.es.olympus', 'backup:-691', 'missing:backup:-691']);
  assert.match(missingAdvice(known, 'Olympus'), /^Esta obra viene de una copia y Olympus no está instalada\. Instala su extensión y se abrirá aquí con tu progreso, o cámbiala de fuente$/);

  // In no repository: there is nothing to install yet, and no package to make up.
  const unknown = missing({ ...PHONE, catalog: [] });
  assert.deepEqual(unknown.actions.map((a) => [a.kind, a.primary]), [['migrate-search', true]]);
  assert.equal(unknown.pkg, undefined);
  assert.match(missingAdvice(unknown, 'Olympus'), /Ninguno de tus repositorios tiene su extensión/);
  assert.doesNotMatch(JSON.stringify(unknown), /::-::/);

  // A PC without a server: what is missing first is the server.
  const pc = missing({ isAndroid: false, suwayomiEnabled: false, catalog: catalogOf() });
  assert.deepEqual(pc.actions.map((a) => a.kind), ['migrate-search']);
  assert.match(missingAdvice(pc, 'Olympus'), /activa Suwayomi/);
});
