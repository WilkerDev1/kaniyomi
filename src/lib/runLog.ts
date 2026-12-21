/**
 * Diagnostic log of one sync, restore, backup…: every row this device refused (which title, which source
 * and why) without stopping the rest, and the totals at the end, by step, kind and source.
 */
import { sourceContext } from './api';
import { classifyError, log, type LogContext, type Run } from './diagnostics';
import type { DiagnosticsArea } from '@shared/types';
import type { SyncInterventionItem, SyncReconcileResult } from './syncResolver';

/** What failed. Without `sourceId`, it is read from `mediaId` (`${sourceId}::${url}`). */
interface FailedItem {
  mediaId?: string;
  sourceId?: string;
  title?: string;
  itemUrl?: string;
  category?: string;
}

const MAX_SOURCES = 40;
const add = (counts: Record<string, number>, key: string) => {
  counts[key] = (counts[key] ?? 0) + 1;
};
const top = (counts: Record<string, number>) => Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, MAX_SOURCES));

/** HTTP status of the errors that carry one (`SocialApiError`, `TrackerError`). */
export const statusOf = (err: unknown): number | undefined => {
  const status = (err as { status?: unknown } | null)?.status;
  return typeof status === 'number' ? status : undefined;
};

export function startRunLog(area: DiagnosticsArea, message: string, context?: LogContext) {
  const run: Run = log.startRun(area, message, context);
  const startedAt = Date.now();
  const byStep: Record<string, number> = {};
  const byKind: Record<string, number> = {};
  const bySource: Record<string, number> = {};
  let failures = 0;
  const totals = () => ({ durationMs: Date.now() - startedAt, failures, byStep, byKind, bySource: top(bySource) });

  return {
    run,
    /** One row that could not be written or read. The run goes on. */
    failed(step: string, item: FailedItem, err: unknown): void {
      failures++;
      add(byStep, step);
      add(byKind, classifyError(err instanceof Error ? err.message : String(err), statusOf(err)));
      const cut = item.mediaId?.lastIndexOf('::') ?? -1;
      const sourceId = item.sourceId ?? (cut > 0 ? item.mediaId?.slice(0, cut) : undefined);
      if (sourceId) add(bySource, sourceId);
      run.error(
        `${area}.entry_failed`,
        `No se pudo completar un cambio (${step})`,
        { ...(sourceId && sourceContext(sourceId)), step, 'media.id': item.mediaId, 'media.title': item.title, 'item.url': item.itemUrl, category: item.category, 'http.status_code': statusOf(err) },
        err,
      );
    },
    end(stats: Record<string, unknown>): void {
      run.end(failures ? 'partial' : 'ok', { ...stats, ...totals() });
    },
    /** The whole run stopped. */
    abort(step: string, err: unknown): void {
      run.error(`${area}.failed`, `Se detuvo en «${step}»`, { step, 'http.status_code': statusOf(err), duration_ms: Date.now() - startedAt }, err);
      run.end('failed', { step, ...totals() });
    },
  };
}

export type RunLog = ReturnType<typeof startRunLog>;

/* ───────────── sync ───────────── */

function describe(i: SyncInterventionItem): { message: string; context: LogContext } {
  switch (i.kind) {
    case 'missing-extension':
      return {
        message: 'Falta la extensión de una fuente sincronizada',
        context: { ...sourceContext(i.sourceId), 'source.name': i.extensionName, 'extension.pkg': i.pkg, 'extension.type': i.origin, 'media.title': i.title, count: i.mediaIds.length, reason: i.sources?.length ? i.sources.slice(0, 40).join(', ') : i.hint },
      };
    case 'category-conflict':
      return { message: 'Categoría distinta en cada dispositivo', context: { 'media.id': i.mediaId, 'media.title': i.title, reason: `aquí «${i.local.category}», en el servidor «${i.remote.category}»` } };
    case 'progress-conflict':
      return { message: 'Progreso distinto en cada dispositivo', context: { 'media.id': i.mediaId, 'media.title': i.title, 'item.name': i.itemName, 'item.url': i.local.itemUrl } };
    case 'duplicate-title':
      return { message: 'La misma obra llega desde otra fuente', context: { 'media.id': i.local.mediaId, 'media.title': i.title, 'source.id': i.remote.sourceId, reason: `ya está con ${i.local.sourceId}` } };
  }
}

/** What waits for the user, what was decided alone, and what is about to be written. */
export function logReconciled({ run }: RunLog, { interventions, autoResolved, plan }: SyncReconcileResult): void {
  for (const item of interventions) {
    const { message, context } = describe(item);
    run.warn('sync.intervention', message, { 'intervention.kind': item.kind, ...context });
  }
  for (const { kind, message, mediaId } of autoResolved) run.debug('sync.auto_resolved', message, { reason: kind, 'media.id': mediaId });
  run.debug('sync.plan', 'Cambios por aplicar', {
    stats: {
      addToLibrary: plan.local.addToLibrary.length,
      removeFromLibrary: plan.local.removeFromLibrary.length,
      setCategory: plan.local.setCategory.length,
      saveProgress: plan.local.saveProgress.length,
      deleteProgress: plan.local.deleteProgress.length,
      pushLibrary: plan.push.library.length,
      pushProgress: plan.push.progress.length,
      pushDeleted: plan.push.deletedMediaIds.length,
    },
  });
}
