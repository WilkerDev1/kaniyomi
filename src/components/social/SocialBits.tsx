import { useState } from 'react';
import { Check, Copy, Star } from 'lucide-react';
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
