import {
  forwardRef,
  useEffect,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type ReactNode,
  type SelectHTMLAttributes,
} from 'react';
import { BookOpen, Clapperboard, LoaderCircle, RotateCcw, TriangleAlert, X, type LucideIcon } from 'lucide-react';
import type { LangCode, MediaType } from '@shared/types';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { cn } from '@/lib/cn';
import { langLabel, typeLabel } from '@/lib/format';
import { M3Button } from './m3/M3Button';
import crabUrl from '../../assets/kaniyomi-crab.svg';

export { crabUrl };

/* ───────────── Crab emblem ───────────── */
export function CrabMark({ className, alt = '' }: { className?: string; alt?: string }) {
  return <img src={crabUrl} alt={alt} draggable={false} className={cn('object-contain select-none', className)} />;
}

/* ───────────── Buttons ───────────── */
type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'outline';
type ButtonSize = 'xs' | 'sm' | 'md' | 'lg';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  icon?: LucideIcon;
  iconRight?: LucideIcon;
  loading?: boolean;
}

const variantCls: Record<ButtonVariant, string> = {
  primary:
    'bg-crab text-[#1a0d05] font-semibold shadow-[0_8px_24px_-10px_rgb(255_106_26/0.7)] hover:bg-[#ff7a30] active:bg-crab-deep',
  secondary: 'bg-card text-bone border border-line hover:border-line-strong hover:bg-raised',
  outline: 'border border-crab/40 text-glow hover:bg-crab/10 hover:border-crab/70',
  ghost: 'text-muted hover:text-bone hover:bg-white/[0.04]',
  danger: 'bg-danger/10 text-danger border border-danger/30 hover:bg-danger/20',
};
const sizeCls: Record<ButtonSize, string> = {
  xs: 'h-7 px-2.5 text-xs gap-1.5 rounded-md',
  sm: 'h-8 px-3 text-[13px] gap-1.5 rounded-lg',
  md: 'h-9.5 px-4 text-sm gap-2 rounded-lg',
  lg: 'h-11 px-5 text-[15px] gap-2.5 rounded-xl',
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'secondary', size = 'md', icon: Icon, iconRight: IconRight, loading, className, children, disabled, ...rest },
  ref,
) {
  const iconSize = size === 'lg' ? 18 : size === 'xs' ? 13 : 15;
  return (
    <button
      ref={ref}
      disabled={disabled || loading}
      className={cn(
        'inline-flex shrink-0 items-center justify-center whitespace-nowrap font-medium transition-[background,border,color,transform,box-shadow] duration-150 active:translate-y-px disabled:opacity-45 disabled:active:translate-y-0',
        variantCls[variant],
        sizeCls[size],
        className,
      )}
      {...rest}
    >
      {loading ? <LoaderCircle size={iconSize} className="animate-spin" /> : Icon ? <Icon size={iconSize} strokeWidth={2.1} /> : null}
      {children}
      {IconRight && !loading ? <IconRight size={iconSize} strokeWidth={2.1} /> : null}
    </button>
  );
});

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  icon: LucideIcon;
  label: string;
  size?: number;
  active?: boolean;
  tone?: 'default' | 'onMedia';
}

export function IconButton({ icon: Icon, label, size = 17, active, tone = 'default', className, ...rest }: IconButtonProps) {
  return (
    <button
      aria-label={label}
      title={label}
      className={cn(
        'inline-flex size-9 shrink-0 items-center justify-center rounded-lg transition-colors disabled:opacity-35',
        tone === 'default' && (active ? 'bg-crab/15 text-glow' : 'text-muted hover:bg-white/[0.05] hover:text-bone'),
        tone === 'onMedia' && (active ? 'bg-white/15 text-glow' : 'text-bone/85 hover:bg-white/10 hover:text-white'),
        className,
      )}
      {...rest}
    >
      <Icon size={size} strokeWidth={2} />
    </button>
  );
}

/* ───────────── Pills & badges ───────────── */
type Tone = 'neutral' | 'crab' | 'jade' | 'amber' | 'danger' | 'ghost';
const toneCls: Record<Tone, string> = {
  neutral: 'bg-white/[0.05] text-muted border-line',
  crab: 'bg-crab/12 text-glow border-crab/30',
  jade: 'bg-jade/10 text-jade border-jade/25',
  amber: 'bg-amber/10 text-amber border-amber/25',
  danger: 'bg-danger/10 text-danger border-danger/25',
  ghost: 'bg-[#120f0d]/85 text-bone border-white/12',
};

