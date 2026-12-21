import { useMemo, type ReactNode } from 'react';
import { BookOpen, CheckCheck, Clock, Download, LibraryBig, Play, type LucideIcon } from 'lucide-react';
import type { DownloadTask, LibraryEntry, MediaType, ProgressEntry } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api } from '@/lib/api';
import { HISTORY_LIMIT, recentHistory } from '@/lib/history';
import { useAsync } from '@/lib/hooks';
import { formatCount } from '@/lib/format';
import { formatBytes } from './DownloadsView';
import { M3Error, M3Loading, M3MediaTabs, M3Screen, M3TopAppBar, useMediaTab, type SubScreenProps } from './HistoryView';
import { useSourceLabel } from './migration/common';

/** Rough average used to turn pages read into reading time. */
const SECONDS_PER_PAGE = 12;
const TOP_SOURCES = 5;

function formatDuration(seconds: number): string {
  const minutes = Math.round(seconds / 60);
  if (minutes < 1) return seconds > 0 ? '< 1 min' : '0 min';
  const d = Math.floor(minutes / 1440);
  const h = Math.floor((minutes % 1440) / 60);
  const m = minutes % 60;
  if (d > 0) return h > 0 ? `${d} d ${h} h` : `${d} d`;
  if (h > 0) return m > 0 ? `${h} h ${m} min` : `${h} h`;
  return `${m} min`;
}

/** Seconds spent on one entry: playback position for anime, pages × average for manga. */
function secondsSpent(h: ProgressEntry): number {
  if (h.type === 'anime') return Math.max(0, h.completed && h.total > 0 ? h.total : h.position);
  const pages = h.completed && h.total > 0 ? h.total : h.position + 1;
  return Math.max(0, pages) * SECONDS_PER_PAGE;
}

function computeStats(type: MediaType, library: LibraryEntry[], progress: ProgressEntry[], downloads: DownloadTask[] | null) {
  const entries = library.filter((e) => e.type === type);
  const completed = entries.filter((e) => e.status === 'COMPLETED').length;
  const ongoing = entries.filter((e) => e.status === 'ONGOING').length;
  const bySource = new Map<string, number>();
  for (const e of entries) bySource.set(e.sourceId, (bySource.get(e.sourceId) ?? 0) + 1);
  const saved = downloads?.filter((t) => t.type === type && t.status === 'completed') ?? null;
  return {
    total: entries.length,
    completed,
    ongoing,
    other: entries.length - completed - ongoing,
    started: new Set(progress.map((h) => h.mediaId)).size,
    itemsDone: progress.filter((h) => h.completed).length,
    itemsInProgress: progress.filter((h) => !h.completed).length,
    seconds: progress.reduce((sum, h) => sum + secondsSpent(h), 0),
    sources: [...bySource].sort((a, b) => b[1] - a[1]),
    downloaded: saved?.length ?? null,
    downloadedBytes: saved?.reduce((sum, t) => sum + t.bytesDownloaded, 0) ?? null,
  };
}

