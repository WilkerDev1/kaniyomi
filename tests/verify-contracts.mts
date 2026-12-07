/**
 * Static & schema cross-check of Kaniyomi's internal contracts. Offline, read-only, ~1 s.
 *
 *   npx tsx tests/verify-contracts.mts               # run once, report what exists right now
 *   npx tsx tests/verify-contracts.mts --wait=120    # re-check API parity every 5 s for up to 120 s
 *                                                    # (use while other agents are still editing)
 *   npx tsx tests/verify-contracts.mts --strict      # warnings also fail the run
 *   npx tsx tests/verify-contracts.mts --json        # machine-readable report
 *
 * Sections
 *   1. API parity     every `KaniyomiApi` method (shared/types.ts) is implemented in
 *                     src-tauri/src/bridge.js, src/lib/mockApi.ts, and its snake_case command is
 *                     registered in `generate_handler![…]` (src-tauri/src/lib.rs) with a
 *                     `#[tauri::command]` fn somewhere in src-tauri/src.
 *   2. Extensions     the 13 built-in sources (extensions/{manga,anime}/index.ts) have unique ids,
 *                     valid https baseUrls, valid langs, and *_EXTENSION_FILES paths that exist.
 *   3. URL defaults   user-facing defaults point at https://kaniyomi.ishiroart.com, and no stale
 *                     http://127.0.0.1:4567 / http://naski:8787 production default remains.
 *
 * Exit code 0 = no failures (and no warnings with --strict), 1 otherwise.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const asJson = args.includes('--json');
const strict = args.includes('--strict');
const waitSecs = Number(args.find((a) => a.startsWith('--wait='))?.slice(7) ?? 0);

const PROD_URL = 'https://kaniyomi.ishiroart.com';
const PROD_SUWAYOMI_URL = `${PROD_URL}/suwayomi`;
const PROD_ANIME_BRIDGE_URL = `${PROD_URL}/aniyomi`;
const STALE_URLS = ['http://127.0.0.1:4567', 'http://localhost:4567', 'http://naski:8787'];
const EXPECTED_BUILTIN = {
  manga: ['mangadex-es', 'mangaplus-es', 'manhwaweb-es', 'mangadex-en', 'mangaplus-en', 'mangapill-en', 'mangakatana-en', 'webtoon-en'],
  anime: ['animeav1-es', 'jkanime-es', 'tioanime-es', 'miruro-en', 'animeheaven-en'],
} as const;
/** Methods every implementation must have. Raise it when `KaniyomiApi` grows; never lower it to pass. */
const MIN_API_METHODS = 67;
/** A file touched this recently is probably still being edited by a sibling agent. */
const RECENT_EDIT_SECS = 180;

const P = {
  types: 'shared/types.ts',
  bridge: 'src-tauri/src/bridge.js',
  mock: 'src/lib/mockApi.ts',
  lib: 'src-tauri/src/lib.rs',
  models: 'src-tauri/src/models.rs',
  social: 'src/lib/socialClient.ts',
  tauriConf: 'src-tauri/tauri.conf.json',
  mangaIndex: 'extensions/manga/index.ts',
  animeIndex: 'extensions/anime/index.ts',
};

// ───────────────────────────── reporting ─────────────────────────────

type Level = 'pass' | 'fail' | 'warn';
interface Finding {
  section: string;
  level: Level;
  msg: string;
}
let findings: Finding[] = [];
const add = (section: string, level: Level, msg: string) => findings.push({ section, level, msg });

const abs = (rel: string) => join(ROOT, rel);
const read = (rel: string): string | null => (existsSync(abs(rel)) ? readFileSync(abs(rel), 'utf8') : null);

function editNote(rel: string): string {
  if (!existsSync(abs(rel))) return '';
  const age = Math.round((Date.now() - statSync(abs(rel)).mtimeMs) / 1000);
  return age < RECENT_EDIT_SECS ? ` (${rel} modified ${age}s ago — a sibling agent may still be editing it)` : '';
}

