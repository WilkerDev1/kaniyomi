/**
 * Extensiones (Aniyomi «Anime Extensions» / «Manga Extensions»).
 *
 * This file is the leaf of the Browse family: `MigrateView` and `BrowseView` import the Material 3
 * pieces, the source glyph / ping badges and the stores from here (never the other way round).
 *
 * Exports other screens can use:
 *  - `ExtensionsView({ active })`            → standalone screen (`extensions` route).
 *  - `ExtensionsPanel({ mediaType, query })` → the list alone, embedded by BrowseView.
 *  - `RepoManagerDialog`, `SuwayomiDialog`   → dialogs of the `⋮` menu.
 *  - `openSourceInBrowse(sourceId, tab?)`    → asks BrowseView to open a source catalogue. The
 *    caller still has to `navigate('browse')`; it works even if BrowseView was never mounted.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import {
  ArrowLeft,
  BookOpen,
  Clapperboard,
  Download,
  EllipsisVertical,
  ExternalLink,
  FileCode2,
  Info,
  Link2,
  LoaderCircle,
  Plus,
  Power,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  Wifi,
  WifiOff,
  X,
  type LucideIcon,
} from 'lucide-react';
import type { ExtensionHealth, ExtensionMeta, ExternalRepoConfig, ExternalRepoExtension, MediaType } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { DEFAULT_SUWAYOMI_URL, isSuwayomiBridgeUrl, suwayomiTokenFor, useSocial } from '@/lib/socialClient';
import { api, errorMessage, isMobileRuntimeActive } from '@/lib/api';
import { useAsync, useDismiss } from '@/lib/hooks';
import { cn } from '@/lib/cn';
import { formatCount, hashHue, hostOf } from '@/lib/format';
import { usePreference } from '@/lib/preferences';
import { ErrorState, Switch } from '@/components/ui';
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
      if (key) {
        try {
          localStorage.setItem(`kaniyomi:${key}`, JSON.stringify(v));
        } catch {
          /* storage blocked */
        }
      }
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
/** Language codes hidden from «Fuentes» (`baseLang` values). */
export const hiddenLangsStore = createStore<string[]>([], 'browse.hiddenLangs');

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
  if (l === 'en') return 'English';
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
}: {
  icon: LucideIcon | ((p: { size?: number; className?: string }) => ReactNode);
  label: string;
  onClick: () => void;
  active?: boolean;
  disabled?: boolean;
  spinning?: boolean;
  size?: number;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={active}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'inline-flex size-11 shrink-0 items-center justify-center rounded-full transition-colors hover:bg-(--md-on-surface)/8 active:bg-(--md-on-surface)/12 disabled:opacity-40',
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
        'inline-flex h-10 shrink-0 items-center justify-center gap-2 rounded-full text-[14px] font-medium whitespace-nowrap transition-colors disabled:opacity-40',
        variant === 'text' && 'px-3 text-(--md-primary) hover:bg-(--md-primary)/8 active:bg-(--md-primary)/12',
        variant === 'danger' && 'px-3 text-(--md-error) hover:bg-(--md-error)/8',
        variant === 'filled' && 'bg-(--md-primary) px-5 text-(--md-on-primary) hover:opacity-90',
        variant === 'tonal' && 'bg-(--md-primary)/14 px-4 text-(--md-primary) hover:bg-(--md-primary)/20',
        className,
      )}
    >
      {loading ? <LoaderCircle size={16} className="animate-spin" /> : Icon ? <Icon size={16} /> : null}
      {children}
    </button>
  );
}

export function M3Chip({ selected, onClick, children }: { selected: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className={cn(
        'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-medium whitespace-nowrap transition-colors',
        selected
          ? 'border-transparent bg-(--md-primary)/18 text-(--md-primary)'
          : 'border-(--md-outline-variant) text-(--md-on-surface-variant) hover:bg-(--md-on-surface)/8',
      )}
    >
      {children}
    </button>
  );
}

