import type {
  CustomExtensionRecord,
  DownloadTask,
  ExtensionMeta,
  ExtensionTestResult,
  KaniyomiApi,
  ProgressEntry,
} from '@shared/types';
import type { MobileExtensionRuntime } from '../../packages/mobile-runtime';
import { hostOf, log, traceIdOf, type LogContext } from './diagnostics';
import { createMockApi } from './mockApi';
import { getPreferences } from './preferences';
import { bumpImageCacheGeneration, isOfflineFileUrl } from './proxy';
import { syncPeer } from './socialClient';
import { isBackgroundCut, sourceHealth, stripCooldownPrefix } from './sourceHealth';
import { writeStored } from './storage';
import { parseSourceId, queuePendingOps, recordTombstone, setSyncAccountSource } from './syncResolver';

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

/* ───────────────────────── Diagnostic logs ───────────────────────── */

/** What is known of each source, for the entries of its failures. */
const knownExtensions = new Map<string, Pick<ExtensionMeta, 'name' | 'version' | 'apkPkg' | 'sourceOrigin' | 'type'>>();
const rememberExtensions = (list: readonly ExtensionMeta[]): void => {
  for (const { id, name, version, apkPkg, sourceOrigin, type } of list) knownExtensions.set(id, { name, version, apkPkg, sourceOrigin, type });
};

/** Context of a source for `log.*`: its extension, version and site. */
export function sourceContext(sourceId: string): LogContext {
  const ext = knownExtensions.get(sourceId);
  const host = sourceHealth.hostOfSource(sourceId);
  return {
    'source.id': sourceId,
    ...(ext && { 'source.name': ext.name, 'extension.version': ext.version, 'extension.type': ext.sourceOrigin ?? ext.type }),
    ...(ext?.apkPkg && { 'extension.pkg': ext.apkPkg }),
    ...(!host.startsWith('source:') && { 'url.host': host }),
  };
}

const SOURCE_EVENTS: Record<string, string> = {
  getPopular: 'popular',
  getLatest: 'latest',
  search: 'search',
  getDetails: 'details',
  getChaptersOrEpisodes: 'chapters',
  getMangaPages: 'pages',
  getAnimeVideos: 'videos',
};

/** Where a core command belongs in the logs. Commands not here are about the local database. */
const COMMAND_AREAS: Record<string, Parameters<typeof log.error>[0]> = {
  restoreBackup: 'restore',
  inspectBackup: 'restore',
  createBackup: 'backup',
  getBackupSourceNames: 'backup',
  listDownloads: 'download',
  enqueueDownload: 'download',
  cancelDownload: 'download',
  clearDownloads: 'download',
  clearChapterCache: 'download',
  getStorageStats: 'download',
  getPlayerCapabilities: 'player',
  playNativeVideo: 'player',
  listExtensions: 'extension',
  reloadExtensions: 'extension',
  toggleExtension: 'extension',
  uninstallExtension: 'extension',
  installSharedExtension: 'extension',
  getInstalledCustomExtensions: 'extension',
  installApkExtension: 'extension',
  uninstallApkExtension: 'extension',
  listApkExtensions: 'extension',
  getSourcePreferences: 'extension',
  setSourcePreference: 'extension',
  installSuwayomiExtension: 'extension',
  installAnimeBridgeExtension: 'extension',
  uninstallAnimeBridgeExtension: 'extension',
  runExtensionTest: 'extension',
  scaffoldExtension: 'extension',
  fetchExternalRepoCatalog: 'network',
  addExternalRepo: 'network',
  testSuwayomiConnection: 'network',
  testAnimeBridge: 'network',
  pingExtensions: 'network',
  getHostCooldowns: 'network',
  clearHostCooldown: 'network',
  checkForUpdates: 'network',
  downloadAndInstallUpdate: 'app',
  openExternalUrl: 'app',
};
/** What the first argument is, for commands that start with a string that is safe to log. */
const FIRST_ARGUMENT: Record<string, (value: string) => LogContext> = {
  ...Object.fromEntries(['toggleExtension', 'uninstallExtension', 'getSourcePreferences', 'setSourcePreference', 'getExtensionSourceCode'].map((m) => [m, sourceContext])),
  ...Object.fromEntries(
    ['removeFromLibrary', 'isInLibrary', 'getProgressForMedia', 'setLibraryCategory', 'deleteHistoryEntry', 'deleteProgressIfUnchanged'].map((m) => [m, (id: string): LogContext => ({ 'media.id': id })]),
  ),
  ...Object.fromEntries(['uninstallApkExtension', 'installSuwayomiExtension', 'uninstallAnimeBridgeExtension'].map((m) => [m, (pkg: string): LogContext => ({ 'extension.pkg': pkg })])),
  ...Object.fromEntries(['testSuwayomiConnection', 'testAnimeBridge', 'openExternalUrl'].map((m) => [m, (url: string): LogContext => ({ 'url.host': hostOf(url) })])),
  ...Object.fromEntries(['fetchExternalRepoCatalog', 'removeExternalRepo'].map((m) => [m, (repo: string): LogContext => ({ 'item.name': repo })])),
  clearHostCooldown: (host) => ({ 'url.host': host }),
};

