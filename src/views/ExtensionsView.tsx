/**
 * Extensiones (Aniyomi «Anime Extensions» / «Manga Extensions»).
 *
 * This file is the leaf of the Browse family: `MigrateView` and `BrowseView` import the Material 3
 * pieces, the source glyph / health badges and the stores from here (never the other way round).
 *
 * Exports other screens can use:
 *  - `ExtensionsView({ active })`            → standalone screen (`extensions` route).
 *  - `ExtensionsPanel({ mediaType, query })` → the list alone, embedded by BrowseView.
 *  - `useExtensionInstaller()`               → install / uninstall / import, owned by the host screen.
 *  - `LanguageFilterSheet`                   → the only language filter of Fuentes and Extensiones.
 *  - `RepoManagerDialog`, `SuwayomiDialog`   → dialogs of the `⋮` menu.
 *  - `installOnAnimeBridge(input)`           → installs an anime APK on the server (no UI).
 *  - `openSourceInBrowse(sourceId, tab?)`    → asks BrowseView to open a source catalogue. The
 *    caller still has to `navigate('browse')`; it works even if BrowseView was never mounted.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeft,
  BookOpen,
  Clapperboard,
  Cloud,
  Download,
  EllipsisVertical,
  ExternalLink,
  FileCode2,
  Filter,
  Hourglass,
  Info,
  Link2,
  LoaderCircle,
  Plus,
  Power,
  RefreshCw,
  Search,
  Settings,
  Shield,
  ShieldCheck,
  Smartphone,
  Trash2,
  TriangleAlert,
  Wifi,
  WifiOff,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { AnimeBridgeInstallInput, AnimeBridgeInstallResult, ApkExtensionInstallResult, ExtensionHealth, ExtensionMeta, ExternalRepoConfig, ExternalRepoExtension, MediaType } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { DEFAULT_SUWAYOMI_URL, animeBridgeAccess, isSuwayomiBridgeUrl, suwayomiTokenFor, useSocial } from '@/lib/socialClient';
import { api, errorMessage, isMobileRuntimeActive } from '@/lib/api';
import { useApkInstallStage } from '@/lib/apkInstall';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { useAsync, useDismiss } from '@/lib/hooks';
import { cn } from '@/lib/cn';
import { fold, matchesFolded } from '@/lib/text';
import { useSwipeTabs } from '@/lib/swipeTabs';
import { formatCount, hashHue, hostOf } from '@/lib/format';
import { usePreference, usePreferences } from '@/lib/preferences';
import { cooldownExplanation, formatPause, healthLabel, stripCooldownPrefix } from '@/lib/sourceHealth';
import { writeRaw } from '@/lib/storage';
import { parseSourceId } from '@/lib/syncResolver';
import { customSuwayomiToken } from '@/views/settings/sync';
import { SourceSettingsScreen } from '@/views/SourceSettingsScreen';
import { ErrorState, Switch } from '@/components/ui';
import { M3BottomSheet } from '@/components/m3/M3BottomSheet';
import { M3Divider, M3ListItem } from '@/components/m3/M3ListItem';
import { useModalLayer } from '@/components/m3/useModalLayer';

/* ═════════════════════ Shared stores ═════════════════════ */

interface Store<T> {
  get: () => T;
  set: (v: T) => void;
  subscribe: (l: () => void) => () => void;
}

/** Tiny external store; with `key` it is persisted as `kaniyomi:<key>` in localStorage. */
function createStore<T>(initial: T, key?: string): Store<T> {
  let value = initial;
  if (key) {
    try {
      const raw = localStorage.getItem(`kaniyomi:${key}`);
      if (raw) value = JSON.parse(raw) as T;
    } catch {
      /* storage blocked */
    }
  }
  const listeners = new Set<() => void>();
  return {
    get: () => value,
    set: (v) => {
      value = v;
      if (key) writeRaw(`kaniyomi:${key}`, JSON.stringify(v));
      listeners.forEach((l) => l());
    },
    subscribe: (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
}

export function useStore<T>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.get, store.get);
}

/** Ids of the sources pinned in «Fuentes». */
export const pinnedStore = createStore<string[]>([], 'browse.pinned');
/** Always first in «Filtrar idiomas», and the only ones on until the user changes it. */
const MAIN_LANGS = ['es', 'es-419', 'en', 'all'];
/** Languages shown in Fuentes and Extensiones, anime and manga alike (`langKey` values). */
export const enabledLangsStore = createStore<string[]>(MAIN_LANGS, 'browse.enabledLangs');

/** The funnel is tinted while the filter differs from its defaults: those languages, +18 hidden. */
export function useLangFilterActive(): boolean {
  const enabled = useStore(enabledLangsStore);
  const hideNsfw = usePreference('hideNsfwSources');
  return !hideNsfw || new Set(enabled).size !== MAIN_LANGS.length || MAIN_LANGS.some((l) => !enabled.includes(l));
}

export type CatalogTab = 'popular' | 'latest' | 'search';
export interface OpenSourceRequest {
  sourceId: string;
  tab: CatalogTab;
}
export const openSourceStore = createStore<OpenSourceRequest | null>(null);
export function openSourceInBrowse(sourceId: string, tab: CatalogTab = 'popular'): void {
  openSourceStore.set({ sourceId, tab });
}

/* ═════════════════════ Languages ═════════════════════ */

/** `es-419` → `es`; every multi-language spelling → `all`. */
export function baseLang(lang: string | undefined): string {
  const l = String(lang ?? '').toLowerCase();
  if (!l || l === 'all' || l === 'multi') return 'all';
  return l.split(/[-_]/)[0];
}

/** One switch of «Filtrar idiomas»: regional variants count apart (`es-419`, `pt-br`), as in Mihon. */
export function langKey(lang: string | undefined): string {
  const l = String(lang ?? '').toLowerCase().replace('_', '-');
  const base = baseLang(l);
  if (base === 'all' || base === 'en') return base;
  if (l === 'es-la' || l === 'es-419') return 'es-419';
  if (base === 'es') return 'es';
  return l === 'localsourcelang' ? 'other' : l;
}

const langNames = (() => {
  try {
    return new Intl.DisplayNames(['es'], { type: 'language' });
  } catch {
    return null;
  }
})();

export function langName(lang: string | undefined): string {
  const l = String(lang ?? '').toLowerCase();
  if (baseLang(l) === 'all') return 'Multi';
  if (l === 'es') return 'Español';
  if (langKey(l) === 'es-419') return 'Español (Latinoamérica)';
  if (l === 'other' || l === 'localsourcelang') return 'Otro';
  try {
    const n = langNames?.of(l.replace('_', '-')) ?? l.toUpperCase();
    return n.charAt(0).toUpperCase() + n.slice(1);
  } catch {
    return l.toUpperCase();
  }
}

/* ═════════════════════ Material 3 pieces ═════════════════════ */

export function M3IconButton({
  icon: Icon,
  label,
  onClick,
  active,
  disabled,
  spinning,
  size = 22,
  className,
  menu,
}: {
  icon: LucideIcon | ((p: { size?: number; className?: string }) => ReactNode);
  label: string;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  spinning?: boolean;
  size?: number;
  className?: string;
  /** It opens a menu: whether it is open and its id (`aria-haspopup` / `aria-expanded` / `aria-controls`). */
  menu?: { open: boolean; id: string };
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={active}
      aria-haspopup={menu ? 'menu' : undefined}
      aria-expanded={menu ? menu.open : undefined}
      aria-controls={menu?.open ? menu.id : undefined}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'inline-flex size-12 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-(--md-on-surface)/8 active:bg-(--md-on-surface)/12 disabled:opacity-40',
        active ? 'text-(--md-primary)' : 'text-(--md-on-surface-variant)',
        className,
      )}
    >
      {spinning ? <LoaderCircle size={size} className="animate-spin" /> : <Icon size={size} />}
    </button>
  );
}

export function M3Button({
  children,
  onClick,
  variant = 'text',
  icon: Icon,
  loading,
  disabled,
  label,
  className,
}: {
  children: ReactNode;
  onClick: () => void;
  variant?: 'text' | 'filled' | 'tonal' | 'danger';
  icon?: LucideIcon;
  loading?: boolean;
  disabled?: boolean;
  /** Accessible name when several rows share the same visible text. */
  label?: string;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      disabled={disabled || loading}
      onClick={onClick}
      className={cn(
        // `after` stretches the 40px pill to a 48px touch target.
        'relative inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-full after:absolute after:inset-x-0 after:-inset-y-1 text-[14px] font-medium whitespace-nowrap transition-colors',
        // Disabled: neutral instead of faded, so what it says can still be read.
        'disabled:pointer-events-none disabled:text-(--md-on-surface)/65',
        variant === 'text' && 'px-3 text-(--md-primary) hover:bg-(--md-primary)/8 active:bg-(--md-primary)/12',
        variant === 'danger' && 'px-3 text-(--md-error) hover:bg-(--md-error)/8',
        variant === 'filled' && 'bg-(--md-primary) px-5 text-(--md-on-primary) hover:opacity-90 disabled:bg-(--md-on-surface)/10',
        variant === 'tonal' && 'bg-(--md-primary)/14 px-4 text-(--md-primary) hover:bg-(--md-primary)/20 disabled:bg-(--md-on-surface)/8',
        className,
      )}
    >
      {loading ? <LoaderCircle size={16} className="animate-spin" /> : Icon ? <Icon size={16} /> : null}
      {children}
    </button>
  );
}

export function M3Chip({
  selected,
  onClick,
  children,
  checkbox,
}: {
  selected: boolean;
  onClick: () => void;
  children: ReactNode;
  /** A filter chip that turns something on or off: a checkbox to assistive tech, not a toggle button. */
  checkbox?: boolean;
}) {
  return (
    <button
      type="button"
      role={checkbox ? 'checkbox' : undefined}
      aria-checked={checkbox ? selected : undefined}
      aria-pressed={checkbox ? undefined : selected}
      onClick={onClick}
      className={cn(
        // `after` stretches the 32px chip to a 48px touch target.
        'relative inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-medium whitespace-nowrap transition-colors after:absolute after:-inset-x-px after:-inset-y-[9px]',
        selected
          ? 'border-transparent bg-(--md-primary)/18 text-(--md-primary)'
          : 'border-(--md-outline-variant) text-(--md-on-surface-variant) hover:bg-(--md-on-surface)/8',
      )}
    >
      {children}
    </button>
  );
}

/** System Back does the same as the header's arrow. Screens kept mounted but hidden let the press through. */
function useHeaderBack(ref: RefObject<HTMLElement | null>, onBack?: () => void) {
  useBackHandler(Boolean(onBack), BACK_PRIORITY.SUBVIEW, () => {
    if (!onBack || !ref.current?.offsetParent) return false;
    onBack();
    return true;
  });
}

export function M3TopBar({ title, subtitle, onBack, children }: { title: ReactNode; subtitle?: ReactNode; onBack?: () => void; children?: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  useHeaderBack(ref, onBack);
  return (
    <header ref={ref} className="flex min-h-16 shrink-0 flex-wrap items-center gap-x-1 bg-(--md-surface) py-1 pr-1.5">
      {/* Large text: two lines, and the buttons go under the title rather than break a word of it. */}
      <div className={cn('flex max-w-full min-w-min flex-1 items-center gap-1', onBack ? 'pl-1.5' : 'pl-4')}>
        {onBack && <M3IconButton icon={ArrowLeft} label="Volver" onClick={onBack} className="text-(--md-on-surface)" />}
        <div className="flex min-w-0 flex-1 flex-col">
          <h1 className="line-clamp-2 text-[21px] leading-tight font-normal tracking-normal break-words text-(--md-on-surface)">{title}</h1>
          {subtitle && <span className="line-clamp-2 text-[12.5px] text-(--md-on-surface-variant)">{subtitle}</span>}
        </div>
      </div>
      {children && <div className="ml-auto flex shrink-0 items-center gap-1">{children}</div>}
    </header>
  );
}

/** Search field that replaces the top app bar title. */
export function M3SearchBar({
  value,
  onChange,
  onSubmit,
  onBack,
  placeholder,
  autoFocus = true,
}: {
  value: string;
  onChange: (v: string) => void;
  onSubmit?: (v: string) => void;
  onBack: () => void;
  placeholder: string;
  autoFocus?: boolean;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useHeaderBack(ref, onBack);
  return (
    <form
      role="search"
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || e.nativeEvent.isComposing) return;
        e.preventDefault();
        e.stopPropagation();
        onBack();
      }}
      className="flex h-16 shrink-0 items-center gap-1 bg-(--md-surface) px-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit?.(value.trim());
        ref.current?.blur();
      }}
    >
      <M3IconButton icon={ArrowLeft} label="Volver" onClick={onBack} className="text-(--md-on-surface)" />
      <input
        ref={ref}
        autoFocus={autoFocus}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        enterKeyHint="search"
        aria-label={placeholder}
        placeholder={placeholder}
        className="h-12 min-w-0 flex-1 bg-transparent px-1 text-[17px] text-(--md-on-surface) placeholder:text-(--md-on-surface-variant) focus:outline-none"
      />
      {value && (
        <M3IconButton
          icon={X}
          label="Limpiar"
          onClick={() => {
            onChange('');
            ref.current?.focus();
          }}
        />
      )}
    </form>
  );
}

