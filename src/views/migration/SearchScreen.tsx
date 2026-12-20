/**
 * Search for one title in the other sources (Aniyomi / Mihon `MigrateSearchScreen`).
 *
 * Opened straight from the title, the library or Explorar → Migrar. Searches the sources of the
 * languages in use (Explorar → Filtrar idiomas) — not every language of every multi-language
 * source — or only the pinned ones, and puts the best match on top.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Check, CircleAlert, Eye, Hourglass, Languages, Pin, RefreshCw, Search, SearchX, Settings2, Sparkles, TriangleAlert, type LucideIcon } from 'lucide-react';
import type { ExtensionMeta, MediaItem } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { cn } from '@/lib/cn';
import { useBackHandler, BACK_PRIORITY } from '@/lib/backHandler';
import { usePreference } from '@/lib/preferences';
import {
  CONFIDENT_MATCH,
  MIN_MATCH,
  SAME_TITLE,
  defaultSourceTier,
  lastReadNumber,
  migrationPrefsStore,
  migrationPreviewStore,
  previewFromMigration,
  titleSimilarity,
  useMigrationStore,
  type MigrationOutcome,
  type MigrationSubject,
} from '@/lib/migration';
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
import { CoverRowSkeleton, LinearProgress, Notice, SubjectHeader, useAppear, useFlip, useSourceLabel } from './common';

interface Scored {
  item: MediaItem;
  score: number;
}

interface Best {
  source: ExtensionMeta;
  item: MediaItem;
  score: number;
}

/** 3 «Mismo título», 2 confident, 1 a candidate: the card only moves to a strictly higher one. */
const tierOf = (score: number) => (score >= SAME_TITLE ? 3 : score >= CONFIDENT_MATCH ? 2 : score >= MIN_MATCH ? 1 : 0);

/**
 * Keeps «Mejor coincidencia» where it is once shown: results arriving later replace it only with a
 * strictly better tier, never with a tie, so a quick tap never lands on a source it just switched to.
 * It starts over with a new search.
 */
