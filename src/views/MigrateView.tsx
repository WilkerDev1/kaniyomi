/**
 * Migrar Anime / Migrar Manga (Aniyomi «Migrate»): the entry point of source migration.
 *
 * source → its library titles (one or many) → `startMigration`, which opens the global overlay:
 * the search for one title, or mass migration for several. The core lives in `@/lib/migration`
 * and the screens in `./migration/`.
 *
 * Step 2 covers the whole host: it renders in `layer`, outside the tabs, and `onLayer` tells the host to make what
 * is under it `inert`. Otherwise screen readers would go on reading Explorar behind the titles.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, ArrowDown01, ArrowDownAZ, ArrowRightLeft, ArrowUp, Check, ListChecks, ListX, Search, TriangleAlert, X } from 'lucide-react';
import type { ExtensionMeta, LibraryEntry, MediaItem, MediaType } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api, errorMessage, sourceContext } from '@/lib/api';
import { log } from '@/lib/diagnostics';
import { useAsync, useStoredState } from '@/lib/hooks';
import { getPreferences } from '@/lib/preferences';
import { PROTECTED_TEXT, classifyError, hostGate, sourceHealth, type ErrorKind } from '@/lib/sourceHealth';
import { protectedLast } from '@/lib/migrationSearch';
import { startMigration, subjectFromEntry } from '@/lib/migration';
import { cn } from '@/lib/cn';
import { byTitle, reuseEntries, searchLibrary } from '@/lib/libraryQuery';
import { fold } from '@/lib/text';
import { Cover } from '@/components/Cover';
import { VirtualList } from '@/components/VirtualList';
import { M3ExtendedFab, M3KaomojiEmpty, m3Ripple } from '@/components/m3';
import { ErrorState, Skeleton } from '@/components/ui';
import { isEnabled, M3Button, M3IconButton, M3TopBar, RetryPausedButton, SectionHeader, SourceGlyph } from './ExtensionsView';
import { seedOf } from './UpdatesView';
import { useAppear, useCatalogNames, useLayerFocus, useSourceLabel } from './migration/common';

/* ═════════════════════ Multi-source search (also used by global search) ═════════════════════ */

export interface SourceResult {
  /** `paused`: in cooldown, so nothing was sent. */
  status: 'loading' | 'done' | 'error' | 'paused';
  items: MediaItem[];
  error?: string;
  /** What went wrong; `network` when nobody answered. */
  kind?: ErrorKind;
}

const SEARCH_TIMEOUT = 30_000;
const NO_RESULTS: Record<string, SourceResult> = {};
const NONE: ReadonlySet<string> = new Set();

/**
 * Searches `query` on all `sources` and reports each one as it answers. As many hosts at once as
 * Ajustes → Explorar says, one search at a time in each, and none in those that are in cooldown. Those
 * protected by their site go last.
 */
