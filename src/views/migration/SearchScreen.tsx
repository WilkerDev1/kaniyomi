/**
 * Search for one title in the other sources (Aniyomi / Mihon `MigrateSearchScreen`).
 *
 * Opened straight from the title, the library or Explorar → Migrar. Searches the sources of the
 * languages in use (Explorar → Filtrar idiomas) — not every language of every multi-language
 * source — or only the pinned ones, and puts the best match on top.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, CircleAlert, Eye, Hourglass, Languages, Pin, RefreshCw, Search, SearchX, Settings2, Shield, Sparkles, TriangleAlert, type LucideIcon } from 'lucide-react';
import type { ExtensionMeta, MediaItem, ProgressEntry } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useBackHandler, BACK_PRIORITY } from '@/lib/backHandler';
import { usePreference } from '@/lib/preferences';
import {
  CONFIDENT_MATCH,
  MIN_MATCH,
  SAME_TITLE,
  gated,
  latestNumber,
  migrationPrefsStore,
  migrationPreviewStore,
  previewFromMigration,
  titleSimilarity,
  useMigrationStore,
  withDeadline,
  type MigrationOutcome,
  type MigrationSubject,
} from '@/lib/migration';
import { mapChapters, type Coverage } from '@/lib/migrationMatch';
import { compareSources, hasGoodCoverage, pickMatch, protectedLast, userLangs, type Rankable, type RowState } from '@/lib/migrationSearch';
import { looksOffline } from '@/lib/migrationBatch';
import { Cover } from '@/components/Cover';
import { M3KaomojiEmpty, m3Ripple } from '@/components/m3';
import { Skeleton } from '@/components/ui';
import {
  HealthPill,
  LanguageFilterSheet,
  M3Button,
  M3Chip,
  M3IconButton,
  M3SearchBar,
  enabledLangsStore,
  isEnabled,
  langKey,
  langName,
  pinnedStore,
  useStore,
} from '../ExtensionsView';
import { useMultiSearch } from '../MigrateView';
import { MigrateDialog } from './MigrateDialog';
import { MigrationSettingsPanel } from './SettingsPanel';
import { CoverRowSkeleton, LinearProgress, Notice, SubjectHeader, progressGap, useAppear, useLayerFocus, usePressGuard, useSourceLabel, useStableRows } from './common';

interface Scored {
  item: MediaItem;
  score: number;
}

/** What one source has like the title, best first. */
interface SourceHits {
  source: ExtensionMeta;
  /** Position of the source in the priority order. */
  rank: number;
  hits: Scored[];
}

interface Best extends Scored {
  source: ExtensionMeta;
  /** How much of what was read this source has, once compared. */
  coverage?: Coverage;
}

/** With a «Mismo título» in hand, how long «Mejor coincidencia» waits for the sources still answering. */
const BEST_GRACE_MS = 4000;
/** Sources compared by their chapters: a few at a time, and none once one has what was read. */
const COMPARED = 9;
const COMPARED_AT_ONCE = 3;
/** Results of one source to compare, as in mass migration. */
const COMPARED_PER_SOURCE = 3;
const COMPARE_TIMEOUT_MS = 8000;

type Compared = Best & Rankable;

/** Coverage of each result read in this search, by `source::item`, so none is asked twice; null: no answer, or no chapters. */
type CoverageCache = Map<string, Coverage | null>;

/** Reads the results of one source, best title first, until one has what was read. */
async function compareSource({ source, rank, hits }: SourceHits, progress: readonly ProgressEntry[], cache: CoverageCache, signal: AbortSignal): Promise<Compared[]> {
  const read: Compared[] = [];
  for (const hit of hits.slice(0, COMPARED_PER_SOURCE)) {
    const key = `${source.id}::${hit.item.url}`;
    if (!cache.has(key)) {
      const chapters = await withDeadline(gated(source.id, () => api().getChaptersOrEpisodes(source.id, hit.item.url), signal), COMPARE_TIMEOUT_MS, signal).catch(() => []);
      if (signal.aborted) return read;
      cache.set(key, chapters.length ? mapChapters(progress, chapters).coverage : null);
    }
    const coverage = cache.get(key);
    if (!coverage) continue;
    read.push({ ...hit, source, rank, coverage });
    if (hasGoodCoverage({ coverage })) break;
  }
  return read;
}

