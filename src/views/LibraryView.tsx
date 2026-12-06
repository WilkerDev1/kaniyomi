import { useMemo, useState } from 'react';
import { ArrowRight, BookOpen, Clapperboard, Compass, Layers, Play, Search } from 'lucide-react';
import type { LibraryEntry, ProgressEntry } from '@shared/types';
import { useApp, type ModeFilter } from '@/context/AppContext';
import { api } from '@/lib/api';
import { useAsync } from '@/lib/hooks';
import { cn } from '@/lib/cn';
import { formatNumber, formatRelative, itemShort } from '@/lib/format';
import { getPreferences, usePreference } from '@/lib/preferences';
import { Cover } from '@/components/Cover';
import { PosterCard, PosterGrid, PosterSkeleton } from '@/components/PosterCard';
import {
  Button,
  EmptyState,
  ErrorState,
  PageHeader,
  ProgressBar,
  Segmented,
  SelectInput,
  Skeleton,
  Spinner,
  TextInput,
  TypePill,
} from '@/components/ui';

type SortKey = 'recent' | 'added' | 'title';

export function LibraryView({ active }: { active: boolean }) {
  const { mode, setMode, dataVersion, openDetail, navigate, extensionById, isMobile } = useApp();
  const [query, setQuery] = useState('');
  const [sort, setSort] = useState<SortKey>(() => getPreferences().librarySort);
  const showNsfw = usePreference('showNsfw');
  const [category, setCategory] = useState<string>('__all');

  // `active` is part of the loader deps → data refreshes every time the view becomes visible.
  const library = useAsync(() => api().getLibrary(), [dataVersion], active);
  const history = useAsync(() => api().getHistory(10), [dataVersion], active);

  // Global +18 filter (Ajustes → Biblioteca): hide titles from NSFW sources unless enabled.
  const entries = useMemo(
    () => (library.data ?? []).filter((e) => showNsfw || !extensionById(e.sourceId)?.nsfw),
    [library.data, showNsfw, extensionById],
  );
  const categories = useMemo(() => [...new Set(entries.map((e) => e.category).filter(Boolean))], [entries]);

  const counts = useMemo(
    () => ({
      all: entries.length,
      manga: entries.filter((e) => e.type === 'manga').length,
      anime: entries.filter((e) => e.type === 'anime').length,
    }),
    [entries],
  );

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = entries.filter(
      (e) =>
        (mode === 'all' || e.type === mode) &&
        (category === '__all' || e.category === category) &&
        (!q || e.title.toLowerCase().includes(q) || e.author?.toLowerCase().includes(q)),
    );
    return [...list].sort((a, b) => {
      if (sort === 'title') return a.title.localeCompare(b.title, 'es');
      if (sort === 'added') return b.addedAt - a.addedAt;
      return b.lastUpdatedAt - a.lastUpdatedAt;
    });
  }, [entries, mode, category, query, sort]);

  const resume = useMemo(() => {
    const seen = new Set<string>();
    return (history.data ?? []).filter((h) => {
      if (seen.has(h.mediaId) || (mode !== 'all' && h.type !== mode)) return false;
      seen.add(h.mediaId);
      return true;
    });
  }, [history.data, mode]);

  const progressByMedia = useMemo(() => {
    const m = new Map<string, ProgressEntry>();
    (history.data ?? []).forEach((h) => {
      if (!m.has(h.mediaId)) m.set(h.mediaId, h);
    });
    return m;
  }, [history.data]);

  const openEntry = (e: LibraryEntry) =>
    openDetail({
      sourceId: e.sourceId,
      url: e.url,
      seed: { id: e.mediaId, title: e.title, thumbnailUrl: e.thumbnailUrl, headers: e.headers, author: e.author, type: e.type, status: e.status },
    });

  return (
    <div className="k-scroll h-full overflow-y-auto">
      <div className={cn('mx-auto flex max-w-[1500px] flex-col', isMobile ? 'px-4 pt-3 pb-8' : 'px-8 pt-8 pb-16')}>
        {isMobile ? (
          <p className="pb-3 font-mono text-[11px] text-faint">
            {library.loading && !library.data
              ? 'Cargando tu colección…'
              : `${counts.all} ${counts.all === 1 ? 'obra' : 'obras'} · ${counts.manga} manga · ${counts.anime} anime`}
          </p>
        ) : (
        <PageHeader
          title="Biblioteca"
          kanji="書庫"
          subtitle={
            library.loading && !library.data
              ? 'Cargando tu colección…'
              : `${counts.all} ${counts.all === 1 ? 'obra guardada' : 'obras guardadas'} · ${counts.manga} manga · ${counts.anime} anime`
          }
          actions={
            <Button variant="outline" icon={Compass} onClick={() => navigate('browse')}>
              Descubrir más
            </Button>
          }
        />
        )}

        {/* Continue row */}
        {(history.loading && !history.data) || resume.length > 0 ? (
          <section className={cn('flex flex-col', isMobile ? 'mb-5 gap-3' : 'mb-10 gap-4')}>
            <div className="flex items-baseline justify-between gap-3">
              <h2 className={cn('font-display font-semibold text-bone', isMobile ? 'text-[15px]' : 'text-lg')}>
                {mode === 'anime' ? 'Continuar viendo' : mode === 'manga' ? 'Continuar leyendo' : isMobile ? 'Continuar' : 'Continuar leyendo / viendo'}
              </h2>
              <button onClick={() => navigate('history')} className="flex shrink-0 items-center gap-1 text-[13px] text-muted hover:text-glow">
                {isMobile ? 'Historial' : 'Historial completo'} <ArrowRight size={13} />
              </button>
            </div>
            <div className={cn('k-noscroll flex overflow-x-auto pb-2', isMobile ? '-mx-4 snap-x snap-mandatory gap-3 scroll-px-4 px-4' : '-mx-8 gap-4 px-8')}>
              {history.loading && !history.data
                ? Array.from({ length: 4 }).map((_, i) => (
                    <Skeleton key={i} className={cn('h-[132px] shrink-0 rounded-2xl', isMobile ? 'w-[min(340px,84vw)]' : 'w-[340px]')} />
                  ))
                : resume.map((h, i) => <ResumeCard key={h.mediaId} entry={h} index={i} sourceName={extensionById(h.sourceId)?.name} />)}
            </div>
          </section>
        ) : null}

        {/* Filters */}
        {isMobile ? (
          <div className="sticky top-0 z-10 -mx-4 mb-4 flex items-center gap-2 border-b border-line/60 bg-canvas/95 px-4 py-2.5">
            <TextInput
              icon={Search}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filtrar biblioteca…"
              className="h-10 min-w-0 flex-1 rounded-xl"
            />
            {categories.length > 1 && (
              <SelectInput value={category} onChange={(e) => setCategory(e.target.value)} className="h-10 w-[38%] max-w-[140px] min-w-0 rounded-xl text-[13px]" aria-label="Categoría">
                <option value="__all">Todas</option>
                {categories.map((c) => (
                  <option key={c} value={c}>
                    {c}
                  </option>
                ))}
              </SelectInput>
            )}
            <SelectInput value={sort} onChange={(e) => setSort(e.target.value as SortKey)} className="h-10 w-[30%] max-w-[120px] min-w-0 rounded-xl text-[13px]" aria-label="Orden">
              <option value="recent">Reciente</option>
              <option value="added">Añadidos</option>
              <option value="title">A–Z</option>
            </SelectInput>
          </div>
        ) : (
        <div className="sticky top-0 z-10 -mx-8 mb-6 flex flex-wrap items-center gap-3 border-b border-line/60 bg-canvas/90 px-8 py-3 backdrop-blur-xl">
          <Segmented<ModeFilter>
            value={mode}
            onChange={setMode}
            options={[
              { value: 'all', label: 'Todo', icon: Layers, count: counts.all },
              { value: 'manga', label: 'Manga', icon: BookOpen, count: counts.manga },
              { value: 'anime', label: 'Anime', icon: Clapperboard, count: counts.anime },
            ]}
          />
          {categories.length > 1 && (
            <SelectInput value={category} onChange={(e) => setCategory(e.target.value)} className="h-8.5">
              <option value="__all">Todas las categorías</option>
              {categories.map((c) => (
                <option key={c} value={c}>
                  {c}
                </option>
              ))}
            </SelectInput>
          )}
          <TextInput
            icon={Search}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filtrar por título o autor…"
            className="h-8.5 w-[280px]"
          />
          <div className="flex-1" />
          <SelectInput value={sort} onChange={(e) => setSort(e.target.value as SortKey)} className="h-8.5 text-[13px]">
            <option value="recent">Actividad reciente</option>
            <option value="added">Añadidos recientemente</option>
            <option value="title">Título (A–Z)</option>
          </SelectInput>
        </div>
        )}

        {library.error ? (
          <ErrorState message={library.error} onRetry={library.reload} />
        ) : library.loading && !library.data ? (
          <PosterGrid>
            {Array.from({ length: 12 }).map((_, i) => (
              <PosterSkeleton key={i} />
            ))}
          </PosterGrid>
        ) : entries.length === 0 ? (
          <EmptyState
            kanji="空"
            title="Tu biblioteca está vacía… por ahora"
            description="Explora tus fuentes de manga y anime, abre una obra y pulsa «Añadir a Biblioteca». Tu cangrejo la guardará aquí con tu progreso."
            action={
              <Button variant="primary" icon={Compass} onClick={() => navigate('browse')}>
                Ir a Explorar
              </Button>
            }
          />
        ) : filtered.length === 0 ? (
          <EmptyState
            compact
            title="Sin coincidencias"
            description={query ? `Nada en tu biblioteca coincide con «${query}».` : 'No hay obras para este filtro.'}
            action={
              query ? (
                <Button size="sm" onClick={() => setQuery('')}>
                  Limpiar búsqueda
                </Button>
              ) : undefined
            }
          />
        ) : (
          <PosterGrid>
            {filtered.map((e, i) => {
              const p = progressByMedia.get(e.mediaId);
              return (
                <PosterCard
                  key={e.mediaId}
                  index={i}
                  title={e.title}
                  type={e.type}
                  thumbnailUrl={e.thumbnailUrl}
                  headers={e.headers}
                  sourceId={e.sourceId}
                  sourceLabel={extensionById(e.sourceId)?.name ?? e.sourceId}
                  subtitle={
                    p ? `${itemShort(p.type)} ${formatNumber(p.itemNumber)} · ${formatRelative(p.updatedAt)}` : e.author || 'Sin empezar'
                  }
                  progress={p && p.total > 0 ? (p.completed ? 1 : p.position / p.total) : undefined}
                  unreadCount={e.unreadCount}
                  onClick={() => openEntry(e)}
                />
              );
            })}
          </PosterGrid>
        )}
      </div>
    </div>
  );
}