export function useMultiSearch(
  sources: ExtensionMeta[],
  query: string,
): {
  results: Record<string, SourceResult>;
  /** Asks one source again. After «Reintentar ahora» it goes through the pause. */
  retry: (sourceId: string, throughPause?: boolean) => Promise<void>;
  /** Sources asked last in this search: nobody has to wait for them. */
  late: ReadonlySet<string>;
} {
  const ids = sources.map((s) => s.id).join('\n');
  const key = `${query}\n${ids}`;
  const [state, setState] = useState<{ key: string; results: Record<string, SourceResult>; late: ReadonlySet<string> }>({ key, results: {}, late: NONE });
  // The answers to another search are not answers to this one, not even until its effect runs.
  const results = state.key === key ? state.results : NO_RESULTS;
  const late = state.key === key ? state.late : NONE;
  const runId = useRef(0);
  const setOne = (id: string, result: SourceResult) => setState((s) => ({ ...s, results: { ...s.results, [id]: result } }));

  const searchOne = async (id: string, run: number, throughPause = false) => {
    let next: SourceResult;
    /** `api()` logs what the source answers; not that it never did. */
    let logged = false;
    const search = () =>
      api()
        .search(id, query, 1)
        .catch((err: unknown) => {
          logged = true;
          throw err;
        });
    try {
      const guard = () => {
        if (run !== runId.current) throw new Error('La búsqueda cambió');
        if (!throughPause) sourceHealth.assertNotPaused(id);
      };
      const { items } = await hostGate.run(sourceHealth.hostOfSource(id), search, { timeoutMs: SEARCH_TIMEOUT, guard });
      next = { status: 'done', items };
    } catch (err) {
      const { kind } = classifyError(err);
      if (!logged && kind !== 'cooldown' && run === runId.current) log.warn('source', 'source.search_unanswered', 'Una búsqueda se quedó sin respuesta', { ...sourceContext(id), step: 'search', reason: kind }, err);
      next = { status: kind === 'cooldown' ? 'paused' : 'error', items: [], error: errorMessage(err), kind };
    }
    if (run === runId.current) setOne(id, next);
  };

  useEffect(() => {
    const run = ++runId.current;
    const all = query && ids ? ids.split('\n') : [];
    // As known now: one that turns out to be protected during the search does not change its place.
    const last = new Set(all.filter(sourceHealth.isProtected));
    setState({ key, results: Object.fromEntries(all.map((id) => [id, { status: 'loading', items: [] }])), late: last });
    const byHost = new Map<string, string[]>();
    for (const id of all) {
      const host = sourceHealth.hostOfSource(id);
      byHost.set(host, [...(byHost.get(host) ?? []), id]);
    }
    const queue = protectedLast([...byHost.values()], (group) => group.every((id) => last.has(id)));
    const worker = async () => {
      for (let group = queue.shift(); group && run === runId.current; group = queue.shift()) for (const id of group) await searchOne(id, run);
    };
    for (let i = Math.min(getPreferences().globalSearchConcurrent, queue.length); i > 0; i--) void worker();
    return () => {
      runId.current++;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ids, query]);

  const retry = (id: string, throughPause = false) => {
    setOne(id, { status: 'loading', items: [] });
    return searchOne(id, runId.current, throughPause);
  };
  return { results, retry, late };
}

/** Row of a source that was not searched because it is in cooldown. */
export function PausedResult({ source, retry }: { source: ExtensionMeta; retry: ReturnType<typeof useMultiSearch>['retry'] }) {
  const { extensionHealth } = useApp();
  const health = extensionHealth[source.id];
  const paused = health?.status === 'cooldown';
  return (
    <div className="flex items-center gap-2 px-4 pb-2 text-[13px] text-(--md-on-surface-variant)">
      <span className="min-w-0 flex-1">{health?.protectedBySite ? PROTECTED_TEXT : paused ? 'En pausa: no se ha buscado aquí para proteger la fuente.' : 'La pausa ha terminado.'}</span>
      {paused ? (
        <RetryPausedButton source={source} variant="text" onRetry={() => retry(source.id, true)} />
      ) : (
        <M3Button icon={Search} label={`Buscar en ${source.name}`} onClick={() => void retry(source.id)}>
          Buscar
        </M3Button>
      )}
    </div>
  );
}

/* ═════════════════════ View ═════════════════════ */

interface SourceGroup {
  id: string;
  name: string;
  /** Language, when known. */
  lang?: string;
  ext?: ExtensionMeta;
  /** No enabled extension answers for it: these are the ones to migrate. */
  missing: boolean;
  /** Installed but turned off. */
  disabled: boolean;
  entries: LibraryEntry[];
}

const titlesLabel = (n: number) => `${n} ${n === 1 ? 'título' : 'títulos'}`;

export function MigrateView({
  mediaType,
  active = true,
  layer,
  onLayer,
}: {
  mediaType: MediaType;
  active?: boolean;
  /** Positioned ancestor for the titles of a source. */
  layer: HTMLElement | null;
  /** Whether `layer` is covering the host. */
  onLayer: (open: boolean) => void;
}) {
  const { extensions, extensionsLoading, dataVersion } = useApp();
  const library = useAsync(() => api().getLibrary(), [dataVersion], active, reuseEntries);
  const [sortBy, setSortBy] = useStoredState<'name' | 'count'>('migrate.sortBy', 'name');
  const [ascending, setAscending] = useStoredState<boolean>('migrate.ascending', true);
  const [sourceId, setSourceId] = useState<string | null>(null);

  // The catalogs are only fetched when some source has no extension to name it.
  const anyMissing = useMemo(() => {
    const enabled = new Set(extensions.filter(isEnabled).map((e) => e.id));
    return (library.data ?? []).some((e) => e.type === mediaType && !enabled.has(e.sourceId));
  }, [library.data, extensions, mediaType]);
  const labelOf = useSourceLabel(useCatalogNames(mediaType, anyMissing));

  const groups = useMemo<SourceGroup[]>(() => {
    const map = new Map<string, SourceGroup>();
    for (const e of library.data ?? []) {
      if (e.type !== mediaType) continue;
      let g = map.get(e.sourceId);
      if (!g) {
        const label = labelOf(e.sourceId);
        g = { id: e.sourceId, name: label.name, lang: label.lang, ext: label.ext, missing: label.missing, disabled: label.missing && Boolean(label.ext), entries: [] };
        map.set(e.sourceId, g);
      }
      g.entries.push(e);
    }
    const dir = ascending ? 1 : -1;
    return [...map.values()].sort(
      (a, b) =>
        Number(b.missing) - Number(a.missing) ||
        dir * (sortBy === 'count' ? a.entries.length - b.entries.length || a.name.localeCompare(b.name, 'es') : a.name.localeCompare(b.name, 'es', { numeric: true })),
    );
  }, [library.data, mediaType, labelOf, sortBy, ascending]);

  const missing = groups.filter((g) => g.missing);
  const installed = groups.filter((g) => !g.missing);
  const group = groups.find((g) => g.id === sourceId);
  const titlesOpen = Boolean(group && layer);
  useLayoutEffect(() => {
    if (!titlesOpen) return;
    onLayer(true);
    return () => onLayer(false);
  }, [titlesOpen, onLayer]);

  return (
    <>
      <div className="mx-auto w-full max-w-[920px] pb-10">
        <SectionHeader
          trailing={
            <>
              <M3IconButton
                icon={sortBy === 'name' ? ArrowDownAZ : ArrowDown01}
                label={sortBy === 'name' ? 'Ordenado A-Z. Cambiar a número de títulos' : 'Ordenado por número de títulos. Cambiar a A-Z'}
                onClick={() => setSortBy(sortBy === 'name' ? 'count' : 'name')}
              />
              <M3IconButton icon={ascending ? ArrowUp : ArrowDown} label={ascending ? 'Orden ascendente. Invertir' : 'Orden descendente. Invertir'} onClick={() => setAscending(!ascending)} />
            </>
          }
        >
          Selecciona una fuente de origen
        </SectionHeader>

        {library.error ? (
          <div className="px-4">
            <ErrorState compact message={library.error} onRetry={library.reload} />
          </div>
        ) : !library.data || (extensionsLoading && extensions.length === 0) ? (
          <SourceListSkeleton />
        ) : groups.length === 0 ? (
          <M3KaomojiEmpty message={`No tienes ${mediaType === 'anime' ? 'anime' : 'manga'} en la biblioteca que migrar.`} />
        ) : (
          <>
            {missing.length > 0 && (
              <section aria-labelledby="migrate-missing">
                <GroupHeader id="migrate-missing" hint="Sus títulos no se pueden abrir ni actualizar: son los que conviene migrar.">
                  Sin fuente instalada
                </GroupHeader>
                <SourceList groups={missing} onOpen={setSourceId} />
              </section>
            )}
            {installed.length > 0 && (
              <section aria-labelledby={missing.length > 0 ? 'migrate-installed' : undefined}>
                {missing.length > 0 && <GroupHeader id="migrate-installed">Instaladas</GroupHeader>}
                <SourceList groups={installed} onOpen={setSourceId} />
              </section>
            )}
          </>
        )}
      </div>

      {group && layer && createPortal(<TitlesScreen key={group.id} group={group} onBack={() => setSourceId(null)} />, layer)}
    </>
  );
}

function SourceListSkeleton() {
  return (
    <div aria-hidden>
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className="flex min-h-[68px] items-center gap-4 px-4 py-2">
          <Skeleton className="size-10 shrink-0 rounded-lg" />
          <div className="flex flex-1 flex-col gap-1.5">
            <Skeleton className="h-3.5 w-2/5" />
            <Skeleton className="h-3 w-1/4" />
          </div>
          <Skeleton className="h-[22px] w-7 shrink-0 rounded-md" />
        </div>
      ))}
      <p role="status" className="sr-only">
        Cargando la biblioteca…
      </p>
    </div>
  );
}

