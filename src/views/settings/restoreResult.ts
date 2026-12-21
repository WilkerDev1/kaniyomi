/** What the end of a restore says. Pure: `tests/restore-result.test.mts` runs it in Node. */
import type { BackupRestoreSummary } from '@shared/types';

/** What a restore left out: the same in both kinds of copy. */
export type Skipped = Pick<BackupRestoreSummary, 'skippedTitles' | 'skippedItems' | 'skippedChapters' | 'skipped' | 'skippedUnlisted'>;

export interface RestoreResult extends Skipped {
  file: string;
  rows: Array<[label: string, value: string]>;
  warnings: string[];
  /** Titles of the copy that are in the library now, new or not. */
  titles: number;
  /** Entries came from another app's sources: some may need «Migrar». */
  migrate: boolean;
  /** The user left the titles out: that there are none is no news. */
  withoutTitles?: boolean;
}

type Counted = Pick<RestoreResult, 'rows' | 'warnings' | 'titles' | 'skippedTitles' | 'skippedItems' | 'withoutTitles'>;

/** Rows of zero only add noise. */
export const countedRows = ({ rows }: Pick<RestoreResult, 'rows'>): RestoreResult['rows'] => rows.filter(([, value]) => value !== '0' && value !== NOT_INCLUDED);

/** The value of what the copy does not have. */
export const NOT_INCLUDED = 'No incluidas';

/**
 * `none`: no title came in, although the copy had some or had nothing else either. `warned`: something was left out, or
 * there is a warning to read. `same`: only settings or the like were picked, and they were here already. Both the title and the icon follow this one rule.
 */
export function restoreOutcome(r: Counted): 'none' | 'warned' | 'same' | 'complete' {
  if (r.withoutTitles && countedRows(r).length === 0) return r.warnings.length ? 'warned' : 'same';
  if (r.titles === 0 && (r.skippedTitles > 0 || countedRows(r).length === 0)) return 'none';
  return r.skippedTitles + r.skippedItems + r.warnings.length > 0 ? 'warned' : 'complete';
}

export const RESTORE_TITLES: Record<ReturnType<typeof restoreOutcome>, string> = {
  none: 'No se restauró ningún título',
  warned: 'Restauración completada con avisos',
  same: 'Ya tenías todo lo que elegiste',
  complete: 'Restauración completada',
};
