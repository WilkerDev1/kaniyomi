/**
 * Kaniyomi extension host — persistent line-delimited JSON-RPC worker.
 *
 * Spawned by the Rust core (`src-tauri/src/ext_host.rs`) with `bun` or `node` (+ tsx loader),
 * whichever is available. One JSON object per line:
 *
 *   stdin  → { "id": 1, "method": "getPopular", "params": { "sourceId": "mangadex-en", "page": 1 } }
 *   stdout ← { "id": 1, "result": { ... } }            on success
 *   stdout ← { "id": 1, "error": { "message": "..." } } on failure
 *   stdout ← { "event": "extensionsChanged", ... }      unsolicited notifications
 *
 * Site cooldowns go both ways (see `hostGuard.ts`), without ids:
 *
 *   stdin  → { "method": "syncHostCooldowns", "params": { "cooldowns": [...], "ownHosts": [...] } }
 *   stdout ← { "event": "hostCooldown", "cooldown": { ... } } / { "event": "hostCleared", "host": "..." }
 *
 * stdout carries ONLY protocol messages: console.log/info/debug/warn are redirected to stderr.
 *
 * Loads built-in extensions from `extensions/manga/index.ts` (`createMangaExtensions`) and
 * `extensions/anime/index.ts` (`createAnimeExtensions`) defensively, plus user extensions
 * (`.ts` / `.js` / `.mjs`) from `userExtensionsDir`, hot-reloaded on change.
 *
 * User extensions can import the SDK from the virtual module `@kaniyomi/extension-sdk`
 * (also `kaniyomi:sdk`), which resolves to the SAME SDK instance the host uses — so it works
 * from any folder, in dev and in packaged builds. They may export an instance, a class, an
 * array, or a factory `(sdk) => source | source[]`.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import util from 'node:util';
import module from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { HostGuard } from './hostGuard';

// ───────────────────────────────────────────────────────────────────────────── stdout hygiene

const writeErr = (...args: unknown[]) => {
  try {
    process.stderr.write(`${util.format(...args)}\n`);
  } catch {
    /* stderr closed */
  }
};
console.log = writeErr;
console.info = writeErr;
console.debug = writeErr;
console.warn = writeErr;

function send(msg: Record<string, unknown>): void {
  let line: string;
  try {
    line = JSON.stringify(msg, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  } catch (err) {
    line = JSON.stringify({ id: msg.id, error: { message: `Result is not serializable: ${(err as Error).message}` } });
  }
  process.stdout.write(`${line}\n`);
}

process.on('uncaughtException', (err) => writeErr('[ext-host] uncaughtException:', err));
process.on('unhandledRejection', (err) => writeErr('[ext-host] unhandledRejection:', err));

// ───────────────────────────────────────────────────────────────────────────── configuration

type MediaType = 'manga' | 'anime';
type AnySource = Record<string, any> & {
  id: string;
  name: string;
  type: MediaType;
  getPopular: (page?: number) => Promise<unknown>;
};

interface LoadedExtension {
  source: AnySource;
  isBuiltIn: boolean;
  filePath?: string;
}

const isBun = typeof (globalThis as any).Bun !== 'undefined';
const HERE = path.dirname(fileURLToPath(import.meta.url));

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** Project/resources root: contains `extensions/`, `packages/`, `runtime/`. */
function resolveRoot(): string {
  const candidates = [
    argValue('--root'),
    process.env.KANIYOMI_ROOT,
    path.resolve(HERE, '..'), // runtime/ext-host.ts
    path.resolve(HERE, '..', '..'), // runtime/dist/ext-host.mjs
  ].filter((p): p is string => Boolean(p));
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'extensions'))) return path.resolve(c);
  }
  return path.resolve(candidates[0] ?? process.cwd());
}

const ROOT = resolveRoot();
let userDir = argValue('--user-dir') || process.env.KANIYOMI_USER_EXTENSIONS_DIR || path.join(ROOT, 'user-extensions');

// ───────────────────────────────────────────────────────────────────────────── SDK

const VIRTUAL_SDK_SPECIFIERS = new Set(['@kaniyomi/extension-sdk', '@kaniyomi/sdk', 'kaniyomi:sdk']);
const VIRTUAL_URL = 'kaniyomi-virtual:sdk';
const VIRTUAL_CHEERIO_URL = 'kaniyomi-virtual:cheerio';

let SDK: Record<string, any> = {};
let CHEERIO: Record<string, any> = {};

