import type { ExtensionHealth, ExtensionMeta, KaniyomiApi, ProgressEntry } from '@shared/types';
import { createMockApi } from './mockApi';

let mockInstance: KaniyomiApi | null = null;
let wrapped: { base: KaniyomiApi; api: KaniyomiApi } | null = null;

type ProgressListener = (entry: ProgressEntry) => void;
const progressListeners = new Set<ProgressListener>();

/**
 * Subscribe to every successful `saveProgress` (reader, player, resume…).
 * Used for tracker auto-sync (AniList / MAL) without touching each caller.
 * Returns an unsubscribe function.
 */
export function onProgressSaved(listener: ProgressListener): () => void {
  progressListeners.add(listener);
  return () => progressListeners.delete(listener);
}

/** True when running inside Electron with the preload bridge exposed. */
export function hasDesktopBridge(): boolean {
  return typeof window !== 'undefined' && Boolean((window as { kaniyomi?: KaniyomiApi }).kaniyomi);
}

/** Underlying bridge (desktop or mock) without the progress-listener wrapper. */
export function rawApi(): KaniyomiApi {
  if (hasDesktopBridge()) return window.kaniyomi;
  if (!mockInstance) mockInstance = createMockApi();
  return mockInstance;
}

/* ───────────────────────── Mobile extension runtime (Android) ─────────────────────────
 * Android has no Bun/Node extension host, so the Rust core returns no native sources there.
 * In that case the renderer lazily loads `packages/mobile-runtime` and serves those sources
 * itself: `createMobileExtensionRuntime(() => proxyBaseUrl)` returns (a subset of) the
 * `KaniyomiApi` source surface. `import.meta.glob` keeps the build green even while the
 * package does not exist yet — it simply resolves to no loader.
 */
type AnyFn = (...args: unknown[]) => Promise<unknown>;
type MobileRuntime = Omit<Partial<KaniyomiApi>, 'listExtensions' | 'reloadExtensions'> & {
  listExtensions?: () => ExtensionMeta[] | Promise<ExtensionMeta[]>;
  reloadExtensions?: () => ExtensionMeta[] | Promise<ExtensionMeta[]>;
  hasSource?: (sourceId: string) => boolean;
  init?: () => unknown;
  ready?: Promise<unknown>;
};
interface MobileRuntimeModule {
  createMobileExtensionRuntime?: (getProxyBaseUrl: () => string) => MobileRuntime | Promise<MobileRuntime>;
  default?: unknown;
}

const runtimeLoaders = import.meta.glob<MobileRuntimeModule>([
  '../../packages/mobile-runtime/index.ts',
  '../../packages/mobile-runtime/src/index.ts',
]);

let proxyBaseUrl = '';
let platformProbe: Promise<boolean> | null = null;
let runtimePromise: Promise<MobileRuntime | null> | null = null;
let runtimeEnabled = false;
let runtimeIds: Set<string> | null = null;

/** Sources whose calls are routed to the mobile runtime instead of the Rust core. */
const SOURCE_METHODS = [
  'getPopular',
  'getLatest',
  'search',
  'getDetails',
  'getChaptersOrEpisodes',
  'getMangaPages',
  'getAnimeVideos',
  'getExtensionSourceCode',
] as const;

function isMobilePlatform(platform: string | undefined): boolean {
  return /android|ios/i.test(platform ?? '');
}

/** True once the renderer is serving extensions through `packages/mobile-runtime`. */
export function isMobileRuntimeActive(): boolean {
  return runtimeEnabled && runtimeIds !== null;
}

function probePlatform(base: KaniyomiApi): Promise<boolean> {
  if (!platformProbe) {
    platformProbe = base
      .getAppInfo()
      .then((info) => {
        proxyBaseUrl = info.proxyBaseUrl ?? '';
        return isMobilePlatform(info.platform);
      })
      .catch(() => false);
  }
  return platformProbe;
}

function createRuntime(): Promise<MobileRuntime | null> {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      const loader = Object.values(runtimeLoaders)[0];
      if (!loader) return null;
      try {
        const mod = await loader();
        const nested = mod.default as MobileRuntimeModule | undefined;
        const factory = mod.createMobileExtensionRuntime ?? nested?.createMobileExtensionRuntime;
        if (typeof factory !== 'function') return null;
        const runtime = await factory(() => proxyBaseUrl);
        if (!runtime) return null;
        await runtime.init?.();
        await runtime.ready;
        return runtime;
      } catch (err) {
        console.warn('[kaniyomi] mobile extension runtime unavailable:', err);
        return null;
      }
    })();
  }
  return runtimePromise;
}

/** Mobile runtime when running on Android/iOS (desktop bridge only — never in web preview). */
async function activeRuntime(base: KaniyomiApi): Promise<MobileRuntime | null> {
  if (!hasDesktopBridge()) return null;
  if (!runtimeEnabled) {
    if (!(await probePlatform(base))) return null;
    runtimeEnabled = true;
  }
  return createRuntime();
}

/** Enable/disable state of runtime-served sources (the runtime itself has no toggle). */
const RUNTIME_DISABLED_KEY = 'kaniyomi:mobileRuntime.disabled';
function runtimeDisabled(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(RUNTIME_DISABLED_KEY) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
}
function setRuntimeEnabled(id: string, enabled: boolean): void {
  const set = runtimeDisabled();
  if (enabled) set.delete(id);
  else set.add(id);
  try {
    localStorage.setItem(RUNTIME_DISABLED_KEY, JSON.stringify([...set]));
  } catch {
    /* storage blocked */
  }
}

