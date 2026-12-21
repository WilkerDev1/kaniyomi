/**
 * Material 3 pieces shared by every settings screen. Metrics follow Aniyomi's preference widgets
 * (`BasePreferenceWidget`: 16dp paddings, 16sp titles, 56dp minimum height).
 */
import { Fragment, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ButtonHTMLAttributes, type CSSProperties, type ReactNode } from 'react';
import { ArrowLeft, Check, ChevronDown, Info, LoaderCircle, type LucideIcon } from 'lucide-react';
import { cn } from '@/lib/cn';

const FOCUS = 'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--md-primary)]';
/** Hover / press state layer. */
const STATE =
  'transition-colors hover:bg-[color-mix(in_srgb,var(--md-on-surface)_6%,transparent)] active:bg-[color-mix(in_srgb,var(--md-on-surface)_10%,transparent)]';

/* ───────────── App bar ───────────── */

export function AppBar({
  title,
  onBack,
  actions,
  scrolled,
  children,
}: {
  title?: string;
  onBack?: () => void;
  actions?: ReactNode;
  /** Content is scrolled under the bar → tonal elevation, as in Aniyomi. */
  scrolled?: boolean;
  /** Replaces the title (search field). */
  children?: ReactNode;
}) {
  return (
    <header
      className={cn(
        'flex min-h-16 shrink-0 items-center gap-1 py-1 pr-1 transition-colors',
        onBack ? 'pl-1' : 'pl-4',
        scrolled ? 'bg-[var(--md-surface-container)]' : 'bg-[var(--md-surface)]',
      )}
    >
      {onBack && <BarButton icon={ArrowLeft} label="Atrás" onClick={onBack} className="text-[var(--md-on-surface)]" />}
      {children ?? (
        <h1 className="line-clamp-3 min-w-0 flex-1 font-[inherit] text-[22px] leading-7 break-words hyphens-auto font-normal tracking-normal text-[var(--md-on-surface)]">{title}</h1>
      )}
      {actions}
    </header>
  );
}

export function BarButton({
  icon: Icon,
  label,
  className,
  size = 24,
  ...rest
}: { icon: LucideIcon; label: string; size?: number } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={cn('inline-flex size-12 shrink-0 items-center justify-center rounded-full text-[var(--md-on-surface-variant)] disabled:opacity-40', STATE, FOCUS, className)}
      {...rest}
    >
      <Icon size={size} strokeWidth={1.9} />
    </button>
  );
}

/** A phone on its side: a bar at the bottom would leave room for two rows. */
const SHORT = '(max-height: 420px)';
const subscribeShort = (cb: () => void) => {
  const mq = window.matchMedia(SHORT);
  mq.addEventListener('change', cb);
  return () => mq.removeEventListener('change', cb);
};

/** App bar + scrolling body; the bar tints once the body scrolls under it. `action`: the button of the screen, always in sight. */
export function Pane({
  title,
  onBack,
  actions,
  search,
  action,
  children,
}: {
  title: string;
  onBack?: () => void;
  actions?: ReactNode;
  search?: ReactNode;
  action?: { label: string; onClick: () => void; disabled?: boolean; busy?: boolean };
  children: ReactNode;
}) {
  const [scrolled, setScrolled] = useState(false);
  const short = useSyncExternalStore(subscribeShort, () => window.matchMedia(SHORT).matches);
  const button = action && (
    <TextButton filled disabled={action.disabled} busy={action.busy} onClick={action.onClick} className={short ? 'mr-3' : 'min-h-12 w-full text-[16px]'}>
      {action.label}
    </TextButton>
  );
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-[var(--md-surface)] text-[var(--md-on-surface)]">
      <AppBar title={title} onBack={onBack} actions={short && button ? button : actions} scrolled={scrolled}>
        {search}
      </AppBar>
      <div className="k-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain" onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)}>
        <div className="mx-auto w-full max-w-[840px] pb-10">{children}</div>
      </div>
      {!short && button && (
        <div className="m3-action-bar shrink-0 bg-[var(--md-surface-container)]">
          <div className="mx-auto w-full max-w-[840px] px-4 py-2">{button}</div>
        </div>
      )}
    </div>
  );
}

