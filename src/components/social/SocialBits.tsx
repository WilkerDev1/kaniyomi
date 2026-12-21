/**
 * Pieces shared by every Comunidad screen.
 *
 * Shape says what a thing is: people are circles, clubs are scalloped cookies,
 * titles are 2:3 posters and extensions are squircles.
 */
import { useEffect, useId, useState, type ComponentProps, type InputHTMLAttributes, type ReactNode, type TextareaHTMLAttributes } from 'react';
import { Check, CircleAlert, Copy, Eye, EyeOff, Star } from 'lucide-react';
import type { LibraryEntry } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { avatarPreset } from '@/lib/socialClient';
import { cn } from '@/lib/cn';
import { hashHue } from '@/lib/format';
import { Cover } from '@/components/Cover';
import { M3Button, M3IconButton, m3Ripple, type M3ButtonVariant } from '@/components/m3';
import { crabUrl } from '@/components/ui';

/* ───────────── People ───────────── */

/** Remote photo, crab preset (`preset:*`) or tinted initials. */
export function Avatar({ url, name, size = 40, live, className }: { url?: string; name: string; size?: number; live?: boolean; className?: string }) {
  const [failedUrl, setFailedUrl] = useState<string>();
  const preset = avatarPreset(url);
  const hue = hashHue(name || '?');
  const photo = !preset && url && failedUrl !== url ? url : undefined;
  const initials = (name || '?')
    .split(/\s+/)
    .map((w) => w[0])
    .join('')
    .slice(0, size >= 40 ? 2 : 1)
    .toUpperCase();

  return (
    <span className={cn('relative inline-flex shrink-0', className)} style={{ width: size, height: size }}>
      <span
        className="flex size-full items-center justify-center overflow-hidden rounded-full font-medium select-none"
        style={{
          fontSize: size * 0.38,
          background: preset?.bg ?? `hsl(${hue} 22% 26%)`,
          color: `hsl(${hue} 40% 84%)`,
        }}
      >
        {preset ? (
          <img
            src={crabUrl}
            alt=""
            draggable={false}
            className="size-[72%] object-contain"
            style={{ filter: preset.hue ? `hue-rotate(${preset.hue}deg) saturate(1.1)` : undefined }}
          />
        ) : photo ? (
          <img src={photo} alt="" draggable={false} className="size-full object-cover" onError={() => setFailedUrl(photo)} />
        ) : (
          <span aria-hidden="true">{initials}</span>
        )}
      </span>
      {/* Dark avatars would melt into a dark surface without an edge. */}
      <span className="pointer-events-none absolute inset-0 rounded-full border border-md-on-surface/16" />
      {live && <span className="absolute right-0 bottom-0 size-3 rounded-full bg-jade outline-2 outline-md-surface" />}
    </span>
  );
}

const LIVE_WINDOW_MS = 30 * 60_000;

/** Read or watched something in the last half hour. */
export function isLive(activity?: { updatedAt: number }): boolean {
  return Boolean(activity && Date.now() - activity.updatedAt < LIVE_WINDOW_MS);
}

/* ───────────── Cookie shape ───────────── */

/** Scalloped circle (M3 Expressive «cookie») on a 100×100 box. */
function cookiePath(lobes: number, depth: number): string {
  const steps = lobes * 16;
  const points = Array.from({ length: steps }, (_, i) => {
    const a = (i / steps) * Math.PI * 2;
    // Wide round lobes with soft valleys: |cos| without its sharp corner.
    const r = 50 - depth * (1 - Math.sqrt(0.94 * Math.cos((lobes * a) / 2) ** 2 + 0.06));
    return `${(50 + r * Math.sin(a)).toFixed(2)} ${(50 - r * Math.cos(a)).toFixed(2)}`;
  });
  return `M${points.join('L')}Z`;
}

const COOKIE = cookiePath(9, 8);

export function CookieShape({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 100 100" aria-hidden="true" className={cn('fill-current', className)}>
      <path d={COOKIE} />
    </svg>
  );
}

const CLUB_TONES = [
  ['text-md-primary-container', 'text-md-on-primary-container'],
  ['text-md-tertiary-container', 'text-md-on-tertiary-container'],
  ['text-md-primary', 'text-md-on-primary'],
] as const;

