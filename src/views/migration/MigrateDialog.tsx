/**
 * «Migrar a <fuente>» (Aniyomi / Mihon `MigrateDialog`): what to carry, with what Kaniyomi knows
 * before writing anything: how many chapters the new source has and how much of what was
 * read is there.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Eye, ListX, TriangleAlert } from 'lucide-react';
import type { ChapterOrEpisode, ExtensionMeta, MediaItem, MediaType } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api } from '@/lib/api';
import { cn } from '@/lib/cn';
import { endSummary } from '@/lib/migrationBatch';
import {
  CONFIDENT_MATCH,
  SAME_TITLE,
  applyMigration,
  countChapters,
  describeOutcome,
  hasWarnings,
  isKept,
  migrationFlagsStore,
  missingOf,
  planMigration,
  previewFromMigration,
  progressItems,
  titleSimilarity,
  useMigrationStore,
  type MigrationFlags,
  type MigrationMode,
  type MigrationOutcome,
  type MigrationPlan,
  type MigrationSubject,
} from '@/lib/migration';
import { plainReason, plainSentence } from '@/lib/plainErrors';
import { Cover } from '@/components/Cover';
import { m3Ripple } from '@/components/m3';
import { Skeleton } from '@/components/ui';
import { CooldownCard, M3Button, M3Dialog, langName } from '../ExtensionsView';
import { LinearProgress, Notice, WAITING, doneWord, itemsNoun, progressGap, recordMigrated } from './common';

function Check3({ checked, onChange, label, hint, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string; disabled?: boolean }) {
  return (
    <label
      onPointerDown={disabled ? undefined : m3Ripple}
      className={cn(
        'flex min-h-12 cursor-pointer items-center gap-4 rounded-xl px-2 py-1.5 text-(--md-on-surface)',
        disabled ? 'cursor-default opacity-50' : 'm3-state-layer',
      )}
    >
      <input type="checkbox" className="peer sr-only" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span
        aria-hidden
        className={cn(
          'flex size-[18px] shrink-0 items-center justify-center rounded-[2px] border-2 transition-colors duration-150 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-(--md-primary)',
          checked ? 'border-(--md-primary) bg-(--md-primary) text-(--md-on-primary)' : 'border-(--md-on-surface-variant)',
        )}
      >
        <Check size={14} strokeWidth={3} className={cn('m3-spring transition-[scale,opacity]', checked ? 'scale-100 opacity-100' : 'scale-50 opacity-0')} />
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="text-[15px] text-(--md-on-surface)">{label}</span>
        {hint && <span className="text-[12.5px] leading-snug text-(--md-on-surface-variant)">{hint}</span>}
      </span>
    </label>
  );
}

/** How many bookmarks there are and, when some cannot go to the new title, why. */
function bookmarksHint({ has, bookmarkMap, oldSourceFailed }: MigrationPlan): string {
  if (bookmarkMap.size >= has.bookmarks) return String(has.bookmarks);
  return `Se pasan ${bookmarkMap.size} de ${has.bookmarks}: ${oldSourceFailed ? 'no se puede consultar la fuente anterior' : 'los demás no están en la nueva fuente'}`;
}

/** Same footprint as the loaded body, so the dialog does not jump when the plan arrives. */
function PlanSkeleton() {
  return (
    <div aria-hidden className="flex flex-col gap-3 pb-2">
      <Skeleton className="h-[52px] w-full rounded-2xl" />
      {[0, 1, 2].map((i) => (
        <div key={i} className="flex min-h-12 items-center gap-4 px-2">
          <Skeleton className="size-[18px] shrink-0 rounded-[3px]" />
          <div className="flex flex-1 flex-col gap-1.5">
            <Skeleton className="h-3.5 w-1/2" />
            <Skeleton className="h-3 w-3/4" />
          </div>
        </div>
      ))}
    </div>
  );
}

