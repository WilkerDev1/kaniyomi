import type {
  CustomExtensionRecord,
  DownloadTask,
  ExtensionMeta,
  ExtensionTestResult,
  KaniyomiApi,
  ProgressEntry,
} from '@shared/types';
import type { MobileExtensionRuntime } from '../../packages/mobile-runtime';
import { createMockApi } from './mockApi';
import { getPreferences } from './preferences';
import { bumpImageCacheGeneration, isOfflineFileUrl } from './proxy';
import { getSession } from './socialClient';
import { sourceHealth, stripCooldownPrefix } from './sourceHealth';
import { parseSourceId, queuePendingOp, recordTombstone } from './syncResolver';

let mockInstance: KaniyomiApi | null = null;
let wrapped: { base: KaniyomiApi; api: KaniyomiApi } | null = null;

type ProgressListener = (entry: ProgressEntry) => void;
const progressListeners = new Set<ProgressListener>();

/**
 * Subscribe to every successful `saveProgress` (reader, player, resume…) outside incognito.
 * Used for tracker auto-sync (AniList / MAL) without touching each caller.
 * Returns an unsubscribe function.
 */
export function onProgressSaved(listener: ProgressListener): () => void {
  progressListeners.add(listener);
  return () => progressListeners.delete(listener);
}

/** True when running inside the Tauri app (desktop or Android) with the bridge exposed. */
export function hasDesktopBridge(): boolean {
  return typeof window !== 'undefined' && Boolean((window as { kaniyomi?: KaniyomiApi }).kaniyomi);
}

/** Underlying bridge (desktop or mock) without the progress-listener wrapper. */
export function rawApi(): KaniyomiApi {
  if (hasDesktopBridge()) return window.kaniyomi;
  if (!mockInstance) mockInstance = createMockApi();
  return mockInstance;
}

/* ───────────────────────── Renderer extension runtime ─────────────────────────
 * The Rust core serves four sources itself (`RUST_SOURCE_IDS`); the other built-in and custom ones
 * run in the desktop extension host (Bun/Node). Android has no such process, and on desktop it may
 * be missing: then `packages/mobile-runtime` runs them in the renderer through the Rust `/fetch`
 * proxy. The package is loaded lazily, so a desktop with a working host never pays for it.
 * Extension APKs, Suwayomi and the Anime bridge always belong to the core, on every platform.
 */
type AnyFn = (...args: unknown[]) => Promise<unknown>;

/** Sources implemented in Rust. Whenever the core lists them they win, on every platform. */
const RUST_SOURCE_IDS: ReadonlySet<string> = new Set(['mangadex-es', 'mangadex-en', 'mangaplus-es', 'mangaplus-en']);

/** `apk-manga::…`, `apk-anime::…`, `suwayomi:…`, `aniyomi-bridge::…`: only the core can serve these. */
const isCoreOnly = (id: string) => parseSourceId(id).family !== 'native';

/** Calls routed to the runtime for the sources it owns. */
const SOURCE_METHODS = [
  'getPopular',
  'getLatest',
  'search',
  'getSourceFilters',
  'getDetails',
  'getChaptersOrEpisodes',
  'getMangaPages',
  'getAnimeVideos',
] as const;

/** Pages and videos are often hosted by someone other than the source. */
const THIRD_PARTY_METHODS: ReadonlySet<string> = new Set(['getMangaPages', 'getAnimeVideos']);

/** Pages or videos answered from a finished download: the source was not contacted. */
const isOfflineCopy = (result: unknown): boolean =>
  Array.isArray(result) && result.some((r: { url?: string; imageUrl?: string } | null) => isOfflineFileUrl(r?.imageUrl ?? r?.url ?? ''));

/** Runs a call to a source and records how it went. This is where passive health comes from. */
async function observed<T>(method: string, sourceId: string, call: () => Promise<T>): Promise<T> {
  const token = sourceHealth.begin(sourceId, THIRD_PARTY_METHODS.has(method));
  try {
    const result = await call();
    if (!isOfflineCopy(result)) sourceHealth.succeeded(token);
    return result;
  } catch (err) {
    sourceHealth.failed(token, err);
    throw err;
  }
}

let proxyBaseUrl = '';
let platformProbe: Promise<boolean> | null = null;
let runtimePromise: Promise<MobileExtensionRuntime | null> | null = null;
let runtimeEnabled = false;
/** Ids served by the runtime right now; null until the first merged listing. */
let runtimeIds: Set<string> | null = null;
/** Custom extensions evaluated in the runtime: id → code. */
const customCode = new Map<string, string>();
/** Uninstalled custom ids: the runtime cannot unload a source, so it stays disabled and hidden. */
const removedCustom = new Set<string>();

