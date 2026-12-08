/**
 * Migrar Anime / Migrar Manga (Aniyomi «Migrate»).
 *
 * source → its library titles → live search on every installed source → 1-tap migration that keeps
 * category, reading / watching progress and tracker links.
 *
 * Steps 2 and 3 are full-screen: they are positioned against the nearest positioned ancestor
 * (BrowseView's root), so the host must not put `relative` on the scroller that wraps this view.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowDownAZ, ArrowDown01, ArrowUp, Eye, RefreshCw, Search, TriangleAlert } from 'lucide-react';
import type { ChapterOrEpisode, ExtensionMeta, LibraryEntry, MediaItem, MediaType, ProgressEntry } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api, errorMessage, rawApi } from '@/lib/api';
import { bindTracker, bindingsFor, unbindTracker } from '@/lib/trackerStore';
import { useAsync, useStoredState } from '@/lib/hooks';
import { getPreferences, usePreference } from '@/lib/preferences';
import { classifyError, hostGate, sourceHealth } from '@/lib/sourceHealth';
import { Cover } from '@/components/Cover';
import { ErrorState, Spinner } from '@/components/ui';
import {
  HealthPill,
  isEnabled,
  knownSourceName,
  langName,
  ListNote,
  M3Button,
  M3Dialog,
  M3IconButton,
  M3SearchBar,
  M3TopBar,
  RetryPausedButton,
  SectionHeader,
  SourceGlyph,
} from './ExtensionsView';

/* ═════════════════════ Multi-source search (also used by global search) ═════════════════════ */

export interface SourceResult {
  /** `paused`: in cooldown, so nothing was sent. */
  status: 'loading' | 'done' | 'error' | 'paused';
  items: MediaItem[];
  error?: string;
}

const SEARCH_TIMEOUT = 30_000;

/**
 * Searches `query` on all `sources` and reports each one as it answers. As many hosts at once as
 * Ajustes → Explorar says, one search at a time in each, and none in those that are in cooldown.
 */
