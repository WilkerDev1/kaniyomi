import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import type {
  AppSettings,
  ChapterOrEpisode,
  ExtensionHealth,
  ExtensionMeta,
  HostHealthEvent,
  KaniyomiApi,
  MediaItem,
  MediaType,
  ProgressEntry,
  UpdateInfo,
} from '@shared/types';
import { api, errorMessage, hasDesktopBridge, onProgressSaved } from '@/lib/api';
import { log } from '@/lib/diagnostics';
import { handleProgressSaved, PROVIDER_LABEL, trackerErrorMessage } from '@/lib/trackerStore';
import { buildApkCoverUrl, buildProxyImageUrl, buildProxyStreamUrl } from '@/lib/proxy';
import { sortItemsAsc } from '@/lib/format';
import { getPreferences, usePreference } from '@/lib/preferences';
import { animeBridgeTokenFor, suwayomiTokenFor, useSocial } from '@/lib/socialClient';
import { isDeviceOffline, MANUAL_PING_GAP_MS, sourceHealth } from '@/lib/sourceHealth';
import { failingStorageKeys, onStorageFailure, writeRaw } from '@/lib/storage';
import type { SettingsSection } from '@/views/settings/model';
import { customSuwayomiToken, onSyncApplied, setSyncWatching } from '@/views/settings/sync';

/** Screens of the shell. The first five are the bottom bar; the rest hang from «Más» or the rail. */
export type Screen =
  | 'anime'
  | 'manga'
  | 'updates'
  | 'browse'
  | 'more'
  | 'social'
  | 'history'
  | 'downloads'
  | 'categories'
  | 'statistics'
  | 'settings'
  | 'studio'
  | 'extensions';
/** `library` is an alias: `navigate('library')` opens the Anime or Manga library, whichever was last used. */
export type ViewKey = Screen | 'library';
/** Ajustes sections other screens can deep-link into, plus the old names SettingsView still resolves. */
export type SettingsCategoryKey = SettingsSection | 'trackers' | 'backup';
export type ModeFilter = 'all' | 'manga' | 'anime';
export type AppInfo = Awaited<ReturnType<KaniyomiApi['getAppInfo']>>;

export interface DetailTarget {
  sourceId: string;
  url: string;
  /** Optional data already known (from a poster card) so the header renders instantly. */
  seed?: Partial<MediaItem>;
}

export interface PlaybackSession {
  media: MediaItem;
  /** Always sorted ascending by number. */
  items: ChapterOrEpisode[];
  index: number;
  startPosition?: number;
  /** Source that serves the pages/videos when it is not the one the title was saved with. */
  servedBy?: string;
  nonce: number;
}

export interface BrowseIntent {
  query?: string;
  sourceId?: string;
  nonce: number;
}

export interface SettingsIntent {
  category: SettingsCategoryKey;
  nonce: number;
}

const SKIPPED_UPDATE_KEY = 'kaniyomi:update.skippedVersion';
/** Below the M3 «expanded» window class the bottom bar replaces the rail. */
const MOBILE_QUERY = '(max-width: 839px)';
/** Screens opened on top of another one: their back arrow returns to wherever they were opened from. */
const SUB_SCREENS: ReadonlySet<Screen> = new Set(['downloads', 'categories', 'statistics', 'settings', 'extensions', 'history', 'studio']);
/** The bottom bar has no Novedades, so on mobile it hangs from «Más» or the library bell. */
export const isSubScreen = (view: ViewKey, isMobile: boolean): boolean =>
  SUB_SCREENS.has(view as Screen) || (isMobile && view === 'updates');
/** Screen the app starts on, and the last one Back goes through before leaving. */
const homeScreen = (): MediaType => (getPreferences().libraryStartMode === 'anime' ? 'anime' : 'manga');

export function getSkippedUpdateVersion(): string {
  try {
    return localStorage.getItem(SKIPPED_UPDATE_KEY) ?? '';
  } catch {
    return '';
  }
}

function useNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && Boolean(window.matchMedia?.(MOBILE_QUERY).matches));
  useEffect(() => {
    const mq = window.matchMedia?.(MOBILE_QUERY);
    if (!mq) return;
    const onChange = () => setNarrow(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return narrow;
}

export interface Toast {
  id: number;
  tone: 'info' | 'success' | 'error';
  message: string;
}

interface AppContextValue {
  isDesktop: boolean;
  /** Android, or any viewport narrower than 840px → Aniyomi-style shell with a bottom bar. */
  isMobile: boolean;
  appInfo: AppInfo | null;
  settings: AppSettings | null;
  updateSettings: (patch: Partial<AppSettings>) => Promise<void>;

  extensions: ExtensionMeta[];
  extensionsLoading: boolean;
  extensionsError: string | null;
  setExtensions: (list: ExtensionMeta[]) => void;
  refreshExtensions: (hardReload?: boolean) => Promise<void>;
  extensionById: (id: string) => ExtensionMeta | undefined;
  /** What normal use and manual checks have shown of each installed source. */
  extensionHealth: Record<string, ExtensionHealth>;
  pingingHealth: boolean;
  /** «Probar conexión». Skips hosts in cooldown or seen a moment ago, and tells the user the result. */
  pingAllExtensions: () => Promise<void>;
  /** Hosts whose «Reintentar ahora» is under way. */
  trialHosts: ReadonlySet<string>;
  /** Lets one request through a cooldown. `attempt` is that request; by default, the popular titles. */
  retryPausedSource: (sourceId: string, attempt?: () => Promise<unknown>) => Promise<void>;

  view: ViewKey;
  navigate: (view: ViewKey) => void;
  /** Leaves a sub-screen (Ajustes, Descargas, Categorías…) towards the screen that opened it. */
  goBack: () => void;
  /** Returns to the previous tab, or to the home library. False when already there. */
  goBackTab: () => boolean;
  mode: ModeFilter;
  setMode: (mode: ModeFilter) => void;

  detail: DetailTarget | null;
  openDetail: (target: DetailTarget) => void;
  closeDetail: () => void;

  reader: PlaybackSession | null;
  player: PlaybackSession | null;
  openPlayback: (media: MediaItem, items: ChapterOrEpisode[], index: number, startPosition?: number, servedBy?: string) => void;
  closePlayback: () => void;
  resumeProgress: (entry: ProgressEntry) => Promise<void>;

  browseIntent: BrowseIntent | null;
  searchInBrowse: (query: string) => void;
  /** Opens Explorar → Migrar for a media type. */
  openMigration: (type: MediaType) => void;
  /** Remount key of Explorar: it reads its stored tab only when it mounts. */
  browseKey: number;
  studioTarget: string | null;
  inspectExtension: (id: string) => void;
  settingsIntent: SettingsIntent | null;
  openSettings: (category?: SettingsCategoryKey) => void;
  /** Ajustes → Sincronización: account, sync server and the Suwayomi and Anime bridges. */
  openSyncSettings: () => void;
  openUpdates: () => void;

  /* Built-in auto-updater */
  updateInfo: UpdateInfo | null;
  updateModalOpen: boolean;
  checkingUpdates: boolean;
  checkForUpdatesNow: (manual?: boolean) => Promise<void>;
  openUpdateModal: () => void;
  dismissUpdateModal: () => void;
  skipUpdateVersion: (version: string) => void;

  /** Bumps whenever library / progress data likely changed. */
  dataVersion: number;
  bumpData: () => void;

  imageUrl: (url: string | undefined, headers?: Record<string, string>, sourceId?: string) => string;
  streamUrl: (url: string, headers?: Record<string, string>) => string;

  toasts: Toast[];
  toast: (message: string, tone?: Toast['tone']) => void;
  dismissToast: (id: number) => void;
}

const AppContext = createContext<AppContextValue | null>(null);

/** Reads the cooldowns the core is applying. Local call: nothing is sent to any site. */
async function syncCooldowns(): Promise<void> {
  const requestedAt = Date.now();
  try {
    sourceHealth.replaceCooldowns((await api().getHostCooldowns()) ?? [], requestedAt);
  } catch {
    /* the events and the errors of each call still report them */
  }
}

/** Ends the pause of these sources, as «Reintentar ahora» does: the next request to each site decides. */
export async function endPauses(ids: readonly string[]): Promise<void> {
  const hosts = new Set(ids.flatMap((id) => sourceHealth.cooldownForSource(id)?.host ?? []));
  if (!hosts.size) return;
  await Promise.all([...hosts].map((host) => api().clearHostCooldown(host, 'trial').catch(() => undefined)));
  await syncCooldowns();
}

const HEALTH_SUMMARY = [
  ['online', 'activa', 'activas'],
  ['cooldown', 'en pausa', 'en pausa'],
  ['degraded', 'con restricciones', 'con restricciones'],
  ['offline', 'sin conexión', 'sin conexión'],
  ['unknown', 'sin datos', 'sin datos'],
] as const;

function summarizeHealth(ids: readonly string[]): string {
  const states = ids.map((id) => sourceHealth.health(id).status);
  return HEALTH_SUMMARY.flatMap(([status, one, many]) => {
    const n = states.filter((s) => s === status).length;
    return n ? [`${n} ${n === 1 ? one : many}`] : [];
  }).join(' · ');
}

export function AppProvider({ children }: { children: ReactNode }) {
  const isDesktop = hasDesktopBridge();
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [extensions, setExtensions] = useState<ExtensionMeta[]>([]);
  const [extensionsLoading, setExtensionsLoading] = useState(true);
  const [extensionsError, setExtensionsError] = useState<string | null>(null);
  const extensionHealth = useSyncExternalStore(sourceHealth.subscribe, sourceHealth.getSnapshot);
  const [pingingHealth, setPingingHealth] = useState(false);
  const pingInFlight = useRef(false);
  const lastPingAt = useRef(0);
  const [trialHosts, setTrialHosts] = useState<ReadonlySet<string>>(new Set());
  const trials = useRef(new Set<string>());
  // «Manga» unless Ajustes → Biblioteca says to start in Anime.
  const [view, setView] = useState<Screen>(homeScreen);
  const [mode, setModeState] = useState<ModeFilter>(() => getPreferences().libraryStartMode);
  const lastLibrary = useRef<MediaType>(view === 'anime' ? 'anime' : 'manga');
  const backStack = useRef<Screen[]>([]);
  /** Tabs visited since the home library, most recent last. Each appears once. */
  const tabTrail = useRef<Screen[]>([]);
  const healthProbeMinutes = usePreference('healthProbeMinutes');
  const reducedMotion = usePreference('reducedMotion');
  const [detail, setDetail] = useState<DetailTarget | null>(null);
  const [reader, setReader] = useState<PlaybackSession | null>(null);
  const [player, setPlayer] = useState<PlaybackSession | null>(null);
  const [browseIntent, setBrowseIntent] = useState<BrowseIntent | null>(null);
  const [browseKey, setBrowseKey] = useState(0);
  const [studioTarget, setStudioTarget] = useState<string | null>(null);
  const [settingsIntent, setSettingsIntent] = useState<SettingsIntent | null>(null);
  const [updateInfo, setUpdateInfo] = useState<UpdateInfo | null>(null);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const updateCheckInFlight = useRef(false);
  const autoCheckUpdates = usePreference('autoCheckUpdates');
  const narrowViewport = useNarrowViewport();
  const [dataVersion, setDataVersion] = useState(0);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const toastId = useRef(0);

  const toast = useCallback((message: string, tone: Toast['tone'] = 'info') => {
    if (tone === 'error') log.breadcrumb('toast', message);
    const id = ++toastId.current;
    setToasts((t) => [...t.slice(-3), { id, tone, message }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === 'error' ? 6000 : 3500);
  }, []);
  // Said once: links to trackers, bookmarks or sync state would otherwise vanish without a word.
  useEffect(() => {
    let told = false;
    const tell = () => {
      if (told) return;
      told = true;
      toast('No queda espacio para los datos de la app. Los últimos cambios pueden perderse al cerrarla', 'error');
    };
    if (failingStorageKeys().length) tell();
    return onStorageFailure(tell);
  }, [toast]);
  const dismissToast = useCallback((id: number) => setToasts((t) => t.filter((x) => x.id !== id)), []);

  const refreshExtensions = useCallback(
    async (hardReload = false) => {
      setExtensionsLoading(true);
      setExtensionsError(null);
      try {
        const list = hardReload ? await api().reloadExtensions() : await api().listExtensions();
        setExtensions(list);
      } catch (err) {
        setExtensionsError(errorMessage(err));
      } finally {
        setExtensionsLoading(false);
      }
    },
    [],
  );

  // Before paint, so the first requests of a screen already know which host they depend on.
  useLayoutEffect(() => sourceHealth.setSources(extensions), [extensions]);
  const enabledIds = useRef<string[]>([]);
  enabledIds.current = extensions.filter((e) => e.enabled !== false && /^https?:/i.test(e.baseUrl)).map((e) => e.id);

  const checkHealth = useCallback(
    async (manual: boolean) => {
      const say = (message: string, tone?: Toast['tone']) => manual && toast(message, tone);
      if (pingInFlight.current) return;
      if (isDeviceOffline()) {
        say('Sin conexión a internet. Se mantiene el último estado conocido de cada fuente.');
        return;
      }
      const ids = enabledIds.current;
      if (ids.length === 0) {
        say('No hay fuentes activas que comprobar');
        return;
      }
      if (Date.now() - lastPingAt.current < MANUAL_PING_GAP_MS || sourceHealth.probePlan(ids).due.length === 0) {
        say(`Sin comprobar de nuevo, para no saturar las fuentes. Último estado: ${summarizeHealth(ids)}`);
        return;
      }
      pingInFlight.current = true;
      lastPingAt.current = Date.now();
      setPingingHealth(true);
      try {
        const reached = sourceHealth.mergeProbe(await api().pingExtensions());
        await syncCooldowns();
        say(reached ? `Fuentes: ${summarizeHealth(ids)}` : 'Ninguna fuente respondió: parece un problema de tu conexión. Se mantiene el último estado conocido.');
      } catch (err) {
        say(`No se pudo comprobar el estado: ${errorMessage(err)}`, 'error');
      } finally {
        pingInFlight.current = false;
        setPingingHealth(false);
      }
    },
    [toast],
  );
  const pingAllExtensions = useCallback(() => checkHealth(true), [checkHealth]);

  const retryPausedSource = useCallback(
    async (sourceId: string, attempt: () => Promise<unknown> = () => api().getPopular(sourceId, 1)) => {
      const host = sourceHealth.cooldownForSource(sourceId)?.host;
      if (host && trials.current.has(host)) return;
      if (isDeviceOffline()) {
        toast('Sin conexión a internet');
        return;
      }
      const mark = (on: boolean) => {
        if (!host) return;
        if (on) trials.current.add(host);
        else trials.current.delete(host);
        setTrialHosts(new Set(trials.current));
      };
      const name = sourceHealth.nameOf(sourceId) ?? 'La fuente';
      mark(true);
      try {
        if (host) await api().clearHostCooldown(host, 'trial');
        // Its result reaches `sourceHealth` like that of any other request.
        await attempt().catch(() => undefined);
        await syncCooldowns();
        const { status, protectedBySite } = sourceHealth.health(sourceId);
        if (status === 'online') toast(`${name} vuelve a responder`, 'success');
        else if (protectedBySite) toast(`${name} sigue protegida por su web`);
        else if (status === 'cooldown') toast(`${name} sigue sin aceptar peticiones. La pausa continúa.`);
        else toast(`${name} todavía no responde bien. Inténtalo más tarde.`);
      } catch (err) {
        toast(`No se pudo reintentar: ${errorMessage(err)}`, 'error');
      } finally {
        mark(false);
      }
    },
    [toast],
  );

  useEffect(() => {
    api().getAppInfo().then(setAppInfo).catch((e) => toast(`No se pudo leer la info de la app: ${errorMessage(e)}`, 'error'));
    api().getSettings().then(setSettings).catch((e) => toast(`No se pudieron cargar los ajustes: ${errorMessage(e)}`, 'error'));
    void refreshExtensions();
  }, [refreshExtensions, toast]);

  // Passive health: the core announces what it sees of each host while the app is used normally.
  useEffect(() => {
    const onHostHealth = (e: Event) => sourceHealth.applyEvent((e as CustomEvent<HostHealthEvent | undefined>).detail);
    const onVisible = () => {
      if (document.visibilityState === 'visible') sourceHealth.refresh(); // timers stop while the device sleeps
    };
    window.addEventListener('kaniyomi:host-health', onHostHealth);
    document.addEventListener('visibilitychange', onVisible);
    void syncCooldowns();
    return () => {
      window.removeEventListener('kaniyomi:host-health', onHostHealth);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  // Optional automatic check (Ajustes → Explorar). Off by default: 0 = solo manual.
  useEffect(() => {
    if (!healthProbeMinutes) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible' && !isDeviceOffline()) void checkHealth(false);
    }, healthProbeMinutes * 60_000);
    return () => window.clearInterval(timer);
  }, [healthProbeMinutes, checkHealth]);

  // Reduced motion (Ajustes → Apariencia) toggles a root class consumed by index.css.
  useEffect(() => {
    document.documentElement.classList.toggle('k-reduced-motion', reducedMotion);
  }, [reducedMotion]);

  // Tracker auto-sync: every completed chapter/episode is pushed to bound AniList / MAL entries.
  useEffect(
    () =>
      onProgressSaved((entry) => {
        void handleProgressSaved(entry).then((results) => {
          for (const r of results) {
            const name = PROVIDER_LABEL[r.binding.provider];
            if (r.outcome === 'updated' && r.item) {
              const total = r.item.totalCount ? `/${r.item.totalCount}` : '';
              toast(`${name}: «${entry.mediaTitle}» → ${r.item.progress}${total}`, 'success');
            } else if (r.outcome === 'error') {
              toast(trackerErrorMessage(r.error ?? r.reason, r.binding.provider), 'error');
            }
          }
        });
      }),
    [toast],
  );

  const updateSettings = useCallback(
    async (patch: Partial<AppSettings>) => {
      setSettings((s) => (s ? { ...s, ...patch } : s));
      try {
        const next = await api().updateSettings(patch);
        setSettings(next);
      } catch (err) {
        toast(`No se guardaron los ajustes: ${errorMessage(err)}`, 'error');
      }
    },
    [toast],
  );

  // The bridges of a sync server (`<server>/suwayomi` and `<server>/aniyomi`) only answer to a
  // logged-in account, so the backend needs the session token — and must lose it on logout or when
  // the URL stops being that server's bridge. Any other Suwayomi gets the token the user typed for it.
  const social = useSocial();
  const suwayomiUrl = settings?.suwayomiUrl;
  const storedSuwayomiToken = settings?.suwayomiToken;
  const animeBridgeUrl = settings?.animeBridgeUrl;
  const storedAnimeBridgeToken = settings?.animeBridgeToken;
  useEffect(() => {
    if (suwayomiUrl === undefined) return;
    const suwayomiToken = suwayomiTokenFor(suwayomiUrl, social.session) || customSuwayomiToken(suwayomiUrl);
    const animeBridgeToken = animeBridgeTokenFor(animeBridgeUrl, social.session);
    if ((storedSuwayomiToken ?? '') === suwayomiToken && (storedAnimeBridgeToken ?? '') === animeBridgeToken) return;
    let cancelled = false;
    api()
      .updateSettings({ suwayomiToken, animeBridgeToken })
      .then((next) => {
        if (cancelled) return;
        setSettings(next);
        void refreshExtensions(true);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [suwayomiUrl, storedSuwayomiToken, animeBridgeUrl, storedAnimeBridgeToken, social.session, refreshExtensions]);

  const extMap = useMemo(() => new Map(extensions.map((e) => [e.id, e])), [extensions]);
  const extensionById = useCallback((id: string) => extMap.get(id), [extMap]);

  const proxyBaseUrl = appInfo?.proxyBaseUrl ?? '';
  const apkImageToken = appInfo?.apkImageToken;
  const imageUrl = useCallback(
    (url: string | undefined, headers?: Record<string, string>, sourceId?: string) => {
      if (!url) return '';
      // Saved entries that reach us without headers (sync server, shares, old rows) may carry
      // `undefined` or an empty object: both fall back to a Referer derived from the source.
      const ext = sourceId ? extMap.get(sourceId) : undefined;
      const h = headers && Object.keys(headers).length > 0
        ? headers
        : ext?.baseUrl ? { Referer: `${ext.baseUrl.replace(/\/+$/, '')}/` } : undefined;
      // Only an APK on this device can load its own covers. Those of a bridge go through `/image`.
      if (proxyBaseUrl && apkImageToken && sourceId && ext?.sourceOrigin === 'apk' && ext.enabled !== false) {
        return buildApkCoverUrl(proxyBaseUrl, apkImageToken, sourceId, url, h);
      }
      return buildProxyImageUrl(proxyBaseUrl, url, h);
    },
    [proxyBaseUrl, extMap, apkImageToken],
  );
  const streamUrl = useCallback(
    (url: string, headers?: Record<string, string>) => buildProxyStreamUrl(proxyBaseUrl, url, headers),
    [proxyBaseUrl],
  );

  const isMobile = appInfo?.platform?.toLowerCase() === 'android' || narrowViewport;

  const enter = useCallback((next: Screen) => {
    setDetail(null);
    if (next === 'anime' || next === 'manga') {
      lastLibrary.current = next;
      setModeState(next);
    }
    setView(next);
  }, []);

  /** Every change of screen goes through here: closes the detail and keeps the way back. */
  const show = useCallback(
    (next: Screen) => {
      setDetail(null);
      if (next === view) return;
      if (isSubScreen(next, isMobile)) {
        // Reopening a screen that is already on the way back returns to it instead of looping.
        const at = backStack.current.indexOf(next);
        backStack.current = at >= 0 ? backStack.current.slice(0, at) : [...backStack.current, view];
      } else {
        const from = backStack.current[0] ?? view; // the tab under any sub-screen
        tabTrail.current = next === homeScreen() ? [] : [...tabTrail.current.filter((t) => t !== next && t !== from), ...(from === next ? [] : [from])];
        backStack.current = [];
      }
      enter(next);
    },
    [view, isMobile, enter],
  );

  const navigate = useCallback(
    (v: ViewKey) => {
      if (v === 'library') show(lastLibrary.current);
      // The Extension Dev Studio is desktop-only.
      else show(isMobile && v === 'studio' ? 'more' : v);
    },
    [isMobile, show],
  );

  const goBack = useCallback(() => enter(backStack.current.pop() ?? 'more'), [enter]);

  const goBackTab = useCallback(() => {
    const home = homeScreen();
    if (view === home) return false;
    const next = tabTrail.current.pop() ?? home;
    if (next === home) tabTrail.current = [];
    enter(next);
    return true;
  }, [view, enter]);

  /** In a library, choosing the other type also switches to the other library. */
  const setMode = useCallback(
    (next: ModeFilter) => {
      setModeState(next);
      if (next !== 'all' && (view === 'anime' || view === 'manga')) show(next);
    },
    [view, show],
  );

  // Crossing the breakpoint (resize / rotation) must never strand the user on a hidden view.
  useEffect(() => {
    if (isMobile && view === 'studio') setView('more');
  }, [isMobile, view]);

  const openSettings = useCallback(
    (category: SettingsCategoryKey = 'main') => {
      setSettingsIntent({ category, nonce: Date.now() });
      show('settings');
    },
    [show],
  );

  const openSyncSettings = useCallback(() => openSettings('sync'), [openSettings]);
  const openUpdates = useCallback(() => show('updates'), [show]);

  /* ───── Auto-updater ───── */
  const checkForUpdatesNow = useCallback(
    async (manual = false) => {
      if (updateCheckInFlight.current) return;
      updateCheckInFlight.current = true;
      setCheckingUpdates(true);
      try {
        const info = await api().checkForUpdates();
        setUpdateInfo(info);
        if (info.error && !info.available) {
          if (manual) toast(`No se pudo buscar actualizaciones: ${info.error}`, 'error');
          return;
        }
        if (info.available) {
          // Startup checks respect «Omitir esta versión»; a manual check always shows the dialog.
          if (manual || info.latestVersion !== getSkippedUpdateVersion()) setUpdateModalOpen(true);
        } else if (manual) {
          toast(`Ya tienes la última versión (v${info.currentVersion || appInfo?.version || '?'})`, 'success');
        }
      } catch (err) {
        if (manual) toast(`Sin conexión con GitHub: ${errorMessage(err)}`, 'error');
      } finally {
        updateCheckInFlight.current = false;
        setCheckingUpdates(false);
      }
    },
    [toast, appInfo?.version],
  );
  const openUpdateModal = useCallback(() => setUpdateModalOpen(true), []);
  const dismissUpdateModal = useCallback(() => setUpdateModalOpen(false), []);
  const skipUpdateVersion = useCallback(
    (version: string) => {
      writeRaw(SKIPPED_UPDATE_KEY, version);
      setUpdateModalOpen(false);
      toast(`No volveremos a avisarte de la v${version}`);
    },
    [toast],
  );

  // Silent startup check (~2.5s after launch) on the real app: Tauri injects the bridge on both
  // desktop and Android, so `isDesktop` covers both. The browser preview (mock API, which always
  // reports a fake update) never auto-opens the dialog — use «Buscar actualizaciones» there.
  const startupChecked = useRef(false);
  useEffect(() => {
    if (startupChecked.current || !autoCheckUpdates || !isDesktop) return;
    const timer = window.setTimeout(() => {
      startupChecked.current = true;
      void checkForUpdatesNow(false);
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [autoCheckUpdates, isDesktop, checkForUpdatesNow]);

  // Breadcrumbs: which screen, title or chapter was open when something failed.
  useEffect(() => log.breadcrumb('navigation', `Pantalla: ${view}`, { screen: view }), [view]);
  useEffect(() => {
    if (detail) log.breadcrumb('navigation', 'Ficha abierta', { 'source.id': detail.sourceId, 'media.title': detail.seed?.title ?? '' });
  }, [detail]);
  useEffect(() => {
    const s = reader ?? player;
    if (s) log.breadcrumb('navigation', reader ? 'Lector abierto' : 'Reproductor abierto', { 'source.id': s.servedBy ?? s.media.sourceId, 'media.id': s.media.id });
  }, [reader, player]);

  const openDetail = useCallback((target: DetailTarget) => setDetail(target), []);
  const closeDetail = useCallback(() => setDetail(null), []);
  const bumpData = useCallback(() => setDataVersion((v) => v + 1), []);
  // The automatic sync also writes what other devices did.
  useEffect(() => onSyncApplied(bumpData), [bumpData]);
  const watching = Boolean(reader || player);
  useEffect(() => setSyncWatching(watching), [watching]);

  const openPlayback = useCallback(
    (media: MediaItem, items: ChapterOrEpisode[], index: number, startPosition?: number, servedBy?: string) => {
      const session: PlaybackSession = { media, items, index, startPosition, servedBy, nonce: Date.now() };
      if (media.type === 'manga') setReader(session);
      else setPlayer(session);
    },
    [],
  );

  const closePlayback = useCallback(() => {
    setReader(null);
    setPlayer(null);
    setDataVersion((v) => v + 1);
  }, []);

  const resumeProgress = useCallback(
    async (entry: ProgressEntry) => {
      const media: MediaItem = {
        id: entry.mediaId,
        sourceId: entry.sourceId,
        type: entry.type,
        url: entry.mediaUrl,
        title: entry.mediaTitle,
        thumbnailUrl: entry.thumbnailUrl,
        headers: entry.headers,
      };
      // Saved on another device with a source this one lacks: the detail finds an equivalent.
      if (extMap.size > 0 && !extMap.has(entry.sourceId)) {
        setDetail({ sourceId: entry.sourceId, url: entry.mediaUrl, seed: media });
        return;
      }
      try {
        const items = sortItemsAsc(await api().getChaptersOrEpisodes(entry.sourceId, entry.mediaUrl));
        let idx = items.findIndex((i) => i.url === entry.itemUrl);
        if (idx < 0) {
          setDetail({ sourceId: entry.sourceId, url: entry.mediaUrl, seed: media });
          return;
        }
        let start = entry.position;
        if (entry.completed) {
          if (idx < items.length - 1) {
            idx += 1;
            start = 0;
          } else {
            start = 0;
          }
        }
        openPlayback(media, items, idx, start);
      } catch (err) {
        toast(`No se pudo reanudar: ${errorMessage(err)}`, 'error');
        setDetail({ sourceId: entry.sourceId, url: entry.mediaUrl, seed: media });
      }
    },
    [openPlayback, toast, extMap],
  );

  const searchInBrowse = useCallback(
    (query: string) => {
      setBrowseIntent({ query, nonce: Date.now() });
      show('browse');
    },
    [show],
  );

  const openMigration = useCallback(
    (type: MediaType) => {
      try {
        localStorage.setItem('kaniyomi:browse.tab', JSON.stringify(`${type}-migrate`));
      } catch {
        /* storage blocked: Explorar opens on its default tab */
      }
      setBrowseIntent(null); // a remount would replay the last search
      setBrowseKey((k) => k + 1);
      show('browse');
    },
    [show],
  );

  const inspectExtension = useCallback(
    (id: string) => {
      if (isMobile) return; // no Extension Dev Studio on mobile
      setStudioTarget(id);
      show('studio');
    },
    [isMobile, show],
  );

  const value: AppContextValue = {
    isDesktop,
    isMobile,
    appInfo,
    settings,
    updateSettings,
    extensions,
    extensionsLoading,
    extensionsError,
    setExtensions,
    refreshExtensions,
    extensionById,
    extensionHealth,
    pingingHealth,
    pingAllExtensions,
    trialHosts,
    retryPausedSource,
    view,
    navigate,
    goBack,
    goBackTab,
    mode,
    setMode,
    detail,
    openDetail,
    closeDetail,
    reader,
    player,
    openPlayback,
    closePlayback,
    resumeProgress,
    browseIntent,
    searchInBrowse,
    openMigration,
    browseKey,
    studioTarget,
    inspectExtension,
    settingsIntent,
    openSettings,
    openSyncSettings,
    openUpdates,
    updateInfo,
    updateModalOpen,
    checkingUpdates,
    checkForUpdatesNow,
    openUpdateModal,
    dismissUpdateModal,
    skipUpdateVersion,
    dataVersion,
    bumpData,
    imageUrl,
    streamUrl,
    toasts,
    toast,
    dismissToast,
  };

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used inside <AppProvider>');
  return ctx;
}

/** Reader and player: keeps the screen on and controls fullscreen while mounted. */
export function useImmersive({ keepAwake, fullscreenOnOpen }: { keepAwake: boolean; fullscreenOnOpen: boolean }) {
  const [isFullscreen, setIsFullscreen] = useState(() => Boolean(document.fullscreenElement));

  useEffect(() => {
    if (!keepAwake || !('wakeLock' in navigator)) return;
    let lock: WakeLockSentinel | null = null;
    let released = false;
    const acquire = async () => {
      if (document.visibilityState !== 'visible') return; // the system drops the lock when hidden
      try {
        const next = await navigator.wakeLock.request('screen');
        if (released) void next.release();
        else lock = next;
      } catch {
        /* battery saver or unsupported */
      }
    };
    void acquire();
    document.addEventListener('visibilitychange', acquire);
    return () => {
      released = true;
      document.removeEventListener('visibilitychange', acquire);
      void lock?.release();
    };
  }, [keepAwake]);

  useEffect(() => {
    const onChange = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  // The whole document, not the overlay: sheets, dialogs and toasts are siblings of it.
  const enter = useCallback(() => document.documentElement.requestFullscreen?.().catch(() => undefined), []);
  const exitFullscreen = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
  }, []);
  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) exitFullscreen();
    else void enter();
  }, [enter, exitFullscreen]);

  useEffect(() => {
    if (fullscreenOnOpen) void enter();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return { isFullscreen, toggleFullscreen, exitFullscreen };
}
