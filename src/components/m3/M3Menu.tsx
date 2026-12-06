import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { useDismiss } from '@/lib/hooks';
import { cn } from '@/lib/cn';
import { IconCheck, IconMoreVert, type M3Icon } from './icons';
import { M3IconButton } from './M3IconButton';
import { m3Ripple } from './ripple';

export interface M3MenuItem {
  id: string;
  label: ReactNode;
  icon?: M3Icon;
  /** Defined → radio-style item with a check mark when true. */
  checked?: boolean;
  disabled?: boolean;
  onSelect: () => void;
}

export interface M3MenuProps {
  items: ReadonlyArray<M3MenuItem>;
  /** Trigger icon; overflow dots by default. */
  icon?: M3Icon;
  label?: string;
  /** Tints the trigger (e.g. a filter is on). */
  active?: boolean;
  className?: string;
}

/** Icon button + dropdown menu, right-aligned: for top app bar actions. */
export function M3Menu({ items, icon = IconMoreVert, label = 'Más opciones', active, className }: M3MenuProps) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  useBackHandler(open, BACK_PRIORITY.MODAL, () => {
    setOpen(false);
    return true;
  });
  const listRef = useRef<HTMLDivElement>(null);
  const checkable = items.some((i) => i.checked !== undefined);

  useEffect(() => {
    if (!open) return;
    const trigger = ref.current?.querySelector<HTMLElement>('[aria-haspopup]');
    listRef.current?.querySelector<HTMLElement>('button:not(:disabled)')?.focus({ preventScroll: true });
    return () => {
      // The focused item just unmounted: hand focus back instead of dropping it on <body>.
      if (document.activeElement === document.body) trigger?.focus({ preventScroll: true });
    };
  }, [open, ref]);

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Tab') {
      setOpen(false);
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const buttons = [...(listRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? [])];
    const i = buttons.indexOf(document.activeElement as HTMLElement);
    buttons[(i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
  };

  return (
    <div ref={ref} className={cn('relative', className)}>
      <M3IconButton icon={icon} label={label} active={active} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((o) => !o)} />
      {open && (
        <div
          ref={listRef}
          role="menu"
          aria-label={label}
          onKeyDown={onKeyDown}
          className="absolute top-12 right-1 z-40 flex min-w-48 origin-top-right animate-m3-menu flex-col overflow-hidden rounded-lg bg-md-surface-container-high py-2 text-md-on-surface shadow-float"
        >
          {items.map(({ id, label: text, icon: Icon, checked, disabled, onSelect }) => (
            <button
              key={id}
              type="button"
              role={checked === undefined ? 'menuitem' : 'menuitemradio'}
              aria-checked={checked}
              disabled={disabled}
              onPointerDown={m3Ripple}
              onClick={() => {
                setOpen(false);
                onSelect();
              }}
              className="m3-state-layer flex h-12 items-center gap-3 px-4 text-left text-body-medium whitespace-nowrap focus-visible:outline-none disabled:opacity-38"
            >
              {Icon && <Icon size={20} className="shrink-0 text-md-on-surface-variant" />}
              <span className="flex-1">{text}</span>
              {checkable && <span className="size-5 shrink-0">{checked && <IconCheck size={20} className="text-md-primary" />}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