/** What a command was about, from the object it takes. Each one names its fields its own way. */
function describeInput(method: string, input: Record<string, unknown>): LogContext {
  const text = (key: string) => (typeof input[key] === 'string' ? (input[key] as string) : undefined);
  const source = text('sourceId');
  const context: LogContext = source ? sourceContext(source) : {};
  switch (method) {
    case 'addToLibrary': // a `MediaItem`
      return { ...context, 'media.id': text('id'), 'media.title': text('title'), 'media.type': text('type'), 'item.url': text('url') };
    case 'createCategory':
      return { category: text('name'), 'media.type': text('type') };
    case 'updateCategory':
      return { category: text('name') };
    case 'addExternalRepo':
      return { 'item.name': text('name'), 'item.url': text('url'), 'media.type': text('type') };
    case 'restoreBackup':
    case 'inspectBackup':
    case 'installSharedExtension':
      return { 'file.name': text('fileName') };
    case 'downloadAndInstallUpdate':
      return { 'file.name': text('assetName'), 'url.host': hostOf(text('assetUrl')) };
    case 'playNativeVideo':
      return { 'media.title': text('title'), 'url.host': hostOf(text('url')) };
    case 'runExtensionTest':
      return { ...context, step: text('step'), 'item.url': text('targetUrl') };
    case 'scaffoldExtension':
      return { 'source.id': text('id'), 'extension.name': text('name') };
    case 'installApkExtension':
    case 'installAnimeBridgeExtension':
      return { 'extension.pkg': text('pkg'), 'extension.name': text('name'), 'extension.version': text('version'), 'url.host': hostOf(text('apkUrl')) };
    default: // progress and downloads
      return {
        ...context,
        'media.id': text('mediaId'),
        'media.title': text('mediaTitle'),
        'media.type': text('type'),
        'item.name': text('itemName'),
        'item.url': text('itemUrl'),
      };
  }
}

/** These answer with an `error` instead of failing: the event each one leaves. */
const RESULT_ERRORS: Record<string, string> = {
  installApkExtension: 'extension.install_failed',
  installSuwayomiExtension: 'extension.install_failed',
  installAnimeBridgeExtension: 'extension.install_failed',
  runExtensionTest: 'extension.test_failed',
  testSuwayomiConnection: 'bridge.unreachable',
  testAnimeBridge: 'bridge.unreachable',
  checkForUpdates: 'app.update_check_failed',
};
const LOG_METHODS = new Set(['logDiagnostics', 'getDiagnosticsStatus', 'setDiagnosticsConfig', 'exportDiagnostics', 'shareDiagnostics', 'clearDiagnostics']);

type AnyCall = (...args: unknown[]) => unknown;