/* ───────────── Rows ───────────── */

export function Row({
  title,
  subtitle,
  icon: Icon,
  trailing,
  onClick,
  disabled,
  selected,
  danger,
  children,
}: {
  title: ReactNode;
  subtitle?: ReactNode;
  icon?: LucideIcon;
  trailing?: ReactNode;
  onClick?: () => void;
  disabled?: boolean;
  selected?: boolean;
  danger?: boolean;
  /** Extra content under the texts (slider, chips…). */
  children?: ReactNode;
}) {
  const body = (
    <>
      {Icon && <Icon size={24} strokeWidth={1.8} className="shrink-0 text-[var(--md-primary)]" />}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className={cn('text-[16px] leading-6', danger ? 'text-[var(--md-error)]' : 'text-[var(--md-on-surface)]')}>{title}</span>
        {subtitle !== undefined && subtitle !== '' && (
          <span className="text-[13px] leading-[18px] break-words whitespace-pre-line text-[var(--md-on-surface-variant)]">{subtitle}</span>
        )}
        {children}
      </span>
      {trailing}
    </>
  );
  const cls = cn(
    'flex min-h-14 w-full items-center px-4 py-3.5 text-left',
    Icon ? 'gap-6' : 'gap-4',
    selected && 'bg-[var(--md-surface-container-high)]',
    disabled && 'opacity-40',
  );
  if (!onClick) return <div className={cls}>{body}</div>;
  return (
    <button type="button" onClick={onClick} disabled={disabled} aria-current={selected ? 'page' : undefined} className={cn(cls, STATE, FOCUS)}>
      {body}
    </button>
  );
}

/** `secondary` is what Aniyomi's `PreferenceGroupHeader` uses. */
export function GroupHeader({ children }: { children: ReactNode }) {
  return <h2 className="px-4 pt-6 pb-2 font-[inherit] text-[14px] leading-5 font-medium tracking-normal text-[var(--md-secondary)]">{children}</h2>;
}

export function InfoRow({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col gap-3 px-4 py-3.5 text-[var(--md-on-surface-variant)]">
      <Info size={24} strokeWidth={1.8} aria-hidden />
      <div className="text-[13px] leading-[19px] break-words whitespace-pre-line">{children}</div>
    </div>
  );
}

export function SwitchRow({
  title,
  subtitle,
  icon: Icon,
  checked,
  onChange,
  disabled,
}: {
  title: string;
  subtitle?: ReactNode;
  icon?: LucideIcon;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}) {
  const id = useId();
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-labelledby={`${id}-t`}
      aria-describedby={subtitle ? `${id}-s` : undefined}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn('flex min-h-14 w-full items-center px-4 py-3.5 text-left disabled:opacity-40', Icon ? 'gap-6' : 'gap-4', STATE, FOCUS)}
    >
      {Icon && <Icon size={24} strokeWidth={1.8} className="shrink-0 text-[var(--md-primary)]" />}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span id={`${id}-t`} className="text-[16px] leading-6 text-[var(--md-on-surface)]">
          {title}
        </span>
        {subtitle && (
          <span id={`${id}-s`} className="text-[13px] leading-[18px] whitespace-pre-line text-[var(--md-on-surface-variant)]">
            {subtitle}
          </span>
        )}
      </span>
      <SwitchTrack checked={checked} />
    </button>
  );
}

