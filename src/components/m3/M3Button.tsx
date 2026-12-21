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

/** 40px pill button (label-large) with a 48px touch target. */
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
        'm3-state-layer inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-full whitespace-nowrap text-label-large',
        // Its own colour fading away left white on pale in the light theme. The grey says it is off and the text still reads.
        variant === 'filled' || variant === 'tonal' ? 'disabled:bg-md-on-surface/12 disabled:text-md-on-surface/65' : 'disabled:opacity-38',
        variant === 'text' ? 'px-3' : Icon ? 'pr-6 pl-4' : 'px-6',
        tone,
        className,
      )}
      {...rest}
    >
      {/* Taps just above and below count too. Not `::after`: that is the ripple, which ignores the pointer. */}
      <span aria-hidden="true" className="absolute inset-x-0 top-1/2 h-12 -translate-y-1/2" />
      {Icon && <Icon size={18} className="shrink-0" />}
      {children}
    </button>
  );
}