/** True once the renderer is serving extensions through `packages/mobile-runtime`. */
export function isMobileRuntimeActive(): boolean {
  return runtimeEnabled && runtimeIds !== null;
}

function probePlatform(base: KaniyomiApi): Promise<boolean> {
  if (!platformProbe) {
    platformProbe = base.getAppInfo().then(
      (info) => {
        proxyBaseUrl = info.proxyBaseUrl ?? '';
        return /android|ios/i.test(info.platform ?? '');
      },
      () => {
        platformProbe = null; // transient: ask again on the next call
        return false;
      },
    );
  }
  return platformProbe;
}

/** Base URL of the local Rust proxy, or '' in the plain-browser preview. */
export async function getProxyBaseUrl(): Promise<string> {
  if (!proxyBaseUrl && hasDesktopBridge()) await probePlatform(rawApi());
  return proxyBaseUrl;
}

/** Enabled state of built-in runtime sources: the core only reports it for sources it lists. */
const RUNTIME_DISABLED_KEY = 'kaniyomi:mobileRuntime.disabled';
function runtimeDisabled(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(RUNTIME_DISABLED_KEY) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
}
function setRuntimeEnabled(runtime: MobileExtensionRuntime, id: string, enabled: boolean): void {
  if (!runtime.hasSource(id)) return; // Suwayomi sources and extensions that did not load
  runtime.setExtensionEnabled(id, enabled);
  const set = runtimeDisabled();
  if (enabled) set.delete(id);
  else set.add(id);
  try {
    localStorage.setItem(RUNTIME_DISABLED_KEY, JSON.stringify([...set]));
  } catch {
    /* storage blocked */
  }
}

/** Brings the runtime in line with the custom extensions stored by the core. */
async function syncCustomExtensions(base: KaniyomiApi, runtime: MobileExtensionRuntime): Promise<void> {
  let records: CustomExtensionRecord[];
  try {
    records = await base.getInstalledCustomExtensions();
  } catch (err) {
    console.warn('[kaniyomi] custom extensions could not be read:', err);
    return;
  }
  const installed = new Set<string>();
  for (const { id, code, enabled } of records) {
    installed.add(id);
    try {
      if (customCode.get(id) === code) runtime.setExtensionEnabled(id, enabled);
      else await runtime.registerCustomExtension({ id, code, enabled });
      customCode.set(id, code);
      removedCustom.delete(id);
    } catch (err) {
      console.warn(`[kaniyomi] custom extension "${id}" does not load:`, err);
    }
  }
  for (const id of customCode.keys()) {
    if (installed.has(id)) continue;
    runtime.setExtensionEnabled(id, false);
    customCode.delete(id);
    removedCustom.add(id);
  }
}

function loadRuntime(base: KaniyomiApi): Promise<MobileExtensionRuntime | null> {
  if (!runtimePromise) {
    runtimePromise = (async () => {
      try {
        await probePlatform(base); // fills proxyBaseUrl
        const { createMobileExtensionRuntime } = await import('../../packages/mobile-runtime');
        const runtime = createMobileExtensionRuntime(() => proxyBaseUrl);
        for (const id of runtimeDisabled()) if (runtime.hasSource(id)) runtime.setExtensionEnabled(id, false);
        await syncCustomExtensions(base, runtime);
        return runtime;
      } catch (err) {
        console.warn('[kaniyomi] extension runtime unavailable:', err);
        runtimePromise = null;
        return null;
      }
    })();
  }
  return runtimePromise;
}

/** The runtime when it is in use: always on Android/iOS, on desktop once the host proved missing. */
async function activeRuntime(base: KaniyomiApi): Promise<MobileExtensionRuntime | null> {
  if (!hasDesktopBridge()) return null;
  if (!runtimeEnabled) {
    if (!(await probePlatform(base))) return null;
    runtimeEnabled = true;
  }
  return loadRuntime(base);
}

function mergeRuntime(native: ExtensionMeta[], runtime: MobileExtensionRuntime): ExtensionMeta[] {
  const nativeIds = new Set(native.map((e) => e.id));
  const own = runtime
    .listExtensions()
    .filter((e) => !nativeIds.has(e.id) && !removedCustom.has(e.id) && !isCoreOnly(e.id))
    .map((e) => ({ ...e, sourceOrigin: e.sourceOrigin ?? ('native' as const) }));
  runtimeIds = new Set(own.map((e) => e.id));
  return [...native, ...own];
}