/** A checkbox: the whole row is the target. `nested`: it depends on the one above. */
export function CheckRow({
  title,
  detail,
  subtitle,
  checked,
  onChange,
  disabled,
  nested,
}: {
  title: string;
  /** How much of it there is, after the title. */
  detail?: string;
  subtitle?: ReactNode;
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  nested?: boolean;
}) {
  const id = useId();
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-labelledby={`${id}-t`}
      aria-describedby={subtitle ? `${id}-s` : undefined}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn('flex min-h-14 w-full items-center gap-4 py-2.5 pr-4 text-left disabled:opacity-40', nested ? 'pl-12' : 'pl-4', STATE, FOCUS)}
    >
      <span
        aria-hidden
        className={cn(
          'flex size-[18px] shrink-0 items-center justify-center rounded-[3px] border-2 transition-colors duration-150',
          checked ? 'border-[var(--md-primary)] bg-[var(--md-primary)] text-[var(--md-on-primary)]' : 'border-[var(--md-on-surface-variant)]',
        )}
      >
        {checked && <Check size={14} strokeWidth={3.5} />}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span id={`${id}-t`} className="text-[16px] leading-6 break-words text-[var(--md-on-surface)]">
          {title}
          {detail && <span className="text-[var(--md-on-surface-variant)]"> · {detail}</span>}
        </span>
        {subtitle && (
          <span id={`${id}-s`} className="text-[13px] leading-[18px] break-words text-[var(--md-on-surface-variant)]">
            {subtitle}
          </span>
        )}
      </span>
    </button>
  );
}

/** 52×32 track, 16px thumb growing to 24px. Purely visual: the parent carries `role="switch"`. */
export function SwitchTrack({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        'relative h-8 w-[52px] shrink-0 rounded-full border-2 transition-colors duration-200',
        checked ? 'border-[var(--md-primary)] bg-[var(--md-primary)]' : 'border-[var(--md-outline)] bg-[var(--md-surface-container-highest)]',
      )}
    >
      <span
        className={cn(
          'absolute top-1/2 -translate-y-1/2 rounded-full transition-all duration-200',
          checked ? 'left-[22px] size-6 bg-[var(--md-on-primary)]' : 'left-1.5 size-4 bg-[var(--md-outline)]',
        )}
      />
    </span>
  );
}

export function SliderRow({
  title,
  subtitle,
  value,
  min,
  max,
  step = 1,
  format,
  onChange,
}: {
  title: string;
  subtitle?: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  format: (v: number) => string;
  onChange: (v: number) => void;
}) {
  const fill = `${((value - min) / (max - min)) * 100}%`;
  return (
    <label className="flex min-h-14 flex-col gap-0.5 px-4 py-3.5">
      <span className="flex items-baseline justify-between gap-4">
        <span className="text-[16px] leading-6 text-[var(--md-on-surface)]">{title}</span>
        <span className="shrink-0 text-[14px] text-[var(--md-on-surface-variant)] tabular-nums">{format(value)}</span>
      </span>
      {subtitle && <span className="text-[13px] leading-[18px] text-[var(--md-on-surface-variant)]">{subtitle}</span>}
      <span className="flex h-8 items-center">
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          aria-valuetext={format(value)}
          onChange={(e) => onChange(Number(e.target.value))}
          className="k-range w-full"
          style={{ '--fill': fill } as CSSProperties}
        />
      </span>
    </label>
  );
}

/* ───────────── Segmented buttons ───────────── */

export function Segmented<T extends string>({
  options,
  value,
  onSelect,
  label,
}: {
  options: ReadonlyArray<{ value: T; label: string; busy?: boolean; disabled?: boolean }>;
  /** Omit it for a pair of plain actions (Crear copia | Restaurar copia). */
  value?: T;
  onSelect: (v: T) => void;
  label: string;
}) {
  return (
    <div role="group" aria-label={label} className="flex w-full overflow-hidden rounded-[26px] border border-[var(--md-outline)]">
      {options.map((o, i) => {
        const on = value !== undefined && o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            aria-pressed={value === undefined ? undefined : on}
            disabled={o.disabled || o.busy}
            onClick={() => onSelect(o.value)}
            className={cn(
              'flex min-h-12 min-w-0 flex-1 items-center justify-center gap-2 px-2 text-[14px] font-medium disabled:opacity-50',
              i > 0 && 'border-l border-[var(--md-outline)]',
              on ? 'bg-[var(--md-secondary-container)] text-[var(--md-on-secondary-container)]' : cn('text-[var(--md-on-surface)]', STATE),
              FOCUS,
            )}
          >
            {o.busy ? <LoaderCircle size={18} className="shrink-0 animate-spin" /> : on ? <Check size={18} className="shrink-0" /> : null}
            <span className="min-w-0 py-1 leading-5 break-words">{o.label}</span>
          </button>
        );
      })}
    </div>
  );
}

