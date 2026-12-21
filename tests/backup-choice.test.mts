/**
 * Choosing what a copy saves and what it brings back: each option alone, what is never saved, and reading a copy without
 * writing anything. It uses the core of the web preview; the Rust one has the same cases in `backup.rs` and `db.rs`.
 *
 *   npx tsx tests/backup-choice.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import type { BackupContents, BackupParts, DiagnosticsEntryInput, ExtensionMeta, KaniyomiApi, LibraryEntry, MediaItem, ProgressEntry, SourcePreference } from '../shared/types.ts';

// The screens import pictures, which only Vite understands.
(Module as unknown as { _extensions: Record<string, (m: { exports: unknown }, file: string) => void> })._extensions['.svg'] = (m, path) => {
  m.exports = path;
};

/* ───────────── a browser ───────────── */

// The preview waits as a real core would.
const later = globalThis.setTimeout;
globalThis.setTimeout = ((fn: () => void, ms = 0) => later(fn, ms <= 1000 ? 0 : ms)) as typeof setTimeout;

const storage = new Map<string, string>();
/** The copies kept inside the app. */
const kept = new Map<number, Record<string, unknown>>();
let nextId = 1;
const request = <T,>(run: () => T) => {
  const req = { result: undefined as T, onsuccess: undefined as (() => void) | undefined };
  queueMicrotask(() => {
    req.result = run();
    req.onsuccess?.();
  });
  return req;
};
const store = {
  getAll: () => request(() => [...kept.values()]),
  add: (copy: Record<string, unknown>) => request(() => void kept.set(nextId, { ...copy, id: nextId++ })),
  delete: (id: number) => request(() => void kept.delete(id)),
};
let core: KaniyomiApi;
/** Every call the core gets. */
let calls: string[] = [];
let created: Parameters<KaniyomiApi['createBackup']>[0];
let downloads: Array<{ name: string; blob: Blob }> = [];
let lastBlob: Blob;
URL.createObjectURL = (blob: Blob | MediaSource) => ((lastBlob = blob as Blob), 'blob:x');
URL.revokeObjectURL = () => undefined;
Object.assign(globalThis, {
  localStorage: {
    get length() {
      return storage.size;
    },
    key: (i: number) => [...storage.keys()][i] ?? null,
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, String(v)),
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
  indexedDB: {
    open: () =>
      request(() => ({
        close() {},
        transaction: () => {
          const tx = { objectStore: () => store, oncomplete: undefined as (() => void) | undefined };
          later(() => tx.oncomplete?.(), 1);
          return tx;
        },
      })),
  },
  window: Object.assign(new EventTarget(), {
    kaniyomi: new Proxy({} as KaniyomiApi, {
      get: (_, k) => {
        const command = (core as unknown as Record<string | symbol, unknown>)[k];
        if (typeof command !== 'function') return command;
        return (...args: unknown[]) => {
          calls.push(String(k));
          if (k === 'createBackup') created = args[0] as typeof created;
          return (command as (...a: unknown[]) => unknown).apply(core, args);
        };
      },
      has: (_, k) => k in core,
    }),
    setTimeout: (fn: () => void) => (queueMicrotask(fn), 0),
    clearTimeout: () => undefined,
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  }),
  document: Object.assign(new EventTarget(), {
    documentElement: { style: { setProperty() {} }, classList: { toggle() {}, add() {}, remove() {} }, dataset: {}, setAttribute() {}, removeAttribute() {} },
    body: { appendChild() {} },
    createElement: () => ({ download: '', click() { downloads.push({ name: this.download, blob: lastBlob }); }, remove() {} }),
    querySelector: () => null,
    querySelectorAll: () => [],
  }),
});

const { createMockApi } = await import('../src/lib/mockApi.ts');
const { log } = await import('../src/lib/diagnostics.ts');
const { exportBackup, restoreBackupFile } = await import('../src/lib/backup.ts');
const Extras = await import('../src/lib/backupExtras.ts');
const Parts = await import('../src/lib/backupParts.ts');
const Bookmarks = await import('../src/lib/bookmarks.ts');
const Trackers = await import('../src/lib/trackerStore.ts');
const Prefs = await import('../src/lib/preferences.ts');
const S = await import('../src/lib/syncResolver.ts');
const { createBackup, restoreTachibk } = await import('../src/views/settings/backups.ts');
const { dateInName, missingSources, originOf, readBackup } = await import('../src/views/settings/backupFile.ts');
const { restoreFile } = await import('../src/views/settings/data.tsx');
const { restoreOutcome } = await import('../src/views/settings/restoreResult.ts');

