import { cn } from '@/lib/cn';
import type { M3Icon } from './icons';
import { m3Ripple } from './ripple';

export interface M3ExtendedFabProps {
  icon: M3Icon;
  label: string;
  onClick: () => void;
  /** `false` collapses it to a 56px icon FAB (Aniyomi does this while scrolling down). */
  expanded?: boolean;
  disabled?: boolean;
  /** `fixed` floats above the navigation bar and gesture pill; `static` leaves placement to you. */
  position?: 'fixed' | 'static';
  className?: string;
}

/** «▶ Empezar» / «+ Añadir». Pad the scroll container with `m3-fab-clearance`. */
export function M3ExtendedFab({ icon: Icon, label, onClick, expanded = true, disabled, position = 'fixed', className }: M3ExtendedFabProps) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onPointerDown={m3Ripple}
      onClick={onClick}
      className={cn(
        'm3-fab m3-state-layer inline-flex h-14 items-center rounded-2xl bg-md-primary-container px-4 text-label-large text-md-on-primary-container shadow-lg shadow-black/30 disabled:opacity-38',
        position === 'fixed' &&
          'fixed right-[calc(16px+var(--m3-safe-right))] bottom-[calc(16px+var(--m3-nav-height)+var(--m3-safe-bottom))] z-30',
        className,
      )}
    >
      <Icon size={24} className="shrink-0" />
      <span
        aria-hidden="true"
        className={cn(
          'grid transition-[grid-template-columns,opacity] duration-200 ease-m3-standard',
          expanded ? 'grid-cols-[1fr] opacity-100' : 'grid-cols-[0fr] opacity-0',
        )}
      >
        <span className="overflow-hidden whitespace-nowrap">
          <span className="block pr-1 pl-3">{label}</span>
        </span>
      </span>
    </button>
  );
}