async function loadSdk(): Promise<void> {
  try {
    CHEERIO = await import('cheerio');
  } catch (err) {
    writeErr('[ext-host] cheerio unavailable:', (err as Error).message);
  }
  let mod: Record<string, any> | null = null;
  try {
    mod = await import('../packages/extension-sdk/index.ts');
  } catch (err) {
    writeErr('[ext-host] SDK index failed to load, falling back to base.ts:', (err as Error).message);
    try {
      mod = await import('../packages/extension-sdk/base.ts');
    } catch (err2) {
      writeErr('[ext-host] SDK base failed to load:', (err2 as Error).message);
    }
  }
  SDK = { ...(mod ?? {}), cheerio: CHEERIO };
  SDK.default = SDK;
  (globalThis as any).__KANIYOMI_SDK__ = SDK;
  (globalThis as any).__KANIYOMI_CHEERIO__ = CHEERIO;
  (globalThis as any).KaniyomiSDK = SDK;
}

const IDENT = /^[A-Za-z_$][\w$]*$/;
function virtualSource(globalName: string, obj: Record<string, any>): string {
  const names = Object.keys(obj).filter((k) => k !== 'default' && IDENT.test(k));
  return [
    `const __m = globalThis[${JSON.stringify(globalName)}] || {};`,
    'export default (__m.default ?? __m);',
    ...names.map((n) => `export const ${n} = __m[${JSON.stringify(n)}];`),
  ].join('\n');
}

/** Makes `@kaniyomi/extension-sdk` (and, when unresolvable, `cheerio`) importable from any file. */
function installVirtualModules(): void {
  if (isBun) {
    const Bun = (globalThis as any).Bun;
    Bun.plugin({
      name: 'kaniyomi-virtual-sdk',
      setup(build: any) {
        for (const spec of VIRTUAL_SDK_SPECIFIERS) {
          build.module(spec, () => ({ exports: SDK, loader: 'object' }));
        }
      },
    });
    return;
  }
  const hooks = {
    resolve(specifier: string, context: any, next: any) {
      if (VIRTUAL_SDK_SPECIFIERS.has(specifier)) return { url: VIRTUAL_URL, shortCircuit: true };
      try {
        return next(specifier, context);
      } catch (err) {
        if (specifier === 'cheerio') return { url: VIRTUAL_CHEERIO_URL, shortCircuit: true };
        throw err;
      }
    },
    load(url: string, context: any, next: any) {
      if (url === VIRTUAL_URL) return { format: 'module', source: virtualSource('__KANIYOMI_SDK__', SDK), shortCircuit: true };
      if (url === VIRTUAL_CHEERIO_URL)
        return { format: 'module', source: virtualSource('__KANIYOMI_CHEERIO__', CHEERIO), shortCircuit: true };
      return next(url, context);
    },
  };
  const m = module as any;
  if (typeof m.registerHooks === 'function') {
    m.registerHooks(hooks); // Node ≥ 22.15 / 23.5: synchronous, in-thread
    return;
  }
  if (typeof m.register === 'function') {
    // Older Node: off-thread hooks; export names are passed in explicitly.
    const sdkSrc = virtualSource('__KANIYOMI_SDK__', SDK);
    const cheerioSrc = virtualSource('__KANIYOMI_CHEERIO__', CHEERIO);
    const code = `
      const SPECS = new Set(${JSON.stringify([...VIRTUAL_SDK_SPECIFIERS])});
      export async function resolve(s, c, n) {
        if (SPECS.has(s)) return { url: ${JSON.stringify(VIRTUAL_URL)}, shortCircuit: true };
        try { return await n(s, c); } catch (e) {
          if (s === 'cheerio') return { url: ${JSON.stringify(VIRTUAL_CHEERIO_URL)}, shortCircuit: true };
          throw e;
        }
      }
      export async function load(u, c, n) {
        if (u === ${JSON.stringify(VIRTUAL_URL)}) return { format: 'module', source: ${JSON.stringify(sdkSrc)}, shortCircuit: true };
        if (u === ${JSON.stringify(VIRTUAL_CHEERIO_URL)}) return { format: 'module', source: ${JSON.stringify(cheerioSrc)}, shortCircuit: true };
        return n(u, c);
      }`;
    m.register(`data:text/javascript,${encodeURIComponent(code)}`);
  }
}

// ───────────────────────────────────────────────────────────────────────────── loading

