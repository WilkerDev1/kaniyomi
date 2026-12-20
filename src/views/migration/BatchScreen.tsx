/**
 * Mass migration (Mihon «Migrar» with several titles selected).
 *
 *   config → which sources, in which order, what to carry and how to search.
 *   list   → one row per title: the old one, an arrow and what the smart search found. When every
 *            row is done, «Migrar» / «Copiar» apply them one after another.
 *
 * Rendered full-screen by `MigrationHost`, which hides it (keeping it mounted) while a title is
 * previewed with `previewFromMigration`; `active` is then false so Back goes to the preview.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { ArrowRight, ArrowRightLeft, Check, ChevronDown, CircleAlert, ChevronRight, ChevronUp, Copy, EllipsisVertical, GripVertical, Gauge, Languages, ListOrdered, Pin, Search, SearchX, Settings2, Trash2, TriangleAlert, X, type LucideIcon } from 'lucide-react';
import type { ChapterOrEpisode, ExtensionMeta, MediaItem, MediaType } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api } from '@/lib/api';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { cn } from '@/lib/cn';
import { usePreference } from '@/lib/preferences';
import {
  CONFIDENT_MATCH,
  SAME_TITLE,
  applyMigration,
  describeOutcome,
  errorMessage,
  findMatch,
  gated,
  hasNewChapters,
  hasWarnings,
  latestNumber,
  lastReadNumber,
  migrationFlagsStore,
  migrationPrefsStore,
  orderSources,
  planMigration,
  previewFromMigration,
  titleSimilarity,
  useMigrationStore,
  type MatchResult,
  type MigrationFlags,
  type MigrationMode,
  type MigrationOutcome,
  type MigrationSearchPrefs,
  type MigrationSubject,
} from '@/lib/migration';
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
import { LinearProgress, Notice, itemsNoun, itemsNounOf, recordMigrated, reducedMotionNow, useAppear, useSourceLabel } from './common';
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
  return (
    <div data-no-tab-swipe className="absolute inset-0 z-[5] flex flex-col bg-(--md-surface)">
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
  return (
    <div className={cn('flex min-h-0 flex-1 flex-col', appear.className)} onAnimationEnd={appear.onAnimationEnd}>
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
  const { extensions, extensionsLoading } = useApp();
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
    for (const type of types) {
      const candidates = extensions.filter(
        (e) => isEnabled(e) && e.type === type && (langs.includes(langKey(e.lang)) || pinned.includes(e.id)) && !(hideNsfw && e.nsfw),
      );
      map.set(type, orderSources(candidates, { order: prefs.order, excluded: [] }, pinned));
    }
    return map;
  }, [types, extensions, langs, pinned, hideNsfw, prefs.order]);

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
  const progressLabel = types.length > 1 ? 'Progreso' : allAnime ? 'Progreso de visionado' : 'Progreso de lectura';
  const loading = extensionsLoading && extensions.length === 0;

  const noun = itemsNounOf(types);
  const anyAnime = types.includes('anime');
  const advanced = [
    extra.trim() && `«${extra.trim()}»`,
    prefs.hideUnmatched && 'Ocultar sin coincidencia',
    prefs.onlyWithNewChapters && `Solo con ${noun} nuevos`,
    prefs.deep && 'Búsqueda avanzada',
    prefs.preferMoreChapters && `Más ${noun}`,
    flags.deleteDownloads && 'Borrar descargas',
  ].filter(Boolean) as string[];

  return (
    <>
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
                {progressLabel}
              </FilterChip>
              <FilterChip selected={flags.bookmarks} onClick={() => setFlag('bookmarks', !flags.bookmarks)}>
                Marcadores
              </FilterChip>
              <FilterChip selected={flags.category} onClick={() => setFlag('category', !flags.category)}>
                Categoría
              </FilterChip>
              <FilterChip selected={flags.trackers} onClick={() => setFlag('trackers', !flags.trackers)}>
                Trackers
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
                        <span className={cn('truncate text-[13px]', on ? 'text-(--md-on-surface-variant)' : 'text-(--md-error)')}>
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
                <span className="truncate text-[13px] text-(--md-on-surface-variant)">{advanced.length ? advanced.join(' · ') : 'Búsqueda, filtros y descargas'}</span>
              </span>
              <ChevronDown size={20} aria-hidden className={cn('m3-spring shrink-0 text-(--md-on-surface-variant) transition-[rotate]', moreOpen && 'rotate-180')} />
            </button>
            {moreOpen && (
              <div id="batch-more" className="animate-fade-up pb-2">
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
                  title={`Solo con ${noun} nuevos`}
                  subtitle={`Quita los que no tengan nada sin ${allAnime ? 'ver' : anyAnime ? 'leer o ver' : 'leer'}`}
                  checked={prefs.onlyWithNewChapters}
                  onChange={(v) => setPrefs({ onlyWithNewChapters: v })}
                />
                <SwitchRow title="Búsqueda avanzada" subtitle="Prueba también variantes del título" checked={prefs.deep} onChange={(v) => setPrefs({ deep: v })} />
                <SwitchRow
                  title={`Elegir la fuente con más ${noun}`}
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
            )}
          </section>
        </div>
      </div>
      <div className="m3-safe-bottom shrink-0 bg-(--md-surface-container)">
        <div className="mx-auto flex w-full max-w-[920px] items-center gap-3 px-4 py-3">
          <span role="status" className={cn('min-w-0 flex-1 text-[13px]', missingType ? 'text-(--md-error)' : 'text-(--md-on-surface-variant)')}>
            {missingType ? `Elige al menos una fuente de ${typeNoun(missingType)}` : plural(selectedCount, 'fuente', 'fuentes')}
          </span>
          <M3Button variant="filled" icon={Search} disabled={Boolean(missingType) || loading} onClick={start} label="Iniciar la búsqueda">
            Buscar
          </M3Button>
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
  useBackHandler(true, BACK_PRIORITY.DETAIL + 8, () => {
    onClose();
    return true;
  });
  return (
    <div
      role="dialog"
      aria-modal="true"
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
          <div className="flex flex-wrap items-center gap-2 px-4 pb-2">
            <M3Button variant="tonal" onClick={() => onSelect('all')} label={`Seleccionar todas las fuentes de ${typeNoun(type)}`}>
              Todas
            </M3Button>
            <M3Button variant="tonal" disabled={!sources.some((x) => pinned.includes(x.id))} onClick={() => onSelect('pinned')} label={`Seleccionar solo las fuentes fijadas de ${typeNoun(type)}`}>
              Solo fijadas
            </M3Button>
            <M3Button onClick={() => onSelect('none')} label={`No seleccionar ninguna fuente de ${typeNoun(type)}`}>
              Ninguna
            </M3Button>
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
                    className={cn('flex h-16 w-11 shrink-0 touch-none items-center justify-center text-(--md-on-surface-variant)', dragging ? 'cursor-grabbing' : 'cursor-grab')}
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
                    <span className={cn('shrink-0 transition-opacity', !on && 'opacity-50')}>
                      <SourceGlyph ext={s} />
                    </span>
                    <span className={cn('flex min-w-0 flex-1 flex-col gap-0.5', !on && 'opacity-60')}>
                      <span className="flex items-center gap-1.5 truncate text-[15px] text-(--md-on-surface)">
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

interface Row {
  subject: MigrationSubject;
  status: 'queued' | 'searching' | 'done';
  /** Source being searched, or read after a manual pick. */
  searchingIn?: string;
  match: MatchResult | null;
  /** Why the search or the migration of this row failed. */
  error?: string;
  /** Picked by hand. */
  manual?: boolean;
  /** The pick has no chapters, so nothing could be carried. */
  noChapters?: boolean;
  /** Last chapter / episode read, -1 if none; undefined while loading. */
  lastRead?: number;
  /** Being migrated alone («Migrar ahora»). */
  busy?: boolean;
  /** Why it was not applied though the search had found it (the match lost its chapters meanwhile). */
  review?: string;
}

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
  /** Every title went through: the check shows briefly before the screen closes. */
  finished?: boolean;
  /** Done, and these need reading: the dialog stays until «Cerrar». */
  warned?: Warned[];
  /** Titles that went through. */
  ok?: number;
}