export function ClubMark({ name, size = 48 }: { name: string; size?: number }) {
  const [shape, letter] = CLUB_TONES[hashHue(name) % CLUB_TONES.length];
  return (
    <span className="relative inline-flex shrink-0 items-center justify-center" style={{ width: size, height: size }}>
      <CookieShape className={cn('absolute inset-0 size-full', shape)} />
      <span aria-hidden="true" className={cn('relative font-medium select-none', letter)} style={{ fontSize: size * 0.42, lineHeight: 1 }}>
        {name.trim().charAt(0).toUpperCase() || '?'}
      </span>
    </span>
  );
}

/* ───────────── Profile header ───────────── */

export const DEFAULT_BANNER = '#ff6a1a';

export const BANNER_SWATCHES: ReadonlyArray<{ value: string; label: string }> = [
  { value: '#ff6a1a', label: 'Bermellón' },
  { value: '#d94862', label: 'Sakura' },
  { value: '#8c5ce6', label: 'Glicinia' },
  { value: '#4a90d9', label: 'Índigo' },
  { value: '#3ea672', label: 'Matcha' },
  { value: '#d49a3a', label: 'Ámbar' },
  { value: '#1f3a4b', label: 'Azul noche' },
  { value: '#2c2520', label: 'Tinta' },
];

/** Flat banner in the person's color, with their avatar biting into its lower edge. */
export function ProfileHeader({
  bannerColor,
  avatarUrl,
  displayName,
  username,
  bio,
  badge,
  action,
  surface = 'bg-md-surface',
}: {
  bannerColor?: string;
  avatarUrl?: string;
  displayName: string;
  username: string;
  bio?: string;
  badge?: string;
  action?: ReactNode;
  /** Background the header sits on; draws the gap around the avatar. */
  surface?: string;
}) {
  const color = /^#[0-9a-f]{3,8}$/i.test(bannerColor ?? '') ? bannerColor : DEFAULT_BANNER;
  return (
    <div className="flex flex-col">
      <div className="relative h-32 overflow-hidden rounded-[28px] transition-colors duration-300" style={{ backgroundColor: color }}>
        <CookieShape className="absolute -top-24 -right-10 size-64 text-[#fff]/16" />
        <CookieShape className="absolute -right-16 -bottom-28 size-48 text-[#000]/16" />
      </div>
      <div className="-mt-12 flex items-end justify-between gap-3 pl-4">
        <span className={cn('relative rounded-full p-1.5', surface)}>
          <Avatar url={avatarUrl} name={displayName || username} size={88} />
        </span>
        {action}
      </div>
      <div className="flex flex-col px-4 pt-3">
        <h2 className="text-headline-small break-words text-md-on-surface">{displayName || username}</h2>
        <p className="flex min-w-0 items-center gap-2 text-body-medium text-md-on-surface-variant">
          <span className="truncate">@{username}</span>
          {badge && (
            <span className="shrink-0 rounded-full bg-md-tertiary-container px-2 py-0.5 text-label-medium text-md-on-tertiary-container">{badge}</span>
          )}
        </p>
        {bio && <p className="pt-3 text-body-medium break-words whitespace-pre-line text-md-on-surface">{bio}</p>}
      </div>
    </div>
  );
}

/* ───────────── Posters ───────────── */

