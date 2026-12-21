/**
 * Pieces shared by the migration screens (Explorar → Migrar, the search for one title and mass
 * migration).
 */
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type AnimationEvent, type CSSProperties, type MouseEvent, type PointerEvent, type ReactNode, type RefObject } from 'react';
import { CircleAlert, Info, TriangleAlert, type LucideIcon } from 'lucide-react';
import type { ChapterOrEpisode, ExtensionMeta, MediaType } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api } from '@/lib/api';
import { cn } from '@/lib/cn';
import { usePreference } from '@/lib/preferences';
import { listed, missingOf, useBackupSourceNames, type Coverage, type MigrationOutcome, type MigrationSubject } from '@/lib/migration';
import { placeRows, type RowState } from '@/lib/migrationSearch';
import { Cover } from '@/components/Cover';
import { Skeleton } from '@/components/ui';
import { knownSourceName, langName, loadRepoEntries } from '../ExtensionsView';
import { recordItems } from '../UpdatesView';

export interface SourceLabel {
  name: string;
  /** Language label, when known. */
  lang?: string;
  ext?: ExtensionMeta;
  /** No enabled extension here answers for it. */
  missing: boolean;
}

/**
 * Names a source id the way people know it: the installed extension, else the name a restored
 * backup gave it, else the extension catalog (pass `useCatalogNames`), else «Fuente desconocida» — never a bare
 * `backup:1203917935…`.
 */
export function useSourceLabel(catalogVersion = 0): (sourceId: string) => SourceLabel {
  const { extensions } = useApp();
  const backupNames = useBackupSourceNames();
  return useCallback(
    (sourceId: string) => {
      const ext = extensions.find((e) => e.id === sourceId);
      if (ext && ext.enabled !== false) return { name: ext.name, lang: langName(ext.lang), ext, missing: false };
      const name = ext?.name ?? backupNames[sourceId] ?? knownSourceName(sourceId) ?? readableId(sourceId);
      return { name, lang: ext ? langName(ext.lang) : undefined, ext, missing: true };
    },
    // `catalogVersion`: the catalogs `knownSourceName` reads have just loaded.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [extensions, backupNames, catalogVersion],
  );
}

/** Loads the extension catalogs once, so `knownSourceName` can name sources from other devices. */
export function useCatalogNames(type: MediaType, needed: boolean): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!needed) return;
    let live = true;
    loadRepoEntries(type)
      .then(() => live && setVersion((v) => v + 1))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [type, needed]);
  return version;
}

/** «backup:123» → «Fuente desconocida (123…)»; other ids → the id without its prefix. */
function readableId(sourceId: string): string {
  const backup = /^backup:(-?\d+)$/.exec(sourceId);
  if (backup) return `Fuente desconocida (${backup[1].slice(0, 6)}…)`;
  return sourceId.replace(/^(apk|suwayomi|aniyomi|kaniyomi):/, '');
}

/** Cover, title and «Ahora en …» of the title being migrated. */
export function SubjectHeader({ subject, sourceName, children }: { subject: MigrationSubject; sourceName: string; children?: ReactNode }) {
  return (
    <div className="flex items-center gap-4 px-4 py-3">
      <Cover url={subject.thumbnailUrl} headers={subject.headers} sourceId={subject.sourceId} title={subject.title} className="relative h-[72px] w-12 shrink-0 rounded" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="line-clamp-2 text-[15.5px] leading-snug text-(--md-on-surface)">{subject.title}</span>
        <span className="truncate text-[12.5px] text-(--md-on-surface-variant)">Ahora en {sourceName}</span>
        {children}
      </div>
    </div>
  );
}

/** «capítulos» / «episodios». */
export const itemsNoun = (type: MediaType, n = 2) => (type === 'anime' ? (n === 1 ? 'episodio' : 'episodios') : n === 1 ? 'capítulo' : 'capítulos');

/** Nouns for a list that may mix manga and anime: «capítulos o episodios» when it does. */
export const itemsNounOf = (types: readonly MediaType[], n = 2) =>
  types.length > 0 && types.every((t) => t === 'anime') ? itemsNoun('anime', n) : types.some((t) => t === 'anime') ? (n === 1 ? 'capítulo o episodio' : 'capítulos o episodios') : itemsNoun('manga', n);