let logged: DiagnosticsEntryInput[] = [];
log.setSender((entries) => void logged.push(...entries));

/* ───────────── a device with something of everything ───────────── */

const SOURCE = 'apk-manga::demo.fuente::77';
const EXTENSIONS = [{ id: SOURCE, name: 'Fuente Demo', type: 'manga', configurable: true }] as unknown as ExtensionMeta[];
const PREFERENCES: SourcePreference[] = [
  { type: 'list', id: 'quality', key: 'quality', title: 'Calidad', value: '720p', defaultValue: '1080p', entries: [] },
  { type: 'switch', id: 'nsfw', key: 'nsfw', title: 'Adultos', value: false, defaultValue: false },
  { type: 'text', id: 'user', key: 'user', title: 'Usuario', value: 'someone', defaultValue: '' },
  { type: 'text', id: 'pw', key: 'account_password', title: 'Contraseña', value: 'SECRET-source', defaultValue: '', input: 'password' },
  { type: 'text', id: 'ck', key: 'session_cookie', title: 'Cookie', value: 'SECRET-cookie', defaultValue: '' },
] as unknown as SourcePreference[];
let preferences = structuredClone(PREFERENCES);

const DAY = 86_400_000;
const id = (n: number) => `${SOURCE}::/m/${n}`;
const item = (n: number): MediaItem => ({ id: id(n), sourceId: SOURCE, type: 'manga', url: `/m/${n}`, title: `Título ${n}` });
const read = (n: number): ProgressEntry => ({
  mediaId: id(n), sourceId: SOURCE, type: 'manga', mediaTitle: `Título ${n}`, mediaUrl: `/m/${n}`, itemUrl: '/c/1', itemName: 'Capítulo 1', itemNumber: 1, position: 20, total: 20, completed: true, updatedAt: 5 * DAY,
});
const FORBIDDEN = ['SECRET-pin', 'SECRET-session', 'SECRET-device', 'SECRET-suwayomi', 'SECRET-bridge', 'SECRET-cookie', 'SECRET-verifier', 'SECRET-url'];
const LOGINS = ['SECRET-anilist', 'SECRET-mal', 'SECRET-source'];

/** An app with nothing in it. */
async function empty(): Promise<void> {
  const mock = createMockApi();
  for (const e of await mock.getLibrary()) await mock.removeFromLibrary(e.mediaId);
  await mock.clearHistory();
  for (const c of await mock.listCategories()) await mock.deleteCategory(c.id);
  for (const r of await mock.listExternalRepos()) await mock.removeExternalRepo(r.id);
  core = Object.assign(mock, {
    listExtensions: async () => EXTENSIONS,
    getSourcePreferences: async () => structuredClone(preferences),
    setSourcePreference: async (_source: string, key: string, value: unknown) => {
      preferences = preferences.map((p) => (p.id === key ? ({ ...p, value } as SourcePreference) : p));
      return { accepted: true, preferences: structuredClone(preferences) };
    },
  }) as KaniyomiApi;
  preferences = PREFERENCES.map((p) => ({ ...p, value: (p as { defaultValue?: unknown }).defaultValue }) as SourcePreference);
  for (const p of ['anilist', 'mal'] as const) {
    for (const media of Object.keys(Trackers.getTrackerState().bindings)) Trackers.unbindTracker(media, p);
    await Trackers.disconnectTracker(p);
  }
  Prefs.setPreferences({ themeMode: 'dark', defaultCategory: Prefs.DEFAULT_PREFERENCES.defaultCategory, appLockPin: 'SECRET-pin', lastBackupAt: 0 } as never);
  storage.clear();
  kept.clear();
  calls = [];
  downloads = [];
  logged = [];
}

