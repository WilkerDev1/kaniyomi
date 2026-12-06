import { useState, type ReactNode } from 'react';
import { Check, Copy, ShieldCheck, Star, UserRound } from 'lucide-react';
import type { UserRole } from '@shared/social-types';
import { avatarPreset } from '@/lib/socialClient';
import { cn } from '@/lib/cn';
import { hashHue } from '@/lib/format';
import { crabUrl } from '@/components/ui';

/** User avatar: remote URL, crab mascot preset (`preset:*`) or tinted initials. */
export function Avatar({
  url,
  name,
  size = 40,
  className,
  ring,
}: {
  url?: string;
  name: string;
  size?: number;
  className?: string;
  ring?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const preset = avatarPreset(url);
  const base = cn(
    'relative inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full border',
    ring ? 'border-crab/50 shadow-[0_0_0_3px_rgb(255_106_26/0.12)]' : 'border-white/10',
    className,
  );
  const style = { width: size, height: size };

  if (preset) {
    return (
      <span className={base} style={{ ...style, background: preset.bg }}>
        <img
          src={crabUrl}
          alt=""
          draggable={false}
          className="size-[72%] object-contain"
          style={{ filter: preset.hue ? `hue-rotate(${preset.hue}deg) saturate(1.1)` : undefined }}
        />
      </span>
    );
  }
  if (url && !failed) {
    return (
      <span className={base} style={style}>
        <img src={url} alt="" className="size-full object-cover" onError={() => setFailed(true)} />
      </span>
    );
  }
  const hue = hashHue(name || '?');
  const initials = (name || '?')
    .split(/\s+/)
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();
  return (
    <span
      className={cn(base, 'font-display font-semibold text-bone')}
      style={{ ...style, fontSize: size * 0.38, background: `linear-gradient(135deg, hsl(${hue} 45% 26%), hsl(${(hue + 40) % 360} 40% 16%))` }}
    >
      {initials}
    </span>
  );
}

/** 1–10 rating rendered as 5 half-able stars; interactive when `onChange` is given. */
export function RatingStars({
  value,
  onChange,
  size = 16,
  className,
}: {
  value?: number;
  onChange?: (v: number) => void;
  size?: number;
  className?: string;
}) {
  const [hover, setHover] = useState<number | null>(null);
  const shown = hover ?? value ?? 0;
  return (
    <div className={cn('inline-flex items-center gap-0.5', className)} onMouseLeave={() => setHover(null)}>
      {Array.from({ length: 5 }).map((_, i) => {
        const full = shown >= (i + 1) * 2;
        const half = !full && shown >= i * 2 + 1;
        const star = (
          <span className="relative inline-flex" style={{ width: size, height: size }}>
            <Star size={size} className="absolute text-white/15" fill="currentColor" strokeWidth={0} />
            {(full || half) && (
              <span className="absolute inset-y-0 left-0 overflow-hidden" style={{ width: full ? size : size / 2 }}>
                <Star size={size} className="text-amber" fill="currentColor" strokeWidth={0} />
              </span>
            )}
          </span>
        );
        if (!onChange) return <span key={i}>{star}</span>;
        return (
          <span key={i} className="relative inline-flex cursor-pointer">
            {star}
            <button
              type="button"
              aria-label={`${i * 2 + 1} de 10`}
              className="absolute inset-y-0 left-0 w-1/2"
              onMouseEnter={() => setHover(i * 2 + 1)}
              onClick={() => onChange(i * 2 + 1)}
            />
            <button
              type="button"
              aria-label={`${i * 2 + 2} de 10`}
              className="absolute inset-y-0 right-0 w-1/2"
              onMouseEnter={() => setHover(i * 2 + 2)}
              onClick={() => onChange(i * 2 + 2)}
            />
          </span>
        );
      })}
      {value !== undefined && value > 0 && (
        <span className="ml-1.5 font-mono text-[11px] font-semibold text-amber">{hover ?? value}/10</span>
      )}
    </div>
  );
}

/** Monospace chip that copies its value. */
export function CopyChip({ value, label, className }: { value: string; label?: string; className?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={() => {
        void navigator.clipboard
          ?.writeText(value)
          .then(() => {
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
          })
          .catch(() => undefined);
      }}
      title="Copiar"
      className={cn(
        'group inline-flex h-8 items-center gap-2 rounded-lg border border-line bg-canvas/70 px-2.5 font-mono text-[12.5px] text-bone transition-colors hover:border-crab/50',
        className,
      )}
    >
      {label && <span className="font-sans text-[11px] font-semibold uppercase tracking-wider text-faint">{label}</span>}
      <span className="tracking-wide">{value}</span>
      {copied ? <Check size={13} className="text-jade" /> : <Copy size={13} className="text-faint group-hover:text-crab" />}
    </button>
  );
}

export function StatTile({ value, label, accent }: { value: string | number; label: string; accent?: boolean }) {
  return (
    <div className="flex flex-col gap-1 rounded-xl border border-line bg-canvas/50 px-4 py-3">
      <span className={cn('font-display text-2xl font-semibold leading-none', accent ? 'text-glow' : 'text-bone')}>{value}</span>
      <span className="text-[11.5px] text-faint">{label}</span>
    </div>
  );
}

/* ───────────────────────── profile visuals ───────────────────────── */

/** Curated banner swatches (Japanese pigments over warm obsidian). */
export const BANNER_SWATCHES: Array<{ value: string; label: string }> = [
  { value: '#ff6a1a', label: 'Bermellón · 朱' },
  { value: '#d94862', label: 'Sakura · 桜' },
  { value: '#4a90d9', label: 'Ai · 藍' },
  { value: '#3ea672', label: 'Matcha · 抹茶' },
  { value: '#8c5ce6', label: 'Fuji · 藤' },
  { value: '#d49a3a', label: 'Kohaku · 琥珀' },
  { value: '#2c2520', label: 'Sumi · 墨' },
  { value: '#1f3a4b', label: 'Kon · 紺' },
];

export const DEFAULT_BANNER = '#ff6a1a';

/** Banner gradient from a hex color (no color-mix → safe on older WebKitGTK). */
export function bannerBackground(color?: string): string {
  const c = /^#[0-9a-f]{6}$/i.test(color ?? '') ? (color as string) : DEFAULT_BANNER;
  return `radial-gradient(120% 140% at 0% 0%, ${c}f2 0%, ${c}8c 38%, ${c}26 70%, transparent 100%), linear-gradient(180deg, #1a1513 0%, #120f0d 100%)`;
}

export function RoleBadge({ role, className }: { role?: UserRole; className?: string }) {
  const admin = role === 'admin';
  return (
    <span
      className={cn(
        'inline-flex h-5.5 items-center gap-1 rounded-md border px-1.5 text-[11px] font-semibold leading-none',
        admin ? 'border-amber/30 bg-amber/10 text-amber' : 'border-line bg-white/[0.05] text-muted',
        className,
      )}
    >
      {admin ? <ShieldCheck size={11} strokeWidth={2.4} /> : <UserRound size={11} strokeWidth={2.4} />}
      {admin ? 'Admin' : 'Miembro'}
    </span>
  );
}

/** Banner + overlapping avatar header used by the profile studio preview and friend profiles. */
export function ProfileHero({
  bannerColor,
  avatarUrl,
  displayName,
  username,
  role,
  bio,
  aside,
  children,
  size = 'md',
}: {
  bannerColor?: string;
  avatarUrl?: string;
  displayName: string;
  username: string;
  role?: UserRole;
  bio?: string;
  aside?: ReactNode;
  children?: ReactNode;
  size?: 'md' | 'lg';
}) {
  const avatar = size === 'lg' ? 96 : 80;
  return (
    <div className="relative overflow-hidden rounded-2xl border border-line bg-panel">
      <div className={cn('relative', size === 'lg' ? 'h-36' : 'h-28')} style={{ background: bannerBackground(bannerColor) }}>
        <div className="k-seigaiha absolute inset-0 opacity-60 mix-blend-overlay" />
        <span className="pointer-events-none absolute top-3 right-5 font-display text-[64px] leading-none font-bold text-white/[0.07]">蟹</span>
      </div>
      <div className="relative flex flex-col gap-3 px-5 pb-5">
        <div className="-mt-10 flex items-end gap-4">
          <span className="rounded-full bg-panel p-1">
            <Avatar url={avatarUrl} name={displayName || username} size={avatar} ring />
          </span>
          <div className="flex min-w-0 flex-1 flex-col gap-1 pb-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className={cn('truncate font-display font-semibold text-bone', size === 'lg' ? 'text-[24px]' : 'text-[20px]')}>
                {displayName || username}
              </span>
              <RoleBadge role={role} />
            </div>
            <span className="font-mono text-[12px] text-faint">@{username}</span>
          </div>
          {aside && <div className="flex shrink-0 items-center gap-2 pb-1">{aside}</div>}
        </div>
        {bio ? (
          <p className="text-[13.5px] leading-relaxed whitespace-pre-line text-bone/85">{bio}</p>
        ) : (
          <p className="text-[13px] text-faint italic">Sin bio todavía.</p>
        )}
        {children}
      </div>
    </div>
  );
}

/** Two-bar comparison per metric (you vs friend), scaled per row. */
export function StatCompare({
  rows,
  mineLabel = 'Tú',
  theirsLabel,
}: {
  rows: Array<{ label: string; mine: number; theirs: number; format?: (n: number) => string }>;
  mineLabel?: string;
  theirsLabel: string;
}) {
  return (
    <div className="flex flex-col gap-3.5">
      <div className="flex items-center gap-4 text-[11.5px] text-muted">
        <span className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm bg-crab" /> {mineLabel}
        </span>
        <span className="flex items-center gap-1.5">
          <span className="size-2.5 rounded-sm bg-[#4a90d9]" /> {theirsLabel}
        </span>
      </div>
      {rows.map((r) => {
        const max = Math.max(1, r.mine, r.theirs);
        const fmt = r.format ?? ((n: number) => new Intl.NumberFormat('es').format(n));
        const lead = r.mine === r.theirs ? null : r.mine > r.theirs ? 'mine' : 'theirs';
        return (
          <div key={r.label} className="grid grid-cols-[112px_minmax(0,1fr)] items-center gap-3">
            <span className="text-[12.5px] font-medium text-bone/85">{r.label}</span>
            <div className="flex flex-col gap-1">
              {(['mine', 'theirs'] as const).map((who) => {
                const v = who === 'mine' ? r.mine : r.theirs;
                return (
                  <div key={who} className="flex items-center gap-2">
                    <div className="h-2 flex-1 overflow-hidden rounded-full bg-white/[0.06]">
                      <div
                        className={cn('h-full rounded-full transition-[width] duration-500', who === 'mine' ? 'bg-crab' : 'bg-[#4a90d9]')}
                        style={{ width: `${(v / max) * 100}%` }}
                      />
                    </div>
                    <span className={cn('w-16 text-right font-mono text-[11.5px] tabular-nums', lead === who ? 'font-semibold text-bone' : 'text-faint')}>
                      {fmt(v)}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function SectionTitle({ icon: Icon, title, count, action }: { icon: typeof Star; title: string; count?: number; action?: ReactNode }) {
  return (
    <div className="flex items-center gap-2">
      <Icon size={16} className="text-crab" />
      <h3 className="font-display text-[15.5px] font-semibold text-bone">{title}</h3>
      {typeof count === 'number' && <span className="font-mono text-xs text-faint">{count}</span>}
      <div className="flex-1" />
      {action}
    </div>
  );
}
