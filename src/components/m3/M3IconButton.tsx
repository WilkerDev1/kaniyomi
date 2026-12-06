import type { ButtonHTMLAttributes } from 'react';
import { cn } from '@/lib/cn';
import type { M3Icon } from './icons';
import { m3Ripple } from './ripple';

export interface M3IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, 'children'> {
  icon: M3Icon;
  /** Accessible name, also shown as the tooltip. */
  label: string;
  /** Tints the icon with `primary` (e.g. a filter is on). */
  active?: boolean;
  iconSize?: number;
}

/** 48×48 touch target with the M3 40px circular state layer. */
export function M3IconButton({ icon: Icon, label, active, iconSize = 24, className, type = 'button', ...rest }: M3IconButtonProps) {
  return (
    <button
      type={type}
      aria-label={label}
      title={label}
      onPointerDown={m3Ripple}
      className={cn(
        'm3-state-layer inline-flex size-12 shrink-0 items-center justify-center rounded-full before:inset-1 after:inset-1 focus-visible:-outline-offset-4 disabled:opacity-38',
        active ? 'text-md-primary' : 'text-md-on-surface-variant',
        className,
      )}
      {...rest}
    >
      <Icon size={iconSize} />
    </button>
  );
}
