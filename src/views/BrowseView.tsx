import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, BookOpen, ChevronsUpDown, Clapperboard, Clock, Flame, Puzzle, RefreshCw, Search, X } from 'lucide-react';
import type { ExtensionHealth, ExtensionMeta, MediaItem, MediaType } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { useAsync, useStoredState } from '@/lib/hooks';
import { cn } from '@/lib/cn';
import { hostOf, langLabel } from '@/lib/format';
import { usePreference } from '@/lib/preferences';
import { PosterCard, PosterGrid, PosterSkeleton } from '@/components/PosterCard';
import { Button, EmptyState, ErrorState, LangBadge, Pill, Segmented, Spinner, TextInput } from '@/components/ui';

type Tab = 'popular' | 'latest' | 'search';

interface ListState {
  items: MediaItem[];
  page: number;
  hasNextPage: boolean;
  loading: boolean;
  error: string | null;
}

const EMPTY: ListState = { items: [], page: 0, hasNextPage: false, loading: false, error: null };

function langBucket(lang: string): 'es' | 'en' | 'other' {
  const l = lang.toLowerCase();
  if (l.startsWith('es')) return 'es';
  if (l.startsWith('en')) return 'en';
  return 'other';
}

export function BrowseView({ active }: { active: boolean }) {
  const {
    extensions,
    extensionsLoading,
    extensionsError,
    refreshExtensions,
    extensionHealth,
    pingingHealth,
    pingAllExtensions,
    mode,
    navigate,
    openDetail,
    browseIntent,
    dataVersion,
    settings,
    isMobile,
  } = useApp();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [storedSource, setStoredSource] = useStoredState<string>('browse.source', '');
  const [tab, setTab] = useState<Tab>('popular');
  const [query, setQuery] = useState('');
  const [submitted, setSubmitted] = useState('');
  const [list, setList] = useState<ListState>(EMPTY);
  const reqId = useRef(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const hideNsfwSources = usePreference('hideNsfwSources');
  const library = useAsync(() => api().getLibrary(), [dataVersion], active);
  const libraryIds = useMemo(() => new Set((library.data ?? []).map((e) => e.mediaId)), [library.data]);

  const sources = useMemo(
    () => extensions.filter((e) => e.enabled !== false && (mode === 'all' || e.type === mode) && !(hideNsfwSources && e.nsfw)),
    [extensions, mode, hideNsfwSources],
  );

  const source: ExtensionMeta | undefined = sources.find((s) => s.id === storedSource) ?? sources[0];

  // Keep stored selection valid
  useEffect(() => {
    if (source && source.id !== storedSource) setStoredSource(source.id);
  }, [source, storedSource, setStoredSource]);

  // Group: type → lang bucket (preferred languages first)
  const groups = useMemo(() => {
    const pref = settings?.preferredLangs ?? ['es', 'en'];
    const order = (b: string) => {
      const i = pref.findIndex((p) => langBucket(String(p)) === b);
      return i < 0 ? 99 : i;
    };
    const types: MediaType[] = mode === 'all' ? ['manga', 'anime'] : [mode];
    return types
      .map((type) => {
        const ofType = sources.filter((s) => s.type === type);
        const buckets = (['es', 'en', 'other'] as const)
          .map((b) => ({ bucket: b, items: ofType.filter((s) => langBucket(String(s.lang)) === b).sort((x, y) => x.name.localeCompare(y.name)) }))
          .filter((g) => g.items.length > 0)
          .sort((a, b) => order(a.bucket) - order(b.bucket));
        return { type, buckets, total: ofType.length };
      })
      .filter((g) => g.total > 0);
  }, [sources, mode, settings?.preferredLangs]);

  const fetchPage = useCallback(
    async (page: number, reset: boolean) => {
      if (!source) return;
      const id = ++reqId.current;
      setList((prev) => ({ ...(reset ? EMPTY : prev), loading: true, error: null }));
      try {
        const res =
          tab === 'search'
            ? await api().search(source.id, submitted, page)
            : tab === 'latest'
              ? await api().getLatest(source.id, page)
              : await api().getPopular(source.id, page);
        if (id !== reqId.current) return;
        setList((prev) => {
          const base = reset ? [] : prev.items;
          const seen = new Set(base.map((i) => i.id));
          const merged = [...base, ...res.items.filter((i) => !seen.has(i.id) && seen.add(i.id))];
          return { items: merged, page, hasNextPage: res.hasNextPage, loading: false, error: null };
        });
      } catch (err) {
        if (id !== reqId.current) return;
        setList((prev) => ({ ...prev, loading: false, error: errorMessage(err) }));
      }
    },
    [source, tab, submitted],
  );

  // Reset & load first page on source / tab / query change
  useEffect(() => {
    if (!source) return;
    if (tab === 'search' && !submitted) {
      reqId.current++;
      setList(EMPTY);
      return;
    }
    if (tab === 'latest' && !source.supportsLatest) {
      setTab('popular');
      return;
    }
    scrollRef.current?.scrollTo({ top: 0 });
    void fetchPage(1, true);
  }, [source?.id, tab, submitted]); // eslint-disable-line react-hooks/exhaustive-deps

  // Top-bar search intent
  useEffect(() => {
    if (!browseIntent?.query) return;
    setTab('search');
    setQuery(browseIntent.query);
    setSubmitted(browseIntent.query);
  }, [browseIntent?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps

  // Infinite scroll
  useEffect(() => {
    const el = sentinelRef.current;
    const root = scrollRef.current;
    if (!el || !root || !active) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting && list.hasNextPage && !list.loading && !list.error) {
          void fetchPage(list.page + 1, false);
        }
      },
      { root, rootMargin: '600px 0px' },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [active, list.hasNextPage, list.loading, list.error, list.page, fetchPage]);

  if (extensionsLoading && extensions.length === 0) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner size={26} />
      </div>
    );
  }

  if (extensionsError && extensions.length === 0) {
    return (
      <div className="mx-auto max-w-xl p-10">
        <ErrorState message={extensionsError} onRetry={() => refreshExtensions()} />
      </div>
    );
  }

  if (!source) {
    return (
      <div className={cn('mx-auto max-w-2xl', isMobile ? 'p-4' : 'p-10')}>
        <EmptyState
          kanji="探"
          title={mode === 'all' ? 'No hay fuentes activas' : `No hay fuentes de ${mode === 'manga' ? 'manga' : 'anime'} activas`}
          description={
            isMobile
              ? 'Activa o instala extensiones nativas de Kaniyomi desde el Hub de Extensiones.'
              : 'Activa o instala extensiones nativas de Kaniyomi desde el Hub de Extensiones, o crea la tuya en el Taller Dev.'
          }
          action={
            <>
              <Button variant="primary" icon={Puzzle} onClick={() => navigate('extensions')}>
                Abrir Extensiones
              </Button>
              {!isMobile && <Button onClick={() => navigate('studio')}>Ir al Taller Dev</Button>}
            </>
          }
        />
      </div>
    );
  }

  const submitSearch = () => {
    const q = query.trim();
    setTab('search');
    setSubmitted(q);
  };


  const tabOptions = [
    { value: 'popular' as Tab, label: 'Populares', icon: Flame },
    ...(source.supportsLatest ? [{ value: 'latest' as Tab, label: 'Recientes', icon: Clock }] : []),
    { value: 'search' as Tab, label: 'Buscar', icon: Search },
  ];
  const onTabChange = (t: Tab) => {
    setTab(t);
    if (t === 'search') {
      searchRef.current?.focus();
      if (query.trim()) setSubmitted(query.trim());
    }
  };
  const clearQuery = () => {
    setQuery('');
    if (tab === 'search') {
      setSubmitted('');
      setTab('popular');
    }
  };

  const body = (
    <>
    {tab === 'search' && !submitted ? (
      <EmptyState
        compact
        kanji="検"
        title={`Busca en ${source.name}`}
        description={`Escribe un título y pulsa Enter. La búsqueda se ejecuta en vivo contra ${hostOf(source.baseUrl)} (${langLabel(source.lang)}).`}
      />
    ) : list.error && list.items.length === 0 ? (
      <ErrorState message={list.error} onRetry={() => fetchPage(1, true)} />
    ) : list.loading && list.items.length === 0 ? (
      <PosterGrid>
        {Array.from({ length: 18 }).map((_, i) => (
          <PosterSkeleton key={i} />
        ))}
      </PosterGrid>
    ) : list.items.length === 0 ? (
      <EmptyState
        compact
        title="Sin resultados"
        description={tab === 'search' ? `La fuente no devolvió nada para «${submitted}».` : 'Esta fuente no devolvió obras.'}
        action={
          <Button size="sm" icon={RefreshCw} onClick={() => fetchPage(1, true)}>
            Volver a cargar
          </Button>
        }
      />
    ) : (
      <>
        <PosterGrid>
          {list.items.map((item, i) => (
            <PosterCard
              key={item.id}
              index={i % 24}
              title={item.title}
              type={item.type}
              thumbnailUrl={item.thumbnailUrl}
              headers={item.headers}
              sourceId={item.sourceId}
              inLibrary={libraryIds.has(item.id)}
              subtitle={item.author}
              onClick={() => openDetail({ sourceId: item.sourceId, url: item.url, seed: item })}
            />
          ))}
          {list.loading &&
            Array.from({ length: 6 }).map((_, i) => <PosterSkeleton key={`sk-${i}`} />)}
        </PosterGrid>
        <div ref={sentinelRef} className="h-px" />
        <div className="mt-10 flex justify-center">
          {list.error ? (
            <ErrorState compact message={list.error} onRetry={() => fetchPage(list.page + 1, false)} />
          ) : list.hasNextPage ? (
            <Button loading={list.loading} onClick={() => fetchPage(list.page + 1, false)}>
              Cargar más
            </Button>
          ) : (
            <span className="font-mono text-[11px] text-faint">— fin del catálogo —</span>
          )}
        </div>
      </>
    )}
    </>
  );

  if (isMobile) {
    const health = extensionHealth[source.id];
    return (
      <div className="flex h-full flex-col">
        <div ref={scrollRef} className="k-scroll relative min-h-0 flex-1 overflow-y-auto">
          <div className="sticky top-0 z-10 flex flex-col gap-2.5 border-b border-line bg-canvas/95 px-4 pt-3 pb-3">
            {/* Active source selector → opens the slide-over drawer */}
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              className="flex w-full items-center gap-3 rounded-2xl border border-line bg-panel px-3 py-2.5 text-left transition-colors active:bg-card"
              aria-label={`Fuente activa: ${source.name}. Cambiar fuente`}
            >
              <span className="relative shrink-0">
                <SourceGlyph ext={source} active />
                <HealthDot health={health} className="absolute -right-0.5 -bottom-0.5 ring-2 ring-panel" />
              </span>
              <span className="flex min-w-0 flex-1 flex-col leading-tight">
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-display text-[15px] font-semibold text-bone">{source.name}</span>
                  {source.nsfw && <Pill tone="danger">+18</Pill>}
                </span>
                <span className="truncate font-mono text-[11px] text-faint">
                  {hostOf(source.baseUrl)}
                  {health?.status === 'online' ? ` · ${health.latencyMs}ms` : ''}
                </span>
              </span>
              <LangBadge lang={source.lang} />
              <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-crab/12 text-glow">
                <ChevronsUpDown size={16} />
              </span>
            </button>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                submitSearch();
                searchRef.current?.blur();
              }}
            >
              <TextInput
                ref={searchRef}
                icon={Search}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                enterKeyHint="search"
                placeholder={`Buscar en ${source.name}…`}
                className="h-10 w-full rounded-xl"
                trailing={
                  query ? (
                    <button type="button" onClick={clearQuery} className="-mr-1 flex size-8 items-center justify-center text-faint" aria-label="Limpiar">
                      <X size={15} />
                    </button>
                  ) : null
                }
              />
            </form>
            <div className="flex items-center gap-2">
              <Segmented<Tab> value={tab} onChange={onTabChange} options={tabOptions} className="max-w-full overflow-x-auto [scrollbar-width:none]" />
            </div>
            {tab === 'search' && submitted && (
              <span className="truncate text-[12.5px] text-muted">
                Resultados para <span className="font-semibold text-glow">«{submitted}»</span>
              </span>
            )}
          </div>
          <div className="px-4 pt-4 pb-8">{body}</div>
        </div>

        {drawerOpen && (
          <div className="fixed inset-0 z-[60] flex">
            <div className="absolute inset-0 animate-fade-in bg-black/65" onClick={() => setDrawerOpen(false)} />
            <aside
              role="dialog"
              aria-modal="true"
              aria-label="Elegir fuente"
              className="animate-drawer-in relative flex h-full w-[86%] max-w-[340px] flex-col border-r border-line bg-panel pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] shadow-float"
            >
              <div className="flex items-center gap-2 border-b border-line py-2 pr-2 pl-4">
                <span className="flex-1 font-display text-[17px] font-semibold text-bone">Fuentes</span>
                <button
                  onClick={() => void pingAllExtensions()}
                  className="flex size-10 items-center justify-center rounded-full text-faint active:bg-white/[0.06]"
                  aria-label="Ping extensiones"
                >
                  <Activity size={17} className={pingingHealth ? 'animate-pulse text-crab' : undefined} />
                </button>
                <button
                  onClick={() => refreshExtensions(true)}
                  className="flex size-10 items-center justify-center rounded-full text-faint active:bg-white/[0.06]"
                  aria-label="Recargar extensiones"
                >
                  <RefreshCw size={17} className={extensionsLoading ? 'animate-spin' : undefined} />
                </button>
                <button
                  onClick={() => setDrawerOpen(false)}
                  className="flex size-10 items-center justify-center rounded-full text-muted active:bg-white/[0.06]"
                  aria-label="Cerrar"
                >
                  <X size={19} />
                </button>
              </div>
              <div className="k-scroll flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-3 py-4">
                <SourceGroups
                  groups={groups}
                  selectedId={source.id}
                  touch
                  onPick={(id) => {
                    setStoredSource(id);
                    setDrawerOpen(false);
                  }}
                />
              </div>
            </aside>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="flex h-full">
      {/* Source rail */}
      <aside className="k-scroll flex w-[264px] shrink-0 flex-col gap-5 overflow-y-auto border-r border-line bg-panel/40 px-3 py-5">
        <div className="flex items-center justify-between px-2">
          <span className="text-[10.5px] font-semibold uppercase tracking-[0.16em] text-faint">Fuentes</span>
          <div className="flex items-center gap-2">
            <button
              onClick={() => void pingAllExtensions()}
              title="Probar estado de todas las extensiones (auto cada 60s)"
              className="text-faint transition-colors hover:text-jade"
              aria-label="Ping extensiones"
            >
              <Activity size={13} className={pingingHealth ? 'animate-pulse text-crab' : undefined} />
            </button>
            <button
              onClick={() => refreshExtensions(true)}
              title="Recargar extensiones"
              className="text-faint transition-colors hover:text-glow"
              aria-label="Recargar extensiones"
            >
              <RefreshCw size={13} className={extensionsLoading ? 'animate-spin' : undefined} />
            </button>
          </div>
        </div>
        <SourceGroups groups={groups} selectedId={source.id} onPick={setStoredSource} />
      </aside>

      {/* Content */}
      <div ref={scrollRef} className="k-scroll relative min-w-0 flex-1 overflow-y-auto">
        <div className="sticky top-0 z-10 border-b border-line bg-canvas/95 px-8 pt-6 pb-4">
          <div className="flex flex-wrap items-end justify-between gap-4">
            <div className="flex min-w-0 items-center gap-3.5">
              <SourceGlyph ext={source} active large />
              <div className="flex min-w-0 flex-col gap-1">
                <div className="flex items-center gap-2">
                  <h1 className="truncate font-display text-2xl font-semibold text-bone">{source.name}</h1>
                  <LangBadge lang={source.lang} />
                  <Pill mono>v{source.version}</Pill>
                  {source.nsfw && <Pill tone="danger">+18</Pill>}
                  {source.sourceOrigin === 'suwayomi' && <Pill tone="amber">Suwayomi</Pill>}
                  <HealthPill health={extensionHealth[source.id]} />
                </div>
                <span className="truncate font-mono text-[11.5px] text-faint">{hostOf(source.baseUrl)}</span>
              </div>
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                submitSearch();
              }}
            >
              <TextInput
                ref={searchRef}
                icon={Search}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder={`Buscar en ${source.name}…`}
                className="w-[320px]"
                trailing={
                  query ? (
                    <button
                      type="button"
                      onClick={() => {
                        setQuery('');
                        if (tab === 'search') {
                          setSubmitted('');
                          setTab('popular');
                        }
                      }}
                      className="text-faint hover:text-bone"
                      aria-label="Limpiar"
                    >
                      <X size={14} />
                    </button>
                  ) : null
                }
              />
            </form>
          </div>
          <div className="mt-4 flex items-center gap-3">
            <Segmented<Tab>
              value={tab}
              onChange={(t) => {
                setTab(t);
                if (t === 'search') {
                  searchRef.current?.focus();
                  if (query.trim()) setSubmitted(query.trim());
                }
              }}
              options={[
                { value: 'popular', label: 'Populares', icon: Flame },
                ...(source.supportsLatest ? [{ value: 'latest' as Tab, label: 'Recientes', icon: Clock }] : []),
                { value: 'search', label: 'Buscar', icon: Search },
              ]}
            />
            {tab === 'search' && submitted && (
              <span className="text-[13px] text-muted">
                Resultados para <span className="font-semibold text-glow">«{submitted}»</span>
              </span>
            )}
            <div className="flex-1" />
            {list.items.length > 0 && (
              <span className="font-mono text-[11px] text-faint">
                {list.items.length} obras · pág. {list.page}
              </span>
            )}
          </div>
        </div>

        <div className="px-8 pt-6 pb-16">
          {body}
        </div>
      </div>
    </div>
  );
}

