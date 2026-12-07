import { useEffect, useRef, useState } from 'react';
import { EllipsisVertical, X } from 'lucide-react';
import type { DownloadTask, MediaType } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { useAsync, useDismiss, type AsyncState } from '@/lib/hooks';
import { stripCooldownPrefix } from '@/lib/sourceHealth';
import { cn } from '@/lib/cn';
import {
  M3Dialog,
  M3Empty,
  M3Error,
  M3IconButton,
  M3Loading,
  M3MediaTabs,
  M3Screen,
  M3TopAppBar,
  useMediaTab,
  type SubScreenProps,
} from './HistoryView';

export const DOWNLOAD_PROGRESS_EVENT = 'kaniyomi:download-progress';

/** Still has work to do — the only tasks `cancelDownload` acts on. */
export function isPendingDownload(task: DownloadTask): boolean {
  return task.status === 'queued' || task.status === 'downloading';
}

/** Download tasks kept live with `kaniyomi:download-progress` events (detail: a task, or a patch with its `id`). */
export function useDownloads(enabled: boolean): AsyncState<DownloadTask[]> {
  const { dataVersion } = useApp();
  const state = useAsync(async () => api().listDownloads(), [dataVersion], enabled);
  const { data, setData, reload } = state;
  const latest = useRef(data);
  latest.current = data;

  useEffect(() => {
    if (!enabled) return;
    let timer: number | undefined;
    // Coalesced: a burst of events for a task we don't know yet triggers a single refetch.
    const refetchSoon = () => {
      timer ??= window.setTimeout(() => {
        timer = undefined;
        reload();
      }, 400);
    };
    const onProgress = (e: Event) => {
      const detail = (e as CustomEvent<Partial<DownloadTask> | null>).detail;
      if (!detail?.id || !latest.current?.some((t) => t.id === detail.id)) return refetchSoon();
      const patch = detail.error ? { ...detail, error: stripCooldownPrefix(detail.error) } : detail;
      setData((prev) => (prev ?? []).map((t) => (t.id === patch.id ? { ...t, ...patch } : t)));
      if (patch.status === 'completed' || patch.status === 'failed') refetchSoon();
    };
    window.addEventListener(DOWNLOAD_PROGRESS_EVENT, onProgress);
    return () => {
      window.removeEventListener(DOWNLOAD_PROGRESS_EVENT, onProgress);
      window.clearTimeout(timer);
    };
  }, [enabled, reload, setData]);

  return state;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const n = bytes / 1024 ** i;
  return `${n.toLocaleString('es', { maximumFractionDigits: i > 0 && n < 100 ? 1 : 0 })} ${units[i]}`;
}

type VisibleStatus = Exclude<DownloadTask['status'], 'paused'>;
type VisibleTask = DownloadTask & { status: VisibleStatus };

/**
 * The backend marks a cancelled task as `paused` and drops what it needs to resume it, so
 * it leaves the queue for the user (downloading it again from the detail screen re-queues it).
 */
function isVisible(task: DownloadTask): task is VisibleTask {
  return task.status !== 'paused';
}

const STATUS: Record<VisibleStatus, { label: string; className: string }> = {
  queued: { label: 'En cola', className: 'bg-[var(--md-surface-container-high)] text-[var(--md-on-surface-variant)]' },
  downloading: { label: 'Descargando', className: 'bg-[var(--md-primary-container)] text-[var(--md-on-primary-container)]' },
  completed: { label: 'Completado', className: 'bg-[var(--md-primary)] text-[var(--md-on-primary)]' },
  failed: { label: 'Error', className: 'border border-[var(--md-error,var(--color-danger))] text-[var(--md-error,var(--color-danger))]' },
};

const EMPTY_FACE: Record<MediaType, string> = { anime: '(·o·;)', manga: '(╬ಠ益ಠ)' };