/* ───────────── Buttons & fields ───────────── */

export function TextButton({
  children,
  danger,
  filled,
  busy,
  className,
  onClick,
  ...rest
}: { danger?: boolean; filled?: boolean; busy?: boolean } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      // Busy is not `disabled`: that would drop the keyboard focus while it works.
      aria-disabled={busy || undefined}
      onClick={busy ? (e) => e.preventDefault() : onClick}
      className={cn(
        // `after` stretches the 40px button to a 48px touch target.
        'relative inline-flex min-h-10 shrink-0 items-center justify-center gap-2 rounded-full px-4 text-[14px] font-medium after:absolute after:inset-x-0 after:-inset-y-1 disabled:opacity-40 aria-disabled:opacity-40',
        filled
          ? 'bg-[var(--md-primary)] text-[var(--md-on-primary)] hover:opacity-90'
          : cn(danger ? 'text-[var(--md-error)]' : 'text-[var(--md-primary)]', STATE),
        FOCUS,
        className,
      )}
      {...rest}
    >
      {busy && <LoaderCircle size={16} className="animate-spin" />}
      {children}
    </button>
  );
}

export const fieldCls =
  'w-full rounded-lg border border-[var(--md-outline)] bg-transparent px-3.5 py-3 text-[16px] text-[var(--md-on-surface)] placeholder:text-[var(--md-on-surface-variant)] placeholder:opacity-70 focus:border-[var(--md-primary)] focus:outline-1 focus:-outline-offset-2 focus:outline-[var(--md-primary)]';

/** Something to read only if wanted: «Ver cuáles», «Ver 2 avisos». */
export function Disclosure({ label, children }: { label: string; children: ReactNode }) {
  return (
    <details className="group">
      <summary className={cn('-mx-2 flex min-h-12 cursor-pointer list-none items-center gap-1 rounded-lg px-2 font-medium text-[var(--md-primary)] [&::-webkit-details-marker]:hidden', FOCUS)}>
        {label} <ChevronDown size={20} aria-hidden className="shrink-0 transition-transform group-open:rotate-180" />
      </summary>
      {children}
    </details>
  );
}

/* ───────────── Dialogs ───────────── */

/** What had the focus before the first of the dialogs on screen, or of a chain of them (confirm → progress → result). */
let opener: HTMLElement | null = null;

const focusLost = () => !document.activeElement || document.activeElement === document.body;

/** For a row that is disabled by its own action: the focus it loses goes to the one before it. */
export function focusBefore(el: Element | null) {
  window.requestAnimationFrame(() => {
    if (!el || !focusLost()) return;
    const rows = [...(el.closest('.k-scroll') ?? document).querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)')];
    rows.filter((r) => r.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING && !el.contains(r)).at(-1)?.focus({ preventScroll: true });
  });
}

/**
 * Once a dialog closes, the browser gives the focus back to what it had before. It cannot when that was another dialog that
 * is gone, a row still disabled by what the dialog started, or the row it has just deleted.
 */
function returnFocus() {
  window.requestAnimationFrame(() => {
    const under = [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].at(-1);
    if (under) {
      if (focusLost() || !under.contains(document.activeElement)) under.querySelector<HTMLElement>('button:not(:disabled)')?.focus({ preventScroll: true });
      return;
    }
    const back = opener;
    opener = null;
    if (!back?.isConnected || !focusLost()) return;
    if (!back.matches(':disabled')) return back.focus({ preventScroll: true });
    const enabled = new MutationObserver(() => {
      if (back.matches(':disabled')) return;
      enabled.disconnect();
      if (focusLost()) back.focus({ preventScroll: true });
    });
    enabled.observe(back, { attributes: true, attributeFilter: ['disabled'] });
  });
}

/**
 * M3 dialog on top of the native `<dialog>`: focus trapping, Escape and stacking come from the
 * platform. Mount it to open it. It is centred in what the keyboard leaves free; when it does not fit,
 * the body scrolls and the actions remain visible.
 */