type SourceGroup = {
  type: MediaType;
  total: number;
  buckets: Array<{ bucket: 'es' | 'en' | 'other'; items: ExtensionMeta[] }>;
};

/** Sources grouped by type → language bucket (desktop rail and mobile drawer). */
function SourceGroups({
  groups,
  selectedId,
  onPick,
  touch,
}: {
  groups: SourceGroup[];
  selectedId: string;
  onPick: (id: string) => void;
  touch?: boolean;
}) {
  const { extensionHealth } = useApp();
  return (
    <>
    {groups.map((g) => (
      <div key={g.type} className="flex flex-col gap-2">
        <div className="flex items-center gap-2 px-2">
          {g.type === 'manga' ? <BookOpen size={14} className="text-crab" /> : <Clapperboard size={14} className="text-crab" />}
          <span className="font-display text-[13px] font-semibold text-bone">{g.type === 'manga' ? 'Manga' : 'Anime'}</span>
          <span className="font-mono text-[10px] text-faint">{g.total}</span>
        </div>
        {g.buckets.map((b) => (
          <div key={b.bucket} className="flex flex-col gap-0.5">
            <span className="px-2 pt-1 pb-0.5 font-mono text-[10px] tracking-wider text-faint">
              {b.bucket === 'es' ? 'ESPAÑOL' : b.bucket === 'en' ? 'ENGLISH' : 'MULTI / OTROS'}
            </span>
            {b.items.map((s) => {
              const sel = s.id === selectedId;
              const health = extensionHealth[s.id];
              return (
                <button
                  key={s.id}
                  onClick={() => onPick(s.id)}
                  className={cn(
                    'group flex items-center gap-2 rounded-lg px-2 text-left transition-colors',
                    touch ? 'min-h-11 gap-3 py-2' : 'py-1.5',
                    sel ? 'bg-card ring-1 ring-crab/30' : touch ? 'active:bg-white/[0.05]' : 'hover:bg-white/[0.03]',
                  )}
                >
                  <span className="relative shrink-0">
                    <SourceGlyph ext={s} active={sel} />
                    <HealthDot health={health} className="absolute -right-0.5 -bottom-0.5 ring-2 ring-panel" />
                  </span>
                  <span className={cn('min-w-0 flex-1 truncate', touch ? 'text-[14px]' : 'text-[13px]', sel ? 'font-semibold text-bone' : 'text-muted group-hover:text-bone')}>
                    {s.name}
                  </span>
                  <LangBadge lang={s.lang} />
                </button>
              );
            })}
          </div>
        ))}
      </div>
    ))}
    </>
  );
}

