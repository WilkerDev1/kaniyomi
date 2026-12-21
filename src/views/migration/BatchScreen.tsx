/**
 * Mass migration (Mihon «Migrar» with several titles selected).
 *
 *   config → which sources, in which order, what to carry and how to search.
 *   list   → one row per title: the old one, an arrow and what the smart search found. When every
 *            row is done, «Migrar» / «Copiar» apply them one after another. A match that may be another
 *            work, or lacks chapters that were read, waits for «Incluir» and is left out until then.
 *
 * Rendered full-screen by `MigrationHost`, which hides it (keeping it mounted) while a title is
 * previewed with `previewFromMigration`; `active` is then false so Back goes to the preview.
 */
import { Fragment, memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ArrowRight, ArrowRightLeft, Check, CheckCheck, ChevronDown, CircleAlert, ChevronRight, ChevronUp, Copy, EllipsisVertical, GripVertical, Gauge, Hourglass, Languages, ListOrdered, Pin, RotateCcw, Search, SearchX, Settings2, Trash2, TriangleAlert, WifiOff, X, type LucideIcon } from 'lucide-react';
import type { ChapterOrEpisode, ExtensionMeta, MediaItem, MediaType } from '@shared/types';
import { endPauses, useApp } from '@/context/AppContext';
import { api } from '@/lib/api';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { cn } from '@/lib/cn';
import { placeMenu } from '@/lib/menuPlacement';
import { plainSentence, withReason } from '@/lib/plainErrors';
import { usePreference } from '@/lib/preferences';
import {
  CONFIDENT_MATCH,
  SAME_TITLE,
  applyMigration,
  describeOutcome,
  findMatch,
  freshChapters,
  gated,
  hasNewChapters,
  hasWarnings,
  isKept,
  lastReadNumber,
  listed,
  losesMore,
  matchOf,
  matchOfPlan,
  migrationFlagsStore,
  migrationPrefsStore,
  migrationRowStore,
  missingOf,
  orderSources,
  planMigration,
  previewFromMigration,
  sameText,
  titleSimilarity,
  useMigrationStore,
  type MatchResult,
  type MigrationFlags,
  type MigrationMode,
  type MigrationOutcome,
  type MigrationPlan,
  type MigrationSearchPrefs,
  type MigrationSubject,
} from '@/lib/migration';
import {
  IN_LIST,
  announcedQuarter,
  betterMatch,
  canRetry,
  createBatchQueue,
  endSummary,
  endsByItself,
  explained,
  failureOf,
  failureText,
  filterRows,
  groupOf,
  holdOf,
  isInList,
  pendingNotice,
  reviewOf,
  searchAgain,
  tally,
  type BatchQueue,
  type BatchRow as Row,
  type Hold,
  type RowFilter,
  type SearchEnd,
  type SourceFailure,
} from '@/lib/migrationBatch';
import { userLangs } from '@/lib/migrationSearch';
import { startRunLog, type RunLog } from '@/lib/runLog';
import { formatPause, isDeviceOffline, sourceHealth, throughCuts } from '@/lib/sourceHealth';
import { Cover } from '@/components/Cover';
import { M3KaomojiEmpty, M3Snackbar, m3Ripple } from '@/components/m3';
import { Skeleton, Spinner } from '@/components/ui';
import { SwitchRow, SwitchTrack } from '../settings/kit';
import {
  LanguageFilterSheet,
  M3Button,
  M3Chip,
  M3Dialog,
  M3IconButton,
  M3TopBar,
  SectionHeader,
  SourceGlyph,
  enabledLangsStore,
  isEnabled,
  langKey,
  langName,
  pinnedStore,
  useStore,
} from '../ExtensionsView';
import { LinearProgress, Notice, NearView, WAITING, itemsNoun, itemsNounOf, namedTitles, progressGap, recordMigrated, reducedMotionNow, useAppear, useLayerFocus, useNear, useSourceLabel } from './common';
import { MigrationSearchScreen } from './SearchScreen';
import { MigrationSettingsPanel } from './SettingsPanel';

/** Titles searched at the same time. `findMatch` already spaces the requests of each host. */
const CONCURRENT_TITLES = 2;

/** What the list runs with: taken when «Iniciar» is pressed, so later changes do not mix in. */
interface RunSettings {
  /** Selected sources of each type, in priority order. */
  sourcesByType: Map<MediaType, ExtensionMeta[]>;
  extra: string;
  deep: boolean;
  preferMoreChapters: boolean;
  hideUnmatched: boolean;
  onlyWithNewChapters: boolean;
}

export function BatchMigrationScreen({ subjects, onClose, active = true }: { subjects: MigrationSubject[]; onClose: () => void; active?: boolean }) {
  const [settings, setSettings] = useState<RunSettings | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  useLayerFocus(ref);
  return (
    <div ref={ref} data-no-tab-swipe className="absolute inset-0 z-[5] flex flex-col bg-(--md-surface)">
      {settings ? (
        <Stage>
          <BatchList subjects={subjects} settings={settings} active={active} onClose={onClose} />
        </Stage>
      ) : (
        <BatchConfig subjects={subjects} active={active} onClose={onClose} onStart={setSettings} />
      )}
    </div>
  );
}

/** A step of the screen sliding in (config → list). */
function Stage({ children }: { children: ReactNode }) {
  const appear = useAppear(0, 'animate-slide-in-right');
  const ref = useRef<HTMLDivElement>(null);
  // «Buscar», which had the focus, is gone.
  useLayerFocus(ref);
  return (
    <div ref={ref} className={cn('flex min-h-0 flex-1 flex-col', appear.className)} onAnimationEnd={appear.onAnimationEnd}>
      {children}
    </div>
  );
}

/* ═════════════════════ Helpers ═════════════════════ */

/** 12 → «12», 12.5 → «12.5». */
const fmtNumber = (n: number) => String(Math.round(n * 100) / 100);

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

function setPrefs(patch: Partial<MigrationSearchPrefs>) {
  migrationPrefsStore.set({ ...migrationPrefsStore.get(), ...patch });
}

function setFlag(key: keyof MigrationFlags, value: boolean) {
  migrationFlagsStore.set({ ...migrationFlagsStore.get(), [key]: value });
}

const typeNoun = (type: MediaType) => (type === 'anime' ? 'anime' : 'manga');

/* ═════════════════════ Config ═════════════════════ */

