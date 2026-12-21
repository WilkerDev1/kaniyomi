/**
 * Explorar (Aniyomi «Browse»): Fuentes, Extensiones y Migrar, each for anime and manga.
 *
 * Props: `active` (as every view) and the optional `initialTab`.
 * The view draws its own top app bar, so on mobile the shell should not render `TopBar` above it.
 *
 * `browseIntent` (AppContext): `{ sourceId, query? }` opens that catalogue; `{ query }` searches in
 * the open catalogue, or in every enabled source when none is open.
 * From outside, `openSourceInBrowse(id, tab)` + `navigate('browse')` opens a catalogue too.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, CircleHelp, ExternalLink, Filter, Pin, RefreshCw, Search, Settings } from 'lucide-react';
import type { ExtensionMeta, MediaItem, MediaType } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { isTypingTarget, useAsync, useStoredState } from '@/lib/hooks';
import { cn } from '@/lib/cn';
import { useSwipeTabs } from '@/lib/swipeTabs';
import { usePreferences } from '@/lib/preferences';
import { protectedLast } from '@/lib/migrationSearch';
import { classifyError, cooldownExplanation, searchProblem } from '@/lib/sourceHealth';
import { needsSettings } from '@/lib/sourceSettings';
import { Cover } from '@/components/Cover';
import { PosterCard, PosterGrid, PosterSkeleton } from '@/components/PosterCard';
import { Button, ErrorState, Spinner } from '@/components/ui';
import {
  baseLang,
  CooldownCard,
  enabledLangsStore,
  ExtensionsPanel,
  HealthDot,
  HealthPill,
  isEnabled,
  langKey,
  langName,
  LanguageFilterSheet,
  ListNote,
  M3Button,
  M3Chip,
  M3Dialog,
  M3IconButton,
  M3Menu,
  M3SearchBar,
  M3Tabs,
  M3TopBar,
  openSourceStore,
  OriginBadge,
  pinnedStore,
  RepoManagerDialog,
  SectionHeader,
  SourceGlyph,
  spokenName,
  SuwayomiDialog,
  useExtensionInstaller,
  useLangFilterActive,
  useStore,
  type CatalogTab,
} from './ExtensionsView';
import { MigrateView, PausedResult, useMultiSearch } from './MigrateView';
import { useStableRows } from './migration/common';
import { SourceSettingsScreen } from './SourceSettingsScreen';

export { HealthDot, HealthPill, SourceGlyph };

export type BrowseTab = 'anime-sources' | 'manga-sources' | 'anime-extensions' | 'manga-extensions' | 'anime-migrate' | 'manga-migrate';

const TABS: Array<{ value: BrowseTab; label: string }> = [
  { value: 'anime-sources', label: 'Fuentes Anime' },
  { value: 'manga-sources', label: 'Fuentes Manga' },
  { value: 'anime-extensions', label: 'Extensiones Anime' },
  { value: 'manga-extensions', label: 'Extensiones Manga' },
  { value: 'anime-migrate', label: 'Migrar Anime' },
  { value: 'manga-migrate', label: 'Migrar Manga' },
];

/** Material «travel_explore», the global search icon of Aniyomi. */
function GlobalSearchIcon({ size = 24, className }: { size?: number; className?: string }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="currentColor" aria-hidden className={className}>
      <path d="M19.3 16.9c.4-.7.7-1.5.7-2.4 0-2.5-2-4.5-4.5-4.5S11 12 11 14.5s2 4.5 4.5 4.5c.9 0 1.7-.3 2.4-.7l3.2 3.2 1.4-1.4-3.2-3.2zm-3.8.1c-1.4 0-2.5-1.1-2.5-2.5s1.1-2.5 2.5-2.5 2.5 1.1 2.5 2.5-1.1 2.5-2.5 2.5zM12 20v2C6.48 22 2 17.52 2 12S6.48 2 12 2c4.84 0 8.87 3.44 9.8 8h-2.07c-.64-2.46-2.4-4.47-4.73-5.41V5c0 1.1-.9 2-2 2h-2v2c0 .55-.45 1-1 1H8v2h2v3H9l-4.79-4.79C4.08 10.79 4 11.38 4 12c0 4.41 3.59 8 8 8z" />
    </svg>
  );
}

const TAB_VALUES = TABS.map((t) => t.value);