const builtIns = new Map<string, LoadedExtension>();
const userExts = new Map<string, LoadedExtension>();
const loadErrors: Array<{ file: string; error: string }> = [];
let importCounter = 0;

function isSource(v: unknown): v is AnySource {
  return (
    !!v &&
    typeof v === 'object' &&
    typeof (v as any).id === 'string' &&
    (v as any).id.length > 0 &&
    typeof (v as any).getPopular === 'function' &&
    ((v as any).type === 'manga' || (v as any).type === 'anime')
  );
}

function isClass(v: unknown): v is new () => unknown {
  return typeof v === 'function' && /^class[\s{]/.test(Function.prototype.toString.call(v));
}

/** Turns any export shape (instance, class, array, factory, promise) into source instances. */
async function collectSources(value: unknown, depth = 0, allowFactory = true): Promise<AnySource[]> {
  if (depth > 4 || value == null) return [];
  if (isSource(value)) return [value];
  if (Array.isArray(value))
    return (await Promise.all(value.map((v) => collectSources(v, depth + 1, allowFactory)))).flat();
  if (value instanceof Promise) return collectSources(await value, depth + 1, allowFactory);
  if (typeof value === 'function') {
    if (isClass(value) || typeof (value as any).prototype?.getPopular === 'function') {
      try {
        return collectSources(new (value as any)(), depth + 1, false);
      } catch {
        return []; // abstract base or class needing constructor args
      }
    }
    if (allowFactory && value.length <= 1) return collectSources(await (value as any)(SDK), depth + 1, false);
  }
  return [];
}

function abs(rel: string): string {
  return path.isAbsolute(rel) ? rel : path.join(ROOT, rel);
}

async function importFresh(file: string): Promise<Record<string, any>> {
  if (isBun) {
    // Bun ignores query-string cache busting; evict from its module cache instead.
    try {
      const req = (globalThis as any).require ?? module.createRequire(import.meta.url);
      delete req.cache?.[file];
    } catch {
      /* ignore */
    }
    return import(file);
  }
  importCounter += 1;
  return import(`${pathToFileURL(file).href}?v=${Date.now()}-${importCounter}`);
}

async function loadBuiltIns(): Promise<void> {
  builtIns.clear();
  const groups: Array<{ type: MediaType; load: () => Promise<Record<string, any>>; factory: string; files: string }> = [
    {
      type: 'manga',
      load: () => import('../extensions/manga/index.ts'),
      factory: 'createMangaExtensions',
      files: 'MANGA_EXTENSION_FILES',
    },
    {
      type: 'anime',
      load: () => import('../extensions/anime/index.ts'),
      factory: 'createAnimeExtensions',
      files: 'ANIME_EXTENSION_FILES',
    },
  ];
  for (const g of groups) {
    try {
      const mod = await g.load();
      const factory = mod[g.factory] ?? mod.default;
      const sources = typeof factory === 'function' ? await collectSources(await factory()) : await collectSources(factory);
      const fileMap: Record<string, string> = mod[g.files] ?? {};
      for (const s of sources) {
        if (builtIns.has(s.id)) {
          writeErr(`[ext-host] duplicate built-in id "${s.id}" ignored`);
          continue;
        }
        const rel = fileMap[s.id] ?? guessBuiltInFile(g.type, s.id);
        builtIns.set(s.id, { source: s, isBuiltIn: true, filePath: rel ? abs(rel) : undefined });
      }
    } catch (err) {
      const msg = (err as Error)?.stack ?? String(err);
      loadErrors.push({ file: `extensions/${g.type}/index.ts`, error: (err as Error)?.message ?? String(err) });
      writeErr(`[ext-host] built-in ${g.type} extensions failed to load:`, msg);
    }
  }
}

function listFilesRecursive(dir: string, out: string[] = [], depth = 0): string[] {
  if (depth > 4) return out;
  let entries: fs.Dirent[] = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.')) listFilesRecursive(p, out, depth + 1);
    else if (e.isFile() && /\.(ts|js|mjs)$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

function guessBuiltInFile(type: MediaType, id: string): string | undefined {
  const re = new RegExp(`\\bid\\s*=\\s*['"\`]${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]`);
  for (const f of listFilesRecursive(path.join(ROOT, 'extensions', type))) {
    try {
      if (re.test(fs.readFileSync(f, 'utf8'))) return f;
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

function userExtensionFiles(): string[] {
  try {
    return fs
      .readdirSync(userDir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.(ts|js|mjs)$/.test(e.name) && !e.name.endsWith('.d.ts') && !/^[._]/.test(e.name))
      .map((e) => path.join(userDir, e.name))
      .sort();
  } catch {
    return [];
  }
}

async function loadUserExtensions(): Promise<void> {
  userExts.clear();
  for (let i = loadErrors.length - 1; i >= 0; i--) if (loadErrors[i].file.startsWith(userDir)) loadErrors.splice(i, 1);
  try {
    fs.mkdirSync(userDir, { recursive: true });
  } catch {
    /* read-only or invalid dir */
  }
  for (const file of userExtensionFiles()) {
    try {
      const mod = await importFresh(file);
      // Prefer the default export (instance / class / array / factory). Only when it yields
      // nothing, fall back to named exports — instances and classes only, never calling
      // arbitrary named functions.
      let sources = await collectSources(mod.default);
      if (sources.length === 0) {
        const named = Object.entries(mod)
          .filter(([k, v]) => k !== 'default' && v != null && v !== mod.default)
          .map(([, v]) => v);
        sources = await collectSources(named, 0, false);
      }
      if (sources.length === 0) throw new Error('No Kaniyomi source exported (export an instance, a class, or a factory)');
      const ids = new Set<string>();
      for (const s of sources) {
        if (ids.has(s.id)) continue;
        ids.add(s.id);
        if (builtIns.has(s.id)) writeErr(`[ext-host] user extension "${s.id}" (${file}) overrides the built-in one`);
        if (userExts.has(s.id)) writeErr(`[ext-host] duplicate user extension id "${s.id}" in ${file} replaces ${userExts.get(s.id)!.filePath}`);
        userExts.set(s.id, { source: s, isBuiltIn: false, filePath: file });
      }
    } catch (err) {
      loadErrors.push({ file, error: (err as Error)?.message ?? String(err) });
      writeErr(`[ext-host] failed to load ${file}:`, (err as Error)?.stack ?? err);
    }
  }
}

function allExtensions(): LoadedExtension[] {
  const merged = new Map<string, LoadedExtension>(builtIns);
  for (const [id, e] of userExts) merged.set(id, e);
  return [...merged.values()];
}

function getExt(id: string): LoadedExtension {
  const e = userExts.get(id) ?? builtIns.get(id);
  if (!e) throw new Error(`Unknown source "${id}"`);
  return e;
}

function toMeta(e: LoadedExtension): Record<string, unknown> {
  const s = e.source;
  const extra = { isBuiltIn: e.isBuiltIn, filePath: e.filePath, sourceOrigin: 'native' as const };
  if (typeof s.toMeta === 'function') {
    try {
      return { ...s.toMeta(extra), ...extra };
    } catch {
      /* fall through */
    }
  }
  return {
    id: s.id,
    name: s.name,
    type: s.type,
    lang: s.lang ?? 'all',
    version: s.version ?? '0.0.0',
    baseUrl: s.baseUrl ?? '',
    iconUrl: s.iconUrl,
    description: s.description ?? '',
    supportsLatest: s.supportsLatest !== false,
    nsfw: Boolean(s.nsfw),
    ...extra,
  };
}

// ───────────────────────────────────────────────────────────────────────────── hot reload

let watcher: fs.FSWatcher | null = null;
let reloadTimer: ReturnType<typeof setTimeout> | null = null;
let ready: Promise<void> = Promise.resolve();

function watchUserDir(): void {
  watcher?.close();
  watcher = null;
  try {
    fs.mkdirSync(userDir, { recursive: true });
    watcher = fs.watch(userDir, { persistent: false }, (_event, filename) => {
      if (filename && !/\.(ts|js|mjs)$/.test(String(filename))) return;
      if (reloadTimer) clearTimeout(reloadTimer);
      reloadTimer = setTimeout(() => {
        reloadTimer = null;
        ready = ready.then(async () => {
          await loadUserExtensions();
          writeErr(`[ext-host] hot-reloaded user extensions (${userExts.size} loaded)`);
          send({ event: 'extensionsChanged', count: builtIns.size + userExts.size, errors: loadErrors });
        });
      }, 300);
    });
    watcher.on('error', (err) => writeErr('[ext-host] watcher error:', err));
  } catch (err) {
    writeErr(`[ext-host] cannot watch ${userDir}:`, (err as Error).message);
  }
}

// ───────────────────────────────────────────────────────────────────────────── scaffolding

interface ScaffoldInput {
  name: string;
  id: string;
  type: MediaType;
  lang: string;
  baseUrl: string;
}

function fallbackTemplate(input: ScaffoldInput): string {
  const cls = `${input.name.replace(/[^A-Za-z0-9]+/g, '') || 'My'}${input.type === 'manga' ? 'MangaSource' : 'AnimeSource'}`;
  const base = input.type === 'manga' ? 'KaniyomiMangaSource' : 'KaniyomiAnimeSource';
  const last =
    input.type === 'manga'
      ? `  async getPageList(chapterUrl: string) {\n    const $ = await this.fetchHtml(this.resolveUrl(chapterUrl));\n    return $('img').toArray().map((el, index) => ({ index, imageUrl: this.resolveUrl($(el).attr('src') ?? '') }));\n  }`
      : `  async getVideoList(episodeUrl: string) {\n    const $ = await this.fetchHtml(this.resolveUrl(episodeUrl));\n    return $('video source').toArray().map((el) => ({ url: this.resolveUrl($(el).attr('src') ?? ''), quality: 'default' }));\n  }`;
  return `import { ${base} } from '@kaniyomi/extension-sdk';

export default class ${cls} extends ${base} {
  readonly id = ${JSON.stringify(input.id)};
  readonly name = ${JSON.stringify(input.name)};
  readonly lang = ${JSON.stringify(input.lang)};
  readonly version = '0.1.0';
  readonly baseUrl = ${JSON.stringify(input.baseUrl.replace(/\/+$/, ''))};

  async getPopular(page = 1) { return { items: [], hasNextPage: false }; } // TODO
  async getLatest(page = 1) { return { items: [], hasNextPage: false }; } // TODO
  async search(query: string, page = 1) { return { items: [], hasNextPage: false }; } // TODO
  async getDetails(mediaUrl: string) {
    return { id: this.makeMediaId(mediaUrl), sourceId: this.id, type: this.type, url: mediaUrl, title: '' }; // TODO
  }
  async getChaptersOrEpisodes(mediaUrl: string) { return []; } // TODO
${last}
}
`;
}

/** Editor support for the user folder: maps the virtual SDK to the real SDK sources. */
function writeUserTsconfig(): void {
  const file = path.join(userDir, 'tsconfig.json');
  if (fs.existsSync(file)) return;
  const sdkIndex = path.join(ROOT, 'packages', 'extension-sdk', 'index.ts');
  const types = path.join(ROOT, 'shared', 'types.ts');
  const cfg = {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      strict: true,
      skipLibCheck: true,
      noEmit: true,
      allowImportingTsExtensions: true,
      paths: { '@kaniyomi/extension-sdk': [sdkIndex], '@kaniyomi/types': [types] },
    },
    include: ['*.ts'],
  };
  try {
    fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`);
  } catch {
    /* optional */
  }
}

async function scaffoldExtension(input: ScaffoldInput): Promise<{ filePath: string; extension: Record<string, unknown> }> {
  const name = String(input?.name ?? '').trim();
  const id = String(input?.id ?? '').trim().toLowerCase();
  const type = input?.type;
  const lang = String(input?.lang ?? 'all');
  const baseUrl = String(input?.baseUrl ?? '').trim();
  if (!name) throw new Error('El nombre es obligatorio / Name is required');
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(id)) throw new Error(`Invalid extension id "${id}" (use a-z, 0-9, ".", "_" or "-")`);
  if (type !== 'manga' && type !== 'anime') throw new Error('type must be "manga" or "anime"');
  if (!/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(baseUrl)) throw new Error('baseUrl must be an absolute http(s) URL');
  if (builtIns.has(id) || userExts.has(id)) throw new Error(`An extension with id "${id}" already exists`);

  fs.mkdirSync(userDir, { recursive: true });
  const filePath = path.join(userDir, `${id}.ts`);
  if (fs.existsSync(filePath)) throw new Error(`File already exists: ${filePath}`);

  const normalized = { name, id, type, lang, baseUrl } as ScaffoldInput;
  let code: string;
  if (typeof SDK.createExtensionTemplate === 'function') {
    code = SDK.createExtensionTemplate({
      ...normalized,
      sdkImportPath: '@kaniyomi/extension-sdk',
      typesImportPath: '@kaniyomi/types',
    });
  } else {
    code = fallbackTemplate(normalized);
  }
  fs.writeFileSync(filePath, code, 'utf8');
  writeUserTsconfig();

  await loadUserExtensions();
  const loaded = userExts.get(id);
  if (!loaded) {
    const err = loadErrors.find((e) => e.file === filePath);
    throw new Error(`Extension file was created at ${filePath} but failed to load: ${err?.error ?? 'unknown error'}`);
  }
  send({ event: 'extensionsChanged', count: builtIns.size + userExts.size, errors: loadErrors });
  return { filePath, extension: toMeta(loaded) };
}

// ───────────────────────────────────────────────────────────────────────────── source ops

function requireFn(e: LoadedExtension, name: string): (...args: any[]) => Promise<any> {
  const fn = e.source[name];
  if (typeof fn !== 'function') throw new Error(`Source "${e.source.id}" does not implement ${name}()`);
  return fn.bind(e.source);
}

const pageArg = (p: unknown) => {
  const n = Number(p);
  return Number.isFinite(n) && n >= 1 ? Math.floor(n) : 1;
};

async function op(method: string, p: Record<string, any>): Promise<unknown> {
  const e = getExt(String(p.sourceId ?? ''));
  switch (method) {
    case 'getPopular':
      return requireFn(e, 'getPopular')(pageArg(p.page));
    case 'getLatest':
      return requireFn(e, 'getLatest')(pageArg(p.page));
    case 'search':
      return requireFn(e, 'search')(String(p.query ?? ''), pageArg(p.page), p.filters);
    case 'getSourceFilters': {
      const fn = e.source.getFilterList;
      if (typeof fn !== 'function') return [];
      return (await fn.call(e.source)) ?? [];
    }
    case 'getDetails':
      return requireFn(e, 'getDetails')(String(p.mediaUrl ?? ''));
    case 'getChaptersOrEpisodes':
      return requireFn(e, 'getChaptersOrEpisodes')(String(p.mediaUrl ?? ''));
    case 'getMangaPages':
      if (e.source.type !== 'manga') throw new Error(`Source "${e.source.id}" is not a manga source`);
      return requireFn(e, 'getPageList')(String(p.chapterUrl ?? ''));
    case 'getAnimeVideos':
      if (e.source.type !== 'anime') throw new Error(`Source "${e.source.id}" is not an anime source`);
      return requireFn(e, 'getVideoList')(String(p.episodeUrl ?? ''));
    default:
      throw new Error(`Unknown source operation ${method}`);
  }
}

type TestStep = 'popular' | 'latest' | 'search' | 'details' | 'chapters' | 'content';

async function runExtensionTest(p: { sourceId: string; step: TestStep; query?: string; targetUrl?: string }) {
  const step = p?.step;
  const started = Date.now();
  try {
    const e = getExt(String(p?.sourceId ?? ''));
    const firstMediaUrl = async (): Promise<string> => {
      const page = (await requireFn(e, 'getPopular')(1)) as { items?: Array<{ url: string }> };
      const url = page?.items?.[0]?.url;
      if (!url) throw new Error('getPopular() returned no items to test with — provide a targetUrl');
      return url;
    };
    let data: unknown;
    const t0 = () => Date.now();
    let begin = t0();
    switch (step) {
      case 'popular':
        data = await requireFn(e, 'getPopular')(1);
        break;
      case 'latest':
        data = await requireFn(e, 'getLatest')(1);
        break;
      case 'search': {
        const q = (p.query ?? '').trim() || (e.source.type === 'anime' ? 'one piece' : 'one piece');
        data = await requireFn(e, 'search')(q, 1);
        break;
      }
      case 'details': {
        const url = p.targetUrl?.trim() || (await firstMediaUrl());
        begin = t0();
        data = await requireFn(e, 'getDetails')(url);
        break;
      }
      case 'chapters': {
        const url = p.targetUrl?.trim() || (await firstMediaUrl());
        begin = t0();
        data = await requireFn(e, 'getChaptersOrEpisodes')(url);
        break;
      }
      case 'content': {
        let url = p.targetUrl?.trim();
        if (!url) {
          const chapters = (await requireFn(e, 'getChaptersOrEpisodes')(await firstMediaUrl())) as Array<{ url: string }>;
          url = chapters?.[0]?.url;
          if (!url) throw new Error('No chapters/episodes found to test content with — provide a targetUrl');
        }
        begin = t0();
        data =
          e.source.type === 'manga'
            ? await requireFn(e, 'getPageList')(url)
            : await requireFn(e, 'getVideoList')(url);
        break;
      }
      default:
        throw new Error(`Unknown test step "${String(step)}"`);
    }
    return { step, ok: true, durationMs: Date.now() - begin, data };
  } catch (err) {
    return { step, ok: false, durationMs: Date.now() - started, error: (err as Error)?.message ?? String(err) };
  }
}

// ───────────────────────────────────────────────────────────────────────────── dispatcher

async function handle(method: string, params: Record<string, any>): Promise<unknown> {
  if (method === 'ping') return { ok: true, runtime: isBun ? 'bun' : 'node', version: process.version, root: ROOT, userDir };
  await ready;
  switch (method) {
    case 'configure': {
      const next = String(params?.userExtensionsDir ?? '').trim();
      if (next && path.resolve(next) !== path.resolve(userDir)) {
        userDir = path.resolve(next);
        ready = loadUserExtensions().then(watchUserDir);
        await ready;
      }
      return { ok: true, userDir };
    }
    case 'listExtensions':
      return allExtensions().map(toMeta);
    case 'reloadExtensions':
      ready = (async () => {
        loadErrors.length = 0;
        await loadBuiltIns();
        await loadUserExtensions();
      })();
      await ready;
      return allExtensions().map(toMeta);
    case 'diagnostics':
      return { root: ROOT, userDir, runtime: isBun ? 'bun' : 'node', errors: loadErrors, count: builtIns.size + userExts.size };
    case 'getExtensionSourceCode': {
      const e = getExt(String(params?.id ?? ''));
      const filePath = e.filePath;
      if (!filePath || !fs.existsSync(filePath)) throw new Error(`Source file for "${e.source.id}" was not found`);
      return { filePath, code: fs.readFileSync(filePath, 'utf8') };
    }
    case 'scaffoldExtension':
      return scaffoldExtension(params?.input ?? params);
    case 'runExtensionTest':
      return runExtensionTest(params as any);
    case 'getPopular':
    case 'getLatest':
    case 'search':
    case 'getSourceFilters':
    case 'getDetails':
    case 'getChaptersOrEpisodes':
    case 'getMangaPages':
    case 'getAnimeVideos':
      return op(method, params ?? {});
    default:
      throw new Error(`Unknown method "${method}"`);
  }
}

function shutdown(code = 0): never {
  watcher?.close();
  process.exit(code);
}

const hostGuard = new HostGuard({
  onCooldown: (cooldown) => send({ event: 'hostCooldown', cooldown }),
  onCleared: (host) => send({ event: 'hostCleared', host }),
});

async function main(): Promise<void> {
  // Before any extension can keep a reference to the original.
  globalThis.fetch = hostGuard.wrap(globalThis.fetch);
  await loadSdk();
  installVirtualModules();
  ready = (async () => {
    await loadBuiltIns();
    await loadUserExtensions();
    watchUserDir();
    writeErr(
      `[ext-host] ready (${isBun ? 'bun' : `node ${process.version}`}) root=${ROOT} userDir=${userDir} ` +
        `built-in=${builtIns.size} user=${userExts.size}`,
    );
  })();

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: { id?: number; method?: string; params?: any };
    try {
      msg = JSON.parse(trimmed);
    } catch {
      writeErr('[ext-host] ignoring malformed line:', trimmed.slice(0, 200));
      return;
    }
    if (msg.method === 'shutdown') {
      if (msg.id != null) send({ id: msg.id, result: { ok: true } });
      setTimeout(() => shutdown(0), 10);
      return;
    }
    if (msg.method === 'syncHostCooldowns') {
      // Not through handle(): the requests after this line have to find it done.
      hostGuard.sync(msg.params?.cooldowns ?? [], msg.params?.ownHosts ?? []);
      return;
    }
    const id = msg.id;
    handle(String(msg.method ?? ''), msg.params ?? {}).then(
      (result) => {
        if (id != null) send({ id, result: result === undefined ? null : result });
      },
      (err: unknown) => {
        if (id != null) send({ id, error: { message: (err as Error)?.message ?? String(err) } });
      },
    );
  });
  // Parent went away (or closed our stdin on shutdown): exit cleanly.
  rl.on('close', () => shutdown(0));
  send({ event: 'ready' });
}

main().catch((err) => {
  writeErr('[ext-host] fatal:', err);
  process.exit(1);
});
