/**
 * Kaniyomi Trackers — public entry point (AniList + MyAnimeList).
 *
 * ES: Re-exporta los clientes, los tipos y el helper de auto-sincronización
 *     `syncProgressToTrackers`, que replica `TrackChapter`/`updateTrackChapterRead`
 *     de Mihon: sólo sube el progreso (nunca lo baja), pasa a CURRENT al empezar
 *     y a COMPLETED al llegar al total, poniendo fechas de inicio/fin.
 * EN: Re-exports clients, types and the `syncProgressToTrackers` auto-sync
 *     helper, mirroring Mihon's `TrackChapter`: progress only moves forward,
 *     status becomes CURRENT on start and COMPLETED at the total, with
 *     start/finish dates filled in.
 *
 *   import { createTracker, syncProgressToTrackers } from '../../packages/trackers';
 */
import { AniListTracker } from './anilist';
import { TrackerError, todayIso } from './http';
import { MalTracker } from './mal';
import type {
  TrackerBinding,
  TrackerClient,
  TrackerClientOptions,
  TrackerCredentials,
  TrackerListItem,
  TrackerProgressUpdate,
  TrackerProviderId,
} from './types';

export {
  ANILIST_AUTHORIZE_URL,
  ANILIST_GRAPHQL_URL,
  ANILIST_PIN_REDIRECT_URI,
  ANILIST_TOKEN_URL,
  AniListTracker,
  fromAniListStatus,
  normalizeUserScore,
  toAniListStatus,
} from './anilist';
export type { AniListMediaListStatus } from './anilist';
export {
  MAL_API_URL,
  MAL_AUTHORIZE_URL,
  MAL_MAX_QUERY_LENGTH,
  MAL_TOKEN_URL,
  MalTracker,
  PKCE_CHARSET,
  buildMalAuthUrl,
  fromMalStatus,
  generatePkcePair,
  isValidPkceVerifier,
  toMalStatus,
} from './mal';
export type { MalAnimeStatus, MalListStatus, MalMangaStatus, PkcePair } from './mal';
export { TrackerError } from './http';
export { TRACKER_LIST_STATUSES } from './types';
export type * from './types';

export const TRACKER_PROVIDERS: readonly TrackerProviderId[] = ['anilist', 'mal'] as const;