async function full(): Promise<void> {
  await empty();
  await core.createCategory({ name: 'Leyendo', type: 'manga' });
  await core.addToLibrary(item(1), 'Leyendo', 3 * DAY, 9 * DAY);
  await core.saveProgress(read(1));
  await core.saveProgress(read(2));
  await core.addExternalRepo({ name: 'Mío', url: 'https://example.org/index.min.json', type: 'manga', format: 'json', enabled: true } as never);
  await core.updateSettings({ suwayomiUrl: 'https://me:SECRET-url@host.example/', suwayomiToken: 'SECRET-suwayomi', animeBridgeToken: 'SECRET-bridge' } as never);
  preferences = structuredClone(PREFERENCES);
  Bookmarks.toggleChapterBookmark(id(1), '/c/1');
  Trackers.importTrackerBindings([{ provider: 'mal', remoteId: 13, type: 'manga', localMediaId: id(1), title: 'Uno', lastProgress: 4 }] as never);
  Trackers.importTrackerLogins({
    anilist: { credentials: { accessToken: 'SECRET-anilist' }, viewer: { id: 1, name: 'a' } },
    mal: { credentials: { accessToken: 'SECRET-mal', refreshToken: 'SECRET-mal2' }, viewer: { id: 2, name: 'b' } },
  });
  Prefs.setPreferences({ themeMode: 'light' });
  storage.set('kaniyomi:session', '{"token":"SECRET-session","deviceId":"SECRET-device","verifier":"SECRET-verifier"}');
}

const only = (...on: Array<keyof BackupParts>): BackupParts => ({ ...Parts.NO_PARTS, ...Object.fromEntries(on.map((p) => [p, true])) });
const ALL = { ...Parts.USUAL_PARTS, logins: true };
/** What the device has, option by option. */
async function has() {
  const library = await core.getLibrary();
  const rows = [...(await core.getProgressForMedia(id(1))), ...(await core.getProgressForMedia(id(2)))];
  return {
    library: library.map((e) => e.title),
    category: library[0]?.category,
    progress: rows.map((p) => p.mediaTitle),
    categories: (await core.listCategories()).map((c) => c.name),
    bookmarks: Object.keys(Bookmarks.getBookmarks()).length,
    tracking: Object.keys(Trackers.getTrackerState().bindings).length,
    repos: (await core.listExternalRepos()).length,
    theme: Prefs.getPreferences().themeMode,
    quality: (preferences[0] as { value?: unknown }).value,
    password: (preferences[3] as { value?: unknown }).value,
    accounts: Object.keys(Trackers.getTrackerState().credentials).length,
  };
}
const NOTHING = { library: [], category: undefined, progress: [], categories: [], bookmarks: 0, tracking: 0, repos: 0, theme: 'dark', quality: '1080p', password: '', accounts: 0 };

async function copyOf(parts: BackupParts, kind: 'manual' | 'auto' | 'switch' = 'manual'): Promise<Blob> {
  await full();
  await createBackup(kind, parts);
  const [copy] = [...kept.values()].slice(-1);
  return copy.blob as Blob;
}
const apply = async (patch: object) => void (await core.updateSettings(patch));
const restore = (file: Blob, parts?: BackupParts) => restoreTachibk(file, 'copia.tachibk', EXTENSIONS, { parts, apply });

/* ───────────── each option ───────────── */

const EXPECTED: Array<[parts: BackupParts, result: Partial<typeof NOTHING> | object]> = [
  [only('library'), { library: ['Título 1'], category: 'Default' }],
  [only('library', 'progress'), { library: ['Título 1'], category: 'Default', progress: ['Título 1'] }],
  [only('library', 'progress', 'outside'), { library: ['Título 1'], category: 'Default', progress: ['Título 1', 'Título 2'] }],
  [only('library', 'bookmarks'), { library: ['Título 1'], category: 'Default', bookmarks: 1 }],
  [only('library', 'tracking'), { library: ['Título 1'], category: 'Default', tracking: 1 }],
  [only('library', 'categories'), { library: ['Título 1'], category: 'Leyendo', categories: ['Leyendo'] }],
  [only('categories'), { categories: ['Leyendo'] }],
  [only('repos'), { repos: 1 }],
  [only('settings'), { theme: 'light' }],
  [only('sourceSettings'), { quality: '720p' }],
  [only('logins'), { password: 'SECRET-source', accounts: 2 }],
  // They need the titles: alone they are nothing.
  [only('progress', 'outside', 'bookmarks', 'tracking'), {}],
];
const name = (parts: BackupParts) => Object.entries(parts).filter(([, on]) => on).map(([p]) => p).join(' + ');