async function mergeRuntime(native: ExtensionMeta[], runtime: MobileRuntime, reload = false): Promise<ExtensionMeta[]> {
  const fetchList = reload && runtime.reloadExtensions ? runtime.reloadExtensions : runtime.listExtensions;
  const extra = fetchList ? await fetchList.call(runtime) : [];
  const nativeIds = new Set(native.map((e) => e.id));
  const disabled = runtimeDisabled();
  const own = (extra ?? [])
    .filter((e) => !nativeIds.has(e.id))
    .map((e) => ({ ...e, sourceOrigin: e.sourceOrigin ?? ('native' as const), enabled: e.enabled !== false && !disabled.has(e.id) }));
  runtimeIds = new Set(own.map((e) => e.id));
  return [...native, ...own];
}

async function ownsSource(runtime: MobileRuntime, id: string): Promise<boolean> {
  if (!runtimeIds && runtime.hasSource) return runtime.hasSource(id);
  if (!runtimeIds) {
    try {
      await mergeRuntime([], runtime);
    } catch {
      return false;
    }
  }
  return runtimeIds?.has(id) ?? false;
}

function runtimeAware(base: KaniyomiApi): Partial<Record<keyof KaniyomiApi, AnyFn>> {
  const list = async (reload: boolean): Promise<ExtensionMeta[]> => {
    let native: ExtensionMeta[] = [];
    let nativeError: unknown = null;
    try {
      native = reload ? await base.reloadExtensions() : await base.listExtensions();
    } catch (err) {
      nativeError = err;
    }
    let runtime = await activeRuntime(base);
    // Desktop fallback: no native source at all usually means the extension host is missing.
    if (!runtime && hasDesktopBridge() && !nativeError && !native.some((e) => e.sourceOrigin !== 'suwayomi')) {
      runtime = await createRuntime();
      if (runtime) runtimeEnabled = true;
    }
    if (!runtime) {
      if (nativeError) throw nativeError;
      return native;
    }
    try {
      return await mergeRuntime(native, runtime, reload);
    } catch (err) {
      if (nativeError) throw nativeError;
      console.warn('[kaniyomi] mobile runtime listExtensions failed:', err);
      return native;
    }
  };

  const out: Partial<Record<keyof KaniyomiApi, AnyFn>> = {
    listExtensions: () => list(false),
    reloadExtensions: () => list(true),
    toggleExtension: async (...args) => {
      const [id, enabled] = args as [string, boolean];
      const runtime = runtimeEnabled ? await createRuntime() : null;
      if (runtime && (await ownsSource(runtime, id))) {
        if (runtime.toggleExtension) await runtime.toggleExtension(id, enabled);
        else setRuntimeEnabled(id, enabled);
        return list(false);
      }
      const native = await base.toggleExtension(id, enabled);
      return runtime ? mergeRuntime(native, runtime).catch(() => native) : native;
    },
    runExtensionTest: async (...args) => {
      const [params] = args as Parameters<KaniyomiApi['runExtensionTest']>;
      const runtime = await activeRuntime(base);
      if (runtime?.runExtensionTest && (await ownsSource(runtime, params.sourceId))) return runtime.runExtensionTest(params);
      return base.runExtensionTest(params);
    },
    pingExtensions: async () => {
      const native = await base.pingExtensions().catch(() => [] as ExtensionHealth[]);
      const runtime = runtimeEnabled ? await createRuntime() : null;
      if (!runtime?.pingExtensions) return native;
      const extra = await runtime.pingExtensions().catch(() => [] as ExtensionHealth[]);
      const seen = new Set(native.map((h) => h.id));
      return [...native, ...extra.filter((h) => !seen.has(h.id))];
    },
    getAppInfo: async () => {
      const info = await base.getAppInfo();
      proxyBaseUrl = info.proxyBaseUrl ?? proxyBaseUrl;
      return info;
    },
  };

  for (const method of SOURCE_METHODS) {
    out[method] = async (...args) => {
      const runtime = await activeRuntime(base);
      const target = runtime?.[method] as AnyFn | undefined;
      if (runtime && target && (await ownsSource(runtime, String(args[0])))) return target.apply(runtime, args);
      return (base[method] as unknown as AnyFn).apply(base, args);
    };
  }
  return out;
}

function wrap(base: KaniyomiApi): KaniyomiApi {
  const saveProgress: KaniyomiApi['saveProgress'] = async (entry) => {
    const saved = await base.saveProgress(entry);
    const payload = saved ?? ({ ...entry, updatedAt: Date.now() } as ProgressEntry);
    progressListeners.forEach((l) => {
      try {
        l(payload);
      } catch {
        /* listeners never break progress persistence */
      }
    });
    return saved;
  };
  const routed = runtimeAware(base);
  // Empty proxy target: the bridge may be frozen (contextBridge), and Proxy
  // invariants forbid overriding non-configurable properties of the target.
  return new Proxy({} as KaniyomiApi, {
    get(_target, prop) {
      if (prop === 'saveProgress') return saveProgress;
      if (typeof prop === 'string' && prop in routed) return routed[prop as keyof KaniyomiApi];
      const value = Reflect.get(base, prop);
      return typeof value === 'function' ? value.bind(base) : value;
    },
    has(_target, prop) {
      return prop in base;
    },
  });
}

/**
 * Returns the desktop bridge, or a mock-safe in-memory implementation when the
 * renderer is previewed in a plain browser (`npm run dev:web`). Never throws.
 */
export function api(): KaniyomiApi {
  const base = rawApi();
  if (!wrapped || wrapped.base !== base) wrapped = { base, api: wrap(base) };
  return wrapped.api;
}

/** Cleans Electron IPC noise: "Error invoking remote method 'x': Error: msg" → "msg". */
export function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : JSON.stringify(err);
  return raw
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^(Type)?Error:\s*/i, '')
    .trim() || 'Error desconocido';
}
