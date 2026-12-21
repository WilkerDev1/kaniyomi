import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowLeft, Heart, Search, Trash, X, type LucideIcon } from 'lucide-react';
import type { MediaType, ProgressEntry } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api, errorMessage, syncAccount } from '@/lib/api';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { recentHistory } from '@/lib/history';
import { useAsync } from '@/lib/hooks';
import { HIDDEN_NSFW_HINT, formatPreferredDate, usePreferences } from '@/lib/preferences';
import { cn } from '@/lib/cn';
import { formatClock, formatNumber, itemShort } from '@/lib/format';
import { fold, matchesFolded } from '@/lib/text';
import { Cover } from '@/components/Cover';
import { VirtualList } from '@/components/VirtualList';

/* ───────────── Material 3 pieces shared by the «Más» sub-screens ───────────── */

export interface SubScreenProps {
  active?: boolean;
  /** Shows the ← button in the top app bar when provided. */
  onBack?: () => void;
}

/** Full-height column: fixed top app bar (+ tabs) over a scrolling body. */
export function M3Screen({ header, children, floating }: { header: ReactNode; children: ReactNode; floating?: ReactNode }) {
  return (
    <div className="relative flex h-full flex-col bg-[var(--md-surface)] text-[var(--md-on-surface)]">
      {header}
      <div className="k-scroll min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex min-h-full w-full max-w-[840px] flex-col">{children}</div>
      </div>
      {floating}
    </div>
  );
}

export function M3TopAppBar({
  title,
  onBack,
  actions,
  children,
}: {
  title: string;
  onBack?: () => void;
  actions?: ReactNode;
  /** Replaces the title (e.g. the inline search field). */
  children?: ReactNode;
}) {
  return (
    <header className={cn('flex h-16 shrink-0 items-center gap-1 pr-1', onBack ? 'pl-1' : 'pl-4')}>
      {onBack && <M3IconButton icon={ArrowLeft} label="Atrás" onClick={onBack} />}
      <div className="flex min-w-0 flex-1 items-center px-1">
        {children || <h1 className="truncate font-sans text-[22px] leading-7 font-normal tracking-normal">{title}</h1>}
      </div>
      {actions}
    </header>
  );
}

export function M3IconButton({
  icon: Icon,
  label,
  onClick,
  disabled,
  className,
  expanded,
}: {
  icon: LucideIcon;
  label: string;
  onClick: () => void;
  disabled?: boolean;
  className?: string;
  /** Set on buttons that open a menu. */
  expanded?: boolean;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-haspopup={expanded === undefined ? undefined : 'menu'}
      aria-expanded={expanded}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex size-12 shrink-0 items-center justify-center rounded-full text-[var(--md-on-surface)] transition-colors hover:bg-[var(--md-on-surface)]/8 active:bg-[var(--md-on-surface)]/12 disabled:opacity-38',
        className,
      )}
    >
      <Icon size={24} strokeWidth={1.9} />
    </button>
  );
}

const MEDIA_TABS: Array<{ value: MediaType; label: string }> = [
  { value: 'anime', label: 'Anime' },
  { value: 'manga', label: 'Manga' },
];

/** `Anime | Manga` primary tabs; `counts` adds the pill shown in the download queue. */
export function M3MediaTabs({
  value,
  onChange,
  counts,
}: {
  value: MediaType;
  onChange: (v: MediaType) => void;
  counts?: Record<MediaType, number>;
}) {
  const refs = useRef<Partial<Record<MediaType, HTMLButtonElement | null>>>({});
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const next: MediaType = value === 'anime' ? 'manga' : 'anime';
    onChange(next);
    refs.current[next]?.focus();
  };
  return (
    <div role="tablist" onKeyDown={onKeyDown} className="grid h-12 shrink-0 grid-cols-2 border-b border-[var(--md-outline-variant)]">
      {MEDIA_TABS.map((t) => {
        const selected = t.value === value;
        return (
          <button
            key={t.value}
            ref={(el) => {
              refs.current[t.value] = el;
            }}
            type="button"
            role="tab"
            aria-selected={selected}
            tabIndex={selected ? 0 : -1}
            onClick={() => onChange(t.value)}
            className={cn(
              'flex justify-center text-[14px] font-medium transition-colors hover:bg-[var(--md-on-surface)]/5',
              selected ? 'text-[var(--md-primary)]' : 'text-[var(--md-on-surface)]',
            )}
          >
            <span className="relative flex h-full items-center gap-1.5">
              {t.label}
              {counts && (
                <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-[var(--md-surface-container-high)] px-1.5 text-[11px] text-[var(--md-on-surface)] tabular-nums">
                  {counts[t.value]}
                </span>
              )}
              {selected && <span className="absolute inset-x-0 -bottom-px h-[3px] rounded-t-full bg-[var(--md-primary)]" />}
            </span>
          </button>
        );
      })}
    </div>
  );
}