/** The title it goes to. With `onPreview` the whole header opens its detail screen. */
function TargetHeader({
  item,
  title,
  sourceName,
  match,
  onPreview,
}: {
  item: MediaItem;
  title: string;
  sourceName: string;
  match?: 'same' | 'doubtful';
  onPreview?: () => void;
}) {
  const body = (
    <>
      <span className="relative block h-[72px] w-12 shrink-0 overflow-hidden rounded-lg">
        <Cover url={item.thumbnailUrl} headers={item.headers} sourceId={item.sourceId} title={item.title} className="absolute inset-0 h-full w-full" />
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="line-clamp-2 text-[15px] leading-snug font-medium text-(--md-on-surface)">{title}</span>
        <span className="truncate text-[13px]">{sourceName}</span>
        {match && (
          <span className="flex items-center gap-1 text-[12.5px]">
            {match === 'same' ? <Check size={14} aria-hidden /> : <TriangleAlert size={14} aria-hidden />}
            {match === 'same' ? 'Mismo título' : 'Título distinto'}
          </span>
        )}
      </span>
      {onPreview && <Eye size={20} aria-hidden className="shrink-0 text-(--md-on-surface-variant)" />}
    </>
  );
  if (!onPreview) return <div className="mb-3 flex items-center gap-3">{body}</div>;
  return (
    <button
      type="button"
      aria-label={`Ver la ficha de ${title}`}
      onPointerDown={m3Ripple}
      onClick={onPreview}
      className="m3-state-layer -mx-2 mb-3 flex w-[calc(100%+1rem)] items-center gap-3 rounded-2xl p-2 text-left text-(--md-on-surface-variant)"
    >
      {body}
    </button>
  );
}