/** Scrollable M3 primary tabs with the 3px indicator used by Aniyomi. Edges fade while more tabs wait there. */
export function M3Tabs<T extends string>({
  tabs,
  value,
  onChange,
  label,
}: {
  tabs: Array<{ value: T; label: string }>;
  value: T;
  onChange: (v: T) => void;
  label: string;
}) {
  const barRef = useRef<HTMLDivElement>(null);
  const [more, setMore] = useState({ left: false, right: false });
  const measure = useCallback(() => {
    const bar = barRef.current;
    if (!bar) return;
    const left = bar.scrollLeft > 4;
    const right = bar.scrollLeft + bar.clientWidth < bar.scrollWidth - 4;
    setMore((m) => (m.left === left && m.right === right ? m : { left, right }));
  }, []);
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    // The labels too: they grow when the web font arrives.
    for (const tab of bar.children) observer.observe(tab);
    return () => observer.disconnect();
  }, [measure, tabs]);
  useEffect(() => {
    const bar = barRef.current;
    const el = bar?.querySelector<HTMLElement>('[aria-selected="true"]');
    // Centre the active tab without scrollIntoView (it would also scroll the page).
    if (bar && el) bar.scrollTo({ left: el.offsetLeft - (bar.clientWidth - el.offsetWidth) / 2, behavior: 'smooth' });
  }, [value]);

  const onKey = (e: ReactKeyboardEvent) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const i = (tabs.findIndex((t) => t.value === value) + step + tabs.length) % tabs.length;
    onChange(tabs[i].value);
    barRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')[i]?.focus();
  };

  return (
    <div className="relative shrink-0 border-b border-(--md-outline-variant) bg-(--md-surface)">
      <div ref={barRef} role="tablist" aria-label={label} onKeyDown={onKey} onScroll={measure} className="k-noscroll relative flex overflow-x-auto">
        {tabs.map((t) => {
          const on = t.value === value;
          return (
            <button
              key={t.value}
              type="button"
              role="tab"
              aria-selected={on}
              tabIndex={on ? 0 : -1}
              onClick={() => onChange(t.value)}
              className={cn(
                'relative h-12 shrink-0 px-4 text-[14px] font-medium whitespace-nowrap transition-colors focus-visible:-outline-offset-2',
                on ? 'text-(--md-primary)' : 'text-(--md-on-surface-variant) hover:bg-(--md-on-surface)/5',
              )}
            >
              {t.label}
              {on && <span className="absolute inset-x-0 bottom-0 h-[3px] rounded-t-full bg-(--md-primary)" />}
            </button>
          );
        })}
      </div>
      <span
        aria-hidden
        className={cn(
          'pointer-events-none absolute inset-y-0 left-0 w-10 bg-gradient-to-r from-(--md-surface) to-transparent transition-opacity duration-200',
          !more.left && 'opacity-0',
        )}
      />
      <span
        aria-hidden
        className={cn(
          'pointer-events-none absolute inset-y-0 right-0 w-10 bg-gradient-to-l from-(--md-surface) to-transparent transition-opacity duration-200',
          !more.right && 'opacity-0',
        )}
      />
    </div>
  );
}

export interface M3MenuItem {
  label: string;
  icon?: LucideIcon;
  onClick: () => void;
}

export function M3Menu({ items }: { items: M3MenuItem[] }) {
  const [open, setOpen] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));
  useBackHandler(open, BACK_PRIORITY.MODAL, () => {
    setOpen(false);
    return true;
  });
  return (
    <div ref={ref} className="relative">
      <M3IconButton icon={EllipsisVertical} label="Más opciones" onClick={() => setOpen((o) => !o)} />
      {open && (
        <div role="menu" className="absolute top-11 right-1 z-30 min-w-56 overflow-hidden rounded-lg bg-(--md-surface-container) py-2 shadow-float">
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                it.onClick();
              }}
              className="flex h-12 w-full items-center gap-3 px-4 text-left text-[14.5px] whitespace-nowrap text-(--md-on-surface) hover:bg-(--md-on-surface)/8"
            >
              {it.icon && <it.icon size={19} className="text-(--md-on-surface-variant)" />}
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function M3Dialog({
  open,
  onClose,
  title,
  icon: Icon,
  children,
  actions,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  icon?: LucideIcon;
  children: ReactNode;
  actions?: ReactNode;
}) {
  const panelRef = useModalLayer(open, onClose);
  useBackHandler(open, BACK_PRIORITY.MODAL, () => {
    onClose();
    return true;
  });
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-center justify-center px-6 pt-[calc(24px+var(--visible-top))] pb-[calc(24px+var(--visible-bottom))]">
      <div className="absolute inset-0 animate-fade-in bg-black/60" onClick={onClose} />
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="relative flex max-h-[min(85vh,100%)] w-full max-w-[480px] animate-fade-up flex-col rounded-[28px] bg-(--md-surface-container) pt-6 text-(--md-on-surface) shadow-float focus:outline-none"
      >
        {Icon && <Icon size={24} className="mx-auto mb-3 shrink-0 text-(--md-primary)" />}
        <h2 className={cn('shrink-0 px-6 text-[22px] leading-snug font-normal tracking-normal', Icon && 'text-center')}>{title}</h2>
        <div className="k-scroll mt-4 min-h-0 overflow-y-auto px-6 text-[14.5px] leading-relaxed text-(--md-on-surface-variant)">{children}</div>
        <div className="flex shrink-0 flex-wrap justify-end gap-x-1 gap-y-1 px-4 pt-4 pb-5">{actions ?? <M3Button onClick={onClose}>Cerrar</M3Button>}</div>
      </div>
    </div>,
    document.body,
  );
}

function M3Input({
  label,
  value,
  onChange,
  placeholder,
  inputMode,
}: {
  label: string;
  value: string;
  onChange: (v: string) => void;
  placeholder?: string;
  inputMode?: 'url' | 'text';
}) {
  return (
    <label className="flex flex-col gap-1.5">
      <span className="text-[12.5px] font-medium text-(--md-on-surface-variant)">{label}</span>
      <input
        value={value}
        inputMode={inputMode}
        autoCapitalize="off"
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="h-12 w-full rounded-lg border border-(--md-outline-variant) bg-transparent px-3.5 text-[15px] text-(--md-on-surface) placeholder:text-(--md-on-surface-variant)/70 focus:border-(--md-primary) focus:outline-none"
      />
    </label>
  );
}

export function SectionHeader({ children, trailing }: { children: ReactNode; trailing?: ReactNode }) {
  return (
    <div className="flex min-h-12 items-center gap-2 px-4">
      <h2 className="flex-1 text-[14px] font-medium tracking-normal text-(--md-on-surface-variant)">{children}</h2>
      {trailing}
    </div>
  );
}

export function ListNote({ children }: { children: ReactNode }) {
  return <p className="px-4 py-3 text-[13.5px] leading-relaxed text-(--md-on-surface-variant)">{children}</p>;
}

/* ═════════════════════ Source glyph & health ═════════════════════ */

/** Re-renders while a pause counts down. The end itself arrives as a new `health`. */
function usePauseClock(until: number | undefined): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!until) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 10_000);
    return () => window.clearInterval(timer);
  }, [until]);
  return now;
}

export function HealthDot({ health, className }: { health?: ExtensionHealth; className?: string }) {
  const now = usePauseClock(health?.cooldownUntil);
  const status = health?.status ?? 'unknown';
  const color = status === 'online' ? 'bg-jade' : status === 'degraded' || status === 'cooldown' ? 'bg-amber' : status === 'offline' ? 'bg-danger' : 'bg-faint/60';
  const label = healthLabel(health, now);
  return <span role="img" title={label} aria-label={label} className={cn('inline-block size-2 rounded-full', color, className)} />;
}

/** What is known of a source. Nothing for the ones that are not in use (no `health`). */
export function HealthPill({ health }: { health?: ExtensionHealth }) {
  const now = usePauseClock(health?.status === 'cooldown' ? health.cooldownUntil : undefined);
  if (!health) return null;
  const label = healthLabel(health, now);
  if (health.status === 'unknown') return <span className="shrink-0 text-[12px] text-(--md-on-surface-variant)/80">{label}</span>;
  return (
    <span
      title={health.message || label}
      className={cn(
        'inline-flex h-[18px] shrink-0 items-center rounded-full px-1.5 text-[11px] font-medium whitespace-nowrap tabular-nums',
        health.status === 'online' && 'bg-jade/14 text-jade',
        (health.status === 'degraded' || health.status === 'cooldown') && 'bg-amber/14 text-amber',
        health.status === 'offline' && 'bg-danger/14 text-danger',
      )}
    >
      {label}
    </span>
  );
}

/** «Reintentar ahora»: lets a single request through the pause. */
export function RetryPausedButton({ source, onRetry, variant = 'tonal' }: { source: Pick<ExtensionMeta, 'id' | 'name'>; onRetry?: () => Promise<unknown>; variant?: 'text' | 'tonal' }) {
  const { extensionHealth, trialHosts, retryPausedSource } = useApp();
  const host = extensionHealth[source.id]?.host;
  return (
    <M3Button variant={variant} icon={RefreshCw} loading={Boolean(host && trialHosts.has(host))} label={`Reintentar ahora en ${source.name}`} onClick={() => void retryPausedSource(source.id, onRetry)}>
      Reintentar ahora
    </M3Button>
  );
}

/**
 * Why a source is paused and what to do meanwhile. Renders nothing when it is not.
 * `onRetry` is the one request sent by «Reintentar ahora», normally what the screen was loading.
 */
export function CooldownCard({ source, onRetry, className }: { source: Pick<ExtensionMeta, 'id' | 'name' | 'baseUrl'>; onRetry?: () => Promise<unknown>; className?: string }) {
  const { extensionHealth, toast } = useApp();
  const health = extensionHealth[source.id];
  const until = health?.status === 'cooldown' ? health.cooldownUntil : undefined;
  const now = usePauseClock(until);
  if (!until) return null;
  const blocked = health?.protectedBySite;
  const Icon = blocked ? Shield : Hourglass;
  return (
    <section aria-label={blocked ? `${source.name}, protegida por su web` : `${source.name} en pausa`} className={cn('flex gap-4 rounded-2xl bg-(--md-surface-container-high) p-4 text-left', className)}>
      <Icon size={24} aria-hidden className="mt-0.5 shrink-0 text-(--md-primary)" />
      <div className="min-w-0 flex-1">
        <p className="text-[16px] leading-6 font-medium text-(--md-on-surface) tabular-nums">{blocked ? 'Protegida por su web' : `En pausa · ${formatPause(until, now)}`}</p>
        <p className="mt-0.5 text-[14px] leading-5 break-words text-(--md-on-surface-variant)">{cooldownExplanation(source.name, health?.cooldownReason, blocked)}</p>
        <div className="mt-3 flex flex-wrap items-center gap-x-1 gap-y-2">
          <RetryPausedButton source={source} onRetry={onRetry} />
          {/^https?:/i.test(source.baseUrl) && (
            <M3Button icon={ExternalLink} onClick={() => void api().openExternalUrl(source.baseUrl).catch((e) => toast(errorMessage(e), 'error'))}>
              Abrir en el navegador
            </M3Button>
          )}
        </div>
      </div>
    </section>
  );
}