/** Tab state that starts on — and follows — the global Manga / Anime mode. */
export function useMediaTab(): [MediaType, (v: MediaType) => void] {
  const { mode } = useApp();
  const [tab, setTab] = useState<MediaType>(mode === 'manga' ? 'manga' : 'anime');
  useEffect(() => {
    if (mode !== 'all') setTab(mode);
  }, [mode]);
  return [tab, setTab];
}

/** Aniyomi's kaomoji empty screen. */
export function M3Empty({ face, message, action }: { face: string; message: string; action?: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col items-center justify-center gap-4 px-8 py-16 text-center text-[var(--md-on-surface-variant)]">
      <span aria-hidden className="font-sans text-[44px] leading-none whitespace-nowrap">
        {face}
      </span>
      <p className="max-w-[340px] text-[14px] leading-5">{message}</p>
      {action}
    </div>
  );
}

export function M3Error({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <M3Empty face="Σ(っ°Д°;)っ" message={message} action={<M3TextButton onClick={onRetry}>Reintentar</M3TextButton>} />;
}

export function M3Loading() {
  return (
    <div role="status" aria-label="Cargando" className="flex flex-1 items-center justify-center py-16">
      <span className="size-10 animate-spin rounded-full border-4 border-[var(--md-primary)] border-t-transparent" />
    </div>
  );
}

export function M3TextButton({
  children,
  onClick,
  disabled,
  type = 'button',
  autoFocus,
}: {
  children: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  type?: 'button' | 'submit';
  autoFocus?: boolean;
}) {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      autoFocus={autoFocus}
      className="h-10 rounded-full px-3 text-[14px] font-medium text-[var(--md-primary)] transition-colors hover:bg-[var(--md-primary)]/8 active:bg-[var(--md-primary)]/12 disabled:text-[var(--md-on-surface)] disabled:opacity-38"
    >
      {children}
    </button>
  );
}

/** Basic M3 dialog. Submitting the form (Enter or the confirm button) runs `onConfirm`. */
export function M3Dialog({
  title,
  confirmLabel,
  confirmDisabled,
  onConfirm,
  onClose,
  children,
  focusCancel,
}: {
  title: string;
  confirmLabel: string;
  confirmDisabled?: boolean;
  onConfirm: () => void;
  onClose: () => void;
  children: ReactNode;
  /** Destructive confirmations start on «Cancelar». */
  focusCancel?: boolean;
}) {
  const titleId = useId();
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useBackHandler(true, BACK_PRIORITY.MODAL, () => {
    onClose();
    return true;
  });
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      closeRef.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-center justify-center px-6 pt-[calc(24px+var(--visible-top))] pb-[calc(24px+var(--visible-bottom))]">
      <div className="absolute inset-0 animate-fade-in bg-black/60" onClick={onClose} />
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onSubmit={(e) => {
          e.preventDefault();
          if (!confirmDisabled) onConfirm();
        }}
        className="relative flex max-h-full w-full max-w-[400px] animate-fade-up flex-col gap-4 rounded-[28px] bg-[var(--md-surface-container-high)] p-6 text-[var(--md-on-surface)] shadow-float"
      >
        <h2 id={titleId} className="shrink-0 font-sans text-[24px] leading-8 font-normal tracking-normal">
          {title}
        </h2>
        <div className="k-scroll -mx-6 min-h-0 overflow-y-auto px-6 text-[14px] leading-5 text-[var(--md-on-surface-variant)]">{children}</div>
        <div className="flex shrink-0 justify-end gap-2 pt-2">
          <M3TextButton onClick={onClose} autoFocus={focusCancel}>
            Cancelar
          </M3TextButton>
          <M3TextButton type="submit" disabled={confirmDisabled}>
            {confirmLabel}
          </M3TextButton>
        </div>
      </form>
    </div>,
    document.body,
  );
}