for (const [parts, result] of EXPECTED) {
  test(`${name(parts)}: saved alone, and picked alone from a whole copy`, async () => {
    const small = await copyOf(parts);
    await empty();
    await restore(small, ALL);
    assert.deepEqual(await has(), { ...NOTHING, ...result }, 'the copy has only that');

    const whole = await copyOf(ALL);
    await empty();
    await restore(whole, parts);
    assert.deepEqual(await has(), { ...NOTHING, ...result }, 'only that comes back');
  });
}

test('everything goes out and comes back', async () => {
  const whole = await copyOf(ALL);
  const before = await has();
  await empty();
  await restore(whole, ALL);
  assert.deepEqual(await has(), before);
});

test('a .json copy: each option alone', async () => {
  await full();
  await exportBackup();
  const { blob } = downloads.at(-1)!;
  for (const [parts, result] of EXPECTED.filter(([p]) => !p.sourceSettings && !p.logins)) {
    await empty();
    await restoreBackupFile(blob, 'copia.json', apply, parts);
    const got = await has();
    // «Por defecto» is how a title without a category is kept here.
    assert.deepEqual({ ...got, category: got.category === 'Leyendo' ? 'Leyendo' : got.category && 'Default' }, { ...NOTHING, ...result }, name(parts));
  }
});

/* ───────────── what is never saved ───────────── */

test('the logins go only when they are asked for, and the rest that is secret never does', async () => {
  for (const [parts, kind] of [[ALL, 'manual'], [Parts.USUAL_PARTS, 'manual'], [undefined, 'auto'], [undefined, 'switch']] as const) {
    await full();
    await createBackup(kind, parts);
    // What the core gets, before its own filter: the copy cannot have more.
    const sent = JSON.stringify(created);
    for (const secret of FORBIDDEN) assert.ok(!sent.includes(secret), `${kind}: ${secret}`);
    for (const secret of LOGINS) assert.equal(sent.includes(secret), parts === ALL, `${kind}: ${secret}`);
    assert.ok(!('appLockPin' in (created!.settings as { preferences: object }).preferences));
  }
});

test('a .json copy has neither the logins nor the sessions', async () => {
  await full();
  await core.saveProgress({ ...read(1), itemUrl: '/c/9', headers: { Cookie: 'SECRET-cookie', Referer: 'https://ok.example' } } as never);
  await exportBackup();
  const text = await downloads.at(-1)!.blob.text();
  for (const secret of [...FORBIDDEN, ...LOGINS]) assert.ok(!text.includes(secret), secret);
});

test('the logs of a copy with logins do not have them', async () => {
  const whole = await copyOf(ALL);
  await readBackup(whole, 'copia.tachibk', { extensions: EXTENSIONS, settings: null });
  await exportBackup();
  // Something has to go wrong: when all goes well only the core writes in the log.
  core.setSourcePreference = async () => {
    throw new Error('boom');
  };
  await restore(whole, ALL);
  await log.flush();
  assert.ok(logged.length > 0);
  const text = JSON.stringify(logged);
  for (const secret of [...FORBIDDEN, ...LOGINS]) assert.ok(!text.includes(secret), secret);
});

test('of a source, only what was changed goes in the copy, with the passwords apart', () => {
  assert.deepEqual(Extras.splitPreferences(PREFERENCES), { open: { quality: '720p', user: 'someone' }, secret: { pw: 'SECRET-source' } });
});

test('a password is one by its key, its title or the user in an address', () => {
  const text = (key: string, title: string, value: string) => ({ type: 'text', id: key, key, title, value, defaultValue: '' }) as unknown as SourcePreference;
  const secret = [text('smb_pwd', 'Red', 'x'), text('userPass', 'Red', 'x'), text('field3', 'Contraseña', 'x'), text('field4', 'Clave de acceso', 'x'), text('url', 'Servidor', 'https://me:x@host.example/')];
  const open = [text('address', 'Servidor', 'https://host.example/'), text('domain', 'Dominio', 'example.org')];
  const { open: seen, secret: apart } = Extras.splitPreferences([...secret, ...open]);
  assert.deepEqual([Object.keys(seen), Object.keys(apart)], [['address', 'domain'], ['smb_pwd', 'userPass', 'field3', 'field4', 'url']]);
});

