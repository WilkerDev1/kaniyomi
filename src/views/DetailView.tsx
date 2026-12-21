/** Ficha de una obra (Aniyomi's entry screen) for manga and anime. */
import { memo, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  ArrowLeft,
  ArrowLeftRight,
  Ban,
  Bookmark,
  Brush,
  Check,
  CheckCheck,
  ChevronDown,
  Clock,
  Download,
  EllipsisVertical,
  Eye,
  EyeOff,
  Globe,
  Heart,
  ListFilter,
  Pause,
  Play,
  RefreshCw,
  RotateCw,
  ScrollText,
  Search,
  Share2,
  TriangleAlert,
  UserRound,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { ChapterOrEpisode, DownloadTask, ExtensionMeta, LibraryEntry, MediaItem, MediaStatus, MediaType, ProgressEntry } from '@shared/types';
import { useApp, type DetailTarget } from '@/context/AppContext';
import { api, errorMessage, sourceContext } from '@/lib/api';
import { missingAdvice, resolveSavedSource } from '@/lib/backupSource';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { toggleChapterBookmark, useBookmarks } from '@/lib/bookmarks';
import { useAsync, useStoredState } from '@/lib/hooks';
import { cn } from '@/lib/cn';
import { log, type LogContext } from '@/lib/diagnostics';
import { formatNumber, itemNoun, itemShort, normalizeTs, sortItemsAsc, statusLabel } from '@/lib/format';
import { HIDDEN_NSFW_HINT, formatPreferredDate, getPreferences, usePreferences, type ChapterSwipeAction } from '@/lib/preferences';
import { useSocial } from '@/lib/socialClient';
import { fold, matchesFolded } from '@/lib/text';
import { problemText, titleProblem, type ProblemText } from '@/lib/titleProblem';
import { normalizeTitle, type MissingExtensionIntervention } from '@/lib/syncResolver';
import { useTrackers } from '@/lib/trackerStore';
import { Cover } from '@/components/Cover';
import { requestSyncIntervention } from '@/components/SyncInterventionModal';
import { TrackerBar } from '@/components/TrackerBar';
import { RecommendModal } from '@/components/social/RecommendModal';
import { CooldownCard, HealthPill, M3Button as BrowseButton, M3Dialog, knownSourceName, loadRepoEntries } from './ExtensionsView';
import { MigrateDialog } from './migration/MigrateDialog';
import { useSourceLabel } from './migration/common';
import { countChapters, findDuplicates, loadBackupSourceNames, subjectFromEntry } from '@/lib/migration';
import { sourceContextFor } from './settings/sync';
import {
  BarButton,
  CategoryPicker,
  DownloadButton,
  ExtendedFab,
  M3Button,
  M3_VARS,
  Menu,
  Sheet,
  SheetHeading,
  Snackbar,
  SortRow,
  TriStateRow,
  anchorBelow,
  categoryName,
  categoryValue,
  downloadKey,
  loadCategories,
  matchesTri,
  progressText,
  recordItems,
  toggleDownload,
  useDownloadedOnly,
  useDownloads,
  useLongPress,
  useStable,
  type MenuAnchor,
  type MenuItem,
  type TriState,
} from './UpdatesView';

export interface DetailViewProps {
  target: DetailTarget;
  /** Defaults to the live «Solo descargados» switch of Más. */
  downloadedOnly?: boolean;
  /** Falls back to searching the title in Explorar. */
  /** «Migrar»: `entry` is its library row, if it has one. */
  onMigrate?: (media: MediaItem, entry: LibraryEntry | null) => void;
  /** Falls back to Ajustes → Biblioteca. */
  onManageCategories?: (type: MediaType) => void;
}

interface ItemFilters {
  unread: TriState;
  downloaded: TriState;
  bookmarked: TriState;
}
const NO_FILTERS: ItemFilters = { unread: 0, downloaded: 0, bookmarked: 0 };

const STATUS_ICON: Record<MediaStatus, LucideIcon> = {
  ONGOING: Clock,
  COMPLETED: CheckCheck,
  LICENSED: ScrollText,
  HIATUS: Pause,
  CANCELLED: X,
  UNKNOWN: Ban,
};

/* ───────────── Titles saved with a source of another device ───────────── */

type SourceLookup =
  | { status: 'mapped'; sourceId: string; url: string }
  /** There is an equivalent source, but it does not list this title. */
  | { status: 'unmatched'; sourceName: string }
  /** The bridge (Suwayomi or Anime Bridge) is down: its sources are unknown, not missing. */
  | { status: 'deferred'; bridge: string }
  /** Only the bridge can open it, and it needs a session. */
  | { status: 'login'; bridge: string }
  | { status: 'missing'; intervention: MissingExtensionIntervention };

/** URLs found by title, so reopening a title does not search again. */
const foundUrls = new Map<string, string>();

/** `findEquivalent`, with what it could not solve in the diagnostic log. */
async function lookUpSource(target: DetailTarget, extensions: readonly ExtensionMeta[]): Promise<SourceLookup> {
  const context: LogContext = { ...sourceContext(target.sourceId), 'media.id': `${target.sourceId}::${target.url}`, 'media.title': target.seed?.title, step: 'find-equivalent' };
  try {
    const found = await findEquivalent(target, extensions);
    if (found.status === 'missing') {
      const { extensionName, pkg, hint } = found.intervention;
      log.warn('source', 'source.equivalent_missing', 'Falta la fuente de un título y no hay otra que la sustituya', { ...context, 'extension.name': extensionName, 'extension.pkg': pkg, outcome: found.status, reason: hint });
    } else if (found.status !== 'mapped') {
      const reason = found.status === 'unmatched' ? `${found.sourceName} no tiene el título` : found.status === 'login' ? `${found.bridge} necesita iniciar sesión` : `${found.bridge} no responde`;
      log.warn('source', 'source.equivalent_unavailable', 'La fuente equivalente de un título no sirve ahora', { ...context, outcome: found.status, reason });
    }
    return found;
  } catch (err) {
    log.error('source', 'source.equivalent_failed', 'No se pudo buscar la fuente equivalente de un título', context, err);
    throw err;
  }
}

async function findEquivalent(target: DetailTarget, extensions: readonly ExtensionMeta[]): Promise<SourceLookup> {
  const title = target.seed?.title ?? '';
  const type = target.seed?.type ?? (/anime|aniyomi/.test(target.sourceId) ? 'anime' : 'manga');
  const saved = { sourceId: target.sourceId, url: target.url, title, type };
  const context = await sourceContextFor(extensions);
  let found = resolveSavedSource(saved, extensions, context);
  if (found.status === 'missing') found = resolveSavedSource(saved, extensions, { ...context, catalog: await loadRepoEntries(type).catch(() => []) });

  if (found.status === 'ready') return { status: 'mapped', sourceId: found.resolvedSourceId, url: target.url };
  const bridge = type === 'anime' ? 'Anime Bridge' : 'Suwayomi';
  if (found.status === 'deferred') return { status: found.login ? 'login' : 'deferred', bridge };
  // A PC cannot run the APK of a phone: the server may already have it, but it only says so with a session.
  const blocked = type === 'anime' ? context.animeBridgeEnabled && context.animeBridgeBlocked : context.suwayomiEnabled && context.suwayomiBlocked;
  if (found.status === 'missing' && blocked === 'login' && !context.isAndroid && target.sourceId.startsWith('apk-')) return { status: 'login', bridge };
  if (found.status === 'missing') {
    const { intervention } = found;
    if (!target.sourceId.startsWith('backup:')) return { status: 'missing', intervention };
    const restored = (await loadBackupSourceNames())[target.sourceId];
    const name = restored ?? knownSourceName(target.sourceId) ?? target.sourceId.replace(/^backup:/, '');
    return { status: 'missing', intervention: { ...intervention, title: name, extensionName: name, hint: missingAdvice(intervention, name) } };
  }

  const sourceId = found.resolvedSourceId;
  if (found.lookup === 'url') return { status: 'mapped', sourceId, url: target.url };
  const key = `${sourceId}|${target.sourceId}|${target.url}`;
  let url = foundUrls.get(key);
  if (!url && title) {
    const wanted = normalizeTitle(title);
    url = (await api().search(sourceId, title, 1)).items.find((m) => normalizeTitle(m.title) === wanted)?.url;
    if (url) foundUrls.set(key, url);
  }
  if (url) return { status: 'mapped', sourceId, url };
  return { status: 'unmatched', sourceName: extensions.find((e) => e.id === sourceId)?.name ?? sourceId };
}

/** Finished wins; otherwise the latest. */
const furthest = (a: ProgressEntry | undefined, b: ProgressEntry | undefined): ProgressEntry | undefined => {
  if (!a || !b) return a ?? b;
  if (a.completed !== b.completed) return a.completed ? a : b;
  return a.updatedAt >= b.updatedAt ? a : b;
};

export function DetailView({ target, downloadedOnly, onMigrate, onManageCategories }: DetailViewProps) {
  const {
    appInfo,
    bumpData,
    closeDetail,
    dataVersion,
    extensionById,
    extensionHealth,
    extensions,
    extensionsError,
    extensionsLoading,
    isMobile,
    navigate,
    openPlayback,
    openSettings,
    refreshExtensions,
    searchInBrowse,
    toast,
  } = useApp();
  const [prefs] = usePreferences();
  const { session } = useSocial();
  const trackers = useTrackers();

  const ext = extensionById(target.sourceId);
  // Synced, shared or restored titles may come from a source this device lacks.
  const lookup = useAsync(() => lookUpSource(target, extensions), [target, extensions], !ext && !extensionsError && extensions.length > 0);
  const mapped = !ext && lookup.data?.status === 'mapped' ? lookup.data : null;
  /** Who answers for this title. Library and progress keep the identity it was saved with. */
  const sourceId = mapped?.sourceId ?? target.sourceId;
  const sourceUrl = mapped?.url ?? target.url;
  const servingExt = ext ?? extensionById(sourceId);
  const canFetch = Boolean(ext || mapped || extensionsError);
  const missing = !canFetch && !extensionsLoading && (extensions.length === 0 || Boolean(lookup.data ?? lookup.error));

  const details = useAsync(async () => api().getDetails(sourceId, sourceUrl), [sourceId, sourceUrl], canFetch);
  /** Chapters already fetched by «Reintentar ahora», so the reload that shows them does not ask again. */
  const fetched = useRef<ChapterOrEpisode[] | null>(null);
  const chapters = useAsync(
    async () => {
      const ready = fetched.current;
      fetched.current = null;
      return ready ?? api().getChaptersOrEpisodes(sourceId, sourceUrl);
    },
    [sourceId, sourceUrl],
    canFetch,
  );
  const health = servingExt ? extensionHealth[servingExt.id] : undefined;
  const paused = health?.status === 'cooldown';
  /** The pause lets one request through: the chapters go first and the rest only if it worked. */
  const retryPaused = async () => {
    fetched.current = await api().getChaptersOrEpisodes(sourceId, sourceUrl);
    chapters.reload();
    if (details.error || !details.data) details.reload();
  };

  const media: MediaItem = useMemo(() => {
    const seed = target.seed ?? {};
    const got = details.data;
    return {
      type: ext?.type ?? seed.type ?? 'manga',
      ...seed,
      ...got,
      // Same id the library and progress rows use.
      id: seed.id ?? (mapped ? undefined : got?.id) ?? `${target.sourceId}::${target.url}`,
      sourceId: target.sourceId,
      url: target.url,
      title: (mapped && seed.title) || got?.title || seed.title || '',
      // These are saved with the progress: an equivalent source must not replace the original ones.
      ...(mapped && seed.thumbnailUrl
        ? { thumbnailUrl: seed.thumbnailUrl, headers: seed.headers }
        : { thumbnailUrl: got?.thumbnailUrl || seed.thumbnailUrl, headers: got?.headers ?? seed.headers }),
      author: got?.author || seed.author,
      status: got?.status && got.status !== 'UNKNOWN' ? got.status : seed.status,
    };
  }, [target, details.data, ext?.type, mapped]);
  const { id: mediaId, type } = media;

  const progress = useAsync(async () => api().getProgressForMedia(mediaId), [mediaId, dataVersion]);
  const library = useAsync(async () => (await api().getLibrary()).find((e) => e.mediaId === mediaId) ?? null, [mediaId, dataVersion]);
  const categories = useAsync(async () => loadCategories(type), [type]);
  const { tasks, byItem, resolving } = useDownloads(true);
  const entry = library.data ?? null;

  const [busy, setBusy] = useState(false);
  const [overlay, setOverlay] = useState<'filter' | 'category' | 'tracking' | 'share' | null>(null);
  const [menu, setMenu] = useState<MenuAnchor | null>(null);
  const [rowMenu, setRowMenu] = useState<{ chapter: ChapterOrEpisode; at: MenuAnchor } | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [query, setQuery] = useState<string | null>(null);

  useBackHandler(query !== null, BACK_PRIORITY.DETAIL, () => {
    setQuery(null);
    return true;
  });

  /* ───── «Fuente no encontrada»: the banner stays, this answers taps on a chapter ───── */
  const [missingNotice, setMissingNotice] = useState(0);
  useEffect(() => {
    if (!missingNotice) return;
    const timer = window.setTimeout(() => setMissingNotice(0), 7000);
    return () => window.clearTimeout(timer);
  }, [missingNotice]);
  const warnMissing = () => setMissingNotice((n) => n + 1);

  /* ───── chapters / episodes ───── */
  /** What this device already knows, for when the source is missing or down. */
  const savedItems = useMemo(() => {
    const out = new Map<string, ChapterOrEpisode>();
    const add = (url: string, name: string, number: number) => {
      if (!out.has(url)) out.set(url, { id: url, sourceId: target.sourceId, mediaUrl: target.url, url, name, number });
    };
    (progress.data ?? []).forEach((p) => add(p.itemUrl, p.itemName, p.itemNumber));
    (tasks ?? []).forEach((t) => {
      if (t.mediaId === mediaId && t.status === 'completed') add(t.itemUrl, t.itemName, Number(/(\d+(?:\.\d+)?)(?!.*\d)/.exec(t.itemName)?.[1] ?? -1));
    });
    return [...out.values()];
  }, [progress.data, tasks, mediaId, target.sourceId, target.url]);

  /** One reason for both failures; a pause and a missing source have their own notices. */
  const problem = missing || paused ? null : titleProblem([details.error, chapters.error]);
  const failed = missing || Boolean(chapters.error);
  /** Also when the source answers with an empty list, as some do for a title they no longer have. */
  const fromDevice = savedItems.length > 0 && !chapters.data?.length && (failed || Boolean(chapters.data));
  const ascending = useMemo(() => sortItemsAsc(fromDevice ? savedItems : (chapters.data ?? [])), [chapters.data, fromDevice, savedItems]);
  /** Without the repeated uploads of a chapter: the number the migration screens show. */
  const distinct = useMemo(() => countChapters(ascending), [ascending]);

  /**
   * Progress of each item, and every row behind it. The same chapter read from an equivalent source on
   * another device has a different URL, so rows that match no URL here are matched by number.
   */
  const { progressByUrl, rowsByUrl } = useMemo(() => {
    const rows = progress.data ?? [];
    const own = new Map(rows.map((p) => [p.itemUrl, p]));
    const urls = new Set(ascending.map((c) => c.url));
    const byNumber = new Map<number, ProgressEntry[]>();
    for (const p of rows) if (p.itemNumber >= 0 && !urls.has(p.itemUrl)) byNumber.set(p.itemNumber, [...(byNumber.get(p.itemNumber) ?? []), p]);
    const best = new Map<string, ProgressEntry>();
    const all = new Map<string, ProgressEntry[]>();
    for (const c of ascending) {
      const mine = own.get(c.url);
      const list = [...(mine ? [mine] : []), ...(byNumber.get(c.number) ?? [])];
      const top = list.reduce<ProgressEntry | undefined>(furthest, undefined);
      if (top) best.set(c.url, top);
      all.set(c.url, list);
    }
    return { progressByUrl: best, rowsByUrl: all };
  }, [progress.data, ascending]);

  useEffect(() => {
    // Novedades counts by URL: those of an equivalent source would never match.
    if (entry && chapters.data && sourceUrl === target.url) recordItems(entry, chapters.data);
  }, [entry, chapters.data, sourceUrl, target.url]);

  const bookmarks = useBookmarks()[mediaId];
  const bookmarked = useMemo(() => new Set(bookmarks ?? []), [bookmarks]);
  const onlyDownloaded = useDownloadedOnly(downloadedOnly);
  const [filters, setFilters] = useState<ItemFilters>(NO_FILTERS);
  const [sortDesc, setSortDesc] = useStoredState<boolean>('detail.sortDesc', true);
  const [sortBy, setSortBy] = useStoredState<'number' | 'date'>('detail.sortBy', 'number');
  const filtering = filters.unread !== 0 || filters.downloaded !== 0 || filters.bookmarked !== 0;

  const visible = useMemo(() => {
    const q = fold((query ?? '').trim());
    const list = ascending.filter((c) => {
      const downloaded = byItem.get(downloadKey(mediaId, c.url))?.status === 'completed';
      return (
        (!onlyDownloaded || downloaded) &&
        matchesTri(filters.downloaded, downloaded) &&
        matchesTri(filters.unread, !progressByUrl.get(c.url)?.completed) &&
        matchesTri(filters.bookmarked, bookmarked.has(c.url)) &&
        (matchesFolded(q, c.name) || formatNumber(c.number) === q)
      );
    });
    if (sortBy === 'date') list.sort((a, b) => normalizeTs(a.dateUpload ?? 0) - normalizeTs(b.dateUpload ?? 0));
    return sortDesc ? list.reverse() : list;
  }, [ascending, query, byItem, mediaId, onlyDownloaded, filters, progressByUrl, bookmarked, sortBy, sortDesc]);

  /** Where the FAB goes: the item left half way, else the next unread one. Null when all is done. */
  const next = useMemo(() => {
    const unread = (c: ChapterOrEpisode) => !progressByUrl.get(c.url)?.completed;
    const latest = [...(progress.data ?? [])].sort((a, b) => b.updatedAt - a.updatedAt)[0];
    const exact = latest ? ascending.findIndex((c) => c.url === latest.itemUrl) : -1;
    const at = exact < 0 && latest && latest.itemNumber >= 0 ? ascending.findIndex((c) => c.number === latest.itemNumber) : exact;
    if (at >= 0 && !latest.completed) return ascending[at];
    return (at >= 0 ? ascending.slice(at + 1).find(unread) : undefined) ?? ascending.find(unread) ?? null;
  }, [ascending, progress.data, progressByUrl]);
  const started = (progress.data ?? []).length > 0;

  /** Highest completed number: what the trackers should show. */
  const maxCompleted = useMemo(
    () => (progress.data ?? []).reduce((max, p) => (p.completed && Number.isFinite(p.itemNumber) ? Math.max(max, Math.floor(p.itemNumber)) : max), 0),
    [progress.data],
  );

  /* ───── actions ───── */
  /** An action of this screen that did not work: `op` says which, and the context which title. */
  const logAction = (op: string, err: unknown, context?: LogContext) =>
    log.error('ui', 'detail.action_failed', `No se completó una acción de la ficha (${op})`, { ...sourceContext(sourceId), op, 'media.id': mediaId, 'media.title': media.title, ...context }, err);
  const run = async (op: string, action: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    try {
      await action();
      bumpData();
      if (done) toast(done, 'success');
    } catch (err) {
      logAction(op, err);
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  const launch = useStable((chapter: ChapterOrEpisode) => {
    const task = byItem.get(downloadKey(mediaId, chapter.url));
    const offlineCopy = task?.status === 'completed' ? task : undefined;
    if (missing && !offlineCopy) {
      warnMissing();
      return;
    }
    const saved = progressByUrl.get(chapter.url);
    openPlayback(media, ascending, ascending.indexOf(chapter), saved && !saved.completed ? saved.position : 0, offlineCopy?.sourceId ?? sourceId);
  });

  const download = useStable((chapter: ChapterOrEpisode) => {
    if (missing) {
      warnMissing();
      return;
    }
    toggleDownload({ ...media, sourceId, url: sourceUrl }, chapter).catch((err) => {
      logAction('download', err, { 'item.url': chapter.url, 'item.name': chapter.name });
      toast(`No se pudo descargar: ${errorMessage(err)}`, 'error');
    });
  });

  const toggleBookmark = useStable((chapter: ChapterOrEpisode) => {
    if (!toggleChapterBookmark(mediaId, chapter.url)) toast('No se pudo guardar el marcador', 'error');
  });

  const toggleRead = useStable((chapter: ChapterOrEpisode) => {
    const saved = progressByUrl.get(chapter.url);
    void run('toggle-read', () =>
      saved?.completed
        ? Promise.all((rowsByUrl.get(chapter.url) ?? []).map((p) => api().deleteHistoryEntry(mediaId, p.itemUrl)))
        : api().saveProgress({
            mediaId,
            sourceId: media.sourceId,
            type,
            mediaTitle: media.title,
            mediaUrl: media.url,
            thumbnailUrl: media.thumbnailUrl,
            headers: media.headers,
            itemUrl: saved?.itemUrl ?? chapter.url,
            itemName: chapter.name,
            itemNumber: chapter.number,
            position: saved?.position ?? 0,
            total: saved?.total ?? 0,
            completed: true,
          }),
    );
  });

  const swipe = useStable((chapter: ChapterOrEpisode, action: ChapterSwipeAction) => {
    if (action === 'read') toggleRead(chapter);
    else if (action === 'bookmark') toggleBookmark(chapter);
    else if (action === 'download') download(chapter);
  });
  const openRowMenu = useStable((chapter: ChapterOrEpisode, at: MenuAnchor) => setRowMenu({ chapter, at }));

  const addToLibrary = (category: string) =>
    run(
      'add-to-library',
      () => api().addToLibrary(media, categoryValue(category)),
      `«${media.title}» añadido a ${categoryValue(category) === category ? category : 'tu biblioteca'}${ext?.nsfw && !prefs.showNsfw ? HIDDEN_NSFW_HINT : ''}`,
    );

  const addWithCategory = () => {
    if (categories.data?.length) setOverlay('category');
    else void addToLibrary(categoryName(getPreferences().defaultCategory));
  };

  /**
   * The same work already saved from other sources (Mihon's duplicate check), best match first:
   * offer to migrate one of them here. `chosen` is the one «Migrar aquí» takes.
   */
  const [duplicate, setDuplicate] = useState<{ entries: LibraryEntry[]; chosen: string; migrating: boolean } | null>(null);
  const sourceLabel = useSourceLabel();
  const findDuplicateEntries = async (): Promise<LibraryEntry[]> => {
    if (!ext || !media.title) return [];
    const saved = await api()
      .getLibrary()
      .catch((err: unknown) => {
        logAction('find-duplicates', err);
        return [];
      });
    return findDuplicates(saved, media.title, type, mediaId).map((d) => d.entry);
  };

  const toggleLibrary = () => {
    if (entry) void run('remove-from-library', () => api().removeFromLibrary(mediaId), `«${media.title}» quitado de la biblioteca`);
    else
      void findDuplicateEntries().then((found) => {
        if (found.length) setDuplicate({ entries: found, chosen: found[0].mediaId, migrating: false });
        else addWithCategory();
      });
  };
  const duplicateChosen = duplicate ? (duplicate.entries.find((e) => e.mediaId === duplicate.chosen) ?? duplicate.entries[0]) : null;

  const webUrl = useMemo(() => {
    try {
      return new URL(sourceUrl, servingExt?.baseUrl || undefined).toString();
    } catch {
      return null;
    }
  }, [sourceUrl, servingExt?.baseUrl]);

  const openWeb = () => {
    if (webUrl) api().openExternalUrl(webUrl).catch((err) => {
        logAction('open-web', err, { 'url.full': webUrl });
        toast(errorMessage(err), 'error');
      });
    else warnMissing();
  };

  const share = async () => {
    if (session) {
      setOverlay('share');
      return;
    }
    const text = webUrl ?? media.title;
    try {
      await navigator.clipboard.writeText(text);
      toast(webUrl ? 'Enlace copiado' : 'Título copiado', 'success');
    } catch (err) {
      logAction('copy-link', err);
      toast(`No se pudo copiar: ${text}`, 'error');
    }
  };

  const migrate = () => (onMigrate ? onMigrate(media, entry) : searchInBrowse(media.title));
  const retrySource = () => void refreshExtensions(true).then(lookup.reload);
  // With a session, it is of another server: signing in again does not help.
  const signIn = session
    ? { label: 'Abrir ajustes', onClick: () => openSettings('sync') }
    : { label: 'Iniciar sesión', onClick: () => navigate('social') };
  const solveMissing = () => {
    if (lookup.data?.status === 'missing') requestSyncIntervention({ ...lookup.data.intervention, mediaIds: [mediaId] });
    else migrate();
  };
  const manageCategories = () => (onManageCategories ? onManageCategories(type) : openSettings('library'));
  const reload = () => {
    details.reload();
    chapters.reload();
  };

  // What failed for lack of connection loads by itself when it is back.
  const waitsForNetwork = problem === 'offline' || problem === 'silent';
  const reloadOnline = useStable(reload);
  useEffect(() => {
    if (!waitsForNetwork) return;
    window.addEventListener('online', reloadOnline);
    return () => window.removeEventListener('online', reloadOnline);
  }, [waitsForNetwork, reloadOnline]);

  const overflowItems: MenuItem[] = [
    ...(canFetch ? [{ label: 'Actualizar', onClick: reload }] : []),
    ...(entry ? [{ label: 'Cambiar categoría', onClick: () => setOverlay('category') }] : []),
    { label: 'Migrar', onClick: migrate },
    { label: 'Compartir', onClick: () => void share() },
    { label: 'Abrir en navegador', onClick: openWeb },
  ];

  const trackingCount = trackers.bindings[mediaId]?.length ?? 0;
  const noun = itemNoun(type, true).toLowerCase();
  const loadingItems = !failed && !chapters.data;
  const status = media.status ?? 'UNKNOWN';
  const StatusIcon = STATUS_ICON[status];
  const showFab = Boolean(next) && !loadingItems;

  return (
    <div style={M3_VARS} className="relative h-full overflow-hidden bg-(--m-surface) font-sans text-(--m-on-surface)">
      {/* Top app bar, transparent over the backdrop */}
      <header
        className={cn(
          'absolute inset-x-0 top-0 z-20 flex h-16 items-center px-1 transition-colors duration-200',
          scrolled ? 'bg-(--m-container)' : 'bg-transparent',
        )}
      >
        <BarButton icon={ArrowLeft} label="Volver" onClick={closeDetail} />
        <span aria-hidden className={cn('min-w-0 flex-1 truncate px-2 text-[22px] transition-opacity duration-200', !scrolled && 'opacity-0')}>
          {media.title}
        </span>
        <BarButton icon={ListFilter} label={`Filtrar y ordenar ${noun}`} active={filtering} onClick={() => setOverlay('filter')} />
        <BarButton icon={EllipsisVertical} label="Más opciones" onClick={(e) => setMenu(anchorBelow(e))} />
      </header>

      <div className="k-scroll h-full overflow-y-auto" onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 120)}>
        <div className="relative">
          {/* Backdrop */}
          {media.thumbnailUrl && (
            <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-64 overflow-hidden md:h-80">
              <Cover
                url={media.thumbnailUrl}
                headers={media.headers}
                sourceId={media.sourceId}
                title={media.title}
                className="absolute -inset-2 bg-transparent! opacity-30 blur-[4px]"
              />
              <div className="absolute inset-0 bg-gradient-to-b from-transparent to-(--m-surface)" />
            </div>
          )}

          {/* pb-28 + safe area: the last row scrolls clear of the FAB. */}
          <div className="relative mx-auto max-w-[1100px] pb-[calc(var(--safe-bottom)+7rem)]">
            {/* Hero */}
            <div className="flex gap-4 px-4 pt-20 md:gap-6 md:px-6">
              <Cover
                url={media.thumbnailUrl}
                headers={media.headers}
                sourceId={media.sourceId}
                title={media.title || '…'}
                eager
                className="relative h-[156px] w-[104px] shrink-0 rounded-[4px] md:h-[216px] md:w-[144px] md:rounded-lg"
              />
              <div className="flex min-w-0 flex-1 flex-col justify-center gap-1 text-(--m-on-variant)">
                {media.title ? (
                  <h1 className="mb-0.5 font-sans text-[20px] leading-7 font-normal tracking-normal text-(--m-on-surface) md:text-[24px] md:leading-8">{media.title}</h1>
                ) : details.error ? (
                  <h1 className="font-sans text-[20px] font-normal text-(--m-on-surface)">Título desconocido</h1>
                ) : (
                  <span className="h-7 w-4/5 animate-pulse rounded bg-(--m-container)" />
                )}
                <p className="flex items-center gap-1.5 text-[14px] leading-5 font-medium">
                  <UserRound size={16} className="shrink-0" />
                  <span className="truncate">{media.author || 'Autor desconocido'}</span>
                </p>
                {media.artist && media.artist !== media.author && (
                  <p className="flex items-center gap-1.5 text-[14px] leading-5 font-medium">
                    <Brush size={16} className="shrink-0" />
                    <span className="truncate">{media.artist}</span>
                  </p>
                )}
                <p className="mt-0.5 flex min-w-0 items-center text-[14px] leading-5">
                  <StatusIcon size={16} className="mr-1.5 shrink-0" />
                  <span className="shrink-0">{status === 'UNKNOWN' ? 'Desconocido' : statusLabel(status, type)}</span>
                  <span className="mx-1.5 shrink-0">•</span>
                  {missing && <TriangleAlert size={16} className="mr-1 shrink-0 text-(--m-error)" aria-label="Fuente no instalada" />}
                  <span className="truncate" title={servingExt?.name ?? target.sourceId}>
                    {servingExt?.name ?? (lookup.data?.status === 'missing' ? lookup.data.intervention.extensionName : target.sourceId.replace(/^backup:/, ''))}
                  </span>
                </p>
                {health && (
                  <p className="flex">
                    {/* Without a connection, what was known of the source is not what is happening now. */}
                    <HealthPill health={problem === 'offline' ? { ...health, status: 'offline' } : health} />
                  </p>
                )}
              </div>
            </div>

            {/* Action row */}
            <div className="mx-auto grid max-w-[520px] grid-cols-4 px-2 pt-3">
              <HeroAction
                icon={Heart}
                filled={Boolean(entry)}
                active={Boolean(entry)}
                label={entry ? 'En biblioteca' : 'Añadir'}
                disabled={busy || !media.title || library.data === undefined}
                onClick={toggleLibrary}
              />
              <HeroAction icon={Globe} label="WebView" disabled={!appInfo} onClick={openWeb} />
              <HeroAction
                icon={trackingCount ? Check : RefreshCw}
                active={trackingCount > 0}
                label={trackingCount ? `${trackingCount} ${trackingCount === 1 ? 'servicio' : 'servicios'}` : 'Seguimiento'}
                disabled={!media.title}
                onClick={() => setOverlay('tracking')}
              />
              <HeroAction icon={Share2} label="Compartir" disabled={!media.title} onClick={() => void share()} />
            </div>

            {missing && <SourceBanner lookup={lookup.data} error={lookup.error} type={type} busy={lookup.loading} signIn={signIn} onSolve={solveMissing} onMigrate={migrate} onRetry={retrySource} />}

            {problem && (
              <ProblemBanner
                {...problemText(problem, { source: servingExt?.name ?? 'La fuente', noun, saved: fromDevice })}
                busy={details.loading || chapters.loading}
                onRetry={reload}
                onMigrate={migrate}
              />
            )}

            {servingExt && <CooldownCard source={servingExt} onRetry={retryPaused} className="mx-4 mt-4 md:mx-6" />}

            <Synopsis
              text={media.description}
              genres={media.genres ?? []}
              loading={details.loading && canFetch && !details.data}
              expanded={expanded}
              onToggle={() => setExpanded((v) => !v)}
              onGenre={searchInBrowse}
            />

            {/* Chapters / episodes */}
            <div className="flex h-12 items-center pr-1 pl-4 md:pl-6">
              {query === null ? (
                <h2 className="flex-1 font-sans text-[16px] font-medium tracking-normal">
                  {loadingItems
                    ? itemNoun(type, true)
                    : filtering || onlyDownloaded
                      ? `${visible.length} de ${ascending.length} ${itemNoun(type, ascending.length !== 1).toLowerCase()}`
                      : `${distinct} ${itemNoun(type, distinct !== 1).toLowerCase()}${distinct < ascending.length ? ` · ${ascending.length} versiones` : ''}`}
                </h2>
              ) : (
                <input
                  autoFocus
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') setQuery(null);
                  }}
                  aria-label={`Buscar ${noun}`}
                  placeholder="Nombre o número…"
                  className="h-10 min-w-0 flex-1 bg-transparent text-[16px] caret-(--m-primary) outline-none placeholder:text-(--m-on-variant)"
                />
              )}
              {ascending.length > 0 && (
                <BarButton icon={query === null ? Search : X} label={query === null ? `Buscar ${noun}` : 'Cerrar búsqueda'} onClick={() => setQuery(query === null ? '' : null)} />
              )}
            </div>

            {loadingItems ? (
              <ul aria-label={`Cargando ${noun}`}>
                {Array.from({ length: 6 }, (_, i) => (
                  <li key={i} className="flex h-16 flex-col justify-center gap-2 px-4 md:px-6">
                    <span className="h-3.5 w-2/5 animate-pulse rounded bg-(--m-container)" />
                    <span className="h-3 w-1/4 animate-pulse rounded bg-(--m-container)" />
                  </li>
                ))}
              </ul>
            ) : visible.length === 0 ? (
              <div className="flex flex-col items-center gap-4 px-6 py-8 text-center text-[14px] leading-5 text-(--m-on-variant)">
                {ascending.length > 0
                  ? 'Nada coincide con los filtros'
                  : missing
                    ? `Aquí verás los ${noun} cuando haya una fuente para esta obra.`
                    : paused
                      ? `Los ${noun} se podrán cargar cuando termine la pausa.`
                      : problem
                        ? `Aquí verás los ${noun} cuando se puedan cargar.`
                      : `Sin ${noun}`}
              </div>
            ) : (
              <ul>
                {visible.map((c) => {
                  const key = downloadKey(mediaId, c.url);
                  return (
                    <ChapterRow
                      key={c.url}
                      chapter={c}
                      type={type}
                      progress={progressByUrl.get(c.url)}
                      bookmarked={bookmarked.has(c.url)}
                      task={byItem.get(key)}
                      resolving={resolving.has(key)}
                      date={c.dateUpload ? formatPreferredDate(c.dateUpload, prefs) : ''}
                      swipeRight={prefs.chapterSwipeRight}
                      swipeLeft={prefs.chapterSwipeLeft}
                      onOpen={launch}
                      onBookmark={toggleBookmark}
                      onDownload={download}
                      onSwipe={swipe}
                      onMenu={openRowMenu}
                    />
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      </div>

      {showFab && next && (
        // Centered, and never closer than 116px to the right: that column holds each row's bookmark and download buttons.
        <ExtendedFab
          icon={Play}
          label={started ? 'Continuar' : 'Empezar'}
          onClick={() => launch(next)}
          className="bottom-[calc(var(--safe-bottom)+16px)] right-[max(116px,calc(50%-68px))]"
        />
      )}
      {missing && missingNotice > 0 && (
        <Snackbar
          message={
            lookup.data?.status === 'login' ? `${lookup.data.bridge} necesita tu cuenta` : lookup.data?.status === 'deferred' ? `${lookup.data.bridge} no responde` : 'Fuente no encontrada'
          }
          action={
            lookup.data?.status === 'login' ? signIn : lookup.data?.status === 'deferred' ? { label: 'Reintentar', onClick: retrySource } : { label: 'Resolver', onClick: solveMissing }
          }
          className={showFab ? 'bottom-[calc(var(--safe-bottom)+84px)]' : 'bottom-[calc(var(--safe-bottom)+12px)]'}
        />
      )}

      {/* Overlays */}
      {menu && <Menu label="Más opciones" anchor={menu} items={overflowItems} onClose={() => setMenu(null)} />}
      {rowMenu && (
        <Menu
          label={rowMenu.chapter.name}
          anchor={rowMenu.at}
          onClose={() => setRowMenu(null)}
          items={[
            readAction(type, Boolean(progressByUrl.get(rowMenu.chapter.url)?.completed), () => toggleRead(rowMenu.chapter)),
            {
              label: bookmarked.has(rowMenu.chapter.url) ? 'Quitar marcador' : 'Añadir marcador',
              icon: Bookmark,
              onClick: () => toggleBookmark(rowMenu.chapter),
            },
          ]}
        />
      )}
      {overlay === 'filter' && (
        <Sheet label={`Filtrar y ordenar ${noun}`} onClose={() => setOverlay(null)}>
          <SheetHeading>Filtrar</SheetHeading>
          <TriStateRow label={type === 'manga' ? 'Sin leer' : 'Sin ver'} value={filters.unread} onChange={(unread) => setFilters({ ...filters, unread })} />
          <TriStateRow
            label="Descargado"
            value={onlyDownloaded ? 1 : filters.downloaded}
            locked={onlyDownloaded}
            onChange={(downloaded) => setFilters({ ...filters, downloaded })}
          />
          <TriStateRow label="Con marcador" value={filters.bookmarked} onChange={(v) => setFilters({ ...filters, bookmarked: v })} />
          <SheetHeading>Ordenar</SheetHeading>
          {(
            [
              ['number', type === 'manga' ? 'Por número de capítulo' : 'Por número de episodio'],
              ['date', 'Por fecha de subida'],
            ] as const
          ).map(([key, label]) => (
            <SortRow
              key={key}
              label={label}
              direction={sortBy !== key ? null : sortDesc ? 'desc' : 'asc'}
              onClick={() => (sortBy === key ? setSortDesc(!sortDesc) : setSortBy(key))}
            />
          ))}
        </Sheet>
      )}
      {overlay === 'category' && (
        <CategoryPicker
          type={type}
          value={categoryName(entry ? entry.category : getPreferences().defaultCategory)}
          confirmLabel={entry ? 'Aceptar' : 'Añadir'}
          onClose={() => setOverlay(null)}
          onManage={manageCategories}
          onPick={(name) => {
            if (!entry) void addToLibrary(name);
            else if (name !== categoryName(entry.category)) void run('set-category', () => api().setLibraryCategory(mediaId, categoryValue(name)), `Movido a ${name}`);
          }}
        />
      )}
      {overlay === 'tracking' && (
        <Sheet wide label="Seguimiento" title="Seguimiento" onClose={() => setOverlay(null)}>
          {/* The bar's own backdrop-filter would trap its `fixed` search dialog inside the card. */}
          <div className="px-4 [&>*]:[backdrop-filter:none]!">
            <TrackerBar media={media} maxCompleted={maxCompleted} />
          </div>
        </Sheet>
      )}
      <RecommendModal open={overlay === 'share'} onClose={() => setOverlay(null)} media={media} />
      {duplicate && !duplicate.migrating && ext && (
        <M3Dialog
          open
          title="Ya está en tu biblioteca"
          onClose={() => setDuplicate(null)}
          actions={
            <>
              <BrowseButton onClick={() => setDuplicate(null)}>Cancelar</BrowseButton>
              <BrowseButton
                onClick={() => {
                  setDuplicate(null);
                  addWithCategory();
                }}
              >
                Añadir igualmente
              </BrowseButton>
              <BrowseButton variant="filled" onClick={() => setDuplicate({ ...duplicate, migrating: true })}>
                Migrar aquí
              </BrowseButton>
            </>
          }
        >
          {duplicate.entries.length === 1 ? (
            <p>
              «{duplicate.entries[0].title}» ya está guardado desde {sourceLabel(duplicate.entries[0].sourceId).name}. Puedes migrarlo a {ext.name} con su progreso, marcadores,
              categoría y seguimiento, o tener los dos.
            </p>
          ) : (
            <>
              <p>
                Está guardado desde {joinNames(duplicate.entries.map((e) => sourceLabel(e.sourceId).name))}. Elige cuál migrar a {ext.name} con su progreso, marcadores, categoría y
                seguimiento.
              </p>
              <div role="radiogroup" aria-label="Copia que migrar" className="-mx-2 mt-3 flex flex-col">
                {duplicate.entries.map((e) => (
                  <DuplicateChoice
                    key={e.mediaId}
                    entry={e}
                    sourceName={sourceLabel(e.sourceId).name}
                    checked={e.mediaId === duplicateChosen?.mediaId}
                    onPick={() => setDuplicate({ ...duplicate, chosen: e.mediaId })}
                  />
                ))}
              </div>
            </>
          )}
        </M3Dialog>
      )}
      {duplicate?.migrating && duplicateChosen && ext && (
        <MigrateDialog
          subject={subjectFromEntry(duplicateChosen)}
          item={media}
          source={ext}
          knownChapters={chapters.data}
          showPreview={false}
          onClose={() => setDuplicate(null)}
          onDone={() => setDuplicate(null)}
        />
      )}
    </div>
  );
}

/** «A», «A y B», «A, B y C» (each name once). */
function joinNames(names: string[]): string {
  const list = [...new Set(names)];
  return list.length <= 1 ? (list[0] ?? '') : `${list.slice(0, -1).join(', ')} y ${list[list.length - 1]}`;
}

/** One saved copy in «Ya está en tu biblioteca», as an M3 radio row. */
function DuplicateChoice({ entry, sourceName, checked, onPick }: { entry: LibraryEntry; sourceName: string; checked: boolean; onPick: () => void }) {
  return (
    <label className="m3-state-layer flex min-h-14 cursor-pointer items-center gap-4 rounded-xl px-2 py-1.5 text-(--md-on-surface)">
      <input type="radio" name="duplicate-copy" className="peer sr-only" checked={checked} onChange={onPick} />
      <span
        aria-hidden
        className={cn(
          'flex size-5 shrink-0 items-center justify-center rounded-full border-2 transition-colors duration-150 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-(--md-primary)',
          checked ? 'border-(--md-primary)' : 'border-(--md-on-surface-variant)',
        )}
      >
        <span className={cn('m3-spring size-2.5 rounded-full bg-(--md-primary) transition-[scale]', checked ? 'scale-100' : 'scale-0')} />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="line-clamp-2 text-[15px] leading-snug text-(--md-on-surface)">{entry.title}</span>
        <span className="truncate text-[12.5px] text-(--md-on-surface-variant)">{sourceName}</span>
      </span>
    </label>
  );
}

function readAction(type: MediaType, done: boolean, onClick: () => void): MenuItem {
  const verb = type === 'manga' ? 'leído' : 'visto';
  return { label: done ? `Marcar como no ${verb}` : `Marcar como ${verb}`, icon: done ? EyeOff : Eye, onClick };
}

function HeroAction({
  icon: Icon,
  label,
  active,
  filled,
  disabled,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  active?: boolean;
  filled?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex min-h-14 min-w-0 flex-col items-center justify-center gap-1 rounded-2xl transition-colors hover:bg-(--m-on-surface)/8 active:bg-(--m-on-surface)/12 disabled:opacity-50',
        active ? 'text-(--m-primary)' : 'text-(--m-on-variant)/75',
      )}
    >
      <Icon size={20} fill={filled ? 'currentColor' : 'none'} />
      <span className="max-w-full truncate text-[12px] leading-4 font-medium">{label}</span>
    </button>
  );
}

/** Three lines with a fade and a centered caret; expanding it also wraps the genre chips. */
function Synopsis({
  text,
  genres,
  loading,
  expanded,
  onToggle,
  onGenre,
}: {
  text?: string;
  genres: string[];
  loading: boolean;
  expanded: boolean;
  onToggle: () => void;
  onGenre: (genre: string) => void;
}) {
  const body = useRef<HTMLParagraphElement>(null);
  const chips = useRef<HTMLDivElement>(null);
  const [clipped, setClipped] = useState(false);
  useEffect(() => {
    if (expanded) return; // keep the caret while open, so it can be closed again
    const measure = () => {
      const p = body.current;
      const c = chips.current;
      setClipped(Boolean((p && p.scrollHeight > p.clientHeight + 2) || (c && c.scrollWidth > c.clientWidth + 2)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    if (body.current) observer.observe(body.current);
    if (chips.current) observer.observe(chips.current);
    return () => observer.disconnect();
  }, [text, genres.length, expanded, loading]);

  return (
    <div className="pt-4">
      {loading && !text ? (
        <div className="flex flex-col gap-2 px-4 md:px-6">
          {['w-full', 'w-11/12', 'w-3/5'].map((w) => (
            <span key={w} className={cn('h-3.5 animate-pulse rounded bg-(--m-container)', w)} />
          ))}
        </div>
      ) : (
        <div className="relative px-4 md:px-6">
          <p ref={body} className={cn('text-[14px] leading-5 whitespace-pre-line text-(--m-on-variant) select-text', !expanded && 'max-h-[60px] overflow-hidden')}>
            {(expanded ? text : text?.replace(/[\r\n]{2,}/g, '\n').trim()) || 'Sin descripción'}
          </p>
          {clipped && (
            <button
              type="button"
              aria-expanded={expanded}
              aria-label={expanded ? 'Contraer sinopsis' : 'Ampliar sinopsis'}
              onClick={onToggle}
              className={cn(
                'flex w-full items-end justify-center',
                expanded ? 'h-9' : 'absolute inset-x-0 -bottom-3 h-[72px] bg-gradient-to-b from-transparent via-(--m-surface)/50 to-(--m-surface)',
              )}
            >
              <ChevronDown size={24} className={cn('transition-transform', expanded && 'rotate-180')} />
            </button>
          )}
        </div>
      )}
      {genres.length > 0 && (
        <div ref={chips} className={cn('mt-5 flex gap-2 px-4 py-1 md:px-6', expanded ? 'flex-wrap' : 'k-noscroll overflow-x-auto')}>
          {genres.map((g) => (
            <button
              key={g}
              type="button"
              title={`Buscar «${g}» en Explorar`}
              onClick={() => onGenre(g)}
              className="h-8 shrink-0 rounded-lg border border-(--m-outline) px-3 py-1 text-xs text-(--m-on-variant) transition-colors hover:bg-(--m-on-surface)/8"
            >
              {g}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const SWIPE_THRESHOLD = 56;
const SWIPE_ICON: Record<ChapterSwipeAction, LucideIcon | null> = { read: Eye, bookmark: Bookmark, download: Download, none: null };

/** Touch-only horizontal swipe. Moves the row directly so a drag never re-renders the list. */
function useRowSwipe(right: ChapterSwipeAction, left: ChapterSwipeAction, onSwipe: (action: ChapterSwipeAction) => void) {
  const row = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number; dx: number; on: boolean } | null>(null);
  const [side, setSide] = useState<'right' | 'left' | null>(null);

  const settle = () => {
    if (row.current) {
      row.current.style.transition = 'transform 160ms';
      row.current.style.transform = '';
    }
    drag.current = null;
    setSide(null);
  };
  const handlers = {
    onPointerDown: (e: ReactPointerEvent) => {
      if (e.pointerType !== 'mouse') drag.current = { x: e.clientX, y: e.clientY, dx: 0, on: false };
    },
    onPointerMove: (e: ReactPointerEvent) => {
      const d = drag.current;
      if (!d || !row.current) return;
      const dx = e.clientX - d.x;
      if (!d.on) {
        if (Math.abs(dx) < 12 || Math.abs(dx) < Math.abs(e.clientY - d.y) * 1.5) return;
        d.on = true;
        e.currentTarget.setPointerCapture(e.pointerId);
        row.current.style.transition = 'none';
      }
      const allowed = (dx > 0 ? right : left) !== 'none';
      d.dx = allowed ? Math.max(-96, Math.min(96, dx)) : 0;
      row.current.style.transform = `translateX(${d.dx}px)`;
      setSide(d.dx > 0 ? 'right' : d.dx < 0 ? 'left' : null);
    },
    onPointerUp: () => {
      const dx = drag.current?.dx ?? 0;
      if (drag.current?.on) settle();
      drag.current = null;
      if (Math.abs(dx) >= SWIPE_THRESHOLD) onSwipe(dx > 0 ? right : left);
    },
    onPointerCancel: settle,
  };
  return { row, side, handlers };
}

const ChapterRow = memo(function ChapterRow({
  chapter,
  type,
  progress,
  bookmarked,
  task,
  resolving,
  date,
  swipeRight,
  swipeLeft,
  onOpen,
  onBookmark,
  onDownload,
  onSwipe,
  onMenu,
}: {
  chapter: ChapterOrEpisode;
  type: MediaType;
  progress?: ProgressEntry;
  bookmarked: boolean;
  task?: DownloadTask;
  resolving: boolean;
  date: string;
  swipeRight: ChapterSwipeAction;
  swipeLeft: ChapterSwipeAction;
  onOpen: (c: ChapterOrEpisode) => void;
  onBookmark: (c: ChapterOrEpisode) => void;
  onDownload: (c: ChapterOrEpisode) => void;
  onSwipe: (c: ChapterOrEpisode, action: ChapterSwipeAction) => void;
  onMenu: (c: ChapterOrEpisode, at: MenuAnchor) => void;
}) {
  const done = Boolean(progress?.completed);
  const details = [date, progressText(progress), chapter.scanlator].filter(Boolean).join(' • ');
  const longPress = useLongPress((at) => onMenu(chapter, at));
  const { row, side, handlers } = useRowSwipe(swipeRight, swipeLeft, (action) => onSwipe(chapter, action));
  const SwipeIcon = side ? SWIPE_ICON[side === 'right' ? swipeRight : swipeLeft] : null;

  return (
    <li className="relative touch-pan-y overflow-hidden [contain-intrinsic-size:auto_64px] [content-visibility:auto]" {...handlers}>
      {SwipeIcon && (
        <span
          aria-hidden
          className={cn(
            'absolute inset-0 flex items-center bg-(--m-primary-container) px-6 text-(--m-on-primary-container)',
            side === 'left' && 'justify-end',
          )}
        >
          <SwipeIcon size={22} />
        </span>
      )}
      <div ref={row} className="relative flex min-h-16 items-center bg-(--m-surface) pr-2 md:pl-2">
        <button
          type="button"
          onClick={() => onOpen(chapter)}
          {...longPress}
          className={cn(
            'flex min-h-16 min-w-0 flex-1 flex-col justify-center gap-1 rounded-lg px-4 text-left transition-colors select-none hover:bg-(--m-on-surface)/8 active:bg-(--m-on-surface)/12',
            done && 'opacity-45',
          )}
        >
          <span className="flex w-full min-w-0 items-center text-[14px] leading-5">
            {!done && <span role="img" aria-label={type === 'manga' ? 'Sin leer' : 'Sin ver'} className="mr-1.5 size-2 shrink-0 rounded-full bg-(--m-primary)" />}
            <span className="truncate">{chapter.name || `${itemShort(type)} ${formatNumber(chapter.number)}`}</span>
          </span>
          {details && <span className="w-full truncate text-[12px] leading-4 text-(--m-on-variant)">{details}</span>}
        </button>
        <button
          type="button"
          aria-pressed={bookmarked}
          aria-label={bookmarked ? 'Quitar marcador' : 'Añadir marcador'}
          title={bookmarked ? 'Quitar marcador' : 'Añadir marcador'}
          onClick={() => onBookmark(chapter)}
          className={cn(
            'flex size-12 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-(--m-on-surface)/8',
            bookmarked ? 'text-(--m-primary)' : 'text-(--m-on-variant)/50',
          )}
        >
          <Bookmark size={20} fill={bookmarked ? 'currentColor' : 'none'} />
        </button>
        <DownloadButton task={task} resolving={resolving} onClick={() => onDownload(chapter)} />
      </div>
    </li>
  );
});

/** Its source could not be read right now. What this device knows stays below. */
function ProblemBanner({ title, text, migrate, busy, onRetry, onMigrate }: ProblemText & { busy: boolean; onRetry: () => void; onMigrate: () => void }) {
  return (
    <section role="status" className="mx-4 mt-4 flex gap-4 rounded-2xl bg-(--m-container-high) p-4 md:mx-6">
      <TriangleAlert size={24} aria-hidden className="mt-0.5 shrink-0 text-(--m-error)" />
      <div className="min-w-0 flex-1">
        <p className="text-[16px] leading-6 font-medium break-words">{title}</p>
        <p className="mt-0.5 text-[14px] leading-5 break-words text-(--m-on-variant)">{text}</p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {migrate && (
            <M3Button icon={ArrowLeftRight} onClick={onMigrate}>
              Migrar
            </M3Button>
          )}
          <M3Button icon={RotateCw} tone={migrate ? 'text' : undefined} disabled={busy} onClick={onRetry}>
            Reintentar
          </M3Button>
        </div>
      </div>
    </section>
  );
}

/** Why a title cannot be opened here, with the way out one tap away. */
function SourceBanner({
  lookup,
  error,
  type,
  busy,
  signIn,
  onSolve,
  onMigrate,
  onRetry,
}: {
  lookup: SourceLookup | undefined;
  error: string | null;
  type: MediaType;
  busy: boolean;
  signIn: { label: string; onClick: () => void };
  onSolve: () => void;
  onMigrate: () => void;
  onRetry: () => void;
}) {
  const retry = { label: 'Reintentar', icon: RotateCw, onClick: onRetry };
  const { title, text, action } = ((): { title: string; text: string; action: { label: string; icon?: LucideIcon; onClick: () => void } } => {
    if (error) return { title: 'No se pudo buscar una fuente equivalente', text: error, action: retry };
    if (lookup?.status === 'deferred') return { title: `${lookup.bridge} no responde`, text: 'Esta obra usa una extensión de tu servidor. Volverá a abrirse en cuanto conteste.', action: retry };
    if (lookup?.status === 'login') {
      return { title: `${lookup.bridge} necesita tu cuenta`, text: 'Esta obra usa una extensión que se ejecuta en el servidor. Para abrirla hace falta una sesión de Comunidad en ese servidor.', action: signIn };
    }
    if (lookup?.status === 'unmatched') {
      return { title: `${lookup.sourceName} no tiene esta obra`, text: 'Es la fuente equivalente de este dispositivo, pero no encontró el título.', action: { label: 'Buscar alternativa', onClick: onMigrate } };
    }
    if (lookup?.status === 'missing') {
      return {
        title: `Falta la extensión ${lookup.intervention.extensionName}`,
        text: lookup.intervention.hint ?? `Esta obra se guardó con una fuente que este dispositivo no tiene. Añádela para seguir ${type === 'manga' ? 'leyendo' : 'viendo'}.`,
        action: { label: 'Resolver', onClick: onSolve },
      };
    }
    return { title: 'Fuente no encontrada', text: 'No hay ninguna extensión instalada en este dispositivo.', action: { label: 'Buscar alternativa', onClick: onMigrate } };
  })();
  return (
    <section role="status" className="mx-4 mt-4 flex flex-wrap items-center gap-x-4 gap-y-3 rounded-2xl bg-(--m-container-high) p-4 md:mx-6">
      <TriangleAlert size={24} aria-hidden className="shrink-0 text-(--m-error)" />
      <div className="min-w-[200px] flex-1">
        <p className="text-[16px] leading-6 font-medium break-words">{title}</p>
        <p className="text-[14px] leading-5 break-words text-(--m-on-variant)">{text}</p>
      </div>
      <span className="ml-auto">
        <M3Button icon={action.icon} disabled={busy} onClick={action.onClick}>
          {action.label}
        </M3Button>
      </span>
    </section>
  );
}
