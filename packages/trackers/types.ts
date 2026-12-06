/**
 * Kaniyomi Trackers — unified types.
 *
 * ES: Tipos comunes para AniList y MyAnimeList. Siguen el modelo de Mihon/Aniyomi
 *     (`Tracker`, `Track`, `TrackSearch`): cada obra local se "vincula" a un id
 *     remoto y el progreso (capítulo/episodio) se sincroniza hacia el tracker.
 *
 * EN: Shared types for AniList and MyAnimeList, modelled after Mihon/Aniyomi's
 *     `Tracker` / `Track` / `TrackSearch`. A local title is *bound* to a remote
 *     media id and chapter/episode progress is pushed to the tracker.
 *
 * Conventions:
 *   - `score` is always normalized to a 0–10 scale (decimals allowed). Each
 *     client converts to/from its native format (AniList POINT_100, MAL 0–10 int).
 *   - Dates are `YYYY-MM-DD` strings (partial dates allowed: `YYYY` / `YYYY-MM`).
 *   - Timestamps (`expiresAt`, `updatedAt`) are epoch milliseconds.
 */
import type { MediaType } from '../../shared/types';

export type { MediaType };

export type TrackerProviderId = 'anilist' | 'mal';

export type TrackerListStatus = 'CURRENT' | 'COMPLETED' | 'PAUSED' | 'DROPPED' | 'PLANNING';

export const TRACKER_LIST_STATUSES: readonly TrackerListStatus[] = [
  'CURRENT',
  'COMPLETED',
  'PAUSED',
  'DROPPED',
  'PLANNING',
] as const;

/** Minimal fetch signature so callers can inject Electron's `net.fetch`, a proxy, or a mock. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface TrackerClientOptions {
  /** Defaults to `globalThis.fetch`. */
  fetch?: FetchLike;
  /** OAuth client id (AniList / MAL app registration). */
  clientId?: string;
  /** OAuth client secret (AniList code flow; optional for MAL "other"/public apps). */
  clientSecret?: string;
  /** Max automatic retries on HTTP 429 (honours `Retry-After`). Default 1. */
  maxRateLimitRetries?: number;
}

export interface TrackerCredentials {
  provider: TrackerProviderId;
  accessToken: string;
  tokenType: 'Bearer';
  refreshToken?: string;
  /** Epoch ms when `accessToken` stops working (if known). */
  expiresAt?: number;
  /** Client id used to obtain the token (needed for MAL refresh / public search). */
  clientId?: string;
  /** Cached viewer info, filled after `getViewer`. */
  userId?: number;
  username?: string;
}

/** Either a raw access token or a credentials object. */
export type TrackerAuth = string | TrackerCredentials;

export interface TrackerUserStats {
  anime?: {
    count: number;
    episodesWatched?: number;
    minutesWatched?: number;
    daysWatched?: number;
    /** 0–10 */
    meanScore?: number;
  };
  manga?: {
    count: number;
    chaptersRead?: number;
    volumesRead?: number;
    /** 0–10 */
    meanScore?: number;
  };
}

export interface TrackerUser {
  provider: TrackerProviderId;
  id: number;
  name: string;
  avatarUrl?: string;
  siteUrl: string;
  /** Provider-native score format (e.g. AniList `POINT_10_DECIMAL`), informational only. */
  scoreFormat?: string;
  stats: TrackerUserStats;
}

export interface TrackerSearchResult {
  provider: TrackerProviderId;
  remoteId: number;
  type: MediaType;
  title: string;
  alternativeTitles: string[];
  coverUrl?: string;
  bannerUrl?: string;
  description?: string;
  /** Provider format, e.g. `MANGA`, `NOVEL`, `TV`, `MOVIE`, `manhwa`. */
  format?: string;
  /** Provider publishing/airing status, e.g. `RELEASING`, `finished`. */
  publishingStatus?: string;
  /** Community score, 0–10. */
  score?: number;
  /** Total chapters (manga) or episodes (anime); `undefined` when ongoing/unknown. */
  totalCount?: number;
  totalVolumes?: number;
  startDate?: string;
  year?: number;
  genres: string[];
  isAdult?: boolean;
  /** Cross-reference: MAL id (exposed by AniList). */
  idMal?: number;
  url: string;
}