export function Dialog({
  title,
  icon: Icon,
  children,
  actions,
  onClose,
  wide,
  busy,
}: {
  title: string;
  icon?: LucideIcon;
  children?: ReactNode;
  actions?: ReactNode;
  onClose: () => void;
  wide?: boolean;
  /** Ignores Escape and outside clicks while something is running. */
  busy?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  // A layout effect: its cleanup closes the dialog while it is still in the page, and only then does the browser give the
  // focus back.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (document.activeElement instanceof HTMLElement && !focusLost() && !document.activeElement.closest('dialog')) opener = document.activeElement;
    if (!el.open) el.showModal();
    const first = el.querySelector<HTMLElement>('[data-autofocus]');
    if (first) first.focus();
    else el.scrollTop = 0; // the browser focuses the first button, which may be far below the title
    return () => {
      el.close();
      returnFocus();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
      onPointerDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
      onKeyDown={(e) => {
        e.stopPropagation();
        // Enter in a field may save and close: the focus is then on the row that opened this, and the same key would press it.
        if (e.key === 'Enter' && e.target instanceof HTMLInputElement && !e.target.form) e.preventDefault();
      }}
      className={cn(
        'top-(--visible-top) bottom-(--visible-bottom) m-auto max-h-[min(86dvh,760px,100%-40px-var(--visible-top)-var(--visible-bottom))] w-[calc(100vw-40px)] flex-col overflow-hidden rounded-[28px] bg-[var(--md-surface-container-high)] p-0 text-[var(--md-on-surface)] shadow-xl open:flex backdrop:bg-black/60',
        // On a phone held sideways the title scrolls with the body, as in M3Dialog: large text would leave no room for it.
        'k-scroll [@media(max-height:480px)]:overflow-y-auto',
        wide ? 'max-w-[680px]' : 'max-w-[420px]',
      )}
    >
      <div className={cn('flex shrink-0 flex-col gap-3 px-6 pt-6 pb-4', Icon && 'items-center text-center')}>
        {Icon && <Icon size={24} className="text-[var(--md-secondary)]" />}
        <h2 id={id} className="font-[inherit] text-[22px] leading-7 font-normal tracking-normal">
          {title}
        </h2>
      </div>
      <div className="k-scroll min-h-0 flex-1 overflow-y-auto px-6 [@media(max-height:480px)]:flex-none [@media(max-height:480px)]:overflow-visible focus-visible:-outline-offset-2 text-[14px] leading-5 text-[var(--md-on-surface-variant)]">{children}</div>
      {actions && (
        <div className="flex shrink-0 flex-wrap items-center justify-end gap-x-1 gap-y-2 bg-[var(--md-surface-container-high)] px-4 pt-4 pb-4 [@media(max-height:480px)]:sticky [@media(max-height:480px)]:bottom-0 [@media(max-height:480px)]:py-3">
          {actions}
        </div>
      )}
    </dialog>
  );
}

/** The name of a file, which has no spaces: it breaks after `_` before breaking anywhere. */
export function FileName({ children }: { children: string }) {
  return (
    <span className="wrap-anywhere">
      {children.split('_').map((part, i) => (
        <Fragment key={i}>
          {i > 0 && (
            <>
              _<wbr />
            </>
          )}
          {part}
        </Fragment>
      ))}
    </span>
  );
}

export function ConfirmDialog({
  title,
  children,
  confirm,
  danger,
  onConfirm,
  onClose,
}: {
  title: string;
  children?: ReactNode;
  confirm: string;
  danger?: boolean;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog
      title={title}
      onClose={onClose}
      actions={
        <>
          <TextButton onClick={onClose}>Cancelar</TextButton>
          <TextButton
            danger={danger}
            onClick={() => {
              onClose();
              onConfirm();
            }}
          >
            {confirm}
          </TextButton>
        </>
      }
    >
      {children}
    </Dialog>
  );
}

/** Single choice (Aniyomi `ListPreference`). */
export function ChoiceDialog<T extends string>({
  title,
  value,
  options,
  onPick,
  onClose,
}: {
  title: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string; hint?: string }>;
  onPick: (v: T) => void;
  onClose: () => void;
}) {
  return (
    <Dialog title={title} onClose={onClose} actions={<TextButton onClick={onClose}>Cancelar</TextButton>}>
      <div role="radiogroup" aria-label={title} className="-mx-3 flex flex-col">
        {options.map((o) => {
          const on = o.value === value;
          return (
            <button
              key={o.value}
              type="button"
              role="radio"
              aria-checked={on}
              data-autofocus={on || undefined}
              onClick={() => {
                onPick(o.value);
                onClose();
              }}
              className={cn('flex min-h-12 items-center gap-4 rounded-lg px-3 py-2 text-left', STATE, FOCUS)}
            >
              <span
                aria-hidden
                className={cn('flex size-5 shrink-0 items-center justify-center rounded-full border-2', on ? 'border-[var(--md-primary)]' : 'border-[var(--md-on-surface-variant)]')}
              >
                {on && <span className="size-2.5 rounded-full bg-[var(--md-primary)]" />}
              </span>
              <span className="flex min-w-0 flex-col">
                <span className="text-[16px] leading-6 text-[var(--md-on-surface)]">{o.label}</span>
                {o.hint && <span className="text-[12.5px] leading-4">{o.hint}</span>}
              </span>
            </button>
          );
        })}
      </div>
    </Dialog>
  );
}

