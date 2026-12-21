/**
 * Biblioteca (Aniyomi / Mangayomi). One screen per media type: `<LibraryView mediaType="anime" />`
 * and `<LibraryView mediaType="manga" />`; without the prop it follows the app-wide mode.
 */
import { memo, useDeferredValue, useMemo, useRef, useState } from 'react';
import {
  ArchiveRestore,
  ArrowLeft,
  ArrowLeftRight,
  Compass,
  EllipsisVertical,
  Eye,
  LayoutGrid,
  LayoutList,
  ListFilter,
  RotateCw,
  Rows3,
  Search,
  Tag,
  Trash2,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { LibraryEntry, MediaType } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { IconUpdatesOutlined } from '@/components/m3';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { useAsync, useWindowWidth } from '@/lib/hooks';
import { cn } from '@/lib/cn';
import { useSwipeTabs } from '@/lib/swipeTabs';
import { formatCount } from '@/lib/format';
import { byTitle, countByCategory, reuseEntries, searchLibrary, sortLibrary, type LibrarySortKey } from '@/lib/libraryQuery';
import { usePreference, usePreferences, type LibraryDisplayMode } from '@/lib/preferences';
import { fold } from '@/lib/text';
import { autoColumns } from '@/lib/virtualRows';
import { Cover } from '@/components/Cover';
import { isArriving, runFullSync, useSyncState } from './settings/sync';
import { VirtualList } from '@/components/VirtualList';
import {
  BarButton,
  CategoryPicker,
  DEFAULT_CATEGORY,
  KaomojiEmpty,
  M3Button,
  M3_VARS,
  Menu,
  MenuRow,
  PrimaryTabs,
  RefreshSnackbar,
  Sheet,
  SheetHeading,
  SortRow,
  TriStateRow,
  anchorBelow,
  categoryName,
  categoryValue,
  countUnread,
  createStoredStore,
  loadCategories,
  matchesTri,
  refreshLibrary,
  seedOf,
  useDownloadedOnly,
  useDownloads,
  useKnownItems,
  useLibraryRefresh,
  useLongPress,
  useProgressMap,
  useStable,
  type MenuAnchor,
  type MenuItem,
  type TriState,
} from './UpdatesView';

export type LibraryMediaType = MediaType | 'all';

export interface LibraryViewProps {
  active: boolean;
  /** Defaults to the app-wide mode (Todo / Manga / Anime). */
  mediaType?: LibraryMediaType;
  /** Defaults to the live «Solo descargados» switch of Más. */
  downloadedOnly?: boolean;
  /** Falls back to Ajustes → Biblioteca. */
  onManageCategories?: (type: LibraryMediaType) => void;
  /** Falls back to searching the title in Explorar. */
  onMigrate?: (entry: LibraryEntry) => void;
  /** Falls back to Ajustes → copia de seguridad. */
  onRestoreBackup?: () => void;
}

interface LibraryFilters {
  downloaded: TriState;
  unread: TriState;
  completed: TriState;
}

const NO_FILTERS: LibraryFilters = { downloaded: 0, unread: 0, completed: 0 };
const ALL_TAB = '\u0000all';

const filterStore = createStoredStore<LibraryFilters>('library.filters', NO_FILTERS);
/** `librarySort` is a shared preference; «sin leer» and the direction only exist here. */
const sortStore = createStoredStore<{ byUnread: boolean; reversed: boolean }>('library.sort', { byUnread: false, reversed: false });
/** How many titles hidden by the +18 filter the notice had when it was dismissed. */
const nsfwNoticeStore = createStoredStore<Partial<Record<LibraryMediaType, number>>>('library.nsfwNotice', {});
const categoryStore = createStoredStore<Partial<Record<LibraryMediaType, string>>>('library.category', {});

const NO_COUNTS: ReadonlyMap<string, number> = new Map();

const TITLES: Record<LibraryMediaType, string> = { all: 'Biblioteca', anime: 'Anime', manga: 'Manga' };

export function LibraryView({ active, mediaType, downloadedOnly, onManageCategories, onMigrate, onRestoreBackup }: LibraryViewProps) {
  const app = useApp();
  const { dataVersion, bumpData, extensionById, extensions, extensionsLoading, isMobile, mode, navigate, openDetail, openSettings, openUpdates, searchInBrowse, toast } = app;
  const type = mediaType ?? mode;
  const onlyDownloaded = useDownloadedOnly(downloadedOnly);
  const [prefs, setPrefs] = usePreferences();
  const showNsfw = usePreference('showNsfw');
  const filters = filterStore.use();
  const sort = sortStore.use();
  const sortKey: LibrarySortKey = sort.byUnread ? 'unread' : prefs.librarySort;
  const selectedTab = categoryStore.use()[type] ?? ALL_TAB;
  const dismissedNsfw = nsfwNoticeStore.use()[type] ?? 0;
  const refresh = useLibraryRefresh();
  const { syncing, syncError } = useSyncState();

  const [query, setQuery] = useState<string | null>(null);
  const search = useDeferredValue(query ?? '');
  useBackHandler(active && query !== null, BACK_PRIORITY.SUBVIEW, () => {
    setQuery(null);
    return true;
  });
  const [sheetOpen, setSheetOpen] = useState(false);
  const [overflow, setOverflow] = useState<MenuAnchor | null>(null);
  const [pressed, setPressed] = useState<{ entry: LibraryEntry; at: MenuAnchor } | null>(null);
  const [categoryFor, setCategoryFor] = useState<LibraryEntry | null>(null);
  const [removing, setRemoving] = useState<LibraryEntry | null>(null);

  const library = useAsync(async () => api().getLibrary(), [dataVersion], active, reuseEntries);
  const categories = useAsync(async () => loadCategories(type === 'all' ? undefined : type), [type, dataVersion], active);
  const { tasks, error: downloadsError } = useDownloads(active);
  const known = useKnownItems();

  /* ───── data ───── */
  const { entries, hiddenNsfw } = useMemo(() => {
    const hidden = new Set((categories.data ?? []).filter((c) => c.hidden).map((c) => `${c.type}|${c.name}`));
    const all = (library.data ?? []).filter((e) => (type === 'all' || e.type === type) && !hidden.has(`${e.type}|${categoryName(e.category)}`));
    const entries = showNsfw ? all : all.filter((e) => !extensionById(e.sourceId)?.nsfw);
    return { entries, hiddenNsfw: all.length - entries.length };
  }, [library.data, categories.data, type, showNsfw, extensionById]);

  const checkedIds = useMemo(() => entries.filter((e) => known[e.mediaId]).map((e) => e.mediaId), [entries, known]);
  const progress = useProgressMap(checkedIds, dataVersion, active);

  const unreadOf = useMemo(
    () => new Map(entries.map((e) => [e.mediaId, countUnread(known[e.mediaId], progress?.get(e.mediaId)) ?? e.unreadCount ?? 0])),
    [entries, known, progress],
  );
  const downloadedOf = useMemo(() => {
    const out = new Map<string, number>();
    (tasks ?? []).forEach((t) => t.status === 'completed' && out.set(t.mediaId, (out.get(t.mediaId) ?? 0) + 1));
    return out;
  }, [tasks]);

  const wanted = useMemo(() => fold(search.trim()), [search]);
  // One step for each thing that can change: typing does not sort, nor does a filter.
  const titled = useMemo(() => byTitle(entries), [entries]);
  const sorted = useMemo(() => sortLibrary(titled, sortKey, sort.reversed, sortKey === 'unread' ? unreadOf : NO_COUNTS), [titled, sortKey, sort.reversed, sortKey === 'unread' ? unreadOf : NO_COUNTS]);
  const filtering = filters.downloaded !== 0 || filters.unread !== 0 || filters.completed !== 0;
  const filtered = useMemo(() => {
    if (!filtering && !onlyDownloaded) return sorted;
    return sorted.filter((e) => {
      const downloaded = (downloadedOf.get(e.mediaId) ?? 0) > 0;
      return (
        (!onlyDownloaded || downloaded) &&
        matchesTri(filters.downloaded, downloaded) &&
        matchesTri(filters.unread, (unreadOf.get(e.mediaId) ?? 0) > 0) &&
        matchesTri(filters.completed, e.status === 'COMPLETED')
      );
    });
  }, [sorted, filtering, filters, onlyDownloaded, unreadOf, downloadedOf]);
  const matching = useMemo(() => searchLibrary(filtered, wanted), [filtered, wanted]);

  /* ───── category tabs ───── */
  const tabs = useMemo(() => {
    const used = new Set(entries.map((e) => categoryName(e.category)));
    const own = (categories.data ?? []).filter((c) => !c.hidden).map((c) => c.name);
    // Rows saved before categories existed may carry a name the list does not know.
    const names = [...new Set([...own, ...[...used].filter((n) => n !== DEFAULT_CATEGORY)])];
    if (!names.length) return [];
    const counts = prefs.showItemCount ? countByCategory(matching, categoryName) : null;
    return [
      { value: ALL_TAB, label: 'Todos' },
      ...(used.has(DEFAULT_CATEGORY) ? [{ value: DEFAULT_CATEGORY, label: DEFAULT_CATEGORY }] : []),
      ...names.map((n) => ({ value: n, label: n })),
    ].map((t) => ({ ...t, count: counts ? (t.value === ALL_TAB ? matching.length : (counts.get(t.value) ?? 0)) : undefined }));
  }, [entries, categories.data, matching, prefs.showItemCount]);

  const showTabs = prefs.showCategoryTabs && tabs.length > 0;
  const tab = showTabs && tabs.some((t) => t.value === selectedTab) ? selectedTab : ALL_TAB;
  const visible = useMemo(() => (tab === ALL_TAB ? matching : matching.filter((e) => categoryName(e.category) === tab)), [matching, tab]);

  const scroller = useRef<HTMLDivElement>(null);
  const selectTab = (v: string) => categoryStore.set({ ...categoryStore.get(), [type]: v });
  const swipe = useSwipeTabs({ ref: scroller, values: showTabs ? tabs.map((t) => t.value) : [], value: tab, onChange: selectTab });

  /* ───── actions ───── */
  const open = useStable((e: LibraryEntry) => openDetail({ sourceId: e.sourceId, url: e.url, seed: seedOf(e) }));
  const press = useStable((entry: LibraryEntry, at: MenuAnchor) => setPressed({ entry, at }));
  const update = () => void refreshLibrary(type, (id) => Boolean(extensionById(id)));
  const manageCategories = () => (onManageCategories ? onManageCategories(type) : openSettings('library'));
  const migrate = (e: LibraryEntry) => (onMigrate ? onMigrate(e) : searchInBrowse(e.title));

  const run = async (action: () => Promise<unknown>, done: string) => {
    try {
      await action();
      bumpData();
      toast(done, 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const itemActions = (e: LibraryEntry): MenuItem[] => [
    { label: 'Cambiar categoría', icon: Tag, onClick: () => setCategoryFor(e) },
    { label: 'Migrar', icon: ArrowLeftRight, onClick: () => migrate(e) },
    { label: 'Quitar de la biblioteca', icon: Trash2, danger: true, onClick: () => setRemoving(e) },
  ];

  const revealNsfw = () => setPrefs({ showNsfw: true });
  const hiddenNsfwText = hiddenNsfw === 1 ? 'Hay 1 obra oculta por el filtro +18' : `Hay ${formatCount(hiddenNsfw)} obras ocultas por el filtro +18`;
  /** Dismissed, it comes back when another title gets hidden. An empty library always says why. */
  const nsfwNotice = entries.length > 0 && hiddenNsfw > dismissedNsfw;

  const noSources = extensionsLoading && extensions.length === 0;
  const loading = !library.data && !library.error;
  const face = type === 'anime' ? '(╥﹏╥)' : '(·Д·。)';
  const width = useWindowWidth();
  const columns = prefs.displayMode === 'list' ? 1 : (isMobile ? prefs.gridColumnsMobile : prefs.gridColumnsDesktop) || autoColumns(width);

  return (
    <div style={M3_VARS} className="relative flex h-full flex-col overflow-x-clip bg-(--m-surface) font-sans text-(--m-on-surface)">
      {onlyDownloaded && (
        <p className="shrink-0 bg-(--m-tertiary) px-4 py-1 text-center text-[12px] leading-4 font-medium text-(--m-on-tertiary)">Solo descargados</p>
      )}
      {/* With large text the title does not fit beside the buttons: they go under it. */}
      <header className={cn('flex min-h-16 shrink-0 items-center py-1 pr-1', query === null ? 'flex-wrap pl-4' : 'pl-1')}>
        {query === null ? (
          <div className="flex min-w-min flex-1 flex-wrap items-center gap-x-2">
            <h1 className="font-sans text-[22px] leading-7 font-normal tracking-normal">{TITLES[type]}</h1>
            {entries.length > 0 && (
              <span className="rounded-full bg-(--m-container-high) px-2 text-[12px] leading-5 text-(--m-on-variant)" title="Obras en la biblioteca">
                {entries.length}
              </span>
            )}
          </div>
        ) : (
          <>
            <BarButton icon={ArrowLeft} label="Cerrar búsqueda" onClick={() => setQuery(null)} />
            <input
              autoFocus
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setQuery(null);
                if (e.key === 'Enter') e.currentTarget.blur();
              }}
              enterKeyHint="search"
              aria-label="Buscar en la biblioteca"
              placeholder="Buscar…"
              className="h-12 min-w-0 flex-1 bg-transparent px-2 text-[16px] caret-(--m-primary) outline-none placeholder:text-(--m-on-variant)"
            />
          </>
        )}
        {/* The bottom bar has no Novedades; on desktop it is in the rail. */}
        {isMobile && query === null && <BarButton icon={IconUpdatesOutlined} label="Novedades" onClick={openUpdates} />}
        {query === null ? (
          <BarButton icon={Search} label="Buscar" onClick={() => setQuery('')} />
        ) : (
          query && <BarButton icon={X} label="Borrar búsqueda" onClick={() => setQuery('')} />
        )}
        <BarButton icon={ListFilter} label="Filtrar, ordenar y vista" active={filtering} onClick={() => setSheetOpen(true)} />
        {/* On phones it is in the menu: with it the title did not fit. */}
        {!isMobile && query === null && (
          <BarButton icon={RotateCw} label="Actualizar biblioteca" spin={refresh.running} disabled={refresh.running || noSources} onClick={update} />
        )}
        <BarButton icon={EllipsisVertical} label="Más opciones" onClick={(e) => setOverflow(anchorBelow(e))} />
      </header>

      {showTabs && (
        <PrimaryTabs
          scrollable
          label="Categorías"
          value={tab}
          options={tabs}
          onChange={selectTab}
        />
      )}

      {nsfwNotice && (
        <div role="status" className="flex shrink-0 items-center gap-1 border-b border-(--m-outline-variant) py-1 pr-1 pl-4">
          <p className="min-w-0 flex-1 text-[14px] leading-5">{hiddenNsfwText}</p>
          <M3Button tone="text" onClick={revealNsfw}>
            Mostrar
          </M3Button>
          <BarButton icon={X} label="Descartar aviso" onClick={() => nsfwNoticeStore.set({ ...nsfwNoticeStore.get(), [type]: hiddenNsfw })} />
        </div>
      )}

      <div ref={scroller} {...swipe} className="k-scroll min-h-0 flex-1 overflow-x-hidden overflow-y-auto">
        {library.error ? (
          <KaomojiEmpty face="(>_<)" title={`No se pudo leer la biblioteca: ${library.error}`}>
            <M3Button icon={RotateCw} onClick={library.reload}>
              Reintentar
            </M3Button>
          </KaomojiEmpty>
        ) : loading ? (
          <div aria-label="Cargando biblioteca" className="grid p-1 md:p-2" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
            {Array.from({ length: 12 }, (_, i) => (
              <div key={i} className="p-1">
                <div className="aspect-[2/3] animate-pulse rounded-[4px] bg-(--m-container)" />
              </div>
            ))}
          </div>
        ) : entries.length === 0 && hiddenNsfw > 0 ? (
          <KaomojiEmpty face={face} title={`${hiddenNsfwText}. Puedes volver a ocultarlas en Ajustes → Explorar.`}>
            <M3Button icon={Eye} onClick={revealNsfw}>
              {hiddenNsfw === 1 ? 'Mostrar obra' : 'Mostrar obras'}
            </M3Button>
            <M3Button tone="text" onClick={() => openSettings('browse')}>
              Abrir ajuste
            </M3Button>
          </KaomojiEmpty>
        ) : entries.length === 0 && isArriving() ? (
          <KaomojiEmpty
            face={face}
            title={syncing || !syncError ? 'Tu biblioteca está llegando desde tu cuenta. Puede tardar un poco.' : `Tu biblioteca no ha terminado de llegar: ${syncError}`}
          >
            <M3Button icon={RotateCw} disabled={syncing} onClick={() => void runFullSync()}>
              {syncing ? 'Sincronizando…' : 'Sincronizar ahora'}
            </M3Button>
          </KaomojiEmpty>
        ) : entries.length === 0 ? (
          <KaomojiEmpty face={face} title="Tu biblioteca está vacía">
            <M3Button icon={Compass} onClick={() => navigate('browse')}>
              Explorar
            </M3Button>
            <M3Button icon={ArchiveRestore} tone="text" onClick={() => (onRestoreBackup ? onRestoreBackup() : openSettings('backup'))}>
              Restaurar copia
            </M3Button>
          </KaomojiEmpty>
        ) : visible.length === 0 ? (
          <KaomojiEmpty
            face={face}
            title={
              search
                ? `Nada coincide con «${search}»`
                : onlyDownloaded && downloadsError
                  ? `No se pudieron leer las descargas: ${downloadsError}`
                  : onlyDownloaded
                    ? 'No tienes nada descargado aquí'
                    : filtering
                      ? 'Ninguna obra cumple los filtros'
                      : 'Esta categoría está vacía'
            }
          >
            {search ? (
              <M3Button icon={Compass} onClick={() => searchInBrowse(search.trim())}>
                Buscar en Explorar
              </M3Button>
            ) : (
              filtering && <M3Button onClick={() => filterStore.set(NO_FILTERS)}>Quitar filtros</M3Button>
            )}
          </KaomojiEmpty>
        ) : (
          <div className={prefs.displayMode === 'list' ? 'py-1 pb-20' : 'p-1 pb-20 md:p-2 md:pb-20'}>
            <VirtualList
              label={`${TITLES[type]}: ${showTabs && tab !== ALL_TAB ? tab : 'todos'}`}
              count={visible.length}
              columns={columns}
              estimate={prefs.displayMode === 'list' ? 56 : (width / columns) * 1.5}
              layoutKey={prefs.displayMode}
              resetKey={`${type}|${tab}|${wanted}`}
              arrowKeys
              keyOf={(i) => visible[i].mediaId}
              renderItem={(i) => {
                const e = visible[i];
                return (
                  <LibraryItem
                    entry={e}
                    display={prefs.displayMode}
                    unread={prefs.showUnreadBadge ? (unreadOf.get(e.mediaId) ?? 0) : 0}
                    downloaded={prefs.showDownloadBadge ? (downloadedOf.get(e.mediaId) ?? 0) : 0}
                    onOpen={open}
                    onPress={press}
                  />
                );
              }}
            />
          </div>
        )}
      </div>

      <RefreshSnackbar />

      {active && sheetOpen && <DisplaySheet sortKey={sortKey} lockDownloaded={onlyDownloaded} onClose={() => setSheetOpen(false)} />}
      {active && overflow && (
        <Menu
          label="Más opciones"
          anchor={overflow}
          onClose={() => setOverflow(null)}
          items={[
            { label: 'Actualizar biblioteca', onClick: update },
            {
              label: 'Abrir aleatorio',
              onClick: () => {
                if (visible.length) open(visible[Math.floor(Math.random() * visible.length)]);
                else toast('No hay obras que abrir');
              },
            },
            { label: 'Gestionar categorías', onClick: manageCategories },
          ]}
        />
      )}
      {active &&
        pressed &&
        (isMobile ? (
          <Sheet label={pressed.entry.title} title={<span className="line-clamp-2">{pressed.entry.title}</span>} onClose={() => setPressed(null)}>
            <div className="px-2">
              {itemActions(pressed.entry).map((item) => (
                <MenuRow key={item.label} item={item} onClose={() => setPressed(null)} />
              ))}
            </div>
          </Sheet>
        ) : (
          <Menu label={pressed.entry.title} anchor={pressed.at} items={itemActions(pressed.entry)} onClose={() => setPressed(null)} />
        ))}
      {active && categoryFor && (
        <CategoryPicker
          type={categoryFor.type}
          value={categoryName(categoryFor.category)}
          onClose={() => setCategoryFor(null)}
          onManage={manageCategories}
          onPick={(name) => {
            const target = categoryFor;
            if (name !== categoryName(target.category)) {
              void run(() => api().setLibraryCategory(target.mediaId, categoryValue(name)), `«${target.title}» movido a ${name}`);
            }
          }}
        />
      )}
      {active && removing && (
        <Sheet
          label="Quitar de la biblioteca"
          title="¿Quitar de la biblioteca?"
          onClose={() => setRemoving(null)}
          footer={
            <>
              <M3Button tone="text" onClick={() => setRemoving(null)}>
                Cancelar
              </M3Button>
              <M3Button
                tone="danger"
                onClick={() => {
                  const target = removing;
                  setRemoving(null);
                  void run(() => api().removeFromLibrary(target.mediaId), `«${target.title}» quitado de la biblioteca`);
                }}
              >
                Quitar
              </M3Button>
            </>
          }
        >
          <p className="px-6 text-[14px] leading-5 text-(--m-on-variant)">Vas a quitar «{removing.title}» de tu biblioteca. Tu progreso se conserva.</p>
        </Sheet>
      )}
    </div>
  );
}

/* ───────────────────────── Items ───────────────────────── */

function Badges({ unread, downloaded, type }: { unread: number; downloaded: number; type: MediaType }) {
  if (!unread && !downloaded) return null;
  return (
    <span className="flex shrink-0 overflow-hidden rounded-[4px] text-[12px] leading-[18px] font-medium">
      {downloaded > 0 && (
        <span title={`${downloaded} descargados`} className="bg-(--m-tertiary) px-1 text-(--m-on-tertiary)">
          {downloaded}
        </span>
      )}
      {unread > 0 && (
        <span title={`${unread} sin ${type === 'manga' ? 'leer' : 'ver'}`} className="bg-(--m-primary) px-1 text-(--m-on-primary)">
          {unread}
        </span>
      )}
    </span>
  );
}

const LibraryItem = memo(function LibraryItem({
  entry,
  display,
  unread,
  downloaded,
  onOpen,
  onPress,
}: {
  entry: LibraryEntry;
  display: LibraryDisplayMode;
  unread: number;
  downloaded: number;
  onOpen: (e: LibraryEntry) => void;
  onPress: (e: LibraryEntry, at: MenuAnchor) => void;
}) {
  const longPress = useLongPress((at) => onPress(entry, at));
  const badges = <Badges unread={unread} downloaded={downloaded} type={entry.type} />;
  const cover = { url: entry.thumbnailUrl, headers: entry.headers, sourceId: entry.sourceId, title: entry.title };
  const base = 'text-left select-none [-webkit-touch-callout:none] transition-colors hover:bg-(--m-on-surface)/8 active:bg-(--m-on-surface)/12';

  if (display === 'list') {
    return (
      <button type="button" onClick={() => onOpen(entry)} {...longPress} className={cn('flex h-14 w-full items-center gap-4 px-4', base)}>
        <Cover {...cover} className="relative size-11 shrink-0 rounded-[4px]" />
        <span className="line-clamp-2 min-w-0 flex-1 text-[14px] leading-5">{entry.title}</span>
        {badges}
      </button>
    );
  }
  return (
    <button type="button" onClick={() => onOpen(entry)} {...longPress} className={cn('flex min-w-0 flex-col rounded-lg p-1', base)}>
      <span className="relative block aspect-[2/3] w-full overflow-hidden rounded-[4px] bg-(--m-container)">
        <Cover {...cover} className="absolute inset-0 h-full w-full" />
        {display === 'compact' && (
          <>
            <span className="absolute inset-x-0 bottom-0 h-2/5 bg-gradient-to-t from-black/80 to-transparent" />
            <span className="absolute inset-x-0 bottom-0 line-clamp-2 mx-2 mb-2 text-[12px] leading-[18px] font-medium text-white [text-shadow:0_0_4px_#000]">
              {entry.title}
            </span>
          </>
        )}
        <span className="absolute top-1 left-1">{badges}</span>
      </span>
      {display === 'comfortable' && <span className="m-1 line-clamp-2 min-h-9 text-[12px] leading-[18px] font-medium">{entry.title}</span>}
    </button>
  );
});

/* ───────────────────────── Filter · sort · display sheet ───────────────────────── */

type SheetTab = 'filter' | 'sort' | 'display';

const SORTS: Array<{ key: LibrarySortKey; label: string; natural: 'asc' | 'desc' }> = [
  { key: 'title', label: 'Alfabéticamente', natural: 'asc' },
  { key: 'recent', label: 'Actividad reciente', natural: 'desc' },
  { key: 'unread', label: 'Cantidad sin leer o sin ver', natural: 'desc' },
  { key: 'added', label: 'Fecha de adición', natural: 'desc' },
];

const DISPLAYS: Array<{ value: LibraryDisplayMode; label: string; icon: LucideIcon }> = [
  { value: 'compact', label: 'Compacta', icon: LayoutGrid },
  { value: 'comfortable', label: 'Cómoda', icon: Rows3 },
  { value: 'list', label: 'Lista', icon: LayoutList },
];

function DisplaySheet({ sortKey, lockDownloaded, onClose }: { sortKey: LibrarySortKey; lockDownloaded: boolean; onClose: () => void }) {
  const { isMobile } = useApp();
  const [tab, setTab] = useState<SheetTab>('filter');
  const [prefs, setPrefs] = usePreferences();
  const filters = filterStore.use();
  const sort = sortStore.use();
  const columnsKey = isMobile ? 'gridColumnsMobile' : 'gridColumnsDesktop';
  const columns = prefs[columnsKey];

  const setFilter = (patch: Partial<LibraryFilters>) => filterStore.set({ ...filters, ...patch });
  const chooseSort = (key: LibrarySortKey) => {
    if (key === sortKey) {
      sortStore.set({ ...sort, reversed: !sort.reversed });
      return;
    }
    sortStore.set({ byUnread: key === 'unread', reversed: false });
    if (key !== 'unread') setPrefs({ librarySort: key });
  };

  return (
    <Sheet label="Filtrar, ordenar y vista" onClose={onClose}>
      <div className="sticky top-0 z-10 bg-(--m-container-low) pt-2">
        <PrimaryTabs<SheetTab>
          label="Opciones de la biblioteca"
          value={tab}
          onChange={setTab}
          options={[
            { value: 'filter', label: 'Filtrar' },
            { value: 'sort', label: 'Ordenar' },
            { value: 'display', label: 'Vista' },
          ]}
        />
      </div>
      <div className="min-h-[260px] pt-2">
        {tab === 'filter' && (
          <>
            <TriStateRow label="Descargado" value={lockDownloaded ? 1 : filters.downloaded} locked={lockDownloaded} onChange={(downloaded) => setFilter({ downloaded })} />
            <TriStateRow label="Sin leer o sin ver" value={filters.unread} onChange={(unread) => setFilter({ unread })} />
            <TriStateRow label="Finalizado" value={filters.completed} onChange={(completed) => setFilter({ completed })} />
          </>
        )}
        {tab === 'sort' &&
          SORTS.map((s) => (
            <SortRow
              key={s.key}
              label={s.label}
              direction={s.key !== sortKey ? null : sort.reversed ? (s.natural === 'asc' ? 'desc' : 'asc') : s.natural}
              onClick={() => chooseSort(s.key)}
            />
          ))}
        {tab === 'display' && (
          <>
            <SheetHeading>Modo de vista</SheetHeading>
            <div role="radiogroup" aria-label="Modo de vista" className="flex flex-wrap gap-2 px-6">
              {DISPLAYS.map(({ value, label, icon: Icon }) => {
                const on = prefs.displayMode === value;
                return (
                  <button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    onClick={() => setPrefs({ displayMode: value })}
                    className={cn(
                      'flex h-8 items-center gap-2 rounded-lg border px-3 text-[14px] transition-colors',
                      on
                        ? 'border-transparent bg-(--m-secondary-container) text-(--m-on-secondary-container)'
                        : 'border-(--m-outline) text-(--m-on-variant) hover:bg-(--m-on-surface)/8',
                    )}
                  >
                    <Icon size={16} />
                    {label}
                  </button>
                );
              })}
            </div>
            {prefs.displayMode !== 'list' && (
              <label className="flex flex-col gap-3 px-6 pt-6 pb-4 text-[14px]">
                <span className="flex justify-between">
                  Columnas
                  <span className="text-(--m-on-variant)">{columns === 0 ? 'Automático' : columns}</span>
                </span>
                <input
                  type="range"
                  min={0}
                  max={isMobile ? 6 : 12}
                  value={columns}
                  aria-valuetext={columns === 0 ? 'Automático' : `${columns}`}
                  onChange={(e) => setPrefs({ [columnsKey]: Number(e.target.value) })}
                  className="h-6 w-full accent-(--m-primary)"
                />
              </label>
            )}
            <SheetHeading>Mostrar</SheetHeading>
            <CheckRow label="Insignia de descargas" on={prefs.showDownloadBadge} onChange={(showDownloadBadge) => setPrefs({ showDownloadBadge })} />
            <CheckRow label="Insignia de pendientes" on={prefs.showUnreadBadge} onChange={(showUnreadBadge) => setPrefs({ showUnreadBadge })} />
            <CheckRow label="Pestañas de categorías" on={prefs.showCategoryTabs} onChange={(showCategoryTabs) => setPrefs({ showCategoryTabs })} />
            <CheckRow label="Cantidad de obras por categoría" on={prefs.showItemCount} onChange={(showItemCount) => setPrefs({ showItemCount })} />
          </>
        )}
      </div>
    </Sheet>
  );
}

/** On / off row with the same checkbox as the filters. */
function CheckRow({ label, on, onChange }: { label: string; on: boolean; onChange: (on: boolean) => void }) {
  return <TriStateRow label={label} value={on ? 1 : 0} onChange={() => onChange(!on)} />;
}