export interface TrackerListItem {
  provider: TrackerProviderId;
  remoteId: number;
  /** Provider list-entry id (AniList `MediaList.id`); MAL has none. */
  entryId?: number;
  type: MediaType;
  title: string;
  coverUrl?: string;
  status: TrackerListStatus;
  /** Chapters read / episodes watched. */
  progress: number;
  progressVolumes?: number;
  /** 0–10, `0`/undefined = unscored. */
  score?: number;
  totalCount?: number;
  isRepeating?: boolean;
  startedAt?: string;
  completedAt?: string;
  updatedAt?: number;
  url: string;
}

/** Link between a Kaniyomi library entry and a tracker entry (Mihon's `Track`). */
export interface TrackerBinding {
  provider: TrackerProviderId;
  remoteId: number;
  type: MediaType;
  /** Kaniyomi `LibraryEntry.mediaId` (`${sourceId}::${url}`). */
  localMediaId?: string;
  title?: string;
  /** Known total chapters/episodes — used to auto-complete. */
  totalCount?: number;
  /** Last progress we know the tracker has. */
  lastProgress?: number;
  status?: TrackerListStatus;
  score?: number;
}

export interface TrackerProgressUpdate {
  mediaId: number;
  type: MediaType;
  status?: TrackerListStatus;
  progress?: number;
  progressVolumes?: number;
  /** 0–10; `0` clears the score. */
  score?: number;
  isRepeating?: boolean;
  startedAt?: string;
  completedAt?: string;
}

export interface AuthUrlParams {
  clientId?: string;
  redirectUri?: string;
  /** Opaque CSRF value echoed back on redirect. */
  state?: string;
  /** MAL PKCE challenge (plain method ⇒ equals the verifier). */
  codeChallenge?: string;
  /** AniList: `code` (authorization code) or `token` (implicit). Default `code`. */
  responseType?: 'code' | 'token';
}

export interface ExchangeCodeParams {
  code: string;
  clientId?: string;
  clientSecret?: string;
  redirectUri?: string;
  /** MAL PKCE verifier. */
  codeVerifier?: string;
}

export interface TrackerSearchOptions {
  /** Optional for AniList (public API); MAL needs this OR `clientId`. */
  accessToken?: string;
  clientId?: string;
  limit?: number;
  /** Include adult/NSFW entries. Default false. */
  includeAdult?: boolean;
}

export interface FetchUserListOptions {
  /** AniList user id; resolved via `Viewer` when omitted. Ignored by MAL (`@me`). */
  userId?: number;
  /** Restrict to these statuses. */
  statuses?: TrackerListStatus[];
}

/**
 * Unified tracker client (Mihon's `Tracker` + `TrackerApi`).
 * Every authenticated call accepts a raw token or a `TrackerCredentials`.
 */
export interface TrackerClient {
  readonly id: TrackerProviderId;
  readonly name: string;
  getAuthUrl(params: AuthUrlParams): string;
  exchangeCode(params: ExchangeCodeParams): Promise<TrackerCredentials>;
  getViewer(auth: TrackerAuth): Promise<TrackerUser>;
  search(query: string, type: MediaType, options?: TrackerSearchOptions): Promise<TrackerSearchResult[]>;
  getEntry(auth: TrackerAuth, type: MediaType, mediaId: number): Promise<TrackerListItem | null>;
  updateProgress(auth: TrackerAuth, update: TrackerProgressUpdate): Promise<TrackerListItem>;
  fetchUserList(auth: TrackerAuth, type: MediaType, options?: FetchUserListOptions): Promise<TrackerListItem[]>;
}