/** «leído» / «visto», agreeing with `n` («leídos»). */
export const doneWord = (type: MediaType, n = 1) => (type === 'anime' ? (n === 1 ? 'visto' : 'vistos') : n === 1 ? 'leído' : 'leídos');

/** «capítulos con progreso»: read, or started. «Leído hasta el 12» may go with 13 of them. */
export const progressItems = (type: MediaType, n: number) => `${n} ${itemsNoun(type, n)} con progreso`;

/** What a new source lacks of what was read, or null when it has it all. */
export function progressGap(type: MediaType, coverage: Coverage): string | null {
  const missing = missingOf(coverage);
  if (missing <= 0) return null;
  if (coverage.total === 1) return `No tiene tu único ${itemsNoun(type, 1)} con progreso`;
  if (missing === coverage.total) return `No tiene ninguno de tus ${progressItems(type, coverage.total)}`;
  return `Le ${missing === 1 ? 'falta' : 'faltan'} ${missing} de tus ${progressItems(type, coverage.total)}`;
}

/** «A», «B», «C» y 2 más. */
export function namedTitles(titles: readonly string[], shown = 3): string {
  // One over the limit takes the same room as «y 1 más».
  const cut = titles.length > shown + 1 ? shown : titles.length;
  return listed([...titles.slice(0, cut).map((t) => `«${t}»`), ...(titles.length > cut ? [`${titles.length - cut} más`] : [])]);
}

/**
 * Feeds the unread badges of the library with the chapters of titles just migrated. Opening a
 * title does it (its detail screen records the list it reads); a migration that never opens it —
 * mass migration — must do it here, or the badge stays empty until the next library update.
 */
export async function recordMigrated(done: ReadonlyArray<{ outcome: MigrationOutcome; chapters: readonly ChapterOrEpisode[] }>): Promise<void> {
  const useful = done.filter((d) => d.chapters.length > 0);
  if (!useful.length) return;
  const library = await api()
    .getLibrary()
    .catch(() => []);
  const byId = new Map(library.map((e) => [e.mediaId, e]));
  for (const { outcome, chapters } of useful) {
    const entry = byId.get(outcome.target.id);
    if (entry) recordItems(entry, [...chapters]);
  }
}

/** Percent of title similarity, for badges. */
export const percent = (score: number) => `${Math.round(score * 100)} %`;

/* ═════════════════════ Motion ═════════════════════ */

const REDUCED_QUERY = '(prefers-reduced-motion: reduce)';
const subscribeReduced = (cb: () => void) => {
  const mq = window.matchMedia(REDUCED_QUERY);
  mq.addEventListener('change', cb);
  return () => mq.removeEventListener('change', cb);
};

/**
 * The system setting or Ajustes → Apariencia → Reducir animaciones. The CSS already shortens every
 * animation then; this is for what CSS cannot cancel (delays, Web Animations, waits).
 */
export function useReducedMotion(): boolean {
  const pref = usePreference('reducedMotion');
  const system = useSyncExternalStore(subscribeReduced, () => window.matchMedia(REDUCED_QUERY).matches, () => false);
  return pref || system;
}

/** Same as `useReducedMotion`, outside React. */
export function reducedMotionNow(): boolean {
  return document.documentElement.classList.contains('k-reduced-motion') || window.matchMedia(REDUCED_QUERY).matches;
}

/**
 * Plays an entrance once: the class is dropped when it ends, so a screen hidden and shown again
 * (the «Ver» preview) does not replay it. `index` staggers siblings, capped so long lists do not wait.
 */
export function useAppear(
  index = 0,
  animation = 'animate-fade-up',
): { className: string; style?: CSSProperties; onAnimationEnd: (e: AnimationEvent<HTMLElement>) => void } {
  const reduced = useReducedMotion();
  const [done, setDone] = useState(reduced);
  return {
    className: done ? '' : animation,
    style: done || index <= 0 ? undefined : { animationDelay: `${Math.min(index, 8) * 35}ms` },
    onAnimationEnd: (e) => {
      if (e.target === e.currentTarget) setDone(true);
    },
  };
}

/**
 * For a screen that opens over another one: focus goes to its first button («Volver») and, when it
 * closes, back to where it was, so screen readers and keyboards never stay on what it covers.
 */
