import type { MediaType, ProgressEntry, ProgressPage } from '@shared/types';
import { api } from './api';

/** Titles of each type that «Historial» reads. */
export const HISTORY_LIMIT = 500;

/** The last entry of each title, newest first. Each type has its own limit: many manga never hide the anime. */
export async function recentHistory(): Promise<Record<MediaType, ProgressEntry[]>> {
  const [anime, manga] = await Promise.all([api().getHistory(HISTORY_LIMIT, 'anime'), api().getHistory(HISTORY_LIMIT, 'manga')]);
  return { anime, manga };
}

/** Rough average used to turn pages read into reading time. */
const SECONDS_PER_PAGE = 12;

/** Seconds spent on one entry: playback position for anime, pages × average for manga. */
function secondsSpent(h: ProgressEntry): number {
  if (h.type === 'anime') return Math.max(0, h.completed && h.total > 0 ? h.total : h.position);
  // Marked as read, or read on another device: nobody knows its pages.
  if (h.completed && h.total <= 0) return 0;
  return Math.max(0, h.completed ? h.total : h.position + 1) * SECONDS_PER_PAGE;
}

export interface ReadingTotals {
  /** Titles with some progress. */
  started: number;
  itemsDone: number;
  itemsInProgress: number;
  seconds: number;
}

/** Counts every chapter and episode, page by page: `getHistory` only has the last one of each title. */
export async function readingTotals(): Promise<Record<MediaType, ReadingTotals>> {
  const of = () => ({ titles: new Set<string>(), itemsDone: 0, itemsInProgress: 0, seconds: 0 });
  const sums = { anime: of(), manga: of() };
  for (let after: number | null = 0; after !== null; ) {
    const page: ProgressPage = await api().getProgressPage(after, 2000);
    for (const h of page.entries) {
      const sum = sums[h.type];
      if (!sum) continue;
      sum.titles.add(h.mediaId);
      if (h.completed) sum.itemsDone++;
      else sum.itemsInProgress++;
      sum.seconds += secondsSpent(h);
    }
    after = page.next;
  }
  const total = ({ titles, ...rest }: ReturnType<typeof of>): ReadingTotals => ({ started: titles.size, ...rest });
  return { anime: total(sums.anime), manga: total(sums.manga) };
}