function GroupHeader({ id, hint, children }: { id: string; hint?: string; children: ReactNode }) {
  return (
    <div className="px-4 pt-3 pb-1">
      <h3 id={id} className="text-[13px] font-medium tracking-normal text-(--md-primary)">
        {children}
      </h3>
      {hint && <p className="mt-0.5 text-[12.5px] leading-snug text-(--md-on-surface-variant)">{hint}</p>}
    </div>
  );
}

function SourceList({ groups, onOpen }: { groups: SourceGroup[]; onOpen: (id: string) => void }) {
  return (
    <ul>
      {groups.map((g) => (
        <li key={g.id}>
          <button
            type="button"
            onPointerDown={m3Ripple}
            onClick={() => onOpen(g.id)}
            className="m3-state-layer flex min-h-[68px] w-full items-center gap-4 px-4 py-2 text-left text-(--md-on-surface) focus-visible:-outline-offset-2"
          >
            {g.missing || !g.ext ? (
              <TriangleAlert size={40} className="shrink-0 fill-(--md-error) stroke-(--md-surface)" strokeWidth={1.6} aria-hidden />
            ) : (
              <SourceGlyph ext={g.ext} />
            )}
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-[15.5px] text-(--md-on-surface)">{g.name}</span>
              {g.missing ? (
                <span className="truncate text-[12.5px] text-(--md-error)">{g.disabled ? 'Desactivada' : 'No instalada'}</span>
              ) : (
                g.lang && <span className="truncate text-[12.5px] text-(--md-on-surface-variant)">{g.lang}</span>
              )}
            </span>
            <span className="flex h-[22px] min-w-[22px] shrink-0 items-center justify-center rounded-md bg-(--md-secondary) px-1.5 text-[12.5px] font-medium text-(--md-on-secondary) tabular-nums"
            >
              <span aria-hidden>{g.entries.length}</span>
              <span className="sr-only">{titlesLabel(g.entries.length)}</span>
            </span>
          </button>
        </li>
      ))}
    </ul>
  );
}