const camelToSnake = (s: string) => s.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Drops a Rust file's `#[cfg(test)]` module so test fixtures don't count as product code. */
const stripRustTests = (src: string) => src.split(/^\s*#\[cfg\(test\)\]/m)[0];

function walk(dirRel: string, exts: RegExp, out: string[] = []): string[] {
  const dir = abs(dirRel);
  if (!existsSync(dir)) return out;
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', 'target', 'gen', '.git'].includes(ent.name)) continue;
    const rel = join(dirRel, ent.name);
    if (ent.isDirectory()) walk(rel, exts, out);
    else if (exts.test(ent.name)) out.push(rel);
  }
  return out;
}

// ───────────────────────────── 1. API parity ─────────────────────────────

function checkApiParity(): void {
  const S = 'API parity';
  const types = read(P.types);
  if (!types) return add(S, 'fail', `${P.types} not found`);
  const body = types.split('export interface KaniyomiApi {')[1]?.split(/\n}\n/)[0];
  if (!body) return add(S, 'fail', `could not locate \`export interface KaniyomiApi { … }\` in ${P.types}`);
  const methods = [...body.matchAll(/^ {2}([a-zA-Z]\w*)\??\(/gm)].map((m) => m[1]);
  if (methods.length < MIN_API_METHODS) add(S, 'fail', `parsed ${methods.length} KaniyomiApi methods, expected at least ${MIN_API_METHODS}`);
  else add(S, 'pass', `KaniyomiApi declares ${methods.length} methods`);

  const bridge = read(P.bridge);
  const mock = read(P.mock);
  const lib = read(P.lib);
  if (!bridge) add(S, 'fail', `${P.bridge} not found`);
  if (!mock) add(S, 'fail', `${P.mock} not found`);
  if (!lib) add(S, 'fail', `${P.lib} not found`);

  // Registered commands (strip comments, keep last path segment of `module::cmd`).
  let registered = new Set<string>();
  if (lib) {
    const block = lib.match(/generate_handler!\s*\[([\s\S]*?)\]/)?.[1];
    if (!block) add(S, 'fail', `no \`tauri::generate_handler![…]\` block in ${P.lib}`);
    else
      registered = new Set(
        block
          .replace(/\/\/.*$/gm, '')
          .split(',')
          .map((s) => s.trim().split('::').pop()!)
          .filter(Boolean),
      );
  }
  // #[tauri::command] fns anywhere in src-tauri/src (product code only).
  const commandFns = new Set<string>();
  for (const f of walk('src-tauri/src', /\.rs$/)) {
    const src = stripRustTests(readFileSync(abs(f), 'utf8'));
    for (const m of src.matchAll(/#\[tauri::command[^\]]*\]\s*(?:#\[[^\]]*\]\s*)*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([a-z_][a-z0-9_]*)/g))
      commandFns.add(m[1]);
  }

  const missing = { bridge: [] as string[], invoke: [] as string[], mock: [] as string[], registered: [] as string[], fn: [] as string[] };
  for (const m of methods) {
    const snake = camelToSnake(m);
    if (bridge) {
      if (!new RegExp(`^\\s*${esc(m)}\\s*(?::\\s*(?:async\\s*)?(?:function\\b|\\()|\\()`, 'm').test(bridge)) missing.bridge.push(m);
      else if (!new RegExp(`invoke\\(\\s*['"\`]${esc(snake)}['"\`]`).test(bridge)) missing.invoke.push(`${m} → '${snake}'`);
    }
    if (mock && !new RegExp(`^\\s*(?:async\\s+)?${esc(m)}\\s*(?:\\(|:\\s*(?:async\\s*)?(?:function\\b|\\(|[a-zA-Z_]))`, 'm').test(mock))
      missing.mock.push(m);
    if (lib && !registered.has(snake)) missing.registered.push(snake);
    if (!commandFns.has(snake)) missing.fn.push(snake);
  }

  const report = (list: string[], okMsg: string, failMsg: string, file: string) =>
    list.length ? add(S, 'fail', `${failMsg} (${list.length}): ${list.join(', ')}${editNote(file)}`) : add(S, 'pass', okMsg);

  if (bridge) {
    report(missing.bridge, `bridge.js implements all ${methods.length} methods`, 'bridge.js is missing methods', P.bridge);
    report(missing.invoke, 'bridge.js invokes the matching snake_case command for each method', 'bridge.js methods not invoking their snake_case command', P.bridge);
  }
  if (mock) report(missing.mock, `mockApi.ts implements all ${methods.length} methods`, 'mockApi.ts is missing methods', P.mock);
  if (lib) report(missing.registered, `lib.rs registers all ${methods.length} commands in generate_handler!`, 'commands not registered in generate_handler!', P.lib);
  report(missing.fn, `every command has a #[tauri::command] fn in src-tauri/src`, 'commands without a #[tauri::command] fn', P.lib);

  // Registered but not part of the public API: fine (internal), but worth knowing.
  const apiSnakes = new Set(methods.map(camelToSnake));
  const extra = [...registered].filter((c) => !apiSnakes.has(c));
  if (extra.length) add(S, 'warn', `registered commands not in KaniyomiApi (internal/unused?): ${extra.join(', ')}`);
}

// ───────────────────────────── 2. Built-in extensions ─────────────────────────────

interface SourceLike {
  id: string;
  name: string;
  type?: string;
  lang: string;
  baseUrl: string;
  version?: string;
}

const LANG_RE = /^(all|[a-z]{2,3}(-[A-Za-z0-9]{2,8})?)$/;
const ID_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

async function checkExtensions(): Promise<void> {
  const S = 'Extensions';
  const registries = [
    { type: 'manga' as const, index: P.mangaIndex, factory: 'createMangaExtensions', files: 'MANGA_EXTENSION_FILES', shared: 'MANGA_EXTENSION_SHARED_FILES' },
    { type: 'anime' as const, index: P.animeIndex, factory: 'createAnimeExtensions', files: 'ANIME_EXTENSION_FILES', shared: 'ANIME_EXTENSION_SHARED_FILES' },
  ];
  const allIds = new Map<string, string>(); // id → type
  let total = 0;

  for (const reg of registries) {
    if (!existsSync(abs(reg.index))) {
      add(S, 'fail', `${reg.index} not found`);
      continue;
    }
    let mod: Record<string, unknown>;
    try {
      mod = await import(pathToFileURL(abs(reg.index)).href);
    } catch (err) {
      add(S, 'fail', `importing ${reg.index} failed: ${(err as Error).message}${editNote(reg.index)}`);
      continue;
    }
    const factory = mod[reg.factory];
    const files = mod[reg.files] as Record<string, string> | undefined;
    const shared = mod[reg.shared] as Record<string, string> | undefined;
    if (typeof factory !== 'function') {
      add(S, 'fail', `${reg.index} does not export ${reg.factory}()`);
      continue;
    }
    if (!files) add(S, 'fail', `${reg.index} does not export ${reg.files}`);

    const sources = (factory as () => SourceLike[])();
    total += sources.length;
    const ids = sources.map((s) => s.id);
    const expected: readonly string[] = EXPECTED_BUILTIN[reg.type];
    const absent = expected.filter((id) => !ids.includes(id));
    const unexpected = ids.filter((id) => !expected.includes(id));
    if (!absent.length && !unexpected.length) add(S, 'pass', `${reg.type}: ${sources.length} built-in sources (${ids.join(', ')})`);
    if (absent.length) add(S, 'fail', `${reg.type}: missing built-in sources: ${absent.join(', ')}`);
    if (unexpected.length) add(S, 'fail', `${reg.type}: sources not in EXPECTED_BUILTIN: ${unexpected.join(', ')}`);

    for (const s of sources) {
      const where = `${reg.type}/${s.id || '<no id>'}`;
      const problems: string[] = [];
      if (!s.id || !ID_RE.test(s.id)) problems.push(`id "${s.id}" is not kebab-case`);
      if (allIds.has(s.id)) problems.push(`duplicate id (also a ${allIds.get(s.id)} source)`);
      allIds.set(s.id, reg.type);
      if (!s.name?.trim()) problems.push('empty name');
      if (s.type !== undefined && s.type !== reg.type) problems.push(`type "${s.type}" registered as ${reg.type}`);
      if (!LANG_RE.test(s.lang ?? '')) problems.push(`invalid lang "${s.lang}"`);
      const suffix = s.id?.match(/-([a-z]{2})$/)?.[1];
      if (suffix && suffix !== s.lang && s.lang !== 'all') problems.push(`id suffix "-${suffix}" ≠ lang "${s.lang}"`);
      try {
        const u = new URL(s.baseUrl);
        if (u.protocol !== 'https:') problems.push(`baseUrl "${s.baseUrl}" is not https`);
        if (s.baseUrl.endsWith('/')) problems.push(`baseUrl "${s.baseUrl}" has a trailing slash`);
        if (u.search || u.hash) problems.push(`baseUrl "${s.baseUrl}" has a query/hash`);
      } catch {
        problems.push(`baseUrl "${s.baseUrl}" is not a valid URL`);
      }
      if (s.version !== undefined && !/^\d+\.\d+\.\d+/.test(s.version)) problems.push(`version "${s.version}" is not semver`);

      const file = files?.[s.id];
      if (files && !file) problems.push(`not listed in ${reg.files}`);
      else if (file) {
        if (!file.startsWith(`extensions/${reg.type}/`)) problems.push(`${reg.files} path "${file}" is outside extensions/${reg.type}/`);
        if (!existsSync(abs(file))) problems.push(`${reg.files} path "${file}" does not exist`);
        else if (!new RegExp(`id\\s*=\\s*['"\`]${esc(s.id)}['"\`]`).test(readFileSync(abs(file), 'utf8')))
          problems.push(`${file} does not declare id '${s.id}'`);
      }
      if (problems.length) add(S, 'fail', `${where}: ${problems.join('; ')}`);
      else add(S, 'pass', `${where}: lang=${s.lang} baseUrl=${s.baseUrl} file=${file}`);
    }

    if (files) {
      const orphans = Object.keys(files).filter((k) => !ids.includes(k));
      if (orphans.length) add(S, 'fail', `${reg.files} lists ids with no registered source: ${orphans.join(', ')}`);
    }
    for (const [k, f] of Object.entries(shared ?? {})) {
      if (!existsSync(abs(f))) add(S, 'fail', `${reg.shared}.${k} → "${f}" does not exist`);
    }
    if (shared) add(S, 'pass', `${reg.shared}: ${Object.keys(shared).length} shared file(s) checked`);
  }

  const expTotal = EXPECTED_BUILTIN.manga.length + EXPECTED_BUILTIN.anime.length;
  if (total === expTotal) add(S, 'pass', `${total} built-in extensions total, ${allIds.size} unique ids`);
  else add(S, 'fail', `expected ${expTotal} built-in extensions total, found ${total}`);
}

// ───────────────────────────── 3. URL defaults ─────────────────────────────

function checkUrlDefaults(): void {
  const S = 'URL defaults';

  // Rust: models.rs DEFAULT_SUWAYOMI_URL + AppSettings::defaults()
  const models = read(P.models);
  if (!models) add(S, 'fail', `${P.models} not found`);
  else {
    const def = models.match(/const\s+DEFAULT_SUWAYOMI_URL\s*:\s*&str\s*=\s*"([^"]*)"/)?.[1];
    if (def === PROD_SUWAYOMI_URL) add(S, 'pass', `models.rs DEFAULT_SUWAYOMI_URL = ${def}`);
    else add(S, 'fail', `models.rs DEFAULT_SUWAYOMI_URL is ${def ? `"${def}"` : 'missing'}, expected "${PROD_SUWAYOMI_URL}"`);
    const fnBody = models.match(/fn\s+defaults\s*\([^)]*\)[^{]*\{([\s\S]*?)\n {4}\}/)?.[1] ?? '';
    const suwa = fnBody.match(/suwayomi_url\s*:\s*([^,\n]+)/)?.[1]?.trim();
    if (!suwa) add(S, 'fail', 'could not find `suwayomi_url:` in AppSettings::defaults() (models.rs)');
    else if (suwa.startsWith('DEFAULT_SUWAYOMI_URL') || suwa.includes(`"${PROD_SUWAYOMI_URL}"`))
      add(S, 'pass', `AppSettings::defaults() suwayomi_url = ${suwa}`);
    else add(S, 'fail', `AppSettings::defaults() suwayomi_url = ${suwa} — expected DEFAULT_SUWAYOMI_URL`);
  }

  // Renderer: socialClient.ts
  const social = read(P.social);
  if (!social) add(S, 'fail', `${P.social} not found`);
  else {
    const sync = social.match(/export const DEFAULT_SYNC_SERVER_URL\s*=\s*['"`]([^'"`]*)['"`]/)?.[1];
    if (sync === PROD_URL) add(S, 'pass', `socialClient.ts DEFAULT_SYNC_SERVER_URL = ${sync}`);
    else add(S, 'fail', `socialClient.ts DEFAULT_SYNC_SERVER_URL is ${sync ? `"${sync}"` : 'missing'}, expected "${PROD_URL}"`);
    const suwaExpr = social.match(/export const DEFAULT_SUWAYOMI_URL\s*=\s*([^;\n]+)/)?.[1]?.trim() ?? '';
    const resolved = suwaExpr.replace(/^[`'"]|[`'"]$/g, '').replace('${DEFAULT_SYNC_SERVER_URL}', sync ?? '?');
    if (resolved === PROD_SUWAYOMI_URL) add(S, 'pass', `socialClient.ts DEFAULT_SUWAYOMI_URL → ${resolved}`);
    else add(S, 'fail', `socialClient.ts DEFAULT_SUWAYOMI_URL resolves to "${resolved || 'missing'}", expected "${PROD_SUWAYOMI_URL}"`);
  }

  // Preview mock must mirror the real default settings.
  const mock = read(P.mock);
  if (mock) {
    const m = mock.match(/suwayomiUrl\s*:\s*([^,\n]+)/);
    const v = m?.[1]?.trim();
    const line = m ? mock.slice(0, m.index).split('\n').length : 0;
    if (!v) add(S, 'warn', `${P.mock}: no suwayomiUrl default found`);
    else if (v === 'DEFAULT_SUWAYOMI_URL' || v.includes(PROD_SUWAYOMI_URL)) add(S, 'pass', `${P.mock}:${line} suwayomiUrl default = ${v}`);
    else
      add(S, 'fail', `${P.mock}:${line} suwayomiUrl default is ${v} — should be DEFAULT_SUWAYOMI_URL ("${PROD_SUWAYOMI_URL}") to mirror models.rs${editNote(P.mock)}`);
  }

  // The Anime Bridge default: core, renderer and preview.
  const animeBridge: Array<[string, RegExp]> = [
    [P.models, /const\s+DEFAULT_ANIME_BRIDGE_URL\s*:\s*&str\s*=\s*"([^"]*)"/],
    [P.social, /export const DEFAULT_ANIME_BRIDGE_URL\s*=\s*[`'"]([^`'"]*)[`'"]/],
  ];
  for (const [file, re] of animeBridge) {
    const url = read(file)?.match(re)?.[1]?.replace('${DEFAULT_SYNC_SERVER_URL}', PROD_URL);
    if (url === PROD_ANIME_BRIDGE_URL) add(S, 'pass', `${file} DEFAULT_ANIME_BRIDGE_URL = ${url}`);
    else add(S, 'fail', `${file} DEFAULT_ANIME_BRIDGE_URL is "${url ?? 'missing'}", expected "${PROD_ANIME_BRIDGE_URL}"`);
  }
  if (mock && !/animeBridgeUrl\s*:\s*DEFAULT_ANIME_BRIDGE_URL\b/.test(mock)) add(S, 'fail', `${P.mock}: animeBridgeUrl should default to DEFAULT_ANIME_BRIDGE_URL`);

  // CSP (only relevant if one is configured).
  const conf = read(P.tauriConf);
  if (conf) {
    try {
      const csp = JSON.parse(conf)?.app?.security?.csp;
      if (csp == null) add(S, 'pass', 'tauri.conf.json CSP is null (no connect-src restriction on the production host)');
      else {
        const s = typeof csp === 'string' ? csp : JSON.stringify(csp);
        if (/connect-src/.test(s) && !s.includes('kaniyomi.ishiroart.com') && !/connect-src[^;]*(\*|https:)/.test(s))
          add(S, 'fail', `tauri.conf.json CSP connect-src does not allow ${PROD_URL}`);
        else add(S, 'pass', 'tauri.conf.json CSP allows the production host');
      }
    } catch (err) {
      add(S, 'warn', `could not parse ${P.tauriConf}: ${(err as Error).message}`);
    }
  }

  // Repo scan for stale literals in product code.
  const files = [
    ...walk('src', /\.(ts|tsx|js|json)$/),
    ...walk('src-tauri/src', /\.(rs|js)$/),
    ...walk('shared', /\.ts$/),
    ...walk('packages', /\.(ts|tsx|mts|js|json)$/),
    ...walk('extensions', /\.(ts|js)$/),
    ...walk('sync-server/src', /\.rs$/),
    P.tauriConf,
  ].filter((f) => existsSync(abs(f)));
  const DEFAULTISH = /DEFAULT|default|placeholder\s*=|suwayomiUrl\s*:|serverUrl\s*[:=]|suwayomi_url\s*:|useState\(|\?\?\s*['"`]|\|\|\s*['"`]/;
  let hardHits = 0;
  let softHits = 0;
  for (const f of files) {
    let src = readFileSync(abs(f), 'utf8');
    if (f.endsWith('.rs')) src = stripRustTests(src);
    src.split('\n').forEach((text, i) => {
      const stale = STALE_URLS.find((u) => text.includes(u));
      if (!stale) return;
      const loc = `${relative(ROOT, abs(f))}:${i + 1}`;
      if (/\bLAN_[A-Z_]+\s*[:=]/.test(text)) return; // explicit, opt-in LAN fallback constant — allowed
      if (f === P.mock && /suwayomiUrl\s*:/.test(text)) return; // already reported above
      if (/^\s*(\/\/|\*|\/\*|#(?!\[))/.test(text)) return; // pure code comment — not user-facing
      if (DEFAULTISH.test(text)) {
        hardHits++;
        add(S, 'fail', `${loc} stale ${stale} used as a default: ${text.trim().slice(0, 140)}`);
      } else {
        softHits++;
        add(S, 'warn', `${loc} user-facing copy still suggests ${stale}: ${text.trim().slice(0, 140)}`);
      }
    });
  }
  if (!hardHits) add(S, 'pass', `no stale ${STALE_URLS.join(' / ')} defaults in ${files.length} product files${softHits ? ` (${softHits} mention(s) in user-facing copy, see warnings)` : ''}`);
}

// ───────────────────────────── run ─────────────────────────────

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// API parity is the part sibling agents are most likely mid-edit on: optionally poll it.
const deadline = Date.now() + waitSecs * 1000;
let attempts = 0;
for (;;) {
  attempts++;
  findings = [];
  checkApiParity();
  const failing = findings.some((f) => f.level === 'fail');
  if (!failing || Date.now() >= deadline) break;
  if (!asJson) process.stderr.write(`… API parity not satisfied yet (attempt ${attempts}), re-checking in 5 s (until --wait=${waitSecs}s)\n`);
  await sleep(5000);
}
if (waitSecs && attempts > 1) add('API parity', 'pass', `checked ${attempts} times over --wait=${waitSecs}s`);
await checkExtensions();
checkUrlDefaults();

const count = (l: Level) => findings.filter((f) => f.level === l).length;
const fails = count('fail');
const warns = count('warn');
const ok = fails === 0 && (!strict || warns === 0);

if (asJson) {
  console.log(JSON.stringify({ ok, strict, pass: count('pass'), fail: fails, warn: warns, findings }, null, 2));
} else {
  const icon: Record<Level, string> = { pass: '✔', fail: '✖', warn: '⚠' };
  console.log('\nKaniyomi contract verification\n');
  for (const section of [...new Set(findings.map((f) => f.section))]) {
    const fs = findings.filter((f) => f.section === section);
    const sFail = fs.filter((f) => f.level === 'fail').length;
    console.log(`── ${section} ${sFail ? `(${sFail} failing)` : '(ok)'}`);
    for (const f of fs) console.log(`  ${icon[f.level]} ${f.msg}`);
    console.log();
  }
  console.log(`  ${count('pass')} passed · ${fails} failed · ${warns} warnings${strict ? ' (strict)' : ''} → ${ok ? 'OK' : 'FAILED'}\n`);
}
process.exit(ok ? 0 : 1);