/** Runs one Extension Studio step against a runtime source, with the core's result shape. */
async function runRuntimeTest(
  runtime: MobileExtensionRuntime,
  { sourceId, step, query, targetUrl }: Parameters<KaniyomiApi['runExtensionTest']>[0],
): Promise<ExtensionTestResult> {
  const start = performance.now();
  const done = (rest: Pick<ExtensionTestResult, 'ok' | 'data' | 'error'>): ExtensionTestResult => ({
    step,
    durationMs: Math.round(performance.now() - start),
    ...rest,
  });
  const target = () => {
    if (!targetUrl) throw new Error(`El paso «${step}» necesita una URL.`);
    return targetUrl;
  };
  try {
    let data: unknown;
    if (step === 'popular') data = await runtime.getPopular(sourceId, 1);
    else if (step === 'latest') data = await runtime.getLatest(sourceId, 1);
    else if (step === 'search') data = await runtime.search(sourceId, query ?? '', 1);
    else if (step === 'details') data = await runtime.getDetails(sourceId, target());
    else if (step === 'chapters') data = await runtime.getChaptersOrEpisodes(sourceId, target());
    else if (runtime.listExtensions().find((e) => e.id === sourceId)?.type === 'anime') data = await runtime.getAnimeVideos(sourceId, target());
    else data = await runtime.getMangaPages(sourceId, target());
    return done({ ok: true, data });
  } catch (err) {
    return done({ ok: false, error: errorMessage(err) });
  }
}

/** Completed download of a chapter/episode, if any. Never throws: offline copies are an optimisation. */
export async function findCompletedDownload(sourceId: string, itemUrl: string): Promise<DownloadTask | undefined> {
  try {
    const tasks = await rawApi().listDownloads();
    return tasks.find((t) => t.status === 'completed' && t.sourceId === sourceId && t.itemUrl === itemUrl);
  } catch {
    return undefined;
  }
}

function runtimeAware(base: KaniyomiApi): Partial<KaniyomiApi> {
  const list = async (reload: boolean): Promise<ExtensionMeta[]> => {
    let native: ExtensionMeta[] = [];
    let nativeError: unknown = null;
    try {
      native = reload ? await base.reloadExtensions() : await base.listExtensions();
    } catch (err) {
      nativeError = err;
      // The rest of the listing failing must not hide the APKs installed on the phone.
      if (await probePlatform(base)) native = await base.listApkExtensions().catch(() => []);
    }
    let runtime = await activeRuntime(base);
    // Desktop: only Rust (± Suwayomi, APK) sources means the extension host is not running.
    if (!runtime && hasDesktopBridge() && !native.some((e) => !isCoreOnly(e.id) && !RUST_SOURCE_IDS.has(e.id))) {
      runtime = await loadRuntime(base);
      if (runtime) runtimeEnabled = true;
    }
    if (!runtime) {
      if (nativeError) throw nativeError;
      return native;
    }
    if (reload) await syncCustomExtensions(base, runtime);
    return mergeRuntime(native, runtime);
  };

  /** The runtime, only when it is the one serving `id`. */
  const runtimeFor = async (id: string): Promise<MobileExtensionRuntime | null> => {
    if (isCoreOnly(id)) return null;
    const runtime = await activeRuntime(base);
    if (!runtime) return null;
    if (!runtimeIds) await list(false).catch(() => []);
    return (runtimeIds?.has(id) ?? (runtime.hasSource(id) && !RUST_SOURCE_IDS.has(id))) ? runtime : null;
  };

  const out: Partial<KaniyomiApi> = {
    listExtensions: () => list(false),
    reloadExtensions: () => list(true),
    toggleExtension: async (id, enabled) => {
      const native = await base.toggleExtension(id, enabled);
      const runtime = await activeRuntime(base);
      if (!runtime) return native;
      setRuntimeEnabled(runtime, id, enabled);
      return mergeRuntime(native, runtime);
    },
    installSharedExtension: async (input) => {
      const result = await base.installSharedExtension(input);
      const runtime = await activeRuntime(base);
      if (!runtime) return result;
      await syncCustomExtensions(base, runtime);
      if (result.extension) return result;
      // Without an extension host the core stores the file but cannot describe it.
      const fileName = result.filePath.split(/[\\/]/).pop();
      const record = (await base.getInstalledCustomExtensions().catch(() => [])).find((r) => r.fileName === fileName);
      const extension = record && runtime.listExtensions().find((e) => e.id === record.id && !e.isBuiltIn);
      return extension ? { ...result, extension } : result;
    },
    uninstallExtension: async (id) => {
      const { family, pkg } = parseSourceId(id);
      if (pkg && (family === 'apk-manga' || family === 'apk-anime')) return base.uninstallApkExtension(pkg);
      await base.uninstallExtension(id);
      const runtime = await activeRuntime(base);
      if (!runtime) return;
      // Bundled sources are disabled rather than removed, like in the core.
      if (customCode.has(id)) await syncCustomExtensions(base, runtime);
      else setRuntimeEnabled(runtime, id, false);
    },
    getExtensionSourceCode: async (id) => {
      const runtime = await runtimeFor(id);
      if (runtime && customCode.has(id)) {
        const record = (await base.getInstalledCustomExtensions()).find((r) => r.id === id);
        if (record) return { filePath: record.fileName, code: record.code };
      }
      return base.getExtensionSourceCode(id);
    },
    runExtensionTest: async (params) => {
      const runtime = await runtimeFor(params.sourceId);
      const result = await (runtime ? runRuntimeTest(runtime, params) : base.runExtensionTest(params));
      return result.error ? { ...result, error: stripCooldownPrefix(result.error) } : result;
    },
    listDownloads: async () => (await base.listDownloads()).map((t) => (t.error ? { ...t, error: stripCooldownPrefix(t.error) } : t)),
    pingExtensions: async (extraTargets = []) => {
      const runtime = await activeRuntime(base);
      // Nothing is sent to hosts in cooldown or seen a moment ago.
      const own = (runtime?.getPingTargets() ?? []).filter((t) => sourceHealth.probePlan([t.id]).due.length > 0);
      const targets = new Map([...own, ...extraTargets].map((t) => [t.id, t]));
      const health = await base.pingExtensions([...targets.values()]);
      return [...new Map(health.map((h) => [h.id, h])).values()];
    },
    clearChapterCache: async () => {
      const result = await base.clearChapterCache();
      bumpImageCacheGeneration();
      return result;
    },
    getAppInfo: async () => {
      const info = await base.getAppInfo();
      proxyBaseUrl = info.proxyBaseUrl ?? proxyBaseUrl;
      return info;
    },
  };

  const routed = out as Record<string, AnyFn>;
  for (const method of SOURCE_METHODS) {
    const native = (...args: unknown[]) => (base[method] as unknown as AnyFn).apply(base, args);
    const call: AnyFn = async (...args) => {
      const [sourceId, itemUrl] = args as [string, string];
      const runtime = await runtimeFor(sourceId);
      if (!runtime) return native(...args);
      // The core answers with `/offline-file` URLs for completed downloads of any source.
      if ((method === 'getMangaPages' || method === 'getAnimeVideos') && (await findCompletedDownload(sourceId, itemUrl))) {
        try {
          return await native(...args);
        } catch (err) {
          console.warn('[kaniyomi] download unreadable, using the source:', err);
        }
      }
      return (runtime[method] as unknown as AnyFn)(...args);
    };
    routed[method] = (...args) => observed(method, args[0] as string, () => call(...args));
  }
  return out;
}