function TitlesScreen({ group, onBack }: { group: SourceGroup; onBack: () => void }) {
  const { openDetail } = useApp();
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());

  const entries = useMemo(() => byTitle(group.entries), [group.entries]);
  const visible = useMemo(() => searchLibrary(entries, fold(query.trim())), [entries, query]);
  // Read from `entries`, so titles that were migrated (and left the library) are not counted.
  const chosen = useMemo(() => entries.filter((e) => selected.has(e.mediaId)), [entries, selected]);
  const allVisibleSelected = visible.length > 0 && visible.every((e) => selected.has(e.mediaId));

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const selectVisible = () => setSelected((prev) => new Set([...prev, ...visible.map((e) => e.mediaId)]));
  const clear = () => setSelected(new Set());
  /**
   * One title opens the search for it; several open mass migration. What was ticked stays for the way
   * back: the titles that got migrated leave the list by themselves.
   */
  const migrate = (list: LibraryEntry[]) => startMigration(list.map(subjectFromEntry));
  const stop = (e: MouseEvent) => e.stopPropagation();
  const appear = useAppear(0, 'animate-slide-in-right');
  const ref = useRef<HTMLDivElement>(null);
  useLayerFocus(ref);

  return (
    <div ref={ref} data-no-tab-swipe className={cn('absolute inset-0 z-[5] flex flex-col bg-(--md-surface)', appear.className)} onAnimationEnd={appear.onAnimationEnd}>
      <M3TopBar title={group.name} subtitle={chosen.length ? `${chosen.length} de ${titlesLabel(entries.length)} seleccionados` : 'Selecciona los títulos que quieres migrar'} onBack={onBack}>
        {!allVisibleSelected && <M3IconButton icon={ListChecks} label="Seleccionar todo" disabled={visible.length === 0} onClick={selectVisible} />}
        {chosen.length > 0 && <M3IconButton icon={ListX} label="Quitar selección" onClick={clear} />}
      </M3TopBar>

      <div className="px-4 pb-2">
        <label className="flex h-12 items-center gap-2 rounded-full bg-[var(--md-surface-container-high)] pr-1 pl-4 text-(--md-on-surface-variant)">
          <Search size={20} aria-hidden className="shrink-0" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            enterKeyHint="search"
            aria-label="Buscar en estos títulos"
            placeholder="Buscar en estos títulos…"
            className="h-full min-w-0 flex-1 bg-transparent text-[15.5px] text-(--md-on-surface) placeholder:text-(--md-on-surface-variant) focus:outline-none [&::-webkit-search-cancel-button]:hidden"
          />
          {query && <M3IconButton icon={X} label="Limpiar búsqueda" onClick={() => setQuery('')} />}
        </label>
      </div>

      <div className="k-scroll m3-fab-clearance min-h-0 flex-1 overflow-y-auto">
        {visible.length === 0 ? (
          <M3KaomojiEmpty message={`Ningún título coincide con «${query.trim()}».`} action={{ label: 'Limpiar búsqueda', icon: X, onClick: () => setQuery('') }} />
        ) : (
          <VirtualList
            label="Títulos"
            className="mx-auto w-full max-w-[920px]"
            count={visible.length}
            estimate={84}
            resetKey={query.trim()}
            arrowKeys
            keyOf={(i) => visible[i].mediaId}
            renderItem={(i) => {
              const e = visible[i];
              const on = selected.has(e.mediaId);
              return (
                // The checkbox is the keyboard / screen-reader control; the whole row is a bigger touch target for it.
                <div
                  onClick={() => toggle(e.mediaId)}
                  className={cn(
                    'flex cursor-pointer items-center gap-3 py-2 pr-1.5 pl-2 transition-colors duration-150 hover:bg-(--md-on-surface)/4',
                    on && 'bg-(--md-secondary-container)/60 hover:bg-(--md-secondary-container)/75',
                  )}
                >
                  <button
                    type="button"
                    role="checkbox"
                    aria-checked={on}
                    aria-label={e.title}
                    onClick={(ev) => {
                      stop(ev);
                      toggle(e.mediaId);
                    }}
                    className="flex size-12 shrink-0 items-center justify-center rounded-full hover:bg-(--md-on-surface)/8"
                  >
                    <span
                      className={cn(
                        'flex size-[18px] items-center justify-center rounded-[3px] border-2 transition-colors duration-150',
                        on ? 'border-(--md-primary) bg-(--md-primary) text-(--md-on-primary)' : 'border-(--md-on-surface-variant)',
                      )}
                    >
                      <Check size={14} strokeWidth={3.5} className={cn('m3-spring transition-[scale,opacity]', on ? 'scale-100 opacity-100' : 'scale-50 opacity-0')} />
                    </span>
                  </button>
                  <button
                    type="button"
                    aria-label={`Ver ${e.title}`}
                    onClick={(ev) => {
                      stop(ev);
                      openDetail({ sourceId: e.sourceId, url: e.url, seed: seedOf(e) });
                    }}
                    className="relative h-[68px] w-12 shrink-0 overflow-hidden rounded"
                  >
                    <Cover url={e.thumbnailUrl} headers={e.headers} sourceId={e.sourceId} title={e.title} className="absolute inset-0 h-full w-full" />
                  </button>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5 select-none">
                    <span className="line-clamp-2 text-[15px] leading-snug text-(--md-on-surface)">{e.title}</span>
                    <span className="truncate text-[12.5px] text-(--md-on-surface-variant)">{[e.author, e.category === 'Default' ? 'Por defecto' : e.category].filter(Boolean).join(' · ')}</span>
                  </span>
                  <span onClick={stop} className="contents">
                    <M3IconButton icon={ArrowRightLeft} label={`Migrar ${e.title}`} onClick={() => migrate([e])} />
                  </span>
                </div>
              );
            }}
          />
        )}
      </div>

      {chosen.length > 0 && (
        // Inside the screen, not `fixed`: the detail view opens over it and must cover the FAB too.
        <div className="pointer-events-none absolute right-4 bottom-4 z-[1]">
          <M3ExtendedFab position="static" className="pointer-events-auto" icon={ArrowRightLeft} label={`Migrar (${chosen.length})`} onClick={() => migrate(chosen)} />
        </div>
      )}
    </div>
  );
}