export function StatisticsView({ active = true, onBack }: SubScreenProps) {
  const { dataVersion } = useApp();
  const sourceLabel = useSourceLabel();
  const [tab, setTab] = useMediaTab();
  const data = useAsync(
    async () => {
      const [library, history, downloads] = await Promise.all([
        api().getLibrary(),
        recentHistory(),
        // Downloads are a secondary figure: shown as «—» when they can't be read.
        (async () => api().listDownloads())().catch(() => null),
      ]);
      return { library, history, downloads };
    },
    [dataVersion],
    active,
  );
  const stats = useMemo(() => data.data && computeStats(tab, data.data.library, data.data.history[tab], data.data.downloads), [data.data, tab]);
  const manga = tab === 'manga';

  return (
    <M3Screen
      header={
        <>
          <M3TopAppBar title="Estadísticas" onBack={onBack} />
          <M3MediaTabs value={tab} onChange={setTab} />
        </>
      }
    >
      {data.error && !data.data ? (
        <M3Error message={data.error} onRetry={data.reload} />
      ) : !stats ? (
        <M3Loading />
      ) : (
        <div className="flex flex-col gap-5 px-4 pt-4 pb-8">
          <Section title="Resumen">
            <StatRow>
              <Stat icon={LibraryBig} value={formatCount(stats.total)} label="En la biblioteca" />
              <Stat icon={Clock} value={formatDuration(stats.seconds)} label={manga ? 'Lectura estimada' : 'Visto (estimado)'} />
              <Stat
                icon={manga ? BookOpen : Play}
                value={formatCount(stats.itemsDone)}
                label={manga ? 'Capítulos leídos' : 'Episodios vistos'}
              />
            </StatRow>
          </Section>

          <Section title="Entradas">
            <StatRow>
              <Stat value={formatCount(stats.completed)} label="Finalizadas" />
              <Stat value={formatCount(stats.ongoing)} label={manga ? 'En curso' : 'En emisión'} />
              <Stat value={formatCount(stats.other)} label="Otros estados" />
            </StatRow>
          </Section>

          <Section title={manga ? 'Capítulos' : 'Episodios'}>
            <StatRow>
              <Stat icon={CheckCheck} value={formatCount(stats.started)} label="Títulos empezados" />
              <Stat icon={manga ? BookOpen : Play} value={formatCount(stats.itemsInProgress)} label="A medias" />
              <Stat
                icon={Download}
                value={stats.downloaded === null ? '—' : formatCount(stats.downloaded)}
                label={stats.downloadedBytes ? `Descargados (${formatBytes(stats.downloadedBytes)})` : 'Descargados'}
              />
            </StatRow>
          </Section>

          <Section title="Fuentes principales">
            {stats.sources.length === 0 ? (
              <p className="px-4 py-5 text-center text-[14px] text-[var(--md-on-surface-variant)]">Tu biblioteca de {tab} está vacía</p>
            ) : (
              <ul className="flex flex-col gap-4 px-4 py-4">
                {stats.sources.slice(0, TOP_SOURCES).map(([id, count]) => (
                  <li key={id} className="flex flex-col gap-1.5">
                    <span className="flex items-baseline gap-3 text-[14px]">
                      <span className="min-w-0 flex-1 truncate">{sourceLabel(id).name}</span>
                      <span className="text-[var(--md-on-surface-variant)] tabular-nums">{formatCount(count)}</span>
                    </span>
                    <span aria-hidden className="h-1 overflow-hidden rounded-full bg-[var(--md-surface-container-high)]">
                      <span className="block h-full rounded-full bg-[var(--md-primary)]" style={{ width: `${(count / stats.total) * 100}%` }} />
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Section>

          {data.data && data.data.history[tab].length >= HISTORY_LIMIT && (
            <p className="px-2 text-[12px] leading-4 text-[var(--md-on-surface-variant)]">
              El tiempo y los {manga ? 'capítulos' : 'episodios'} se calculan con las últimas {HISTORY_LIMIT} entradas del historial de {tab}.
            </p>
          )}
        </div>
      )}
    </M3Screen>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-2">
      <h2 className="px-2 font-sans text-[14px] leading-5 font-medium tracking-normal text-[var(--md-primary)]">{title}</h2>
      <div className="rounded-2xl bg-[var(--md-surface-container-low)]">{children}</div>
    </section>
  );
}

function StatRow({ children }: { children: ReactNode }) {
  return <dl className="grid grid-cols-3 gap-2 px-2 py-4">{children}</dl>;
}

function Stat({ icon: Icon, value, label }: { icon?: LucideIcon; value: string; label: string }) {
  return (
    <div className="flex min-w-0 flex-col items-center gap-1 text-center">
      <dt className="order-2 text-[12px] leading-4 text-[var(--md-on-surface-variant)]">{label}</dt>
      <dd className="order-1 text-[18px] leading-7 font-semibold">{value}</dd>
      {Icon && <Icon aria-hidden size={20} strokeWidth={1.9} className="order-3 mt-1 text-[var(--md-primary)]" />}
    </div>
  );
}
