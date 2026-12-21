import { createAnimeExtensions } from '../../extensions/anime';
import { createMangaExtensions } from '../../extensions/manga';
import { isAnimeSource, isMangaSource, type AnyKaniyomiSource } from '../extension-sdk/base';
import type { ExtensionMeta, KaniyomiApi } from '../../shared/types';
import { describeCustomExtension, isTrustedCode, loadCustomExtension, rememberTrustedCode } from './customExtension';
import { withProxiedFetch } from './proxyFetch';

export { matchBuiltInSourceForRepoEntry, type RepoSourceEntry } from './repoMatch';

export interface CustomExtensionRecord {
  id: string;
  code: string;
  enabled: boolean;
}

export type MobileExtensionRuntime = Pick<KaniyomiApi,
  'getPopular' | 'getLatest' | 'search' | 'getSourceFilters' | 'getDetails' | 'getChaptersOrEpisodes' |
  'getMangaPages' | 'getAnimeVideos'
> & {
  listExtensions(): ExtensionMeta[];
  hasSource(sourceId: string): boolean;
  registerCustomExtension(record: CustomExtensionRecord): Promise<void>;
  setExtensionEnabled(id: string, enabled: boolean): void;
  getPingTargets(): Array<{ id: string; baseUrl: string }>;
};

interface CustomExtension {
  code: string;
  /** Switch stored by the core, which starts on for every new file. */
  enabled: boolean;
  /** The user enabled exactly this code. Nothing is evaluated before that. */
  trusted: boolean;
  /** Read from the text of the file until it runs, from the source itself afterwards. */
  meta: ExtensionMeta;
  source?: Promise<AnyKaniyomiSource>;
}

/** Module level, so `trustCustomExtension` reaches the runtime the app created. */
const customExtensions = new Map<string, CustomExtension>();

const isRunnable = ({ enabled, trusted }: CustomExtension) => enabled && trusted;

/** Evaluates the code once. Callers must have checked that the user trusts it. */
function loadExtension(id: string, extension: CustomExtension): Promise<AnyKaniyomiSource> {
  extension.source ??= loadCustomExtension(id, extension.code).then(
    (source) => {
      extension.meta = source.toMeta();
      return source;
    },
    (error) => {
      extension.source = undefined; // the next attempt starts over
      throw error;
    },
  );
  return extension.source;
}

/**
 * Explicit opt-in: call it only from a tap on «Confiar» / «Activar» or after the user picks a file.
 * Evaluates the code, rejecting when it does not load, and remembers it across restarts. New code
 * under the same id needs a new opt-in. Ids this runtime does not serve are ignored.
 */
export async function trustCustomExtension(id: string): Promise<void> {
  const extension = customExtensions.get(id);
  if (!extension) return;
  await loadExtension(id, extension);
  extension.trusted = true;
  await rememberTrustedCode(id, extension.code);
}

export function createMobileExtensionRuntime(getProxyBaseUrl: () => string): MobileExtensionRuntime {
  const builtIns = new Map(
    [...createMangaExtensions(), ...createAnimeExtensions()].map((source) => [source.id, { source, enabled: true }]),
  );

  async function registerCustomExtension({ id, code, enabled }: CustomExtensionRecord): Promise<void> {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(id)) throw new Error(`Invalid extension id "${id}"`);
    if (builtIns.has(id)) throw new Error(`Extension "${id}" is built in`);

    const extension: CustomExtension = { code, enabled, trusted: false, meta: describeCustomExtension(id, code) };
    customExtensions.set(id, extension);
    // `enabled` is the core's default for new files, not a decision of the user: trust is.
    if (await isTrustedCode(id, code)) extension.trusted = true;
    if (!isRunnable(extension) || customExtensions.get(id) !== extension) return;
    try {
      await loadExtension(id, extension);
    } catch (error) {
      // Stays listed as disabled; enabling it again retries and reports the error.
      extension.trusted = false;
      console.warn(`[kaniyomi] custom extension "${id}" does not load:`, error);
    }
  }

  function setExtensionEnabled(id: string, enabled: boolean): void {
    const extension = builtIns.get(id) ?? customExtensions.get(id);
    if (!extension) throw new Error(`Unknown source "${id}"`);
    extension.enabled = enabled;
  }

  async function enabledSource(id: string): Promise<AnyKaniyomiSource> {
    const builtIn = builtIns.get(id);
    if (builtIn?.enabled) return builtIn.source;
    const custom = customExtensions.get(id);
    if (custom && isRunnable(custom)) return loadExtension(id, custom);
    throw new Error(builtIn || custom ? `Source "${id}" is disabled` : `Unknown source "${id}"`);
  }

  async function run<T>(sourceId: string, operation: (source: AnyKaniyomiSource) => Promise<T>): Promise<T> {
    const source = await enabledSource(sourceId);
    return withProxiedFetch(getProxyBaseUrl(), () => operation(source));
  }

  function listExtensions(): ExtensionMeta[] {
    return [
      ...Array.from(builtIns.values(), ({ source, enabled }) => source.toMeta({ enabled, isBuiltIn: true })),
      ...Array.from(customExtensions.values(), (extension) => ({ ...extension.meta, enabled: isRunnable(extension), isBuiltIn: false })),
    ];
  }

  return {
    listExtensions,
    hasSource: (sourceId) => builtIns.has(sourceId) || customExtensions.has(sourceId),
    registerCustomExtension,
    setExtensionEnabled,
    getPingTargets: () => listExtensions()
      .filter(({ enabled, baseUrl }) => enabled && baseUrl)
      .map(({ id, baseUrl }) => ({ id, baseUrl })),
    getPopular: (sourceId, page) => run(sourceId, (source) => source.getPopular(page)),
    getLatest: (sourceId, page) => run(sourceId, (source) => source.getLatest(page)),
    search: (sourceId, query, page, filters) => run(sourceId, (source) => source.search(query, page, filters)),
    getSourceFilters: (sourceId) => run(sourceId, async (source) => (await source.getFilterList()) ?? []),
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
