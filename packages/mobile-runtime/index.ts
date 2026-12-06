import { createAnimeExtensions } from '../../extensions/anime';
import { createMangaExtensions } from '../../extensions/manga';
import { isAnimeSource, isMangaSource, type AnyKaniyomiSource } from '../extension-sdk/base';
import type { ExtensionMeta, KaniyomiApi } from '../../shared/types';
import { withProxiedFetch } from './proxyFetch';

type MobileExtensionRuntime = Pick<KaniyomiApi,
  'getPopular' | 'getLatest' | 'search' | 'getDetails' | 'getChaptersOrEpisodes' |
  'getMangaPages' | 'getAnimeVideos'
> & {
  listExtensions(): ExtensionMeta[];
  hasSource(sourceId: string): boolean;
};

export function createMobileExtensionRuntime(getProxyBaseUrl: () => string): MobileExtensionRuntime {
  let sources: Map<string, AnyKaniyomiSource> | undefined;

  function getSources(): Map<string, AnyKaniyomiSource> {
    return sources ??= new Map(
      [...createMangaExtensions(), ...createAnimeExtensions()].map((source) => [source.id, source]),
    );
  }

  async function run<T>(sourceId: string, operation: (source: AnyKaniyomiSource) => Promise<T>): Promise<T> {
    const source = getSources().get(sourceId);
    if (!source) throw new Error(`Unknown source "${sourceId}"`);
    return withProxiedFetch(getProxyBaseUrl(), () => operation(source));
  }

  return {
    listExtensions: () => Array.from(getSources().values(), (source) => source.toMeta({ isBuiltIn: true })),
    hasSource: (sourceId) => getSources().has(sourceId),
    getPopular: (sourceId, page) => run(sourceId, (source) => source.getPopular(page)),
    getLatest: (sourceId, page) => run(sourceId, (source) => source.getLatest(page)),
    search: (sourceId, query, page) => run(sourceId, (source) => source.search(query, page)),
    getDetails: (sourceId, mediaUrl) => run(sourceId, (source) => source.getDetails(mediaUrl)),
    getChaptersOrEpisodes: (sourceId, mediaUrl) =>
      run(sourceId, (source) => source.getChaptersOrEpisodes(mediaUrl)),
    getMangaPages: (sourceId, chapterUrl) => run(sourceId, (source) => {
      if (!isMangaSource(source)) throw new Error(`Source "${source.id}" is not a manga source`);
      return source.getPageList(chapterUrl);
    }),
    getAnimeVideos: (sourceId, episodeUrl) => run(sourceId, (source) => {
      if (!isAnimeSource(source)) throw new Error(`Source "${source.id}" is not an anime source`);
      return source.getVideoList(episodeUrl);
    }),
  };
}