export function useLayerFocus(ref: RefObject<HTMLElement | null>): void {
  const previous = useRef<HTMLElement | null>(null);
  // Before painting: what is under the layer turns `inert` with it, and then the browser drops its focus.
  useLayoutEffect(() => {
    const layer = ref.current;
    const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // A field with `autoFocus` already has it.
    if (!layer?.contains(active)) {
      previous.current = active;
      layer?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
    }
  }, [ref]);
  // Once closed and painted: only then is what was under it no longer `inert`.
  useEffect(() => {
    const layer = ref.current;
    return () => {
      // Unless it was moved somewhere else meanwhile.
      const now = document.activeElement;
      if (!now || now === document.body || layer?.contains(now)) previous.current?.focus({ preventScroll: true });
    };
  }, [ref]);
}

/** The control under a touch, or the element itself when it is not on one. */
const controlOf = (target: EventTarget) => (target instanceof Element ? (target.closest('button, a, input, label, li') ?? target) : null);

/**
 * Handlers for a screen whose content changes while sources answer. On touch screens the click goes to
 * whatever is under the finger when it is lifted, so a press could land on a card that has just
 * appeared there. A click only goes through on the control where the press started.
 */
export function usePressGuard() {
  const pressed = useRef<Element | null>(null);
  return {
    onPointerDownCapture: (e: PointerEvent) => {
      pressed.current = controlOf(e.target);
    },
    onPointerCancelCapture: () => {
      pressed.current = null;
    },
    onClickCapture: (e: MouseEvent) => {
      const from = pressed.current;
      pressed.current = null;
      // `detail` 0: from the keyboard or a screen reader, without a press.
      if (from && e.detail > 0 && from !== controlOf(e.target)) {
        e.preventDefault();
        e.stopPropagation();
      }
    },
  };
}

/* ═════════════════════ Rows of a search ═════════════════════ */

/** Ids of the rows to show, in order (see `placeRows`). It starts over with a new search. */
export function useStableRows(states: readonly Omit<RowState, 'at'>[], searchKey: string): string[] {
  const [placed, setPlaced] = useState<{ key: string; ids: string[] }>({ key: searchKey, ids: [] });
  const answered = useRef<{ key: string; at: Map<string, number> }>({ key: searchKey, at: new Map() });
  const [, tick] = useState(0);
  const ids = placed.key === searchKey ? placed.ids : [];
  useLayoutEffect(() => {
    if (answered.current.key !== searchKey) answered.current = { key: searchKey, at: new Map() };
    const { at } = answered.current;
    const now = performance.now();
    for (const s of states) {
      if (s.state === 'loading') at.delete(s.id);
      else if (!at.has(s.id)) at.set(s.id, now);
    }
    const next = placeRows(ids, states.map((s) => ({ ...s, at: at.get(s.id) ?? now })), now);
    if (placed.key !== searchKey || next.shown.join('\n') !== ids.join('\n')) setPlaced({ key: searchKey, ids: next.shown });
    if (next.wait === null) return;
    const timer = window.setTimeout(() => tick((n) => n + 1), next.wait);
    return () => window.clearTimeout(timer);
  });
  return ids;
}

/* ═════════════════════ Long lists ═════════════════════ */

type Watch = (el: Element, onChange: (near: boolean, height: number) => void) => () => void;
const NearContext = createContext<Watch | null>(null);

/** How far from the screen a row is already drawn. */
const NEAR_MARGIN = '800px 0px';

/** For long lists: tells each row (`useNear`) whether it is on screen or close to it, inside the scroller `root`. */
export function NearView({ root, children }: { root: RefObject<HTMLElement | null>; children: ReactNode }) {
  const [watch] = useState((): Watch => {
    const listeners = new Map<Element, (near: boolean, height: number) => void>();
    let observer: IntersectionObserver | null = null;
    return (el, onChange) => {
      // Rows subscribe before the effects of this component run: the first one creates it.
      observer ??= new IntersectionObserver(
        (entries) => {
          for (const e of entries) {
            // No size: the whole screen is hidden (a title is being shown over it). Rows stay as they are.
            if (e.boundingClientRect.height > 0) listeners.get(e.target)?.(e.isIntersecting, e.boundingClientRect.height);
          }
        },
        { root: root.current, rootMargin: NEAR_MARGIN },
      );
      listeners.set(el, onChange);
      observer.observe(el);
      return () => {
        listeners.delete(el);
        observer?.unobserve(el);
        if (!listeners.size) {
          observer?.disconnect();
          observer = null;
        }
      };
    };
  });
  return <NearContext.Provider value={watch}>{children}</NearContext.Provider>;
}

