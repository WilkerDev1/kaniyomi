import type { MediaType, ProgressEntry } from '@shared/types';
import { api } from './api';

/** Titles of each type that «Historial» and «Estadísticas» read. */
export const HISTORY_LIMIT = 500;

/** The last entry of each title, newest first. Each type has its own limit: many manga never hide the anime. */
export async function recentHistory(): Promise<Record<MediaType, ProgressEntry[]>> {
  const [anime, manga] = await Promise.all([api().getHistory(HISTORY_LIMIT, 'anime'), api().getHistory(HISTORY_LIMIT, 'manga')]);
  return { anime, manga };
}