function useStableBest(candidate: Best | null, present: (b: Best) => boolean, searchKey: string): Best | null {
  const [state, setState] = useState<{ key: string; best: Best | null }>({ key: searchKey, best: null });
  let shown = state.key === searchKey ? state.best : null;
  if (shown && !present(shown)) shown = null;
  if (candidate && (!shown || tierOf(candidate.score) > tierOf(shown.score))) shown = candidate;
  if (state.key !== searchKey || state.best !== shown) setState({ key: searchKey, best: shown });
  return shown;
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
  const { extensions, extensionHealth, retryPausedSource } = useApp();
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
  /** Last chapter / episode read; null while it loads, -1 for none. */
  const [lastRead, setLastRead] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    void lastReadNumber(subject.mediaId).then((n) => live && setLastRead(n));
    return () => {
      live = false;
    };
  }, [subject.mediaId]);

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
  const sources = useMemo(
    () => (sourcesOverride ? [...sourcesOverride] : scope === 'pinned' ? eligible.filter((e) => pinned.includes(e.id) || e.id === subject.sourceId) : eligible),
    [sourcesOverride, eligible, scope, pinned, subject.sourceId],
  );
  /** Priority of each source when the list was given in order. */
  const priority = useMemo(() => (sourcesOverride ? new Map(sourcesOverride.map((s, i) => [s.id, i])) : null), [sourcesOverride]);
  const { results, retry } = useMultiSearch(sources, submitted);

  /** The subject's own language, else the first one in use: ties go to it. */
  const ownLang = useMemo(() => {
    const own = extensions.find((e) => e.id === subject.sourceId)?.lang;
    return own ? langKey(own) : enabledLangs[0];
  }, [extensions, subject.sourceId, enabledLangs]);
  const rankOf = (source: ExtensionMeta) =>
    priority ? (priority.get(source.id) ?? Infinity) : Number(!pinned.includes(source.id)) * 10 + defaultSourceTier(source);

  const rows = useMemo(() => {
    const scored = sources.map((source) => {
      const result = results[source.id];
      const items: Scored[] = (result?.items ?? [])
        .filter((item) => item.id !== subject.mediaId)
        .map((item) => ({ item, score: titleSimilarity(subject.title, item.title) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 12);
      const status = items.length ? 0 : !result || result.status === 'loading' ? 1 : result.status === 'done' ? 3 : 2;
      return { source, result, items, best: items[0]?.score ?? -1, status };
    });
    const sameLang = (s: ExtensionMeta) => Number(langKey(s.lang) === ownLang);
    return scored.sort(
      (a, b) =>
        a.status - b.status ||
        tierOf(b.best) - tierOf(a.best) ||
        sameLang(b.source) - sameLang(a.source) ||
        b.best - a.best ||
        rankOf(a.source) - rankOf(b.source) ||
        a.source.name.localeCompare(b.source.name, 'es'),
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sources, results, subject.mediaId, subject.title, pinned, ownLang, priority]);

  /** Best first result of any source: tier, then the subject's language, then score, then priority. */
  const candidate = useMemo<Best | null>(() => {
    const first = rows.find((r) => r.items[0] && r.items[0].score >= MIN_MATCH);
    return first ? { source: first.source, ...first.items[0] } : null;
  }, [rows]);
  const best = useStableBest(
    candidate,
    (b) => rows.some((r) => r.source.id === b.source.id && r.items.some((x) => x.item.id === b.item.id)),
    `${submitted}\n${sources.map((x) => x.id).join(',')}`,
  );

  const answered = sources.filter((s) => results[s.id] && results[s.id].status !== 'loading').length;
  /** Nothing to search yet (a title of only spaces, or the field cleared): no source is asked. */
  const empty = !submitted;
  const searching = !empty && answered < sources.length;
  const hits = rows.filter((r) => r.items.length > 0);
  const loadingRows = rows.filter((r) => r.status === 1);
  const emptyRows = rows.filter((r) => r.status === 3);
  const failedRows = rows.filter((r) => r.result?.status === 'error');
  const pausedRows = rows.filter((r) => r.result?.status === 'paused');
  const withHits = hits.length;
  const setPrefs = (patch: Partial<typeof prefs>) => migrationPrefsStore.set({ ...migrationPrefsStore.get(), ...patch });

  const rootRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  useFlip(listRef);

  const choose = (item: MediaItem, source: ExtensionMeta) => (onPick ? onPick(item, source) : setPending({ item, source }));
  const show = (item: MediaItem) => previewFromMigration({ sourceId: item.sourceId, url: item.url, seed: item });
  const editQuery = () => {
    const input = rootRef.current?.querySelector<HTMLInputElement>('form[role="search"] input');
    input?.focus();
    input?.select();
  };
  const retryPaused = async () => {
    for (const { source } of pausedRows) await retryPausedSource(source.id, () => retry(source.id, true));
  };
  const names = (list: typeof rows) => list.map((r) => r.source.name).join(', ');

  const noun = subject.type === 'anime' ? 'anime' : 'manga';
  const progressLine =
    lastRead === null ? (
      <Skeleton className="mt-0.5 h-3.5 w-28" />
    ) : (
      // Nothing finished yet: the line stays empty (an unfinished chapter is still progress).
      <span className="min-h-[18px] text-[13px] text-(--md-on-surface-variant)">{lastRead >= 0 ? `${subject.type === 'anime' ? 'Visto' : 'Leído'} hasta el ${lastRead}` : ''}</span>
    );

  return (
    <div ref={rootRef} data-no-tab-swipe className="absolute inset-0 z-[7] flex flex-col bg-(--md-surface)">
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
            {searching ? `Buscando… ${answered}/${sources.length}` : `${withHits} de ${sources.length} con resultados`}
          </span>
        </div>
      )}
      {/* Said once when it starts and once when it ends, not on every source. */}
      <p role="status" aria-live="polite" className="sr-only">
        {sources.length === 0 || empty
          ? ''
          : searching
            ? `Buscando «${submitted}» en ${sources.length} fuentes`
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
          ) : !searching && withHits === 0 ? (
            <M3KaomojiEmpty message={`Ninguna fuente tiene «${submitted}».`} action={{ label: 'Probar otro nombre', icon: Search, onClick: editQuery }} />
          ) : (
            <>
              {best ? (
                <BestMatch key={`${best.source.id}:${best.item.id}`} best={best} pick={Boolean(onPick)} onChoose={() => choose(best.item, best.source)} onShow={() => show(best.item)} />
              ) : searching ? (
                <BestMatchSkeleton />
              ) : (
                <Notice tone="info" icon={Search} className="mx-4 mb-2">
                  Ninguno se parece lo bastante. Revisa los resultados o prueba otro nombre.
                </Notice>
              )}

              <div ref={listRef}>
                {[...hits, ...(prefs.onlyHits ? [] : loadingRows)].map(({ source, result, items }) => (
                  <section key={source.id} data-flip={source.id} aria-label={source.name} className="pt-2">
                    <div className="flex min-h-12 items-center gap-2 px-4">
                      <h3 className="truncate text-[15px] font-medium tracking-normal text-(--md-on-surface)">{source.name}</h3>
                      <span className="shrink-0 text-[13px] text-(--md-on-surface-variant)">{langName(source.lang)}</span>
                      {source.id === subject.sourceId && (
                        <span className="shrink-0 rounded-full bg-(--md-secondary-container) px-2 py-0.5 text-[11px] font-medium text-(--md-on-secondary-container)">Actual</span>
                      )}
                      {pinned.includes(source.id) && <Pin size={13} className="shrink-0 text-(--md-on-surface-variant)" aria-label="Fijada" />}
                      <HealthPill health={extensionHealth[source.id]} />
                    </div>
                    {!result || result.status === 'loading' ? (
                      <CoverRowSkeleton />
                    ) : (
                      <ul className="k-noscroll flex gap-3 overflow-x-auto px-4 pb-3">
                        {items.map(({ item, score }, i) => (
                          <ResultCard key={item.id} index={i} item={item} score={score} pick={Boolean(onPick)} onChoose={() => choose(item, source)} onShow={() => show(item)} />
                        ))}
                      </ul>
                    )}
                  </section>
                ))}

                {/* Sources without results, failed or paused: one compact line each, not a card per source. */}
                {(failedRows.length > 0 || pausedRows.length > 0 || (!prefs.onlyHits && emptyRows.length > 0)) && (
                  <div data-flip="summary" className="mx-4 mt-3 flex flex-col overflow-hidden rounded-3xl bg-(--md-surface-container-low)">
                    {failedRows.length > 0 && (
                      <SummaryRow
                        icon={CircleAlert}
                        title={failedRows.length === 1 ? '1 fuente no respondió' : `${failedRows.length} fuentes no respondieron`}
                        detail={names(failedRows)}
                        action={
                          <M3Button icon={RefreshCw} label="Reintentar las fuentes que no respondieron" onClick={() => failedRows.forEach((r) => void retry(r.source.id))}>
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
                    {!prefs.onlyHits && emptyRows.length > 0 && <SummaryRow icon={SearchX} title={`Sin resultados en ${emptyRows.length}`} detail={names(emptyRows)} />}
                  </div>
                )}
              </div>
            </>
          )}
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
  const appear = useAppear();
  const same = best.score >= SAME_TITLE;
  const doubtful = best.score < CONFIDENT_MATCH;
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
      <div className="flex items-center gap-4">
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
            {same ? 'Mismo título' : doubtful ? 'Comprueba que sea la misma obra' : 'Título muy parecido'}
          </span>
        </div>
      </div>
      <div className="flex justify-end gap-2 pt-3">
        <M3Button icon={Eye} onClick={onShow} label={`Ver ${best.item.title}`}>
          Ver
        </M3Button>
        <M3Button variant="filled" label={`${pick ? 'Elegir' : 'Migrar a'} ${best.item.title} en ${best.source.name}`} onClick={onChoose}>
          {pick ? 'Elegir' : 'Migrar aquí'}
        </M3Button>
      </div>
    </section>
  );
}

/** Holds the place of «Mejor coincidencia» while the sources answer. */
function BestMatchSkeleton() {
  return (
    <section aria-hidden className="mx-4 mb-2 rounded-3xl bg-(--md-surface-container-low) p-4">
      <p className="flex items-center gap-1.5 pb-3 text-[13px] font-medium text-(--md-on-surface-variant)">
        <Sparkles size={16} /> Buscando la mejor coincidencia…
      </p>
      <div className="flex items-center gap-4">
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
        {/* 44px target, 32px disc. */}
        <button type="button" aria-label={`Ver ${item.title}`} onClick={onShow} className="group/eye absolute right-0 bottom-0 flex size-11 items-center justify-center">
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
      <span aria-hidden onClick={onChoose} className="line-clamp-2 min-h-[34px] cursor-pointer text-[12.5px] leading-snug text-(--md-on-surface)">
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
