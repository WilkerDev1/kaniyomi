/**
 * «Seleccionar datos para incluir» (Aniyomi / Mihon `MigrateDialog`), with what Kaniyomi knows
 * before writing anything: how many chapters the new source has and how much of the progress
 * finds its place there.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, Eye, TriangleAlert } from 'lucide-react';
import type { ExtensionMeta, MediaItem } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { cn } from '@/lib/cn';
import {
  applyMigration,
  describeOutcome,
  errorMessage,
  migrationFlagsStore,
  planMigration,
  previewFromMigration,
  useMigrationStore,
  type MigrationFlags,
  type MigrationMode,
  type MigrationOutcome,
  type MigrationPlan,
  type MigrationSubject,
} from '@/lib/migration';
import { Cover } from '@/components/Cover';
import { Spinner } from '@/components/ui';
import { M3Button, M3Dialog, langName } from '../ExtensionsView';
import { itemsNoun } from './common';

function Check3({ checked, onChange, label, hint, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string; disabled?: boolean }) {
  return (
    <label className={cn('flex min-h-12 cursor-pointer items-center gap-4 rounded-lg px-1 py-1.5', disabled && 'cursor-default opacity-50')}>
      <input type="checkbox" className="peer sr-only" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
      <span
        aria-hidden
        className={cn(
          'flex size-[18px] shrink-0 items-center justify-center rounded-[2px] border-2 transition-colors peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-(--md-primary)',
          checked ? 'border-(--md-primary) bg-(--md-primary) text-(--md-on-primary)' : 'border-(--md-on-surface-variant)',
        )}
      >
        {checked && <Check size={14} strokeWidth={3} />}
      </span>
      <span className="flex min-w-0 flex-col">
        <span className="text-[15px] text-(--md-on-surface)">{label}</span>
        {hint && <span className="text-[12.5px] leading-snug text-(--md-on-surface-variant)">{hint}</span>}
      </span>
    </label>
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
}: {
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
  const { toast, bumpData } = useApp();
  const flags = useMigrationStore(migrationFlagsStore);
  const [plan, setPlan] = useState<MigrationPlan | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [running, setRunning] = useState<{ mode: MigrationMode; done: number; total: number } | null>(null);
  const abort = useRef<AbortController | null>(null);
  const same = item.id === subject.mediaId;

  useEffect(() => {
    if (same) return;
    const ctrl = new AbortController();
    abort.current = ctrl;
    setPlan(null);
    setError(null);
    planMigration(subject, item, ctrl.signal)
      .then((p) => !ctrl.signal.aborted && setPlan(p))
      .catch((err) => !ctrl.signal.aborted && setError(errorMessage(err)));
    return () => ctrl.abort();
  }, [subject, item, same, attempt]);

  const set = (patch: Partial<MigrationFlags>) => migrationFlagsStore.set({ ...migrationFlagsStore.get(), ...patch });
  const noun = itemsNoun(subject.type);

  const summary = useMemo(() => {
    if (!plan) return null;
    const { mapping, progress, chapters } = plan;
    const lines: string[] = [];
    const latest = mapping.lastRead >= 0 ? ` · leído hasta el ${mapping.lastRead}` : '';
    lines.push(`${chapters.length} ${itemsNoun(subject.type, chapters.length)} en ${source.name}${latest}`);
    if (progress.length) {
      lines.push(
        `Progreso: ${mapping.matched} de ${progress.length} ${itemsNoun(subject.type, progress.length)} coinciden` +
          (mapping.inferred ? `; ${mapping.inferred} anteriores se marcarán como ${subject.type === 'anime' ? 'vistos' : 'leídos'}` : ''),
      );
    }
    return lines;
  }, [plan, source.name, subject.type]);

  const unmatched = plan?.mapping.unmatched.length ?? 0;

  const run = async (mode: MigrationMode) => {
    if (!plan) return;
    setRunning({ mode, done: 0, total: 1 });
    try {
      const outcome = await applyMigration(plan, flags, mode, (done, total) => setRunning({ mode, done, total }));
      toast(describeOutcome(outcome, source.name), 'success');
      onDone(outcome);
    } catch (err) {
      toast(
        mode === 'migrate'
          ? `No se completó la migración; «${subject.title}» sigue en tu biblioteca. ${errorMessage(err)}`
          : `No se completó la copia. ${errorMessage(err)}`,
        'error',
      );
      setRunning(null);
    } finally {
      bumpData();
    }
  };

  const close = () => {
    if (!running) onClose();
  };

  return (
    <M3Dialog
      open={!hidden}
      onClose={close}
      title="Seleccionar datos para incluir"
      actions={
        running ? (
          <span role="status" className="flex h-10 items-center gap-3 px-3 text-[14px] text-(--md-on-surface-variant)">
            <Spinner size={18} />
            {running.mode === 'migrate' ? 'Migrando' : 'Copiando'}… {Math.min(running.done, running.total)}/{running.total}
          </span>
        ) : (
          <>
            {showPreview && (
              <M3Button icon={Eye} onClick={() => previewFromMigration({ sourceId: item.sourceId, url: item.url, seed: item })} className="mr-auto">
                Ver
              </M3Button>
            )}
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
      <div className="flex items-center gap-3 pb-3">
        <Cover url={item.thumbnailUrl} headers={item.headers} sourceId={item.sourceId} title={item.title} className="relative h-16 w-11 shrink-0 rounded" />
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="line-clamp-2 text-[15px] leading-snug text-(--md-on-surface)">{plan?.target.title ?? item.title}</span>
          <span className="truncate text-[12.5px]">
            {source.name} · {langName(source.lang)}
          </span>
        </div>
      </div>

      {same ? (
        <p className="pb-2 text-(--md-error)">Es el mismo título y la misma fuente: no hay nada que migrar.</p>
      ) : error ? (
        <div className="flex flex-col items-start gap-2 pb-2">
          <p className="text-(--md-error)">No se pudo leer el título en {source.name}: {error}</p>
          <M3Button variant="tonal" onClick={() => setAttempt((a) => a + 1)}>
            Reintentar
          </M3Button>
        </div>
      ) : !plan ? (
        <p role="status" className="flex items-center gap-3 pb-2">
          <Spinner size={18} /> Leyendo {noun} de {source.name}…
        </p>
      ) : (
        <>
          <ul className="pb-2 text-[13.5px] leading-relaxed">
            {summary?.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
          {plan.chapters.length === 0 && (
            <p className="flex gap-2 pb-2 text-[13.5px] text-(--md-error)">
              <TriangleAlert size={16} className="mt-0.5 shrink-0" /> {source.name} no lista {noun} de este título.
            </p>
          )}
          <div className="flex flex-col">
            <Check3
              checked={flags.progress}
              onChange={(v) => set({ progress: v })}
              label={subject.type === 'anime' ? 'Episodios y progreso' : 'Capítulos y progreso'}
              hint={plan.progress.length ? `Vistos / leídos, con la página o el minuto en que lo dejaste` : 'Este título no tiene progreso guardado'}
              disabled={!plan.progress.length}
            />
            {plan.has.bookmarks > 0 && <Check3 checked={flags.bookmarks} onChange={(v) => set({ bookmarks: v })} label="Marcadores" hint={`${plan.has.bookmarks} en este título`} />}
            {plan.has.library && (
              <Check3
                checked={flags.category}
                onChange={(v) => set({ category: v })}
                label="Categoría"
                hint={subject.entry ? (/^(default|por defecto)$/i.test(subject.entry.category) ? 'Por defecto' : subject.entry.category) : undefined}
              />
            )}
            {plan.has.trackers > 0 && <Check3 checked={flags.trackers} onChange={(v) => set({ trackers: v })} label="Trackers" hint="AniList / MyAnimeList siguen enlazados" />}
            {plan.has.downloads > 0 && (
              <Check3
                checked={flags.deleteDownloads}
                onChange={(v) => set({ deleteDownloads: v })}
                label="Borrar descargas"
                hint={`${plan.has.downloads} ${plan.has.downloads === 1 ? 'descarga' : 'descargas'} de la fuente anterior, también las pendientes (solo al migrar)`}
              />
            )}
          </div>
          {flags.progress && unmatched > 0 && (
            <p className="flex gap-2 pt-2 text-[13px] leading-snug">
              <TriangleAlert size={16} className="mt-0.5 shrink-0 text-(--md-error)" />
              {unmatched} {itemsNoun(subject.type, unmatched)} con progreso no existen en {source.name}; se quedan en el historial del título anterior.
            </p>
          )}
          <p className="pt-3 text-[12.5px] leading-snug">
            <strong className="font-medium text-(--md-on-surface)">Migrar</strong> sustituye el título y conserva la fecha en que lo añadiste.{' '}
            <strong className="font-medium text-(--md-on-surface)">Copiar</strong> añade el nuevo y deja el actual.
          </p>
        </>
      )}
    </M3Dialog>
  );
}
