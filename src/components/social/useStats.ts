import { useMemo } from 'react';
import type { UserStats } from '@shared/social-types';
import { collectLocalSyncData } from '@/lib/socialClient';
import { useAsync } from '@/lib/hooks';

export interface DisplayStats {
  manga: number;
  anime: number;
  chapters: number;
  episodes: number;
  hours: number;
  favorites: number;
}

/** Stats computed from this device's library + progress (works offline). */
export function useLocalStats(dep: unknown) {
  return useAsync(async (): Promise<UserStats> => {
    const { library, progress } = await collectLocalSyncData();
    const anime = progress.filter((p) => p.type === 'anime');
    const seconds = anime.reduce((acc, p) => acc + (p.completed ? p.total : p.position), 0);
    return {
      mangaInLibrary: library.filter((l) => l.type === 'manga').length,
      animeInLibrary: library.filter((l) => l.type === 'anime').length,
      chaptersCompleted: progress.filter((p) => p.type === 'manga' && p.completed).length,
      episodesCompleted: anime.filter((p) => p.completed).length,
      animeMinutesWatched: Math.round(seconds / 60),
      favoritesCount: library.filter((l) => /favorit/i.test(l.category)).length,
    };
  }, [dep]);
}

export function toDisplayStats(...sources: Array<Partial<UserStats> | undefined | null>): DisplayStats {
  const pick = (k: keyof UserStats) => Math.max(0, ...sources.map((s) => Number(s?.[k] ?? 0) || 0));
  return {
    manga: pick('mangaInLibrary'),
    anime: pick('animeInLibrary'),
    chapters: pick('chaptersCompleted'),
    episodes: pick('episodesCompleted'),
    hours: Math.round((pick('animeMinutesWatched') / 60) * 10) / 10,
    favorites: pick('favoritesCount'),
  };
}

/** Best-known stats for the signed-in user: server snapshot merged with local data. */
export function useMyStats(serverStats: UserStats | undefined, dep: unknown): DisplayStats {
  const local = useLocalStats(dep);
  return useMemo(() => toDisplayStats(serverStats, local.data), [serverStats, local.data]);
}