function BatchConfig({ subjects, active, onClose, onStart }: { subjects: MigrationSubject[]; active: boolean; onClose: () => void; onStart: (s: RunSettings) => void }) {
  const { extensions, extensionsLoading, settings } = useApp();
  const prefs = useMigrationStore(migrationPrefsStore);
  const flags = useMigrationStore(migrationFlagsStore);
  const pinned = useStore(pinnedStore);
  const langs = useStore(enabledLangsStore);
  const hideNsfw = usePreference('hideNsfwSources');
  const [extra, setExtra] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [langsOpen, setLangsOpen] = useState(false);
  const [editing, setEditing] = useState<MediaType | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);

  useBackHandler(active && !settingsOpen && !editing, BACK_PRIORITY.DETAIL + 6, () => {
    onClose();
    return true;
  });

  const types = useMemo(() => [...new Set(subjects.map((s) => s.type))], [subjects]);

  /** Every candidate of each type, excluded ones included, in the order the user set. */
  const listed = useMemo(() => {
    const map = new Map<MediaType, ExtensionMeta[]>();
    const order = userLangs(settings?.preferredLangs, langs);
    for (const type of types) {
      const candidates = extensions.filter(
        (e) => isEnabled(e) && e.type === type && (langs.includes(langKey(e.lang)) || pinned.includes(e.id)) && !(hideNsfw && e.nsfw),
      );
      map.set(type, orderSources(candidates, { order: prefs.order, excluded: [] }, pinned, order));
    }
    return map;
  }, [types, extensions, langs, pinned, hideNsfw, prefs.order, settings?.preferredLangs]);

  const excluded = useMemo(() => new Set(prefs.excluded), [prefs.excluded]);
  const selectedOf = (type: MediaType) => (listed.get(type) ?? []).filter((s) => !excluded.has(s.id));
  const selectedCount = types.reduce((n, t) => n + selectedOf(t).length, 0);
  const missingType = types.find((t) => selectedOf(t).length === 0);

  const move = (type: MediaType, from: number, to: number) => {
    const ids = (listed.get(type) ?? []).map((s) => s.id);
    if (to < 0 || to >= ids.length || from === to) return;
    const [id] = ids.splice(from, 1);
    ids.splice(to, 0, id);
    setPrefs({ order: [...ids, ...prefs.order.filter((x) => !ids.includes(x))] });
  };

  const toggle = (id: string) => setPrefs({ excluded: excluded.has(id) ? prefs.excluded.filter((x) => x !== id) : [...prefs.excluded, id] });

  const select = (type: MediaType, which: 'all' | 'none' | 'pinned') => {
    const ids = (listed.get(type) ?? []).map((s) => s.id);
    const rest = prefs.excluded.filter((x) => !ids.includes(x));
    const out = which === 'all' ? [] : which === 'none' ? ids : ids.filter((id) => !pinned.includes(id));
    setPrefs({ excluded: [...rest, ...out] });
  };

  const start = () => {
    if (missingType) return;
    const sourcesByType = new Map(types.map((t) => [t, selectedOf(t)] as const));
    onStart({
      sourcesByType,
      extra: extra.trim(),
      deep: prefs.deep,
      preferMoreChapters: prefs.preferMoreChapters,
      hideUnmatched: prefs.hideUnmatched,
      onlyWithNewChapters: prefs.onlyWithNewChapters,
    });
  };

  const allAnime = types.every((t) => t === 'anime');
  const loading = extensionsLoading && extensions.length === 0;

  const anyAnime = types.includes('anime');
  const advanced = [
    extra.trim() && `«${extra.trim()}»`,
    prefs.hideUnmatched && 'Ocultar sin coincidencia',
    prefs.onlyWithNewChapters && 'Solo con capítulos nuevos',
    prefs.deep && 'Búsqueda avanzada',
    prefs.preferMoreChapters && 'Elegir la fuente con más capítulos',
    flags.deleteDownloads && 'Borrar descargas',
  ].filter(Boolean) as string[];

  return (
    <>
      {/* `inert` and not only `aria-modal` on what covers it: Android ignores that and reads this too. */}
      <div className="contents" inert={editing !== null || settingsOpen}>
        <M3TopBar title="Migración masiva" subtitle={plural(subjects.length, 'título', 'títulos')} onBack={onClose}>
          <M3IconButton icon={Settings2} label="Ajustes de migración" onClick={() => setSettingsOpen(true)} />
        </M3TopBar>
        <div className="k-scroll min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex w-full max-w-[920px] flex-col gap-2 pb-6">
            <section aria-labelledby="batch-data">
              <SectionHeader>
                <span id="batch-data">Datos que se llevan</span>
              </SectionHeader>
              <div role="group" aria-labelledby="batch-data" className="flex flex-wrap gap-2 px-4">
                <FilterChip selected={flags.progress} onClick={() => setFlag('progress', !flags.progress)}>
                  Progreso
                </FilterChip>
                <FilterChip selected={flags.bookmarks} onClick={() => setFlag('bookmarks', !flags.bookmarks)}>
                  Marcadores
                </FilterChip>
                <FilterChip selected={flags.category} onClick={() => setFlag('category', !flags.category)}>
                  Categoría
                </FilterChip>
                <FilterChip selected={flags.trackers} onClick={() => setFlag('trackers', !flags.trackers)}>
                  Seguimiento
                </FilterChip>
              </div>
            </section>

            <section aria-labelledby="batch-sources">
              <SectionHeader>
                <span id="batch-sources">Dónde buscar</span>
              </SectionHeader>
              {loading ? (
                <div aria-hidden className="mx-4">
                  <Skeleton className="h-[72px] w-full rounded-3xl" />
                </div>
              ) : (
                <div className="flex flex-col gap-2 px-4">
                  {types.map((type) => {
                    const all = listed.get(type) ?? [];
                    const on = selectedOf(type).length;
                    if (all.length === 0) {
                      return (
                        <Notice
                          key={type}
                          tone="warning"
                          icon={Languages}
                          title={`No hay fuentes de ${typeNoun(type)} en tus idiomas`}
                          actions={<M3Button onClick={() => setLangsOpen(true)}>Elegir idiomas</M3Button>}
                        />
                      );
                    }
                    return (
                      <button
                        key={type}
                        type="button"
                        onPointerDown={m3Ripple}
                        onClick={() => setEditing(type)}
                        className="m3-state-layer m3-press flex min-h-[72px] w-full items-center gap-4 rounded-3xl bg-(--md-surface-container) px-4 py-3 text-left text-(--md-on-surface)"
                      >
                        <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-(--md-secondary-container) text-(--md-on-secondary-container)">
                          <ListOrdered size={20} aria-hidden />
                        </span>
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="text-[16px] leading-6">{types.length > 1 ? `Fuentes de ${typeNoun(type)}` : 'Fuentes y prioridad'}</span>
                          <span className={cn('line-clamp-2 text-[13px]', on ? 'text-(--md-on-surface-variant)' : 'text-(--md-error)')}>
                            {on ? `${on} de ${all.length} · ${prefs.order.length ? 'orden personalizado' : 'orden por defecto'}` : 'Ninguna seleccionada'}
                          </span>
                        </span>
                        <ChevronRight size={20} aria-hidden className="shrink-0 text-(--md-on-surface-variant)" />
                      </button>
                    );
                  })}
                </div>
              )}
            </section>

            <section aria-label="Más opciones" className="mx-4 mt-2 overflow-hidden rounded-3xl bg-(--md-surface-container-low)">
              <button
                type="button"
                aria-expanded={moreOpen}
                aria-controls="batch-more"
                onPointerDown={m3Ripple}
                onClick={() => setMoreOpen((o) => !o)}
                className="m3-state-layer flex min-h-[64px] w-full items-center gap-4 px-4 py-3 text-left text-(--md-on-surface)"
              >
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-[16px] leading-6">Más opciones</span>
                  <span className="line-clamp-2 text-[13px] text-(--md-on-surface-variant)">{advanced.length ? advanced.join(' · ') : 'Búsqueda, filtros y descargas'}</span>
                </span>
                <ChevronDown size={20} aria-hidden className={cn('m3-spring shrink-0 text-(--md-on-surface-variant) transition-[rotate]', moreOpen && 'rotate-180')} />
              </button>
              {/* Hidden, not removed: screen readers on Android can miss what is added later. */}
              <div id="batch-more" hidden={!moreOpen} className={cn('pb-2', moreOpen && 'animate-fade-up')}>
                <div className="px-4 pt-1 pb-2">
                  <label className="flex flex-col gap-1.5">
                    <span className="text-[13px] font-medium text-(--md-on-surface-variant)">Palabras adicionales</span>
                    <input
                      value={extra}
                      onChange={(e) => setExtra(e.target.value)}
                      placeholder="p. ej. manhwa"
                      autoCapitalize="off"
                      spellCheck={false}
                      className="h-12 w-full rounded-xl bg-(--md-surface-container-highest) px-4 text-[15px] text-(--md-on-surface) placeholder:text-(--md-on-surface-variant) focus:outline-2 focus:outline-(--md-primary)"
                    />
                    <span className="text-[12.5px] text-(--md-on-surface-variant)">Se añaden a cada búsqueda, solo esta vez.</span>
                  </label>
                </div>
                <SwitchRow title="Ocultar sin coincidencia" subtitle="Quita los títulos que no se encuentren" checked={prefs.hideUnmatched} onChange={(v) => setPrefs({ hideUnmatched: v })} />
                <SwitchRow
                  title="Solo con capítulos nuevos"
                  subtitle={`Quita los que no tengan nada sin ${allAnime ? 'ver' : anyAnime ? 'leer o ver' : 'leer'}`}
                  checked={prefs.onlyWithNewChapters}
                  onChange={(v) => setPrefs({ onlyWithNewChapters: v })}
                />
                <SwitchRow title="Búsqueda avanzada" subtitle="Prueba también variantes del título" checked={prefs.deep} onChange={(v) => setPrefs({ deep: v })} />
                <SwitchRow
                  title="Elegir la fuente con más capítulos"
                  subtitle="Busca en todas, no solo hasta la primera"
                  checked={prefs.preferMoreChapters}
                  onChange={(v) => setPrefs({ preferMoreChapters: v })}
                />
                {(prefs.deep || prefs.preferMoreChapters) && (
                  <Notice tone="warning" icon={Gauge} className="mx-4 my-2">
                    Más lento y con más peticiones. Úsalo con pocas fuentes.
                  </Notice>
                )}
                <SwitchRow title="Borrar descargas" subtitle="De la fuente anterior, solo al migrar" checked={flags.deleteDownloads} onChange={(v) => setFlag('deleteDownloads', v)} />
              </div>
            </section>
          </div>
        </div>
        <div className="m3-action-bar m3-safe-bottom shrink-0 bg-(--md-surface-container)">
          <div className="mx-auto flex w-full max-w-[920px] items-center gap-3 px-4 py-3">
            <span role="status" className={cn('min-w-0 flex-1 text-[13px]', missingType ? 'text-(--md-error)' : 'text-(--md-on-surface-variant)')}>
              {missingType ? `Elige al menos una fuente de ${typeNoun(missingType)}` : plural(selectedCount, 'fuente', 'fuentes')}
            </span>
            <M3Button variant="filled" icon={Search} disabled={Boolean(missingType) || loading} onClick={start}>
              Buscar
            </M3Button>
          </div>
        </div>
      </div>

      {editing && (
        <SourcesEditor onClose={() => setEditing(null)}>
          <PrioritySection
            title={types.length > 1 ? `Fuentes de ${typeNoun(editing)}` : undefined}
            type={editing}
            sources={listed.get(editing) ?? []}
            excluded={excluded}
            pinned={pinned}
            onMove={(from, to) => move(editing, from, to)}
            onToggle={toggle}
            onSelect={(which) => select(editing, which)}
            onLangs={() => setLangsOpen(true)}
          />
        </SourcesEditor>
      )}
      {settingsOpen && <MigrationSettingsPanel onClose={() => setSettingsOpen(false)} />}
      <LanguageFilterSheet open={langsOpen} onClose={() => setLangsOpen(false)} />
    </>
  );
}

/** «Fuentes y prioridad»: the full list, over the config, with its own way back. */
function SourcesEditor({ onClose, children }: { onClose: () => void; children: ReactNode }) {
  const appear = useAppear(0, 'animate-slide-in-right');
  const ref = useRef<HTMLDivElement>(null);
  useLayerFocus(ref);
  useBackHandler(true, BACK_PRIORITY.DETAIL + 8, () => {
    onClose();
    return true;
  });
  return (
    <div
      ref={ref}
      role="dialog"
      aria-modal="true"
      data-full-screen
      aria-label="Fuentes y prioridad"
      className={cn('absolute inset-0 z-10 flex flex-col bg-(--md-surface)', appear.className)}
      onAnimationEnd={appear.onAnimationEnd}
    >
      <M3TopBar title="Fuentes y prioridad" subtitle="Se busca en este orden" onBack={onClose} />
      <div className="k-scroll m3-safe-bottom min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[920px] pb-6">{children}</div>
      </div>
    </div>
  );
}

/** M3 filter chip: a check appears when it is on. */
function FilterChip({ selected, onClick, children }: { selected: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <M3Chip checkbox selected={selected} onClick={onClick}>
      <Check size={14} aria-hidden className={cn('m3-spring -ml-0.5 transition-[width,opacity,scale]', selected ? 'w-3.5 scale-100 opacity-100' : 'w-0 scale-50 opacity-0')} />
      {children}
    </M3Chip>
  );
}