/** Every core command that fails leaves an entry with its name, trace and duration, never its arguments. */
function loggedCommand(method: string, call: AnyCall): AnyCall {
  if (LOG_METHODS.has(method)) return call;
  return (...args) => {
    const startedAt = Date.now();
    const context = (): LogContext => {
      const [first] = args;
      return {
        'code.function': method,
        duration_ms: Date.now() - startedAt,
        ...(typeof first === 'string' && first && FIRST_ARGUMENT[method]?.(first)),
        ...(first && typeof first === 'object' && !Array.isArray(first) ? describeInput(method, first as Record<string, unknown>) : undefined),
      };
    };
    const area = COMMAND_AREAS[method] ?? 'app';
    const failed = (err: unknown) => log.error(area, 'command.failed', `${method}: ${errorMessage(err)}`, context(), err, { traceId: traceIdOf(err) });
    let result: unknown;
    try {
      result = call(...args);
    } catch (err) {
      failed(err);
      throw err;
    }
    if (!result || typeof (result as Promise<unknown>).then !== 'function') return result;
    return (result as Promise<unknown>).then(
      (value) => {
        const event = RESULT_ERRORS[method];
        const answer = event ? (value as { ok?: unknown; available?: unknown; error?: unknown } | null | undefined) : undefined;
        // `checkForUpdates` has no `ok`: its `error` only counts when it found nothing.
        if (answer && (answer.ok === false || (answer.ok === undefined && answer.error && !answer.available))) {
          const reason = String(answer.error || 'No dio ningún motivo');
          log.error(area, event, `${method}: ${errorMessage(reason)}`, context(), reason);
        }
        return value;
      },
      (err: unknown) => {
        failed(err);
        throw err;
      },
    );
  };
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
async function observed<T>(method: string, sourceId: string, itemUrl: unknown, call: () => Promise<T>): Promise<T> {
  const token = sourceHealth.begin(sourceId, THIRD_PARTY_METHODS.has(method));
  const startedAt = Date.now();
  const step = SOURCE_EVENTS[method] ?? method;
  try {
    const result = await call();
    if (!isOfflineCopy(result)) sourceHealth.succeeded(token);
    log.breadcrumb('source', `${step} · ${sourceId}`, { duration_ms: Date.now() - startedAt });
    return result;
  } catch (err) {
    const found = sourceHealth.failed(token, err);
    const cut = isBackgroundCut(err);
    const url = typeof itemUrl === 'string' && itemUrl ? itemUrl : undefined;
    log[found.kind === 'cooldown' || cut ? 'warn' : 'error'](
      'source',
      `source.${step}_failed`,
      errorMessage(err),
      {
        ...sourceContext(sourceId),
        'http.status_code': found.httpStatus,
        'item.url': step === 'search' ? undefined : url,
        ...(url && hostOf(url) && { 'url.host': hostOf(url) }),
        step,
        reason: cut ? 'background' : found.kind,
        duration_ms: Date.now() - startedAt,
      },
      err,
      { traceId: traceIdOf(err) },
    );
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
  writeStored(RUNTIME_DISABLED_KEY, [...set]);
}

/** Brings the runtime in line with the custom extensions stored by the core. */
async function syncCustomExtensions(base: KaniyomiApi, runtime: MobileExtensionRuntime): Promise<void> {
  let records: CustomExtensionRecord[];
  try {
    records = await base.getInstalledCustomExtensions();
  } catch (err) {
    console.warn('[kaniyomi] custom extensions could not be read:', err);
    log.error('extension', 'extension.custom_unreadable', 'No se pudieron leer las extensiones personalizadas', undefined, err);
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
      log.error('extension', 'extension.load_failed', 'Una extensión personalizada no se puede cargar', { 'source.id': id, 'extension.type': 'custom' }, err);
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
        log.error('extension', 'extension.runtime_unavailable', 'El entorno de extensiones del renderer no arrancó', undefined, err);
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
    const all = await listAll(reload);
    rememberExtensions(all);
    return all;
  };
  const listAll = async (reload: boolean): Promise<ExtensionMeta[]> => {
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
    // Its sources still work through the runtime, but the core's own ones are missing.
    if (nativeError) log.warn('extension', 'extension.list_failed', 'El núcleo no pudo listar las extensiones', undefined, nativeError);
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
    routed[method] = (...args) => observed(method, args[0] as string, args[1], () => call(...args));
  }
  return out;
}

/** `<server>|<user>`: whose library a deletion belongs to. Undefined without a session. */
export const syncAccount = (): string | undefined => syncPeer()?.account;
setSyncAccountSource(syncAccount);

/**
 * Deletions leave no trace in the local database, so the next sync needs them written down or the
 * cloud copy would come back. The sync itself works on `rawApi()` and never passes through here.
 */
function syncAware(base: KaniyomiApi): Partial<KaniyomiApi> {
  return {
    clearHistory: async (type) => {
      const account = syncAccount();
      const at = Date.now();
      await base.clearHistory(type);
      // Without a session it only means this device, like removing a single title from the history.
      if (account) queuePendingOps((type ? [type] : (['manga', 'anime'] as const)).map((t) => ({ kind: 'progress-cleared', type: t, at, account })));
    },
    removeFromLibrary: async (mediaId) => {
      const account = syncAccount();
      await base.removeFromLibrary(mediaId);
      recordTombstone(mediaId, account);
    },
    deleteHistoryEntry: async (mediaId, itemUrl) => {
      const account = syncAccount();
      const items = !account ? [] : itemUrl ? [itemUrl] : (await base.getProgressForMedia(mediaId).catch(() => [])).map((p) => p.itemUrl);
      await base.deleteHistoryEntry(mediaId, itemUrl);
      const at = Date.now();
      queuePendingOps(items.map((item) => ({ kind: 'progress-reset', mediaId, itemUrl: item, at, account })));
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
  const routed = { ...runtimeAware(base), ...syncAware(base), saveProgress } as Partial<KaniyomiApi>;
  const observedCalls = new Set<string>(SOURCE_METHODS); // these log their own failures, with the source
  const calls = new Map<string, { value: unknown; call: AnyCall }>();
  // Empty proxy target: the bridge may be frozen (contextBridge), and Proxy
  // invariants forbid overriding non-configurable properties of the target.
  return new Proxy({} as KaniyomiApi, {
    get(_target, prop) {
      if (typeof prop !== 'string') return Reflect.get(base, prop);
      const own = routed[prop as keyof KaniyomiApi];
      const value = own ?? Reflect.get(base, prop);
      const cached = calls.get(prop);
      if (cached && cached.value === value) return cached.call;
      if (typeof value !== 'function') return value;
      const bound = (own ? value : (value as AnyCall).bind(base)) as AnyCall;
      const call = observedCalls.has(prop) ? bound : loggedCommand(prop, bound);
      calls.set(prop, { value, call });
      return call;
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

// The renderer's entries go through the raw bridge: a failure to log must not log another one.
log.setSender((entries, flush) => rawApi().logDiagnostics(entries, flush));