test('an address of here keeps its user and password when the copy has the same one without them', async () => {
  const whole = await copyOf(ALL);
  const url = async () => (await core.getSettings()).suwayomiUrl;
  await restore(whole, ALL);
  assert.equal(await url(), 'https://me:SECRET-url@host.example/');
  await core.updateSettings({ suwayomiUrl: 'https://me:x@other.example/' });
  await restore(whole, ALL);
  assert.equal(await url(), 'https://host.example/');
});

test('the choice is remembered, but the logins always start off', async () => {
  await empty();
  assert.deepEqual(Parts.rememberedParts(), Parts.USUAL_PARTS);
  Parts.rememberParts({ ...ALL, settings: false });
  assert.deepEqual(Parts.rememberedParts(), { ...Parts.USUAL_PARTS, settings: false });
  storage.set('kaniyomi:backup.parts', '{"logins":true,"library":"yes","other":true}');
  assert.deepEqual(Parts.rememberedParts(), Parts.USUAL_PARTS);
  storage.set('kaniyomi:backup.parts', '{broken');
  assert.deepEqual(Parts.rememberedParts(), Parts.USUAL_PARTS);
});

/* ───────────── what a restore respects ───────────── */

test('an account that is connected here is not replaced', async () => {
  const whole = await copyOf(ALL);
  await empty();
  Trackers.importTrackerLogins({ anilist: { credentials: { accessToken: 'mine' } } });
  const s = await restore(whole, ALL);
  assert.equal(Trackers.getTrackerState().credentials.anilist?.accessToken, 'mine');
  assert.equal(Trackers.getTrackerState().credentials.mal?.accessToken, 'SECRET-mal');
  assert.match(s.warnings.join(), /ya había una cuenta de AniList/);
});

test('what was not picked does not come in even if the core gave it', async () => {
  const whole = await copyOf(ALL);
  await empty();
  const real = core.restoreBackup.bind(core);
  core.restoreBackup = async (input) => ({ ...(await real({ ...input, parts: ALL })), restoredIds: [] });
  await restore(whole, only('categories'));
  const { bookmarks, tracking, theme, quality, password, accounts } = await has();
  assert.deepEqual([bookmarks, tracking, theme, quality, password, accounts], [0, 0, 'dark', '1080p', '', 0]);
});

test('the settings do not bring a lock, nor a default category that is not here', async () => {
  await empty();
  await Extras.restoreAppSettings({ preferences: { appLockPin: '0000', appLockEnabled: true, defaultCategory: 'Nadie', themeMode: 'light' } }, apply);
  const { appLockPin, appLockEnabled, defaultCategory, themeMode } = Prefs.getPreferences();
  assert.deepEqual([appLockPin, appLockEnabled, themeMode], ['SECRET-pin', false, 'light']);
  assert.notEqual(defaultCategory, 'Nadie');
});

test('the settings of a source that is not installed are said by its name', async () => {
  const whole = await copyOf(only('sourceSettings'));
  await empty();
  const s = await restoreTachibk(whole, 'copia.tachibk', [], { parts: ALL, apply });
  assert.equal(s.extras.sourceSettings, 0);
  assert.match(s.warnings.join(), /«Fuente Demo»/);
});

test('an extension that fails does not stop the copy, and it is said', async () => {
  await full();
  core.getSourcePreferences = async () => {
    throw new Error('boom');
  };
  const made = await createBackup('manual', Parts.USUAL_PARTS);
  assert.deepEqual(made?.missing, ['Los ajustes de 1 fuente']);
  assert.equal(made?.mangaCount, 1);
});

test('without the list of extensions, it is said that their settings are missing, if they were asked for', async () => {
  await full();
  core.listExtensions = async () => Promise.reject(new Error('boom'));
  assert.deepEqual((await createBackup('manual', only('sourceSettings')))?.missing, ['Los ajustes de las fuentes']);
  assert.deepEqual((await createBackup('manual', only('library')))?.missing, []);
});

test('copies where something could not be read do not push out the whole ones, and are not made again and again', async () => {
  await full();
  await createBackup('auto');
  Prefs.setPreferences({ lastBackupAt: 0 });
  core.getSourcePreferences = async () => Promise.reject(new Error('boom'));
  for (let i = 0; i < 6; i++) await createBackup('auto');
  assert.deepEqual([...kept.values()].map((c) => Boolean(c.partial)).sort(), [false, true, true, true, true]);
  assert.ok(Prefs.getPreferences().lastBackupAt);
});