function HealthDot({ health, className }: { health?: ExtensionHealth; className?: string }) {
  const status = health?.status ?? 'unknown';
  const color =
    status === 'online'
      ? 'bg-jade'
      : status === 'degraded'
        ? 'bg-amber'
        : status === 'offline'
          ? 'bg-danger'
          : 'bg-faint/60';
  const label = health?.message ?? 'Comprobando estado…';
  return (
    <span
      title={label}
      aria-label={label}
      className={cn('inline-block size-2 rounded-full', color, className)}
    />
  );
}

function HealthPill({ health }: { health?: ExtensionHealth }) {
  if (!health) return null;
  const tone =
    health.status === 'online'
      ? 'jade'
      : health.status === 'degraded'
        ? 'amber'
        : health.status === 'offline'
          ? 'danger'
          : 'neutral';
  const text =
    health.status === 'online'
      ? `Activa · ${health.latencyMs}ms`
      : health.status === 'degraded'
        ? health.message || 'Restringida'
        : health.status === 'offline'
          ? health.message || 'Caída'
          : 'Sin comprobar';
  return (
    <Pill tone={tone} mono>
      <span className="inline-flex items-center gap-1.5">
        <HealthDot health={health} className="size-1.5" />
        {text}
      </span>
    </Pill>
  );
}

