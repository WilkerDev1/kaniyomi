/**
 * Diagnostic log of one library update: totals, and one entry per source that failed with some of
 * its titles, instead of one per title. `api.ts` already logs each request that a source refuses;
 * this also counts what never became one: slow answers, paused sites and sources that are missing.
 */
import type { LibraryEntry } from '@shared/types';
import { errorMessage, sourceContext } from './api';
import { MAX_SAMPLES, classifyError, log } from './diagnostics';
import { onStorageFailure } from './storage';

type Title = Pick<LibraryEntry, 'mediaId' | 'title' | 'sourceId' | 'url'>;

interface SourceTally {
  count: number;
  byKind: Record<string, number>;
  samples: Array<Record<string, string>>;
  error: unknown;
}

const MAX_SOURCES = 40;
const add = (counts: Record<string, number>, key: string, n = 1) => {
  counts[key] = (counts[key] ?? 0) + n;
};
const top = (counts: Record<string, number>, n = MAX_SOURCES) => Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, n));

export function startUpdateLog(trigger: 'manual' | 'auto', type: string) {
  const run = log.startRun('source', 'Actualización de la biblioteca iniciada', { reason: trigger, 'media.type': type });
  const startedAt = Date.now();
  const sources = new Map<string, SourceTally>();
  const byKind: Record<string, number> = {};
  const missing: Record<string, number> = {};
  const empty: Record<string, number> = {};
  let failures = 0;
  const notSaved = new Set<string>();
  const stopListening = onStorageFailure((key) => {
    if (key.startsWith('kaniyomi:updates.')) notSaved.add(key.slice('kaniyomi:updates.'.length));
  });

  const sum = (counts: Record<string, number>) => Object.values(counts).reduce((n, c) => n + c, 0);
  const totals = () => ({
    durationMs: Date.now() - startedAt,
    notChecked: failures,
    byKind,
    bySource: top(Object.fromEntries([...sources].map(([id, s]) => [id, s.count]))),
    withoutSource: { count: sum(missing), bySource: top(missing) },
    // The source answered, with no chapters at all: often one that changed its addresses.
    empty: { count: sum(empty), bySource: top(empty) },
    ...(notSaved.size && { notSaved: [...notSaved].join(' ') }),
  });
  const reportSources = () => {
    for (const [sourceId, tally] of [...sources].sort((a, b) => b[1].count - a[1].count).slice(0, MAX_SOURCES)) {
      const [kind] = Object.keys(top(tally.byKind, 1));
      run.warn(
        'library.source_failed',
        `${tally.count} títulos sin comprobar`,
        { ...sourceContext(sourceId), step: 'chapters', count: tally.count, reason: kind, stats: { byKind: tally.byKind }, samples: tally.samples },
        // The logger takes «aborted» for something the user cancelled, and here nobody did.
        kind === 'cancelled' ? undefined : tally.error,
      );
    }
  };

  return {
    /** Titles that could not be checked, all for the same reason. */
    failed(titles: readonly Title[], err: unknown): void {
      const reason = errorMessage(err);
      // From the original text: `errorMessage` removes the mark of a pause.
      const kind = classifyError(err instanceof Error ? err.message : String(err));
      failures += titles.length;
      add(byKind, kind, titles.length);
      for (const { sourceId, mediaId, title, url } of titles) {
        let tally = sources.get(sourceId);
        if (!tally) sources.set(sourceId, (tally = { count: 0, byKind: {}, samples: [], error: err }));
        tally.count++;
        add(tally.byKind, kind);
        if (tally.samples.length < MAX_SAMPLES) tally.samples.push({ 'media.id': mediaId, 'media.title': title, 'item.url': url, reason });
      }
    },
    withoutSource: (title: Title) => add(missing, title.sourceId),
    empty: (title: Title) => add(empty, title.sourceId),
    end(stats: { total: number; checked: number } & Record<string, unknown>): void {
      stopListening();
      reportSources();
      const outcome = stats.total > 0 && stats.checked === 0 ? 'failed' : failures || notSaved.size ? 'partial' : 'ok';
      run.end(outcome, { ...stats, ...totals() });
    },
    /** The whole update stopped. */
    abort(err: unknown): void {
      stopListening();
      reportSources();
      run.error('library.update_failed', 'La actualización de la biblioteca se detuvo', { duration_ms: Date.now() - startedAt }, err);
      run.end('failed', totals());
    },
  };
}

export type UpdateLog = ReturnType<typeof startUpdateLog>;