/** One scrolling row of favorites. */
export function PosterRow({ items, onOpened }: { items: LibraryEntry[]; onOpened?: () => void }) {
  const { openDetail } = useApp();
  return (
    <ul className="k-noscroll flex snap-x scroll-px-4 gap-3 overflow-x-auto px-4 pb-1">
      {items.map((f) => (
        <li key={f.mediaId} className="w-26 shrink-0 snap-start">
          <button
            type="button"
            onPointerDown={m3Ripple}
            onClick={() => {
              onOpened?.();
              openDetail({
                sourceId: f.sourceId,
                url: f.url,
                seed: { title: f.title, thumbnailUrl: f.thumbnailUrl, headers: f.headers, type: f.type, author: f.author },
              });
            }}
            className="m3-press flex w-full flex-col gap-2 rounded-lg text-left"
          >
            <Cover url={f.thumbnailUrl} headers={f.headers} sourceId={f.sourceId} title={f.title} className="aspect-[2/3] w-full rounded-lg" />
            <span className="line-clamp-2 text-label-large text-md-on-surface">{f.title}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}

/** «9,5», but «10» rather than «10,0». */
const ratingFmt = new Intl.NumberFormat('es', { maximumFractionDigits: 1 });

export function RatingTag({ value }: { value?: number }) {
  if (!value) return null;
  const score = ratingFmt.format(value);
  return (
    <span className="inline-flex shrink-0 items-center gap-1 text-label-large text-md-on-surface" aria-label={`Nota: ${score} de 10`}>
      <Star size={14} fill="currentColor" strokeWidth={0} aria-hidden="true" className="text-md-primary" />
      {score}
    </span>
  );
}

/* ───────────── Stats ───────────── */

export interface DuelRow {
  label: string;
  mine: number;
  theirs: number;
  unit?: string;
}

/** Groups four digits too («1.240»), so both sides of a comparison line up. */
export const countFmt = new Intl.NumberFormat('es', { maximumFractionDigits: 0, useGrouping: 'always' as unknown as boolean });

/** One bar per metric, split between you (left) and them (right): the bigger share wins. */
export function StatDuel({ rows, theirName }: { rows: DuelRow[]; theirName: string }) {
  // Starts even and slides to the real split, so the eye lands on who leads.
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    const t = window.setTimeout(() => setSettled(true), 180);
    return () => window.clearTimeout(t);
  }, []);

  return (
    <div className="flex flex-col gap-5">
      <div className="flex items-center justify-between gap-4 text-title-small text-md-on-surface">
        <span className="flex shrink-0 items-center gap-2">
          <span aria-hidden="true" className="size-3 rounded-full bg-md-primary" />
          Tú
        </span>
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">{theirName}</span>
          <span aria-hidden="true" className="size-3 shrink-0 rounded-full bg-md-on-surface/30" />
        </span>
      </div>
      <dl className="flex flex-col gap-5">
        {rows.map(({ label, mine, theirs, unit = '' }) => {
          const total = mine + theirs;
          const share = !settled || total === 0 ? 50 : Math.min(96, Math.max(4, (mine / total) * 100));
          const value = (n: number, leads: boolean) => (
            <dd className={cn('min-w-16 text-title-medium tabular-nums', leads ? 'text-md-on-surface' : 'font-normal text-md-on-surface-variant')}>
              {countFmt.format(n)}
              {unit}
            </dd>
          );
          return (
            <div key={label} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-baseline gap-y-1.5">
              <dt className="order-2 truncate text-center text-body-medium text-md-on-surface-variant">{label}</dt>
              <div className="order-1">{value(mine, mine >= theirs)}</div>
              <div className="order-3 text-right">{value(theirs, theirs >= mine)}</div>
              <div aria-hidden="true" className="order-4 col-span-3 flex h-4 gap-1">
                <span
                  className={cn('rounded-l-full rounded-r-[4px] transition-[width] duration-700 ease-m3-decelerate', total ? 'bg-md-primary' : 'bg-md-on-surface/12')}
                  style={{ width: `${share}%` }}
                />
                <span className={cn('min-w-0 flex-1 rounded-l-[4px] rounded-r-full', total ? 'bg-md-on-surface/30' : 'bg-md-on-surface/12')} />
              </div>
            </div>
          );
        })}
      </dl>
    </div>
  );
}

/* ───────────── Containers ───────────── */

/** Expressive grouped list: big outer corners, small inner ones, hairline gaps instead of dividers. */
export function Group({ children, tone = 'low', className }: { children: ReactNode; tone?: 'low' | 'high'; className?: string }) {
  return (
    <div
      className={cn(
        'flex flex-col gap-0.5 overflow-hidden rounded-3xl [&>*]:overflow-hidden [&>*]:rounded-[4px]',
        tone === 'low' ? '[&>*]:bg-md-surface-container-low' : '[&>*]:bg-md-surface-container-high',
        className,
      )}
    >
      {children}
    </div>
  );
}

/** Placeholder rows with the geometry of `M3ListItem`. */
export function LoadingRows({ count = 5 }: { count?: number }) {
  return (
    <div role="status" aria-label="Cargando" className="flex flex-col">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="flex h-18 items-center gap-4 px-4">
          <span className="k-skeleton size-10 shrink-0 rounded-full" />
          <span className="flex flex-1 flex-col gap-2">
            <span className="k-skeleton h-3.5 w-2/5 rounded-full" />
            <span className="k-skeleton h-3 w-3/5 rounded-full" />
          </span>
        </div>
      ))}
    </div>
  );
}