export function useMultiSearch(
  sources: ExtensionMeta[],
  query: string,
): {
  results: Record<string, SourceResult>;
  /** Asks one source again. After «Reintentar ahora» it goes through the pause. */
  retry: (sourceId: string, throughPause?: boolean) => Promise<void>;
} {
  const [results, setResults] = useState<Record<string, SourceResult>>({});
  const runId = useRef(0);
  const ids = sources.map((s) => s.id).join('\n');

  const searchOne = async (id: string, run: number, throughPause = false) => {
    let next: SourceResult;
    try {
      const guard = () => {
        if (run !== runId.current) throw new Error('La búsqueda cambió');
        if (!throughPause) sourceHealth.assertNotPaused(id);
      };
      const { items } = await hostGate.run(sourceHealth.hostOfSource(id), () => api().search(id, query, 1), { timeoutMs: SEARCH_TIMEOUT, guard });
      next = { status: 'done', items };
    } catch (err) {
      next = { status: classifyError(err).kind === 'cooldown' ? 'paused' : 'error', items: [], error: errorMessage(err) };
    }
    if (run === runId.current) setResults((r) => ({ ...r, [id]: next }));
  };

  useEffect(() => {
    const run = ++runId.current;
    const all = query && ids ? ids.split('\n') : [];
    setResults(Object.fromEntries(all.map((id) => [id, { status: 'loading', items: [] }])));
    const byHost = new Map<string, string[]>();
    for (const id of all) {
      const host = sourceHealth.hostOfSource(id);
      byHost.set(host, [...(byHost.get(host) ?? []), id]);
    }
    const queue = [...byHost.values()];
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
    setResults((r) => ({ ...r, [id]: { status: 'loading', items: [] } }));
    return searchOne(id, runId.current, throughPause);
  };
  return { results, retry };
}

/** Row of a source that was not searched because it is in cooldown. */
export function PausedResult({ source, retry }: { source: ExtensionMeta; retry: ReturnType<typeof useMultiSearch>['retry'] }) {
  const { extensionHealth } = useApp();
  const paused = extensionHealth[source.id]?.status === 'cooldown';
  return (
    <div className="flex items-center gap-2 px-4 pb-2 text-[13px] text-(--md-on-surface-variant)">
      <span className="min-w-0 flex-1">{paused ? 'En pausa: no se ha buscado aquí para proteger la fuente.' : 'La pausa ha terminado.'}</span>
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

/* ═════════════════════ Migration ═════════════════════ */

interface MigrationPlan {
  entry: LibraryEntry;
  target: MediaItem;
  /** Saved progress of the old title and the chapter / episode it maps to in the new source. */
  moves: Array<{ from: ProgressEntry; to: ChapterOrEpisode }>;
  total: number;
}

/** Reads everything the migration needs. Nothing is written yet. */
async function planMigration(entry: LibraryEntry, result: MediaItem): Promise<MigrationPlan> {
  const details = await api()
    .getDetails(result.sourceId, result.url)
    .catch(() => null);
  const target: MediaItem = {
    ...result,
    ...details,
    // The library key must stay the one Browse uses, or the title would not show as saved.
    id: result.id,
    sourceId: result.sourceId,
    url: result.url,
    type: entry.type,
    title: details?.title || result.title,
    thumbnailUrl: details?.thumbnailUrl || result.thumbnailUrl,
    headers: details?.headers ?? result.headers,
  };

  const progress = await api().getProgressForMedia(entry.mediaId);
  if (progress.length === 0) return { entry, target, moves: [], total: 0 };

  const items = await api().getChaptersOrEpisodes(result.sourceId, result.url);
  const byNumber = new Map<string, ChapterOrEpisode>();
  const key = (n: number) => n.toFixed(2);
  for (const it of items) if (it.number >= 0 && !byNumber.has(key(it.number))) byNumber.set(key(it.number), it);
  const moves = progress
    // Oldest first: the backend stamps rows as it saves them, so the last one read stays the last.
    .sort((a, b) => a.updatedAt - b.updatedAt)
    .flatMap((from) => {
      const to = from.itemNumber >= 0 ? byNumber.get(key(from.itemNumber)) : undefined;
      return to ? [{ from, to }] : [];
    });
  return { entry, target, moves, total: progress.length };
}

/** Writes the new entry first; the old one is only removed once everything else succeeded. */
async function applyMigration({ entry, target, moves }: MigrationPlan, library: LibraryEntry[]): Promise<void> {
  const already = library.find((e) => e.mediaId === target.id);
  await api().addToLibrary(target, already?.category ?? entry.category);

  const done = new Set((await api().getProgressForMedia(target.id)).filter((p) => p.completed).map((p) => p.itemUrl));
  for (const { from, to } of moves) {
    if (done.has(to.url)) continue;
    // rawApi: moving old progress is not new activity, so it must not be pushed to AniList / MAL.
    await rawApi().saveProgress({
      mediaId: target.id,
      sourceId: target.sourceId,
      type: target.type,
      mediaTitle: target.title,
      mediaUrl: target.url,
      thumbnailUrl: target.thumbnailUrl,
      itemUrl: to.url,
      itemName: to.name,
      itemNumber: to.number,
      position: from.position,
      total: from.total,
      completed: from.completed,
      headers: target.headers,
    });
    if (from.completed) done.add(to.url);
  }

  for (const b of bindingsFor(entry.mediaId)) {
    await bindTracker(target.id, {
      provider: b.provider,
      remoteId: b.remoteId,
      type: b.type,
      title: b.title ?? entry.title,
      alternativeTitles: [],
      genres: [],
      url: '',
      totalCount: b.totalCount,
    });
    unbindTracker(entry.mediaId, b.provider);
  }
  await api().removeFromLibrary(entry.mediaId);
}

/* ═════════════════════ Title similarity ═════════════════════ */

const words = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** 1 = same title; otherwise the share of words both titles have in common. */
function similarity(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  if (x.join(' ') === y.join(' ')) return 1;
  const set = new Set(y);
  const common = new Set(x.filter((w) => set.has(w))).size;
  return x.length + y.length === 0 ? 0 : (0.99 * 2 * common) / (new Set(x).size + set.size);
}

/* ═════════════════════ View ═════════════════════ */

interface SourceGroup {
  id: string;
  name: string;
  ext?: ExtensionMeta;
  entries: LibraryEntry[];
}

export function MigrateView({ mediaType, active = true }: { mediaType: MediaType; active?: boolean }) {
  const { extensions, extensionsLoading, dataVersion } = useApp();
  const library = useAsync(() => api().getLibrary(), [dataVersion], active);
  const [sortBy, setSortBy] = useStoredState<'name' | 'count'>('migrate.sortBy', 'name');
  const [ascending, setAscending] = useStoredState<boolean>('migrate.ascending', true);
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [entryId, setEntryId] = useState<string | null>(null);

  const groups = useMemo<SourceGroup[]>(() => {
    const installed = new Map(extensions.filter(isEnabled).map((e) => [e.id, e]));
    const map = new Map<string, SourceGroup>();
    for (const e of library.data ?? []) {
      if (e.type !== mediaType) continue;
      const ext = installed.get(e.sourceId);
      const known = ext ?? extensions.find((x) => x.id === e.sourceId);
      const g = map.get(e.sourceId) ?? { id: e.sourceId, name: known?.name ?? knownSourceName(e.sourceId) ?? e.sourceId, ext, entries: [] };
      g.entries.push(e);
      map.set(e.sourceId, g);
    }
    const dir = ascending ? 1 : -1;
    return [...map.values()].sort(
      (a, b) => dir * (sortBy === 'count' ? a.entries.length - b.entries.length || a.name.localeCompare(b.name, 'es') : a.name.localeCompare(b.name, 'es', { numeric: true })),
    );
  }, [library.data, extensions, mediaType, sortBy, ascending]);

  const group = groups.find((g) => g.id === sourceId);
  const entry = group?.entries.find((e) => e.mediaId === entryId);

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
          <div className="flex justify-center py-12">
            <Spinner size={26} />
          </div>
        ) : groups.length === 0 ? (
          <ListNote>Tu biblioteca no tiene {mediaType === 'anime' ? 'anime' : 'manga'} que migrar. Aquí verás las fuentes de los títulos que guardes o restaures de una copia.</ListNote>
        ) : (
          <ul>
            {groups.map((g) => (
              <li key={g.id}>
                <button
                  type="button"
                  onClick={() => setSourceId(g.id)}
                  className="flex min-h-[68px] w-full items-center gap-4 px-4 py-2 text-left hover:bg-(--md-on-surface)/4 focus-visible:-outline-offset-2"
                >
                  {g.ext ? <SourceGlyph ext={g.ext} /> : <TriangleAlert size={40} className="shrink-0 fill-(--md-error) stroke-(--md-surface)" strokeWidth={1.6} aria-hidden />}
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-[15.5px] text-(--md-on-surface)">{g.name}</span>
                    <span className={g.ext ? 'text-[12.5px] text-(--md-on-surface-variant)' : 'text-[12.5px] text-(--md-error)'}>{g.ext ? langName(g.ext.lang) : 'No instalada'}</span>
                  </span>
                  <span
                    aria-label={`${g.entries.length} ${g.entries.length === 1 ? 'título' : 'títulos'}`}
                    className="flex h-[22px] min-w-[22px] shrink-0 items-center justify-center rounded-md bg-(--md-secondary) px-1.5 text-[12.5px] font-medium text-(--md-on-secondary) tabular-nums"
                  >
                    {g.entries.length}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {group && !entry && <TitlesScreen group={group} onBack={() => setSourceId(null)} onPick={(e) => setEntryId(e.mediaId)} />}
      {group && entry && <TargetScreen key={entry.mediaId} entry={entry} from={group.name} library={library.data ?? []} onBack={() => setEntryId(null)} />}
    </>
  );
}

function TitlesScreen({ group, onBack, onPick }: { group: SourceGroup; onBack: () => void; onPick: (e: LibraryEntry) => void }) {
  const entries = useMemo(() => [...group.entries].sort((a, b) => a.title.localeCompare(b.title, 'es')), [group.entries]);
  return (
    <div data-no-tab-swipe className="absolute inset-0 z-[5] flex flex-col bg-(--md-surface)">
      <M3TopBar title={group.name} subtitle="Elige el título que quieres migrar" onBack={onBack} />
      <div className="k-scroll min-h-0 flex-1 overflow-y-auto">
        <ul className="mx-auto w-full max-w-[920px] pb-10">
          {entries.map((e) => (
            <li key={e.mediaId} className="[contain-intrinsic-size:auto_80px] [content-visibility:auto]">
              <button type="button" onClick={() => onPick(e)} className="flex w-full items-center gap-4 px-4 py-2 text-left hover:bg-(--md-on-surface)/4 focus-visible:-outline-offset-2">
                <Cover url={e.thumbnailUrl} headers={e.headers} sourceId={e.sourceId} title={e.title} className="relative h-16 w-11 shrink-0 rounded" />
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="line-clamp-2 text-[15px] leading-snug text-(--md-on-surface)">{e.title}</span>
                  <span className="truncate text-[12.5px] text-(--md-on-surface-variant)">{[e.author, e.category === 'Default' ? 'Por defecto' : e.category].filter(Boolean).join(' · ')}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

function TargetScreen({ entry, from, library, onBack }: { entry: LibraryEntry; from: string; library: LibraryEntry[]; onBack: () => void }) {
  const { extensions, extensionHealth, openDetail, bumpData, toast } = useApp();
  const hideNsfw = usePreference('hideNsfwSources');
  const [query, setQuery] = useState(entry.title);
  const [submitted, setSubmitted] = useState(entry.title);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [partial, setPartial] = useState<MigrationPlan | null>(null);

  const sources = useMemo(
    () => extensions.filter((e) => isEnabled(e) && e.type === entry.type && e.id !== entry.sourceId && !(hideNsfw && e.nsfw)),
    [extensions, entry.type, entry.sourceId, hideNsfw],
  );
  const { results, retry } = useMultiSearch(sources, submitted);

  const ranked = useMemo(() => {
    const rows = sources.map((source) => {
      const result = results[source.id];
      const items = (result?.items ?? [])
        .map((item) => ({ item, score: similarity(entry.title, item.title) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 12);
      return { source, result, items, best: items[0]?.score ?? -1 };
    });
    return rows.sort((a, b) => b.best - a.best);
  }, [sources, results, entry.title]);

  const finish = async (plan: MigrationPlan) => {
    setBusyId(plan.target.id);
    try {
      await applyMigration(plan, library);
      const name = extensions.find((e) => e.id === plan.target.sourceId)?.name ?? 'la nueva fuente';
      toast(plan.total > 0 ? `«${plan.target.title}» migrado a ${name} con ${plan.moves.length} de ${plan.total} avances` : `«${plan.target.title}» migrado a ${name}`, 'success');
      onBack();
    } catch (err) {
      toast(`No se completó la migración; «${entry.title}» sigue en tu biblioteca. ${errorMessage(err)}`, 'error');
    } finally {
      setBusyId(null);
      bumpData();
    }
  };

  const migrate = async (item: MediaItem) => {
    setBusyId(item.id);
    try {
      const plan = await planMigration(entry, item);
      // Ask only when progress would be left behind.
      if (plan.moves.length < plan.total) setPartial(plan);
      else await finish(plan);
    } catch (err) {
      toast(`No se pudo leer el título en la nueva fuente: ${errorMessage(err)}`, 'error');
    } finally {
      setBusyId(null);
    }
  };

  const noun = entry.type === 'anime' ? 'episodios' : 'capítulos';

  return (
    <div data-no-tab-swipe className="absolute inset-0 z-[5] flex flex-col bg-(--md-surface)">
      <M3SearchBar value={query} onChange={setQuery} onSubmit={(q) => q && setSubmitted(q)} onBack={onBack} autoFocus={false} placeholder="Buscar en las fuentes instaladas…" />
      <div className="k-scroll min-h-0 flex-1 overflow-y-auto border-t border-(--md-outline-variant) pb-10">
        <div className="flex items-center gap-4 px-4 py-4">
          <Cover url={entry.thumbnailUrl} headers={entry.headers} sourceId={entry.sourceId} title={entry.title} className="relative h-[72px] w-12 shrink-0 rounded" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="line-clamp-2 text-[15.5px] leading-snug text-(--md-on-surface)">{entry.title}</span>
            <span className="truncate text-[12.5px] text-(--md-on-surface-variant)">Ahora en {from}</span>
            <span className="text-[12.5px] text-(--md-on-surface-variant)">Se conservan categoría y progreso</span>
          </div>
        </div>
        {sources.length === 0 && <ListNote>No tienes otra fuente de {entry.type} instalada. Instala una desde la pestaña Extensiones y vuelve aquí.</ListNote>}
        {ranked.map(({ source, result, items }) => (
          <section key={source.id} aria-label={source.name} className="py-1">
            <div className="flex min-h-12 items-center gap-2 px-4">
              <h3 className="truncate text-[15px] font-medium tracking-normal text-(--md-on-surface)">{source.name}</h3>
              <span className="shrink-0 text-[12.5px] text-(--md-on-surface-variant)">{langName(source.lang)}</span>
              <HealthPill health={extensionHealth[source.id]} />
            </div>
            {!result || result.status === 'loading' ? (
              <div className="px-4 py-3">
                <Spinner size={20} />
              </div>
            ) : result.status === 'paused' ? (
              <PausedResult source={source} retry={retry} />
            ) : result.status === 'error' ? (
              <div className="flex items-center gap-2 px-4 pb-2 text-[13px] text-(--md-on-surface-variant)">
                <span className="line-clamp-2 min-w-0 flex-1 break-words">{result.error}</span>
                <M3Button icon={RefreshCw} label={`Reintentar en ${source.name}`} onClick={() => void retry(source.id)}>
                  Reintentar
                </M3Button>
              </div>
            ) : items.length === 0 ? (
              <p className="px-4 pb-2 text-[13px] text-(--md-on-surface-variant)">Sin resultados</p>
            ) : (
              <ul className="k-noscroll flex gap-3 overflow-x-auto px-4 pb-3">
                {items.map(({ item, score }) => (
                  <li key={item.id} className="flex w-[116px] shrink-0 flex-col gap-1.5">
                    <button
                      type="button"
                      aria-label={`Ver ${item.title}`}
                      onClick={() => openDetail({ sourceId: item.sourceId, url: item.url, seed: item })}
                      className="relative aspect-[2/3] w-full overflow-hidden rounded-lg"
                    >
                      <Cover url={item.thumbnailUrl} headers={item.headers} sourceId={item.sourceId} title={item.title} className="absolute inset-0 h-full w-full" />
                      <span className="absolute right-1 bottom-1 flex size-7 items-center justify-center rounded-full bg-black/60 text-white">
                        <Eye size={15} />
                      </span>
                      {score === 1 && <span className="absolute top-1 left-1 rounded bg-(--md-primary) px-1.5 py-0.5 text-[10.5px] font-medium text-(--md-on-primary)">Mismo título</span>}
                    </button>
                    <span className="line-clamp-2 min-h-[34px] text-[12.5px] leading-snug text-(--md-on-surface)">{item.title}</span>
                    <M3Button variant="tonal" className="h-9 w-full px-2" label={`Migrar a ${item.title} en ${source.name}`} loading={busyId === item.id} disabled={busyId !== null} onClick={() => void migrate(item)}>
                      Migrar
                    </M3Button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ))}
      </div>

      <M3Dialog
        open={partial !== null}
        onClose={() => setPartial(null)}
        title={partial?.moves.length === 0 ? 'El progreso no coincide' : 'Parte del progreso no coincide'}
        actions={
          <>
            <M3Button onClick={() => setPartial(null)}>Cancelar</M3Button>
            <M3Button
              variant="tonal"
              onClick={() => {
                if (partial) void finish(partial);
                setPartial(null);
              }}
            >
              Migrar igualmente
            </M3Button>
          </>
        }
      >
        {partial && (
          <p>
            La nueva fuente tiene {partial.moves.length} de los {partial.total} {noun} con progreso guardado. El resto seguirá en tu historial, pero no en el título migrado.
          </p>
        )}
      </M3Dialog>
    </div>
  );
}