export function DownloadsView({ active = true, onBack }: SubScreenProps) {
  const { toast, bumpData } = useApp();
  const [tab, setTab] = useMediaTab();
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const menuRef = useDismiss(menuOpen, () => setMenuOpen(false));
  useBackHandler(active && menuOpen, BACK_PRIORITY.MODAL, () => {
    setMenuOpen(false);
    return true;
  });
  const downloads = useDownloads(active);
  const tasks = (downloads.data ?? []).filter(isVisible);
  const inTab = tasks.filter((t) => t.type === tab);
  const completed = tasks.filter((t) => t.status === 'completed').length;

  const cancel = async (task: DownloadTask) => {
    try {
      await api().cancelDownload(task.id);
    } catch (err) {
      toast(`No se pudo cancelar la descarga: ${errorMessage(err)}`, 'error');
    }
    bumpData();
  };

  const clear = async (status: 'completed' | 'failed') => {
    setConfirmClear(false);
    try {
      await api().clearDownloads(status);
    } catch (err) {
      toast(`No se pudo limpiar la cola: ${errorMessage(err)}`, 'error');
    }
    bumpData();
  };

  return (
    <M3Screen
      header={
        <>
          <M3TopAppBar
            title="Cola de descargas"
            onBack={onBack}
            actions={
              <div ref={menuRef} className="relative">
                <M3IconButton icon={EllipsisVertical} label="Más opciones" expanded={menuOpen} onClick={() => setMenuOpen((o) => !o)} />
                {menuOpen && (
                  <div
                    role="menu"
                    className="absolute top-12 right-2 z-30 min-w-[200px] animate-fade-in rounded-[4px] bg-[var(--md-surface-container-high)] py-2 shadow-float"
                  >
                    {(['completed', 'failed'] as const).map((status) => (
                      <button
                        key={status}
                        type="button"
                        role="menuitem"
                        disabled={!tasks.some((t) => t.status === status)}
                        onClick={() => {
                          setMenuOpen(false);
                          if (status === 'completed') setConfirmClear(true);
                          else void clear(status);
                        }}
                        className="flex h-12 w-full items-center px-4 text-left text-[14px] whitespace-nowrap transition-colors hover:bg-[var(--md-on-surface)]/8 disabled:opacity-38"
                      >
                        {status === 'completed' ? 'Borrar completadas' : 'Limpiar fallidas'}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            }
          />
          <M3MediaTabs
            value={tab}
            onChange={setTab}
            counts={{ anime: tasks.filter((t) => t.type === 'anime').length, manga: tasks.filter((t) => t.type === 'manga').length }}
          />
        </>
      }
    >
      {downloads.error && !downloads.data ? (
        <M3Error message={downloads.error} onRetry={downloads.reload} />
      ) : !downloads.data ? (
        <M3Loading />
      ) : inTab.length === 0 ? (
        <M3Empty face={EMPTY_FACE[tab]} message="Sin descargas" />
      ) : (
        <ul className="py-2">
          {inTab.map((t) => (
            <TaskRow key={t.id} task={t} onCancel={() => void cancel(t)} />
          ))}
        </ul>
      )}

      {confirmClear && (
        <M3Dialog
          title="Borrar completadas"
          confirmLabel="Borrar"
          focusCancel
          onConfirm={() => void clear('completed')}
          onClose={() => setConfirmClear(false)}
        >
          Se borrarán del dispositivo todas las descargas completadas de anime y manga ({completed}). Ya no estarán disponibles sin conexión.
        </M3Dialog>
      )}
    </M3Screen>
  );
}

function TaskRow({ task, onCancel }: { task: VisibleTask; onCancel: () => void }) {
  const status = STATUS[task.status];
  const done = task.status === 'completed';
  const ratio = done ? 1 : task.total > 0 ? Math.max(0, Math.min(1, task.progress / task.total)) : null;
  const indeterminate = ratio === null && task.status === 'downloading';
  const amount =
    task.total <= 0 ? null : task.type === 'manga' ? `${task.progress} / ${task.total} páginas` : `${Math.round((ratio ?? 0) * 100)} %`;
  const details = [amount, task.bytesDownloaded > 0 ? formatBytes(task.bytesDownloaded) : null].filter(Boolean).join(' · ');

  return (
    <li className="flex items-center gap-1 py-3 pr-1 pl-4">
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <div className="flex items-center gap-3">
          <span className="min-w-0 flex-1 truncate text-[16px] leading-6">{task.mediaTitle}</span>
          <span className={cn('flex h-6 shrink-0 items-center rounded-full px-2.5 text-[11px] font-medium', status.className)}>{status.label}</span>
        </div>
        <div className="flex items-baseline gap-3 text-[var(--md-on-surface-variant)]">
          <span className="min-w-0 flex-1 truncate text-[14px] leading-5">{task.itemName}</span>
          <span className="shrink-0 text-[12px] tabular-nums">{details}</span>
        </div>
        <div
          role="progressbar"
          aria-label={`${task.mediaTitle}: ${task.itemName}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={indeterminate ? undefined : Math.round((ratio ?? 0) * 100)}
          className="h-1 overflow-hidden rounded-full bg-[var(--md-surface-container-high)]"
        >
          <div
            className={cn(
              'h-full rounded-full transition-[width] duration-200',
              task.status === 'failed' ? 'bg-[var(--md-error,var(--color-danger))]' : 'bg-[var(--md-primary)]',
              indeterminate && 'animate-pulse',
            )}
            style={{ width: indeterminate ? '100%' : `${(ratio ?? 0) * 100}%` }}
          />
        </div>
        {task.status === 'failed' && task.error && (
          <span className="line-clamp-2 text-[12px] leading-4 break-words text-[var(--md-error,var(--color-danger))]">{stripCooldownPrefix(task.error)}</span>
        )}
      </div>
      {isPendingDownload(task) ? <M3IconButton icon={X} label={`Cancelar «${task.itemName}»`} onClick={onCancel} /> : <span className="w-3 shrink-0" />}
    </li>
  );
}
