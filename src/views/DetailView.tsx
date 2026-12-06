/** Ficha de una obra (Aniyomi's entry screen) for manga and anime. */
import { memo, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import {
  ArrowLeft,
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
import type { ChapterOrEpisode, DownloadTask, MediaItem, MediaStatus, MediaType, ProgressEntry } from '@shared/types';
import { useApp, type DetailTarget } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { toggleChapterBookmark, useBookmarks } from '@/lib/bookmarks';
import { useAsync, useStoredState } from '@/lib/hooks';
import { cn } from '@/lib/cn';
import { formatNumber, itemNoun, itemShort, normalizeTs, sortItemsAsc, statusLabel } from '@/lib/format';
import { formatPreferredDate, getPreferences, usePreferences, type ChapterSwipeAction } from '@/lib/preferences';
import { useSocial } from '@/lib/socialClient';
import { useTrackers } from '@/lib/trackerStore';
import { Cover } from '@/components/Cover';
import { TrackerBar } from '@/components/TrackerBar';
import { RecommendModal } from '@/components/social/RecommendModal';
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
  onMigrate?: (media: MediaItem) => void;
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

export function DetailView({ target, downloadedOnly, onMigrate, onManageCategories }: DetailViewProps) {
  const {
    appInfo,
    bumpData,
    closeDetail,
    dataVersion,
    extensionById,
    extensionsError,
    extensionsLoading,
    isMobile,
    openPlayback,
    openSettings,
    searchInBrowse,
    toast,
  } = useApp();
  const [prefs] = usePreferences();
  const { session } = useSocial();
  const trackers = useTrackers();

  const ext = extensionById(target.sourceId);
  /** Title restored from a backup, or shared by someone, whose source is not installed here. */
  const missing = !ext && !extensionsLoading && !extensionsError;
  const canFetch = Boolean(ext) || Boolean(extensionsError);

  const details = useAsync(async () => api().getDetails(target.sourceId, target.url), [target.sourceId, target.url], canFetch);
  const chapters = useAsync(async () => api().getChaptersOrEpisodes(target.sourceId, target.url), [target.sourceId, target.url], canFetch);

  const media: MediaItem = useMemo(() => {
    const seed = target.seed ?? {};
    const got = details.data;
    return {
      type: ext?.type ?? seed.type ?? 'manga',
      ...seed,
      ...got,
      // Same id the library and progress rows use.
      id: seed.id ?? got?.id ?? `${target.sourceId}::${target.url}`,
      sourceId: target.sourceId,
      url: target.url,
      title: got?.title || seed.title || '',
      thumbnailUrl: got?.thumbnailUrl || seed.thumbnailUrl,
      headers: got?.headers ?? seed.headers,
      author: got?.author || seed.author,
      status: got?.status && got.status !== 'UNKNOWN' ? got.status : seed.status,
    };
  }, [target, details.data, ext?.type]);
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

  /* ───── «Fuente no encontrada» ───── */
  const [missingNotice, setMissingNotice] = useState(0);
  useEffect(() => {
    if (missing) setMissingNotice((n) => n + 1);
  }, [missing]);
  useEffect(() => {
    if (!missingNotice) return;
    const timer = window.setTimeout(() => setMissingNotice(0), 7000);
    return () => window.clearTimeout(timer);
  }, [missingNotice]);
  const warnMissing = () => setMissingNotice((n) => n + 1);

  /* ───── chapters / episodes ───── */
  const progressByUrl = useMemo(() => new Map((progress.data ?? []).map((p) => [p.itemUrl, p])), [progress.data]);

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

  const offline = !chapters.data && (missing || Boolean(chapters.error));
  const ascending = useMemo(() => sortItemsAsc(chapters.data ?? (offline ? savedItems : [])), [chapters.data, offline, savedItems]);

  useEffect(() => {
    if (entry && chapters.data) recordItems(entry, chapters.data);
  }, [entry, chapters.data]);

  const bookmarks = useBookmarks()[mediaId];
  const bookmarked = useMemo(() => new Set(bookmarks ?? []), [bookmarks]);
  const onlyDownloaded = useDownloadedOnly(downloadedOnly);
  const [filters, setFilters] = useState<ItemFilters>(NO_FILTERS);
  const [sortDesc, setSortDesc] = useStoredState<boolean>('detail.sortDesc', true);
  const [sortBy, setSortBy] = useStoredState<'number' | 'date'>('detail.sortBy', 'number');
  const filtering = filters.unread !== 0 || filters.downloaded !== 0 || filters.bookmarked !== 0;

  const visible = useMemo(() => {
    const q = (query ?? '').trim().toLowerCase();
    const list = ascending.filter((c) => {
      const downloaded = byItem.get(downloadKey(mediaId, c.url))?.status === 'completed';
      return (
        (!onlyDownloaded || downloaded) &&
        matchesTri(filters.downloaded, downloaded) &&
        matchesTri(filters.unread, !progressByUrl.get(c.url)?.completed) &&
        matchesTri(filters.bookmarked, bookmarked.has(c.url)) &&
        (!q || c.name.toLowerCase().includes(q) || formatNumber(c.number) === q)
      );
    });
    if (sortBy === 'date') list.sort((a, b) => normalizeTs(a.dateUpload ?? 0) - normalizeTs(b.dateUpload ?? 0));
    return sortDesc ? list.reverse() : list;
  }, [ascending, query, byItem, mediaId, onlyDownloaded, filters, progressByUrl, bookmarked, sortBy, sortDesc]);

  /** Where the FAB goes: the item left half way, else the next unread one. Null when all is done. */
  const next = useMemo(() => {
    const unread = (c: ChapterOrEpisode) => !progressByUrl.get(c.url)?.completed;
    const latest = [...(progress.data ?? [])].sort((a, b) => b.updatedAt - a.updatedAt)[0];
    const at = latest ? ascending.findIndex((c) => c.url === latest.itemUrl) : -1;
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
  const run = async (action: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    try {
      await action();
      bumpData();
      if (done) toast(done, 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  const launch = useStable((chapter: ChapterOrEpisode) => {
    if (missing && byItem.get(downloadKey(mediaId, chapter.url))?.status !== 'completed') {
      warnMissing();
      return;
    }
    const saved = progressByUrl.get(chapter.url);
    openPlayback(media, ascending, ascending.indexOf(chapter), saved && !saved.completed ? saved.position : 0);
  });

  const download = useStable((chapter: ChapterOrEpisode) => {
    if (missing) {
      warnMissing();
      return;
    }
    toggleDownload(media, chapter).catch((err) => toast(`No se pudo descargar: ${errorMessage(err)}`, 'error'));
  });

  const toggleBookmark = useStable((chapter: ChapterOrEpisode) => {
    if (!toggleChapterBookmark(mediaId, chapter.url)) toast('No se pudo guardar el marcador', 'error');
  });

  const toggleRead = useStable((chapter: ChapterOrEpisode) => {
    const saved = progressByUrl.get(chapter.url);
    void run(() =>
      saved?.completed
        ? api().deleteHistoryEntry(mediaId, chapter.url)
        : api().saveProgress({
            mediaId,
            sourceId: media.sourceId,
            type,
            mediaTitle: media.title,
            mediaUrl: media.url,
            thumbnailUrl: media.thumbnailUrl,
            headers: media.headers,
            itemUrl: chapter.url,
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
      () => api().addToLibrary(media, categoryValue(category)),
      `«${media.title}» añadido a ${categoryValue(category) === category ? category : 'tu biblioteca'}`,
    );

  const toggleLibrary = () => {
    if (entry) void run(() => api().removeFromLibrary(mediaId), `«${media.title}» quitado de la biblioteca`);
    else if (categories.data?.length) setOverlay('category');
    else void addToLibrary(categoryName(getPreferences().defaultCategory));
  };

  const webUrl = useMemo(() => {
    try {
      return new URL(media.url, ext?.baseUrl || undefined).toString();
    } catch {
      return null;
    }
  }, [media.url, ext?.baseUrl]);

  const openWeb = () => {
    if (webUrl) api().openExternalUrl(webUrl).catch((err) => toast(errorMessage(err), 'error'));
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
    } catch {
      toast(`No se pudo copiar: ${text}`, 'error');
    }
  };

  const migrate = () => (onMigrate ? onMigrate(media) : searchInBrowse(media.title));
  const manageCategories = () => (onManageCategories ? onManageCategories(type) : openSettings('library'));
  const reload = () => {
    details.reload();
    chapters.reload();
  };

  const overflowItems: MenuItem[] = [
    ...(canFetch ? [{ label: 'Actualizar', onClick: reload }] : []),
    ...(entry ? [{ label: 'Cambiar categoría', onClick: () => setOverlay('category') }] : []),
    { label: 'Migrar', onClick: migrate },
    { label: 'Compartir', onClick: () => void share() },
    { label: 'Abrir en navegador', onClick: openWeb },
  ];

  const trackingCount = trackers.bindings[mediaId]?.length ?? 0;
  const noun = itemNoun(type, true).toLowerCase();
  const loadingItems = !offline && !chapters.data;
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
          <div className="relative mx-auto max-w-[1100px] pb-[calc(env(safe-area-inset-bottom,0px)+7rem)]">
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
                  <span className="truncate" title={ext?.name ?? target.sourceId}>
                    {ext?.name ?? target.sourceId.replace(/^backup:/, '')}
                  </span>
                </p>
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

            <Synopsis
              text={media.description}
              genres={media.genres ?? []}
              loading={details.loading && canFetch && !details.data}
              expanded={expanded}
              onToggle={() => setExpanded((v) => !v)}
              onGenre={searchInBrowse}
            />

            {details.error && (
              <p className="px-4 pt-2 text-[13px] text-(--m-error) md:px-6">No se pudieron cargar los datos: {details.error}</p>
            )}

            {/* Chapters / episodes */}
            <div className="flex h-12 items-center pr-1 pl-4 md:pl-6">
              {query === null ? (
                <h2 className="flex-1 font-sans text-[16px] font-medium tracking-normal">
                  {loadingItems
                    ? itemNoun(type, true)
                    : `${filtering || onlyDownloaded ? `${visible.length} de ` : ''}${ascending.length} ${itemNoun(type, ascending.length !== 1).toLowerCase()}`}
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

            {chapters.error && (
              <div className="flex flex-wrap items-center gap-2 px-4 pb-2 md:px-6">
                <p className="min-w-0 flex-1 text-[13px] leading-5 text-(--m-error)">
                  No se pudieron cargar los {noun}: {chapters.error}
                </p>
                <M3Button icon={RotateCw} tone="text" onClick={chapters.reload}>
                  Reintentar
                </M3Button>
              </div>
            )}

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
                    ? 'La fuente de esta obra no está instalada. Migra a otra fuente para seguir con ella.'
                    : `Sin ${noun}`}
                {ascending.length === 0 && missing && <M3Button onClick={migrate}>Migrar fuente</M3Button>}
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
          className="bottom-[calc(env(safe-area-inset-bottom,0px)+16px)] right-[max(116px,calc(50%-68px))]"
        />
      )}
      {missing && missingNotice > 0 && (
        <Snackbar
          message="Fuente no encontrada"
          action={{ label: 'Migrar fuente', onClick: migrate }}
          className={showFab ? 'bottom-[calc(env(safe-area-inset-bottom)+84px)]' : 'bottom-[calc(env(safe-area-inset-bottom)+12px)]'}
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
            else if (name !== categoryName(entry.category)) void run(() => api().setLibraryCategory(mediaId, categoryValue(name)), `Movido a ${name}`);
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
    </div>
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