function ResumeCard({ entry, index, sourceName }: { entry: ProgressEntry; index: number; sourceName?: string }) {
  const { resumeProgress, isMobile } = useApp();
  const [busy, setBusy] = useState(false);
  const ratio = entry.total > 0 ? entry.position / entry.total : 0;
  const detail =
    entry.type === 'manga'
      ? `Página ${Math.min(entry.position + 1, entry.total || entry.position + 1)} de ${entry.total || '?'}`
      : entry.total > 0
        ? `${Math.round(ratio * 100)}% visto`
        : 'En progreso';

  return (
    <button
      onClick={async () => {
        setBusy(true);
        await resumeProgress(entry);
        setBusy(false);
      }}
      className={cn(
        'group relative flex h-[132px] shrink-0 animate-fade-up overflow-hidden rounded-2xl border border-line bg-panel text-left transition-all duration-300',
        isMobile ? 'w-[min(340px,84vw)] snap-start active:border-crab/40' : 'w-[340px] hover:-translate-y-1 hover:border-crab/40 hover:shadow-poster',
      )}
      style={{ animationDelay: `${index * 40}ms` }}
    >
      <Cover url={entry.thumbnailUrl} headers={entry.headers} sourceId={entry.sourceId} title={entry.mediaTitle} className="h-full w-[88px] shrink-0" />
      <div className="pointer-events-none absolute inset-0 bg-gradient-to-r from-transparent via-transparent to-crab/[0.06] opacity-0 transition-opacity group-hover:opacity-100" />
      <div className="relative flex min-w-0 flex-1 flex-col justify-between p-3.5">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-1.5">
            <TypePill type={entry.type} />
            {sourceName && <span className="truncate font-mono text-[10px] text-faint">{sourceName}</span>}
          </div>
          <span className="line-clamp-1 font-display text-[15px] font-semibold text-bone">{entry.mediaTitle}</span>
          <span className="line-clamp-1 text-xs text-muted">
            {entry.itemName || `${itemShort(entry.type)} ${formatNumber(entry.itemNumber)}`}
          </span>
        </div>
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between text-[11px] text-faint">
            <span>{entry.completed ? 'Completado · sigue el próximo' : detail}</span>
            <span>{formatRelative(entry.updatedAt)}</span>
          </div>
          <ProgressBar value={entry.completed ? 1 : ratio} tone={entry.completed ? 'jade' : 'crab'} />
        </div>
      </div>
      <span
        className={cn(
          'absolute top-3 right-3 flex size-8 items-center justify-center rounded-full bg-crab text-[#1a0d05] shadow-lg transition-all duration-200',
          busy || isMobile ? 'scale-100 opacity-100' : 'scale-75 opacity-0 group-hover:scale-100 group-hover:opacity-100',
        )}
      >
        {busy ? <Spinner size={15} className="text-[#1a0d05]" /> : <Play size={14} fill="currentColor" />}
      </span>
    </button>
  );
}
