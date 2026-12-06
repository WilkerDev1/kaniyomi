import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type {
  AppSettings,
  ChapterOrEpisode,
  ExtensionHealth,
  ExtensionMeta,
  KaniyomiApi,
  MediaItem,
  ProgressEntry,
  UpdateInfo,
} from '@shared/types';
import { api, errorMessage, hasDesktopBridge, onProgressSaved } from '@/lib/api';
import { handleProgressSaved, PROVIDER_LABEL, trackerErrorMessage } from '@/lib/trackerStore';
import { buildProxyImageUrl, buildProxyStreamUrl } from '@/lib/proxy';
import { sortItemsAsc } from '@/lib/format';
import { getPreferences, usePreference } from '@/lib/preferences';
import { suwayomiTokenFor, useSocial } from '@/lib/socialClient';

export type ViewKey = 'library' | 'browse' | 'extensions' | 'studio' | 'history' | 'social' | 'settings' | 'more';
/** Ajustes categories that other screens can deep-link into (Mobile «Más», trackers bar…). */
export type SettingsCategoryKey =
  | 'profile'
  | 'appearance'
  | 'library'
  | 'reader'
  | 'player'
  | 'browse'
  | 'trackers'
  | 'backup'
  | 'advanced';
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
const MOBILE_QUERY = '(max-width: 767px)';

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
  /** Android, or any viewport narrower than 768px → Mihon / Aniyomi-style mobile shell. */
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
  extensionHealth: Record<string, ExtensionHealth>;
  pingingHealth: boolean;
  pingAllExtensions: () => Promise<void>;

  view: ViewKey;
  navigate: (view: ViewKey) => void;
  mode: ModeFilter;
  setMode: (mode: ModeFilter) => void;

  detail: DetailTarget | null;
  openDetail: (target: DetailTarget) => void;
  closeDetail: () => void;

  reader: PlaybackSession | null;
  player: PlaybackSession | null;
  openPlayback: (media: MediaItem, items: ChapterOrEpisode[], index: number, startPosition?: number) => void;
  closePlayback: () => void;
  resumeProgress: (entry: ProgressEntry) => Promise<void>;

  browseIntent: BrowseIntent | null;
  searchInBrowse: (query: string) => void;
  studioTarget: string | null;
  inspectExtension: (id: string) => void;
  settingsIntent: SettingsIntent | null;
  openSettings: (category?: SettingsCategoryKey) => void;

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