/** Two letters that tell sources apart: «MangaKatana» → MK, «MANGA Plus (Español)» → MP, «Mangapill» → MA. */
function glyphLetters(name: string): string {
  const words = name
    .replace(/\([^)]*\)/g, ' ')
    .replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  const letters = words.length > 1 ? words[0][0] + words[1][0] : (words[0] ?? name).slice(0, 2);
  return letters.toUpperCase();
}

function GlyphImage({ src, name, className }: { src: string; name: string; className: string }) {
  const [failed, setFailed] = useState(false);
  const [prevSrc, setPrevSrc] = useState(src);
  if (src !== prevSrc) {
    setPrevSrc(src);
    setFailed(false);
  }
  if (src && !failed) {
    return <img src={src} alt="" loading="eager" decoding="async" onError={() => setFailed(true)} className={cn('shrink-0 object-cover', className)} />;
  }
  const hue = hashHue(name);
  return (
    <span
      aria-hidden
      className={cn('flex shrink-0 items-center justify-center font-semibold', className)}
      style={{ background: `hsl(${hue} 42% 30%)`, color: `hsl(${hue} 80% 88%)` }}
    >
      {glyphLetters(name)}
    </span>
  );
}

export function SourceGlyph({ ext, large }: { ext: Pick<ExtensionMeta, 'id' | 'name' | 'iconUrl'>; active?: boolean; large?: boolean }) {
  const { imageUrl, isDesktop, appInfo } = useApp();
  const proxyReady = !isDesktop || Boolean(appInfo?.proxyBaseUrl);
  const src = ext.iconUrl && proxyReady ? imageUrl(ext.iconUrl, undefined, ext.id) : '';
  return <GlyphImage src={src} name={ext.name} className={large ? 'size-14 rounded-xl text-lg' : 'size-10 rounded-lg text-[13px]'} />;
}

/* ═════════════════════ Repo entry ↔ native engine matching ═════════════════════ */

/** «Aniyomi: Jkanime» → «Jkanime». */
export function repoDisplayName(name: string): string {
  return name.replace(/^\s*(tachiyomi|aniyomi|mihon)\s*:\s*/i, '').trim();
}

/** «MangaDex (Español)», «MANGA Plus by SHUEISHA» → comparable keys. */
function nameKey(name: string): string {
  return repoDisplayName(name)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\([^)]*\)/g, '')
    .replace(/\s+by\s+.*$/i, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');
}

function hostKey(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase();
  } catch {
    return '';
  }
}

/** Sources that run on a server for all its accounts: here they are only switched off. */
const isOnServer = (e: ExtensionMeta) => e.sourceOrigin === 'suwayomi' || e.sourceOrigin === 'aniyomi-bridge';
/** Sources that live outside Kaniyomi's own runtime: on a server or in an Android APK. */
const isExternal = (e: ExtensionMeta) => isOnServer(e) || e.sourceOrigin === 'apk';
const isNativeBuiltIn = (e: ExtensionMeta) => Boolean(e.isBuiltIn) && !isExternal(e);
/** Extensions written in .ts / .js and imported by the user. */
const isImported = (e: ExtensionMeta) => !e.isBuiltIn && !isExternal(e);
export const isEnabled = (e: ExtensionMeta) => e.enabled !== false;
/** Built-ins count as installed while enabled; the rest always do. */
const isInstalled = (e: ExtensionMeta) => isEnabled(e) || !isNativeBuiltIn(e);

type NativeMatcher = (repoExt: ExternalRepoExtension) => ExtensionMeta[];

/** Finds the built-in Kaniyomi engines that cover a Mihon / Aniyomi repo entry (by name or site). */
function nativeMatcher(extensions: ExtensionMeta[]): NativeMatcher {
  const engines = extensions.filter(isNativeBuiltIn).map((ext) => ({ ext, name: nameKey(ext.name), host: hostKey(ext.baseUrl), lang: baseLang(ext.lang) }));
  return (repoExt) => {
    const names = new Set([repoExt.name, ...repoExt.sources.map((s) => s.name)].map(nameKey).filter(Boolean));
    const hosts = new Set(repoExt.sources.map((s) => hostKey(s.baseUrl)).filter(Boolean));
    const langs = new Set([repoExt.lang, ...repoExt.sources.map((s) => s.lang)].map(baseLang));
    return engines
      .filter((e) => e.ext.type === repoExt.type && (langs.has('all') || e.lang === 'all' || langs.has(e.lang)) && (names.has(e.name) || hosts.has(e.host)))
      .map((e) => e.ext);
  };
}

/** Repo entries not covered yet by an enabled native engine, an APK (here or in Anime Bridge) or a Suwayomi source. */
function notInstalled(entries: ExternalRepoExtension[], extensions: ExtensionMeta[], match: NativeMatcher): ExternalRepoExtension[] {
  const suwayomi = new Set(extensions.filter((e) => e.type === 'manga' && e.sourceOrigin === 'suwayomi').map((e) => parseSourceId(e.id).numericId));
  const apks = new Set(extensions.filter((e) => e.sourceOrigin === 'apk' || e.sourceOrigin === 'aniyomi-bridge').map((e) => e.apkPkg));
  return entries.filter((ext) => !apks.has(ext.pkg) && !(ext.type === 'manga' && ext.sources.some((s) => suwayomi.has(String(s.id)))) && !match(ext).some(isEnabled));
}

/** Suwayomi publishes every source under the same numeric id the Mihon index uses. */
const suwayomiIds = (repoExt: ExternalRepoExtension) => new Set(repoExt.sources.map((s) => String(s.id)));
const suwayomiTokenOf = (url: string) => suwayomiTokenFor(url) || customSuwayomiToken(url);

/* ═════════════════════ External repo catalogues ═════════════════════ */

const catalogCache = new Map<string, ExternalRepoExtension[]>();
/** Downloads in progress, shared by the list and the language filter. */
const catalogRequests = new Map<string, Promise<ExternalRepoExtension[]>>();
/** Bumped when repositories are added, removed or re-downloaded. */
const repoVersionStore = createStore(0);

function loadCatalog(repoId: string): Promise<ExternalRepoExtension[]> {
  const cached = catalogCache.get(repoId);
  if (cached) return Promise.resolve(cached);
  const running = catalogRequests.get(repoId);
  if (running) return running;
  const request: Promise<ExternalRepoExtension[]> = api()
    .fetchExternalRepoCatalog(repoId)
    .then((list) => {
      // A reload asked meanwhile owns the cache now.
      if (catalogRequests.get(repoId) === request) catalogCache.set(repoId, list);
      return list;
    })
    .finally(() => {
      if (catalogRequests.get(repoId) === request) catalogRequests.delete(repoId);
    });
  catalogRequests.set(repoId, request);
  return request;
}

/** Everything the enabled repositories list. One that cannot be read is left out. */
export async function loadRepoEntries(type?: MediaType): Promise<ExternalRepoExtension[]> {
  const repos = (await api().listExternalRepos()).filter((r) => r.enabled !== false && (!type || r.type === type));
  return (await Promise.all(repos.map((r) => loadCatalog(r.id).catch(() => [])))).flat();
}

function reloadCatalogs(): void {
  catalogCache.clear();
  catalogRequests.clear();
  repoVersionStore.set(repoVersionStore.get() + 1);
}

/** Downloads the indexes again and returns the newest entry of `pkg`. The lists on screen stay as they are. */
async function freshRepoEntry(pkg: string, type: MediaType): Promise<ExternalRepoExtension | undefined> {
  const repos = (await api().listExternalRepos()).filter((r) => r.enabled !== false && r.type === type);
  const lists = await Promise.all(
    repos.map(async ({ id }) => {
      try {
        const list = await api().fetchExternalRepoCatalog(id);
        catalogCache.set(id, list);
        return list;
      } catch {
        return [];
      }
    }),
  );
  return lists
    .flat()
    .filter((e) => e.pkg === pkg && e.apkUrl)
    .sort((a, b) => b.code - a.code)[0];
}

/**
 * Repositories delete the APK of the old version when they publish a new one, so an index read a while
 * ago may point to a file that is gone (404). In that case it reads the index again and retries once.
 */
async function withFreshApk<I extends { pkg: string; apkUrl: string; iconUrl?: string }, R extends { ok: boolean; error?: string }>(
  input: I,
  type: MediaType,
  install: (input: I) => Promise<R>,
): Promise<R> {
  const result = await install(input);
  // «Cannot download extension APK: … (404 Not Found)» here, «No se pudo descargar el APK (HTTP 404)» in the bridge.
  if (result.ok || !/\bAPK\b.*\b404\b/i.test(result.error ?? '')) return result;
  const fresh = await freshRepoEntry(input.pkg, type).catch(() => undefined);
  if (!fresh || fresh.apkUrl === input.apkUrl) return result;
  const { apkUrl, version, iconUrl } = fresh;
  return install({ ...input, apkUrl, version, iconUrl: iconUrl ?? input.iconUrl });
}

/** Installs an anime APK on the server. Failures, also an APK without sources, come back in `error`. */
export function installOnAnimeBridge({ pkg, apkUrl, name, lang, version, iconUrl }: AnimeBridgeInstallInput): Promise<AnimeBridgeInstallResult> {
  return withFreshApk({ pkg, apkUrl, name, lang, version, iconUrl }, 'anime', async (input) => {
    const fail = (error: string): AnimeBridgeInstallResult => ({ ok: false, pkg, sources: [], error: stripCooldownPrefix(error) });
    try {
      const res = await api().installAnimeBridgeExtension(input);
      if (!res.ok) return fail(res.error || 'Anime Bridge no dio más detalles.');
      return res.sources.length > 0 ? res : fail('El APK no contiene ninguna fuente compatible.');
    } catch (err) {
      return fail(errorMessage(err));
    }
  });
}

/** Name of a Mihon / Aniyomi source id, if an already downloaded index knows it. */
export function knownSourceName(sourceId: string): string | undefined {
  const raw = /(\d{6,})$/.exec(sourceId)?.[1];
  if (!raw) return undefined;
  for (const list of catalogCache.values()) {
    for (const ext of list) {
      const hit = ext.sources.find((s) => s.id === raw);
      if (hit) return hit.name || repoDisplayName(ext.name);
    }
  }
  return undefined;
}

interface CatalogState {
  repos: ExternalRepoConfig[];
  entries: ExternalRepoExtension[];
  loading: boolean;
  errors: Array<{ repo: string; message: string }>;
}

function useRepoCatalogs(mediaType: MediaType): CatalogState {
  const version = useStore(repoVersionStore);
  const [state, setState] = useState<CatalogState>({ repos: [], entries: [], loading: true, errors: [] });

  useEffect(() => {
    let alive = true;
    setState({ repos: [], entries: [], loading: true, errors: [] });
    void (async () => {
      try {
        const repos = (await api().listExternalRepos()).filter((r) => r.type === mediaType && r.enabled !== false);
        const errors: CatalogState['errors'] = [];
        const lists = await Promise.all(
          repos.map(async (repo) => {
            try {
              return await loadCatalog(repo.id);
            } catch (err) {
              errors.push({ repo: repo.name, message: errorMessage(err) });
              return [];
            }
          }),
        );
        // The same package in two repositories: keep the newest build.
        const byPkg = new Map<string, ExternalRepoExtension>();
        for (const ext of lists.flat()) {
          const prev = byPkg.get(ext.pkg);
          if (!prev || ext.code > prev.code) byPkg.set(ext.pkg, ext);
        }
        if (alive) setState({ repos, entries: [...byPkg.values()], loading: false, errors });
      } catch (err) {
        if (alive) setState({ repos: [], entries: [], loading: false, errors: [{ repo: 'Repositorios', message: errorMessage(err) }] });
      }
    })();
    return () => {
      alive = false;
    };
  }, [mediaType, version]);

  return state;
}