export function M3TopBar({ title, subtitle, onBack, children }: { title: ReactNode; subtitle?: ReactNode; onBack?: () => void; children?: ReactNode }) {
  return (
    <header className={cn('flex h-16 shrink-0 items-center gap-1 bg-(--md-surface) pr-1.5', onBack ? 'pl-1.5' : 'pl-4')}>
      {onBack && <M3IconButton icon={ArrowLeft} label="Volver" onClick={onBack} className="text-(--md-on-surface)" />}
      <div className="flex min-w-0 flex-1 flex-col">
        <h1 className="truncate text-[21px] leading-tight font-normal tracking-normal text-(--md-on-surface)">{title}</h1>
        {subtitle && <span className="truncate text-[12.5px] text-(--md-on-surface-variant)">{subtitle}</span>}
      </div>
      {children}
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
  return (
    <form
      role="search"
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
        className="h-11 min-w-0 flex-1 bg-transparent px-1 text-[17px] text-(--md-on-surface) placeholder:text-(--md-on-surface-variant) focus:outline-none"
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
                on ? 'text-(--md-primary)' : 'text-(--md-on-surface) hover:bg-(--md-on-surface)/5',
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
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-center justify-center p-6">
      <div className="absolute inset-0 animate-fade-in bg-black/60" onClick={onClose} />
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="relative flex max-h-[85vh] w-full max-w-[480px] animate-fade-up flex-col rounded-[28px] bg-(--md-surface-container) pt-6 text-(--md-on-surface) shadow-float focus:outline-none"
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

/* ═════════════════════ Source glyph & live ping ═════════════════════ */

export function HealthDot({ health, className }: { health?: ExtensionHealth; className?: string }) {
  const status = health?.status ?? 'unknown';
  const color = status === 'online' ? 'bg-jade' : status === 'degraded' ? 'bg-amber' : status === 'offline' ? 'bg-danger' : 'bg-faint/60';
  const label = health?.message ?? 'Comprobando estado…';
  return <span title={label} aria-label={label} className={cn('inline-block size-2 rounded-full', color, className)} />;
}

/** Live latency: green < 600 ms, amber from there on (or when the site restricts us), red offline. */
export function HealthPill({ health }: { health?: ExtensionHealth }) {
  if (!health || health.status === 'unknown') return null;
  const tone = health.status === 'offline' ? 'danger' : health.status === 'degraded' || health.latencyMs >= 600 ? 'amber' : 'jade';
  return (
    <span
      title={health.message}
      className={cn(
        'inline-flex h-[18px] shrink-0 items-center rounded-full px-1.5 text-[11px] font-medium tabular-nums',
        tone === 'jade' && 'bg-jade/14 text-jade',
        tone === 'amber' && 'bg-amber/14 text-amber',
        tone === 'danger' && 'bg-danger/14 text-danger',
      )}
    >
      {health.status === 'offline' ? 'offline' : `${Math.round(health.latencyMs)} ms`}
    </span>
  );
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
      {name.replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2).toUpperCase()}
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

const isNativeBuiltIn = (e: ExtensionMeta) => Boolean(e.isBuiltIn) && e.sourceOrigin !== 'suwayomi';
export const isEnabled = (e: ExtensionMeta) => e.enabled !== false;
/** Built-ins count as installed while enabled; Suwayomi and user extensions always do. */
const isInstalled = (e: ExtensionMeta) => isEnabled(e) || !isNativeBuiltIn(e);

/** Built-in Kaniyomi engines that cover a Mihon / Aniyomi repo entry (by name or site). */
export function matchNativeEngines(repoExt: ExternalRepoExtension, extensions: ExtensionMeta[]): ExtensionMeta[] {
  const names = new Set([repoExt.name, ...repoExt.sources.map((s) => s.name)].map(nameKey).filter(Boolean));
  const hosts = new Set(repoExt.sources.map((s) => hostKey(s.baseUrl)).filter(Boolean));
  const langs = new Set([repoExt.lang, ...repoExt.sources.map((s) => s.lang)].map(baseLang));
  return extensions.filter(
    (e) =>
      isNativeBuiltIn(e) &&
      e.type === repoExt.type &&
      (langs.has('all') || baseLang(e.lang) === 'all' || langs.has(baseLang(e.lang))) &&
      (names.has(nameKey(e.name)) || hosts.has(hostKey(e.baseUrl))),
  );
}

/** Suwayomi publishes every source under the same numeric id the Mihon index uses. */
const suwayomiIds = (repoExt: ExternalRepoExtension) => new Set(repoExt.sources.map((s) => `suwayomi:${s.id}`));

/* ═════════════════════ External repo catalogues ═════════════════════ */

const catalogCache = new Map<string, ExternalRepoExtension[]>();
/** Bumped when repositories are added, removed or re-downloaded. */
const repoVersionStore = createStore(0);

function reloadCatalogs(): void {
  catalogCache.clear();
  repoVersionStore.set(repoVersionStore.get() + 1);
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
              const cached = catalogCache.get(repo.id);
              if (cached) return cached;
              const list = await api().fetchExternalRepoCatalog(repo.id);
              catalogCache.set(repo.id, list);
              return list;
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

/* ═════════════════════ Installer ═════════════════════ */

const MAX_EXTENSION_BYTES = 512 * 1024;

type Notice =
  | { kind: 'apk'; ext: ExternalRepoExtension; reason?: string }
  | { kind: 'uninstall'; ext: ExtensionMeta }
  | null;

/**
 * Every install / uninstall path. Each one stores the list returned by the backend in the app
 * context before reporting success, so «Instaladas» and «Fuentes» change in the same frame.
 */
function useExtensionInstaller() {
  const { extensions, setExtensions, settings, pingAllExtensions, openSettings, toast, isMobile } = useApp();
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
    const custom = targets.filter((t) => !t.isBuiltIn && t.sourceOrigin !== 'suwayomi');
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

  /** A fresh install must never stay invisible in «Fuentes» because of a language filter. */
  const announce = (installed: ExtensionMeta[], message: string) => {
    const hidden = hiddenLangsStore.get();
    if (installed.length > 0 && installed.every((e) => hidden.includes(baseLang(e.lang)))) {
      const langs = new Set(installed.map((e) => baseLang(e.lang)));
      hiddenLangsStore.set(hidden.filter((l) => !langs.has(l)));
    }
    const filtered = hideNsfw && installed.length > 0 && installed.every((e) => e.nsfw);
    toast(filtered ? `${message}. No se ve en Fuentes mientras ocultes las +18 (filtro de Explorar).` : message, 'success');
    void pingAllExtensions();
  };

  const installNative = (ext: ExtensionMeta) =>
    run(ext.id, async () => {
      await enable([ext]);
      announce([ext], isNativeBuiltIn(ext) ? `${ext.name} instalada en Fuentes nativas` : `${ext.name} activada en Fuentes`);
    });

  const installRepoEntry = (ext: ExternalRepoExtension) =>
    run(ext.pkg, async () => {
      const name = repoDisplayName(ext.name);

      // a) A built-in engine already covers this site: no APK, no account.
      const engines = matchNativeEngines(ext, extensions);
      if (engines.length > 0) {
        const preferred = (settings?.preferredLangs ?? []).map((l) => baseLang(String(l)));
        const inMyLangs = engines.filter((e) => preferred.includes(baseLang(e.lang)));
        const targets = inMyLangs.length > 0 ? inMyLangs : engines;
        await enable(targets);
        const names = targets.map((t) => t.name).join(' y ');
        announce(targets, `${names} ${targets.length > 1 ? 'instaladas' : 'instalada'} en Fuentes nativas`);
        return;
      }

      // c) Suwayomi only runs manga extensions, and only when the bridge answers.
      if (ext.type !== 'manga' || !settings?.suwayomiEnabled) {
        setNotice({ kind: 'apk', ext });
        return;
      }
      const status = await api()
        .testSuwayomiConnection(settings.suwayomiUrl, suwayomiTokenFor(settings.suwayomiUrl))
        .catch((err) => ({ ok: false, error: errorMessage(err) }));
      if (!status.ok) {
        setNotice({ kind: 'apk', ext, reason: status.error || 'sin respuesta del servidor' });
        return;
      }

      // b) Install on the connected Suwayomi.
      const before = new Set(extensions.map((e) => e.id));
      const res = await api().installSuwayomiExtension(ext.pkg);
      if (!res.ok) throw new Error(res.error || `Suwayomi no pudo instalar ${name}.`);
      const list = await reload();
      const ids = suwayomiIds(ext);
      const added = list.filter((e) => e.sourceOrigin === 'suwayomi' && (ids.has(e.id) || !before.has(e.id)));
      if (added.length === 0) {
        toast(`Suwayomi instaló ${name}, pero todavía no publica sus fuentes. Recarga en unos segundos.`, 'info');
        return;
      }
      const disabled = added.filter((e) => !isEnabled(e));
      if (disabled.length > 0) await enable(disabled);
      announce(added, `${name} instalada en Fuentes Manga`);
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
      const ext = list.find((e) => e.id === wanted) ?? list.find((e) => !before.has(e.id) && e.sourceOrigin !== 'suwayomi');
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

  const uninstallCustom = (ext: ExtensionMeta) =>
    run(ext.id, async () => {
      await api().uninstallExtension(ext.id);
      await reload();
      pinnedStore.set(pinnedStore.get().filter((id) => id !== ext.id));
      toast(`${ext.name} desinstalada`);
    });

  /** User extensions are deleted from disk (confirmed first); the rest are only switched off. */
  const remove = (ext: ExtensionMeta) => {
    if (isNativeBuiltIn(ext) || ext.sourceOrigin === 'suwayomi') void disable(ext);
    else setNotice({ kind: 'uninstall', ext });
  };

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
                if (notice?.kind === 'uninstall') void uninstallCustom(notice.ext);
                close();
              }}
            >
              Desinstalar
            </M3Button>
          </>
        }
      >
        Se borrará el archivo de la extensión. Tu biblioteca y tu progreso se conservan.
      </M3Dialog>
      <ApkNotice
        notice={notice?.kind === 'apk' ? notice : null}
        onClose={close}
        onSettings={() => {
          close();
          openSettings('browse');
        }}
        onImport={() => {
          close();
          pickFile();
        }}
      />
    </>
  );

  return { busy, installNative, installRepoEntry, pickFile, disable, remove, ui };
}

function ApkNotice({
  notice,
  onClose,
  onSettings,
  onImport,
}: {
  notice: { ext: ExternalRepoExtension; reason?: string } | null;
  onClose: () => void;
  onSettings: () => void;
  onImport: () => void;
}) {
  const manga = notice?.ext.type === 'manga';
  return (
    <M3Dialog
      open={notice !== null}
      onClose={onClose}
      title={notice ? `${repoDisplayName(notice.ext.name)} es un APK` : ''}
      actions={
        <>
          <M3Button onClick={onClose}>Cerrar</M3Button>
          <M3Button icon={FileCode2} onClick={onImport}>
            Importar .ts/.js
          </M3Button>
          {manga && (
            <M3Button variant="tonal" onClick={onSettings}>
              Ajustes de Suwayomi
            </M3Button>
          )}
        </>
      }
    >
      {manga ? (
        <p>
          Esta extensión es un APK de Mihon/Aniyomi. Para usarla en Kaniyomi activa el puente Suwayomi en Ajustes → Explorar (iniciando sesión en
          Comunidad), o instala una de las fuentes nativas integradas que funcionan sin cuenta.
        </p>
      ) : (
        <p>
          Esta extensión es un APK de Aniyomi, y el puente Suwayomi solo ejecuta extensiones de manga. Para ver anime en Kaniyomi instala una de las
          fuentes nativas integradas, que funcionan sin cuenta, o importa una extensión .ts/.js.
        </p>
      )}
      {notice?.reason && (
        <p className="mt-3 rounded-xl bg-(--md-on-surface)/6 px-3.5 py-2.5 text-[13px] break-words">
          El puente está activado, pero no responde: {notice.reason}
        </p>
      )}
    </M3Dialog>
  );
}

/* ═════════════════════ Extensions list ═════════════════════ */

type RepoLang = 'any' | 'es' | 'en' | 'all';
const PAGE = 50;

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, 'es');

export function ExtensionsPanel({
  mediaType,
  query = '',
  onOpenSource,
}: {
  mediaType: MediaType;
  /** Filter typed in the host screen's search bar. */
  query?: string;
  onOpenSource: (sourceId: string) => void;
}) {
  const { extensions, extensionsLoading, extensionsError, refreshExtensions, extensionHealth, settings, pingingHealth, pingAllExtensions } = useApp();
  const hideNsfw = usePreference('hideNsfwSources');
  const catalog = useRepoCatalogs(mediaType);
  const installer = useExtensionInstaller();
  const [lang, setLang] = useState<RepoLang>('any');
  const [limit, setLimit] = useState(PAGE);
  const [infoId, setInfoId] = useState<string | null>(null);

  const q = query.trim().toLowerCase();
  useEffect(() => setLimit(PAGE), [q, lang, mediaType]);

  const own = useMemo(
    () =>
      extensions
        .filter((e) => e.type === mediaType && (!q || e.name.toLowerCase().includes(q) || e.id.toLowerCase().includes(q) || e.baseUrl.toLowerCase().includes(q)))
        .sort(byName),
    [extensions, mediaType, q],
  );
  const installed = own.filter(isInstalled);
  const available = own.filter((e) => !isInstalled(e));

  /** Repo entries not covered yet by an enabled native engine or an installed Suwayomi source. */
  const pending = useMemo(() => {
    const suwayomi = new Set(extensions.filter((e) => e.sourceOrigin === 'suwayomi').map((e) => e.id));
    return catalog.entries.filter((ext) => !ext.sources.some((s) => suwayomi.has(`suwayomi:${s.id}`)) && !matchNativeEngines(ext, extensions).some(isEnabled));
  }, [catalog.entries, extensions]);

  const matching = useMemo(() => {
    const preferred = (settings?.preferredLangs ?? ['es', 'en']).map((l) => baseLang(String(l)));
    const rank = (l: string) => {
      const b = baseLang(l);
      const i = preferred.indexOf(b);
      return i >= 0 ? i : b === 'all' ? preferred.length : preferred.length + 1;
    };
    return pending
      .filter((e) => lang === 'any' || baseLang(e.lang) === lang)
      .filter((e) => !q || e.name.toLowerCase().includes(q) || e.pkg.toLowerCase().includes(q) || e.sources.some((s) => s.baseUrl.toLowerCase().includes(q)))
      .sort((a, b) => rank(a.lang) - rank(b.lang) || repoDisplayName(a.name).localeCompare(repoDisplayName(b.name), 'es'));
  }, [pending, lang, q, settings?.preferredLangs]);
  const repoList = hideNsfw ? matching.filter((e) => !e.nsfw) : matching;
  const hiddenNsfw = matching.length - repoList.length;

  const info = infoId ? extensions.find((e) => e.id === infoId) : undefined;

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
      ) : installed.length === 0 ? (
        <ListNote>{q ? `Ninguna instalada coincide con «${query.trim()}».` : 'Todavía no tienes ninguna. Instala una fuente nativa de la lista de abajo: funcionan sin cuenta.'}</ListNote>
      ) : (
        <ul>
          {installed.map((ext) => (
            <InstalledRow
              key={ext.id}
              ext={ext}
              health={extensionHealth[ext.id]}
              busy={installer.busy.has(ext.id)}
              onInfo={() => setInfoId(ext.id)}
              onOpen={() => onOpenSource(ext.id)}
              onTrust={() => void installer.installNative(ext)}
              onRemove={() => installer.remove(ext)}
            />
          ))}
        </ul>
      )}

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
                health={extensionHealth[ext.id]}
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
      <div className="k-noscroll flex gap-2 overflow-x-auto px-4 pb-2">
        {(
          [
            ['any', 'Todos'],
            ['es', 'Español'],
            ['en', 'English'],
            ['all', 'Multi'],
          ] as const
        ).map(([value, label]) => (
          <M3Chip key={value} selected={lang === value} onClick={() => setLang(value)}>
            {label}
          </M3Chip>
        ))}
      </div>
      {catalog.errors.map((e) => (
        <ListNote key={e.repo}>
          No se pudo leer {e.repo}: {e.message}
        </ListNote>
      ))}
      {catalog.loading ? (
        <RowSkeletons />
      ) : repoList.length === 0 ? (
        catalog.errors.length === 0 && (
          <ListNote>
            {catalog.repos.length === 0
              ? `No hay repositorios de ${mediaType}. Añade uno desde ⋮ → Repositorios de extensiones.`
              : 'Ninguna extensión coincide con el filtro.'}
          </ListNote>
        )
      ) : (
        <ul>
          {repoList.slice(0, limit).map((ext) => (
            <RepoRow key={ext.pkg} ext={ext} busy={installer.busy.has(ext.pkg)} native={matchNativeEngines(ext, extensions).length > 0} onInstall={() => void installer.installRepoEntry(ext)} />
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
      {hiddenNsfw > 0 && <ListNote>{hiddenNsfw === 1 ? '1 extensión +18 oculta' : `${formatCount(hiddenNsfw)} extensiones +18 ocultas`}. Se muestran desde el filtro de Fuentes.</ListNote>}

      <ExtensionInfoDialog
        ext={info}
        busy={info ? installer.busy.has(info.id) : false}
        onClose={() => setInfoId(null)}
        onOpen={() => {
          if (info) onOpenSource(info.id);
          setInfoId(null);
        }}
        onToggle={(on) => {
          if (info) void (on ? installer.installNative(info) : installer.disable(info));
        }}
      />
      {installer.ui}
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

function ExtensionRow({
  glyph,
  name,
  nsfw,
  meta,
  flag,
  badge,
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
          <span className="max-w-full truncate">{meta}</span>
          {badge && (
            <span className="inline-flex h-[18px] shrink-0 items-center rounded-full border border-(--md-outline-variant) px-1.5 text-[11px] font-medium">{badge}</span>
          )}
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
  if (ext.sourceOrigin === 'suwayomi') return 'Suwayomi';
  return isNativeBuiltIn(ext) ? ext.version : `${ext.version} · Importada`;
}

function InstalledRow({
  ext,
  health,
  busy,
  onInfo,
  onOpen,
  onTrust,
  onRemove,
}: {
  ext: ExtensionMeta;
  health?: ExtensionHealth;
  busy: boolean;
  onInfo: () => void;
  onOpen: () => void;
  onTrust: () => void;
  onRemove: () => void;
}) {
  const on = isEnabled(ext);
  const suwayomi = ext.sourceOrigin === 'suwayomi';
  return (
    <ExtensionRow
      glyph={<SourceGlyph ext={ext} />}
      name={ext.name}
      nsfw={ext.nsfw}
      meta={`${originLabel(ext)} · ${langName(ext.lang)}`}
      flag={on ? undefined : 'DESACTIVADA'}
      health={on ? health : undefined}
      onClick={onInfo}
      trailing={
        <>
          {on ? (
            <M3Button label={`Abrir ${ext.name}`} onClick={onOpen}>
              Abrir
            </M3Button>
          ) : (
            <M3Button icon={ShieldCheck} label={`Confiar en ${ext.name}`} loading={busy} onClick={onTrust}>
              Confiar
            </M3Button>
          )}
          {(on || !suwayomi) && (
            <M3IconButton
              icon={suwayomi ? Power : Trash2}
              size={19}
              label={suwayomi ? `Desactivar ${ext.name}` : `Desinstalar ${ext.name}`}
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

function RepoRow({ ext, busy, native, onInstall }: { ext: ExternalRepoExtension; busy: boolean; native: boolean; onInstall: () => void }) {
  const { imageUrl, settings, toast } = useApp();
  const name = repoDisplayName(ext.name);
  // Suwayomi only runs manga APKs. Anything else cannot be installed from here: explain it instead.
  const bridged = !native && ext.type === 'manga' && Boolean(settings?.suwayomiEnabled);
  const badge = native ? undefined : bridged ? 'Vía Suwayomi' : ext.type === 'manga' ? 'Requiere Suwayomi' : 'APK no compatible';
  return (
    <ExtensionRow
      glyph={<GlyphImage src={ext.iconUrl ? imageUrl(ext.iconUrl) : ''} name={name} className="size-10 rounded-lg text-[13px]" />}
      name={name}
      nsfw={ext.nsfw}
      meta={`${ext.version} · ${langName(ext.lang)}${native ? ' · Motor nativo' : ''}`}
      badge={badge}
      trailing={
        <>
          {ext.apkUrl && !native && (
            <M3IconButton
              icon={ExternalLink}
              size={18}
              label={`Descargar el APK de ${name} en el navegador`}
              onClick={() => api().openExternalUrl(ext.apkUrl).catch((e) => toast(errorMessage(e), 'error'))}
            />
          )}
          {native || bridged ? (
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
  onToggle,
}: {
  ext?: ExtensionMeta;
  busy: boolean;
  onClose: () => void;
  onOpen: () => void;
  onToggle: (on: boolean) => void;
}) {
  const { extensionHealth, inspectExtension, isMobile, toast } = useApp();
  if (!ext) return null;
  const on = isEnabled(ext);
  const rows: Array<[string, string]> = [
    ['Versión', ext.sourceOrigin === 'suwayomi' ? 'Gestionada por Suwayomi' : ext.version],
    ['Idioma', langName(ext.lang)],
    ['Sitio', hostOf(ext.baseUrl) || 'Sin URL'],
    ['Estado', extensionHealth[ext.id]?.message ?? 'Sin comprobar'],
    ['ID', ext.id],
  ];
  return (
    <M3Dialog
      open
      onClose={onClose}
      title={ext.name}
      actions={
        <>
          {/^https?:/.test(ext.baseUrl) && (
            <M3Button onClick={() => api().openExternalUrl(ext.baseUrl).catch((e) => toast(errorMessage(e), 'error'))}>Abrir sitio</M3Button>
          )}
          {!isMobile && ext.sourceOrigin !== 'suwayomi' && (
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
          <li key={repo.id} className="flex min-h-14 items-center gap-3 px-2">
            {repo.type === 'manga' ? <BookOpen size={19} className="shrink-0" /> : <Clapperboard size={19} className="shrink-0" />}
            <span className="flex min-w-0 flex-1 flex-col leading-snug">
              <span className="truncate text-(--md-on-surface)">{repo.name}</span>
              <span className="truncate text-[12px]">{repo.url}</span>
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
      setResult(await api().testSuwayomiConnection(url.trim(), suwayomiTokenFor(url)));
    } catch (err) {
      setResult({ ok: false, error: errorMessage(err) });
    } finally {
      setBusy(null);
    }
  };

  const save = async (suwayomiEnabled: boolean) => {
    setBusy('save');
    try {
      await updateSettings({ suwayomiEnabled, suwayomiUrl: url.trim() });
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
            {result.ok ? `Conectado a ${result.version ?? 'Suwayomi'} · ${result.sourceCount ?? 0} fuentes` : `Sin conexión: ${result.error ?? 'el servidor no responde'}`}
          </span>
        </p>
      )}
    </M3Dialog>
  );
}

/* ═════════════════════ Standalone screen ═════════════════════ */

export function ExtensionsView({ active }: { active: boolean }) {
  const { mode, navigate, isMobile, toast } = useApp();
  const [tab, setTab] = useState<MediaType>(mode === 'manga' ? 'manga' : 'anime');
  const [query, setQuery] = useState<string | null>(null);
  const [dialog, setDialog] = useState<'repos' | 'suwayomi' | null>(null);

  return (
    <div className="isolate flex h-full flex-col bg-(--md-surface) text-(--md-on-surface)" inert={!active}>
      {query !== null ? (
        <M3SearchBar value={query} onChange={setQuery} onBack={() => setQuery(null)} placeholder="Buscar extensiones…" />
      ) : (
        <M3TopBar title="Extensiones">
          <M3IconButton icon={Search} label="Buscar extensiones" onClick={() => setQuery('')} />
          <M3Menu
            items={[
              { label: 'Repositorios de extensiones', onClick: () => setDialog('repos') },
              { label: 'Puente Suwayomi', onClick: () => setDialog('suwayomi') },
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
      <div key={tab} className="k-scroll min-h-0 flex-1 overflow-y-auto">
        <ExtensionsPanel
          mediaType={tab}
          query={query ?? ''}
          onOpenSource={(id) => {
            openSourceInBrowse(id);
            navigate('browse');
          }}
        />
      </div>
      <RepoManagerDialog open={dialog === 'repos'} onClose={() => setDialog(null)} />
      <SuwayomiDialog open={dialog === 'suwayomi'} onClose={() => setDialog(null)} />
    </div>
  );
}