/** Filter chip; `index.css` morphs it from squircle to pill when pressed. */
export function ChoiceChip({ selected, onClick, children }: { selected: boolean; onClick: () => void; children: string }) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onPointerDown={m3Ripple}
      onClick={onClick}
      className={cn(
        'm3-state-layer h-10 max-w-full truncate rounded-lg border px-4 text-label-large',
        selected ? 'border-transparent bg-md-secondary-container text-md-on-secondary-container' : 'border-md-outline text-md-on-surface-variant',
      )}
    >
      {children}
    </button>
  );
}

/**
 * Filled button on a `primary-container` card: the container's own pair, inverted. `primary` would
 * vanish there, because several themes use the same color for both roles.
 */
export const ON_PRIMARY_CONTAINER = 'bg-md-on-primary-container! text-md-primary-container!';

/* ───────────── Copy ───────────── */

async function copyText(value: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(value);
    return true;
  } catch {
    // Older WebViews without clipboard permission.
    const el = document.createElement('textarea');
    el.value = value;
    el.style.cssText = 'position:fixed;opacity:0';
    document.body.append(el);
    el.select();
    const ok = document.execCommand('copy');
    el.remove();
    return ok;
  }
}

export function CopyButton({ value, label = 'Copiar', variant = 'tonal', className }: { value: string; label?: string; variant?: M3ButtonVariant; className?: string }) {
  const { toast } = useApp();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const t = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(t);
  }, [copied]);
  return (
    <M3Button
      variant={variant}
      icon={copied ? Check : Copy}
      className={className}
      onClick={async () => {
        if (await copyText(value)) setCopied(true);
        else toast(`No se pudo copiar. El código es ${value}`, 'error');
      }}
    >
      <span aria-live="polite">{copied ? 'Copiado' : label}</span>
    </M3Button>
  );
}

/** A code people read aloud or paste to each other. */
export function CodeCard({ title, code, hint, quiet }: { title: string; code: string; hint?: string; quiet?: boolean }) {
  return (
    <section
      className={cn(
        'flex flex-wrap items-center justify-between gap-x-4 gap-y-3 rounded-3xl p-5',
        quiet ? 'bg-md-surface-container-low text-md-on-surface' : 'bg-md-primary-container text-md-on-primary-container',
      )}
    >
      <div className="flex min-w-0 flex-col">
        <h3 className="text-title-small">{title}</h3>
        <p className="text-headline-small font-medium tracking-wide break-all select-text">{code}</p>
        {hint && <p className="text-body-medium">{hint}</p>}
      </div>
      <CopyButton value={code} variant={quiet ? 'tonal' : 'filled'} className={quiet ? undefined : ON_PRIMARY_CONTAINER} />
    </section>
  );
}

/* ───────────── Outlined text field ───────────── */

interface FieldBase {
  label: string;
  value: string;
  onChange: (value: string) => void;
  error?: string | null;
  support?: ReactNode;
  className?: string;
}

const inputCls =
  'w-full min-w-0 bg-transparent text-body-large text-md-on-surface caret-md-primary outline-none placeholder:text-md-on-surface-variant autofill:[-webkit-text-fill-color:var(--md-on-surface)] autofill:[transition:background-color_99999s]';

