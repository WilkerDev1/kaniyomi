import { cn } from '@/lib/cn';
import { IconCheck, type M3Icon } from './icons';
import { m3Ripple } from './ripple';

export interface M3Segment<T extends string = string> {
  value: T;
  label: string;
  icon?: M3Icon;
  disabled?: boolean;
}

export interface M3SegmentedButtonProps<T extends string> {
  segments: ReadonlyArray<M3Segment<T>>;
  /** Selected segment. Omit it for a row of actions («Crear copia | Restaurar copia»). */
  value?: T;
  /** Called with the pressed segment in both modes. */
  onSelect: (value: T) => void;
  ariaLabel?: string;
  className?: string;
}

/** Joined pill buttons with a 1px outline and hairline dividers. */
export function M3SegmentedButton<T extends string>({ segments, value, onSelect, ariaLabel, className }: M3SegmentedButtonProps<T>) {
  const selectable = value !== undefined;
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      className={cn('flex min-h-12 w-full divide-x divide-md-outline rounded-full border border-md-outline', className)}
    >
      {segments.map((seg) => {
        const selected = selectable && seg.value === value;
        const Icon = selected ? IconCheck : seg.icon;
        return (
          <button
            key={seg.value}
            type="button"
            aria-pressed={selectable ? selected : undefined}
            disabled={seg.disabled}
            onPointerDown={m3Ripple}
            onClick={() => onSelect(seg.value)}
            className={cn(
              'm3-state-layer flex min-w-0 flex-1 items-center justify-center gap-2 px-3 py-1 text-label-large transition-colors first:rounded-l-full last:rounded-r-full focus-visible:z-10 disabled:text-md-on-surface/38',
              selected ? 'bg-md-secondary-container text-md-on-secondary-container' : 'text-md-on-surface',
            )}
          >
            {Icon && <Icon size={18} className="shrink-0" />}
            <span className="min-w-0 break-words">{seg.label}</span>
          </button>
        );
      })}
    </div>
  );
}