function PrioritySection({
  title,
  type,
  sources,
  excluded,
  pinned,
  onMove,
  onToggle,
  onSelect,
  onLangs,
}: {
  /** Header, when the editor shows more than one type. */
  title?: string;
  type: MediaType;
  sources: ExtensionMeta[];
  excluded: Set<string>;
  pinned: string[];
  onMove: (from: number, to: number) => void;
  onToggle: (id: string) => void;
  onSelect: (which: 'all' | 'none' | 'pinned') => void;
  onLangs: () => void;
}) {
  const refs = useRef(new Map<string, HTMLLIElement>());
  const origin = useRef<{ y: number; mids: number[] } | null>(null);
  const [drag, setDrag] = useState<{ id: string; from: number; to: number; dy: number; height: number } | null>(null);

  const onPointerDown = (e: ReactPointerEvent<HTMLButtonElement>, index: number, id: string) => {
    if (e.button !== 0) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const mids = sources.map((s) => {
      const r = refs.current.get(s.id)?.getBoundingClientRect();
      return r ? r.top + r.height / 2 : 0;
    });
    origin.current = { y: e.clientY, mids };
    setDrag({ id, from: index, to: index, dy: 0, height: refs.current.get(id)?.getBoundingClientRect().height ?? 64 });
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLButtonElement>) => {
    const o = origin.current;
    if (!drag || !o) return;
    const dy = e.clientY - o.y;
    const center = o.mids[drag.from] + dy;
    const to = o.mids.reduce((n, mid, j) => (j !== drag.from && mid < center ? n + 1 : n), 0);
    setDrag({ ...drag, dy, to });
  };
  const onPointerEnd = () => {
    if (drag && drag.to !== drag.from) onMove(drag.from, drag.to);
    origin.current = null;
    setDrag(null);
  };

  const pins = sources.filter((s) => pinned.includes(s.id));
  const choices = [
    { which: 'all' as const, text: 'Todas', ids: sources.length },
    ...(pins.length && pins.length < sources.length ? [{ which: 'pinned' as const, text: 'Solo fijadas', ids: pins.length }] : []),
    { which: 'none' as const, text: 'Ninguna', ids: '' },
  ];
  const onCount = sources.filter((s) => !excluded.has(s.id)).length;
  /** The shortcut that matches what is on; none when it was picked one by one. */
  const chosen = onCount === sources.length ? 'all' : onCount === 0 ? 'none' : onCount === pins.length && pins.every((s) => !excluded.has(s.id)) ? 'pinned' : null;

  const shiftOf = (j: number): number => {
    if (!drag || j === drag.from) return 0;
    if (drag.from < drag.to && j > drag.from && j <= drag.to) return -drag.height;
    if (drag.from > drag.to && j >= drag.to && j < drag.from) return drag.height;
    return 0;
  };

  return (
    <section aria-label={title ?? 'Fuentes'} className={title ? undefined : 'pt-2'}>
      {title && <SectionHeader>{title}</SectionHeader>}
      {sources.length === 0 ? (
        <M3KaomojiEmpty
          className="min-h-0 py-6"
          message={`No hay fuentes de ${typeNoun(type)} en los idiomas que usas. Activa más idiomas o instala una extensión en Explorar → Extensiones.`}
          action={{ label: 'Elegir idiomas', icon: Languages, onClick: onLangs }}
        />
      ) : (
        <>
          <div role="group" aria-label={`Fuentes de ${typeNoun(type)} en las que buscar`} className="flex flex-wrap items-center gap-2 px-4 pt-1 pb-3">
            {choices.map(({ which, text, ids }) => (
              <M3Chip key={which} selected={which === chosen} onClick={() => onSelect(which)}>
                {which === chosen && <Check size={14} aria-hidden className="-ml-0.5" />}
                {text} <span className="tabular-nums">{ids}</span>
              </M3Chip>
            ))}
          </div>
          <p className="px-4 pb-2 text-[13px] text-(--md-on-surface-variant)">Arrastra desde el asa para cambiar el orden.</p>
          <ul className="relative">
            {sources.map((s, i) => {
              const on = !excluded.has(s.id);
              const dragging = drag?.id === s.id;
              const shift = dragging ? drag.dy : shiftOf(i);
              return (
                <li
                  key={s.id}
                  ref={(el) => {
                    if (el) refs.current.set(s.id, el);
                    else refs.current.delete(s.id);
                  }}
                  style={shift ? { transform: `translateY(${shift}px)` } : undefined}
                  className={cn(
                    'relative flex min-h-16 items-center bg-(--md-surface) pr-2',
                    dragging ? 'z-10 rounded-lg bg-(--md-surface-container-high) shadow-float' : drag && 'transition-transform duration-150',
                  )}
                >
                  <button
                    type="button"
                    aria-label={`Mover ${s.name}, prioridad ${i + 1} de ${sources.length}. Usa las flechas arriba y abajo`}
                    title="Arrastra para cambiar el orden"
                    onPointerDown={(e) => onPointerDown(e, i, s.id)}
                    onPointerMove={onPointerMove}
                    onPointerUp={onPointerEnd}
                    onPointerCancel={onPointerEnd}
                    onKeyDown={(e) => {
                      if (e.key === 'ArrowUp' && i > 0) {
                        e.preventDefault();
                        onMove(i, i - 1);
                      } else if (e.key === 'ArrowDown' && i < sources.length - 1) {
                        e.preventDefault();
                        onMove(i, i + 1);
                      }
                    }}
                    className={cn('flex h-16 w-12 shrink-0 touch-none items-center justify-center rounded-lg text-(--md-on-surface-variant) focus-visible:-outline-offset-4', dragging ? 'cursor-grabbing' : 'cursor-grab')}
                  >
                    <GripVertical size={20} aria-hidden />
                  </button>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={on}
                    aria-label={`Buscar en ${s.name}, ${langName(s.lang)}`}
                    onClick={() => onToggle(s.id)}
                    className="flex min-w-0 flex-1 items-center gap-3 rounded-lg py-2 pr-2 text-left hover:bg-(--md-on-surface)/4"
                  >
                    <span className={cn('shrink-0 transition-[opacity,filter]', !on && 'opacity-50 grayscale')}>
                      <SourceGlyph ext={s} />
                    </span>
                    {/* Off: a quieter role and not opacity, which would take the text under 4.5:1. */}
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className={cn('flex items-center gap-1.5 truncate text-[15px]', on ? 'text-(--md-on-surface)' : 'text-(--md-on-surface-variant)')}>
                        <span className="truncate">{s.name}</span>
                        {pinned.includes(s.id) && <Pin size={13} className="shrink-0 text-(--md-primary)" aria-label="Fijada" />}
                      </span>
                      <span className="truncate text-[12.5px] text-(--md-on-surface-variant)">{langName(s.lang)}</span>
                    </span>
                    <SwitchTrack checked={on} />
                  </button>
                  <span className="flex max-sm:hidden">
                    <M3IconButton icon={ChevronUp} label={`Subir ${s.name}`} disabled={i === 0} onClick={() => onMove(i, i - 1)} />
                    <M3IconButton icon={ChevronDown} label={`Bajar ${s.name}`} disabled={i === sources.length - 1} onClick={() => onMove(i, i + 1)} />
                  </span>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}

/* ═════════════════════ List ═════════════════════ */

/** A title that went through but with something to tell (see `hasWarnings`). */
interface Warned {
  title: string;
  lines: string[];
}

interface Run {
  mode: MigrationMode;
  index: number;
  total: number;
  title: string;
  stopping: boolean;
  /** This title cannot start being written yet. */
  waiting?: boolean;
  /** Done, and these need reading: the dialog stays until «Cerrar». */
  warned?: Warned[];
  /** What the end says, with `warned`. */
  summary?: { title: string; text: string };
}

function BatchList({ subjects, settings, active, onClose }: { subjects: MigrationSubject[]; settings: RunSettings; active: boolean; onClose: () => void }) {
  const { toast, bumpData } = useApp();
  const label = useSourceLabel();
  const [rows, setRows] = useState<Row[]>(() => subjects.map((subject) => ({ subject, status: 'queued', match: null, failures: [] })));
  const [hidden, setHidden] = useState({ unmatched: 0, noNew: 0 });
  const [manualFor, setManualFor] = useState<string | null>(null);
  /** Same as `manualFor`, for the searches running in the background. */
  const manualOpen = useRef<string | null>(null);
  manualOpen.current = manualFor;
  const [confirmStop, setConfirmStop] = useState(false);
  /** «Migrar» / «Copiar» waiting for a yes: all the included titles, or only `id` («Migrar ahora»). */
  const [confirm, setConfirm] = useState<{ mode: MigrationMode; id?: string } | null>(null);
  /** What went through already, for the exit dialog. */
  const [applied, setApplied] = useState<Record<MigrationMode, number>>({ migrate: 0, copy: 0 });
  const [run, setRun] = useState<Run | null>(null);
  /** The title of the last «No migrar», for its snackbar; the row itself waits in «Omitidos». */
  const [justSkipped, setJustSkipped] = useState<MigrationSubject | null>(null);
  const flags = useMigrationStore(migrationFlagsStore);
  const [filter, setFilter] = useState<RowFilter>('all');
  /** Why the search is waiting. */
  const [hold, setHold] = useState<Hold | null>(null);

  const controllers = useRef(new Map<string, AbortController>());
  const queue = useRef<BatchQueue | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  /** Titles whose search is not over: the sources to ask again, and those that failed for good. */
  const partial = useRef(new Map<string, { again: readonly SourceFailure[]; failed: readonly SourceFailure[] }>());
  /** `rows`, for what runs outside a render. */
  const rowsNow = useRef(rows);
  rowsNow.current = rows;
  const manualIds = useRef(new Set<string>());
  /** Titles left without an answer after waiting for the connection; they go on when it is back. */
  const gaveUp = useRef(new Set<string>());
  const lastRead = useRef(new Map<string, Promise<number>>());
  const stopRun = useRef(false);
  /** The diagnostic log of the search under way. */
  const searchLog = useRef<RunLog | null>(null);
  const mounted = useRef(true);
  const reported = useRef(false);
  const closed = useRef(false);

  useBackHandler(active && !manualFor, BACK_PRIORITY.DETAIL + 6, () => {
    setConfirmStop(true);
    return true;
  });

  const patch = useCallback((id: string, p: Partial<Row> | ((r: Row) => Partial<Row>)) => {
    setRows((rs) => {
      const row = rs.find((r) => r.subject.mediaId === id);
      const change = row && typeof p === 'function' ? p(row) : p;
      return row && change !== row ? rs.map((r) => (r === row ? { ...r, ...change } : r)) : rs;
    });
  }, []);

  /** Stops the search of a row, or takes it out of the queue. */
  const halt = useCallback((id: string) => {
    queue.current?.remove(id);
    controllers.current.get(id)?.abort();
    controllers.current.delete(id);
  }, []);

  const drop = useCallback(
    (id: string) => {
      halt(id);
      setRows((rs) => rs.filter((r) => r.subject.mediaId !== id));
      // Its manual search would stay open over nothing, and keep Back from reaching the list.
      setManualFor((m) => (m === id ? null : m));
    },
    [halt],
  );

  useEffect(() => {
    if (manualFor && !rows.some((r) => r.subject.mediaId === manualFor && !r.skipped)) setManualFor(null);
  }, [rows, manualFor]);

  /* ── Search: two titles at a time ── */
  useEffect(() => {
    let live = true;
    mounted.current = true;
    partial.current.clear();
    searchLog.current = startRunLog('migration', 'Migración masiva: búsqueda', { total: subjects.length, stats: { deep: settings.deep, preferMoreChapters: settings.preferMoreChapters, sources: Object.fromEntries([...settings.sourcesByType].map(([type, list]) => [type, list.length])) } });
    const byId = new Map(subjects.map((s) => [s.mediaId, s]));
    /** No title of the list is the destination of another: it may leave the library in this same run. */
    const exclude: ReadonlySet<string> = new Set(byId.keys());
    const priority = new Map([...settings.sourcesByType].map(([type, list]) => [type, list.map((s) => s.id)]));
    /** Sources a title still has to ask. */
    const toAsk = (id: string): ExtensionMeta[] => {
      const subject = byId.get(id)!;
      const left = partial.current.get(id)?.again;
      return (settings.sourcesByType.get(subject.type) ?? []).filter((s) => s.id !== subject.sourceId && (!left || left.some((f) => f.id === s.id)));
    };

    // All at once: one update per title would draw the list hundreds of times.
    for (const s of subjects) lastRead.current.set(s.mediaId, lastReadNumber(s.mediaId));
    void Promise.all([...lastRead.current].map(async ([id, p]) => [id, await p] as const)).then((read) => {
      const numbers = new Map(read);
      if (live) setRows((rs) => rs.map((r) => ({ ...r, lastRead: numbers.get(r.subject.mediaId) ?? -1 })));
    });

    const searchOne = async (id: string): Promise<SearchEnd> => {
      const subject = byId.get(id)!;
      const controller = new AbortController();
      const { signal } = controller;
      controllers.current.set(id, controller);
      patch(id, { status: 'searching', searchingIn: undefined, error: undefined, stopped: false });
      try {
        const sources = toAsk(id);
        const failed = new Map((partial.current.get(id)?.failed ?? []).map((f) => [f.id, f]));
        const failedNow = new Map<string, SourceFailure>();
        let match: MatchResult | null = null;
        let error: string | undefined;
        let cause: unknown;
        try {
          match = await findMatch(subject, sources, {
            deep: settings.deep,
            extra: settings.extra,
            preferMoreChapters: settings.preferMoreChapters,
            exclude,
            signal,
            onSource: (source) => {
              if (!signal.aborted && live) patch(id, { searchingIn: source.name });
            },
            onFailed: (source, err) => failedNow.set(source.id, failureOf(source, err)),
          });
        } catch (err) {
          // With every source failed, `failures` already says it, and which.
          if (failedNow.size < sources.length) {
            error = plainSentence(err, 'no se pudo terminar la búsqueda').slice(0, -1);
            cause = err;
          }
        }
        if (signal.aborted || !live) return 'cancelled';
        // The chapters that could be read are an answer, even if another result of that source failed.
        if (match) failedNow.delete(match.source.id);
        const now = explained([...failedNow.values()], sources.length);
        const failures = [...failed.values(), ...now];
        // The user is choosing by hand right now: the row stays, whatever was found.
        const choosing = () => manualOpen.current === id || manualIds.current.has(id);
        const settle = () => {
          partial.current.delete(id);
          if (!match && (failures.length || error)) logUnanswered(subject, failures, cause);
          patch(id, (r) => {
            const best = betterMatch(r.match, match, priority.get(subject.type) ?? [], settings.preferMoreChapters);
            return { status: 'done', match: best, accepted: best === r.match && r.accepted, failures, error, searchingIn: undefined };
          });
        };
        if (choosing()) {
          if (!manualIds.current.has(id)) settle();
          return 'answered';
        }
        if (!error && searchAgain(match, now, sources.length)) {
          // Only the sources that will be back are asked again; what the rest said still holds.
          const again = now.some(endsByItself) ? now.filter(endsByItself) : now;
          partial.current.set(id, { again, failed: failures.filter((f) => !again.includes(f)) });
          patch(id, { status: 'queued', searchingIn: undefined });
          return 'again';
        }
        // Hidden only when every source answered: with one missing it is not known.
        if (!match && !error && !failures.length && settings.hideUnmatched) {
          setHidden((h) => ({ ...h, unmatched: h.unmatched + 1 }));
          drop(id);
          return 'answered';
        }
        if (match && !failures.length && settings.onlyWithNewChapters) {
          const last = await (lastRead.current.get(id) ?? lastReadNumber(id));
          if (signal.aborted || !live) return 'cancelled';
          // Unnumbered chapters, or nothing read: it cannot be told, so it stays.
          if (!choosing() && !hasNewChapters(match.latest, last)) {
            setHidden((h) => ({ ...h, noNew: h.noNew + 1 }));
            drop(id);
            return 'answered';
          }
        }
        if (!manualIds.current.has(id)) settle();
        return 'answered';
      } finally {
        if (controllers.current.get(id) === controller) controllers.current.delete(id);
      }
    };

    const q = createBatchQueue({
      concurrency: CONCURRENT_TITLES,
      holdOf: (id) => holdOf(toAsk(id)),
      run: searchOne,
      onHold: (h) => {
        // Nothing answers, and it looks like the connection though the device does not say so.
        const offline = h?.reason === 'network' && [...partial.current.values()].some((p) => p.again.some((f) => f.kind === 'offline'));
        setHold(offline ? { ...h, reason: 'offline' } : h);
      },
      onGiveUp: (ids) => {
        gaveUp.current = new Set(ids);
        closeOff(ids);
      },
    });
    queue.current = q;
    q.add(subjects.map((s) => s.mediaId));
    const online = () => {
      q.wake(true);
      recover.current();
    };
    // Back from the system settings, where the connection may have been turned on: not every WebView says so.
    const visible = () => {
      if (document.visibilityState === 'visible' && !isDeviceOffline()) online();
    };
    const wake = () => q.wake();
    window.addEventListener('online', online);
    window.addEventListener('offline', wake);
    document.addEventListener('visibilitychange', visible);
    const unsubscribe = sourceHealth.subscribe(wake);

    return () => {
      live = false;
      mounted.current = false;
      stopRun.current = true;
      window.removeEventListener('online', online);
      window.removeEventListener('offline', wake);
      document.removeEventListener('visibilitychange', visible);
      unsubscribe();
      q.dispose();
      searchLog.current?.run.end('cancelled', { reason: 'screen closed' });
      searchLog.current = null;
      controllers.current.forEach((c) => c.abort());
      controllers.current.clear();
    };
    // The run is fixed once it starts: `subjects` and `settings` do not change under it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Each source already logs why it failed; this says which title was left without an answer. */
  const logUnanswered = (subject: MigrationSubject, failures: readonly SourceFailure[], err?: unknown) =>
    searchLog.current?.run.warn('migration.no_answer', 'Un título se quedó sin respuesta de las fuentes', {
      'media.id': subject.mediaId,
      'media.title': subject.title,
      step: 'search',
      count: failures.length,
      reason: [...new Set(failures.map((f) => f.kind))].join(', ') || undefined,
      stats: Object.fromEntries(failures.map((f) => [f.id, f.kind])),
    }, err);

  /** Ends the search of these rows as they are: found, without an answer from the sources still missing, or never searched. */
  const closeOff = (ids: Iterable<string>) => {
    const set = new Set(ids);
    for (const r of rowsNow.current) {
      const left = set.has(r.subject.mediaId) && partial.current.get(r.subject.mediaId);
      if (left) logUnanswered(r.subject, [...left.failed, ...left.again]);
    }
    setRows((rs) =>
      rs.map((r) => {
        const id = r.subject.mediaId;
        if (!set.has(id) || r.status === 'done') return r;
        const left = partial.current.get(id);
        const failures = left ? [...left.failed, ...left.again] : [];
        return { ...r, status: 'done', searchingIn: undefined, failures, stopped: !failures.length };
      }),
    );
  };

  /** «Detener»: what was found stays and can be migrated; the rest can go on later. */
  const stopSearch = () => {
    queue.current?.stop();
    const left = rows.filter((r) => r.status !== 'done' && !r.skipped && !r.manual).map((r) => r.subject.mediaId);
    for (const id of left) controllers.current.get(id)?.abort();
    closeOff(left);
    focusRow(undefined);
  };

  /* ── Empty list: nothing left to do ── */
  useEffect(() => {
    // While «Migrar» runs it closes the screen itself.
    if (rows.length > 0 || closed.current || run) return;
    closed.current = true;
    if (!reported.current && (hidden.unmatched || hidden.noNew)) {
      const parts = [];
      if (hidden.unmatched) parts.push(`${hidden.unmatched} sin coincidencia`);
      if (hidden.noNew) parts.push(`${hidden.noNew} sin ${itemsNounOf([...new Set(subjects.map((x) => x.type))])} nuevos`);
      toast(`No queda nada que migrar: ${parts.join(', ')}`);
    }
    onClose();
  }, [rows.length, hidden, subjects, toast, onClose, run]);

  /* ── Manual pick ── */
  const pick = async (id: string, item: MediaItem, source: ExtensionMeta) => {
    setManualFor(null);
    const subject = rows.find((r) => r.subject.mediaId === id)?.subject;
    if (!subject) return;
    if (item.id === subject.mediaId || (item.sourceId === subject.sourceId && item.url === subject.url)) {
      toast('Es el mismo título de la misma fuente', 'error');
      return;
    }
    manualIds.current.add(id);
    halt(id);
    const controller = new AbortController();
    controllers.current.set(id, controller);
    patch(id, { status: 'searching', manual: true, searchingIn: source.name, match: null, failures: [], error: undefined, stopped: false, noChapters: false, accepted: false, inList: false });
    try {
      const [chapters, progress] = await Promise.all([
        gated(source.id, () => api().getChaptersOrEpisodes(source.id, item.url), controller.signal),
        api().getProgressForMedia(id),
      ]);
      if (controller.signal.aborted || !mounted.current) return;
      if (!chapters.length) patch(id, { status: 'done', noChapters: true, searchingIn: undefined });
      else patch(id, { status: 'done', searchingIn: undefined, match: matchOf(source, item, titleSimilarity(subject.title, item.title), chapters, progress), inList: isInList(item, rowsNow.current.map((r) => r.subject)) });
    } catch (err) {
      if (!controller.signal.aborted && mounted.current) patch(id, { status: 'done', searchingIn: undefined, error: `${failureText([failureOf(source, err)])}. No se leyeron los ${itemsNoun(subject.type)}` });
    } finally {
      if (controllers.current.get(id) === controller) controllers.current.delete(id);
    }
  };

  /* ── Applying ── */
  /**
   * The plan of a row, checked against what the row said when the user accepted it. If the source lists fewer
   * chapters now, or more was read meanwhile, more progress would stay behind than was shown: the
   * row goes back to review with the new count and nothing is written (null).
   */
  const planRow = async (row: Row, match: MatchResult, signal?: AbortSignal): Promise<MigrationPlan | null> => {
    const id = row.subject.mediaId;
    // The search already read the chapters: the source is only asked again when that was a while ago.
    const plan = await planMigration(row.subject, match.item, signal, { chapters: freshChapters(match) });
    if (!plan.chapters.length) {
      // Replacing the title with one without chapters would lose it (and maybe its downloads).
      patch(id, { busy: false, match: null, noChapters: true, accepted: false });
      return null;
    }
    if (migrationFlagsStore.get().progress && losesMore(plan, match)) {
      patch(id, { busy: false, accepted: false, match: matchOfPlan(plan, match) });
      return null;
    }
    return plan;
  };

  /** For «Ya se ha migrado…» on leaving. One whose old title stayed is a copy. */
  const countApplied = (o: MigrationOutcome) => {
    const as: MigrationMode = isKept(o) ? 'copy' : o.mode;
    setApplied((n) => ({ ...n, [as]: n[as] + 1 }));
  };

  const migrateOne = async (row: Row, mode: MigrationMode) => {
    const match = row.match;
    if (!match) return;
    const id = row.subject.mediaId;
    patch(id, { busy: mode, waiting: false, error: undefined });
    const controller = new AbortController();
    controllers.current.set(`apply:${id}`, controller);
    try {
      const plan = await throughCuts(() => planRow(row, match, controller.signal), () => controller.signal.aborted);
      // Leaving the screen while it was reading: nothing has been written, so stop here.
      if (controller.signal.aborted || !mounted.current) return;
      if (!plan) {
        toast(`«${row.subject.title}» ha cambiado en ${match.source.name}. Revísalo antes de ${mode === 'migrate' ? 'migrarlo' : 'copiarlo'}`);
        return;
      }
      const outcome = await applyMigration(
        plan,
        migrationFlagsStore.get(),
        mode,
        () => patch(id, (r) => (r.waiting ? { waiting: false } : r)),
        () => patch(id, { waiting: true }),
      );
      reported.current = true;
      countApplied(outcome);
      await recordMigrated([{ outcome, chapters: plan.chapters }]);
      if (hasWarnings(outcome) && mounted.current) {
        // Read in the dialog, which waits for «Cerrar».
        const kept = isKept(outcome) ? 1 : 0;
        const summary = endSummary({ mode, ok: 1, kept, warned: 0, failed: 0, review: 0, left: 0 });
        setRun({ mode, index: 1, total: 1, title: row.subject.title, stopping: false, warned: [{ title: row.subject.title, lines: describeWarnings(outcome) }], summary });
      } else toast(describeOutcome(outcome, match.source.name), hasWarnings(outcome) ? 'info' : 'success');
      focusNext(id);
      drop(id);
    } catch (err) {
      if (controller.signal.aborted) return;
      const what = `no se ${mode === 'migrate' ? 'migró' : 'copió'}`;
      toast(withReason(`«${row.subject.title}» ${what}`, err), 'error');
      if (mounted.current) patch(id, { busy: false, error: withReason(capital(what), err) });
    } finally {
      if (controllers.current.get(`apply:${id}`) === controller) controllers.current.delete(`apply:${id}`);
      bumpData();
    }
  };

  const migrateAll = async (mode: MigrationMode) => {
    const todo = included;
    if (!todo.length) return;
    stopRun.current = false;
    let ok = 0;
    /** In the new source, but still in the old one too. */
    let kept = 0;
    const failed: Array<{ title: string; message: string }> = [];
    /** Back to review: something changed since the row was accepted (see `planRow`). */
    let held = 0;
    const warned: Warned[] = [];
    const done: Array<{ outcome: MigrationOutcome; chapters: ChapterOrEpisode[] }> = [];
    const diary = startRunLog('migration', mode === 'migrate' ? 'Migración masiva' : 'Copia masiva', { total: todo.length });
    for (let i = 0; i < todo.length && !stopRun.current; i++) {
      const row = todo[i];
      const id = row.subject.mediaId;
      setRun((r) => ({ mode, index: i, total: todo.length, title: row.subject.title, stopping: r?.stopping ?? false }));
      try {
        const plan = await throughCuts(() => planRow(row, row.match!), () => stopRun.current);
        // «Detener» while it was reading: nothing of this title has been written yet.
        if (stopRun.current || !mounted.current) break;
        if (!plan) {
          held++;
          diary.run.warn('migration.held_back', 'Un título vuelve a revisión: la fuente ya no tiene lo mismo', { 'media.id': id, 'media.title': row.subject.title, 'source.id': row.match!.source.id });
          continue;
        }
        const waits = (waiting: boolean) => () => setRun((r) => (r && r.waiting !== waiting ? { ...r, waiting } : r));
        const outcome = await applyMigration(plan, flags, mode, waits(false), waits(true));
        ok++;
        if (isKept(outcome)) kept++;
        countApplied(outcome);
        done.push({ outcome, chapters: plan.chapters });
        if (hasWarnings(outcome)) warned.push({ title: row.subject.title, lines: describeWarnings(outcome) });
        drop(id);
      } catch (err) {
        const what = `no se ${mode === 'migrate' ? 'migró' : 'copió'}`;
        failed.push({ title: row.subject.title, message: withReason(what, err) });
        diary.failed(mode, { mediaId: id, sourceId: row.match!.source.id, title: row.subject.title }, err);
        if (mounted.current) patch(id, { error: withReason(capital(what), err) });
      }
    }
    const left = todo.length - ok - failed.length - held;
    diary.end({ total: todo.length, ok, kept, failed: failed.length, held, left, warned: warned.length, stopped: stopRun.current });
    await recordMigrated(done);
    bumpData();
    reported.current = true;

    const summary = endSummary({ mode, ok, kept, warned: warned.length - kept, failed: failed.length, review: review.length + held, left });
    if (warned.length && mounted.current) {
      // Stays until «Cerrar»: the warnings are read there. Errors are on their rows.
      setRun((r) => (r ? { ...r, index: r.total, warned, summary } : r));
      return;
    }
    toast(failed.length ? `${summary.text}. «${failed[0].title}» ${failed[0].message}` : summary.text, failed.length ? 'error' : warned.length || held ? 'info' : 'success');
    if (!mounted.current) return;
    setRun(null);
    focusRow(undefined);
    // Rows that failed, were not reached or wait for review stay, so they can still be migrated.
    if (!failed.length && !left && !held && !review.length) {
      closed.current = true;
      onClose();
    }
  };

  /** «Cerrar» on the warnings. */
  const closeSummary = () => {
    setRun(null);
    if (shown.length > 0) {
      focusRow(undefined);
      return;
    }
    closed.current = true;
    onClose();
  };

  /** Gives focus to the options of a row (the first one without `id`), unless it is already somewhere else. */
  const focusRow = (id: string | undefined) => {
    window.requestAnimationFrame(() => {
      const now = document.activeElement;
      if (now && now !== document.body) return;
      const row = id === undefined ? scroller.current : document.getElementById(rowDomId(id));
      (row?.querySelector<HTMLElement>('[aria-haspopup="menu"]') ?? document.getElementById(OMITTED_ID))?.focus();
    });
  };
  /** For a row about to go: focus moves to the next one, or to the one before the last. */
  const focusNext = (id: string) => {
    const at = visible.findIndex((r) => r.subject.mediaId === id);
    focusRow((visible[at + 1] ?? visible[at - 1])?.subject.mediaId);
  };

  const skip = (id: string) => {
    const row = rows.find((r) => r.subject.mediaId === id);
    if (!row) return;
    halt(id);
    focusNext(id);
    // One still searching starts over if it comes back.
    if (row.status !== 'done') {
      partial.current.delete(id);
      manualIds.current.delete(id);
    }
    patch(id, row.status === 'done' ? { skipped: true } : { skipped: true, status: 'queued', searchingIn: undefined, manual: false });
    setManualFor((m) => (m === id ? null : m));
    setJustSkipped(row.subject);
  };

  /** Asks again, for these rows, the sources that did not answer; all of them if none did, or a pick failed. */
  const retry = (list: readonly Row[], byUser = true) => {
    const again = new Map<string, Row>();
    for (const r of list) {
      const id = r.subject.mediaId;
      manualIds.current.delete(id);
      if (r.failures.length) partial.current.set(id, { again: r.failures, failed: [] });
      else partial.current.delete(id);
      again.set(id, r);
    }
    if (again.size) searchLog.current ??= startRunLog('migration', 'Migración masiva: búsqueda repetida', { total: again.size });
    setRows((rs) => rs.map((r) => (again.has(r.subject.mediaId) ? { ...r, status: 'queued', manual: false, inList: false, error: undefined, stopped: false } : r)));
    // The queue does not wait for a source protected by its site, so whoever asks for it again gets it now.
    const closed = byUser ? list.flatMap((r) => r.failures).filter((f) => f.kind === 'protected') : [];
    if (closed.length) void endPauses(closed.map((f) => f.id)).then(() => queue.current?.add([...again.keys()]));
    else queue.current?.add([...again.keys()]);
  };
  const recover = useRef(() => undefined as void);
  recover.current = () => {
    const back = rows.filter((r) => gaveUp.current.has(r.subject.mediaId) && !r.skipped && canRetry(r));
    gaveUp.current.clear();
    if (back.length) retry(back, false);
  };
  const retryAll = () => {
    setFilter('all');
    retry(shown.filter(canRetry));
    focusRow(undefined);
  };

  const restore = (id: string) => {
    patch(id, { skipped: false });
    setJustSkipped(null);
    if (rows.some((r) => r.subject.mediaId === id && r.status !== 'done')) queue.current?.add([id]);
    focusRow(id);
  };

  const stopAll = () => {
    stopRun.current = true;
    setRun((r) => (r ? { ...r, stopping: true } : r));
  };

  /* ── Derived ── */
  const shown = rows.filter((r) => !r.skipped);
  const omitted = rows.filter((r) => r.skipped);
  const done = shown.filter((r) => r.status === 'done').length;
  const allDone = done === shown.length;
  const count = tally(shown, flags.progress);
  /** Exactly what «Migrar» and «Copiar» act on. */
  const included = shown.filter((r) => !r.busy && groupOf(r, flags.progress) === 'ready');
  /** Found, but waiting for «Incluir». */
  const review = shown.filter((r) => groupOf(r, flags.progress) === 'review');
  /** Included by the user despite their warning. */
  const risky = shown.filter((r) => groupOf(r, flags.progress) === 'ready' && riskOf(r, flags.progress)).length;
  /** What the confirmation is about. */
  const asked = confirm?.id ? rows.filter((r) => r.subject.mediaId === confirm.id) : included;
  const notice = pendingNotice(shown, flags.progress);
  const visible = useMemo(() => filterRows(rows.filter((r) => !r.skipped), filter, flags.progress), [rows, filter, flags.progress]);
  const busy = run !== null || rows.some((r) => r.busy);
  const canApply = allDone && included.length > 0 && !busy;
  const manualRow = manualFor ? rows.find((r) => r.subject.mediaId === manualFor) : undefined;
  /** The manual search asks the same sources as the automatic one, in the same order. */
  const manualSources = useMemo(
    () => (manualRow ? (settings.sourcesByType.get(manualRow.subject.type) ?? []).filter((s) => s.id !== manualRow.subject.sourceId) : undefined),
    [manualRow, settings.sourcesByType],
  );
  const hiddenTotal = hidden.unmatched + hidden.noNew;
  const carried = [flags.progress && 'progreso', flags.bookmarks && 'marcadores', flags.category && 'categoría', flags.trackers && 'seguimiento'].filter(Boolean) as string[];

  /** What is not ready. */
  const rest = [
    count.review && `${count.review} por revisar`,
    count.noMatch && `${count.noMatch} sin alternativa`,
    count.noAnswer && `${count.noAnswer} sin respuesta`,
    count.notSearched && `${count.notSearched} sin buscar`,
  ].filter(Boolean) as string[];
  const hiddenText = hiddenTotal > 0 ? plural(hiddenTotal, 'oculto', 'ocultos') : '';
  const safe = count.ready - risky;
  const readyText = count.ready ? [safe && plural(safe, 'listo', 'listos'), risky && `${plural(risky, 'incluido', 'incluidos')} con aviso`].filter(Boolean).join(' · ') : count.noMatch === shown.length ? 'Ningún título tiene alternativa' : 'Ninguno listo todavía';
  const quarter = announcedQuarter(done, shown.length);
  /** Said at the start, at each quarter of a long list, while it waits and at the end; never on every title. */
  const spoken =
    shown.length === 0
      ? ''
      : hold
        ? `Búsqueda en espera. ${holdText(hold)}.`
        : !allDone
          ? quarter
            ? `Buscando: ${quarter} %`
            : `Buscando ${plural(shown.length, 'título', 'títulos')}`
          : `Búsqueda terminada: ${[count.ready ? readyText : '', ...rest, hiddenText].filter(Boolean).join(', ')}`;

  useEffect(() => {
    if (!allDone || !searchLog.current) return;
    searchLog.current.end({ ...count, hidden });
    searchLog.current = null;
    // Once per search: only its end matters.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allDone]);

  /** «Revisar»: only the rows waiting for it, with focus on the first. */
  const goToReview = () => {
    setConfirm(null);
    setFilter('review');
    const first = review[0];
    if (!first) return;
    window.requestAnimationFrame(() => {
      const el = document.getElementById(rowDomId(first.subject.mediaId));
      el?.scrollIntoView({ block: 'center', behavior: reducedMotionNow() ? 'auto' : 'smooth' });
      el?.querySelector<HTMLElement>('[role="checkbox"]')?.focus({ preventScroll: true });
    });
  };

  // «Migrar» in the detail screen of a title shown from here: the search of its row.
  const askedRow = useMigrationStore(migrationRowStore);
  useEffect(() => {
    if (!askedRow || !active) return;
    migrationRowStore.set(null);
    if (!run && rows.some((r) => r.subject.mediaId === askedRow && !r.busy && !r.skipped)) setManualFor(askedRow);
  }, [askedRow, active, run, rows]);

  /* Always the same object, so a row is only drawn again when it changes. */
  const latest = useRef<RowActions>(null!);
  latest.current = {
    accept: (id, accepted) => patch(id, { accepted }),
    retry: (id) => {
      focusRow(id);
      retry(rows.filter((r) => r.subject.mediaId === id));
    },
    manual: setManualFor,
    skip,
    apply: (id, mode) => {
      const row = rows.find((r) => r.subject.mediaId === id);
      if (!row) return;
      // Like «Migrar» for all of them: what would be left behind is said before, not after.
      if (riskOf(row, flags.progress)) setConfirm({ mode, id });
      else void migrateOne(row, mode);
    },
  };
  const actions = useMemo<RowActions>(
    () => ({
      accept: (...a) => latest.current.accept(...a),
      retry: (...a) => latest.current.retry(...a),
      manual: (...a) => latest.current.manual(...a),
      skip: (...a) => latest.current.skip(...a),
      apply: (...a) => latest.current.apply(...a),
    }),
    [],
  );
  useEffect(() => {
    if (scroller.current) scroller.current.scrollTop = 0;
  }, [filter]);

  const filters: Array<[RowFilter, string, number]> = [
    ['all', 'Todos', shown.length],
    ['review', 'Por revisar', count.review],
    ['noAnswer', 'Sin respuesta', count.noAnswer],
    ['notSearched', 'Sin buscar', count.notSearched],
    ['noMatch', 'Sin alternativa', count.noMatch],
  ];
  const offered = filters.filter(([value, , n]) => value === 'all' || value === filter || (n > 0 && n < shown.length));

  return (
    <>
      {/* `inert` and not only `aria-modal` on what covers it: Android ignores that and reads this too. */}
      <div className="contents" inert={Boolean(manualRow)}>
        <M3TopBar title="Migración masiva" subtitle={plural(shown.length, 'título', 'títulos')} onBack={() => setConfirmStop(true)} />

        <div className="mx-auto w-full max-w-[920px] shrink-0 pb-2">
          <p role="status" aria-live="polite" className="sr-only">
            {spoken}
          </p>
          <div className="flex min-h-10 items-center gap-2 pr-2 pl-4">
            <span aria-hidden className="min-w-0 flex-1 py-1 text-[13px] text-(--md-on-surface-variant) tabular-nums">
              {shown.length === 0 ? '' : [allDone ? readyText : `${hold ? 'En espera ·' : 'Buscando…'} ${done} de ${shown.length}`, hiddenText].filter(Boolean).join(' · ')}
            </span>
            {!allDone && (
              <M3Button onClick={stopSearch} label="Detener la búsqueda">
                Detener
              </M3Button>
            )}
          </div>
          {!allDone && (
            // The bar lies over the touch area of «Detener».
            <div className="pointer-events-none px-4">
              <LinearProgress value={shown.length ? done / shown.length : 0} label="Títulos buscados" />
            </div>
          )}
          {hold && !allDone && <HoldNotice hold={hold} />}
          {allDone && notice && (
            <Notice tone="warning" className="mx-4 mt-1 items-center py-1 pr-1">
              <div className="flex items-center gap-1">
                <span className="min-w-0 flex-1 py-1">{notice.text}</span>
                <M3Button disabled={busy} onClick={retryAll} label={`${notice.action} ${plural(notice.count, 'título', 'títulos')}`}>
                  {notice.action}
                </M3Button>
              </div>
            </Notice>
          )}
          {offered.length > 1 && (
            <div role="group" aria-label="Mostrar" className="k-noscroll mt-1 flex gap-2 overflow-x-auto px-4 py-2">
              {offered.map(([value, text, n]) => (
                <M3Chip key={value} selected={filter === value} onClick={() => setFilter(value)}>
                  {text} <span className="tabular-nums">{n}</span>
                </M3Chip>
              ))}
            </div>
          )}
        </div>

        {/* `relative` keeps the visually hidden labels of the rows inside the scroller. */}
        <div ref={scroller} className="k-scroll relative min-h-0 flex-1 overflow-y-auto">
          {visible.length === 0 && (shown.length > 0 || omitted.length > 0) && (
            <p className="mx-auto w-full max-w-[920px] px-4 py-6 text-center text-[14px] text-(--md-on-surface-variant)">
              {shown.length ? 'No queda ninguno aquí.' : 'No queda ningún título para migrar.'}
            </p>
          )}
          <NearView root={scroller}>
            <ul aria-label="Títulos a migrar" className="mx-auto w-full max-w-[920px] pb-4">
              {visible.map((row, i) => (
                <RowItem
                  key={row.subject.mediaId}
                  row={row}
                  first={i < FIRST_ROWS}
                  sourceName={label(row.subject.sourceId).name}
                  issue={riskOf(row, flags.progress)}
                  locked={run !== null}
                  actions={actions}
                />
              ))}
            </ul>
          </NearView>
          {omitted.length > 0 && <OmittedGroup rows={omitted} sourceName={(id) => label(id).name} locked={run !== null} onRestore={restore} />}
        </div>

        {/* One primary action: Migrar. Copiar stays beside it, quieter. */}
        <div className="m3-action-bar m3-safe-bottom shrink-0 bg-(--md-surface-container)">
          <div className="mx-auto flex w-full max-w-[920px] items-center justify-end gap-2 px-4 py-3">
            <M3Button icon={Copy} disabled={!canApply} onClick={() => setConfirm({ mode: 'copy' })} label={canApply ? `Copiar ${plural(included.length, 'título', 'títulos')}` : 'Copiar'}>
              Copiar
            </M3Button>
            <M3Button variant="filled" icon={ArrowRightLeft} disabled={!canApply} onClick={() => setConfirm({ mode: 'migrate' })} label={canApply ? `Migrar ${plural(included.length, 'título', 'títulos')}` : 'Migrar'}>
              {canApply ? `Migrar ${included.length}` : 'Migrar'}
            </M3Button>
          </div>
        </div>
      </div>

      {manualRow && (
        <ManualLayer>
          <MigrationSearchScreen
            subject={manualRow.subject}
            sourcesOverride={manualSources}
            initialQuery={settings.extra ? `${manualRow.subject.title} ${settings.extra}` : undefined}
            onClose={() => setManualFor(null)}
            onPick={(item, source) => void pick(manualRow.subject.mediaId, item, source)}
          />
        </ManualLayer>
      )}

      <M3Snackbar
        open={justSkipped !== null && run === null}
        message={justSkipped ? `«${justSkipped.title}» no se migrará` : ''}
        action={{ label: 'Deshacer', onClick: () => justSkipped && restore(justSkipped.mediaId) }}
        onClose={() => setJustSkipped(null)}
      />

      <M3Dialog
        open={confirmStop}
        onClose={() => setConfirmStop(false)}
        title="¿Salir de la migración?"
        actions={
          <>
            <M3Button onClick={() => setConfirmStop(false)}>Seguir</M3Button>
            <M3Button
              variant="danger"
              onClick={() => {
                setConfirmStop(false);
                controllers.current.forEach((c) => c.abort());
                closed.current = true;
                onClose();
              }}
            >
              Salir
            </M3Button>
          </>
        }
      >
        <p>{exitText(applied, allDone, rows.length > 0)}</p>
      </M3Dialog>

      <M3Dialog
        open={confirm !== null && asked.length > 0}
        onClose={() => setConfirm(null)}
        title={`¿${confirm?.mode === 'copy' ? 'Copiar' : 'Migrar'} ${confirm?.id ? `«${asked[0]?.subject.title}»` : plural(asked.length, 'título', 'títulos')}?`}
        actions={
          <>
            {!confirm?.id && review.length > 0 && (
              <M3Button onClick={goToReview} className="mr-auto">
                Revisar
              </M3Button>
            )}
            <M3Button onClick={() => setConfirm(null)}>Cancelar</M3Button>
            <M3Button
              variant="filled"
              onClick={() => {
                if (!confirm) return;
                setConfirm(null);
                if (confirm.id) void migrateOne(asked[0], confirm.mode);
                else void migrateAll(confirm.mode);
              }}
            >
              {confirm?.mode === 'copy' ? 'Copiar' : 'Migrar'}
            </M3Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <p>
            {confirm?.id
              ? confirm.mode === 'copy'
                ? 'Se añade desde la nueva fuente; el original se queda.'
                : 'Pasa a la nueva fuente y sale de la anterior.'
              : confirm?.mode === 'copy'
                ? 'Se añaden desde la nueva fuente; los originales se quedan.'
                : 'Pasan a la nueva fuente y salen de la anterior.'}{' '}
            {carried.length ? `Con ${listed(carried)}.` : 'Sin progreso, marcadores, categoría ni seguimiento.'}
            {confirm?.mode === 'migrate' && !flags.progress && ' Tu progreso solo queda en el Historial.'}
          </p>
          {confirm?.mode === 'migrate' && flags.deleteDownloads && (
            <Notice tone="info" icon={Trash2}>
              Se borran las descargas de la fuente anterior.
            </Notice>
          )}
          {confirm && <RiskNotice rows={asked} mode={confirm.mode} carriesProgress={flags.progress} />}
          {!confirm?.id && rest.length > 0 && <p className="text-[13px]">No se incluyen: {listed(rest)}.</p>}
        </div>
      </M3Dialog>

      <M3Dialog
        open={run !== null}
        onClose={run?.warned ? closeSummary : stopAll}
        title={run?.summary ? run.summary.title : run?.mode === 'copy' ? 'Copiando…' : 'Migrando…'}
        actions={
          run?.warned ? (
            <M3Button variant="filled" onClick={closeSummary}>
              Cerrar
            </M3Button>
          ) : (
            <M3Button onClick={stopAll} disabled={run?.stopping}>
              {run?.stopping ? 'Deteniendo…' : 'Detener'}
            </M3Button>
          )
        }
      >
        {run &&
          (run.warned ? (
            <WarnedSummary summary={run.summary?.text ?? ''} warned={run.warned} />
          ) : (
            <div className="flex flex-col gap-3">
              {/* The bar says how far it is; a title every second would never let a screen reader finish. */}
              <p role="status" className="sr-only">
                {run.mode === 'copy' ? 'Copiando' : 'Migrando'} {plural(run.total, 'título', 'títulos')}
              </p>
              <p aria-hidden className="flex items-baseline justify-between gap-3 text-(--md-on-surface) tabular-nums">
                <span className="min-w-0 truncate">«{run.title}»</span>
                <span className="shrink-0 text-[14px] text-(--md-on-surface-variant)">
                  {run.index + 1} de {run.total}
                </span>
              </p>
              <LinearProgress value={run.waiting ? undefined : run.index / run.total} label={run.mode === 'copy' ? 'Copiando títulos' : 'Migrando títulos'} />
              {run.waiting && (
                <p role="status" className="text-[13px]">
                  {WAITING}
                </p>
              )}
              {run.stopping && <p className="text-[13px]">Se detiene al terminar este título.</p>}
            </div>
          ))}
      </M3Dialog>
    </>
  );
}

/**
 * What can go wrong with a match, or null: whether there is something is up to `reviewOf`; this says all of it, in terms
 * of saved progress and not of chapters read, which are fewer than the started ones.
 */
function riskOf({ subject, match, inList }: Pick<Row, 'subject' | 'match' | 'inList'>, carriesProgress: boolean): string | null {
  if (!match || !reviewOf({ subject, match, inList }, carriesProgress)) return null;
  return [inList && IN_LIST, carriesProgress && progressGap(subject.type, match.coverage), match.score < CONFIDENT_MATCH && 'El título no coincide del todo'].filter(Boolean).join('. ') || null;
}

/** Before migrating: which titles would leave something behind, or may be another work. */
function RiskNotice({ rows, mode, carriesProgress }: { rows: readonly Row[]; mode: MigrationMode; carriesProgress: boolean }) {
  const lacking = carriesProgress ? rows.filter((r) => r.match && missingOf(r.match.coverage) > 0) : [];
  const doubtful = rows.filter((r) => r.match && r.match.score < CONFIDENT_MATCH);
  const repeated = rows.filter((r) => r.match && r.inList);
  if (!lacking.length && !doubtful.length && !repeated.length) return null;
  const names = (list: readonly Row[]) => namedTitles(list.map((r) => r.subject.title));
  const alone = rows.length === 1 ? rows[0] : null;
  const nouns = itemsNounOf([...new Set(lacking.map((r) => r.subject.type))]);
  return (
    <Notice tone="warning">
      <div className="flex flex-col gap-2">
        {repeated.length > 0 && <p>{alone ? `El título nuevo, «${alone.match!.item.title}», también está en esta lista.` : `Para ${names(repeated)} elegiste un título que también está en esta lista.`}</p>}
        {lacking.length > 0 && (
          <p>
            {alone ? progressGap(alone.subject.type, alone.match!.coverage) : `Faltan ${nouns} con progreso en ${names(lacking)}`}. {mode === 'copy' ? 'Eso no se copia.' : 'Eso solo queda en el Historial.'}
          </p>
        )}
        {doubtful.length > 0 && <p>{alone ? `El título nuevo es «${alone.match!.item.title}»: puede ser otra obra.` : `El título no coincide del todo en ${names(doubtful)}.`}</p>}
      </div>
    </Notice>
  );
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** What leaving does, and what was already done. */
function exitText(applied: Record<MigrationMode, number>, searched: boolean, left: boolean): string {
  const first = searched ? '' : 'Se cancela la búsqueda. ';
  const did = (['migrate', 'copy'] as const)
    .filter((mode) => applied[mode] > 0)
    .map((mode, i) => `${i ? '' : applied[mode] === 1 ? 'se ha ' : 'se han '}${mode === 'migrate' ? 'migrado' : 'copiado'} ${i ? applied[mode] : plural(applied[mode], 'título', 'títulos')}`);
  if (did.length) return `${first}Ya ${listed(did)}.${left ? ' El resto se queda como está.' : ''}`;
  return `${first || 'Se pierden los resultados. '}No se migra ningún título.`;
}

/** The lines to show for an outcome with warnings. */
function describeWarnings(o: MigrationOutcome): string[] {
  const lines = o.warnings.map((w) => w.replace(/\.?$/, '.'));
  // `warnings` says why; this says what it means, unless a warning already does.
  if (isKept(o) && !lines.some((l) => l.includes('sigue en tu biblioteca'))) lines.unshift('El título anterior sigue en tu biblioteca.');
  return lines;
}

/** Titles whose warnings are all shown at once at the end. */
const FEW_WARNED = 3;

/** The end of a run in which some titles have something to tell: «2 títulos migrados · 1 con avisos» and the warnings. */
function WarnedSummary({ summary, warned }: { summary: string; warned: Warned[] }) {
  const few = warned.length <= FEW_WARNED;
  const [open, setOpen] = useState(few);
  return (
    <div className="flex flex-col gap-3">
      <p role="status" className="text-[16px] text-(--md-on-surface)">
        {/* Each part on one line: «1 por revisar» does not break after the 1. */}
        {summary.split(' · ').map((part, i) => (
          <Fragment key={part}>
            {i > 0 && ' · '}
            <span className="inline-block">{part}</span>
          </Fragment>
        ))}
      </p>
      <Notice
        tone="warning"
        title={few ? undefined : `${warned.length} títulos con avisos`}
        actions={
          !few && (
            <M3Button onClick={() => setOpen((o) => !o)} label={open ? 'Ocultar los avisos' : 'Ver los avisos'}>
              {open ? 'Ocultar' : 'Ver avisos'}
            </M3Button>
          )
        }
      >
        {open ? (
          <ul className="flex flex-col gap-2">
            {warned.map((w) => (
              <li key={w.title} className="break-words">
                <span className="font-medium">«{w.title}»</span>
                {w.lines.map((line) => (
                  <p key={line}>{line}</p>
                ))}
              </li>
            ))}
          </ul>
        ) : (
          namedTitles(warned.map((w) => w.title))
        )}
      </Notice>
    </div>
  );
}

/** The manual search for one row, sliding in over the list. */
function ManualLayer({ children }: { children: ReactNode }) {
  const appear = useAppear(0, 'animate-slide-in-right');
  return (
    <div className={cn('absolute inset-0 z-10 flex flex-col bg-(--md-surface)', appear.className)} onAnimationEnd={appear.onAnimationEnd}>
      {children}
    </div>
  );
}

const rowDomId = (mediaId: string) => `migrate-row-${mediaId.replace(/[^\w-]/g, '_')}`;
const OMITTED_ID = 'migrate-omitted';

/** «Ink Harbor está en pausa. Sigue en 4 min». */
function holdText({ reason, until, names }: Hold): string {
  const when = until ? ` en ${formatPause(until)}` : '';
  if (reason === 'offline') return `Sin conexión a internet. ${until ? `Se vuelve a intentar${when}` : 'Sigue al volver'}`;
  if (reason === 'network') return `Las fuentes no responden. Se vuelve a intentar${when}`;
  return `${failureText(names.map((name) => ({ id: name, name, kind: 'paused' })))}. Sigue${when}`;
}

/** Why nothing is being searched, and when it goes on by itself. */
function HoldNotice({ hold }: { hold: Hold }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => tick((n) => n + 1), 10_000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <Notice icon={hold.reason === 'paused' ? Hourglass : WifiOff} className="mx-4 mt-3">
      {holdText(hold)}.
    </Notice>
  );
}

/* ═════════════════════ Row ═════════════════════ */

interface RowActions {
  accept: (id: string, accepted: boolean) => void;
  retry: (id: string) => void;
  manual: (id: string) => void;
  skip: (id: string) => void;
  apply: (id: string, mode: MigrationMode) => void;
}

/** Rows drawn from the start, before knowing which ones are on screen. */
const FIRST_ROWS = 10;

interface RowProps {
  row: Row;
  sourceName: string;
  /** Why it is left out until it is included (see `reviewOf`). */
  issue: string | null;
  locked: boolean;
  actions: RowActions;
}

/** One title: the old cover, the new one and what matters to decide. Far from the screen, only its name. */
const RowItem = memo(function RowItem({ first, ...props }: RowProps & { first: boolean }) {
  const ref = useRef<HTMLLIElement>(null);
  const { near, height } = useNear(ref, first);
  const { subject } = props.row;
  return (
    <li ref={ref} id={rowDomId(subject.mediaId)} style={near ? undefined : { height }} className={cn('py-1.5 pl-3 sm:pl-4', !near && 'min-h-20 overflow-hidden')}>
      {near ? <RowBody {...props} /> : <span className="text-[14.5px]">{subject.title}</span>}
    </li>
  );
});

function RowBody({ row, sourceName, issue, locked, actions }: RowProps) {
  const { subject, match } = row;
  const id = subject.mediaId;
  const anime = subject.type === 'anime';
  // Only a result that arrives while the row is on screen fades in, not every one scrolled to.
  const before = useRef(match);
  const read = row.lastRead === undefined ? '' : row.lastRead < 0 ? (anime ? 'Sin ver' : 'Sin leer') : `${anime ? 'Visto' : 'Leído'} hasta el ${fmtNumber(row.lastRead)}`;
  const waiting = Boolean(issue) && !row.accepted;
  const again = canRetry(row);

  const items: RowMenuItem[] = [{ label: 'Buscar manualmente', icon: Search, onClick: () => actions.manual(id) }];
  if (again) items.unshift({ label: row.stopped ? 'Buscar' : 'Volver a buscar', icon: RotateCcw, onClick: () => actions.retry(id) });
  if (match && waiting) items.unshift({ label: 'Incluir de todos modos', icon: CheckCheck, onClick: () => actions.accept(id, true) });
  else if (match) {
    items.push({ label: 'Migrar ahora', icon: ArrowRightLeft, onClick: () => actions.apply(id, 'migrate') });
    items.push({ label: 'Copiar ahora', icon: Copy, onClick: () => actions.apply(id, 'copy') });
  }
  items.push({ label: 'No migrar', icon: X, onClick: () => actions.skip(id) });

  return (
    <>
      <div className="flex items-center gap-2 sm:gap-3">
        <CoverButton
          title={subject.title}
          cover={subject.thumbnailUrl}
          headers={subject.headers}
          sourceId={subject.sourceId}
          label={`Ver «${subject.title}» en ${sourceName}`}
          onOpen={() =>
            previewFromMigration({
              sourceId: subject.sourceId,
              url: subject.url,
              seed: { title: subject.title, thumbnailUrl: subject.thumbnailUrl, headers: subject.headers, author: subject.author, type: subject.type },
              rowId: id,
            })
          }
        />
        <ArrowRight size={14} className="-mx-1 shrink-0 text-(--md-on-surface-variant)" aria-hidden />
        {match ? (
          <div className={cn('shrink-0', match !== before.current && 'animate-fade-in')}>
            <CoverButton
              title={match.item.title}
              cover={match.item.thumbnailUrl}
              headers={match.item.headers}
              sourceId={match.item.sourceId}
              label={`Ver «${match.item.title}» en ${match.source.name}`}
              onOpen={() => previewFromMigration({ sourceId: match.item.sourceId, url: match.item.url, seed: match.item, rowId: id })}
            />
          </div>
        ) : (
          <NoCover row={row} onRetry={again && !locked ? () => actions.retry(id) : undefined} />
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5 pl-1">
          <span className="line-clamp-2 text-[14.5px] leading-snug text-(--md-on-surface)">{subject.title}</span>
          {match && (match.score < SAME_TITLE || !sameText(subject.title, match.item.title)) && (
            <span className="line-clamp-2 text-[12.5px] leading-snug text-(--md-on-surface)">
              <span className="sr-only">En la nueva fuente: </span>«{match.item.title}»
            </span>
          )}
          <span className="line-clamp-2 text-[12.5px] leading-snug text-(--md-on-surface-variant)">{resultText(row)}</span>
          {read && <span className="truncate text-[12.5px] text-(--md-on-surface-variant)">{read}</span>}
        </div>
        <RowMenu title={subject.title} items={items} disabled={locked || Boolean(row.busy)} busy={Boolean(row.busy)} />
      </div>
      {match && row.failures.length > 0 && row.status === 'done' && <RowNote icon={Hourglass}>{failureText(row.failures)}: falta comprobar{row.failures.length > 1 ? 'las' : 'la'}.</RowNote>}
      {row.error && match && !row.busy && (
        <RowNote icon={CircleAlert} error>
          {row.error}.
        </RowNote>
      )}
      {issue && !row.busy && (
        <RowNote icon={TriangleAlert} action={<IncludeToggle title={subject.title} checked={Boolean(row.accepted)} disabled={locked} onChange={(v) => actions.accept(id, v)} />}>
          {issue}
        </RowNote>
      )}
    </>
  );
}

/** What is known of the new title, or why there is none. */
function resultText(row: Row): string {
  const { match, subject } = row;
  if (row.busy && row.waiting) return WAITING;
  if (row.busy) return row.busy === 'copy' ? 'Copiando…' : 'Migrando…';
  if (row.status === 'searching') return row.searchingIn ? `${row.manual ? 'Leyendo' : 'Buscando en'} ${row.searchingIn}…` : 'Buscando…';
  if (match) return [match.source.name, `${match.count} ${itemsNoun(subject.type, match.count)}`, row.manual ? 'elegido a mano' : ''].filter(Boolean).join(' · ');
  if (row.status === 'queued') return 'En cola';
  if (row.noChapters) return `Sin ${itemsNoun(subject.type)}: no sirve`;
  if (row.error) return row.error;
  if (row.stopped) return 'Sin buscar';
  return row.failures.length ? failureText(row.failures) : 'Sin alternativa';
}

/** One line under the row: something to know before migrating it. */
function RowNote({ icon: Icon, error, action, children }: { icon: LucideIcon; error?: boolean; action?: ReactNode; children: ReactNode }) {
  return (
    <div className={cn('mt-1 mr-3 flex items-center gap-2 text-[12.5px] leading-snug sm:mr-4', error ? 'text-(--md-error)' : 'text-(--md-on-surface)', !action && 'pb-1')}>
      <Icon size={16} aria-hidden className={cn('shrink-0', !error && 'text-(--md-tertiary)')} />
      <span className="min-w-0 flex-1 break-words">{children}</span>
      {action}
    </div>
  );
}

const COVER_BOX = 'relative block h-[72px] w-12 shrink-0 overflow-hidden rounded-lg';

/** A cover that opens the detail screen of its title. */
function CoverButton({ title, cover, headers, sourceId, label, onOpen }: { title: string; cover?: string; headers?: Record<string, string>; sourceId: string; label: string; onOpen: () => void }) {
  return (
    <button type="button" aria-label={label} onPointerDown={m3Ripple} onClick={onOpen} className={cn(COVER_BOX, 'm3-state-layer m3-press text-white')}>
      <Cover url={cover} headers={headers} sourceId={sourceId} title={title} className="absolute inset-0 h-full w-full" />
    </button>
  );
}

/** Holds the place of the new cover: waiting, searching, or nothing usable found. With `onRetry`, a button to search again. */
function NoCover({ row, onRetry }: { row: Row; onRetry?: () => void }) {
  const box = cn(COVER_BOX, 'flex! items-center justify-center', row.status === 'searching' ? 'k-skeleton' : 'bg-(--md-surface-container-low)');
  if (onRetry) {
    return (
      <button type="button" aria-label={`${row.stopped ? 'Buscar' : 'Volver a buscar'} «${row.subject.title}»`} onPointerDown={m3Ripple} onClick={onRetry} className={cn(box, 'm3-state-layer m3-press text-(--md-primary)')}>
        <RotateCcw size={20} aria-hidden />
      </button>
    );
  }
  const Icon = row.status !== 'done' ? null : row.noChapters || row.error ? CircleAlert : SearchX;
  return (
    <span aria-hidden className={cn(box, 'text-(--md-on-surface-variant)')}>
      {Icon && <Icon size={18} />}
    </span>
  );
}

/** «Incluir»: takes a row under review into the migration, or out of it again. */
function IncludeToggle({ title, checked, disabled, onChange }: { title: string; checked: boolean; disabled: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={`Incluir «${title}»`}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        // `after` stretches the 36px chip to a 48px touch target.
        'relative inline-flex h-9 shrink-0 items-center gap-1.5 rounded-lg border px-3 text-[13px] font-medium transition-colors after:absolute after:-inset-x-px after:-inset-y-[7px] disabled:opacity-40',
        checked ? 'border-transparent bg-(--md-primary)/18 text-(--md-primary)' : 'border-(--md-outline) text-(--md-on-surface) hover:bg-(--md-on-surface)/8',
      )}
    >
      {checked && <Check size={14} aria-hidden className="m3-pop -ml-0.5" />}
      Incluir
    </button>
  );
}

/** «Omitidos (2)»: the titles sent away with «No migrar», folded under the list, each with a way back. */
function OmittedGroup({ rows, sourceName, locked, onRestore }: { rows: Row[]; sourceName: (sourceId: string) => string; locked: boolean; onRestore: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return (
    // The list hangs right from the section: inside a plain `div`, Android's tree may not hear that it opened.
    <div className="mx-auto w-full max-w-[920px] px-4 pb-6">
      <section aria-label="Omitidos" className="overflow-hidden rounded-3xl bg-(--md-surface-container-low)">
        <button
          type="button"
          id={OMITTED_ID}
          aria-expanded={open}
          aria-controls={id}
          onPointerDown={m3Ripple}
          onClick={() => setOpen((o) => !o)}
          className="m3-state-layer flex min-h-14 w-full items-center gap-4 px-4 text-left text-[15px] text-(--md-on-surface)"
        >
          <span className="flex-1">Omitidos ({rows.length})</span>
          <ChevronDown size={20} aria-hidden className={cn('m3-spring shrink-0 text-(--md-on-surface-variant) transition-[rotate]', open && 'rotate-180')} />
        </button>
        {/* Hidden, not removed: Android's accessibility tree can miss what is added later. */}
        <ul id={id} hidden={!open} className={cn('pb-2', open && 'animate-fade-up')}>
          {rows.map(({ subject }) => (
            <li key={subject.mediaId} className="flex min-h-14 items-center gap-3 py-1 pr-2 pl-4">
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-[14.5px] text-(--md-on-surface)">{subject.title}</span>
                <span className="truncate text-[12.5px] text-(--md-on-surface-variant)">{sourceName(subject.sourceId)}</span>
              </span>
              <M3Button icon={RotateCcw} disabled={locked} onClick={() => onRestore(subject.mediaId)} label={`Recuperar «${subject.title}»`}>
                Recuperar
              </M3Button>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

interface RowMenuItem {
  label: string;
  icon: LucideIcon;
  onClick: () => void;
}

/** Overflow menu of one row; its button names the title, unlike `M3Menu`. */
function RowMenu({ title, items, disabled, busy }: { title: string; items: RowMenuItem[]; disabled?: boolean; busy?: boolean }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuId = useId();

  /** Closes it; `refocus` gives focus back to the ⋮ button (keyboard and Back, not a tap elsewhere). */
  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) ref.current?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
  };

  // Opened: focus on its first item, so screen readers and keyboards land inside it.
  useEffect(() => {
    if (open) menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [open]);

  // Outside the list, so neither the list nor the action bar cut it. It follows its button, which moves when the
  // rows above change while others are searched, and closes if the button leaves the screen.
  useLayoutEffect(() => {
    const menu = menuRef.current;
    if (!open || !menu) return;
    let frame = 0;
    let last = '';
    const place = () => {
      const button = ref.current?.getBoundingClientRect();
      const list = ref.current?.closest('.k-scroll')?.getBoundingClientRect();
      if (!button || (list && (button.bottom <= list.top || button.top >= list.bottom))) return setOpen(false);
      const { offsetWidth: width, scrollHeight: height } = menu;
      const now = [button.top, button.right, width, height, window.innerWidth, window.innerHeight].join();
      if (now !== last) {
        last = now;
        // `--safe-bottom` may be an `env()`: only a property that takes it gives its pixels.
        const safeBottom = parseFloat(getComputedStyle(menu).scrollMarginBottom) || 0;
        const spot = placeMenu(button, height, { top: ref.current?.closest('section')?.getBoundingClientRect().top ?? 0, bottom: window.innerHeight - safeBottom });
        menu.style.maxHeight = `${spot.maxHeight}px`;
        menu.style.top = `${spot.top}px`;
        menu.style.left = `${Math.max(8, button.right - 4 - width)}px`;
      }
      frame = window.requestAnimationFrame(place);
    };
    place();
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  const onMenuKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const entries = [...(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? [])];
    const at = entries.indexOf(document.activeElement as HTMLElement);
    const go = (i: number) => {
      e.preventDefault();
      entries[(i + entries.length) % entries.length]?.focus();
    };
    if (e.key === 'ArrowDown') go(at + 1);
    else if (e.key === 'ArrowUp') go(at - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(entries.length - 1);
    else if (e.key === 'Tab') close(true);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const at = e.target as Node;
      if (!ref.current?.contains(at) && !menuRef.current?.contains(at)) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [open]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  // Also Escape (see `MigrationHost`).
  useBackHandler(open, BACK_PRIORITY.MODAL, () => {
    close(true);
    return true;
  });

  return (
    <div ref={ref} className="shrink-0">
      <M3IconButton
        icon={EllipsisVertical}
        label={`Opciones de «${title}»`}
        spinning={busy}
        disabled={disabled}
        menu={{ open, id: menuId }}
        onClick={() => setOpen((o) => !o)}
      />
      {open &&
        createPortal(
          <div
            ref={menuRef}
            id={menuId}
            role="menu"
            aria-label={`Opciones de «${title}»`}
            onKeyDown={onMenuKey}
            style={{ scrollMarginBottom: 'var(--safe-bottom)' }}
            className="k-scroll fixed z-40 w-max max-w-[calc(100vw-16px)] min-w-56 overflow-y-auto overscroll-contain rounded-lg bg-(--md-surface-container) py-2 shadow-float"
          >
            {items.map((it) => (
              <button
                key={it.label}
                type="button"
                role="menuitem"
                tabIndex={-1}
                onClick={() => {
                  // Focus goes back to the button first, so what the option opens can return there.
                  close(true);
                  it.onClick();
                }}
                className="flex min-h-12 w-full items-center gap-3 px-4 py-1.5 text-left text-[14.5px] text-(--md-on-surface) outline-none hover:bg-(--md-on-surface)/8 focus-visible:bg-(--md-on-surface)/12"
              >
                <it.icon size={19} className="shrink-0 text-(--md-on-surface-variant)" aria-hidden />
                <span className="min-w-0">{it.label}</span>
              </button>
            ))}
          </div>,
          document.body,
        )}
    </div>
  );
}