/** M3 outlined field. The notch is a real `<legend>`, so it works on any surface. */
function FieldFrame({
  id,
  label,
  floating,
  focused,
  error,
  support,
  tall,
  className,
  children,
}: {
  id: string;
  label: string;
  floating: boolean;
  focused: boolean;
  error?: string | null;
  support?: ReactNode;
  tall?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn('flex flex-col', className)}>
      <div className={cn('relative flex min-h-13', tall ? 'items-start' : 'items-center')}>
        {children}
        <label
          htmlFor={id}
          className={cn(
            'pointer-events-none absolute left-4 max-w-[calc(100%-32px)] origin-left truncate transition-all duration-150 ease-m3-standard',
            // Centred on the line, or on the field, by its own height: large text makes it taller.
            floating ? 'top-0 -translate-y-1/2 text-body-small' : tall ? 'top-3.5 text-body-large' : 'top-1/2 -translate-y-1/2 text-body-large',
            error ? 'text-md-error' : focused ? 'text-md-primary' : 'text-md-on-surface-variant',
          )}
        >
          {label}
        </label>
        <fieldset
          aria-hidden="true"
          className={cn(
            'pointer-events-none absolute inset-x-0 -top-[5px] bottom-0 m-0 min-w-0 rounded-xl px-3',
            focused ? 'border-2' : 'border',
            error ? 'border-md-error' : focused ? 'border-md-primary' : 'border-md-outline',
          )}
        >
          <legend className={cn('invisible h-[11px] overflow-hidden p-0 text-body-small whitespace-nowrap transition-[max-width] duration-100', floating ? 'max-w-full' : 'max-w-0')}>
            <span className="inline-block px-1">{label}</span>
          </legend>
        </fieldset>
      </div>
      {(error || support) && (
        <p id={`${id}-support`} role={error ? 'alert' : undefined} className={cn('flex items-center gap-1 px-4 pt-1 text-body-small', error ? 'text-md-error' : 'text-md-on-surface-variant')}>
          {error && <CircleAlert size={14} aria-hidden="true" className="shrink-0" />}
          {error || support}
        </p>
      )}
    </div>
  );
}

export function OutlinedField({
  label,
  value,
  onChange,
  error,
  support,
  className,
  placeholder,
  type,
  ...rest
}: FieldBase & Omit<InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'className'>) {
  const id = useId();
  const [focused, setFocused] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const floating = focused || value.length > 0;
  const secret = type === 'password';
  return (
    <FieldFrame id={id} label={label} floating={floating} focused={focused} error={error} support={support} className={className}>
      <input
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        type={secret && revealed ? 'text' : type}
        aria-invalid={Boolean(error)}
        aria-describedby={error || support ? `${id}-support` : undefined}
        placeholder={floating ? placeholder : undefined}
        className={cn(inputCls, 'rounded-xl py-3.5 pl-4', secret ? 'pr-1' : 'pr-4')}
        {...rest}
      />
      {secret && (
        <M3IconButton
          icon={revealed ? EyeOff : Eye}
          label={revealed ? 'Ocultar contraseña' : 'Mostrar contraseña'}
          iconSize={20}
          onClick={() => setRevealed((r) => !r)}
          className="z-[1] mr-0.5"
        />
      )}
    </FieldFrame>
  );
}

export function OutlinedTextArea({
  label,
  value,
  onChange,
  error,
  support,
  className,
  placeholder,
  ...rest
}: FieldBase & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, 'value' | 'onChange' | 'className'>) {
  const id = useId();
  const [focused, setFocused] = useState(false);
  const floating = focused || value.length > 0;
  return (
    <FieldFrame id={id} label={label} floating={floating} focused={focused} error={error} support={support} className={className} tall>
      <textarea
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        placeholder={floating ? placeholder : undefined}
        aria-invalid={Boolean(error)}
        rows={3}
        className={cn(inputCls, 'k-scroll resize-none px-4 py-3.5')}
        {...rest}
      />
    </FieldFrame>
  );
}

/**
 * Keeps a sheet's main action in view; also covers the sheet's own bottom padding. The hairline shows
 * that the form goes on underneath: pull it to the sheet's edges with `-mx-*` and the matching `px-*`.
 */
export function SheetActions({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div
      className={cn(
        'sticky -bottom-[calc(16px+var(--m3-safe-bottom))] z-[2] -mb-[calc(16px+var(--m3-safe-bottom))] border-t border-md-outline-variant/40 bg-md-surface-container-low pt-4 pb-[calc(16px+var(--m3-safe-bottom))]',
        className,
      )}
    >
      {children}
    </div>
  );
}

/** Full-width 48px action at the end of a form or sheet. */
export function WideButton({ loading, className, children, disabled, ...rest }: ComponentProps<typeof M3Button> & { loading?: boolean }) {
  return (
    <M3Button className={cn('m3-press h-12 w-full', className)} disabled={disabled || loading} aria-busy={loading} {...rest}>
      {loading && <span aria-hidden="true" className="size-4 animate-spin rounded-full border-2 border-current border-t-transparent" />}
      {children}
    </M3Button>
  );
}