interface OpenCatalog {
  sourceId: string;
  tab: CatalogTab;
  query: string;
  nonce: number;
}

interface Reconfigured {
  sourceId: string;
  count: number;
}

export function BrowseView({ active, initialTab }: { active: boolean; initialTab?: BrowseTab }) {
  const { mode, browseIntent, pingAllExtensions, pingingHealth, extensions, dataVersion, detail } = useApp();
  const [storedTab, setTab] = useStoredState<BrowseTab>('browse.tab', initialTab ?? (mode === 'manga' ? 'manga-sources' : 'anime-sources'));
  const tab = TABS.some((t) => t.value === storedTab) ? storedTab : 'anime-sources';
  const [mediaType, section] = tab.split('-') as [MediaType, 'sources' | 'extensions' | 'migrate'];

  const panelRef = useRef<HTMLDivElement>(null);
  const swipe = useSwipeTabs({ ref: panelRef, values: TAB_VALUES, value: tab, onChange: setTab });

  const [catalog, setCatalog] = useState<OpenCatalog | null>(null);
  const [globalQuery, setGlobalQuery] = useState<{ query: string; nonce: number } | null>(null);
  const [extQuery, setExtQuery] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'repos' | 'suwayomi' | 'filter' | 'help' | null>(null);
  const filterActive = useLangFilterActive();
  const installer = useExtensionInstaller();
  const nonce = useRef(0);

  const library = useAsync(() => api().getLibrary(), [dataVersion], active);
  const libraryIds = useMemo(() => new Set((library.data ?? []).map((e) => e.mediaId)), [library.data]);

  const openCatalog = useCallback((sourceId: string, catalogTab: CatalogTab = 'popular', query = '') => {
    setCatalog({ sourceId, tab: catalogTab, query, nonce: ++nonce.current });
  }, []);
  const source = catalog ? extensions.find((e) => e.id === catalog.sourceId && isEnabled(e)) : undefined;

  const [settingsId, setSettingsId] = useState<string | null>(null);
  const settingsSource = settingsId ? extensions.find((e) => e.id === settingsId) : undefined;
  /** The last source whose settings changed: what it showed before is out of date. */
  const [reconfigured, setReconfigured] = useState<Reconfigured>({ sourceId: '', count: 0 });
  const closeSettings = useCallback(
    (changed: boolean) => {
      if (changed && settingsId) setReconfigured((r) => ({ sourceId: settingsId, count: r.count + 1 }));
      setSettingsId(null);
    },
    [settingsId],
  );

  // An uninstalled source closes its catalogue for good instead of popping up again on reinstall.
  useEffect(() => {
    if (catalog && !source && extensions.length > 0) setCatalog(null);
  }, [catalog, source, extensions.length]);

  // Requests from other screens (standalone Extensiones, Wave 2 deep links).
  const request = useStore(openSourceStore);
  useEffect(() => {
    if (!request) return;
    openCatalog(request.sourceId, request.tab);
    openSourceStore.set(null);
  }, [request, openCatalog]);

  useEffect(() => {
    if (!browseIntent) return;
    const query = browseIntent.query?.trim() ?? '';
    const target = browseIntent.sourceId ?? source?.id;
    if (target) openCatalog(target, query ? 'search' : 'popular', query);
    else if (query) setGlobalQuery({ query, nonce: ++nonce.current });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [browseIntent?.nonce]);

  // Escape walks back like the arrow; dialogs and the detail screen handle it first.
  // (The system Back button is wired in the headers: M3TopBar and M3SearchBar.)
  const searchingExtensions = section === 'extensions' && extQuery !== null;
  useEffect(() => {
    if (!active || detail || !(source || globalQuery || searchingExtensions)) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || isTypingTarget(e.target)) return;
      if (source) setCatalog(null);
      else if (globalQuery) setGlobalQuery(null);
      else setExtQuery(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, detail, source, globalQuery, searchingExtensions]);

  /** Where Migrar puts the titles of a source: over this whole screen, which is out of reach meanwhile. */
  const [migrateLayer, setMigrateLayer] = useState<HTMLElement | null>(null);
  const [migrating, setMigrating] = useState(false);

  const covered = Boolean(source || globalQuery || settingsSource || migrating);

  return (
    <div className="relative isolate h-full overflow-x-clip bg-(--md-surface) text-(--md-on-surface)">
      <div className="flex h-full flex-col" inert={covered}>
        {section === 'extensions' && extQuery !== null ? (
          <M3SearchBar value={extQuery} onChange={setExtQuery} onBack={() => setExtQuery(null)} placeholder="Buscar extensiones…" />
        ) : (
          <M3TopBar title="Explorar">
            <M3IconButton icon={GlobalSearchIcon} size={24} label="Búsqueda global" onClick={() => setGlobalQuery({ query: '', nonce: ++nonce.current })} />
            {section !== 'migrate' && <M3IconButton icon={Filter} label="Filtrar idiomas" active={filterActive} className={filterActive ? '[&_svg]:fill-current' : undefined} onClick={() => setDialog('filter')} />}
            {section === 'extensions' && <M3IconButton icon={Search} label="Buscar extensiones" onClick={() => setExtQuery('')} />}
            {section === 'migrate' && <M3IconButton icon={CircleHelp} label="Cómo funciona la migración" onClick={() => setDialog('help')} />}
            <M3Menu
              items={[
                { label: 'Filtrar idiomas', onClick: () => setDialog('filter') },
                { label: 'Repositorios de extensiones', onClick: () => setDialog('repos') },
                { label: pingingHealth ? 'Probando conexión…' : 'Probar conexión', onClick: () => void pingAllExtensions() },
                { label: 'Puente Suwayomi', onClick: () => setDialog('suwayomi') },
                { label: 'Importar .ts/.js', onClick: installer.pickFile },
              ]}
            />
          </M3TopBar>
        )}
        <M3Tabs<BrowseTab> label="Secciones de Explorar" tabs={TABS} value={tab} onChange={setTab} />
        <div key={tab} ref={panelRef} {...swipe} role="tabpanel" aria-label={TABS.find((t) => t.value === tab)?.label} className="k-scroll min-h-0 flex-1 overflow-y-auto">
          {section === 'sources' && <SourcesPanel mediaType={mediaType} onOpen={openCatalog} onExtensions={() => setTab(`${mediaType}-extensions`)} onFilter={() => setDialog('filter')} />}
          {section === 'extensions' && <ExtensionsPanel mediaType={mediaType} query={extQuery ?? ''} installer={installer} onFilter={() => setDialog('filter')} onOpenSource={openCatalog} onSourceSettings={setSettingsId} />}
          {section === 'migrate' && <MigrateView mediaType={mediaType} active={active} layer={migrateLayer} onLayer={setMigrating} />}
        </div>
      </div>

      <div ref={setMigrateLayer} className="contents" inert={Boolean(source || globalQuery || settingsSource)} />

      {globalQuery && (
        <GlobalSearchScreen
          key={`g${globalQuery.nonce}`}
          initialQuery={globalQuery.query}
          inert={Boolean(source || settingsSource)}
          libraryIds={libraryIds}
          reconfigured={reconfigured}
          onSettings={setSettingsId}
          onBack={() => setGlobalQuery(null)}
          onOpenSource={(id, q) => openCatalog(id, 'search', q)}
        />
      )}
      {catalog && source && (
        <CatalogScreen
          key={`c${catalog.nonce}`}
          source={source}
          initialTab={catalog.tab}
          initialQuery={catalog.query}
          active={active}
          inert={Boolean(settingsSource)}
          libraryIds={libraryIds}
          reconfigured={reconfigured.sourceId === source.id ? reconfigured.count : 0}
          onSettings={() => setSettingsId(source.id)}
          onBack={() => setCatalog(null)}
        />
      )}
      {settingsSource && <SourceSettingsScreen key={settingsSource.id} source={settingsSource} onClose={closeSettings} />}

      <RepoManagerDialog open={dialog === 'repos'} onClose={() => setDialog(null)} />
      <SuwayomiDialog open={dialog === 'suwayomi'} onClose={() => setDialog(null)} />
      <LanguageFilterSheet open={dialog === 'filter'} onClose={() => setDialog(null)} />
      {installer.ui}
      <M3Dialog open={dialog === 'help'} onClose={() => setDialog(null)} title="Migrar de fuente">
        <p>Elige la fuente de origen y después uno o varios títulos. Kaniyomi los busca en tus fuentes por orden de prioridad.</p>
        <p className="mt-3">Tú decides qué se lleva: progreso, marcadores, categoría y seguimiento. El título antiguo solo se quita cuando todo lo demás se ha guardado.</p>
        <p className="mt-3">Arriba aparecen, con un triángulo, las fuentes que no tienes instaladas (por ejemplo las de una copia de Aniyomi o Mihon): esas son las que conviene migrar.</p>
      </M3Dialog>
    </div>
  );
}

/* ═════════════════════ Fuentes ═════════════════════ */

const GROUPS = ['Fijadas', 'Español', 'Inglés', 'Multi', 'Otras'] as const;

function groupOf(ext: ExtensionMeta, pinned: Set<string>): (typeof GROUPS)[number] {
  if (pinned.has(ext.id)) return 'Fijadas';
  const lang = baseLang(ext.lang);
  return lang === 'es' ? 'Español' : lang === 'en' ? 'Inglés' : lang === 'all' ? 'Multi' : 'Otras';
}

function SourcesPanel({
  mediaType,
  onOpen,
  onExtensions,
  onFilter,
}: {
  mediaType: MediaType;
  onOpen: (id: string, tab?: CatalogTab) => void;
  onExtensions: () => void;
  onFilter: () => void;
}) {
  const { extensions, extensionsLoading, extensionsError, refreshExtensions, extensionHealth } = useApp();
  const [{ hideNsfwSources }] = usePreferences();
  const pinned = useStore(pinnedStore);
  const enabledLangs = useStore(enabledLangsStore);

  const installed = useMemo(() => extensions.filter((e) => isEnabled(e) && e.type === mediaType), [extensions, mediaType]);
  const groups = useMemo(() => {
    const pins = new Set(pinned);
    const visible = installed
      .filter((e) => !(hideNsfwSources && e.nsfw) && (pins.has(e.id) || enabledLangs.includes(langKey(e.lang))))
      .sort((a, b) => a.name.localeCompare(b.name, 'es'));
    return GROUPS.map((name) => ({ name, items: visible.filter((e) => groupOf(e, pins) === name) })).filter((g) => g.items.length > 0);
  }, [installed, pinned, enabledLangs, hideNsfwSources]);

  if (extensions.length === 0 && extensionsLoading) {
    return (
      <div className="flex justify-center py-16">
        <Spinner size={26} />
      </div>
    );
  }
  if (extensions.length === 0 && extensionsError) {
    return (
      <div className="p-4">
        <ErrorState message={extensionsError} onRetry={() => refreshExtensions(true)} />
      </div>
    );
  }
  if (groups.length === 0) {
    return (
      <div className="flex flex-col items-center gap-4 px-8 py-16 text-center">
        <p className="max-w-sm text-[15px] leading-relaxed text-(--md-on-surface-variant)">
          {installed.length > 0 ? `Tus fuentes de ${mediaType} están ocultas por el filtro.` : `No tienes fuentes de ${mediaType}. Instala una extensión nativa: funcionan sin cuenta.`}
        </p>
        {installed.length > 0 ? (
          <M3Button variant="filled" onClick={onFilter}>
            Cambiar filtro
          </M3Button>
        ) : (
          <M3Button variant="filled" onClick={onExtensions}>
            Ver extensiones
          </M3Button>
        )}
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-[920px] pb-10">
      {groups.map((g) => (
        <section key={g.name} aria-label={g.name}>
          <SectionHeader>{g.name}</SectionHeader>
          <ul>
            {g.items.map((ext) => {
              const isPinned = pinned.includes(ext.id);
              return (
                <li key={ext.id} className="flex items-center pr-2 hover:bg-(--md-on-surface)/4">
                  <button type="button" onClick={() => onOpen(ext.id)} className="flex min-h-16 min-w-0 flex-1 items-center gap-4 py-2 pl-4 text-left focus-visible:-outline-offset-2">
                    <SourceGlyph ext={ext} />
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="truncate text-[15.5px] text-(--md-on-surface)">{ext.name}</span>
                      <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[12.5px] text-(--md-on-surface-variant)">
                        <span className="max-w-full truncate">{langName(ext.lang)}</span>
                        <OriginBadge ext={ext} />
                        {ext.nsfw && <span className="shrink-0 text-(--md-error)">+18</span>}
                        <HealthPill health={extensionHealth[ext.id]} />
                      </span>
                    </span>
                  </button>
                  {ext.supportsLatest && (
                    <M3Button label={`Últimos de ${spokenName(ext)}`} onClick={() => onOpen(ext.id, 'latest')}>
                      Últimos
                    </M3Button>
                  )}
                  <button
                    type="button"
                    aria-pressed={isPinned}
                    aria-label={`${isPinned ? 'Desfijar' : 'Fijar'} ${spokenName(ext)}`}
                    title={isPinned ? 'Desfijar' : 'Fijar'}
                    onClick={() => pinnedStore.set(isPinned ? pinned.filter((id) => id !== ext.id) : [...pinned, ext.id])}
                    className={cn('flex size-11 shrink-0 items-center justify-center rounded-full hover:bg-(--md-on-surface)/8', isPinned ? 'text-(--md-primary)' : 'text-(--md-on-surface-variant)')}
                  >
                    <Pin size={20} className={isPinned ? 'fill-current' : undefined} />
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

/* ═════════════════════ Source catalogue ═════════════════════ */

interface ListState {
  items: MediaItem[];
  page: number;
  hasNextPage: boolean;
  loading: boolean;
  error: string | null;
}
const EMPTY: ListState = { items: [], page: 0, hasNextPage: false, loading: false, error: null };

const OPEN_SITE = 'Abrir sitio web';

/** For the `ErrorState` of a site that asks for a check: what came back is technical, and trying again gives the same. */
const protectedWayOut = (name: string, onSite?: () => void) => ({
  title: 'Protegida por su web',
  message: cooldownExplanation(name, 'challenge', true),
  plain: true,
  action: onSite && (
    <M3Button variant="filled" icon={ExternalLink} onClick={onSite}>
      {OPEN_SITE}
    </M3Button>
  ),
});

/** For an `ErrorState` that the source's settings can solve. */
const settingsWayOut = (onSettings: () => void) => ({
  title: 'Revisa los ajustes de esta fuente',
  action: (
    <Button size="sm" variant="primary" icon={Settings} onClick={onSettings}>
      Abrir ajustes
    </Button>
  ),
});

function CatalogScreen({
  source,
  initialTab,
  initialQuery,
  active,
  inert,
  libraryIds,
  reconfigured,
  onSettings,
  onBack,
}: {
  source: ExtensionMeta;
  initialTab: CatalogTab;
  initialQuery: string;
  active: boolean;
  inert: boolean;
  libraryIds: Set<string>;
  /** Changes when the list must be asked for again, as the source has new settings. */
  reconfigured: number;
  onSettings: () => void;
  onBack: () => void;
}) {
  const { extensionHealth, openDetail, toast } = useApp();
  const [tab, setTab] = useState<CatalogTab>(initialTab === 'latest' && !source.supportsLatest ? 'popular' : initialTab);
  const [query, setQuery] = useState(initialQuery);
  const [submitted, setSubmitted] = useState(initialQuery);
  const [list, setList] = useState<ListState>(EMPTY);
  const reqId = useRef(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const idle = tab === 'search' && !submitted;
  const tabs: Array<{ value: CatalogTab; label: string }> = [
    { value: 'popular', label: 'Populares' },
    ...(source.supportsLatest ? [{ value: 'latest' as const, label: 'Últimos' }] : []),
    { value: 'search', label: 'Buscar' },
  ];
  const swipe = useSwipeTabs({ ref: scrollRef, values: tabs.map((t) => t.value), value: tab, onChange: setTab });

  const fetchPage = useCallback(
    async (page: number) => {
      const id = ++reqId.current;
      setList((prev) => ({ ...(page === 1 ? EMPTY : prev), loading: true, error: null }));
      try {
        const res =
          tab === 'search' ? await api().search(source.id, submitted, page) : tab === 'latest' ? await api().getLatest(source.id, page) : await api().getPopular(source.id, page);
        if (id !== reqId.current) return;
        setList((prev) => {
          const seen = new Set(prev.items.map((i) => i.id));
          const fresh = res.items.filter((i) => !seen.has(i.id) && seen.add(i.id));
          // A page without anything new means the source is repeating itself: stop there.
          return { items: [...prev.items, ...fresh], page, hasNextPage: res.hasNextPage && fresh.length > 0, loading: false, error: null };
        });
      } catch (err) {
        if (id === reqId.current) setList((prev) => ({ ...prev, loading: false, error: errorMessage(err) }));
      }
    },
    [source.id, tab, submitted],
  );

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
    if (idle) setList(EMPTY);
    else void fetchPage(1);
    return () => {
      reqId.current++;
    };
  }, [fetchPage, idle, reconfigured]);

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !active || !list.hasNextPage || list.loading || list.error) return;
    const io = new IntersectionObserver((entries) => entries[0]?.isIntersecting && void fetchPage(list.page + 1), { root: scrollRef.current, rootMargin: '600px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [active, list, fetchPage]);

  const menu = [
    ...(source.configurable ? [{ label: 'Ajustes de la fuente', onClick: onSettings }] : []),
    ...(/^https?:/.test(source.baseUrl) ? [{ label: OPEN_SITE, onClick: () => void api().openExternalUrl(source.baseUrl).catch((e) => toast(errorMessage(e), 'error')) }] : []),
  ];
  const paused = extensionHealth[source.id]?.status === 'cooldown';
  const nextPage = list.items.length === 0 ? 1 : list.page + 1;
  const problem = classifyError(list.error);
  const site = menu.find((m) => m.label === OPEN_SITE)?.onClick;
  const wayOut =
    source.configurable && needsSettings(list.error)
      ? settingsWayOut(onSettings)
      : problem.kind === 'blocked' && (problem.reason === 'challenge' || extensionHealth[source.id]?.protectedBySite)
        ? protectedWayOut(source.name, site)
        : undefined;

  return (
    <div className="absolute inset-0 z-[7] flex flex-col overflow-x-clip bg-(--md-surface)" inert={inert}>
      {tab === 'search' ? (
        <M3SearchBar value={query} onChange={setQuery} onSubmit={setSubmitted} onBack={onBack} autoFocus={!initialQuery} placeholder={`Buscar en ${source.name}…`} />
      ) : (
        <M3TopBar
          title={source.name}
          subtitle={
            <span className="flex items-center gap-1.5">
              {langName(source.lang)} <OriginBadge ext={source} /> <HealthPill health={extensionHealth[source.id]} />
            </span>
          }
          onBack={onBack}
        >
          <M3IconButton icon={RefreshCw} size={20} label="Recargar" spinning={list.loading} disabled={list.loading} onClick={() => void fetchPage(1)} />
          {menu.length > 0 && <M3Menu items={menu} />}
        </M3TopBar>
      )}
      <M3Tabs<CatalogTab>
        label={`Catálogo de ${spokenName(source)}`}
        value={tab}
        onChange={setTab}
        tabs={tabs}
      />
      <div ref={scrollRef} {...swipe} className="k-scroll min-h-0 flex-1 overflow-y-auto p-4 pb-10">
        {/* Retrying asks for exactly what is missing: the pause lets a single request through. */}
        <CooldownCard source={source} onRetry={idle ? undefined : () => fetchPage(nextPage)} className="mx-auto mb-4 max-w-[640px]" />
        {idle ? (
          <p className="py-16 text-center text-[14.5px] text-(--md-on-surface-variant)">Escribe un título para buscarlo en {source.name}.</p>
        ) : list.error && list.items.length === 0 ? (
          !paused && <ErrorState message={list.error} {...wayOut} onRetry={() => void fetchPage(1)} />
        ) : list.items.length === 0 && (list.loading || list.page === 0) ? (
          <PosterGrid>
            {Array.from({ length: 18 }).map((_, i) => (
              <PosterSkeleton key={i} />
            ))}
          </PosterGrid>
        ) : list.items.length === 0 ? (
          <p className="py-16 text-center text-[14.5px] text-(--md-on-surface-variant)">{tab === 'search' ? `${source.name} no tiene resultados para «${submitted}».` : `${source.name} no devolvió ningún título.`}</p>
        ) : (
          <>
            <PosterGrid>
              {list.items.map((item) => (
                <PosterCard
                  key={item.id}
                  title={item.title}
                  type={item.type}
                  thumbnailUrl={item.thumbnailUrl}
                  headers={item.headers}
                  sourceId={item.sourceId}
                  inLibrary={libraryIds.has(item.id)}
                  onClick={() => openDetail({ sourceId: item.sourceId, url: item.url, seed: item })}
                />
              ))}
              {list.loading && Array.from({ length: 6 }).map((_, i) => <PosterSkeleton key={`sk-${i}`} />)}
            </PosterGrid>
            <div ref={sentinelRef} className="h-px" />
            <div className="mt-6 flex justify-center">
              {list.error ? (
                !paused && <ErrorState compact message={list.error} {...wayOut} onRetry={() => void fetchPage(list.page + 1)} />
              ) : (
                list.hasNextPage && (
                  <M3Button variant="tonal" loading={list.loading} onClick={() => void fetchPage(list.page + 1)}>
                    Cargar más
                  </M3Button>
                )
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/* ═════════════════════ Global search ═════════════════════ */

function GlobalSearchScreen({
  initialQuery,
  inert,
  libraryIds,
  reconfigured,
  onSettings,
  onBack,
  onOpenSource,
}: {
  initialQuery: string;
  inert: boolean;
  libraryIds: Set<string>;
  reconfigured: Reconfigured;
  onSettings: (sourceId: string) => void;
  onBack: () => void;
  onOpenSource: (id: string, query: string) => void;
}) {
  const { extensions, extensionHealth, openDetail } = useApp();
  const [{ hideNsfwSources }] = usePreferences();
  const pinned = useStore(pinnedStore);
  const enabledLangs = useStore(enabledLangsStore);
  const [query, setQuery] = useState(initialQuery);
  const [submitted, setSubmitted] = useState(initialQuery);
  const [type, setType] = useState<MediaType | 'all'>('all');
  const [onlyHits, setOnlyHits] = useState(false);

  // Everything listed in «Fuentes» is searched; the chips only narrow what is shown.
  const sources = useMemo(
    () =>
      extensions
        .filter((e) => isEnabled(e) && !(hideNsfwSources && e.nsfw) && (pinned.includes(e.id) || enabledLangs.includes(langKey(e.lang))))
        .sort((a, b) => a.name.localeCompare(b.name, 'es')),
    [extensions, hideNsfwSources, pinned, enabledLangs],
  );
  const { results, retry, late } = useMultiSearch(sources, submitted);
  const seen = useRef(reconfigured.count);
  useEffect(() => {
    if (seen.current === reconfigured.count) return;
    seen.current = reconfigured.count;
    if (results[reconfigured.sourceId]) void retry(reconfigured.sourceId);
  }, [reconfigured, results, retry]);

  // Results only go under the ones already shown, so nothing moves under the finger. The rest go last, once all answered.
  const listed = useMemo(
    () => sources.filter((e) => type === 'all' || e.type === type).sort((a, b) => Number(pinned.includes(b.id)) - Number(pinned.includes(a.id))),
    [sources, type, pinned],
  );
  const listKey = `${submitted}\n${listed.map((e) => e.id).join(',')}`;
  const waiting = listed.some((e) => !results[e.id] || results[e.id].status === 'loading');
  const withHits = useStableRows(
    protectedLast(listed, (e) => late.has(e.id)).map((e) => ({ id: e.id, state: results[e.id]?.items.length ? 'hit' : !results[e.id] || results[e.id].status === 'loading' ? 'loading' : 'none' })),
    listKey,
  );
  /** The search that has ended: a source asked again afterwards stays in its place. */
  const [endedKey, setEndedKey] = useState('');
  if (submitted && !waiting && endedKey !== listKey) setEndedKey(listKey);
  const ended = endedKey === listKey;
  const rows = [
    ...withHits.flatMap((id) => listed.find((e) => e.id === id) ?? []),
    ...(ended && !onlyHits ? protectedLast(listed.filter((e) => !withHits.includes(e.id)), (e) => late.has(e.id)) : []),
  ];
  const answered = sources.filter((e) => results[e.id] && results[e.id].status !== 'loading').length;

  return (
    <div className="absolute inset-0 z-[6] flex flex-col bg-(--md-surface)" inert={inert}>
      <M3SearchBar value={query} onChange={setQuery} onSubmit={setSubmitted} onBack={onBack} autoFocus={!initialQuery} placeholder="Búsqueda global…" />
      <div className="h-[3px] shrink-0 bg-(--md-outline-variant)/50">
        {submitted && answered < sources.length && <div className="h-full bg-(--md-primary) transition-[width] duration-300" style={{ width: `${(answered / sources.length) * 100}%` }} />}
      </div>
      <div className="k-noscroll flex shrink-0 gap-2 overflow-x-auto px-4 py-3">
        {(
          [
            ['all', 'Todo'],
            ['anime', 'Anime'],
            ['manga', 'Manga'],
          ] as const
        ).map(([value, label]) => (
          <M3Chip key={value} selected={type === value} onClick={() => setType(value)}>
            {label}
          </M3Chip>
        ))}
        <M3Chip selected={onlyHits} onClick={() => setOnlyHits((v) => !v)}>
          Con resultados
        </M3Chip>
      </div>
      <div className="k-scroll min-h-0 flex-1 overflow-y-auto pb-10">
        {sources.length === 0 ? (
          <ListNote>No tienes fuentes activas. Instala alguna desde las pestañas de Extensiones.</ListNote>
        ) : !submitted ? (
          <p className="px-8 py-16 text-center text-[14.5px] text-(--md-on-surface-variant)">
            Busca un título en {sources.length === 1 ? 'tu fuente' : `tus ${sources.length} fuentes`} a la vez.
          </p>
        ) : rows.length === 0 ? (
          <ListNote>{!ended ? 'Buscando…' : `Ninguna fuente tiene resultados para «${submitted}».`}</ListNote>
        ) : (
          <>
            {rows.map((source) => {
              const result = results[source.id];
              return (
                <section key={source.id} aria-label={spokenName(source)}>
                  <button type="button" onClick={() => onOpenSource(source.id, submitted)} className="flex min-h-14 w-full items-center gap-3 px-4 text-left hover:bg-(--md-on-surface)/4 focus-visible:-outline-offset-2">
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate text-[15.5px] text-(--md-on-surface)">{source.name}</span>
                      <span className="flex items-center gap-1.5 text-[12.5px] text-(--md-on-surface-variant)">
                        {langName(source.lang)} · {source.type === 'anime' ? 'Anime' : 'Manga'}
                        <OriginBadge ext={source} />
                        {result?.status === 'paused' && extensionHealth[source.id]?.status === 'cooldown' && <HealthPill health={extensionHealth[source.id]} />}
                      </span>
                    </span>
                    <ArrowRight size={20} className="shrink-0 text-(--md-on-surface-variant)" aria-hidden />
                  </button>
                  {!result || result.status === 'loading' ? (
                    <div className="px-4 py-3">
                      <Spinner size={20} />
                    </div>
                  ) : result.status === 'paused' ? (
                    <PausedResult source={source} retry={retry} />
                  ) : result.status === 'error' ? (
                    <div className="flex items-center gap-2 px-4 pb-2 text-[13px] text-(--md-on-surface-variant)">
                      <span className="line-clamp-2 min-w-0 flex-1 break-words">{needsSettings(result.error) ? result.error : searchProblem(result.kind, undefined, result.kind === 'blocked' && extensionHealth[source.id]?.protectedBySite)}</span>
                      {source.configurable && needsSettings(result.error) ? (
                        <M3Button icon={Settings} label={`Abrir los ajustes de ${spokenName(source)}`} onClick={() => onSettings(source.id)}>
                          Ajustes
                        </M3Button>
                      ) : (
                        <M3Button icon={RefreshCw} label={`Reintentar en ${spokenName(source)}`} onClick={() => void retry(source.id)}>
                          Reintentar
                        </M3Button>
                      )}
                    </div>
                  ) : result.items.length === 0 ? (
                    <p className="px-4 pb-3 text-[13px] text-(--md-on-surface-variant)">Sin resultados</p>
                  ) : (
                    <ul className="k-noscroll flex gap-3 overflow-x-auto px-4 pt-1 pb-3">
                      {result.items.slice(0, 20).map((item) => (
                        <li key={item.id} className="w-[108px] shrink-0">
                          <button type="button" onClick={() => openDetail({ sourceId: item.sourceId, url: item.url, seed: item })} className="flex w-full flex-col gap-1.5 text-left">
                            <span className="relative block aspect-[2/3] w-full overflow-hidden rounded-lg">
                              <Cover url={item.thumbnailUrl} headers={item.headers} sourceId={item.sourceId} title={item.title} className={cn('absolute inset-0 h-full w-full', libraryIds.has(item.id) && 'opacity-50')} />
                              {libraryIds.has(item.id) && (
                                <span className="absolute top-1 left-1 rounded bg-(--md-primary) px-1.5 py-0.5 text-[10.5px] font-medium text-(--md-on-primary)">En biblioteca</span>
                              )}
                            </span>
                            <span className="line-clamp-2 text-[12.5px] leading-snug text-(--md-on-surface)">{item.title}</span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              );
            })}
            {!ended && (
              <div className="flex justify-center py-4">
                <Spinner size={20} />
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