/* ───────────── saving the file in Android ───────────── */

test('in Android the picker of the system saves the file, and closing it is said without losing the copy', async () => {
  const { navigator } = globalThis;
  const asked: Array<[name: string, mime: string, text: string]> = [];
  let answer: () => boolean = () => true;
  Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0 (Linux; Android 16)' }, configurable: true });
  try {
    await full();
    core.saveFile = async (fileName, mime, data) => (asked.push([fileName, mime, Buffer.from(data, 'base64').toString()]), answer());
    const made = await createBackup('manual');
    assert.equal(made?.saved, true);
    assert.deepEqual([asked[0][0], asked[0][1]], [made?.fileName, 'application/octet-stream']);
    assert.equal((await exportBackup()).saved, true);
    assert.equal(asked[1][1], 'application/json');
    assert.equal(JSON.parse(asked[1][2]).format, 'kaniyomi-backup');
    assert.equal(downloads.length, 0, 'its webview would ignore them');

    answer = () => false;
    const before = kept.size;
    assert.equal((await createBackup('manual'))?.saved, false);
    assert.equal(kept.size, Math.min(before + 1, 2), 'it stays inside the app');
    assert.equal((await exportBackup()).saved, false);

    answer = () => {
      throw new Error('sin espacio');
    };
    await assert.rejects(createBackup('manual'), /sin espacio/);
  } finally {
    Object.defineProperty(globalThis, 'navigator', { value: navigator, configurable: true });
  }
});

/* ───────────── the sync after it ───────────── */

test('only a restore with titles is noted for the sync, and it says when the progress did not come', async () => {
  const whole = await copyOf(ALL);
  const json = async () => (await full(), await exportBackup(), downloads.at(-1)!.blob);
  const file = await json();
  const note = async (run: () => Promise<unknown>) => {
    await empty();
    storage.set(S.BASELINE_KEY, '{"v":1}');
    await run();
    const ops = S.readPendingOps().filter((op) => op.kind === 'restored');
    return { ids: ops.flatMap((op) => S.restoredIds(op)).sort(), half: ops.map((op) => op.half), baseline: storage.has(S.BASELINE_KEY) };
  };
  for (const run of [(p: BackupParts) => restore(whole, p), (p: BackupParts) => restoreBackupFile(file, 'copia.json', apply, p)]) {
    for (const parts of [only('settings'), only('categories'), only('repos', 'settings', 'categories')]) {
      assert.deepEqual(await note(() => run(parts)), { ids: [], half: [], baseline: true }, name(parts));
    }
    assert.deepEqual(await note(() => run(only('library'))), { ids: [id(1)], half: ['library'], baseline: false });
    assert.deepEqual(await note(() => run(Parts.USUAL_PARTS)), { ids: [id(1), id(2)], half: [undefined], baseline: false });
  }
});

/* ───────────── reading a copy ───────────── */

const DEVICE = { extensions: EXTENSIONS, settings: null };

test('reading a copy writes nothing, and says what it has', async () => {
  const whole = await copyOf(ALL);
  await exportBackup();
  const json = downloads.at(-1)!.blob;
  await empty();
  const [before, stored] = [await has(), JSON.stringify([...storage])];
  calls = [];
  const a = await readBackup(whole, 'mia.tachibk', DEVICE);
  const b = await readBackup(json, 'sin-extension', DEVICE);
  assert.deepEqual([...new Set(calls)].sort(), ['getBackupSourceNames', 'inspectBackup'].filter((c) => calls.includes(c)));
  assert.deepEqual(await has(), before);
  assert.equal(JSON.stringify([...storage]), stored);
  const counts = ({ contents: c }: typeof a) => [c.manga, c.anime, c.outside, c.progress, c.bookmarks, c.tracking, c.categories, c.repos, c.settings];
  assert.deepEqual(counts(a), [1, 0, 1, 2, 1, 1, 1, 1, true]);
  assert.deepEqual(counts(b), counts(a));
  assert.deepEqual([a.json, b.json, a.origin, b.origin], [false, true, 'Kaniyomi', 'Kaniyomi']);
  assert.deepEqual([a.contents.sourceSettings, a.contents.logins], [1, ['anilist', 'mal', 'sources']]);
  assert.ok(Math.abs(a.madeAt! - Date.now()) < 60_000);
  assert.deepEqual(Parts.partsOf(a.contents), ALL);
  assert.deepEqual(Parts.partsOf(b.contents), { ...ALL, sourceSettings: false, logins: false });
});