/* ═════════════════════ Language filter ═════════════════════ */

/** The one language filter of Explorar: shared by Fuentes and Extensiones, anime and manga. */
export function LanguageFilterSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <M3BottomSheet open={open} onClose={onClose} title="Filtrar idiomas">
      <LanguageFilterList />
    </M3BottomSheet>
  );
}

function LanguageFilterList() {
  const { extensions } = useApp();
  const [prefs, setPrefs] = usePreferences();
  const enabled = useStore(enabledLangsStore);
  const anime = useRepoCatalogs('anime');
  const manga = useRepoCatalogs('manga');
  const loading = anime.loading || manga.loading;

  /** Every known language with what it has to offer: installed plus available. */
  const langs = useMemo(() => {
    const count = new Map(MAIN_LANGS.map((l) => [l, 0]));
    for (const { lang } of [...extensions, ...notInstalled([...anime.entries, ...manga.entries], extensions, nativeMatcher(extensions))]) {
      count.set(langKey(lang), (count.get(langKey(lang)) ?? 0) + 1);
    }
    const rank = (l: string) => (MAIN_LANGS.includes(l) ? MAIN_LANGS.indexOf(l) : MAIN_LANGS.length);
    return [...count].sort(([a], [b]) => rank(a) - rank(b) || langName(a).localeCompare(langName(b), 'es'));
  }, [extensions, anime.entries, manga.entries]);

  return (
    <>
      <div className="sticky top-0 z-10 flex items-center gap-2 bg-md-surface-container-low px-6 pb-3">
        <M3Button variant="tonal" onClick={() => enabledLangsStore.set(MAIN_LANGS)}>
          Predeterminados
        </M3Button>
        {/* Languages still downloading would be left out. */}
        <M3Button variant="tonal" disabled={loading} onClick={() => enabledLangsStore.set([...new Set([...enabled, ...langs.map(([l]) => l)])])}>
          Activar todos
        </M3Button>
        {loading && <LoaderCircle size={18} aria-label="Cargando idiomas" className="mr-2 ml-auto animate-spin text-md-on-surface-variant" />}
      </div>
      {langs.map(([lang, n]) => (
        <M3ListItem
          key={lang}
          title={
            <>
              {langName(lang)} {n > 0 && <span className="text-md-on-surface-variant">({formatCount(n)})</span>}
            </>
          }
          className="px-2"
          checked={enabled.includes(lang)}
          onCheckedChange={(on) => enabledLangsStore.set(on ? [...enabled, lang] : enabled.filter((l) => l !== lang))}
        />
      ))}
      <M3Divider className="my-2" />
      <M3ListItem className="px-2" title="Mostrar contenido +18" checked={!prefs.hideNsfwSources} onCheckedChange={(on) => setPrefs({ hideNsfwSources: !on })} />
    </>
  );
}

/* ═════════════════════ Installer ═════════════════════ */

const MAX_EXTENSION_BYTES = 512 * 1024;

/**
 * How a repo entry gets installed here:
 *  - `native`   a built-in engine already covers the site: no APK, no account.
 *  - `apk`      Android loads the APK itself. With a bridge for its type on, it asks where to install it.
 *  - `suwayomi`, `aniyomi-bridge` the bridge runs it on a server (manga and anime).
 *  - `none`     not on this device: explain the alternatives.
 */
type InstallRoute = 'native' | 'apk' | 'suwayomi' | 'aniyomi-bridge' | 'none';

type InstallPlace = 'phone' | 'server';

type Notice =
  | { kind: 'where'; ext: ExternalRepoExtension }
  | { kind: 'apk'; ext: ExternalRepoExtension; reason?: string }
  | { kind: 'apk-failed'; ext: ExternalRepoExtension; place: InstallPlace; reason: string }
  | { kind: 'uninstall'; ext: ExtensionMeta }
  | { kind: 'uninstall-server'; ext: ExtensionMeta }
  | null;

/** Why this account cannot install on the server, in words, and whether logging in would solve it. */
interface ServerBlock {
  hint: string;
  login: boolean;
}

const bridgeName = (type: MediaType) => (type === 'anime' ? 'Anime Bridge' : 'Suwayomi');

/**
 * Every install / uninstall path. Each one stores the list returned by the backend in the app
 * context before reporting success, so «Instaladas» and «Fuentes» change in the same frame.
 */