function BatchList({ subjects, settings, active, onClose }: { subjects: MigrationSubject[]; settings: RunSettings; active: boolean; onClose: () => void }) {
  const { toast, bumpData } = useApp();
  const label = useSourceLabel();
  const [rows, setRows] = useState<Row[]>(() => subjects.map((subject) => ({ subject, status: 'queued', match: null })));
  const [hidden, setHidden] = useState({ unmatched: 0, noNew: 0 });
  const [manualFor, setManualFor] = useState<string | null>(null);
  /** Same as `manualFor`, for the searches running in the background. */
  const manualOpen = useRef<string | null>(null);
  manualOpen.current = manualFor;
  const [confirmStop, setConfirmStop] = useState(false);
  const [confirmMode, setConfirmMode] = useState<MigrationMode | null>(null);
  const [run, setRun] = useState<Run | null>(null);
  /** «No migrar» on a finished row can be undone from the snackbar. */
  const [skipped, setSkipped] = useState<{ row: Row; index: number } | null>(null);

  const controllers = useRef(new Map<string, AbortController>());
  const removed = useRef(new Set<string>());
  const manualIds = useRef(new Set<string>());
  const lastRead = useRef(new Map<string, Promise<number>>());
  const stopRun = useRef(false);
  const mounted = useRef(true);
  const reported = useRef(false);
  const closed = useRef(false);

  useBackHandler(active && !manualFor, BACK_PRIORITY.DETAIL + 6, () => {
    setConfirmStop(true);
    return true;
  });

  const patch = useCallback((id: string, p: Partial<Row> | ((r: Row) => Partial<Row>)) => {
    setRows((rs) => rs.map((r) => (r.subject.mediaId === id ? { ...r, ...(typeof p === 'function' ? p(r) : p) } : r)));
  }, []);

  const drop = useCallback((id: string) => {
    removed.current.add(id);
    controllers.current.get(id)?.abort();
    controllers.current.delete(id);
    setRows((rs) => rs.filter((r) => r.subject.mediaId !== id));
    // Its manual search would stay open over nothing, and keep Back from reaching the list.
    setManualFor((m) => (m === id ? null : m));
  }, []);

  useEffect(() => {
    if (manualFor && !rows.some((r) => r.subject.mediaId === manualFor)) setManualFor(null);
  }, [rows, manualFor]);

  /* ── Search: two titles at a time ── */
  useEffect(() => {
    let live = true;
    mounted.current = true;
    const byId = new Map(subjects.map((s) => [s.mediaId, s]));

    for (const s of subjects) {
      const p = lastReadNumber(s.mediaId);
      lastRead.current.set(s.mediaId, p);
      void p.then((n) => live && patch(s.mediaId, { lastRead: n }));
    }

    const searchOne = async (subject: MigrationSubject) => {
      const id = subject.mediaId;
      if (removed.current.has(id) || manualIds.current.has(id)) return;
      const controller = new AbortController();
      const { signal } = controller;
      controllers.current.set(id, controller);
      patch(id, { status: 'searching', searchingIn: undefined, error: undefined });
      try {
        const sources = (settings.sourcesByType.get(subject.type) ?? []).filter((s) => s.id !== subject.sourceId);
        let match: MatchResult | null = null;
        let error: string | undefined;
        try {
          match = await findMatch(subject, sources, {
            deep: settings.deep,
            extra: settings.extra,
            preferMoreChapters: settings.preferMoreChapters,
            signal,
            onSource: (source) => {
              if (!signal.aborted && live) patch(id, { searchingIn: source.name });
            },
          });
        } catch (err) {
          error = errorMessage(err);
        }
        if (signal.aborted || !live) return;
        // The user is choosing by hand right now: the row stays, whatever was found.
        const choosing = () => manualOpen.current === id || manualIds.current.has(id);
        if (choosing()) {
          if (!manualIds.current.has(id)) patch(id, { status: 'done', match, error, searchingIn: undefined });
          return;
        }
        if (!match && !error && settings.hideUnmatched) {
          setHidden((h) => ({ ...h, unmatched: h.unmatched + 1 }));
          drop(id);
          return;
        }
        if (match && settings.onlyWithNewChapters) {
          const last = await (lastRead.current.get(id) ?? lastReadNumber(id));
          if (signal.aborted || !live) return;
          if (choosing()) {
            if (!manualIds.current.has(id)) patch(id, { status: 'done', match, error, searchingIn: undefined });
            return;
          }
          // Unnumbered chapters, or nothing read: it cannot be told, so it stays.
          if (!hasNewChapters(match.latest, last)) {
            setHidden((h) => ({ ...h, noNew: h.noNew + 1 }));
            drop(id);
            return;
          }
        }
        patch(id, { status: 'done', match, error, searchingIn: undefined });
      } finally {
        if (controllers.current.get(id) === controller) controllers.current.delete(id);
      }
    };

    const queue = subjects.map((s) => s.mediaId);
    const worker = async () => {
      for (let id = queue.shift(); id !== undefined && live; id = queue.shift()) {
        const subject = byId.get(id);
        if (subject) await searchOne(subject);
      }
    };
    // Counted before starting: each worker takes a title from the queue as soon as it starts.
    const workers = Math.min(CONCURRENT_TITLES, queue.length);
    for (let i = 0; i < workers; i++) void worker();

    return () => {
      live = false;
      mounted.current = false;
      stopRun.current = true;
      controllers.current.forEach((c) => c.abort());
      controllers.current.clear();
    };
    // The run is fixed once it starts: `subjects` and `settings` do not change under it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ── Empty list: nothing left to do ── */
  useEffect(() => {
    // While «Migrar» runs it closes the screen itself, after its «Listo».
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
    controllers.current.get(id)?.abort();
    const controller = new AbortController();
    controllers.current.set(id, controller);
    patch(id, { status: 'searching', manual: true, searchingIn: source.name, match: null, error: undefined, noChapters: false, review: undefined });
    try {
      const chapters: ChapterOrEpisode[] = await gated(source.id, () => api().getChaptersOrEpisodes(source.id, item.url), controller.signal);
      if (controller.signal.aborted || !mounted.current) return;
      if (!chapters.length) patch(id, { status: 'done', noChapters: true, searchingIn: undefined });
      else
        patch(id, {
          status: 'done',
          searchingIn: undefined,
          match: { source, item: { ...item, type: item.type ?? source.type }, score: titleSimilarity(subject.title, item.title), chapters, latest: latestNumber(chapters) },
        });
    } catch (err) {
      if (!controller.signal.aborted && mounted.current) patch(id, { status: 'done', searchingIn: undefined, error: errorMessage(err) });
    } finally {
      if (controllers.current.get(id) === controller) controllers.current.delete(id);
    }
  };

  /* ── Applying ── */
  /** Said on a row whose match has no chapters by the time it is applied: it is kept, not applied. */
  const lostChapters = (row: Row, match: MatchResult) =>
    `${match.source.name} ya no lista ${itemsNoun(row.subject.type)} de este título. Revísalo o búscalo a mano.`;

  const migrateOne = async (row: Row, mode: MigrationMode) => {
    const match = row.match;
    if (!match) return;
    const id = row.subject.mediaId;
    patch(id, { busy: true, error: undefined, review: undefined });
    const controller = new AbortController();
    controllers.current.set(`apply:${id}`, controller);
    try {
      // The search already read the chapters: no need to ask the source again.
      const plan = await planMigration(row.subject, match.item, controller.signal, { chapters: match.chapters });
      // «Detener» or leaving the screen while it was reading: nothing has been written, so stop here.
      if (controller.signal.aborted || !mounted.current) return;
      if (!plan.chapters.length) {
        patch(id, { busy: false, review: lostChapters(row, match) });
        return;
      }
      const outcome = await applyMigration(plan, migrationFlagsStore.get(), mode);
      reported.current = true;
      await recordMigrated([{ outcome, chapters: plan.chapters }]);
      toast(describeOutcome(outcome, match.source.name), hasWarnings(outcome) ? 'info' : 'success');
      drop(id);
    } catch (err) {
      if (controller.signal.aborted) return;
      const message = errorMessage(err);
      toast(`«${row.subject.title}» no se ${mode === 'migrate' ? 'migró' : 'copió'}: ${message}`, 'error');
      if (mounted.current) patch(id, { busy: false, error: message });
    } finally {
      if (controllers.current.get(`apply:${id}`) === controller) controllers.current.delete(`apply:${id}`);
      bumpData();
    }
  };

  const migrateAll = async (mode: MigrationMode) => {
    setConfirmMode(null);
    const todo = rows.filter((r) => r.match && !r.busy);
    if (!todo.length) return;
    stopRun.current = false;
    const flags = migrationFlagsStore.get();
    let ok = 0;
    const failed: Array<{ title: string; message: string }> = [];
    /** Kept for review: the match had no chapters any more when it was applied. */
    let held = 0;
    const warned: Warned[] = [];
    const done: Array<{ outcome: MigrationOutcome; chapters: ChapterOrEpisode[] }> = [];
    for (let i = 0; i < todo.length && !stopRun.current; i++) {
      const row = todo[i];
      const match = row.match!;
      const id = row.subject.mediaId;
      setRun((r) => ({ mode, index: i, total: todo.length, title: row.subject.title, stopping: r?.stopping ?? false }));
      try {
        // The search already read the chapters: no need to ask the source again.
        const plan = await planMigration(row.subject, match.item, undefined, { chapters: match.chapters });
        // «Detener» while it was reading: nothing of this title has been written yet.
        if (stopRun.current || !mounted.current) break;
        if (!plan.chapters.length) {
          // Replacing the title with one without chapters would lose it (and maybe its downloads).
          held++;
          patch(id, { review: lostChapters(row, match) });
          continue;
        }
        const outcome = await applyMigration(plan, flags, mode);
        ok++;
        done.push({ outcome, chapters: plan.chapters });
        if (hasWarnings(outcome)) warned.push({ title: row.subject.title, lines: describeWarnings(outcome) });
        drop(id);
      } catch (err) {
        const message = errorMessage(err);
        failed.push({ title: row.subject.title, message });
        if (mounted.current) patch(id, { error: message });
      }
    }
    const left = todo.length - ok - failed.length - held;
    await recordMigrated(done);
    bumpData();
    reported.current = true;
    const clean = !failed.length && !left && !held;

    const verb = mode === 'migrate' ? (ok === 1 ? 'migrado' : 'migrados') : ok === 1 ? 'copiado' : 'copiados';
    const parts = [`${plural(ok, 'título', 'títulos')} ${verb}`];
    if (warned.length) parts.push(`${warned.length} con avisos`);
    if (failed.length) parts.push(`${failed.length} con error`);
    if (held) parts.push(`${held} por revisar`);
    if (left) parts.push(`${left} sin hacer`);
    let message = parts.join(' · ');
    if (failed.length) message += `. «${failed[0].title}»: ${failed[0].message}`;
    // With warnings, «Listo» says it all and stays open: no toast on top of it, unless something failed.
    if (!warned.length || failed.length || !mounted.current) toast(message, failed.length ? 'error' : warned.length || held ? 'info' : 'success');

    if (warned.length && mounted.current) {
      // Stays until «Cerrar»: the warnings are read there.
      setRun((r) => (r ? { ...r, index: r.total, finished: true, warned, ok } : r));
      return;
    }
    if (clean && mounted.current) {
      // A short check before the screen goes away.
      setRun((r) => (r ? { ...r, index: r.total, finished: true, ok } : r));
      await new Promise((resolve) => window.setTimeout(resolve, reducedMotionNow() ? 300 : 800));
    }
    if (mounted.current) setRun(null);
    // Failed, held or untouched rows stay, so they can be retried or reviewed.
    if (clean && mounted.current) {
      closed.current = true;
      onClose();
    }
  };

  /** «Cerrar» on a «Listo» with warnings. */
  const closeSummary = () => {
    setRun(null);
    if (rows.length === 0) {
      closed.current = true;
      onClose();
    }
  };

  const skip = (row: Row) => {
    const index = rows.findIndex((r) => r.subject.mediaId === row.subject.mediaId);
    // Only a finished row can come back as it was; one still searching would need a new search.
    setSkipped(row.status === 'done' && rows.length > 1 ? { row, index } : null);
    drop(row.subject.mediaId);
  };
  const undoSkip = () => {
    if (!skipped) return;
    const { row, index } = skipped;
    removed.current.delete(row.subject.mediaId);
    setRows((rs) => (rs.some((r) => r.subject.mediaId === row.subject.mediaId) ? rs : [...rs.slice(0, index), row, ...rs.slice(index)]));
    setSkipped(null);
  };

  const stopAll = () => {
    stopRun.current = true;
    setRun((r) => (r ? { ...r, stopping: true } : r));
  };

  /* ── Derived ── */
  const done = rows.filter((r) => r.status === 'done').length;
  const allDone = done === rows.length;
  const matched = rows.filter((r) => r.match);
  const doubtfulRows = matched.filter((r) => r.match!.score < CONFIDENT_MATCH || r.review);
  const doubtful = doubtfulRows.length;
  const noMatch = rows.length - matched.length;
  const busy = run !== null || rows.some((r) => r.busy);
  const canApply = allDone && matched.length > 0 && !busy;
  const manualRow = manualFor ? rows.find((r) => r.subject.mediaId === manualFor) : undefined;
  /** The manual search asks the same sources as the automatic one, in the same order. */
  const manualSources = useMemo(
    () => (manualRow ? (settings.sourcesByType.get(manualRow.subject.type) ?? []).filter((s) => s.id !== manualRow.subject.sourceId) : undefined),
    [manualRow, settings.sourcesByType],
  );
  const hiddenTotal = hidden.unmatched + hidden.noNew;
  const flags = useMigrationStore(migrationFlagsStore);
  const carried = [flags.progress && 'progreso', flags.bookmarks && 'marcadores', flags.category && 'categoría', flags.trackers && 'trackers'].filter(Boolean) as string[];

  const statusText = rows.length === 0
    ? ''
    : !allDone
    ? `Buscando… ${done} de ${rows.length}`
    : matched.length === 0
      ? 'Ningún título tiene alternativa'
      : [plural(matched.length, 'encontrado', 'encontrados'), noMatch && `${noMatch} sin alternativa`, doubtful && `${doubtful} por revisar`].filter(Boolean).join(' · ');

  /** «Revisar»: takes the user to the first doubtful row. */
  const review = () => {
    setConfirmMode(null);
    const first = doubtfulRows[0];
    if (!first) return;
    window.requestAnimationFrame(() => {
      const el = document.getElementById(rowDomId(first.subject.mediaId));
      el?.scrollIntoView({ block: 'center', behavior: reducedMotionNow() ? 'auto' : 'smooth' });
      el?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
    });
  };

  return (
    <>
      <M3TopBar title="Migración masiva" subtitle={plural(rows.length, 'título', 'títulos')} onBack={() => setConfirmStop(true)} />

      <div className="shrink-0">
        <div className="mx-auto w-full max-w-[920px] px-4 pb-3">
          <p role="status" aria-live="polite" className="text-[13px] text-(--md-on-surface-variant) tabular-nums">
            {statusText}
            {hiddenTotal > 0 && ` · ${plural(hiddenTotal, 'oculto', 'ocultos')}`}
          </p>
          <LinearProgress
            value={rows.length ? done / rows.length : 0}
            label="Títulos buscados"
            className={cn('mt-2 transition-opacity duration-300', allDone && 'opacity-0')}
          />
        </div>
      </div>

      <div className="k-scroll min-h-0 flex-1 overflow-y-auto">
        <ul aria-label="Títulos a migrar" className="mx-auto w-full max-w-[920px] pb-6">
          {rows.map((row, i) => (
            <RowItem
              key={row.subject.mediaId}
              index={i}
              row={row}
              sourceName={label(row.subject.sourceId).name}
              locked={run !== null}
              onManual={() => setManualFor(row.subject.mediaId)}
              onSkip={() => skip(row)}
              onApply={(mode) => void migrateOne(row, mode)}
            />
          ))}
        </ul>
      </div>

      {/* One primary action: Migrar. Copiar stays beside it, quieter. */}
      <div className="m3-safe-bottom shrink-0 bg-(--md-surface-container)">
        <div className="mx-auto flex w-full max-w-[920px] items-center justify-end gap-2 px-4 py-3">
          <M3Button icon={Copy} disabled={!canApply} onClick={() => setConfirmMode('copy')} label="Copiar los títulos encontrados">
            Copiar
          </M3Button>
          <M3Button variant="filled" icon={ArrowRightLeft} disabled={!canApply} onClick={() => setConfirmMode('migrate')} label="Migrar los títulos encontrados">
            {canApply ? `Migrar ${matched.length}` : 'Migrar'}
          </M3Button>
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
        open={skipped !== null && run === null}
        message={skipped ? `«${skipped.row.subject.title}» no se migrará` : ''}
        action={{ label: 'Deshacer', onClick: undoSkip }}
        onClose={() => setSkipped(null)}
        className="mb-[72px]"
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
        <p>{allDone ? 'Se pierden los resultados. No se migra ningún título.' : 'Se cancela la búsqueda. No se migra ningún título.'}</p>
      </M3Dialog>

      <M3Dialog
        open={confirmMode !== null}
        onClose={() => setConfirmMode(null)}
        title={`¿${confirmMode === 'copy' ? 'Copiar' : 'Migrar'} ${plural(matched.length, 'título', 'títulos')}?`}
        actions={
          <>
            {doubtful > 0 && (
              <M3Button onClick={review} className="mr-auto">
                Revisar
              </M3Button>
            )}
            <M3Button onClick={() => setConfirmMode(null)}>Cancelar</M3Button>
            <M3Button variant="filled" onClick={() => confirmMode && void migrateAll(confirmMode)}>
              {confirmMode === 'copy' ? 'Copiar' : 'Migrar'}
            </M3Button>
          </>
        }
      >
        <div className="flex flex-col gap-3">
          <p>
            {confirmMode === 'copy' ? 'Se añaden desde la nueva fuente; los originales se quedan.' : 'Pasan a la nueva fuente y salen de la anterior.'}{' '}
            {carried.length ? `Con ${carried.join(', ')}.` : 'Sin progreso, marcadores, categoría ni trackers.'}
          </p>
          {confirmMode === 'migrate' && flags.deleteDownloads && (
            <Notice tone="info" icon={Trash2}>
              Se borran las descargas de la fuente anterior.
            </Notice>
          )}
          {doubtful > 0 && (
            <Notice tone="warning" title={doubtful === 1 ? '1 coincidencia por revisar' : `${doubtful} coincidencias por revisar`}>
              Su título no coincide del todo. Compruébalas con «Revisar».
            </Notice>
          )}
          {noMatch > 0 && <p className="text-[13px]">{plural(noMatch, 'título sin alternativa no cambia', 'títulos sin alternativa no cambian')}.</p>}
        </div>
      </M3Dialog>

      <M3Dialog
        open={run !== null}
        onClose={run?.warned ? closeSummary : run?.finished ? () => undefined : stopAll}
        title={run?.finished ? 'Listo' : run?.mode === 'copy' ? 'Copiando…' : 'Migrando…'}
        actions={
          run?.warned ? (
            <M3Button variant="filled" onClick={closeSummary}>
              Cerrar
            </M3Button>
          ) : run?.finished ? (
            <span />
          ) : (
            <M3Button onClick={stopAll} disabled={run?.stopping}>
              {run?.stopping ? 'Deteniendo…' : 'Detener'}
            </M3Button>
          )
        }
      >
        {run &&
          (run.warned ? (
            <WarnedSummary mode={run.mode} ok={run.ok ?? 0} warned={run.warned} />
          ) : run.finished ? (
            <div role="status" className="flex flex-col items-center gap-3 pt-1 pb-2 text-center">
              <span className="m3-pop flex size-16 items-center justify-center rounded-full bg-(--md-primary) text-(--md-on-primary)">
                <Check size={34} strokeWidth={3} aria-hidden className="m3-pop [animation-delay:120ms]" />
              </span>
              <p className="text-[16px] text-(--md-on-surface)">
                {plural(run.ok ?? run.total, 'título', 'títulos')} {run.mode === 'copy' ? ((run.ok ?? run.total) === 1 ? 'copiado' : 'copiados') : (run.ok ?? run.total) === 1 ? 'migrado' : 'migrados'}
              </p>
            </div>
          ) : (
            <div className="flex flex-col gap-3">
              <p role="status" aria-live="polite" className="flex items-baseline justify-between gap-3 text-(--md-on-surface) tabular-nums">
                <span className="min-w-0 truncate">«{run.title}»</span>
                <span className="shrink-0 text-[14px] text-(--md-on-surface-variant)">
                  {run.index + 1}/{run.total}
                </span>
              </p>
              <LinearProgress value={run.index / run.total} label={run.mode === 'copy' ? 'Copiando títulos' : 'Migrando títulos'} />
              {run.stopping && <p className="text-[13px]">Se detiene al terminar este título.</p>}
            </div>
          ))}
      </M3Dialog>
    </>
  );
}

/** The lines to show for an outcome with warnings. */
function describeWarnings(o: MigrationOutcome): string[] {
  const lines = [...o.warnings];
  // `warnings` says why; this says what it means, unless a warning already does.
  if (o.mode === 'migrate' && !o.oldRemoved && !lines.some((l) => l.includes('sigue en la biblioteca'))) lines.unshift('El título anterior sigue en tu biblioteca.');
  return lines;
}

/** «Listo» when some titles have something to tell: «2 migrados · 1 con avisos» and the warnings. */
function WarnedSummary({ mode, ok, warned }: { mode: MigrationMode; ok: number; warned: Warned[] }) {
  const [open, setOpen] = useState(false);
  const verb = mode === 'copy' ? (ok === 1 ? 'copiado' : 'copiados') : ok === 1 ? 'migrado' : 'migrados';
  return (
    <div className="flex flex-col gap-3">
      <p role="status" className="text-[16px] text-(--md-on-surface)">
        {plural(ok, 'título', 'títulos')} {verb} · {warned.length} con avisos
      </p>
      <Notice
        tone="warning"
        title={warned.length === 1 ? `«${warned[0].title}» tiene avisos` : `${warned.length} títulos tienen avisos`}
        actions={
          <M3Button onClick={() => setOpen((o) => !o)} label={open ? 'Ocultar los avisos' : 'Ver los avisos'}>
            {open ? 'Ocultar' : 'Ver avisos'}
          </M3Button>
        }
      >
        {open && warned.length === 1 && (
          <ul className="list-disc pt-1 pl-4">
            {warned[0].lines.map((line) => (
              <li key={line} className="break-words">
                {line}
              </li>
            ))}
          </ul>
        )}
        {open && warned.length > 1 && (
          <ul className="flex flex-col gap-2 pt-1">
            {warned.map((w) => (
              <li key={w.title} className="break-words">
                <span className="font-medium">«{w.title}»</span>
                <ul className="list-disc pl-4">
                  {w.lines.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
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

/* ═════════════════════ Row ═════════════════════ */

function RowItem({
  row,
  index,
  sourceName,
  locked,
  onManual,
  onSkip,
  onApply,
}: {
  row: Row;
  index: number;
  sourceName: string;
  locked: boolean;
  onManual: () => void;
  onSkip: () => void;
  onApply: (mode: MigrationMode) => void;
}) {
  const { subject, match } = row;
  const anime = subject.type === 'anime';
  const appear = useAppear(index);
  const read =
    row.lastRead === undefined ? '' : row.lastRead < 0 ? (anime ? 'Sin ver' : 'Sin leer') : `${anime ? 'Visto hasta el' : 'Leído hasta el'} ${fmtNumber(row.lastRead)}`;

  const items: RowMenuItem[] = [{ label: 'Buscar manualmente', icon: Search, onClick: onManual }];
  if (match) {
    items.push({ label: 'Migrar ahora', icon: ArrowRightLeft, onClick: () => onApply('migrate') });
    items.push({ label: 'Copiar ahora', icon: Copy, onClick: () => onApply('copy') });
  }
  items.push({ label: 'No migrar', icon: X, onClick: onSkip });

  return (
    <li
      id={rowDomId(subject.mediaId)}
      className={cn('flex items-center gap-1.5 py-2 pl-3 sm:gap-3 sm:pl-4', appear.className)}
      style={appear.style}
      onAnimationEnd={appear.onAnimationEnd}
    >
      <div className="min-w-0 flex-1">
        <TitleCard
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
            })
          }
          lines={[sourceName, read]}
        />
      </div>
      <ArrowRight size={18} className="shrink-0 text-(--md-on-surface-variant)" aria-hidden />
      <div className="min-w-0 flex-1">
        <ResultSide row={row} />
      </div>
      <RowMenu title={subject.title} items={items} disabled={locked || row.busy} busy={row.busy} />
    </li>
  );
}

function ResultSide({ row }: { row: Row }) {
  if (row.match) return <MatchSide key={`${row.match.source.id}:${row.match.item.id}`} row={row} match={row.match} />;
  return <PendingSide row={row} />;
}

/** What the search found; fades in when it arrives. */
function MatchSide({ row, match }: { row: Row; match: MatchResult }) {
  const { subject } = row;
  const appear = useAppear(0, 'animate-fade-in');
  const same = match.score >= SAME_TITLE;
  const doubtful = match.score < CONFIDENT_MATCH;
  const count = match.chapters.length;
  return (
    <div className={cn('flex flex-col gap-1', appear.className)} onAnimationEnd={appear.onAnimationEnd}>
      <TitleCard
        title={match.item.title}
        cover={match.item.thumbnailUrl}
        headers={match.item.headers}
        sourceId={match.item.sourceId}
        label={`Ver «${match.item.title}» en ${match.source.name}${doubtful ? '. Por revisar: el título no coincide del todo' : ''}`}
        warn={doubtful}
        badge={
          same ? (
            <span className="inline-flex items-center rounded-full bg-(--md-primary) px-2 py-0.5 text-[10.5px] font-medium text-(--md-on-primary)">Mismo título</span>
          ) : doubtful ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-(--md-tertiary-container) px-2 py-0.5 text-[10.5px] font-medium text-(--md-on-tertiary-container)">
              <TriangleAlert size={11} aria-hidden /> Revisar
            </span>
          ) : undefined
        }
        onOpen={() => previewFromMigration({ sourceId: match.item.sourceId, url: match.item.url, seed: match.item })}
        lines={[
          match.source.name,
          `${count} ${itemsNoun(subject.type, count)}`,
          row.manual ? 'Elegido a mano' : '',
        ]}
      />
      {row.busy && (
        <span role="status" className="flex items-center gap-1.5 px-1 text-[12px] text-(--md-on-surface-variant)">
          <Spinner size={12} /> Migrando…
        </span>
      )}
      {row.error && !row.busy && (
        <span className="flex items-start gap-1 px-1 text-[12px] text-(--md-error)">
          <CircleAlert size={13} aria-hidden className="mt-px shrink-0" />
          <span className="line-clamp-2 break-words">No se pudo: {row.error}</span>
        </span>
      )}
      {row.review && !row.busy && !row.error && (
        <span className="flex items-start gap-1 px-1 text-[12px] text-(--md-on-surface-variant)">
          <TriangleAlert size={13} aria-hidden className="mt-px shrink-0 text-amber" />
          <span className="line-clamp-3 break-words">{row.review}</span>
        </span>
      )}
    </div>
  );
}

/** Queued, searching, or nothing usable found. */
function PendingSide({ row }: { row: Row }) {
  const { subject } = row;
  let content: ReactNode;
  if (row.status === 'queued') content = <span>En cola</span>;
  else if (row.status === 'searching')
    content = <span className="line-clamp-3 break-words">{row.searchingIn ? (row.manual ? `Leyendo ${row.searchingIn}…` : `Buscando en ${row.searchingIn}…`) : 'Buscando…'}</span>;
  else if (row.noChapters)
    content = (
      <>
        <CircleAlert size={18} aria-hidden className="shrink-0 text-(--md-error)" />
        <span>Sin {itemsNoun(subject.type)}: no sirve</span>
      </>
    );
  else if (row.error)
    content = (
      <>
        <CircleAlert size={18} aria-hidden className="shrink-0 text-(--md-error)" />
        <span className="line-clamp-3 break-words">{row.error}</span>
      </>
    );
  else
    content = (
      <>
        <SearchX size={18} aria-hidden className="shrink-0" />
        <span>Sin alternativa</span>
      </>
    );

  const searching = row.status === 'searching';
  return (
    <div className="mx-auto w-full max-w-[168px] sm:max-w-none">
      <div
        className={cn(
          'flex aspect-[2/3] w-full flex-col items-center justify-center gap-2 rounded-xl p-2 text-center text-[12.5px] leading-snug text-(--md-on-surface-variant) sm:aspect-auto sm:h-24 sm:flex-row sm:justify-start sm:px-3 sm:text-left',
          searching ? 'k-skeleton' : 'bg-(--md-surface-container-low)',
        )}
      >
        {content}
      </div>
    </div>
  );
}

/** Cover and lines; vertical on phones, horizontal from `sm`. */
function TitleCard({
  title,
  cover,
  headers,
  sourceId,
  label,
  lines,
  badge,
  warn,
  onOpen,
}: {
  title: string;
  cover?: string;
  headers?: Record<string, string>;
  sourceId: string;
  label: string;
  lines: string[];
  badge?: ReactNode;
  warn?: boolean;
  onOpen: () => void;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      onPointerDown={m3Ripple}
      onClick={onOpen}
      className={cn(
        'm3-state-layer m3-press mx-auto flex w-full max-w-[168px] flex-col gap-1.5 rounded-xl p-1 text-left text-(--md-on-surface) sm:max-w-none sm:flex-row sm:items-center sm:gap-3',
        warn && 'bg-(--md-tertiary-container)/40',
      )}
    >
      <span className="relative block aspect-[2/3] w-full shrink-0 overflow-hidden rounded-lg sm:w-16">
        <Cover url={cover} headers={headers} sourceId={sourceId} title={title} className="absolute inset-0 h-full w-full" />
        {badge && <span className="absolute top-1 left-1 sm:hidden">{badge}</span>}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5 px-0.5">
        {badge && <span className="max-sm:hidden">{badge}</span>}
        <span className="line-clamp-2 text-[13.5px] leading-snug text-(--md-on-surface) sm:text-[14.5px]">{title}</span>
        {lines.filter(Boolean).map((line, i) => (
          <span key={i} className="truncate text-[12px] text-(--md-on-surface-variant)">
            {line}
          </span>
        ))}
      </span>
    </button>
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
    else if (e.key === 'Tab') close(false);
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close(true);
    };
    document.addEventListener('pointerdown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('pointerdown', onDown, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  useBackHandler(open, BACK_PRIORITY.MODAL, () => {
    close(true);
    return true;
  });

  return (
    <div ref={ref} className="relative shrink-0 self-start sm:self-center">
      <M3IconButton
        icon={EllipsisVertical}
        label={`Opciones de «${title}»`}
        spinning={busy}
        disabled={disabled}
        menu={{ open, id: menuId }}
        onClick={() => setOpen((o) => !o)}
      />
      {open && (
        <div
          ref={menuRef}
          id={menuId}
          role="menu"
          aria-label={`Opciones de «${title}»`}
          onKeyDown={onMenuKey}
          className="absolute top-11 right-1 z-30 min-w-56 overflow-hidden rounded-lg bg-(--md-surface-container) py-2 shadow-float"
        >
          {items.map((it) => (
            <button
              key={it.label}
              type="button"
              role="menuitem"
              tabIndex={-1}
              onClick={() => {
                setOpen(false);
                it.onClick();
              }}
              className="flex h-12 w-full items-center gap-3 px-4 text-left text-[14.5px] whitespace-nowrap text-(--md-on-surface) outline-none hover:bg-(--md-on-surface)/8 focus-visible:bg-(--md-on-surface)/12"
            >
              <it.icon size={19} className="text-(--md-on-surface-variant)" aria-hidden />
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
