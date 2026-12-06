import type { ButtonHTMLAttributes } from 'react';
import { cn } from '@/lib/cn';
import type { M3Icon } from './icons';
import { m3Ripple } from './ripple';

export type M3ButtonVariant = 'filled' | 'tonal' | 'outlined' | 'text';

export interface M3ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: M3ButtonVariant;
  icon?: M3Icon;
  /** Error roles, for destructive confirmations. */
  danger?: boolean;
}

/** 40px pill button (label-large). */
export function M3Button({ variant = 'filled', icon: Icon, danger, className, children, type = 'button', ...rest }: M3ButtonProps) {
  const tone = {
    filled: danger ? 'bg-md-error text-md-on-error' : 'bg-md-primary text-md-on-primary',
    tonal: danger ? 'bg-md-error-container text-md-on-error-container' : 'bg-md-secondary-container text-md-on-secondary-container',
    outlined: cn('border border-md-outline', danger ? 'text-md-error' : 'text-md-primary'),
    text: danger ? 'text-md-error' : 'text-md-primary',
  }[variant];
  return (
    <button
      type={type}
      onPointerDown={m3Ripple}
      className={cn(
        'm3-state-layer inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-full whitespace-nowrap text-label-large disabled:opacity-38',
        variant === 'text' ? 'px-3' : Icon ? 'pr-6 pl-4' : 'px-6',
        tone,
        className,
      )}
      {...rest}
    >
      {Icon && <Icon size={18} className="shrink-0" />}
      {children}
    </button>
  );
}