/**
 * Whether a row of a `NearView` has to be drawn, and the height to keep while it is not. One that has the
 * focus always is.
 */
export function useNear(ref: RefObject<HTMLElement | null>, initial: boolean): { near: boolean; height: number | undefined } {
  const watch = useContext(NearContext);
  const [state, setState] = useState<{ near: boolean; height: number | undefined }>({ near: initial || !watch, height: undefined });
  useEffect(() => {
    const el = ref.current;
    if (!el || !watch) return;
    return watch(el, (near, height) =>
      setState((s) => (near === s.near || (!near && el.contains(document.activeElement)) ? s : { near, height: near ? undefined : height })),
    );
  }, [ref, watch]);
  return state;
}

/* ═════════════════════ Feedback ═════════════════════ */

const NOTICE: Record<'info' | 'warning' | 'error', { icon: LucideIcon; box: string; icon_: string }> = {
  info: { icon: Info, box: 'bg-(--md-secondary-container) text-(--md-on-secondary-container)', icon_: '' },
  warning: { icon: TriangleAlert, box: 'bg-amber/12 text-(--md-on-surface)', icon_: 'text-amber' },
  error: { icon: CircleAlert, box: 'bg-(--md-error-container) text-(--md-on-error-container)', icon_: '' },
};

/** M3 tonal notice: icon, text and optional actions. */
export function Notice({
  tone = 'info',
  icon,
  title,
  children,
  actions,
  className,
}: {
  tone?: 'info' | 'warning' | 'error';
  icon?: LucideIcon;
  title?: ReactNode;
  children?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  const look = NOTICE[tone];
  const Icon = icon ?? look.icon;
  return (
    <div role={tone === 'error' ? 'alert' : undefined} className={cn('flex gap-3 rounded-2xl px-4 py-3 text-[13.5px] leading-snug', look.box, className)}>
      <Icon size={18} aria-hidden className={cn('mt-px shrink-0', look.icon_)} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 break-words">
        {title && <p className="font-medium">{title}</p>}
        {children && <div className={title ? 'opacity-90' : undefined}>{children}</div>}
        {actions && <div className="-mb-1 -ml-3 flex flex-wrap items-center gap-1 pt-1">{actions}</div>}
      </div>
    </div>
  );
}

/** M3 linear progress indicator: determinate with `value` (0–1), indeterminate without it. */
export function LinearProgress({ value, label, flat, className }: { value?: number; label: string; /** Square ends, for a bar across the screen. */ flat?: boolean; className?: string }) {
  const pct = value === undefined ? undefined : Math.round(Math.max(0, Math.min(1, value)) * 100);
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      className={cn('relative h-1 overflow-hidden bg-(--md-surface-container-highest)', !flat && 'rounded-full', className)}
    >
      {pct === undefined ? (
        <div className="k-skeleton absolute inset-0 rounded-full opacity-80 [background-image:linear-gradient(90deg,transparent,var(--md-primary),transparent)]" />
      ) : (
        <div className={cn('h-full bg-(--md-primary) transition-[width] duration-300 ease-m3-standard', !flat && 'rounded-full')} style={{ width: `${pct}%` }} />
      )}
    </div>
  );
}

/** Placeholder of a row of result covers, exactly the size of the real ones so nothing jumps when they come. */
export function CoverRowSkeleton({ count = 4 }: { count?: number }) {
  return (
    <div aria-hidden className="flex gap-3 overflow-hidden px-4 pb-3">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="flex w-[116px] shrink-0 flex-col gap-1.5">
          <Skeleton className="aspect-[2/3] w-full rounded-lg" />
          <div className="flex h-[35px] flex-col justify-center gap-1.5">
            <Skeleton className="h-3 w-[85%]" />
            <Skeleton className="h-3 w-1/2" />
          </div>
        </div>
      ))}
    </div>
  );
}
