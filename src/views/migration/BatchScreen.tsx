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
import { useCallback, useEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import { ArrowRight, ArrowRightLeft, ChevronDown, ChevronUp, Copy, EllipsisVertical, GripVertical, Pin, Search, TriangleAlert, X, type LucideIcon } from 'lucide-react';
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
  type MigrationSearchPrefs,
  type MigrationSubject,
} from '@/lib/migration';
import { Cover } from '@/components/Cover';
import { Spinner } from '@/components/ui';
import { SwitchRow, SwitchTrack } from '../settings/kit';
import { M3Button, M3Chip, M3Dialog, M3IconButton, M3TopBar, ListNote, SectionHeader, SourceGlyph, enabledLangsStore, isEnabled, langKey, langName, pinnedStore, useStore } from '../ExtensionsView';
import { itemsNoun, percent, useSourceLabel } from './common';
import { MigrationSearchScreen } from './SearchScreen';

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
        <BatchList subjects={subjects} settings={settings} active={active} onClose={onClose} />
      ) : (
        <BatchConfig subjects={subjects} active={active} onClose={onClose} onStart={setSettings} />
      )}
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

  useBackHandler(active, BACK_PRIORITY.DETAIL + 6, () => {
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

  return (
    <>
      <M3TopBar title="Migración masiva" subtitle={plural(subjects.length, 'título', 'títulos')} onBack={onClose} />
      <div className="k-scroll min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-[920px] pb-6">
          <SectionHeader>Datos a incluir</SectionHeader>
          <div className="flex flex-wrap gap-2 px-4 pb-1">
            <M3Chip selected={flags.progress} onClick={() => setFlag('progress', !flags.progress)}>
              {progressLabel}
            </M3Chip>
            <M3Chip selected={flags.bookmarks} onClick={() => setFlag('bookmarks', !flags.bookmarks)}>
              Marcadores
            </M3Chip>
            <M3Chip selected={flags.category} onClick={() => setFlag('category', !flags.category)}>
              Categoría
            </M3Chip>
            <M3Chip selected={flags.trackers} onClick={() => setFlag('trackers', !flags.trackers)}>
              Trackers
            </M3Chip>
          </div>
          <SwitchRow
            title="Borrar descargas de la fuente anterior"
            subtitle="Solo al migrar; al copiar se conservan"
            checked={flags.deleteDownloads}
            onChange={(v) => setFlag('deleteDownloads', v)}
          />

          <SectionHeader>Búsqueda</SectionHeader>
          <div className="px-4 pb-2">
            <label className="flex flex-col gap-1.5">
              <span className="text-[12.5px] font-medium text-(--md-on-surface-variant)">Palabras adicionales</span>
              <input
                value={extra}
                onChange={(e) => setExtra(e.target.value)}
                placeholder="p. ej. manhwa"
                autoCapitalize="off"
                spellCheck={false}
                className="h-12 w-full rounded-lg border border-(--md-outline-variant) bg-transparent px-3.5 text-[15px] text-(--md-on-surface) placeholder:text-(--md-on-surface-variant)/70 focus:border-(--md-primary) focus:outline-none"
              />
              <span className="text-[12px] text-(--md-on-surface-variant)">Se añaden a cada búsqueda. Solo para esta migración.</span>
            </label>
          </div>
          <SwitchRow title="Ocultar sin coincidencia" subtitle="Quita de la lista los títulos que no se encuentren" checked={prefs.hideUnmatched} onChange={(v) => setPrefs({ hideUnmatched: v })} />
          <SwitchRow
            title={`Solo con ${itemsNoun(allAnime ? 'anime' : 'manga')} nuevos`}
            subtitle={`Quita los que no tengan nada más allá de lo ${allAnime ? 'visto' : 'leído'}`}
            checked={prefs.onlyWithNewChapters}
            onChange={(v) => setPrefs({ onlyWithNewChapters: v })}
          />
          <SwitchRow title="Búsqueda avanzada" subtitle="Prueba también variantes del título" checked={prefs.deep} onChange={(v) => setPrefs({ deep: v })} />
          <SwitchRow
            title={`Elegir la fuente con más ${itemsNoun(allAnime ? 'anime' : 'manga')}`}
            subtitle="Busca en todas en vez de quedarse con la primera que coincida"
            checked={prefs.preferMoreChapters}
            onChange={(v) => setPrefs({ preferMoreChapters: v })}
          />
          {(prefs.deep || prefs.preferMoreChapters) && (
            <p className="mx-4 my-2 flex items-start gap-3 rounded-xl bg-amber/12 px-4 py-3 text-[13px] leading-relaxed text-(--md-on-surface)">
              <TriangleAlert size={18} className="mt-0.5 shrink-0 text-amber" aria-hidden />
              <span>Estas opciones son más lentas y envían más peticiones a las fuentes. Úsalas con pocas fuentes seleccionadas.</span>
            </p>
          )}

          {loading ? (
            <div className="flex justify-center py-12">
              <Spinner size={26} />
            </div>
          ) : (
            types.map((type) => (
              <PrioritySection
                key={type}
                title={types.length > 1 ? `Prioridad de fuentes de ${typeNoun(type)}` : 'Prioridad de fuentes'}
                type={type}
                sources={listed.get(type) ?? []}
                excluded={excluded}
                pinned={pinned}
                onMove={(from, to) => move(type, from, to)}
                onToggle={toggle}
                onSelect={(which) => select(type, which)}
              />
            ))
          )}
        </div>
      </div>
      <div className="shrink-0 border-t border-(--md-outline-variant) bg-(--md-surface)">
        <div className="mx-auto flex w-full max-w-[920px] items-center gap-3 px-4 py-3">
          <span role="status" className="min-w-0 flex-1 text-[13px] text-(--md-on-surface-variant)">
            {missingType ? `Elige al menos una fuente de ${typeNoun(missingType)}` : plural(selectedCount, 'fuente seleccionada', 'fuentes seleccionadas')}
          </span>
          <M3Button variant="filled" icon={ArrowRight} disabled={Boolean(missingType) || loading} onClick={start} label="Iniciar la búsqueda">
            Iniciar
          </M3Button>
        </div>
      </div>
    </>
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
}: {
  title: string;
  type: MediaType;
  sources: ExtensionMeta[];
  excluded: Set<string>;
  pinned: string[];
  onMove: (from: number, to: number) => void;
  onToggle: (id: string) => void;
  onSelect: (which: 'all' | 'none' | 'pinned') => void;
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
    <section aria-label={title}>
      <SectionHeader>{title}</SectionHeader>
      {sources.length === 0 ? (
        <ListNote>
          No hay fuentes de {typeNoun(type)} en los idiomas que usas. Instala una en Extensiones o activa más idiomas en «Filtrar idiomas».
        </ListNote>
      ) : (
        <>
          <p className="px-4 pb-1 text-[12.5px] text-(--md-on-surface-variant)">Se busca en este orden. Arrastra para cambiarlo.</p>
          <div className="flex flex-wrap gap-1 px-2 pb-1">
            <M3Button onClick={() => onSelect('all')} label={`Seleccionar todas las fuentes de ${typeNoun(type)}`}>
              Todas
            </M3Button>
            <M3Button onClick={() => onSelect('none')} label={`No seleccionar ninguna fuente de ${typeNoun(type)}`}>
              Ninguna
            </M3Button>
            <M3Button onClick={() => onSelect('pinned')} label={`Seleccionar solo las fuentes fijadas de ${typeNoun(type)}`}>
              Fijadas
            </M3Button>
          </div>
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
                    aria-label={`Buscar en ${s.name}`}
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
}

interface Run {
  mode: MigrationMode;
  index: number;
  total: number;
  title: string;
  stopping: boolean;
}

function BatchList({ subjects, settings, active, onClose }: { subjects: MigrationSubject[]; settings: RunSettings; active: boolean; onClose: () => void }) {
  const { toast, bumpData } = useApp();
  const label = useSourceLabel();
  const [rows, setRows] = useState<Row[]>(() => subjects.map((subject) => ({ subject, status: 'queued', match: null })));
  const [hidden, setHidden] = useState({ unmatched: 0, noNew: 0 });
  const [manualFor, setManualFor] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const [confirmMode, setConfirmMode] = useState<MigrationMode | null>(null);
  const [run, setRun] = useState<Run | null>(null);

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
  }, []);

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
        if (!match && !error && settings.hideUnmatched) {
          setHidden((h) => ({ ...h, unmatched: h.unmatched + 1 }));
          drop(id);
          return;
        }
        if (match && settings.onlyWithNewChapters) {
          const last = await (lastRead.current.get(id) ?? lastReadNumber(id));
          if (signal.aborted || !live) return;
          if (match.latest <= last) {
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
    if (rows.length > 0 || closed.current) return;
    closed.current = true;
    if (!reported.current && (hidden.unmatched || hidden.noNew)) {
      const parts = [];
      if (hidden.unmatched) parts.push(`${hidden.unmatched} sin coincidencia`);
      if (hidden.noNew) parts.push(`${hidden.noNew} sin ${itemsNoun(subjects[0]?.type ?? 'manga')} nuevos`);
      toast(`No queda nada que migrar: ${parts.join(', ')}`);
    }
    onClose();
  }, [rows.length, hidden, subjects, toast, onClose]);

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
    patch(id, { status: 'searching', manual: true, searchingIn: source.name, match: null, error: undefined, noChapters: false });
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
  const migrateOne = async (row: Row, mode: MigrationMode) => {
    const match = row.match;
    if (!match) return;
    const id = row.subject.mediaId;
    patch(id, { busy: true, error: undefined });
    const controller = new AbortController();
    controllers.current.set(`apply:${id}`, controller);
    try {
      const plan = await planMigration(row.subject, match.item, controller.signal);
      // «Detener» or leaving the screen while it was reading: nothing has been written, so stop here.
      if (controller.signal.aborted || !mounted.current) return;
      const outcome = await applyMigration(plan, migrationFlagsStore.get(), mode);
      reported.current = true;
      toast(describeOutcome(outcome, match.source.name), 'success');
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
    for (let i = 0; i < todo.length && !stopRun.current; i++) {
      const row = todo[i];
      const id = row.subject.mediaId;
      setRun((r) => ({ mode, index: i, total: todo.length, title: row.subject.title, stopping: r?.stopping ?? false }));
      try {
        const plan = await planMigration(row.subject, row.match!.item);
        // «Detener» while it was reading: nothing of this title has been written yet.
        if (stopRun.current || !mounted.current) break;
        await applyMigration(plan, flags, mode);
        ok++;
        drop(id);
      } catch (err) {
        const message = errorMessage(err);
        failed.push({ title: row.subject.title, message });
        if (mounted.current) patch(id, { error: message });
      }
    }
    const left = todo.length - ok - failed.length;
    bumpData();
    reported.current = true;
    if (mounted.current) setRun(null);

    const verb = mode === 'migrate' ? (ok === 1 ? 'migrado' : 'migrados') : ok === 1 ? 'copiado' : 'copiados';
    const parts = [`${plural(ok, 'título', 'títulos')} ${verb}`];
    if (failed.length) parts.push(`${failed.length} con error`);
    if (left) parts.push(`${left} sin hacer`);
    let message = parts.join(', ');
    if (failed.length) message += `. «${failed[0].title}»: ${failed[0].message}`;
    toast(message, failed.length ? 'error' : 'success');
    // Failed or untouched rows stay, so they can be retried or reviewed.
    if (!failed.length && !left && mounted.current) {
      closed.current = true;
      onClose();
    }
  };

  const stopAll = () => {
    stopRun.current = true;
    setRun((r) => (r ? { ...r, stopping: true } : r));
  };

  /* ── Derived ── */
  const done = rows.filter((r) => r.status === 'done').length;
  const allDone = done === rows.length;
  const matched = rows.filter((r) => r.match);
  const doubtful = matched.filter((r) => r.match!.score < CONFIDENT_MATCH).length;
  const skipped = rows.length - matched.length;
  const busy = run !== null || rows.some((r) => r.busy);
  const canApply = allDone && matched.length > 0 && !busy;
  const manualRow = manualFor ? rows.find((r) => r.subject.mediaId === manualFor) : undefined;
  const hiddenTotal = hidden.unmatched + hidden.noNew;
  const flags = useMigrationStore(migrationFlagsStore);
  const carried = [flags.progress && 'progreso', flags.bookmarks && 'marcadores', flags.category && 'categoría', flags.trackers && 'trackers'].filter(Boolean) as string[];

  const statusText = !allDone
    ? `Buscando: ${done} de ${rows.length}`
    : matched.length === 0
      ? 'Ningún título tiene alternativa'
      : `${plural(matched.length, 'título encontrado', 'títulos encontrados')}${skipped ? `, ${skipped} sin alternativa` : ''}`;

  return (
    <>
      <M3TopBar title={`Migración (${done}/${rows.length})`} onBack={() => setConfirmStop(true)}>
        <M3Button className="max-sm:hidden" icon={Copy} disabled={!canApply} onClick={() => setConfirmMode('copy')} label="Copiar los títulos encontrados">
          Copiar
        </M3Button>
        <M3Button className="max-sm:hidden" variant="tonal" icon={ArrowRightLeft} disabled={!canApply} onClick={() => setConfirmMode('migrate')} label="Migrar los títulos encontrados">
          Migrar
        </M3Button>
        <M3IconButton className="sm:hidden" icon={Copy} label="Copiar los títulos encontrados" disabled={!canApply} onClick={() => setConfirmMode('copy')} />
        <M3IconButton
          className={cn('sm:hidden', canApply && 'text-(--md-primary)')}
          icon={ArrowRightLeft}
          label="Migrar los títulos encontrados"
          disabled={!canApply}
          onClick={() => setConfirmMode('migrate')}
        />
      </M3TopBar>

      <div className="shrink-0">
        <div className="mx-auto w-full max-w-[920px] px-4 pb-2">
          <p role="status" aria-live="polite" className="text-[13px] text-(--md-on-surface-variant)">
            {statusText}
            {hiddenTotal > 0 && ` · ${plural(hiddenTotal, 'oculto', 'ocultos')}`}
          </p>
          {!allDone && (
            <div className="mt-2 h-1 overflow-hidden rounded-full bg-(--md-surface-container-highest)" aria-hidden>
              <div className="h-full rounded-full bg-(--md-primary) transition-[width] duration-300" style={{ width: `${rows.length ? (done / rows.length) * 100 : 0}%` }} />
            </div>
          )}
        </div>
      </div>

      <div className="k-scroll min-h-0 flex-1 overflow-y-auto">
        <ul aria-label="Títulos a migrar" className="mx-auto w-full max-w-[920px] pb-10">
          {rows.map((row) => (
            <RowItem
              key={row.subject.mediaId}
              row={row}
              sourceName={label(row.subject.sourceId).name}
              locked={run !== null}
              onManual={() => setManualFor(row.subject.mediaId)}
              onSkip={() => drop(row.subject.mediaId)}
              onApply={(mode) => void migrateOne(row, mode)}
            />
          ))}
        </ul>
      </div>

      {manualRow && (
        <div className="absolute inset-0 z-10 flex flex-col bg-(--md-surface)">
          <MigrationSearchScreen
            subject={manualRow.subject}
            initialQuery={settings.extra ? `${manualRow.subject.title} ${settings.extra}` : undefined}
            onClose={() => setManualFor(null)}
            onPick={(item, source) => void pick(manualRow.subject.mediaId, item, source)}
          />
        </div>
      )}

      <M3Dialog
        open={confirmStop}
        onClose={() => setConfirmStop(false)}
        title="¿Detener la migración?"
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
              Detener
            </M3Button>
          </>
        }
      >
        <p>{allDone ? 'Se descartan los resultados y no se migra ningún título.' : 'Se cancelan las búsquedas y no se migra ningún título.'}</p>
      </M3Dialog>

      <M3Dialog
        open={confirmMode !== null}
        onClose={() => setConfirmMode(null)}
        title={`¿${confirmMode === 'copy' ? 'Copiar' : 'Migrar'} ${plural(matched.length, 'título', 'títulos')}?`}
        actions={
          <>
            <M3Button onClick={() => setConfirmMode(null)}>Cancelar</M3Button>
            <M3Button variant="filled" onClick={() => confirmMode && void migrateAll(confirmMode)}>
              {confirmMode === 'copy' ? 'Copiar' : 'Migrar'}
            </M3Button>
          </>
        }
      >
        <div className="flex flex-col gap-2">
          <p>
            {confirmMode === 'copy'
              ? 'Cada título se añade desde la fuente encontrada y el original se queda como está.'
              : 'Cada título pasa a la fuente encontrada y se quita de la anterior.'}{' '}
            {carried.length ? `Se lleva: ${carried.join(', ')}.` : 'No se lleva progreso, marcadores, categoría ni trackers.'}
            {confirmMode === 'migrate' && flags.deleteDownloads && ' Se borran las descargas de la fuente anterior.'}
          </p>
          {skipped > 0 && <p>{plural(skipped, 'título sin alternativa se queda', 'títulos sin alternativa se quedan')} como está{skipped === 1 ? '' : 'n'}.</p>}
          {doubtful > 0 && (
            <p className="flex items-start gap-2 text-(--md-on-surface)">
              <TriangleAlert size={16} className="mt-1 shrink-0 text-amber" aria-hidden />
              <span>{doubtful === 1 ? '1 coincidencia es dudosa: revísala antes.' : `${doubtful} coincidencias son dudosas: revísalas antes.`}</span>
            </p>
          )}
        </div>
      </M3Dialog>

      <M3Dialog
        open={run !== null}
        onClose={stopAll}
        title={run?.mode === 'copy' ? 'Copiando…' : 'Migrando…'}
        actions={
          <M3Button onClick={stopAll} disabled={run?.stopping}>
            {run?.stopping ? 'Deteniendo…' : 'Cancelar'}
          </M3Button>
        }
      >
        {run && (
          <div className="flex flex-col gap-3">
            <p role="status" aria-live="polite" className="text-(--md-on-surface)">
              {run.index + 1} de {run.total}
            </p>
            <p className="line-clamp-2">«{run.title}»</p>
            <div className="h-1 overflow-hidden rounded-full bg-(--md-surface-container-highest)" aria-hidden>
              <div className="h-full rounded-full bg-(--md-primary) transition-[width] duration-300" style={{ width: `${((run.index + 1) / run.total) * 100}%` }} />
            </div>
            {run.stopping && <p className="text-[13px]">Se detiene al terminar este título.</p>}
          </div>
        )}
      </M3Dialog>
    </>
  );
}

/* ═════════════════════ Row ═════════════════════ */

function RowItem({
  row,
  sourceName,
  locked,
  onManual,
  onSkip,
  onApply,
}: {
  row: Row;
  sourceName: string;
  locked: boolean;
  onManual: () => void;
  onSkip: () => void;
  onApply: (mode: MigrationMode) => void;
}) {
  const { subject, match } = row;
  const anime = subject.type === 'anime';
  const read =
    row.lastRead === undefined ? '' : row.lastRead < 0 ? (anime ? 'Sin ver' : 'Sin leer') : `${anime ? 'Visto hasta ep.' : 'Leído hasta cap.'} ${fmtNumber(row.lastRead)}`;

  const items: RowMenuItem[] = [{ label: 'Buscar manualmente', icon: Search, onClick: onManual }];
  if (match) {
    items.push({ label: 'Migrar ahora', icon: ArrowRightLeft, onClick: () => onApply('migrate') });
    items.push({ label: 'Copiar ahora', icon: Copy, onClick: () => onApply('copy') });
  }
  items.push({ label: 'No migrar', icon: X, onClick: onSkip });

  return (
    <li className="flex items-center gap-1.5 py-3 pl-3 sm:gap-3 sm:pl-4">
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
  const { match, subject } = row;
  if (match) {
    const same = match.score >= SAME_TITLE;
    const doubtful = match.score < CONFIDENT_MATCH;
    const count = match.chapters.length;
    return (
      <div className="flex flex-col gap-1">
        <TitleCard
          title={match.item.title}
          cover={match.item.thumbnailUrl}
          headers={match.item.headers}
          sourceId={match.item.sourceId}
          label={`Ver «${match.item.title}» en ${match.source.name}`}
          warn={doubtful}
          badge={
            <span
              className={cn(
                'inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium',
                same ? 'bg-(--md-primary) text-(--md-on-primary)' : doubtful ? 'bg-amber text-black' : 'bg-(--md-secondary-container) text-(--md-on-secondary-container)',
              )}
            >
              {doubtful && <TriangleAlert size={11} aria-hidden />}
              {same ? 'Mismo título' : `Coincidencia ${percent(match.score)}`}
            </span>
          }
          onOpen={() => previewFromMigration({ sourceId: match.item.sourceId, url: match.item.url, seed: match.item })}
          lines={[
            `${match.source.name} · ${langName(match.source.lang)}`,
            `${count} ${itemsNoun(subject.type, count)}${match.latest >= 0 ? ` · último ${fmtNumber(match.latest)}` : ''}${row.manual ? ' · elegido a mano' : ''}`,
          ]}
        />
        {row.busy && (
          <span className="flex items-center gap-1.5 text-[12px] text-(--md-on-surface-variant)">
            <Spinner size={12} /> Migrando…
          </span>
        )}
        {row.error && !row.busy && <span className="line-clamp-3 text-[12px] break-words text-(--md-error)">Falló: {row.error}</span>}
      </div>
    );
  }

  let content: ReactNode;
  if (row.status === 'queued') content = <span>En cola</span>;
  else if (row.status === 'searching')
    content = (
      <>
        <Spinner size={20} />
        <span className="line-clamp-3 break-words">{row.searchingIn ? (row.manual ? `Leyendo ${row.searchingIn}…` : `Buscando en ${row.searchingIn}…`) : 'Buscando…'}</span>
      </>
    );
  else if (row.noChapters) content = <span className="text-(--md-error)">Sin {itemsNoun(subject.type)}: no sirve para migrar</span>;
  else if (row.error) content = <span className="line-clamp-4 break-words text-(--md-error)">{row.error}</span>;
  else content = <span>Sin alternativas</span>;

  return (
    <div className="mx-auto w-full max-w-[168px] sm:max-w-none">
      <div className="flex aspect-[2/3] w-full flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-(--md-outline-variant) p-2 text-center text-[12.5px] leading-snug text-(--md-on-surface-variant) sm:aspect-auto sm:h-24 sm:flex-row sm:justify-start sm:px-3 sm:text-left">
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
      onClick={onOpen}
      className={cn(
        'mx-auto flex w-full max-w-[168px] flex-col gap-1.5 rounded-xl p-1 text-left transition-colors hover:bg-(--md-on-surface)/6 sm:max-w-none sm:flex-row sm:items-center sm:gap-3',
        warn && 'bg-amber/10 ring-1 ring-amber/45',
      )}
    >
      <span className="relative block aspect-[2/3] w-full shrink-0 overflow-hidden rounded-lg sm:w-16">
        <Cover url={cover} headers={headers} sourceId={sourceId} title={title} className="absolute inset-0 h-full w-full" />
        {badge && <span className="absolute top-1 left-1 sm:hidden">{badge}</span>}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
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

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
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
    setOpen(false);
    return true;
  });

  return (
    <div ref={ref} className="relative shrink-0 self-start sm:self-center">
      <M3IconButton icon={EllipsisVertical} label={`Opciones de «${title}»`} spinning={busy} disabled={disabled} onClick={() => setOpen((o) => !o)} />
      {open && (
        <div role="menu" aria-label={`Opciones de «${title}»`} className="absolute top-11 right-1 z-30 min-w-56 overflow-hidden rounded-lg bg-(--md-surface-container) py-2 shadow-float">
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
              <it.icon size={19} className="text-(--md-on-surface-variant)" aria-hidden />
              {it.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