/** `<server>|<user>`: whose library a deletion belongs to. Undefined without a session. */
export function syncAccount(): string | undefined {
  const s = getSession();
  return s ? `${s.serverUrl}|${s.user.id}` : undefined;
}

/**
 * Deletions leave no trace in the local database, so the next sync needs them written down or the
 * cloud copy would come back. The sync itself works on `rawApi()` and never passes through here.
 */
function syncAware(base: KaniyomiApi): Partial<KaniyomiApi> {
  return {
    removeFromLibrary: async (mediaId) => {
      await base.removeFromLibrary(mediaId);
      recordTombstone(mediaId, syncAccount());
    },
    deleteHistoryEntry: async (mediaId, itemUrl) => {
      const account = syncAccount();
      const items = !account ? [] : itemUrl ? [itemUrl] : (await base.getProgressForMedia(mediaId).catch(() => [])).map((p) => p.itemUrl);
      await base.deleteHistoryEntry(mediaId, itemUrl);
      const at = Date.now();
      for (const item of items) queuePendingOp({ kind: 'progress-reset', mediaId, itemUrl: item, at, account });
    },
  };
}

function wrap(base: KaniyomiApi): KaniyomiApi {
  const saveProgress: KaniyomiApi['saveProgress'] = async (entry) => {
    // Incognito («Más» and Ajustes share this preference): nothing is stored and trackers are not told.
    if (getPreferences().incognitoMode) return { ...entry, updatedAt: Date.now() };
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
  const routed = { ...runtimeAware(base), ...syncAware(base) };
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

/** Cleans IPC noise ("Error invoking remote method 'x': Error: msg" → "msg") and the `[cooldown …]` prefix. */
export function errorMessage(err: unknown): string {
  return stripCooldownPrefix(err)
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^(Type)?Error:\s*/i, '')
    .trim() || 'Error desconocido';
}