export function Pill({
  children,
  tone = 'neutral',
  mono,
  icon: Icon,
  className,
}: {
  children: ReactNode;
  tone?: Tone;
  mono?: boolean;
  icon?: LucideIcon;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex h-5.5 items-center gap-1 rounded-md border px-1.5 text-[11px] font-semibold leading-none whitespace-nowrap',
        mono && 'font-mono tracking-wide',
        toneCls[tone],
        className,
      )}
    >
      {Icon && <Icon size={11} strokeWidth={2.4} />}
      {children}
    </span>
  );
}

export function LangBadge({ lang, className, tone }: { lang?: LangCode; className?: string; tone?: Tone }) {
  const label = langLabel(lang);
  const t: Tone = tone ?? (label === 'ES' ? 'crab' : label === 'ALL' ? 'amber' : 'neutral');
  return (
    <Pill tone={t} mono className={className}>
      {label}
    </Pill>
  );
}

export function TypePill({ type, className, onMedia }: { type: MediaType; className?: string; onMedia?: boolean }) {
  const Icon = type === 'manga' ? BookOpen : Clapperboard;
  return (
    <Pill tone={onMedia ? 'ghost' : type === 'manga' ? 'crab' : 'neutral'} icon={Icon} className={className}>
      {typeLabel(type)}
    </Pill>
  );
}

export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        'inline-flex h-5 min-w-5 items-center justify-center rounded border border-line-strong border-b-2 bg-card px-1.5 font-mono text-[10px] font-medium text-muted',
        className,
      )}
    >
      {children}
    </kbd>
  );
}

/* ───────────── Switch ───────────── */
export function Switch({
  checked,
  onChange,
  label,
  disabled,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  label?: string;
  disabled?: boolean;
}) {
  return (
    <button
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onChange(!checked);
      }}
      className={cn(
        'relative inline-flex h-5.5 w-10 shrink-0 items-center rounded-full border transition-colors duration-200 disabled:opacity-40',
        checked ? 'border-crab/60 bg-crab' : 'border-line-strong bg-card',
      )}
    >
      <span
        className={cn(
          'inline-block size-4 rounded-full shadow transition-transform duration-200',
          checked ? 'translate-x-[19px] bg-[#1a0d05]' : 'translate-x-[2px] bg-muted',
        )}
      />
    </button>
  );
}