/* ───────────── Historial ───────────── */

function entrySubtitle(entry: ProgressEntry): string {
  const time = formatClock(entry.updatedAt);
  const hasNumber = Number.isFinite(entry.itemNumber) && entry.itemNumber >= 0;
  return hasNumber ? `${itemShort(entry.type)} ${formatNumber(entry.itemNumber)} · ${time}` : time;
}

export function HistoryView({ active = true, onBack }: SubScreenProps) {
  const { dataVersion, bumpData, extensionById, toast, openDetail } = useApp();
  const [prefs] = usePreferences();
  const [tab, setTab] = useMediaTab();
  const [query, setQuery] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [adding, setAdding] = useState<ReadonlySet<string>>(() => new Set());
  const history = useAsync(recentHistory, [dataVersion], active);
  const library = useAsync(async () => new Set((await api().getLibrary()).map((e) => e.mediaId)), [dataVersion], active);

  const inTab = useMemo(() => history.data?.[tab] ?? [], [history.data, tab]);
  const q = useMemo(() => fold((query ?? '').trim()), [query]);
  // «Hoy» and «Ayer» change with the date, in a view that remains mounted.
  const today = new Date().toDateString();
  /** Day headings and entries, in one list. */
  const rows = useMemo(() => {
    const out: Array<string | ProgressEntry> = [];
    let shown: string | undefined;
    for (const h of inTab) {
      if (!matchesFolded(q, h.mediaTitle, h.itemName)) continue;
      const day = formatPreferredDate(h.updatedAt, prefs);
      if (day !== shown) out.push((shown = day));
      out.push(h);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inTab, q, prefs, today]);
  const kindOf = useCallback((i: number) => (typeof rows[i] === 'string' ? 'day' : 'entry'), [rows]);

  const remove = async (entry: ProgressEntry) => {
    const others = (list: ProgressEntry[] = []) => list.filter((h) => h.mediaId !== entry.mediaId || h.itemUrl !== entry.itemUrl);
    history.setData((prev) => ({ anime: others(prev?.anime), manga: others(prev?.manga) }));
    try {
      await api().deleteHistoryEntry(entry.mediaId, entry.itemUrl);
    } catch (err) {
      toast(`No se pudo borrar la entrada: ${errorMessage(err)}`, 'error');
    }
    bumpData();
  };

  const clear = async () => {
    setConfirmClear(false);
    try {
      await api().clearHistory(tab);
      toast(`Historial de ${tab} borrado`, 'success');
    } catch (err) {
      toast(`No se pudo borrar el historial: ${errorMessage(err)}`, 'error');
    }
    bumpData();
  };

  const addToLibrary = async (entry: ProgressEntry) => {
    setAdding((prev) => new Set(prev).add(entry.mediaId));
    try {
      const category = prefs.defaultCategory;
      await api().addToLibrary(
        {
          id: entry.mediaId,
          sourceId: entry.sourceId,
          type: entry.type,
          url: entry.mediaUrl,
          title: entry.mediaTitle,
          thumbnailUrl: entry.thumbnailUrl,
          headers: entry.headers,
        },
        category === 'Por defecto' ? undefined : category,
      );
      library.setData((prev) => new Set(prev).add(entry.mediaId));
      toast(`«${entry.mediaTitle}» añadido a tu biblioteca${extensionById(entry.sourceId)?.nsfw && !prefs.showNsfw ? HIDDEN_NSFW_HINT : ''}`, 'success');
      bumpData();
    } catch (err) {
      toast(`No se pudo añadir: ${errorMessage(err)}`, 'error');
    } finally {
      setAdding((prev) => {
        const next = new Set(prev);
        next.delete(entry.mediaId);
        return next;
      });
    }
  };

  const searching = query !== null;
  useBackHandler(active && searching, BACK_PRIORITY.SUBVIEW, () => {
    setQuery(null);
    return true;
  });

  return (
    <M3Screen
      header={
        <>
          <M3TopAppBar
            title="Historial"
            onBack={searching ? () => setQuery(null) : onBack}
            actions={
              searching ? (
                query && <M3IconButton icon={X} label="Borrar búsqueda" onClick={() => setQuery('')} />
              ) : (
                <>
                  <M3IconButton icon={Search} label="Buscar" onClick={() => setQuery('')} />
                  <M3IconButton icon={Trash} label="Borrar historial" disabled={inTab.length === 0} onClick={() => setConfirmClear(true)} />
                </>
              )
            }
          >
            {searching && (
              <input
                autoFocus
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setQuery(null);
                }}
                placeholder="Buscar…"
                aria-label="Buscar en el historial"
                className="h-12 w-full bg-transparent text-[18px] text-[var(--md-on-surface)] placeholder:text-[var(--md-on-surface-variant)] focus:outline-none"
              />
            )}
          </M3TopAppBar>
          <M3MediaTabs value={tab} onChange={setTab} />
        </>
      }
    >
      {history.error && !history.data ? (
        <M3Error message={history.error} onRetry={history.reload} />
      ) : !history.data ? (
        <M3Loading />
      ) : rows.length === 0 ? (
        q ? (
          <M3Empty face="(>_<)" message="No se encontraron resultados" />
        ) : (
          <M3Empty face="(╥﹏╥)" message={tab === 'manga' ? 'No has leído nada recientemente' : 'No has visto nada recientemente'} />
        )
      ) : (
        <div className="pb-6">
          <VirtualList
            label="Historial"
            count={rows.length}
            estimate={84}
            resetKey={`${tab}|${q}`}
            kindOf={kindOf}
            keyOf={(i) => {
              const row = rows[i];
              return typeof row === 'string' ? row : `${row.mediaId}|${row.itemUrl}`;
            }}
            renderItem={(i) => {
              const h = rows[i];
              if (typeof h === 'string') {
                return <h2 className="px-4 pt-4 pb-2 font-sans text-[14px] leading-5 font-bold tracking-normal text-[var(--md-on-surface-variant)]">{h}</h2>;
              }
              return (
                <HistoryRow
                  entry={h}
                  canAdd={library.data !== undefined && !library.data.has(h.mediaId)}
                  adding={adding.has(h.mediaId)}
                  onOpen={() =>
                    openDetail({
                      sourceId: h.sourceId,
                      url: h.mediaUrl,
                      seed: { id: h.mediaId, title: h.mediaTitle, thumbnailUrl: h.thumbnailUrl, headers: h.headers, type: h.type },
                    })
                  }
                  onAdd={() => void addToLibrary(h)}
                  onRemove={() => void remove(h)}
                />
              );
            }}
          />
        </div>
      )}

      {confirmClear && (
        <M3Dialog title="Borrar historial" confirmLabel="Borrar" focusCancel onConfirm={() => void clear()} onClose={() => setConfirmClear(false)}>
          ¿Seguro? Se perderá todo el historial de {tab} y sus {tab === 'anime' ? 'episodios quedarán sin ver' : 'capítulos quedarán sin leer'}
          {syncAccount() ? ', también en tus otros dispositivos' : ''}.
        </M3Dialog>
      )}
    </M3Screen>
  );
}