/** Text value (Aniyomi `EditTextInfoPreference` / `MPVConfPreference`). */
export function TextDialog({
  title,
  info,
  value,
  placeholder,
  multiline,
  mono,
  numeric,
  resetTo,
  validate,
  onSave,
  onClose,
}: {
  title: string;
  info?: string;
  value: string;
  placeholder?: string;
  multiline?: boolean;
  mono?: boolean;
  numeric?: boolean;
  /** Shows «Restablecer», which fills the field with this value. */
  resetTo?: string;
  /** Returns an error message, or null when valid. */
  validate?: (v: string) => string | null;
  onSave: (v: string) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(value);
  const error = validate?.(draft) ?? null;
  const save = () => {
    if (error) return;
    onSave(draft);
    onClose();
  };
  const shared = {
    value: draft,
    placeholder,
    'aria-label': title,
    'aria-invalid': Boolean(error),
    autoFocus: true,
    spellCheck: false,
    autoCapitalize: 'off',
    autoCorrect: 'off',
  } as const;
  return (
    <Dialog
      title={title}
      wide={multiline}
      onClose={onClose}
      actions={
        <>
          {resetTo !== undefined && draft !== resetTo && (
            <TextButton className="mr-auto" onClick={() => setDraft(resetTo)}>
              Restablecer
            </TextButton>
          )}
          <TextButton onClick={onClose}>Cancelar</TextButton>
          <TextButton onClick={save} disabled={Boolean(error) || draft === value}>
            Guardar
          </TextButton>
        </>
      }
    >
      <div className="flex flex-col gap-3 pt-1">
        {multiline ? (
          <textarea
            {...shared}
            rows={14}
            wrap="off"
            onChange={(e) => setDraft(e.target.value)}
            className={cn(fieldCls, 'k-scroll resize-none font-mono text-[13px] leading-5')}
          />
        ) : (
          <input
            {...shared}
            inputMode={numeric ? 'numeric' : undefined}
            onChange={(e) => setDraft(numeric ? e.target.value.replace(/\D/g, '') : e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') save();
            }}
            className={cn(fieldCls, mono && 'font-mono text-[14px]')}
          />
        )}
        {error && (
          <p role="alert" className="text-[13px] text-[var(--md-error)]">
            {error}
          </p>
        )}
        {info && <p className="text-[13px] leading-[19px]">{info}</p>}
      </div>
    </Dialog>
  );
}

export function Spinner({ size = 20 }: { size?: number }) {
  return <LoaderCircle size={size} className="shrink-0 animate-spin text-[var(--md-primary)]" aria-label="Cargando" />;
}