export function MigrateDialog({
  subject,
  item,
  source,
  onClose,
  onDone,
  hidden = false,
  showPreview = true,
  knownChapters,
}: {
  /** The new title's chapters, when the screen behind already read them: the plan does not ask again. */
  knownChapters?: readonly ChapterOrEpisode[] | null;
  /** «Ver»: off when the dialog is already on that title's screen. */
  showPreview?: boolean;
  /** Kept mounted (its plan survives) but not shown, while a preview covers the screen. */
  hidden?: boolean;
  subject: MigrationSubject;
  item: MediaItem;
  source: ExtensionMeta;
  onClose: () => void;
  onDone: (outcome: MigrationOutcome) => void;
}) {
  const { toast, bumpData, extensionHealth } = useApp();
  const flags = useMigrationStore(migrationFlagsStore);
  const [plan, setPlan] = useState<MigrationPlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [running, setRunning] = useState<{ mode: MigrationMode; done: number; total: number; waiting?: boolean } | null>(null);
  /** Done with warnings: it stays open until they are read. */
  const [finished, setFinished] = useState<MigrationOutcome | null>(null);
  const abort = useRef<AbortController | null>(null);
  const progressRef = useRef<HTMLDivElement>(null);
  const same = item.id === subject.mediaId;
  const paused = extensionHealth[source.id]?.status === 'cooldown';
  /** Manga or anime: the extension says it for sure (a title's details may not). */
  const kind: MediaType = source.type ?? subject.type;
  const known = useRef(knownChapters);
  known.current = knownChapters;

  useEffect(() => {
    if (same) return;
    const ctrl = new AbortController();
    abort.current = ctrl;
    setPlan(null);
    setError(null);
    // «Reintentar» reads them again: what the screen had may be what failed.
    planMigration(subject, item, ctrl.signal, { chapters: attempt === 0 ? (known.current ?? undefined) : undefined })
      .then((p) => !ctrl.signal.aborted && setPlan(p))
      .catch((err) => !ctrl.signal.aborted && setError(plainSentence(err, 'vuelve a intentarlo en unos minutos')));
    return () => ctrl.abort();
  }, [subject, item, same, attempt]);

  // The buttons that had focus are replaced by the progress: keep focus inside the dialog.
  useEffect(() => {
    if (running || finished) progressRef.current?.focus({ preventScroll: true });
  }, [Boolean(running), Boolean(finished)]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (patch: Partial<MigrationFlags>) => migrationFlagsStore.set({ ...migrationFlagsStore.get(), ...patch });
  const noun = itemsNoun(kind);
  const score = titleSimilarity(subject.title, plan?.target.title ?? item.title);
  const doubtful = !same && score < CONFIDENT_MATCH;

  const summary = useMemo(() => {
    if (!plan) return null;
    const { mapping, chapters } = plan;
    const { covered, total } = mapping.coverage;
    const lines: string[] = [];
    const count = countChapters(chapters);
    // What the new source has first, and apart what the user has read: one may be past the other.
    lines.push(`${source.name} tiene ${count} ${itemsNoun(kind, count)}`);
    // What is missing goes in the notice below.
    if (total && covered === total) lines.push(total === 1 ? `Tiene tu ${itemsNoun(kind, 1)} con progreso` : `Tiene tus ${progressItems(kind, total)}`);
    if (mapping.lastRead >= 0) lines.push(`Has ${doneWord(kind)} hasta el ${mapping.lastRead}`);
    // Several uploads of one chapter are one chapter.
    const n = countChapters(mapping.moves.filter((m) => !m.from).map((m) => m.to));
    if (n) lines.push(n === 1 ? `También se marca como ${doneWord(kind)} 1 ${itemsNoun(kind, 1)} anterior` : `También se marcan como ${doneWord(kind, n)} ${n} ${itemsNoun(kind, n)} anteriores`);
    return lines;
  }, [plan, kind, source.name]);

  /** Chapters with progress that the new title does not have. */
  const missing = plan ? missingOf(plan.mapping.coverage) : 0;

  const run = async (mode: MigrationMode) => {
    if (!plan) return;
    setRunning({ mode, done: 0, total: 1 });
    try {
      const outcome = await applyMigration(plan, flags, mode, (done, total) => setRunning({ mode, done, total }), () => setRunning({ mode, done: 0, total: 1, waiting: true }));
      await recordMigrated([{ outcome, chapters: plan.chapters }]);
      // With warnings it stays open (no toast: they are read here) and «Continuar» opens the new title.
      if (hasWarnings(outcome)) setFinished(outcome);
      else {
        toast(describeOutcome(outcome, source.name), 'success');
        onDone(outcome);
      }
    } catch (err) {
      const reason = plainReason(err);
      const what = mode === 'migrate' ? `No se completó la migración; «${subject.title}» sigue en tu biblioteca` : 'No se completó la copia';
      toast(reason ? `${what}. ${plainSentence(err, '')}` : what, 'error');
      setRunning(null);
    } finally {
      bumpData();
    }
  };

  const close = () => {
    if (finished) onDone(finished);
    else if (!running) onClose();
  };

  const verb = running?.mode === 'copy' ? 'Copiando' : 'Migrando';
  const pct = running ? Math.min(running.done, running.total) / Math.max(1, running.total) : 0;

  return (
    <M3Dialog
      open={!hidden}
      onClose={close}
      title={finished ? endSummary({ mode: finished.mode, ok: 1, kept: isKept(finished) ? 1 : 0, warned: 0, failed: 0, review: 0, left: 0 }).title : `${running?.mode === 'copy' ? 'Copiar' : 'Migrar'} a ${source.name}`}
      actions={
        finished ? (
          <M3Button variant="filled" onClick={() => onDone(finished)} label={`Continuar y abrir «${finished.target.title}»`}>
            Continuar
          </M3Button>
        ) : running ? (
          <div ref={progressRef} tabIndex={-1} className="flex w-full flex-col gap-2 px-2 pb-1 outline-none">
            <p role="status" aria-live="polite" className="flex items-center justify-between text-[14px] text-(--md-on-surface-variant) tabular-nums">
              <span>{running.waiting ? WAITING : `${verb}…`}</span>
              {!running.waiting && (
                <span>
                  {Math.min(running.done, running.total)} de {running.total}
                </span>
              )}
            </p>
            <LinearProgress value={running.waiting ? undefined : pct} label={`${verb} «${subject.title}»`} />
          </div>
        ) : (
          <>
            <M3Button onClick={close} className="mr-auto">
              Cancelar
            </M3Button>
            <M3Button onClick={() => void run('copy')} disabled={!plan || same} label="Copiar: añade el nuevo título y conserva el actual">
              Copiar
            </M3Button>
            <M3Button variant="filled" onClick={() => void run('migrate')} disabled={!plan || same} label="Migrar: sustituye el título actual por el nuevo">
              Migrar
            </M3Button>
          </>
        )
      }
    >
      {finished ? (
        <div ref={progressRef} tabIndex={-1} className="flex flex-col gap-3 pb-2 outline-none">
          <p className="text-[15px] text-(--md-on-surface)">
            «{finished.target.title}» ya está en tu biblioteca, desde {source.name}.
          </p>
          {finished.warnings.map((w) => (
            <Notice key={w} tone="warning">
              {w.replace(/\.?$/, '.')}
            </Notice>
          ))}
        </div>
      ) : (
        <>
          <TargetHeader
            item={item}
            title={plan?.target.title ?? item.title}
            sourceName={`${source.name} · ${langName(source.lang)}`}
            match={same ? undefined : score >= SAME_TITLE ? 'same' : doubtful ? 'doubtful' : undefined}
            onPreview={showPreview ? () => previewFromMigration({ sourceId: item.sourceId, url: item.url, seed: item }) : undefined}
          />

          {paused && !plan && (
            <CooldownCard
              source={source}
              className="mb-2"
              onRetry={async () => {
                // The one request let through the pause; if it answers, the plan is read again.
                await api().getChaptersOrEpisodes(source.id, item.url);
                setAttempt((a) => a + 1);
              }}
            />
          )}
          {doubtful && plan && (
            <Notice tone="warning" title="¿Es la misma obra?" className="mb-2">
              El título no coincide del todo.{showPreview ? ' Toca el título para comprobarlo.' : ''}
            </Notice>
          )}

          {same ? (
            <Notice tone="error">Es el mismo título y la misma fuente: no hay nada que migrar.</Notice>
          ) : error ? (
            !paused && (
              <Notice
                tone="error"
                title={`No se pudo leer el título en ${source.name}`}
                actions={
                  <M3Button onClick={() => setAttempt((a) => a + 1)} label={`Reintentar leer el título en ${source.name}`}>
                    Reintentar
                  </M3Button>
                }
              >
                <span className="line-clamp-4">{error}</span>
              </Notice>
            )
          ) : !plan ? (
            <>
              <p role="status" className="sr-only">
                Leyendo {noun} de {source.name}…
              </p>
              <PlanSkeleton />
            </>
          ) : (
            <>
              <ul className="mb-2 rounded-2xl bg-(--md-surface-container-highest) px-4 py-2.5 text-[13.5px] leading-relaxed text-(--md-on-surface)">
                {summary?.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
              {plan.chapters.length === 0 && (
                <Notice tone="error" title={`${source.name} no lista ${noun} de este título`} className="mb-2">
                  {missing > 0 && 'Si migras, tu progreso solo queda en el Historial.'}
                </Notice>
              )}
              <div className="-mx-2 flex flex-col">
                <Check3
                  checked={flags.progress}
                  onChange={(v) => set({ progress: v })}
                  label="Progreso"
                  hint={plan.progress.length ? (kind === 'anime' ? 'Con el minuto donde lo dejaste' : 'Con la página donde lo dejaste') : 'No hay progreso guardado'}
                  disabled={!plan.progress.length}
                />
                {plan.has.bookmarks > 0 && <Check3 checked={flags.bookmarks} onChange={(v) => set({ bookmarks: v })} label="Marcadores" hint={bookmarksHint(plan)} />}
                {plan.has.library && (
                  <Check3
                    checked={flags.category}
                    onChange={(v) => set({ category: v })}
                    label="Categoría"
                    hint={subject.entry ? (/^(default|por defecto)$/i.test(subject.entry.category) ? 'Por defecto' : subject.entry.category) : undefined}
                  />
                )}
                {plan.has.trackers > 0 && <Check3 checked={flags.trackers} onChange={(v) => set({ trackers: v })} label="Seguimiento" hint="AniList y MyAnimeList" />}
                {plan.has.downloads > 0 && (
                  <Check3
                    checked={flags.deleteDownloads}
                    onChange={(v) => set({ deleteDownloads: v })}
                    label="Borrar descargas"
                    hint={`${plan.has.downloads} ${plan.has.downloads === 1 ? 'descarga' : 'descargas'} · solo al migrar`}
                  />
                )}
              </div>
              {flags.progress && missing > 0 && plan.chapters.length > 0 && (
                <Notice tone="warning" icon={ListX} className="mt-2">
                  {progressGap(kind, plan.mapping.coverage)}. Si migras, eso solo queda en el Historial.
                </Notice>
              )}
              <p className="pt-3 text-[12.5px] leading-snug">Migrar sustituye el título. Copiar conserva los dos.</p>
            </>
          )}
        </>
      )}
    </M3Dialog>
  );
}