function HistoryRow({
  entry,
  canAdd,
  adding,
  onOpen,
  onAdd,
  onRemove,
}: {
  entry: ProgressEntry;
  canAdd: boolean;
  adding: boolean;
  onOpen: () => void;
  onAdd: () => void;
  onRemove: () => void;
}) {
  return (
    <div className="flex items-center pr-2 transition-colors hover:bg-[var(--md-on-surface)]/5">
      <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 items-center gap-4 py-2 pl-4 text-left">
        <Cover
          url={entry.thumbnailUrl}
          headers={entry.headers}
          sourceId={entry.sourceId}
          title={entry.mediaTitle}
          className="h-[68px] w-12 shrink-0 rounded-[4px]"
        />
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="line-clamp-2 text-[14px] leading-5 font-semibold">{entry.mediaTitle}</span>
          <span className="truncate text-[14px] leading-5 text-[var(--md-on-surface-variant)]">{entrySubtitle(entry)}</span>
        </span>
      </button>
      {canAdd && <M3IconButton icon={Heart} label={`Añadir «${entry.mediaTitle}» a la biblioteca`} disabled={adding} onClick={onAdd} />}
      <M3IconButton icon={Trash} label={`Borrar «${entry.mediaTitle}» del historial`} onClick={onRemove} />
    </div>
  );
}
