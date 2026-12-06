import { useRef, useState, type PointerEvent } from 'react';
import { ChevronDown, ChevronUp, Equal, Eye, EyeOff, Pencil, Plus, Trash } from 'lucide-react';
import type { CategoryEntry, MediaType } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { useAsync } from '@/lib/hooks';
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

type DialogState = { kind: 'create' } | { kind: 'rename' | 'delete'; category: CategoryEntry };

const CARD_GAP = 8;

function moved<T>(list: T[], from: number, to: number): T[] {
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}

export function CategoriesView({ active = true, onBack }: SubScreenProps) {
  const { dataVersion, bumpData, toast } = useApp();
  const [tab, setTab] = useMediaTab();
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [busy, setBusy] = useState(false);
  const categories = useAsync(
    async () => {
      const list = await api().listCategories(tab);
      return { type: tab, list: [...list].sort((a, b) => a.sortOrder - b.sortOrder) };
    },
    [tab, dataVersion],
    active,
  );
  // Switching tabs keeps the previous result until the next one lands: never show it under the wrong tab.
  const list = categories.data?.type === tab ? categories.data.list : null;

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await action();
      setDialog(null);
    } catch (err) {
      toast(`No se guardaron las categorías: ${errorMessage(err)}`, 'error');
    } finally {
      setBusy(false);
      bumpData();
    }
  };

  /** Applies the new order right away; a failed save is undone by the reload in `run`. */
  const reorder = (type: MediaType, next: CategoryEntry[]) => {
    categories.setData({ type, list: next });
    void run(() => api().reorderCategories(type, next.map((c) => c.id)));
  };

  const switchTab = (next: MediaType) => {
    setDialog(null);
    setTab(next);
  };

  return (
    <M3Screen
      header={
        <>
          <M3TopAppBar title="Categorías" onBack={onBack} />
          <M3MediaTabs value={tab} onChange={switchTab} />
        </>
      }
      floating={
        <button
          type="button"
          onClick={() => setDialog({ kind: 'create' })}
          className="absolute right-4 bottom-4 z-10 flex h-14 items-center gap-3 rounded-2xl bg-[var(--md-primary-container)] pr-5 pl-4 text-[14px] font-medium text-[var(--md-on-primary-container)] shadow-[0_4px_10px_rgb(0_0_0/0.35)] transition-[filter] hover:brightness-110 active:brightness-95 md:right-6 md:bottom-6"
        >
          <Plus size={24} strokeWidth={2} />
          Añadir
        </button>
      }
    >
      {list ? (
        list.length === 0 ? (
          <M3Empty face="(·Д·。)" message="No tienes categorías. Pulsa el botón «+» para crear una y organizar tu biblioteca." />
        ) : (
          <CategoryList
            key={tab}
            list={list}
            busy={busy}
            onReorder={(next) => reorder(tab, next)}
            onRename={(category) => setDialog({ kind: 'rename', category })}
            onDelete={(category) => setDialog({ kind: 'delete', category })}
            onToggleHidden={(c) => void run(() => api().updateCategory({ id: c.id, hidden: !c.hidden }))}
          />
        )
      ) : categories.error ? (
        <M3Error message={categories.error} onRetry={categories.reload} />
      ) : (
        <M3Loading />
      )}

      {dialog?.kind === 'delete' && (
        <M3Dialog
          title="Eliminar categoría"
          confirmLabel="Eliminar"
          confirmDisabled={busy}
          focusCancel
          onConfirm={() => void run(() => api().deleteCategory(dialog.category.id))}
          onClose={() => setDialog(null)}
        >
          ¿Quieres eliminar la categoría «{dialog.category.name}»?
        </M3Dialog>
      )}
      {(dialog?.kind === 'create' || dialog?.kind === 'rename') && (
        <NameDialog
          category={dialog.kind === 'rename' ? dialog.category : undefined}
          taken={(list ?? []).map((c) => c.name)}
          busy={busy}
          onClose={() => setDialog(null)}
          onSubmit={(name) =>
            void run(() =>
              dialog.kind === 'rename' ? api().updateCategory({ id: dialog.category.id, name }) : api().createCategory({ name, type: tab }),
            )
          }
        />
      )}
    </M3Screen>
  );
}