export function createTracker(provider: 'anilist', options?: TrackerClientOptions): AniListTracker;
export function createTracker(provider: 'mal', options?: TrackerClientOptions): MalTracker;
export function createTracker(provider: TrackerProviderId, options?: TrackerClientOptions): TrackerClient;
export function createTracker(provider: TrackerProviderId, options: TrackerClientOptions = {}): TrackerClient {
  switch (provider) {
    case 'anilist':
      return new AniListTracker(options);
    case 'mal':
      return new MalTracker(options);
    default:
      throw new Error(`Unknown tracker provider: ${String(provider)}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Auto-sync
// ─────────────────────────────────────────────────────────────────────────────

export type TrackerCredentialsMap = Partial<Record<TrackerProviderId, TrackerCredentials>>;

export interface SyncProgressOptions {
  /** Pre-built clients (e.g. with an injected fetch). Created on demand otherwise. */
  clients?: Partial<Record<TrackerProviderId, TrackerClient>>;
  /** Options for clients created on demand. */
  clientOptions?: Partial<Record<TrackerProviderId, TrackerClientOptions>>;
  /** Called when an expired MAL token was refreshed — persist the new credentials. */
  onCredentialsRefreshed?: (credentials: TrackerCredentials) => void | Promise<void>;
  /** Mark COMPLETED when progress reaches the known total. Default true. */
  autoComplete?: boolean;
  /** Override "today" (tests). */
  now?: Date;
}

export type SyncOutcome = 'updated' | 'skipped' | 'error';

export interface SyncProgressResult {
  binding: TrackerBinding;
  outcome: SyncOutcome;
  /** `not-logged-in` | `invalid-progress` | `already-up-to-date` */
  reason?: string;
  previousProgress?: number;
  item?: TrackerListItem;
  error?: unknown;
  /** Binding with `lastProgress`/`status`/`totalCount` refreshed — persist it. */
  updatedBinding: TrackerBinding;
}

const REFRESH_SKEW_MS = 60_000;

/**
 * Pushes `chapterOrEpisodeNumber` to every bound tracker in parallel.
 * Never throws: each binding gets its own `SyncProgressResult`.
 */
export async function syncProgressToTrackers(
  bindings: TrackerBinding[],
  credentials: TrackerCredentialsMap | TrackerCredentials[],
  chapterOrEpisodeNumber: number,
  options: SyncProgressOptions = {},
): Promise<SyncProgressResult[]> {
  const credsMap: TrackerCredentialsMap = Array.isArray(credentials)
    ? Object.fromEntries(credentials.map((c) => [c.provider, c]))
    : { ...credentials };
  const clients: Partial<Record<TrackerProviderId, TrackerClient>> = { ...options.clients };
  const clientFor = (p: TrackerProviderId) => (clients[p] ??= createTracker(p, options.clientOptions?.[p]));
  const now = options.now ?? new Date();
  const today = todayIso(now);
  const progress = Math.floor(chapterOrEpisodeNumber);

  // One refresh per provider even when several bindings share it.
  const refreshing = new Map<TrackerProviderId, Promise<TrackerCredentials>>();
  const freshCredentials = (provider: TrackerProviderId): Promise<TrackerCredentials> | undefined => {
    const creds = credsMap[provider];
    if (!creds) return undefined;
    const expired = creds.expiresAt !== undefined && creds.expiresAt - REFRESH_SKEW_MS <= now.getTime();
    if (!expired || provider !== 'mal' || !creds.refreshToken) return Promise.resolve(creds);
    let p = refreshing.get(provider);
    if (!p) {
      const mal = clientFor('mal') as MalTracker;
      p = mal.refreshToken(creds.refreshToken, creds.clientId).then(async (fresh) => {
        const merged = { ...creds, ...fresh, userId: creds.userId, username: creds.username };
        credsMap.mal = merged;
        await options.onCredentialsRefreshed?.(merged);
        return merged;
      });
      refreshing.set(provider, p);
    }
    return p;
  };

  return Promise.all(
    bindings.map(async (binding): Promise<SyncProgressResult> => {
      const base = { binding, updatedBinding: binding };
      if (!Number.isFinite(progress) || progress <= 0) {
        return { ...base, outcome: 'skipped', reason: 'invalid-progress' };
      }
      const credsPromise = freshCredentials(binding.provider);
      if (!credsPromise) return { ...base, outcome: 'skipped', reason: 'not-logged-in' };

      try {
        const creds = await credsPromise;
        const client = clientFor(binding.provider);
        const entry = await client.getEntry(creds, binding.type, binding.remoteId);
        const previous = entry?.progress ?? 0;
        const total = entry?.totalCount ?? binding.totalCount;

        if (entry && progress <= previous) {
          return {
            ...base,
            outcome: 'skipped',
            reason: 'already-up-to-date',
            previousProgress: previous,
            item: entry,
            updatedBinding: { ...binding, lastProgress: previous, status: entry.status, totalCount: total },
          };
        }

        const update: TrackerProgressUpdate = {
          mediaId: binding.remoteId,
          type: binding.type,
          progress: total ? Math.min(progress, total) : progress,
        };
        if ((options.autoComplete ?? true) && total && progress >= total) {
          update.status = 'COMPLETED';
          update.isRepeating = false;
          if (!entry?.completedAt) update.completedAt = today;
        } else if (!entry || entry.status !== 'CURRENT') {
          update.status = 'CURRENT';
        }
        if (!entry?.startedAt) update.startedAt = today;

        const saved = await client.updateProgress(creds, update);
        const item: TrackerListItem = {
          ...saved,
          title: saved.title || entry?.title || binding.title || '',
          coverUrl: saved.coverUrl ?? entry?.coverUrl,
          totalCount: saved.totalCount ?? total,
        };
        return {
          ...base,
          outcome: 'updated',
          previousProgress: previous,
          item,
          updatedBinding: { ...binding, lastProgress: item.progress, status: item.status, totalCount: item.totalCount },
        };
      } catch (error) {
        return { ...base, outcome: 'error', error, reason: error instanceof TrackerError ? error.message : String(error) };
      }
    }),
  );
}
