/**
 * How the progress row of a copy joins the one that is already here. It never takes anything away:
 * a chapter finished on either side is finished, the last date stays, and of two half-read rows the
 * position of the newest one that has a position counts (on a tie, the furthest).
 *
 * The core does the same in `JOIN_PROGRESS` (src-tauri/src/db.rs). Cases for both:
 * `tests/restore-progress-vectors.json`.
 */
import type { ProgressEntry } from '@shared/types';

export type ProgressPoint = Pick<ProgressEntry, 'position' | 'total' | 'completed' | 'updatedAt'>;

export function joinProgress(here: ProgressPoint, copy: ProgressPoint): ProgressPoint {
  const completed = here.completed || copy.completed;
  const updatedAt = Math.max(here.updatedAt, copy.updatedAt);
  if (completed) return { completed, updatedAt, position: Math.max(here.position, copy.position), total: Math.max(here.total, copy.total) };
  const newer = copy.updatedAt > here.updatedAt;
  let position = here.position;
  if (copy.position > 0) {
    if (here.position <= 0 || newer) position = copy.position;
    else if (copy.updatedAt === here.updatedAt) position = Math.max(here.position, copy.position);
  }
  return { completed, updatedAt, position, total: here.total <= 0 || (copy.total > 0 && newer) ? copy.total : here.total };
}

/** Whether the row of the copy would change the one that is here. */
export function addsProgress(here: ProgressPoint, copy: ProgressPoint): boolean {
  const joined = joinProgress(here, copy);
  return joined.position !== here.position || joined.total !== here.total || joined.completed !== here.completed || joined.updatedAt !== here.updatedAt;
}

/** A date of a copy in milliseconds: some come in seconds. 0 when there is none; one in the future counts as now. */
export function copyTime(value: unknown, now = Date.now()): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.trunc(value >= 1e9 && value < 1e10 ? value * 1000 : value), now);
}