export function AppProvider({ children }: { children: ReactNode }) {
  const isDesktop = hasDesktopBridge();
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [settings, setSettings] = useState<AppSettings | null>(null);
  const [extensions, setExtensions] = useState<ExtensionMeta[]>([]);
  const [extensionsLoading, setExtensionsLoading] = useState(true);
  const [extensionsError, setExtensionsError] = useState<string | null>(null);
  const [extensionHealth, setExtensionHealth] = useState<Record<string, ExtensionHealth>>({});
  const [pingingHealth, setPingingHealth] = useState(false);
  const pingInFlight = useRef(false);
  const [view, setView] = useState<ViewKey>('library');
  const [mode, setMode] = useState<ModeFilter>(() => getPreferences().libraryStartMode);
  const pingInterval = usePreference('pingInterval');
  const reducedMotion = usePreference('reducedMotion');
  const [detail, setDetail] = useState<DetailTarget | null>(null);
  const [reader, setReader] = useState<PlaybackSession | null>(null);
  const [player, setPlayer] = useState<PlaybackSession | null>(null);
  const [browseIntent, setBrowseIntent] = useState<BrowseIntent | null>(null);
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
    const id = ++toastId.current;
    setToasts((t) => [...t.slice(-3), { id, tone, message }]);
    window.setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), tone === 'error' ? 6000 : 3500);
  }, []);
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

  const pingAllExtensions = useCallback(async () => {
    if (pingInFlight.current) return;
    pingInFlight.current = true;
    setPingingHealth(true);
    try {
      const list = await api().pingExtensions();
      const map: Record<string, ExtensionHealth> = {};
      for (const h of list) map[h.id] = h;
      setExtensionHealth(map);
    } catch {
      /* non-fatal background health check */
    } finally {
      pingInFlight.current = false;
      setPingingHealth(false);
    }
  }, []);

  useEffect(() => {
    api().getAppInfo().then(setAppInfo).catch((e) => toast(`No se pudo leer la info de la app: ${errorMessage(e)}`, 'error'));
    api().getSettings().then(setSettings).catch((e) => toast(`No se pudieron cargar los ajustes: ${errorMessage(e)}`, 'error'));
    void refreshExtensions().then(() => pingAllExtensions());
  }, [refreshExtensions, pingAllExtensions, toast]);

  // Automatic extension health ping (Ajustes → Explorar y Extensiones). 0 = solo manual.
  useEffect(() => {
    if (!pingInterval) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void pingAllExtensions();
    }, pingInterval * 1000);
    return () => window.clearInterval(timer);
  }, [pingInterval, pingAllExtensions]);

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

  // The Suwayomi bridge of a sync server (`<server>/suwayomi`) only answers to a logged-in
  // account, so the backend needs the session token — and must lose it on logout or when the
  // URL stops being that server's bridge.
  const social = useSocial();
  const suwayomiUrl = settings?.suwayomiUrl;
  const storedSuwayomiToken = settings?.suwayomiToken;
  useEffect(() => {
    if (suwayomiUrl === undefined) return;
    const wanted = suwayomiTokenFor(suwayomiUrl, social.session);
    if ((storedSuwayomiToken ?? '') === wanted) return;
    let cancelled = false;
    api()
      .updateSettings({ suwayomiToken: wanted })
      .then((next) => {
        if (cancelled) return;
        setSettings(next);
        void refreshExtensions(true);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [suwayomiUrl, storedSuwayomiToken, social.session, refreshExtensions]);

  const extMap = useMemo(() => new Map(extensions.map((e) => [e.id, e])), [extensions]);
  const extensionById = useCallback((id: string) => extMap.get(id), [extMap]);

  const proxyBaseUrl = appInfo?.proxyBaseUrl ?? '';
  const imageUrl = useCallback(
    (url: string | undefined, headers?: Record<string, string>, sourceId?: string) => {
      if (!url) return '';
      // Saved entries that reach us without headers (sync server, shares, old rows) may carry
      // `undefined` or an empty object: both fall back to a Referer derived from the source.
      let h = headers && Object.keys(headers).length > 0 ? headers : undefined;
      if (!h && sourceId) {
        const ext = extMap.get(sourceId);
        if (ext?.baseUrl) h = { Referer: `${ext.baseUrl.replace(/\/+$/, '')}/` };
      }
      return buildProxyImageUrl(proxyBaseUrl, url, h);
    },
    [proxyBaseUrl, extMap],
  );
  const streamUrl = useCallback(
    (url: string, headers?: Record<string, string>) => buildProxyStreamUrl(proxyBaseUrl, url, headers),
    [proxyBaseUrl],
  );

  const isMobile = appInfo?.platform?.toLowerCase() === 'android' || narrowViewport;

  const navigate = useCallback(
    (v: ViewKey) => {
      setDetail(null);
      // The Extension Dev Studio is desktop-only; «Más» only exists in the mobile shell.
      if (isMobile && v === 'studio') v = 'library';
      if (!isMobile && v === 'more') v = 'settings';
      setView(v);
    },
    [isMobile],
  );

  // Crossing the breakpoint (resize / rotation) must never strand the user on a hidden view.
  useEffect(() => {
    if (isMobile && view === 'studio') setView('library');
    else if (!isMobile && view === 'more') setView('library');
  }, [isMobile, view]);

  const openSettings = useCallback((category?: SettingsCategoryKey) => {
    if (category) setSettingsIntent({ category, nonce: Date.now() });
    setDetail(null);
    setView('settings');
  }, []);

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
          toast(`Ya tienes la última versión (v${info.currentVersion || appInfo?.version || '0.1.0'})`, 'success');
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
      try {
        localStorage.setItem(SKIPPED_UPDATE_KEY, version);
      } catch {
        /* storage blocked */
      }
      setUpdateModalOpen(false);
      toast(`No volveremos a avisarte de la v${version}`);
    },
    [toast],
  );

  // Silent startup check (~2.5s after launch) on the real app: Tauri injects the bridge on both
  // desktop and Android, so `isDesktop` covers both. The browser preview (mock API, which always
  // reports a fake v0.2.0) never auto-opens the dialog — use «Buscar actualizaciones» there.
  const startupChecked = useRef(false);
  useEffect(() => {
    if (startupChecked.current || !autoCheckUpdates || !isDesktop) return;
    const timer = window.setTimeout(() => {
      startupChecked.current = true;
      void checkForUpdatesNow(false);
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [autoCheckUpdates, isDesktop, checkForUpdatesNow]);

  const openDetail = useCallback((target: DetailTarget) => setDetail(target), []);
  const closeDetail = useCallback(() => setDetail(null), []);
  const bumpData = useCallback(() => setDataVersion((v) => v + 1), []);

  const openPlayback = useCallback(
    (media: MediaItem, items: ChapterOrEpisode[], index: number, startPosition?: number) => {
      const session: PlaybackSession = { media, items, index, startPosition, nonce: Date.now() };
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
    [openPlayback, toast],
  );

  const searchInBrowse = useCallback((query: string) => {
    setBrowseIntent({ query, nonce: Date.now() });
    setDetail(null);
    setView('browse');
  }, []);

  const inspectExtension = useCallback(
    (id: string) => {
      if (isMobile) return; // no Extension Dev Studio on mobile
      setStudioTarget(id);
      setDetail(null);
      setView('studio');
    },
    [isMobile],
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
    view,
    navigate,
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
    studioTarget,
    inspectExtension,
    settingsIntent,
    openSettings,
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