function SourceGlyph({ ext, active, large }: { ext: ExtensionMeta; active?: boolean; large?: boolean }) {
  const { imageUrl, isDesktop, appInfo } = useApp();
  const proxyReady = !isDesktop || Boolean(appInfo?.proxyBaseUrl);
  const src = ext.iconUrl && proxyReady ? imageUrl(ext.iconUrl, undefined, ext.id) : '';
  const [failed, setFailed] = useState(false);
  const [prevSrc, setPrevSrc] = useState(src);
  if (src !== prevSrc) {
    setPrevSrc(src);
    setFailed(false);
  }
  const size = large ? 'size-12 rounded-xl text-lg' : 'size-7 rounded-md text-[11px]';
  if (src && !failed) {
    return (
      <img
        src={src}
        alt=""
        loading="eager"
        onError={() => setFailed(true)}
        className={cn('shrink-0 border border-line bg-card object-cover', size)}
      />
    );
  }
  return (
    <span
      className={cn(
        'flex shrink-0 items-center justify-center border font-display font-bold',
        size,
        active ? 'border-crab/40 bg-crab/15 text-glow' : 'border-line bg-card text-muted',
      )}
    >
      {ext.name.slice(0, 2).toUpperCase()}
    </span>
  );
}

export { HealthDot, HealthPill, SourceGlyph };