/**
 * The result to suggest, chosen like mass migration does (`findMatch`): among the confident titles, or
 * the most alike one when there is none, `pickMatch`. `settled`: it has what was read, so
 * the sources still answering cannot change it.
 */
async function compareBest(candidates: readonly SourceHits[], progress: readonly ProgressEntry[], cache: CoverageCache, signal: AbortSignal): Promise<{ best: Best | null; settled: boolean }> {
  const top = Math.max(0, ...candidates.map((c) => c.hits[0].score));
  const bar = top >= CONFIDENT_MATCH ? CONFIDENT_MATCH : top;
  const alike = candidates.map((c) => ({ ...c, hits: c.hits.filter((h) => h.score >= bar) })).filter((c) => c.hits.length > 0);
  const first: Best | null = alike.length ? { ...alike[0].hits[0], source: alike[0].source } : null;
  // Nothing to compare, or nothing to lose.
  if ((alike.length === 1 && alike[0].hits.length === 1) || !progress.length) return { best: first, settled: true };
  const compared: Compared[] = [];
  for (let i = 0; i < Math.min(alike.length, COMPARED) && !signal.aborted; i += COMPARED_AT_ONCE) {
    const wave = await Promise.all(alike.slice(i, i + COMPARED_AT_ONCE).map((c) => compareSource(c, progress, cache, signal)));
    compared.push(...wave.flat());
    if (compared.some(hasGoodCoverage)) break;
  }
  const best = pickMatch(compared);
  return { best: best ?? first, settled: best !== null && hasGoodCoverage(best) };
}

interface BestState {
  key: string;
  best: Best | null;
  busy: boolean;
  /** Compared before the search ended. */
  early: boolean;
  /** Sources it was compared among. */
  of: number;
}

const NOT_COMPARED = { best: null, busy: false, early: false, of: 0 };

/** 2 a confident title, 1 a doubtful one, 0 none. */
const tier = (score: number | undefined): number => (score === undefined ? 0 : score >= CONFIDENT_MATCH ? 2 : 1);

/**
 * «Mejor coincidencia»: decided once per search and shown only then, so it never switches source under
 * the finger. After «Reintentar» it is only replaced if it was doubtful or lacked part of what was read.
 * `candidates` come in priority order; `progress` is null while it loads.
 */