function CategoryList({
  list,
  busy,
  onReorder,
  onRename,
  onDelete,
  onToggleHidden,
}: {
  list: CategoryEntry[];
  busy: boolean;
  onReorder: (next: CategoryEntry[]) => void;
  onRename: (c: CategoryEntry) => void;
  onDelete: (c: CategoryEntry) => void;
  onToggleHidden: (c: CategoryEntry) => void;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  const [drag, setDrag] = useState<{ from: number; startY: number; pitch: number; dy: number } | null>(null);
  const target = drag ? Math.max(0, Math.min(list.length - 1, drag.from + Math.round(drag.dy / drag.pitch))) : -1;

  const startDrag = (e: PointerEvent<HTMLElement>, from: number) => {
    const card = listRef.current?.children[from] as HTMLElement | undefined;
    if (busy || !card || (e.pointerType === 'mouse' && e.button !== 0)) return;
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    setDrag({ from, startY: e.clientY, pitch: card.offsetHeight + CARD_GAP, dy: 0 });
  };
  const endDrag = () => {
    if (drag && target !== drag.from) onReorder(moved(list, drag.from, target));
    setDrag(null);
  };

  /** Dragged card follows the pointer; the ones it passes over make room. */
  const offsetOf = (i: number): number => {
    if (!drag) return 0;
    if (i === drag.from) return drag.dy;
    if (i > drag.from && i <= target) return -drag.pitch;
    if (i < drag.from && i >= target) return drag.pitch;
    return 0;
  };

  return (
    <ul ref={listRef} className="flex flex-col px-4 pt-4 pb-24" style={{ gap: CARD_GAP }}>
      {list.map((c, i) => (
        <li
          key={c.id}
          style={drag ? { transform: `translateY(${offsetOf(i)}px)` } : undefined}
          className={cn(
            'relative flex h-[76px] items-center rounded-2xl pr-1 pl-2',
            drag?.from === i ? 'z-10 bg-[var(--md-surface-container-high)] shadow-float' : 'bg-[var(--md-surface-container-low)]',
            drag && drag.from !== i && 'transition-transform duration-150',
          )}
        >
          <span
            aria-hidden
            title="Arrastra para reordenar"
            onPointerDown={(e) => startDrag(e, i)}
            onPointerMove={(e) => {
              const y = e.clientY;
              setDrag((d) => (d ? { ...d, dy: y - d.startY } : d));
            }}
            onPointerUp={endDrag}
            onPointerCancel={() => setDrag(null)}
            className="flex h-12 w-10 shrink-0 cursor-grab touch-none items-center justify-center active:cursor-grabbing"
          >
            <Equal size={24} strokeWidth={1.9} />
          </span>
          <span className="flex shrink-0 flex-col">
            <MoveButton icon={ChevronUp} label={`Subir «${c.name}»`} disabled={busy || i === 0} onClick={() => onReorder(moved(list, i, i - 1))} />
            <MoveButton
              icon={ChevronDown}
              label={`Bajar «${c.name}»`}
              disabled={busy || i === list.length - 1}
              onClick={() => onReorder(moved(list, i, i + 1))}
            />
          </span>
          <span title={c.name} className={cn('min-w-0 flex-1 truncate px-2 text-[14px]', c.hidden && 'line-through opacity-60')}>
            {c.name}
          </span>
          <M3IconButton icon={Pencil} label={`Renombrar «${c.name}»`} disabled={busy} onClick={() => onRename(c)} className="w-11" />
          {/* Like Aniyomi, the icon is the action: crossed eye hides, open eye shows again. */}
          <M3IconButton
            icon={c.hidden ? Eye : EyeOff}
            label={`${c.hidden ? 'Mostrar' : 'Ocultar'} «${c.name}»`}
            disabled={busy}
            onClick={() => onToggleHidden(c)}
            className="w-11"
          />
          <M3IconButton icon={Trash} label={`Eliminar «${c.name}»`} disabled={busy} onClick={() => onDelete(c)} className="w-11" />
        </li>
      ))}
    </ul>
  );
}

function MoveButton({ icon: Icon, label, disabled, onClick }: { icon: typeof ChevronUp; label: string; disabled: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className="flex h-8 w-7 items-center justify-center rounded-lg text-[var(--md-on-surface-variant)] transition-colors hover:bg-[var(--md-on-surface)]/8 disabled:opacity-30"
    >
      <Icon size={18} />
    </button>
  );
}

function NameDialog({
  category,
  taken,
  busy,
  onSubmit,
  onClose,
}: {
  category?: CategoryEntry;
  taken: string[];
  busy: boolean;
  onSubmit: (name: string) => void;
  onClose: () => void;
}) {
  const [name, setName] = useState(category?.name ?? '');
  const value = name.trim();
  const unchanged = value === category?.name;
  const duplicate = taken.some((t) => t !== category?.name && t.toLowerCase() === value.toLowerCase());
  return (
    <M3Dialog
      title={category ? 'Renombrar categoría' : 'Añadir categoría'}
      confirmLabel={category ? 'Aceptar' : 'Añadir'}
      confirmDisabled={busy || !value || unchanged || duplicate}
      onConfirm={() => onSubmit(value)}
      onClose={onClose}
    >
      <label className="flex flex-col gap-1">
        <span className={cn('text-[12px]', duplicate ? 'text-[var(--md-error,var(--color-danger))]' : 'text-[var(--md-primary)]')}>Nombre</span>
        <input
          autoFocus
          value={name}
          maxLength={60}
          onChange={(e) => setName(e.target.value)}
          aria-invalid={duplicate}
          className="h-14 w-full rounded-[4px] border-2 border-[var(--md-outline)] bg-transparent px-4 text-[16px] text-[var(--md-on-surface)] focus:border-[var(--md-primary)] focus:outline-none"
        />
        <span className="min-h-4 text-[12px] leading-4 text-[var(--md-error,var(--color-danger))]">
          {duplicate && 'Ya existe una categoría con ese nombre.'}
        </span>
      </label>
    </M3Dialog>
  );
}