test('a damaged, empty or unknown file says so before asking anything', async () => {
  await empty();
  await assert.rejects(readBackup(new Blob([]), 'x.tachibk', DEVICE), /está vacío/);
  await assert.rejects(readBackup(new Blob(['{"format":"kaniyomi-backup","libr']), 'x.json', DEVICE), /incompleto o dañado/);
  await assert.rejects(readBackup(new Blob(['{"a":1}']), 'x.json', DEVICE), /no parece un respaldo/);
  await assert.rejects(readBackup(new Blob(['nothing']), 'x.tachibk', DEVICE));
  assert.deepEqual(await has(), NOTHING);
});

test('the app and the date come from the copy, or from the name of the file', () => {
  assert.equal(originOf('kaniyomi', 'whatever.tachibk'), 'Kaniyomi');
  assert.equal(originOf('aniyomi', 'xyz.jmir.tachiyomi.mi_2026-12-20_21-40.tachibk'), 'Aniyomi');
  assert.equal(originOf('aniyomi', 'app.anikku_2026-12-20_21-40.tachibk'), 'Anikku');
  assert.equal(originOf('mihon', 'app.mihon_2026-12-20_21-40.tachibk'), 'Mihon');
  assert.equal(originOf('mihon', 'copia.tachibk'), 'Mihon o Tachiyomi');
  assert.equal(dateInName('app.mihon_2026-12-20_21-40.tachibk'), new Date(2026, 11, 20, 21, 40).getTime());
  assert.equal(dateInName('copia de 2025-01-31.tachibk'), new Date(2025, 0, 31, 12).getTime());
  assert.equal(dateInName('2025-02-31.tachibk'), null);
  assert.equal(dateInName('copia.tachibk'), null);
});

test('the sources that are missing are said by name, never as a dash or a number', () => {
  const source = (sourceId: string, name: string, titles: number): BackupContents['sources'][number] => ({ sourceId, name, titles, type: 'manga' });
  const sources = [source('backup:1', '-', 9), source('backup:2', '', 1), source('backup:3', '123', 4), source('backup:4', 'Poca', 1), source('backup:5', 'Mucha', 50), source(SOURCE, 'Fuente Demo', 80)];
  assert.deepEqual(missingSources({ sources }, DEVICE), ['Mucha', 'Poca', '3 fuentes que la copia no nombra']);
  assert.deepEqual(missingSources({ sources }, DEVICE, { 'backup:1': 'Conocida' }), ['Mucha', 'Conocida', 'Poca', '2 fuentes que la copia no nombra']);
  assert.deepEqual(missingSources({ sources: [source('backup:1', '-', 9)] }, DEVICE), ['Una fuente que la copia no nombra']);
  assert.deepEqual(missingSources({ sources: [] }, DEVICE), []);
});

/* ───────────── the copies kept, and the result ───────────── */

test('copies of only a part do not push out the whole ones, nor put off the next automatic one', async () => {
  await full();
  await createBackup('manual', only('settings'));
  assert.equal(Prefs.getPreferences().lastBackupAt || 0, 0);
  await createBackup('manual');
  for (let i = 0; i < 4; i++) await createBackup('manual', only('categories'));
  assert.deepEqual([...kept.values()].map((c) => Boolean(c.partial)).sort(), [false, true, true]);
  assert.ok(Prefs.getPreferences().lastBackupAt);
  assert.match(downloads[0].name, /^kaniyomi_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}\.tachibk$/);
});

test('the result lists only what was picked', async () => {
  const whole = await copyOf(ALL);
  const ctx = { app: { extensions: EXTENSIONS, updateSettings: apply } } as never;
  await empty();
  const first = await restoreFile(whole, 'copia.tachibk', ctx, only('categories', 'repos'));
  assert.deepEqual(first.rows.filter(([, v]) => v === '1').map(([label]) => label), ['Categorías', 'Repositorios']);
  assert.equal(restoreOutcome(first), 'complete');
  assert.equal(restoreOutcome(await restoreFile(whole, 'copia.tachibk', ctx, only('categories', 'repos'))), 'same');
});