function useBestMatch(candidates: readonly SourceHits[], progress: readonly ProgressEntry[] | null, searching: boolean, searchKey: string): { best: Best | null; comparing: boolean } {
  const [state, setState] = useState<BestState>({ key: searchKey, ...NOT_COMPARED });
  const { best, busy, early, of } = state.key === searchKey ? state : NOT_COMPARED;
  const [waited, setWaited] = useState<string | null>(null);
  const run = useRef<{ controller: AbortController; cache: CoverageCache } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    run.current = { controller, cache: new Map() };
    return () => controller.abort();
  }, [searchKey]);

  const top = candidates.reduce((max, c) => Math.max(max, c.hits[0].score), 0);
  const same = top >= SAME_TITLE;
  useEffect(() => {
    if (!same || !searching) return;
    const timer = window.setTimeout(() => setWaited(searchKey), BEST_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [same, searching, searchKey]);

  const incomplete = Boolean(best?.coverage && !hasGoodCoverage({ coverage: best.coverage }));
  const better = candidates.length > 0 && (tier(top) > tier(best?.score) || (incomplete && candidates.length > of));
  const due = progress !== null && !busy && better && (!searching || (same && waited === searchKey && !early));
  useEffect(() => {
    if (!due || !progress || !run.current) return;
    const { controller, cache } = run.current;
    setState({ key: searchKey, best, busy: true, early, of });
    void compareBest(candidates, progress, cache, controller.signal).then((next) => {
      if (controller.signal.aborted) return;
      // While sources still answer, only one that has what was read is final.
      const final = next.settled || !searching;
      setState({ key: searchKey, best: final ? next.best : best, busy: false, early: true, of: final ? candidates.length : of });
    });
    // The candidates are the ones there are when it starts.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [due, searchKey]);

  return { best, comparing: busy || due };
}

export function MigrationSearchScreen({
  subject,
  initialQuery,
  onClose,
  onPick,
  onMigrated,
  sourcesOverride,
}: {
  subject: MigrationSubject;
  initialQuery?: string;
  /**
   * Search exactly these, in this priority order (the sources chosen for mass migration), instead of
   * every source of the languages in use. The «Fijadas / Todas» chips go away.
   */
  sourcesOverride?: readonly ExtensionMeta[];
  onClose: () => void;
  /** Pick mode (manual override from mass migration): tapping a result calls this instead of opening the migrate dialog. */
  onPick?: (item: MediaItem, source: ExtensionMeta) => void;
  /** After «Migrar» / «Copiar» worked. */
  onMigrated?: (outcome: MigrationOutcome) => void;
}) {
  const { extensions, extensionHealth, retryPausedSource, settings } = useApp();
  const hideNsfw = usePreference('hideNsfwSources');
  const pinned = useStore(pinnedStore);
  const enabledLangs = useStore(enabledLangsStore);
  const prefs = useMigrationStore(migrationPrefsStore);
  const preview = useMigrationStore(migrationPreviewStore);
  const label = useSourceLabel();
  const from = label(subject.sourceId);

  const start = (initialQuery ?? subject.title).trim();
  const [query, setQuery] = useState(start);
  const [submitted, setSubmitted] = useState(start);
  const [pending, setPending] = useState<{ item: MediaItem; source: ExtensionMeta } | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [langsOpen, setLangsOpen] = useState(false);
  /** Saved progress of the title; null while it loads. */
  const [progress, setProgress] = useState<ProgressEntry[] | null>(null);
  useEffect(() => {
    let live = true;
    void api()
      .getProgressForMedia(subject.mediaId)
      .catch(() => [])
      .then((p) => live && setProgress(p));
    return () => {
      live = false;
    };
  }, [subject.mediaId]);
  /** Last chapter / episode read; -1 for none. */
  const lastRead = useMemo(() => latestNumber((progress ?? []).filter((p) => p.completed).map((p) => ({ number: p.itemNumber, name: p.itemName }))), [progress]);

  useBackHandler(!preview && !pending && !settingsOpen, BACK_PRIORITY.DETAIL + 7, () => {
    onClose();
    return true;
  });

  /** Sources of this type in the languages in use (or pinned), plus the current one. */
  const eligible = useMemo(
    () =>
      extensions.filter(
        (e) =>
          isEnabled(e) &&
          e.type === subject.type &&
          !(hideNsfw && e.nsfw && e.id !== subject.sourceId) &&
          (e.id === subject.sourceId || pinned.includes(e.id) || enabledLangs.includes(langKey(e.lang))),
      ),
    [extensions, subject.type, subject.sourceId, hideNsfw, pinned, enabledLangs],
  );
  const pinnedHere = !sourcesOverride && eligible.some((e) => pinned.includes(e.id));
  const scope = prefs.scope === 'pinned' && pinnedHere ? 'pinned' : 'all';
  /** In priority order: the one given, or the default one. */
  const sources = useMemo(() => {
    if (sourcesOverride) return [...sourcesOverride];
    const langs = userLangs(settings?.preferredLangs, enabledLangs);
    return eligible.filter((e) => scope === 'all' || pinned.includes(e.id) || e.id === subject.sourceId).sort((a, b) => compareSources(a, b, { pinned, langs }));
  }, [sourcesOverride, eligible, scope, pinned, enabledLangs, settings?.preferredLangs, subject.sourceId]);
  const { results, retry, late } = useMultiSearch(sources, submitted);
  const searchKey = `${submitted}\n${sources.map((x) => x.id).join(',')}`;

  const rows = useMemo(
    () =>
      sources.map((source) => {
        const result = results[source.id];
        const items: Scored[] = (result?.items ?? [])
          .filter((item) => item.id !== subject.mediaId)
          .map((item) => ({ item, score: titleSimilarity(subject.title, item.title) }))
          .sort((a, b) => b.score - a.score)
          .slice(0, 12);
        const state: RowState['state'] = items.length ? (items[0].score >= MIN_MATCH ? 'hit' : 'weak') : !result || result.status === 'loading' ? 'loading' : 'none';
        return { id: source.id, source, result, items, state };
      }),
    [sources, results, subject.mediaId, subject.title],
  );

  const answered = sources.filter((s) => results[s.id] && results[s.id].status !== 'loading').length;
  /** Nothing to search yet (a title of only spaces, or the field cleared): no source is asked. */
  const empty = !submitted;
  const searching = !empty && answered < sources.length;
  const shownIds = useStableRows(protectedLast(rows, (r) => late.has(r.id)), searchKey);
  const shown = shownIds.flatMap((id) => rows.find((r) => r.id === id) ?? []);
  const candidates = useMemo<SourceHits[]>(
    () => rows.flatMap((r, rank) => (r.state === 'hit' ? [{ source: r.source, rank, hits: r.items.filter((x) => x.score >= MIN_MATCH) }] : [])),
    [rows],
  );
  const { best, comparing } = useBestMatch(candidates, progress, searching, searchKey);
  /** Answered or not, still without a place: their covers go where the placeholders are. */
  const waiting = rows.filter((r) => r.state === 'loading' || (r.state !== 'none' && !shownIds.includes(r.id))).length;
  const emptyRows = rows.filter((r) => r.state === 'none' && r.result?.status === 'done');
  /** Their site asks for a browser check: neither «no respondió» nor a pause that ends. */
  const protectedRows = rows.filter((r) => (r.result?.status === 'paused' || r.result?.kind === 'blocked') && extensionHealth[r.id]?.protectedBySite);
  const failedRows = rows.filter((r) => r.result?.status === 'error' && !protectedRows.includes(r));
  const pausedRows = rows.filter((r) => r.result?.status === 'paused' && !protectedRows.includes(r));
  const withHits = rows.filter((r) => r.items.length > 0).length;
  /** Nobody said yes or no: it is not that the title is not there. */
  const unanswered = !searching && withHits === 0 && emptyRows.length === 0;
  const offline = looksOffline(failedRows.map((r) => ({ id: r.id, kind: r.result?.kind ?? 'other' })), sources.length);
  const setPrefs = (patch: Partial<typeof prefs>) => migrationPrefsStore.set({ ...migrationPrefsStore.get(), ...patch });

  const rootRef = useRef<HTMLDivElement>(null);
  useLayerFocus(rootRef);
  const guard = usePressGuard();

  const choose = (item: MediaItem, source: ExtensionMeta) => (onPick ? onPick(item, source) : setPending({ item, source }));
  const show = (item: MediaItem) => previewFromMigration({ sourceId: item.sourceId, url: item.url, seed: item });
  const editQuery = () => {
    const input = rootRef.current?.querySelector<HTMLInputElement>('form[role="search"] input');
    input?.focus();
    input?.select();
  };
  const retryFailed = () => failedRows.forEach((r) => void retry(r.id));
  const retryPaused = async (list = pausedRows) => {
    for (const { source } of list) await retryPausedSource(source.id, () => retry(source.id, true));
  };
  // Back online: what failed for lack of connection is asked again by itself.
  const reconnect = useRef<() => void>(() => undefined);
  useEffect(() => {
    reconnect.current = () => failedRows.forEach((r) => r.result?.kind === 'network' && void retry(r.id));
  });
  useEffect(() => {
    const onOnline = () => reconnect.current();
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, []);
  const names = (list: typeof rows) => list.map((r) => r.source.name).join(', ');

  const noun = subject.type === 'anime' ? 'anime' : 'manga';
  const noAnswer = offline
    ? 'Sin conexión a internet.'
    : failedRows.length === 0
      ? pausedRows.length === 0
        ? 'Las fuentes están protegidas por su web.'
        : 'Las fuentes están en pausa.'
      : failedRows.every((r) => r.result?.kind === 'network')
        ? 'Las fuentes no respondieron. Puede que no haya conexión.'
        : 'Las fuentes no respondieron.';
  const progressLine =
    progress === null ? (
      <Skeleton className="mt-0.5 h-3.5 w-28" />
    ) : (
      // Nothing finished yet: the line stays empty (an unfinished chapter is still progress).
      <span className="min-h-[18px] text-[13px] text-(--md-on-surface-variant)">{lastRead >= 0 ? `${subject.type === 'anime' ? 'Visto' : 'Leído'} hasta el ${lastRead}` : ''}</span>
    );

  return (
    <div ref={rootRef} {...guard} data-no-tab-swipe className="absolute inset-0 z-[7] flex flex-col bg-(--md-surface)">
      {/* `inert` and not only `aria-modal` on the settings: Android ignores it and reads what is under them. */}
      <div className="contents" inert={settingsOpen}>
        <div className="flex shrink-0 items-center pr-1.5">
          <div className="min-w-0 flex-1">
            <M3SearchBar value={query} onChange={setQuery} onSubmit={setSubmitted} onBack={onClose} autoFocus={empty} placeholder="Buscar en tus fuentes…" />
          </div>
          <M3IconButton icon={Settings2} label="Ajustes de migración" onClick={() => setSettingsOpen(true)} />
        </div>
        {/* Space kept even when idle, so the list does not move when a search starts or ends. */}
        <LinearProgress
          value={sources.length ? answered / sources.length : 0}
          label="Progreso de la búsqueda"
          flat
          className={cn('shrink-0 transition-opacity duration-300', !searching && 'opacity-0')}
        />
        {sources.length > 0 && !empty && (
          <div className="mx-auto flex w-full max-w-[920px] shrink-0 items-center gap-2 px-4 py-3">
            {pinnedHere && (
              <M3Chip selected={scope === 'pinned'} onClick={() => setPrefs({ scope: 'pinned' })}>
                <Pin size={14} aria-hidden /> Fijadas
              </M3Chip>
            )}
            {pinnedHere && (
              <M3Chip selected={scope === 'all'} onClick={() => setPrefs({ scope: 'all' })}>
                Todas
              </M3Chip>
            )}
            <span aria-hidden className="ml-auto truncate text-[13px] text-(--md-on-surface-variant) tabular-nums">
              {searching ? `Buscando… ${answered} de ${sources.length}` : unanswered ? '' : `${withHits} de ${sources.length} con resultados`}
            </span>
          </div>
        )}
        {/* Said once when it starts and once when it ends, not on every source. */}
        <p role="status" aria-live="polite" className="sr-only">
          {sources.length === 0 || empty
            ? ''
            : searching || comparing
              ? `Buscando «${submitted}» en ${sources.length} fuentes`
              : unanswered
                ? noAnswer
                : `Búsqueda terminada: ${withHits} de ${sources.length} fuentes con resultados.${best ? ` Mejor coincidencia: ${best.item.title}, en ${best.source.name}.` : ''}`}
        </p>

        <div className="k-scroll m3-safe-bottom min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto w-full max-w-[920px] pb-8">
            <SubjectHeader subject={subject} sourceName={from.missing ? `${from.name} (no instalada)` : from.name}>
              {progressLine}
            </SubjectHeader>

            {sources.length === 0 ? (
              <M3KaomojiEmpty message={`No tienes fuentes de ${noun} en tus idiomas.`} action={{ label: 'Elegir idiomas', icon: Languages, onClick: () => setLangsOpen(true) }} />
            ) : empty ? (
              <p className="flex items-center gap-2 px-4 pt-2 text-[14px] text-(--md-on-surface-variant)">
                <Search size={18} aria-hidden className="shrink-0" />
                Escribe el nombre para buscar
              </p>
            ) : unanswered ? (
              <M3KaomojiEmpty message={noAnswer} action={{ label: 'Reintentar', icon: RefreshCw, onClick: () => (failedRows.length ? retryFailed() : void retryPaused([...pausedRows, ...protectedRows])) }} />
            ) : (
              <>
                {!searching && withHits === 0 ? (
                  <M3KaomojiEmpty
                    message={failedRows.length + pausedRows.length + protectedRows.length ? `Las fuentes que respondieron no tienen «${submitted}».` : `Ninguna fuente tiene «${submitted}».`}
                    action={{ label: 'Probar otro nombre', icon: Search, onClick: editQuery }}
                  />
                ) : best ? (
                  <BestMatch best={best} pick={Boolean(onPick)} onChoose={() => choose(best.item, best.source)} onShow={() => show(best.item)} />
                ) : searching || comparing || progress === null ? (
                  <BestMatchSkeleton comparing={comparing} />
                ) : (
                  <Notice tone="info" icon={Search} className="mx-4 mb-2">
                    Ninguno se parece lo bastante. Revisa los resultados o prueba otro nombre.
                  </Notice>
                )}

                <div>
                  {shown.map(({ source, items }) => (
                    <section key={source.id} aria-label={source.name} className="pt-2">
                      <div className="flex min-h-12 items-center gap-2 px-4">
                        <h3 className="truncate text-[15px] font-medium tracking-normal text-(--md-on-surface)">{source.name}</h3>
                        <span className="shrink-0 text-[13px] text-(--md-on-surface-variant)">{langName(source.lang)}</span>
                        {source.id === subject.sourceId && (
                          <span className="shrink-0 rounded-full bg-(--md-secondary-container) px-2 py-0.5 text-[11px] font-medium text-(--md-on-secondary-container)">Actual</span>
                        )}
                        {pinned.includes(source.id) && <Pin size={13} className="shrink-0 text-(--md-on-surface-variant)" aria-label="Fijada" />}
                        {/* Only when something is wrong: it has just answered, so «Activa» says nothing. */}
                        {extensionHealth[source.id]?.status !== 'online' && <HealthPill health={extensionHealth[source.id]} />}
                      </div>
                      <ul className="k-noscroll flex gap-3 overflow-x-auto px-4 pb-3">
                        {items.map(({ item, score }, i) => (
                          <ResultCard key={item.id} index={i} item={item} score={score} pick={Boolean(onPick)} onChoose={() => choose(item, source)} onShow={() => show(item)} />
                        ))}
                      </ul>
                    </section>
                  ))}
                  {/* The next source to have a place takes the first one: nothing above moves. */}
                  {!prefs.onlyHits && Array.from({ length: Math.min(waiting, shown.length ? 1 : 3) }, (_, i) => <RowSkeleton key={i} />)}

                  {/* Sources without results, failed or paused: one compact line each, once the search ends. */}
                  {!searching && (failedRows.length > 0 || pausedRows.length > 0 || protectedRows.length > 0 || (!prefs.onlyHits && emptyRows.length > 0)) && (
                    <div className="mx-4 mt-3 flex flex-col overflow-hidden rounded-3xl bg-(--md-surface-container-low)">
                      {failedRows.length > 0 && (
                        <SummaryRow
                          icon={CircleAlert}
                          title={failedRows.length === 1 ? '1 fuente no respondió' : `${failedRows.length} fuentes no respondieron`}
                          detail={names(failedRows)}
                          action={
                            <M3Button icon={RefreshCw} label="Reintentar las fuentes que no respondieron" onClick={retryFailed}>
                              Reintentar
                            </M3Button>
                          }
                        />
                      )}
                      {pausedRows.length > 0 && (
                        <SummaryRow
                          icon={Hourglass}
                          title={pausedRows.length === 1 ? '1 fuente en pausa' : `${pausedRows.length} fuentes en pausa`}
                          detail={`${names(pausedRows)}. No se buscó en ellas para no saturarlas.`}
                          action={
                            <M3Button icon={RefreshCw} label="Reintentar ahora las fuentes en pausa" onClick={() => void retryPaused()}>
                              Reintentar
                            </M3Button>
                          }
                        />
                      )}
                      {protectedRows.length > 0 && (
                        <SummaryRow
                          icon={Shield}
                          title={protectedRows.length === 1 ? '1 fuente protegida por su web' : `${protectedRows.length} fuentes protegidas por su web`}
                          detail={names(protectedRows)}
                          action={
                            <M3Button icon={RefreshCw} label="Reintentar las fuentes protegidas por su web" onClick={() => void retryPaused(protectedRows)}>
                              Reintentar
                            </M3Button>
                          }
                        />
                      )}
                      {!prefs.onlyHits && emptyRows.length > 0 && <SummaryRow icon={SearchX} title={`Sin resultados en ${emptyRows.length}`} detail={names(emptyRows)} />}
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      </div>

      {pending && (
        <MigrateDialog
          key={pending.item.id}
          hidden={Boolean(preview)}
          subject={subject}
          item={pending.item}
          source={pending.source}
          onClose={() => setPending(null)}
          onDone={(outcome) => {
            setPending(null);
            onMigrated?.(outcome);
          }}
        />
      )}
      {settingsOpen && <MigrationSettingsPanel onClose={() => setSettingsOpen(false)} />}
      <LanguageFilterSheet open={langsOpen} onClose={() => setLangsOpen(false)} />
    </div>
  );
}

/* ═════════════════════ Pieces ═════════════════════ */

function BestMatch({ best, pick, onChoose, onShow }: { best: Best; pick: boolean; onChoose: () => void; onShow: () => void }) {
  const appear = useAppear(0, 'animate-fade-in');
  const same = best.score >= SAME_TITLE;
  const doubtful = best.score < CONFIDENT_MATCH;
  const gap = best.coverage && progressGap(best.item.type, best.coverage);
  const Hint = same ? Check : doubtful ? TriangleAlert : Sparkles;
  return (
    <section
      aria-labelledby="best-match-title"
      className={cn('mx-4 mb-2 rounded-3xl bg-(--md-surface-container-high) p-4', appear.className)}
      style={appear.style}
      onAnimationEnd={appear.onAnimationEnd}
    >
      <h3 id="best-match-title" className="flex items-center gap-1.5 pb-3 text-[13px] font-medium tracking-normal text-(--md-primary)">
        <Sparkles size={16} aria-hidden /> Mejor coincidencia
      </h3>
      <div className="flex min-h-[92px] items-center gap-4">
        <button
          type="button"
          aria-label={`Ver ${best.item.title}`}
          onPointerDown={m3Ripple}
          onClick={onShow}
          className="m3-state-layer m3-press relative h-[84px] w-14 shrink-0 overflow-hidden rounded-xl text-white"
        >
          <Cover url={best.item.thumbnailUrl} headers={best.item.headers} sourceId={best.item.sourceId} title={best.item.title} className="absolute inset-0 h-full w-full" />
        </button>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="line-clamp-2 text-[16px] leading-snug font-medium text-(--md-on-surface)">{best.item.title}</span>
          <span className="truncate text-[13px] text-(--md-on-surface-variant)">
            {best.source.name} · {langName(best.source.lang)}
          </span>
          <span className="flex items-center gap-1 text-[12.5px] text-(--md-on-surface-variant)">
            <Hint size={14} aria-hidden className="shrink-0" />
            <span className="truncate">
              {same ? 'Mismo título' : doubtful ? 'Comprueba que sea la misma obra' : 'Título muy parecido'}
              {best.coverage && best.coverage.total > 0 && best.coverage.covered === best.coverage.total && ' · Tiene todo tu progreso'}
            </span>
          </span>
          {gap && (
            <span className="flex items-center gap-1 text-[12.5px] text-(--md-on-surface-variant)">
              <TriangleAlert size={14} aria-hidden className="shrink-0" />
              <span className="line-clamp-2">{gap}</span>
            </span>
          )}
        </div>
      </div>
      <div className="flex justify-end gap-2 pt-3">
        <M3Button icon={Eye} onClick={onShow} label={`Ver ${best.item.title}`}>
          Ver
        </M3Button>
        <M3Button variant="filled" label={`${pick ? 'Elegir' : 'Migrar aquí:'} ${best.item.title}, en ${best.source.name}`} onClick={onChoose}>
          {pick ? 'Elegir' : 'Migrar aquí'}
        </M3Button>
      </div>
    </section>
  );
}

/** Holds the place of «Mejor coincidencia», at its size, until it is decided. */
function BestMatchSkeleton({ comparing }: { comparing: boolean }) {
  return (
    <section aria-hidden className="mx-4 mb-2 rounded-3xl bg-(--md-surface-container-low) p-4">
      <p className="flex items-center gap-1.5 pb-3 text-[13px] font-medium text-(--md-on-surface-variant)">
        <Sparkles size={16} /> {comparing ? 'Comparando capítulos…' : 'Buscando la mejor coincidencia…'}
      </p>
      <div className="flex min-h-[92px] items-center gap-4">
        <Skeleton className="h-[84px] w-14 shrink-0 rounded-xl" />
        <div className="flex min-w-0 flex-1 flex-col gap-2">
          <Skeleton className="h-4 w-[80%]" />
          <Skeleton className="h-3 w-1/2" />
          <Skeleton className="h-3 w-1/3" />
        </div>
      </div>
      <div className="flex justify-end pt-3">
        <Skeleton className="h-10 w-28 rounded-full" />
      </div>
    </section>
  );
}

/** A source still to come, the size of a real row. */
function RowSkeleton() {
  return (
    <div aria-hidden className="pt-2">
      <div className="flex min-h-12 items-center px-4">
        <Skeleton className="h-4 w-32" />
      </div>
      <CoverRowSkeleton />
    </div>
  );
}

function ResultCard({ item, score, index, pick, onChoose, onShow }: { item: MediaItem; score: number; index: number; pick: boolean; onChoose: () => void; onShow: () => void }) {
  const appear = useAppear(index);
  return (
    <li className={cn('flex w-[116px] shrink-0 flex-col gap-1.5', appear.className)} style={appear.style} onAnimationEnd={appear.onAnimationEnd}>
      <div className="m3-press relative aspect-[2/3] w-full overflow-hidden rounded-lg bg-(--md-surface-container)">
        <button
          type="button"
          aria-label={`${pick ? 'Elegir' : 'Migrar a'} ${item.title}${score >= SAME_TITLE ? ', mismo título' : ''}`}
          onPointerDown={m3Ripple}
          onClick={onChoose}
          className="m3-state-layer absolute inset-0 text-white focus-visible:-outline-offset-2"
        >
          <Cover url={item.thumbnailUrl} headers={item.headers} sourceId={item.sourceId} title={item.title} className="absolute inset-0 h-full w-full" />
        </button>
        {/* 48px target, 32px disc. */}
        <button type="button" aria-label={`Ver ${item.title}`} onClick={onShow} className="group/eye absolute right-0 bottom-0 flex size-12 items-center justify-center">
          <span className="flex size-8 items-center justify-center rounded-full bg-black/60 text-white transition-colors group-hover/eye:bg-black/75 group-active/eye:bg-black/85">
            <Eye size={15} aria-hidden />
          </span>
        </button>
        {score >= SAME_TITLE && (
          <span aria-hidden className="pointer-events-none absolute top-1.5 left-1.5 rounded-full bg-(--md-primary) px-2 py-0.5 text-[10.5px] font-medium text-(--md-on-primary)">
            Mismo título
          </span>
        )}
      </div>
      {/* The cover button already names it for screen readers; this is a bigger target for fingers. */}
      <span aria-hidden onClick={onChoose} className="line-clamp-2 min-h-[35px] cursor-pointer text-[12.5px] leading-snug text-(--md-on-surface)">
        {item.title}
      </span>
    </li>
  );
}

/** One line of the compact summary under the results. */
function SummaryRow({ icon: Icon, title, detail, action }: { icon: LucideIcon; title: string; detail?: string; action?: ReactNode }) {
  return (
    <div className="flex min-h-14 items-center gap-3 py-2 pr-2 pl-4">
      <Icon size={20} aria-hidden className="shrink-0 text-(--md-on-surface-variant)" />
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="text-[14px] text-(--md-on-surface)">{title}</span>
        {detail && <span className="line-clamp-2 text-[12.5px] text-(--md-on-surface-variant)">{detail}</span>}
      </div>
      {action}
    </div>
  );
}
