import { useMemo, useState } from 'react';
import { CircleCheck, Compass, Play, Search } from 'lucide-react';
import type { ProgressEntry } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api } from '@/lib/api';
import { useAsync } from '@/lib/hooks';
import { cn } from '@/lib/cn';
import { dayBucket, formatClock, formatNumber, formatTime, itemShort } from '@/lib/format';
import { Cover } from '@/components/Cover';
import { Button, EmptyState, ErrorState, PageHeader, ProgressBar, Skeleton, TextInput, TypePill } from '@/components/ui';

export function HistoryView({ active }: { active: boolean }) {
  const { mode, dataVersion, navigate, isMobile } = useApp();
  const [query, setQuery] = useState('');
  const history = useAsync(() => api().getHistory(300), [dataVersion], active);

  const groups = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = (history.data ?? []).filter(
      (h) => (mode === 'all' || h.type === mode) && (!q || h.mediaTitle.toLowerCase().includes(q) || h.itemName.toLowerCase().includes(q)),
    );
    const out: Array<{ day: string; items: ProgressEntry[] }> = [];
    list.forEach((h) => {
      const day = dayBucket(h.updatedAt);
      const last = out[out.length - 1];
      if (last && last.day === day) last.items.push(h);
      else out.push({ day, items: [h] });
    });
    return out;
  }, [history.data, mode, query]);

  const total = history.data?.length ?? 0;

  return (
    <div className="k-scroll h-full overflow-y-auto">
      <div className={cn('mx-auto flex max-w-[1100px] flex-col', isMobile ? 'px-4 pt-4 pb-8 [&_[role=tablist]]:max-w-full [&_[role=tablist]]:overflow-x-auto [&_[role=tablist]]:[scrollbar-width:none]' : 'px-8 pt-8 pb-16')}>
        <PageHeader
          compact={isMobile}
          title="Historial"
          kanji="履歴"
          subtitle={total ? `${total} sesiones de lectura y visionado` : 'Tu actividad reciente aparecerá aquí'}
          actions={
            <TextInput icon={Search} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Buscar en el historial…" className={isMobile ? 'h-10 w-full rounded-xl' : 'w-[280px]'} />
          }
        />

        {history.error ? (
          <ErrorState message={history.error} onRetry={history.reload} />
        ) : history.loading && !history.data ? (
          <div className="flex flex-col gap-3">
            {Array.from({ length: 6 }).map((_, i) => (
              <Skeleton key={i} className="h-[92px] rounded-2xl" />
            ))}
          </div>
        ) : groups.length === 0 ? (
          <EmptyState
            kanji="無"
            title={total ? 'Nada coincide' : 'Sin historial todavía'}
            description={
              total
                ? 'Prueba con otro término o cambia el modo Manga / Anime.'
                : 'Lee un capítulo o mira un episodio y Kaniyomi recordará exactamente dónde lo dejaste.'
            }
            action={
              !total ? (
                <Button variant="primary" icon={Compass} onClick={() => navigate('browse')}>
                  Ir a Explorar
                </Button>
              ) : undefined
            }
          />
        ) : (
          <div className="flex flex-col gap-8">
            {groups.map((g) => (
              <section key={g.day} className="flex flex-col gap-2">
                <div className="flex items-center gap-3 pb-1">
                  <h2 className="font-display text-[15px] font-semibold capitalize text-bone">{g.day}</h2>
                  <div className="h-px flex-1 bg-line" />
                  <span className="font-mono text-[11px] text-faint">{g.items.length}</span>
                </div>
                {g.items.map((h, i) => (
                  <HistoryRow key={`${h.mediaId}|${h.itemUrl}`} entry={h} index={i} />
                ))}
              </section>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}

function HistoryRow({ entry, index }: { entry: ProgressEntry; index: number }) {
  const { resumeProgress, openDetail, extensionById } = useApp();
  const [busy, setBusy] = useState(false);
  const ratio = entry.total > 0 ? entry.position / entry.total : 0;
  const where =
    entry.type === 'manga'
      ? `Página ${Math.min(entry.position + 1, entry.total || 1)} / ${entry.total || '?'}`
      : `${formatTime(entry.position)} / ${formatTime(entry.total)}`;

  return (
    <div
      className="group flex animate-fade-up items-center gap-4 rounded-2xl border border-transparent bg-panel p-3 transition-all hover:border-line-strong hover:bg-card"
      style={{ animationDelay: `${Math.min(index, 10) * 25}ms` }}
    >
      <button
        onClick={() =>
          openDetail({
            sourceId: entry.sourceId,
            url: entry.mediaUrl,
            seed: { id: entry.mediaId, title: entry.mediaTitle, thumbnailUrl: entry.thumbnailUrl, headers: entry.headers, type: entry.type },
          })
        }
        className="shrink-0"
        title="Ver detalle"
      >
        <Cover url={entry.thumbnailUrl} headers={entry.headers} sourceId={entry.sourceId} title={entry.mediaTitle} className="h-[68px] w-[46px] rounded-lg" />
      </button>
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex items-center gap-2">
          <span className="truncate font-display text-[15px] font-semibold text-bone">{entry.mediaTitle}</span>
          <TypePill type={entry.type} />
        </div>
        <span className="truncate text-[13px] text-muted">
          {entry.itemName || `${itemShort(entry.type)} ${formatNumber(entry.itemNumber)}`}
          <span className="text-faint"> · {extensionById(entry.sourceId)?.name ?? entry.sourceId}</span>
        </span>
        <div className="flex items-center gap-3">
          <ProgressBar value={entry.completed ? 1 : ratio} tone={entry.completed ? 'jade' : 'crab'} className="w-40" />
          <span className={cn('text-[11.5px]', entry.completed ? 'text-jade' : 'text-faint')}>
            {entry.completed ? (
              <span className="flex items-center gap-1">
                <CircleCheck size={12} /> Completado
              </span>
            ) : (
              where
            )}
          </span>
        </div>
      </div>
      <span className="shrink-0 font-mono text-[11.5px] text-faint">{formatClock(entry.updatedAt)}</span>
      <Button
        size="sm"
        variant="outline"
        icon={busy ? undefined : Play}
        loading={busy}
        onClick={async () => {
          setBusy(true);
          await resumeProgress(entry);
          setBusy(false);
        }}
        className="opacity-70 group-hover:opacity-100"
      >
        {entry.completed ? 'Siguiente' : 'Reanudar'}
      </Button>
    </div>
  );
}