/* ───────────── Segmented control ───────────── */
export interface SegmentOption<T extends string> {
  value: T;
  label: ReactNode;
  icon?: LucideIcon;
  count?: number;
  disabled?: boolean;
  title?: string;
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
  size = 'md',
  className,
  tone = 'default',
}: {
  options: SegmentOption<T>[];
  value: T;
  onChange: (v: T) => void;
  size?: 'sm' | 'md';
  className?: string;
  tone?: 'default' | 'onMedia';
}) {
  return (
    <div
      role="tablist"
      className={cn(
        'inline-flex items-center gap-0.5 rounded-lg border p-0.5',
        tone === 'default' ? 'border-line bg-panel' : 'border-white/10 bg-black/40 backdrop-blur-md',
        className,
      )}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        const Icon = opt.icon;
        return (
          <button
            key={opt.value}
            role="tab"
            aria-selected={active}
            title={opt.title}
            disabled={opt.disabled}
            onClick={() => onChange(opt.value)}
            className={cn(
              'inline-flex items-center gap-1.5 rounded-md font-medium transition-all duration-150 disabled:opacity-35',
              size === 'sm' ? 'h-6.5 px-2.5 text-xs' : 'h-7.5 px-3 text-[13px]',
              active
                ? tone === 'default'
                  ? 'bg-card text-bone shadow-[0_1px_0_rgb(255_255_255/0.04)_inset,0_0_0_1px_var(--color-line-strong)]'
                  : 'bg-white/15 text-white'
                : 'text-muted hover:text-bone',
            )}
          >
            {Icon && <Icon size={size === 'sm' ? 13 : 14} className={active ? 'text-crab' : undefined} />}
            {opt.label}
            {typeof opt.count === 'number' && (
              <span className={cn('font-mono text-[10px]', active ? 'text-glow' : 'text-faint')}>{opt.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/* ───────────── Inputs ───────────── */
export const TextInput = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement> & { icon?: LucideIcon; mono?: boolean; trailing?: ReactNode }>(
  function TextInput({ icon: Icon, mono, trailing, className, ...rest }, ref) {
    return (
      <label
        className={cn(
          'group flex h-9.5 items-center gap-2 rounded-lg border border-line bg-panel px-3 transition-colors focus-within:border-crab/60 focus-within:bg-card hover:border-line-strong',
          className,
        )}
      >
        {Icon && <Icon size={15} className="shrink-0 text-faint group-focus-within:text-crab" />}
        <input
          ref={ref}
          className={cn(
            'min-w-0 flex-1 bg-transparent text-sm text-bone placeholder:text-faint focus:outline-none',
            mono && 'font-mono text-[13px]',
          )}
          {...rest}
        />
        {trailing}
      </label>
    );
  },
);

export function SelectInput({ className, children, ...rest }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      className={cn(
        'h-9.5 rounded-lg border border-line bg-panel px-3 text-sm text-bone focus:border-crab/60 focus:outline-none hover:border-line-strong',
        className,
      )}
      {...rest}
    >
      {children}
    </select>
  );
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[12px] font-semibold uppercase tracking-[0.08em] text-muted">{label}</span>
      {children}
      {hint && <span className="text-xs text-faint">{hint}</span>}
    </div>
  );
}

/* ───────────── Feedback ───────────── */
export function Spinner({ size = 18, className }: { size?: number; className?: string }) {
  return <LoaderCircle size={size} className={cn('animate-spin text-crab', className)} />;
}

export function Skeleton({ className }: { className?: string }) {
  return <div className={cn('k-skeleton rounded-md', className)} />;
}

export function EmptyState({
  title,
  description,
  action,
  compact,
  kanji,
  className,
}: {
  title: string;
  description?: ReactNode;
  action?: ReactNode;
  compact?: boolean;
  kanji?: string;
  className?: string;
}) {
  return (
    <div
      className={cn(
        'relative flex flex-col items-center justify-center overflow-hidden rounded-2xl border border-dashed border-line text-center',
        compact ? 'gap-3 px-6 py-10' : 'gap-4 px-8 py-16',
        className,
      )}
    >
      <div className="k-seigaiha pointer-events-none absolute inset-x-0 bottom-0 h-1/2 opacity-70 [mask-image:linear-gradient(to_top,black,transparent)]" />
      {kanji && (
        <span className="pointer-events-none absolute -top-6 right-6 font-display text-[120px] leading-none text-white/[0.025]">
          {kanji}
        </span>
      )}
      <div className="relative">
        <div className="absolute inset-0 rounded-full bg-crab/25 blur-2xl" />
        <CrabMark className={cn('relative drop-shadow-[0_8px_18px_rgb(255_106_26/0.35)]', compact ? 'size-14' : 'size-20')} />
      </div>
      <div className="relative flex max-w-md flex-col gap-1.5">
        <h3 className={cn('font-display font-semibold text-bone', compact ? 'text-base' : 'text-xl')}>{title}</h3>
        {description && <p className="text-sm leading-relaxed text-muted">{description}</p>}
      </div>
      {action && <div className="relative mt-1 flex flex-wrap items-center justify-center gap-2">{action}</div>}
    </div>
  );
}

export function ErrorState({
  title = 'Algo salió mal',
  message,
  onRetry,
  action,
  plain,
  compact,
}: {
  title?: string;
  message: string;
  onRetry?: () => void;
  /** A better way out than retrying. Goes first. */
  action?: ReactNode;
  /** The message is written for the reader, not the text of an error. */
  plain?: boolean;
  compact?: boolean;
}) {
  return (
    <div
      className={cn(
        'flex flex-col items-center gap-3 rounded-2xl border border-danger/20 bg-danger/[0.04] text-center',
        compact ? 'px-5 py-6' : 'px-8 py-12',
      )}
    >
      <div className="flex size-11 items-center justify-center rounded-full bg-danger/10 text-danger">
        <TriangleAlert size={20} />
      </div>
      <div className="flex max-w-lg flex-col gap-1">
        <p className="font-display font-semibold text-bone">{title}</p>
        <p className={cn('break-words leading-relaxed text-muted', plain ? 'text-sm' : 'font-mono text-xs')}>{message}</p>
      </div>
      {(action || onRetry) && (
        <div className="flex flex-wrap items-center justify-center gap-2">
          {action}
          {onRetry &&
            (plain ? (
              <M3Button variant="outlined" icon={RotateCcw} onClick={onRetry}>
                Reintentar
              </M3Button>
            ) : (
              <Button size="sm" variant="secondary" icon={RotateCcw} onClick={onRetry}>
                Reintentar
              </Button>
            ))}
        </div>
      )}
    </div>
  );
}

/* ───────────── Page header ───────────── */
export function PageHeader({
  title,
  kanji,
  subtitle,
  actions,
  children,
  compact,
}: {
  title: string;
  kanji?: string;
  subtitle?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  /** Mobile shell: smaller title, actions take the full row. */
  compact?: boolean;
}) {
  return (
    <header className={cn('relative flex flex-col', compact ? 'gap-3 pb-4' : 'gap-5 pb-6')}>
      <div className={cn('flex flex-wrap items-end justify-between', compact ? 'gap-3' : 'gap-4')}>
        <div className="relative flex flex-col gap-1">
          {kanji && (
            <span
              className={cn(
                'pointer-events-none absolute -left-1 font-display font-bold leading-none text-crab/[0.07]',
                compact ? '-top-3 text-[44px]' : '-top-5 text-[64px]',
              )}
            >
              {kanji}
            </span>
          )}
          <h1 className={cn('relative font-display font-semibold leading-tight text-bone', compact ? 'text-[22px]' : 'text-[30px]')}>{title}</h1>
          {subtitle && <p className={cn('relative text-muted', compact ? 'text-[12.5px]' : 'text-sm')}>{subtitle}</p>}
        </div>
        {actions && <div className={cn('flex flex-wrap items-center gap-2', compact && 'w-full')}>{actions}</div>}
      </div>
      {children}
    </header>
  );
}

/* ───────────── Modal ───────────── */
export function Modal({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
  width = 'max-w-lg',
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  subtitle?: ReactNode;
  children: ReactNode;
  footer?: ReactNode;
  width?: string;
}) {
  useBackHandler(open, BACK_PRIORITY.MODAL, () => {
    onClose();
    return true;
  });
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-[70] flex items-center justify-center p-6">
      <div className="absolute inset-0 animate-fade-in bg-black/70 backdrop-blur-sm" onClick={onClose} />
      <div
        role="dialog"
        aria-modal="true"
        className={cn(
          'relative flex max-h-[90vh] w-full animate-fade-up flex-col overflow-hidden rounded-2xl border border-line bg-panel shadow-float',
          width,
        )}
      >
        <div className="flex items-start justify-between gap-4 border-b border-line px-6 py-4">
          <div>
            <h2 className="font-display text-lg font-semibold text-bone">{title}</h2>
            {subtitle && <p className="mt-0.5 text-sm text-muted">{subtitle}</p>}
          </div>
          <IconButton icon={X} label="Cerrar" onClick={onClose} />
        </div>
        <div className="k-scroll overflow-y-auto px-6 py-5">{children}</div>
        {footer && <div className="flex justify-end gap-2 border-t border-line bg-canvas/40 px-6 py-3.5">{footer}</div>}
      </div>
    </div>
  );
}

/* ───────────── Progress bar ───────────── */
export function ProgressBar({ value, className, tone = 'crab' }: { value: number; className?: string; tone?: 'crab' | 'jade' }) {
  const pct = Math.max(0, Math.min(1, value)) * 100;
  return (
    <div className={cn('h-1 overflow-hidden rounded-full bg-white/10', className)}>
      <div
        className={cn('h-full rounded-full', tone === 'crab' ? 'bg-gradient-to-r from-crab to-glow' : 'bg-jade')}
        style={{ width: `${pct}%` }}
      />
    </div>
  );
}