export function useExtensionInstaller() {
  const { extensions, setExtensions, settings, openSyncSettings, navigate, toast, isMobile, isDesktop, appInfo } = useApp();
  const { session } = useSocial(); // `serverBlock` follows it
  // `isDesktop` means «inside Tauri», phones included; the user agent answers before `appInfo` does.
  const isAndroid = appInfo?.platform.toLowerCase() === 'android' || (isDesktop && /android/i.test(navigator.userAgent));
  const match = useMemo(() => nativeMatcher(extensions), [extensions]);
  const bridged = (ext: { type: MediaType }) => Boolean(ext.type === 'manga' ? settings?.suwayomiEnabled : settings?.animeBridgeEnabled);
  const serverBlock = (type: MediaType): ServerBlock | null => {
    if (!settings) return null;
    if (type === 'manga') {
      // The bridge of a Kaniyomi server rejects every call without a token; a plain Suwayomi does not need one.
      const needsLogin = isSuwayomiBridgeUrl(settings.suwayomiUrl) && !suwayomiTokenOf(settings.suwayomiUrl);
      return needsLogin ? { hint: 'Inicia sesión en Comunidad para usarlo', login: true } : null;
    }
    const access = animeBridgeAccess(settings.animeBridgeUrl, session);
    if (access === 'ok') return null;
    if (access === 'admin') return { hint: 'Solo administradores pueden instalar en el servidor', login: false };
    return session
      ? { hint: `Tu sesión de Comunidad no es de ${hostOf(settings.animeBridgeUrl)}`, login: false }
      : { hint: 'Inicia sesión en Comunidad para instalar en el servidor', login: true };
  };
  const routeOf = (ext: ExternalRepoExtension): InstallRoute => {
    if (match(ext).length > 0) return 'native';
    if (isAndroid) return 'apk';
    if (!bridged(ext)) return 'none';
    return ext.type === 'manga' ? 'suwayomi' : serverBlock('anime') ? 'none' : 'aniyomi-bridge';
  };
  const hideNsfw = usePreference('hideNsfwSources');
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const [notice, setNotice] = useState<Notice>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const run = useCallback(
    async (key: string, job: () => Promise<void>) => {
      setBusy((b) => new Set(b).add(key));
      try {
        await job();
      } catch (err) {
        toast(errorMessage(err), 'error');
      } finally {
        setBusy((b) => {
          const next = new Set(b);
          next.delete(key);
          return next;
        });
      }
    },
    [toast],
  );

  const reload = async (): Promise<ExtensionMeta[]> => {
    const list = await api().reloadExtensions();
    setExtensions(list);
    return list;
  };

  /**
   * Enables `targets`, publishes the new list and checks that the backend really did it. Always the
   * result of a tap, so this is also where imported code becomes trusted to run inside the app.
   */
  const enable = async (targets: ExtensionMeta[]): Promise<void> => {
    const custom = targets.filter(isImported);
    if (custom.length > 0 && isMobileRuntimeActive()) {
      const { trustCustomExtension } = await import('../../packages/mobile-runtime');
      for (const t of custom) await trustCustomExtension(t.id);
    }
    let list: ExtensionMeta[] = [];
    for (const t of targets) list = await api().toggleExtension(t.id, true);
    setExtensions(list);
    const missing = targets.find((t) => !list.some((e) => e.id === t.id && isEnabled(e)));
    if (missing) throw new Error(`No se pudo activar ${missing.name}. Recarga las extensiones e inténtalo de nuevo.`);
  };

  /** A fresh install must never stay invisible in «Fuentes» because of the language filter. */
  const announce = (installed: ExtensionMeta[], message: string) => {
    const on = enabledLangsStore.get();
    const langs = installed.map((e) => langKey(e.lang));
    if (langs.length > 0 && !langs.some((l) => on.includes(l))) enabledLangsStore.set([...new Set([...on, ...langs])]);
    const filtered = hideNsfw && installed.length > 0 && installed.every((e) => e.nsfw);
    toast(filtered ? `${message}. No se ve en Fuentes mientras ocultes el contenido +18 (⋮ → Filtrar idiomas).` : message, 'success');
  };

  const installNative = (ext: ExtensionMeta) =>
    run(ext.id, async () => {
      await enable([ext]);
      announce([ext], isNativeBuiltIn(ext) ? `${ext.name} instalada en Fuentes nativas` : `${ext.name} activada en Fuentes`);
    });

  const installEngines = async (engines: ExtensionMeta[]) => {
    const preferred = (settings?.preferredLangs ?? []).map((l) => baseLang(String(l)));
    const inMyLangs = engines.filter((e) => preferred.includes(baseLang(e.lang)));
    const targets = inMyLangs.length > 0 ? inMyLangs : engines;
    await enable(targets);
    const names = targets.map((t) => t.name).join(' y ');
    announce(targets, `${names} ${targets.length > 1 ? 'instaladas' : 'instalada'} en Fuentes nativas`);
  };

  /** Android: downloads the APK and loads its sources inside Kaniyomi. */
  const installApk = async (ext: ExternalRepoExtension) => {
    const name = repoDisplayName(ext.name);
    const { apkUrl, pkg, type, lang, version, iconUrl } = ext;
    const res = await withFreshApk({ apkUrl, pkg, name, type, lang, version, iconUrl }, type, (input) =>
      api()
        .installApkExtension(input)
        .catch((err): ApkExtensionInstallResult => ({ ok: false, installed: false, sources: [], error: errorMessage(err) })),
    );
    if (!res.ok || res.sources.length === 0) {
      setNotice({ kind: 'apk-failed', ext, place: 'phone', reason: stripCooldownPrefix(res.error || res.message || 'El APK no contiene ninguna fuente compatible.') });
      return;
    }
    const ids = new Set(res.sources.map((e) => e.id));
    const added = (await reload()).filter((e) => ids.has(e.id));
    // Switched off before an earlier uninstall.
    const disabled = added.filter((e) => !isEnabled(e));
    if (disabled.length > 0) await enable(disabled);
    announce(res.sources, `${name} instalada (${res.sources.length === 1 ? '1 fuente' : `${res.sources.length} fuentes`})`);
  };

  const installOnSuwayomi = async (ext: ExternalRepoExtension) => {
    if (!settings) return;
    const name = repoDisplayName(ext.name);
    const status = await api()
      .testSuwayomiConnection(settings.suwayomiUrl, suwayomiTokenOf(settings.suwayomiUrl))
      .catch((err) => ({ ok: false, error: errorMessage(err) }));
    if (!status.ok) {
      const reason = stripCooldownPrefix(status.error || 'sin respuesta del servidor');
      if (isAndroid) throw new Error(`El puente Suwayomi no responde: ${reason}`);
      setNotice({ kind: 'apk', ext, reason });
      return;
    }
    const before = new Set(extensions.map((e) => e.id));
    const res = await api().installSuwayomiExtension(ext.pkg);
    if (!res.ok) throw new Error(res.error || `Suwayomi no pudo instalar ${name}.`);
    const list = await reload();
    const ids = suwayomiIds(ext);
    const added = list.filter((e) => e.sourceOrigin === 'suwayomi' && (ids.has(parseSourceId(e.id).numericId ?? '') || !before.has(e.id)));
    if (added.length === 0) {
      toast(`Suwayomi instaló ${name}, pero todavía no publica sus fuentes. Recarga en unos segundos.`, 'info');
      return;
    }
    const disabled = added.filter((e) => !isEnabled(e));
    if (disabled.length > 0) await enable(disabled);
    announce(added, `${name} instalada en Fuentes Manga`);
  };

  const installAnimeOnServer = async (ext: ExternalRepoExtension) => {
    const name = repoDisplayName(ext.name);
    const res = await installOnAnimeBridge(ext);
    if (!res.ok) {
      setNotice({ kind: 'apk-failed', ext, place: 'server', reason: res.error ?? '' });
      return;
    }
    const ids = new Set(res.sources.map((e) => e.id));
    const listed = (await reload()).some((e) => ids.has(e.id));
    if (!listed) {
      toast(`Anime Bridge instaló ${name}, pero todavía no publica sus fuentes. Recarga en unos segundos.`, 'info');
      return;
    }
    // Switched off on this device before.
    const disabled = res.sources.filter((e) => !isEnabled(e));
    if (disabled.length > 0) await enable(disabled);
    announce(res.sources, `${name} instalada en Anime Bridge (${res.sources.length === 1 ? '1 fuente' : `${res.sources.length} fuentes`})`);
  };

  const installAt = (ext: ExternalRepoExtension, place: InstallPlace) =>
    run(ext.pkg, () => (place === 'phone' ? installApk(ext) : ext.type === 'manga' ? installOnSuwayomi(ext) : installAnimeOnServer(ext)));

  /** Where else an anime extension that is already installed can go. */
  const otherPlace = (ext: ExtensionMeta): InstallPlace | null => {
    if (ext.type !== 'anime' || !ext.apkPkg) return null;
    const missingFrom = (origin: ExtensionMeta['sourceOrigin']) => !extensions.some((e) => e.sourceOrigin === origin && e.apkPkg === ext.apkPkg);
    if (ext.sourceOrigin === 'aniyomi-bridge') return isAndroid && missingFrom('apk') ? 'phone' : null;
    return ext.sourceOrigin === 'apk' && bridged(ext) && missingFrom('aniyomi-bridge') ? 'server' : null;
  };

  const installRepoEntry = (ext: ExternalRepoExtension) =>
    run(ext.pkg, async () => {
      const route = routeOf(ext);
      if (route === 'native') await installEngines(match(ext));
      else if (route === 'apk' && bridged(ext)) setNotice({ kind: 'where', ext });
      else if (route === 'apk') await installApk(ext);
      else if (route === 'suwayomi') await installOnSuwayomi(ext);
      else if (route === 'aniyomi-bridge') await installAnimeOnServer(ext);
      else setNotice({ kind: 'apk', ext });
    });

  const importFile = (file: File) =>
    run('import', async () => {
      if (file.size > MAX_EXTENSION_BYTES) throw new Error('El archivo supera 512 KB: no parece una extensión de Kaniyomi.');
      const code = await file.text();
      const codeId = /\bid\s*(?::\s*string\s*)?=\s*['"`]([^'"`]+)['"`]/.exec(code)?.[1];
      let fileName = file.name;
      if (!/\.(ts|js)$/i.test(fileName)) {
        // Android's document picker may hand over names without an extension.
        if (!codeId || !/getPopular/.test(code)) throw new Error('Elige un archivo .ts o .js de una extensión de Kaniyomi.');
        fileName = `${codeId}.ts`;
      }
      const before = new Set(extensions.map((e) => e.id));
      const res = await api().installSharedExtension({ fileName, code });
      const list = await reload();
      const wanted = res.extension?.id ?? codeId;
      const ext = list.find((e) => e.id === wanted) ?? list.find((e) => !before.has(e.id) && !isExternal(e));
      if (!ext) {
        throw new Error(`«${fileName}» se guardó, pero no carga: debe exportar por defecto una clase KaniyomiMangaSource o KaniyomiAnimeSource.`);
      }
      if (!isEnabled(ext)) await enable([ext]);
      announce([ext], `${ext.name} instalada en Fuentes ${ext.type === 'anime' ? 'Anime' : 'Manga'}`);
    });

  const disable = (ext: ExtensionMeta) =>
    run(ext.id, async () => {
      setExtensions(await api().toggleExtension(ext.id, false));
      toast(isNativeBuiltIn(ext) ? `${ext.name} desinstalada. La tienes en Disponibles.` : `${ext.name} desactivada`);
    });

  /** Sources that leave together with `ext`: one APK may publish one per language. Its copy in the other place stays. */
  const siblings = (ext: ExtensionMeta) => (ext.apkPkg ? extensions.filter((e) => e.apkPkg === ext.apkPkg && e.sourceOrigin === ext.sourceOrigin) : [ext]);
  const unpin = (gone: ExtensionMeta[]) => pinnedStore.set(pinnedStore.get().filter((id) => !gone.some((e) => e.id === id)));

  const uninstall = (ext: ExtensionMeta) =>
    run(ext.id, async () => {
      const gone = siblings(ext);
      if (ext.sourceOrigin !== 'apk') await api().uninstallExtension(ext.id);
      else if (ext.apkPkg) await api().uninstallApkExtension(ext.apkPkg);
      else throw new Error(`No se sabe de qué APK viene ${ext.name}. Recarga las extensiones e inténtalo de nuevo.`);
      await reload();
      unpin(gone);
      toast(`${ext.name} desinstalada`);
    });

  /** For every account of the server, unlike `disable`. */
  const uninstallFromServer = (ext: ExtensionMeta) =>
    run(ext.id, async () => {
      const gone = siblings(ext);
      if (!ext.apkPkg) throw new Error(`No se sabe de qué APK viene ${ext.name}. Recarga las extensiones e inténtalo de nuevo.`);
      await api().uninstallAnimeBridgeExtension(ext.apkPkg);
      await reload();
      unpin(gone);
      toast(`${ext.name} desinstalada del servidor`);
    });
  const canUninstallFromServer = (ext: ExtensionMeta) => ext.sourceOrigin === 'aniyomi-bridge' && Boolean(ext.apkPkg) && !serverBlock('anime');

  /** APKs and imported files are deleted (confirmed first); the rest are only switched off on this device. */
  const remove = (ext: ExtensionMeta) => {
    if (isNativeBuiltIn(ext) || isOnServer(ext)) void disable(ext);
    else setNotice({ kind: 'uninstall', ext });
  };
  const removeFromServer = (ext: ExtensionMeta) => setNotice({ kind: 'uninstall-server', ext });

  const pickFile = () => fileRef.current?.click();
  const close = () => setNotice(null);

  const ui = (
    <>
      <input
        ref={fileRef}
        type="file"
        hidden
        // Android maps `.ts` to video/mp2t and would grey the file out, so it gets no filter.
        accept={isMobile ? undefined : '.ts,.js'}
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = '';
          if (file) void importFile(file);
        }}
      />
      <M3Dialog
        open={notice?.kind === 'uninstall'}
        onClose={close}
        icon={Trash2}
        title={`¿Desinstalar ${notice?.kind === 'uninstall' ? notice.ext.name : ''}?`}
        actions={
          <>
            <M3Button onClick={close}>Cancelar</M3Button>
            <M3Button
              variant="danger"
              onClick={() => {
                if (notice?.kind === 'uninstall') void uninstall(notice.ext);
                close();
              }}
            >
              Desinstalar
            </M3Button>
          </>
        }
      >
        {notice?.kind === 'uninstall' && siblings(notice.ext).length > 1
          ? `Se quitará la extensión con sus ${siblings(notice.ext).length} fuentes, también las de otros idiomas.`
          : 'Se borrará el archivo de la extensión.'}{' '}
        Tu biblioteca y tu progreso se conservan.
      </M3Dialog>
      <M3Dialog
        open={notice?.kind === 'uninstall-server'}
        onClose={close}
        icon={Trash2}
        title={`¿Desinstalar ${notice?.kind === 'uninstall-server' ? notice.ext.name : ''} del servidor?`}
        actions={
          notice?.kind === 'uninstall-server' && (
            <>
              <M3Button onClick={close}>Cancelar</M3Button>
              <M3Button
                variant="danger"
                onClick={() => {
                  close();
                  void uninstallFromServer(notice.ext);
                }}
              >
                Desinstalar para todos
              </M3Button>
            </>
          )
        }
      >
        {notice?.kind === 'uninstall-server' && (
          <p>
            Se quitará de Anime Bridge para todas las cuentas y dispositivos del servidor
            {siblings(notice.ext).length > 1 && `, con sus ${siblings(notice.ext).length} fuentes`}. Si solo quieres dejar de verla aquí, usa «Desactivar».
            Las bibliotecas y el progreso se conservan.
          </p>
        )}
      </M3Dialog>
      <M3Dialog
        open={notice?.kind === 'apk-failed'}
        onClose={close}
        icon={TriangleAlert}
        title={`No se pudo instalar ${notice?.kind === 'apk-failed' ? repoDisplayName(notice.ext.name) : ''}`}
        actions={
          notice?.kind === 'apk-failed' && (
            <>
              <M3Button onClick={close}>Cerrar</M3Button>
              {notice.place === 'phone' && bridged(notice.ext) && !serverBlock(notice.ext.type) && (
                <M3Button
                  onClick={() => {
                    close();
                    void installAt(notice.ext, 'server');
                  }}
                >
                  {notice.ext.type === 'manga' ? 'Usar Suwayomi' : 'Instalar en Anime Bridge'}
                </M3Button>
              )}
              <M3Button
                variant="tonal"
                onClick={() => {
                  close();
                  void installAt(notice.ext, notice.place);
                }}
              >
                Reintentar
              </M3Button>
            </>
          )
        }
      >
        <p>
          {notice?.kind === 'apk-failed' && notice.place === 'server'
            ? 'Anime Bridge no pudo instalar esta extensión en el servidor.'
            : 'Kaniyomi no pudo descargar o cargar este APK. Comprueba tu conexión; si vuelve a fallar, la extensión no es compatible con esta versión.'}
        </p>
        {notice?.kind === 'apk-failed' && <NoticeReason>{notice.reason}</NoticeReason>}
      </M3Dialog>
      <WhereDialog
        ext={notice?.kind === 'where' ? notice.ext : null}
        block={notice?.kind === 'where' ? serverBlock(notice.ext.type) : null}
        onClose={close}
        onLogin={() => {
          close();
          navigate('social');
        }}
        onPick={(ext, place) => {
          close();
          void installAt(ext, place);
        }}
      />
      <ApkNotice
        notice={notice?.kind === 'apk' ? notice : null}
        block={notice?.kind === 'apk' && bridged(notice.ext) ? serverBlock(notice.ext.type) : null}
        builtIn={extensions.filter((e) => e.type === 'anime' && isNativeBuiltIn(e)).map((e) => e.name)}
        onClose={close}
        onSettings={() => {
          close();
          openSyncSettings();
        }}
        onLogin={() => {
          close();
          navigate('social');
        }}
        onImport={() => {
          close();
          pickFile();
        }}
      />
    </>
  );

  return { busy, routeOf, serverBlock, otherPlace, installNative, installRepoEntry, installAt, pickFile, disable, remove, canUninstallFromServer, removeFromServer, ui };
}

export type ExtensionInstaller = ReturnType<typeof useExtensionInstaller>;

function NoticeReason({ children }: { children: ReactNode }) {
  return <p className="mt-3 rounded-xl bg-(--md-on-surface)/6 px-3.5 py-2.5 text-[13px] break-words">{children}</p>;
}

/** Android with the bridge of its type on: an APK can run on the phone or on the server. */
function WhereDialog({
  ext,
  block,
  onClose,
  onLogin,
  onPick,
}: {
  ext: ExternalRepoExtension | null;
  /** The bridge is on, but it would reject us. */
  block: ServerBlock | null;
  onClose: () => void;
  onLogin: () => void;
  onPick: (ext: ExternalRepoExtension, place: InstallPlace) => void;
}) {
  const type = ext?.type ?? 'manga';
  const options = [
    {
      place: 'phone',
      icon: Smartphone,
      title: 'En este teléfono (APK local)',
      detail: type === 'anime' ? 'Recomendado · No depende del servidor' : 'Funciona offline y sin depender del servidor',
      disabled: false,
    },
    {
      place: 'server',
      icon: Cloud,
      title: `En ${bridgeName(type)} (Móvil + PC)`,
      detail: block?.hint ?? 'Disponible en Móvil + PC para todas las cuentas del servidor',
      disabled: block !== null,
    },
  ] as const;
  return (
    <M3Dialog
      open={ext !== null}
      onClose={onClose}
      title={ext ? `¿Dónde instalar ${repoDisplayName(ext.name)}?` : ''}
      actions={
        <>
          <M3Button onClick={onClose}>Cancelar</M3Button>
          {block?.login && <M3Button onClick={onLogin}>Iniciar sesión</M3Button>}
        </>
      }
    >
      <ul className="flex flex-col gap-2">
        {options.map(({ place, ...option }) => (
          <li key={place}>
            <OptionCard {...option} onClick={() => ext && onPick(ext, place)} />
          </li>
        ))}
      </ul>
    </M3Dialog>
  );
}

function OptionCard({ icon: Icon, title, detail, disabled, loading, onClick }: { icon: LucideIcon; title: string; detail: string; disabled?: boolean; loading?: boolean; onClick: () => void }) {
  const Glyph = loading ? LoaderCircle : Icon;
  return (
    <button
      type="button"
      disabled={disabled || loading}
      onClick={onClick}
      className="group flex min-h-18 w-full items-center gap-4 rounded-2xl border border-(--md-outline-variant) px-4 py-3 text-left transition-colors enabled:hover:bg-(--md-on-surface)/8 enabled:active:bg-(--md-on-surface)/12"
    >
      <Glyph size={24} aria-hidden className={cn('shrink-0 text-(--md-primary) group-disabled:text-(--md-on-surface) group-disabled:opacity-38', loading && 'animate-spin')} />
      {/* The reason stays at full contrast: it is what explains the disabled option. */}
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-[15.5px] text-(--md-on-surface) group-disabled:opacity-38">{title}</span>
        <span className="text-[13px] leading-[18px] text-(--md-on-surface-variant)">{detail}</span>
      </span>
    </button>
  );
}

/** PC only: what to do with an Android APK that cannot be installed here. */
function ApkNotice({
  notice,
  block,
  builtIn,
  onClose,
  onSettings,
  onLogin,
  onImport,
}: {
  notice: { ext: ExternalRepoExtension; reason?: string } | null;
  /** Why the bridge would reject us; null when it is off or it would not. */
  block: ServerBlock | null;
  /** Names of the anime sources that ship with Kaniyomi. */
  builtIn: string[];
  onClose: () => void;
  onSettings: () => void;
  onLogin: () => void;
  onImport: () => void;
}) {
  const manga = notice?.ext.type === 'manga';
  return (
    <M3Dialog
      open={notice !== null}
      onClose={onClose}
      title={notice ? `${repoDisplayName(notice.ext.name)} es un APK de Android` : ''}
      actions={
        <>
          <M3Button onClick={onClose}>Cerrar</M3Button>
          <M3Button icon={FileCode2} onClick={onImport}>
            Importar .ts/.js
          </M3Button>
          {!manga && block?.login ? (
            <M3Button variant="tonal" onClick={onLogin}>
              Iniciar sesión
            </M3Button>
          ) : (
            <M3Button variant="tonal" onClick={onSettings}>
              Ajustes de {manga ? 'Suwayomi' : 'Anime Bridge'}
            </M3Button>
          )}
        </>
      }
    >
      {manga ? (
        <p>
          En Kaniyomi para Android se instala con un toque. En el PC la ejecuta el puente Suwayomi: actívalo en Ajustes → Sincronización e inicia sesión en
          Comunidad si tu servidor lo pide. Las fuentes nativas integradas funcionan sin él.
        </p>
      ) : (
        <>
          <p>
            En Kaniyomi para Android se instala con un toque. En el PC la ejecuta Anime Bridge, en tu servidor:{' '}
            {block
              ? 'un administrador tiene que instalarla allí, y entonces aparecerá aquí sola.'
              : 'actívalo en Ajustes → Sincronización e inicia sesión en Comunidad.'}
          </p>
          {block && <NoticeReason>{block.hint}</NoticeReason>}
          <p className="mt-3">
            Sin él puedes usar las fuentes de anime integradas{builtIn.length > 0 && ` (${builtIn.join(', ')})`} o importar una extensión .ts/.js.
          </p>
        </>
      )}
      {notice?.reason && <NoticeReason>El puente está activado, pero no responde: {notice.reason}</NoticeReason>}
    </M3Dialog>
  );
}

/* ═════════════════════ Extensions list ═════════════════════ */

const PAGE = 50;

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, 'es');

export function ExtensionsPanel({
  mediaType,
  query = '',
  installer,
  onFilter,
  onOpenSource,
  onSourceSettings,
}: {
  mediaType: MediaType;
  installer: ExtensionInstaller;
  /** Opens «Filtrar idiomas». */
  onFilter: () => void;
  /** Filter typed in the host screen's search bar. */
  query?: string;
  onOpenSource: (sourceId: string) => void;
  /** Opens the settings of a `configurable` source. */
  onSourceSettings: (sourceId: string) => void;
}) {
  const { extensions, extensionsLoading, extensionsError, refreshExtensions, extensionHealth, settings, pingingHealth, pingAllExtensions } = useApp();
  const hideNsfw = usePreference('hideNsfwSources');
  const catalog = useRepoCatalogs(mediaType);
  const enabledLangs = useStore(enabledLangsStore);
  const [limit, setLimit] = useState(PAGE);
  const [infoId, setInfoId] = useState<string | null>(null);

  const q = fold(query.trim());
  useEffect(() => setLimit(PAGE), [q, enabledLangs, mediaType]);

  const own = useMemo(
    () =>
      extensions
        .filter((e) => e.type === mediaType && matchesFolded(q, e.name, e.id, e.baseUrl))
        .sort(byName),
    [extensions, mediaType, q],
  );
  const inMyLangs = (e: { lang: string }) => enabledLangs.includes(langKey(e.lang));
  const allInstalled = own.filter(isInstalled);
  const installed = allInstalled.filter(inMyLangs);
  const available = own.filter((e) => !isInstalled(e) && inMyLangs(e));

  const pending = useMemo(() => notInstalled(catalog.entries, extensions, nativeMatcher(extensions)), [catalog.entries, extensions]);
  const found = useMemo(
    () => pending.filter((e) => matchesFolded(q, e.name, e.pkg, ...e.sources.map((s) => s.baseUrl))),
    [pending, q],
  );

  const matching = useMemo(() => {
    const preferred = (settings?.preferredLangs ?? ['es', 'en']).map((l) => baseLang(String(l)));
    const rank = (l: string) => {
      const b = baseLang(l);
      const i = preferred.indexOf(b);
      return i >= 0 ? i : b === 'all' ? preferred.length : preferred.length + 1;
    };
    return found
      .filter((e) => enabledLangs.includes(langKey(e.lang)))
      .sort((a, b) => rank(a.lang) - rank(b.lang) || repoDisplayName(a.name).localeCompare(repoDisplayName(b.name), 'es'));
  }, [found, enabledLangs, settings?.preferredLangs]);
  const repoList = hideNsfw ? matching.filter((e) => !e.nsfw) : matching;
  const hiddenNsfw = matching.length - repoList.length;

  const info = infoId ? extensions.find((e) => e.id === infoId) : undefined;
  // Without its repository there is no APK to install in the other place.
  const infoEntry = info?.apkPkg ? catalog.entries.find((e) => e.pkg === info.apkPkg) : undefined;
  const otherPlace = info && infoEntry ? installer.otherPlace(info) : null;

  return (
    <div className="mx-auto w-full max-w-[920px] pb-10">
      <SectionHeader
        trailing={
          <>
            <M3IconButton icon={Wifi} size={19} label="Probar conexión" spinning={pingingHealth} disabled={pingingHealth} onClick={() => void pingAllExtensions()} />
            <M3IconButton icon={RefreshCw} size={19} label="Recargar extensiones" spinning={extensionsLoading} disabled={extensionsLoading} onClick={() => void refreshExtensions(true)} />
            <M3Button icon={Plus} loading={installer.busy.has('import')} onClick={installer.pickFile} label="Importar una extensión .ts o .js">
              .ts/.js
            </M3Button>
          </>
        }
      >
        Instaladas
      </SectionHeader>

      {extensionsError && extensions.length === 0 ? (
        <div className="px-4">
          <ErrorState compact message={extensionsError} onRetry={() => refreshExtensions(true)} />
        </div>
      ) : extensionsLoading && extensions.length === 0 ? (
        <RowSkeletons />
      ) : installed.length === 0 && allInstalled.length > 0 ? null : installed.length === 0 ? (
        <ListNote>{q ? `Ninguna instalada coincide con «${query.trim()}».` : 'Todavía no tienes ninguna. Instala una fuente nativa de la lista de abajo: funcionan sin cuenta.'}</ListNote>
      ) : (
        <ul>
          {installed.map((ext) => (
            <InstalledRow
              key={ext.id}
              ext={ext}
              health={extensionHealth[ext.id]}
              busy={installer.busy.has(ext.id)}
              installing={installer.busy.has(ext.apkPkg ?? '')}
              onInfo={() => setInfoId(ext.id)}
              onOpen={() => onOpenSource(ext.id)}
              onSettings={() => onSourceSettings(ext.id)}
              onTrust={() => void installer.installNative(ext)}
              onRemove={() => installer.remove(ext)}
            />
          ))}
        </ul>
      )}
      <OtherLangs count={allInstalled.length - installed.length} onClick={onFilter} />

      {available.length > 0 && (
        <>
          <SectionHeader>Disponibles · Nativas de Kaniyomi</SectionHeader>
          <ul>
            {available.map((ext) => (
              <ExtensionRow
                key={ext.id}
                glyph={<SourceGlyph ext={ext} />}
                name={ext.name}
                nsfw={ext.nsfw}
                meta={`${ext.version} · ${langName(ext.lang)}`}
                trailing={
                  <M3Button variant="tonal" label={`Instalar ${ext.name}`} loading={installer.busy.has(ext.id)} onClick={() => void installer.installNative(ext)}>
                    Instalar
                  </M3Button>
                }
              />
            ))}
          </ul>
        </>
      )}

      <SectionHeader trailing={<M3IconButton icon={RefreshCw} size={19} label="Volver a descargar los repositorios" spinning={catalog.loading} disabled={catalog.loading} onClick={reloadCatalogs} />}>
        Disponibles · {catalog.repos.length > 0 ? catalog.repos.map((r) => r.name).join(', ') : 'Repositorios externos'}
      </SectionHeader>
      {catalog.errors.map((e) => (
        <ListNote key={e.repo}>
          No se pudo leer {e.repo}: {e.message}
        </ListNote>
      ))}
      {catalog.loading ? (
        <RowSkeletons />
      ) : repoList.length === 0 ? (
        catalog.errors.length === 0 &&
        (hiddenNsfw === 0 || catalog.repos.length === 0) && (
          <ListNote>
            {catalog.repos.length === 0
              ? `No hay repositorios de ${mediaType}. Añade uno desde ⋮ → Repositorios de extensiones.`
              : q
                ? `Ninguna disponible coincide con «${query.trim()}».`
                : 'No queda ninguna por instalar en tus idiomas.'}
          </ListNote>
        )
      ) : (
        <ul>
          {repoList.slice(0, limit).map((ext) => (
            <RepoRow key={ext.pkg} ext={ext} busy={installer.busy.has(ext.pkg)} route={installer.routeOf(ext)} onInstall={() => void installer.installRepoEntry(ext)} />
          ))}
        </ul>
      )}
      {repoList.length > limit && (
        <div className="flex justify-center py-3">
          <M3Button variant="tonal" onClick={() => setLimit((l) => l + PAGE)}>
            Mostrar más ({formatCount(repoList.length - limit)})
          </M3Button>
        </div>
      )}
      {hiddenNsfw > 0 && <ListNote>{hiddenNsfw === 1 ? '1 extensión +18 oculta' : `${formatCount(hiddenNsfw)} extensiones +18 ocultas`}. Se muestran desde ⋮ → Filtrar idiomas.</ListNote>}
      {/* With hundreds of entries on screen the total would be noise: only when something seems missing. */}
      {!catalog.loading && (q || repoList.length === 0) && <OtherLangs count={found.length - matching.length} onClick={onFilter} />}

      <ExtensionInfoDialog
        ext={info}
        busy={info ? installer.busy.has(info.id) : false}
        onClose={() => setInfoId(null)}
        onOpen={() => {
          if (info) onOpenSource(info.id);
          setInfoId(null);
        }}
        onSettings={() => {
          if (info) onSourceSettings(info.id);
          setInfoId(null);
        }}
        onToggle={(on) => {
          if (info) void (on ? installer.installNative(info) : installer.disable(info));
        }}
        other={
          otherPlace &&
          infoEntry && {
            place: otherPlace,
            block: otherPlace === 'server' ? installer.serverBlock('anime') : null,
            busy: installer.busy.has(infoEntry.pkg),
            onInstall: () => {
              setInfoId(null);
              void installer.installAt(infoEntry, otherPlace);
            },
          }
        }
        onRemoveFromServer={
          info && installer.canUninstallFromServer(info)
            ? () => {
                setInfoId(null);
                installer.removeFromServer(info);
              }
            : undefined
        }
      />
    </div>
  );
}

/** Way out when the language filter is what hides an extension. */
function OtherLangs({ count, onClick }: { count: number; onClick: () => void }) {
  if (count <= 0) return null;
  return (
    <div className="px-1">
      <M3Button icon={Filter} onClick={onClick}>
        {formatCount(count)} más en otros idiomas
      </M3Button>
    </div>
  );
}

function RowSkeletons() {
  return (
    <div aria-busy="true" aria-label="Cargando">
      {Array.from({ length: 5 }).map((_, i) => (
        <div key={i} className="flex h-16 items-center gap-4 px-4">
          <span className="size-10 animate-pulse rounded-lg bg-(--md-on-surface)/8" />
          <span className="flex flex-col gap-2">
            <span className="h-3.5 w-36 animate-pulse rounded bg-(--md-on-surface)/8" />
            <span className="h-3 w-24 animate-pulse rounded bg-(--md-on-surface)/8" />
          </span>
        </div>
      ))}
    </div>
  );
}

/** Where a source that is not native runs. The same one can be installed on the phone and on the server. */
export const externalOrigin = ({ sourceOrigin }: ExtensionMeta): string | undefined =>
  sourceOrigin === 'apk' ? 'APK' : sourceOrigin === 'aniyomi-bridge' ? 'Anime Bridge' : sourceOrigin === 'suwayomi' ? 'Suwayomi' : undefined;

/** Name for screen readers, where two sources with the same name must not sound the same. */
export const spokenName = (ext: ExtensionMeta) => {
  const origin = externalOrigin(ext);
  return origin ? `${ext.name} (${origin})` : ext.name;
};

function Badge({ children }: { children: ReactNode }) {
  return <span className="inline-flex h-[18px] shrink-0 items-center rounded-full border border-(--md-outline-variant) px-1.5 text-[11px] font-medium">{children}</span>;
}

export function OriginBadge({ ext }: { ext: ExtensionMeta }) {
  const origin = externalOrigin(ext);
  return origin ? <Badge>{origin}</Badge> : null;
}

function ExtensionRow({
  glyph,
  name,
  nsfw,
  meta,
  flag,
  badge,
  progress,
  health,
  trailing,
  onClick,
}: {
  glyph: ReactNode;
  name: string;
  nsfw?: boolean;
  meta: string;
  flag?: string;
  /** What the entry needs to work, when it is not a native engine. */
  badge?: string;
  /** Takes the place of `meta` and `badge` while something is under way. */
  progress?: string | null;
  health?: ExtensionHealth;
  trailing: ReactNode;
  onClick?: () => void;
}) {
  const body = (
    <>
      {glyph}
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="flex min-w-0 items-center gap-1.5">
          <span className="truncate text-[15.5px] text-(--md-on-surface)">{name}</span>
          {nsfw && <span className="shrink-0 text-[11px] font-medium text-(--md-error)">+18</span>}
        </span>
        <span className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1 text-[12.5px] text-(--md-on-surface-variant)">
          {progress ? (
            <span role="status" className="max-w-full truncate text-(--md-on-surface) tabular-nums">
              {progress}
            </span>
          ) : (
            <span className="max-w-full truncate">{meta}</span>
          )}
          {badge && !progress && <Badge>{badge}</Badge>}
          {flag && <span className="shrink-0 text-(--md-error)">{flag}</span>}
          <HealthPill health={health} />
        </span>
      </span>
    </>
  );
  const cls = 'flex min-h-16 min-w-0 flex-1 items-center gap-4 py-2 pl-4 text-left';
  return (
    <li className="flex items-center gap-1 pr-2 [contain-intrinsic-size:auto_64px] [content-visibility:auto] hover:bg-(--md-on-surface)/4">
      {onClick ? (
        <button type="button" onClick={onClick} className={cn(cls, 'focus-visible:-outline-offset-2')}>
          {body}
        </button>
      ) : (
        <div className={cls}>{body}</div>
      )}
      {trailing}
    </li>
  );
}

function originLabel(ext: ExtensionMeta): string {
  if (ext.sourceOrigin === 'suwayomi') return 'Instalada (Suwayomi)';
  if (ext.sourceOrigin === 'aniyomi-bridge') return `${ext.version} · Anime Bridge`;
  return isImported(ext) ? `${ext.version} · Importada` : ext.version;
}

function InstalledRow({
  ext,
  health,
  busy,
  installing,
  onInfo,
  onOpen,
  onSettings,
  onTrust,
  onRemove,
}: {
  ext: ExtensionMeta;
  health?: ExtensionHealth;
  busy: boolean;
  /** Being installed in its other place (phone or server). */
  installing: boolean;
  onInfo: () => void;
  onOpen: () => void;
  onSettings: () => void;
  onTrust: () => void;
  onRemove: () => void;
}) {
  const on = isEnabled(ext);
  const server = isOnServer(ext);
  const apk = ext.sourceOrigin === 'apk' || ext.sourceOrigin === 'aniyomi-bridge';
  const stage = useApkInstallStage(ext.apkPkg, installing);
  return (
    <ExtensionRow
      glyph={<SourceGlyph ext={ext} />}
      name={ext.name}
      nsfw={ext.nsfw}
      meta={`${originLabel(ext)} · ${langName(ext.lang)}`}
      badge={ext.sourceOrigin === 'apk' ? 'APK' : ext.sourceOrigin === 'aniyomi-bridge' ? 'Servidor' : undefined}
      progress={installing ? (stage ?? 'Instalando…') : null}
      flag={on ? undefined : 'DESACTIVADA'}
      health={on ? health : undefined}
      onClick={onInfo}
      trailing={
        <>
          {on ? (
            <M3Button label={`Abrir ${ext.name}`} onClick={onOpen}>
              Abrir
            </M3Button>
          ) : apk ? (
            <M3Button label={`Activar ${ext.name}`} loading={busy} onClick={onTrust}>
              Activar
            </M3Button>
          ) : (
            <M3Button icon={ShieldCheck} label={`Confiar en ${ext.name}`} loading={busy} onClick={onTrust}>
              Confiar
            </M3Button>
          )}
          {ext.configurable && <M3IconButton icon={Settings} size={19} label={`Ajustes de ${ext.name}`} onClick={onSettings} />}
          {(on || !server) && (
            <M3IconButton
              icon={server ? Power : Trash2}
              size={19}
              label={server ? `Desactivar ${ext.name}` : `Desinstalar ${ext.name}`}
              spinning={busy && on}
              disabled={busy}
              onClick={onRemove}
            />
          )}
        </>
      }
    />
  );
}

const ROUTE_BADGE: Record<InstallRoute, string | undefined> = { native: undefined, apk: undefined, suwayomi: 'Vía Suwayomi', 'aniyomi-bridge': 'Vía Anime Bridge', none: undefined };

function RepoRow({ ext, busy, route, onInstall }: { ext: ExternalRepoExtension; busy: boolean; route: InstallRoute; onInstall: () => void }) {
  const { imageUrl, toast } = useApp();
  const name = repoDisplayName(ext.name);
  const stage = useApkInstallStage(ext.pkg, busy);
  return (
    <ExtensionRow
      progress={stage ?? (busy && route === 'aniyomi-bridge' ? 'Instalando en Anime Bridge…' : null)}
      glyph={<GlyphImage src={ext.iconUrl ? imageUrl(ext.iconUrl) : ''} name={name} className="size-10 rounded-lg text-[13px]" />}
      name={name}
      nsfw={ext.nsfw}
      meta={`${ext.version} · ${langName(ext.lang)}${route === 'native' ? ' · Motor nativo' : ''}`}
      badge={route === 'none' ? `Requiere ${bridgeName(ext.type)}` : ROUTE_BADGE[route]}
      trailing={
        <>
          {ext.apkUrl && route !== 'native' && route !== 'apk' && (
            <M3IconButton
              icon={ExternalLink}
              size={18}
              label={`Descargar el APK de ${name} en el navegador`}
              onClick={() => api().openExternalUrl(ext.apkUrl).catch((e) => toast(errorMessage(e), 'error'))}
            />
          )}
          {route !== 'none' ? (
            <M3Button variant="tonal" label={`Instalar ${name}`} icon={Download} loading={busy} onClick={onInstall}>
              Instalar
            </M3Button>
          ) : (
            <M3Button icon={Info} label={`Info: cómo usar ${name}`} loading={busy} onClick={onInstall}>
              Info
            </M3Button>
          )}
        </>
      }
    />
  );
}

function ExtensionInfoDialog({
  ext,
  busy,
  onClose,
  onOpen,
  onSettings,
  onToggle,
  other,
  onRemoveFromServer,
}: {
  ext?: ExtensionMeta;
  busy: boolean;
  onClose: () => void;
  onOpen: () => void;
  onSettings: () => void;
  onToggle: (on: boolean) => void;
  /** The place it can also be installed in. */
  other: { place: InstallPlace; block: ServerBlock | null; busy: boolean; onInstall: () => void } | null | undefined;
  /** Only for admins of the server it runs on. */
  onRemoveFromServer?: () => void;
}) {
  const { extensionHealth, inspectExtension, isMobile, toast } = useApp();
  const health = ext && isEnabled(ext) ? extensionHealth[ext.id] : undefined;
  const pausedUntil = health?.status === 'cooldown' ? health.cooldownUntil : undefined;
  const now = usePauseClock(pausedUntil);
  if (!ext) return null;
  const on = isEnabled(ext);
  const rows: Array<[string, string]> = [
    ['Versión', ext.sourceOrigin === 'suwayomi' ? 'Gestionada por Suwayomi' : ext.version],
    ...(ext.sourceOrigin === 'apk' ? [['Instalada en', 'Este teléfono (APK)'] as [string, string]] : []),
    ...(ext.sourceOrigin === 'aniyomi-bridge' ? [['Instalada en', 'Servidor (Anime Bridge)'] as [string, string]] : []),
    ['Idioma', langName(ext.lang)],
    ['Sitio', hostOf(ext.baseUrl) || 'Sin URL'],
    ['Estado', on ? healthLabel(health, now) : 'Desactivada'],
    ...(ext.apkPkg ? [['Paquete', ext.apkPkg] as [string, string]] : []),
    ['ID', ext.id],
  ];
  return (
    <M3Dialog
      open
      onClose={onClose}
      title={ext.name}
      actions={
        <>
          {/* While paused, the card above already has «Abrir en el navegador». */}
          {!pausedUntil && /^https?:/i.test(ext.baseUrl) && (
            <M3Button onClick={() => api().openExternalUrl(ext.baseUrl).catch((e) => toast(errorMessage(e), 'error'))}>Abrir sitio</M3Button>
          )}
          {ext.configurable && <M3Button onClick={onSettings}>Ajustes</M3Button>}
          {!isMobile && !isExternal(ext) && (
            <M3Button
              onClick={() => {
                onClose();
                inspectExtension(ext.id);
              }}
            >
              Ver código
            </M3Button>
          )}
          <M3Button variant="tonal" disabled={!on} onClick={onOpen}>
            Explorar
          </M3Button>
        </>
      }
    >
      {on && <CooldownCard source={ext} className="mb-4 bg-(--md-on-surface)/6" />}
      {ext.description && <p className="mb-4">{ext.description}</p>}
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-5 gap-y-2 text-[13.5px]">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt>{k}</dt>
            <dd className="break-words text-(--md-on-surface)">{v}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-4 flex items-center justify-between gap-4 border-t border-(--md-outline-variant) pt-4 text-(--md-on-surface)">
        Mostrar en Fuentes
        <Switch checked={on} disabled={busy} onChange={onToggle} label={`Mostrar ${ext.name} en Fuentes`} />
      </div>
      {(other || onRemoveFromServer) && (
        <div className="mt-4 flex flex-col gap-2">
          {other && (
            <OptionCard
              icon={other.place === 'phone' ? Smartphone : Cloud}
              title={other.place === 'phone' ? 'Instalar también en este teléfono' : 'Instalar también en Anime Bridge'}
              detail={other.block?.hint ?? (other.place === 'phone' ? 'Como APK local: no depende del servidor' : 'Disponible también en tu PC')}
              disabled={other.block !== null}
              loading={other.busy}
              onClick={other.onInstall}
            />
          )}
          {onRemoveFromServer && <OptionCard icon={Trash2} title="Desinstalar del servidor" detail="La quita para todas las cuentas. Para dejar de verla solo aquí, desactívala" disabled={busy} onClick={onRemoveFromServer} />}
        </div>
      )}
    </M3Dialog>
  );
}

/* ═════════════════════ ⋮ dialogs ═════════════════════ */

export function RepoManagerDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { toast } = useApp();
  const repos = useAsync(() => api().listExternalRepos(), [open], open);
  const [url, setUrl] = useState('');
  const [name, setName] = useState('');
  const [type, setType] = useState<MediaType>('manga');
  const [busy, setBusy] = useState(false);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const valid = /^https?:\/\/\S+$/.test(url.trim());

  const add = async () => {
    setBusy(true);
    try {
      const repo = await api().addExternalRepo({ name: name.trim() || hostOf(url.trim()), url: url.trim(), type });
      repos.setData((l) => [...(l ?? []).filter((r) => r.id !== repo.id), repo]);
      setUrl('');
      setName('');
      reloadCatalogs();
      toast(`Repositorio «${repo.name}» añadido`, 'success');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (repo: ExternalRepoConfig) => {
    setConfirmId(null);
    try {
      await api().removeExternalRepo(repo.id);
      repos.setData((l) => (l ?? []).filter((r) => r.id !== repo.id));
      reloadCatalogs();
      toast(`Repositorio «${repo.name}» quitado`);
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  return (
    <M3Dialog
      open={open}
      onClose={onClose}
      title="Repositorios de extensiones"
      actions={
        <>
          <M3Button onClick={onClose}>Cerrar</M3Button>
          <M3Button variant="tonal" icon={Plus} disabled={!valid} loading={busy} onClick={() => void add()}>
            Añadir
          </M3Button>
        </>
      }
    >
      {repos.error && <p className="mb-3">{repos.error}</p>}
      <ul className="-mx-2 flex flex-col">
        {(repos.data ?? []).map((repo) => (
          <li key={repo.id} className="flex min-h-14 items-center gap-3 px-2 py-1">
            {repo.type === 'manga' ? <BookOpen size={19} className="shrink-0" /> : <Clapperboard size={19} className="shrink-0" />}
            <span className="flex min-w-0 flex-1 flex-col leading-snug">
              <span className="truncate text-(--md-on-surface)">{repo.name}</span>
              <span className="line-clamp-2 text-[12px] break-all">{repo.url}</span>
            </span>
            {confirmId === repo.id ? (
              <M3Button variant="danger" label={`Confirmar: quitar ${repo.name}`} onClick={() => void remove(repo)}>
                ¿Quitar?
              </M3Button>
            ) : (
              <M3IconButton icon={Trash2} size={18} label={`Quitar ${repo.name}`} onClick={() => setConfirmId(repo.id)} />
            )}
          </li>
        ))}
      </ul>
      <div className="mt-4 flex flex-col gap-3 border-t border-(--md-outline-variant) pt-4">
        <M3Input label="URL del índice (index.pb o index.min.json)" value={url} onChange={setUrl} inputMode="url" placeholder="https://…/index.min.json" />
        <M3Input label="Nombre (opcional)" value={name} onChange={setName} placeholder="Mi repositorio" />
        <div className="flex gap-2">
          <M3Chip selected={type === 'manga'} onClick={() => setType('manga')}>
            Manga · Mihon
          </M3Chip>
          <M3Chip selected={type === 'anime'} onClick={() => setType('anime')}>
            Anime · Aniyomi
          </M3Chip>
        </div>
      </div>
    </M3Dialog>
  );
}

export function SuwayomiDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return open ? <SuwayomiDialogBody onClose={onClose} /> : null;
}

function SuwayomiDialogBody({ onClose }: { onClose: () => void }) {
  const { settings, updateSettings, refreshExtensions, navigate, toast } = useApp();
  const { session } = useSocial();
  const [url, setUrl] = useState(settings?.suwayomiUrl || DEFAULT_SUWAYOMI_URL);
  const [busy, setBusy] = useState<'test' | 'save' | null>(null);
  const [result, setResult] = useState<{ ok: boolean; version?: string; sourceCount?: number; error?: string } | null>(null);
  const enabled = settings?.suwayomiEnabled ?? false;
  const needsLogin = isSuwayomiBridgeUrl(url) && !session;

  const test = async () => {
    setBusy('test');
    setResult(null);
    try {
      setResult(await api().testSuwayomiConnection(url.trim(), suwayomiTokenOf(url)));
    } catch (err) {
      setResult({ ok: false, error: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  };

  const save = async (suwayomiEnabled: boolean) => {
    setBusy('save');
    try {
      await updateSettings({ suwayomiEnabled, suwayomiUrl: url.trim(), suwayomiToken: suwayomiTokenOf(url) });
      await refreshExtensions(true);
      toast(suwayomiEnabled ? 'Puente Suwayomi activado' : 'Puente Suwayomi desactivado', 'success');
    } finally {
      setBusy(null);
    }
  };

  return (
    <M3Dialog
      open
      onClose={onClose}
      title="Puente Suwayomi"
      actions={
        <>
          <M3Button onClick={onClose}>Cerrar</M3Button>
          <M3Button loading={busy === 'test'} disabled={busy !== null} onClick={() => void test()}>
            Probar
          </M3Button>
          <M3Button variant="tonal" loading={busy === 'save'} disabled={busy !== null || url.trim() === settings?.suwayomiUrl} onClick={() => void save(enabled)}>
            Guardar
          </M3Button>
        </>
      }
    >
      <p>Suwayomi ejecuta los APK de manga de Mihon en un servidor. Con el puente activo, sus fuentes aparecen en Fuentes Manga junto a las nativas.</p>
      <div className="my-4 flex min-h-12 items-center justify-between gap-4 text-(--md-on-surface)">
        Usar el puente
        <Switch checked={enabled} disabled={busy !== null} onChange={(v) => void save(v)} label="Usar el puente Suwayomi" />
      </div>
      <M3Input label="URL del servidor" value={url} onChange={setUrl} inputMode="url" placeholder={DEFAULT_SUWAYOMI_URL} />
      {needsLogin && (
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <span>Este servidor pide iniciar sesión.</span>
          <M3Button
            icon={Link2}
            onClick={() => {
              onClose();
              navigate('social');
            }}
          >
            Ir a Comunidad
          </M3Button>
        </div>
      )}
      {result && (
        <p role="status" className="mt-4 flex items-start gap-2.5 rounded-xl bg-(--md-on-surface)/6 px-3.5 py-3 text-[13.5px] text-(--md-on-surface)">
          {result.ok ? <Wifi size={17} className="mt-0.5 shrink-0 text-jade" /> : <WifiOff size={17} className="mt-0.5 shrink-0 text-danger" />}
          <span className="min-w-0 break-words">
            {result.ok ? `Conectado a ${result.version ?? 'Suwayomi'} · ${result.sourceCount ?? 0} fuentes` : `Sin conexión: ${stripCooldownPrefix(result.error ?? 'el servidor no responde')}`}
          </span>
        </p>
      )}
    </M3Dialog>
  );
}

/* ═════════════════════ Standalone screen ═════════════════════ */

const EXTENSION_TABS: readonly MediaType[] = ['anime', 'manga'];

export function ExtensionsView({ active, onBack }: { active: boolean; onBack?: () => void }) {
  const { mode, navigate, isMobile, toast, pingingHealth, pingAllExtensions, extensions } = useApp();
  const installer = useExtensionInstaller();
  const [tab, setTab] = useState<MediaType>(mode === 'manga' ? 'manga' : 'anime');
  const panelRef = useRef<HTMLDivElement>(null);
  const swipe = useSwipeTabs({ ref: panelRef, values: EXTENSION_TABS, value: tab, onChange: setTab });
  const [query, setQuery] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'langs' | 'repos' | 'suwayomi' | null>(null);
  const filterActive = useLangFilterActive();
  const [settingsId, setSettingsId] = useState<string | null>(null);
  const settingsSource = settingsId ? extensions.find((e) => e.id === settingsId) : undefined;

  return (
    <div className="relative isolate flex h-full flex-col overflow-x-clip bg-(--md-surface) text-(--md-on-surface)" inert={!active}>
      <div className="flex min-h-0 flex-1 flex-col" inert={Boolean(settingsSource)}>
        {query !== null ? (
          <M3SearchBar value={query} onChange={setQuery} onBack={() => setQuery(null)} placeholder="Buscar extensiones…" />
        ) : (
          <M3TopBar title="Extensiones" onBack={onBack}>
            <M3IconButton icon={Filter} label="Filtrar idiomas" active={filterActive} className={filterActive ? '[&_svg]:fill-current' : undefined} onClick={() => setDialog('langs')} />
            <M3IconButton icon={Search} label="Buscar extensiones" onClick={() => setQuery('')} />
            <M3Menu
              items={[
                { label: 'Filtrar idiomas', onClick: () => setDialog('langs') },
                { label: 'Repositorios de extensiones', onClick: () => setDialog('repos') },
                { label: pingingHealth ? 'Probando conexión…' : 'Probar conexión', onClick: () => void pingAllExtensions() },
                { label: 'Puente Suwayomi', onClick: () => setDialog('suwayomi') },
                { label: 'Importar .ts/.js', onClick: installer.pickFile },
                ...(isMobile ? [] : [{ label: 'Abrir carpeta de extensiones', onClick: () => void api().openExtensionsFolder().catch((e) => toast(errorMessage(e), 'error')) }]),
              ]}
            />
          </M3TopBar>
        )}
        <M3Tabs<MediaType>
          label="Tipo de extensión"
          value={tab}
          onChange={setTab}
          tabs={[
            { value: 'anime', label: 'Extensiones Anime' },
            { value: 'manga', label: 'Extensiones Manga' },
          ]}
        />
        <div key={tab} ref={panelRef} {...swipe} className="k-scroll min-h-0 flex-1 overflow-y-auto">
          <ExtensionsPanel
            mediaType={tab}
            query={query ?? ''}
            installer={installer}
            onFilter={() => setDialog('langs')}
            onOpenSource={(id) => {
              openSourceInBrowse(id);
              navigate('browse');
            }}
            onSourceSettings={setSettingsId}
          />
        </div>
      </div>
      {settingsSource && <SourceSettingsScreen key={settingsSource.id} source={settingsSource} onClose={() => setSettingsId(null)} />}
      {installer.ui}
      <LanguageFilterSheet open={dialog === 'langs'} onClose={() => setDialog(null)} />
      <RepoManagerDialog open={dialog === 'repos'} onClose={() => setDialog(null)} />
      <SuwayomiDialog open={dialog === 'suwayomi'} onClose={() => setDialog(null)} />
    </div>
  );
}
