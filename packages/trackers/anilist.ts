/**
 * AniList tracker (GraphQL v2) — port of Mihon/Aniyomi's `Anilist` + `AnilistApi`.
 *
 * ES: Búsqueda pública sin credenciales; login por OAuth2 (code o implicit) o
 *     pegando un token personal. El progreso se guarda con `SaveMediaListEntry`.
 * EN: Public search works with zero credentials. Auth via OAuth2 authorization
 *     code, implicit grant, or a pasted personal token. Progress is written with
 *     `SaveMediaListEntry`.
 *
 * Desktop quick-connect options:
 *   1. Implicit:  open `getAuthUrl({ clientId, responseType: 'token' })`, then
 *                 `AniListTracker.parseImplicitRedirect(redirectedUrl)`.
 *   2. PIN code:  register the app with redirect `ANILIST_PIN_REDIRECT_URI`,
 *                 open `getAuthUrl({ clientId, redirectUri: ANILIST_PIN_REDIRECT_URI })`,
 *                 user pastes the code → `exchangeCode({ code, clientId, clientSecret, redirectUri })`.
 *   3. Token:     `AniListTracker.fromToken(pastedToken)`.
 *
 * AniList sends CORS headers, so this client works from the renderer as well.
 * Rate limit: 90 req/min (currently degraded to 30) — 429s are retried via `Retry-After`.
 */
import type { MediaType } from '../../shared/types';
import {
  TrackerError,
  clampScore,
  formatDateParts,
  parseDateParts,
  requestJson,
  resolveFetch,
  tokenOf,
} from './http';
import type {
  AuthUrlParams,
  ExchangeCodeParams,
  FetchLike,
  FetchUserListOptions,
  TrackerAuth,
  TrackerClient,
  TrackerClientOptions,
  TrackerCredentials,
  TrackerListItem,
  TrackerListStatus,
  TrackerProgressUpdate,
  TrackerSearchOptions,
  TrackerSearchResult,
  TrackerUser,
} from './types';

export const ANILIST_GRAPHQL_URL = 'https://graphql.anilist.co';
export const ANILIST_AUTHORIZE_URL = 'https://anilist.co/api/v2/oauth/authorize';
export const ANILIST_TOKEN_URL = 'https://anilist.co/api/v2/oauth/token';
/** Redirect URI that makes AniList display the code for copy/paste (no local server needed). */
export const ANILIST_PIN_REDIRECT_URI = 'https://anilist.co/api/v2/oauth/pin';

export type AniListMediaListStatus = 'CURRENT' | 'PLANNING' | 'COMPLETED' | 'DROPPED' | 'PAUSED' | 'REPEATING';

// ─────────────────────────────────────────────────────────────────────────────
// Status / score mapping
// ─────────────────────────────────────────────────────────────────────────────

export function toAniListStatus(status: TrackerListStatus, isRepeating = false): AniListMediaListStatus {
  if (isRepeating && (status === 'CURRENT' || status === 'COMPLETED')) return 'REPEATING';
  return status;
}

export function fromAniListStatus(status: AniListMediaListStatus | null | undefined): {
  status: TrackerListStatus;
  isRepeating: boolean;
} {
  if (status === 'REPEATING') return { status: 'CURRENT', isRepeating: true };
  return { status: status ?? 'PLANNING', isRepeating: false };
}

/**
 * Normalizes a score expressed in the user's AniList score format to 0–10.
 * Values above the format's max are treated as POINT_100 (AniList reports some
 * aggregate stats on a 100-point scale regardless of the user's format).
 */
export function normalizeUserScore(score: number | null | undefined, scoreFormat?: string): number | undefined {
  if (!score) return undefined;
  const max: Record<string, number> = { POINT_100: 100, POINT_10_DECIMAL: 10, POINT_10: 10, POINT_5: 5, POINT_3: 3 };
  const fmtMax = scoreFormat ? max[scoreFormat] : undefined;
  const scale = fmtMax && score <= fmtMax ? fmtMax : 100;
  return Math.round((score * 100) / scale) / 10;
}

/** AniList `POINT_100` int ↔ unified 0–10. */
const fromPoint100 = (v?: number | null) => (v ? Math.round(v) / 10 : undefined);
const toPoint100 = (v: number) => Math.round(clampScore(v) * 10);

// ─────────────────────────────────────────────────────────────────────────────
// GraphQL documents
// ─────────────────────────────────────────────────────────────────────────────

const MEDIA_FIELDS = /* GraphQL */ `
  id idMal type format status isAdult siteUrl
  title { userPreferred romaji english native }
  synonyms
  coverImage { extraLarge large }
  bannerImage
  description(asHtml: false)
  chapters volumes episodes
  averageScore meanScore
  startDate { year month day }
  seasonYear
  genres
`;

const LIST_ENTRY_FIELDS = /* GraphQL */ `
  id mediaId status progress progressVolumes repeat updatedAt
  score(format: POINT_100)
  startedAt { year month day }
  completedAt { year month day }
`;

const SEARCH_QUERY = /* GraphQL */ `
  query KaniyomiSearch($search: String, $type: MediaType, $perPage: Int, $isAdult: Boolean) {
    Page(page: 1, perPage: $perPage) {
      media(search: $search, type: $type, isAdult: $isAdult, sort: SEARCH_MATCH) { ${MEDIA_FIELDS} }
    }
  }
`;

const VIEWER_QUERY = /* GraphQL */ `
  query KaniyomiViewer {
    Viewer {
      id name siteUrl
      avatar { large medium }
      options { titleLanguage }
      mediaListOptions { scoreFormat }
      statistics {
        anime { count episodesWatched minutesWatched meanScore }
        manga { count chaptersRead volumesRead meanScore }
      }
    }
  }
`;

const ENTRY_QUERY = /* GraphQL */ `
  query KaniyomiEntry($id: Int) {
    Media(id: $id) {
      id type siteUrl chapters episodes
      title { userPreferred }
      coverImage { large }
      mediaListEntry { ${LIST_ENTRY_FIELDS} }
    }
  }
`;

const LIST_ENTRY_WITH_MEDIA = /* GraphQL */ `
  ${LIST_ENTRY_FIELDS}
  media { id type siteUrl chapters episodes title { userPreferred } coverImage { large } }
`;

const SAVE_ENTRY_MUTATION = /* GraphQL */ `
  mutation KaniyomiSaveEntry(
    $mediaId: Int, $status: MediaListStatus, $progress: Int, $progressVolumes: Int,
    $scoreRaw: Int, $startedAt: FuzzyDateInput, $completedAt: FuzzyDateInput
  ) {
    SaveMediaListEntry(
      mediaId: $mediaId, status: $status, progress: $progress, progressVolumes: $progressVolumes,
      scoreRaw: $scoreRaw, startedAt: $startedAt, completedAt: $completedAt
    ) { ${LIST_ENTRY_WITH_MEDIA} }
  }
`;

const LIST_COLLECTION_QUERY = /* GraphQL */ `
  query KaniyomiList($userId: Int, $type: MediaType, $statusIn: [MediaListStatus]) {
    MediaListCollection(userId: $userId, type: $type, status_in: $statusIn) {
      lists { isCustomList entries { ${LIST_ENTRY_WITH_MEDIA} } }
    }
  }
`;

// ─────────────────────────────────────────────────────────────────────────────
// Raw response shapes (only what we read)
// ─────────────────────────────────────────────────────────────────────────────

interface FuzzyDate {
  year: number | null;
  month: number | null;
  day: number | null;
}

interface AlMedia {
  id: number;
  idMal?: number | null;
  type: 'MANGA' | 'ANIME';
  format?: string | null;
  status?: string | null;
  isAdult?: boolean;
  siteUrl: string;
  title: { userPreferred: string; romaji?: string | null; english?: string | null; native?: string | null };
  synonyms?: string[];
  coverImage?: { extraLarge?: string | null; large?: string | null };
  bannerImage?: string | null;
  description?: string | null;
  chapters?: number | null;
  volumes?: number | null;
  episodes?: number | null;
  averageScore?: number | null;
  meanScore?: number | null;
  startDate?: FuzzyDate;
  seasonYear?: number | null;
  genres?: string[];
}

interface AlListEntry {
  id: number;
  mediaId: number;
  status: AniListMediaListStatus | null;
  progress: number | null;
  progressVolumes: number | null;
  repeat: number | null;
  updatedAt: number | null;
  score: number | null;
  startedAt: FuzzyDate | null;
  completedAt: FuzzyDate | null;
  media?: Pick<AlMedia, 'id' | 'type' | 'siteUrl' | 'chapters' | 'episodes' | 'title' | 'coverImage'>;
}

const toAlType = (type: MediaType) => (type === 'manga' ? 'MANGA' : 'ANIME');
const fromAlType = (type: 'MANGA' | 'ANIME'): MediaType => (type === 'MANGA' ? 'manga' : 'anime');

function stripHtml(text?: string | null): string | undefined {
  if (!text) return undefined;
  return text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ─────────────────────────────────────────────────────────────────────────────
// Client
// ─────────────────────────────────────────────────────────────────────────────

export class AniListTracker implements TrackerClient {
  readonly id = 'anilist' as const;
  readonly name = 'AniList';
  private readonly fetchFn: FetchLike;

  constructor(private readonly options: TrackerClientOptions = {}) {
    this.fetchFn = resolveFetch(options.fetch);
  }

  /** Wraps a pasted personal / implicit token (AniList tokens live 1 year, no refresh). */
  static fromToken(accessToken: string, expiresInSeconds = 365 * 24 * 3600): TrackerCredentials {
    return {
      provider: 'anilist',
      accessToken: accessToken.trim(),
      tokenType: 'Bearer',
      expiresAt: Date.now() + expiresInSeconds * 1000,
    };
  }

  /** Parses the implicit-grant redirect: `…#access_token=…&token_type=Bearer&expires_in=31536000`. */
  static parseImplicitRedirect(redirectedUrl: string): TrackerCredentials {
    const hashIndex = redirectedUrl.indexOf('#');
    const params = new URLSearchParams(hashIndex >= 0 ? redirectedUrl.slice(hashIndex + 1) : redirectedUrl);
    const token = params.get('access_token');
    if (!token) throw new TrackerError('No access_token in AniList redirect', 'anilist');
    return AniListTracker.fromToken(token, Number(params.get('expires_in')) || undefined);
  }

  getAuthUrl({ clientId = this.options.clientId, redirectUri, state, responseType = 'code' }: AuthUrlParams = {}): string {
    if (!clientId) throw new Error('AniList getAuthUrl requires a clientId');
    const params = new URLSearchParams({ client_id: clientId, response_type: responseType });
    // Implicit grant uses the redirect registered with the client; passing it is optional.
    if (redirectUri) params.set('redirect_uri', redirectUri);
    if (state) params.set('state', state);
    return `${ANILIST_AUTHORIZE_URL}?${params}`;
  }

  async exchangeCode({
    code,
    clientId = this.options.clientId,
    clientSecret = this.options.clientSecret,
    redirectUri = ANILIST_PIN_REDIRECT_URI,
  }: ExchangeCodeParams): Promise<TrackerCredentials> {
    if (!clientId || !clientSecret) throw new Error('AniList exchangeCode requires clientId and clientSecret');
    const res = await requestJson<{ access_token: string; refresh_token?: string; expires_in?: number }>(
      'anilist',
      this.fetchFn,
      ANILIST_TOKEN_URL,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          code: code.trim(),
        }),
      },
    );
    return {
      provider: 'anilist',
      accessToken: res.access_token,
      tokenType: 'Bearer',
      refreshToken: res.refresh_token,
      expiresAt: res.expires_in ? Date.now() + res.expires_in * 1000 : undefined,
      clientId,
    };
  }

  /** Low-level GraphQL call. `auth` optional — public queries need no token. */
  async graphql<T>(query: string, variables: Record<string, unknown> = {}, auth?: TrackerAuth): Promise<T> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (auth) headers.Authorization = `Bearer ${tokenOf(auth)}`;
    const res = await requestJson<{ data?: T; errors?: Array<{ message: string; status?: number }> }>(
      'anilist',
      this.fetchFn,
      ANILIST_GRAPHQL_URL,
      { method: 'POST', headers, body: JSON.stringify({ query, variables }) },
      this.options.maxRateLimitRetries ?? 1,
    );
    if (res.errors?.length) {
      throw new TrackerError(`AniList: ${res.errors[0].message}`, 'anilist', res.errors[0].status, res.errors);
    }
    if (!res.data) throw new TrackerError('AniList: empty response', 'anilist');
    return res.data;
  }

  async search(query: string, type: MediaType, options: TrackerSearchOptions = {}): Promise<TrackerSearchResult[]> {
    const data = await this.graphql<{ Page: { media: AlMedia[] } }>(
      SEARCH_QUERY,
      {
        search: query,
        type: toAlType(type),
        perPage: Math.min(Math.max(options.limit ?? 20, 1), 50),
        isAdult: options.includeAdult ? undefined : false,
      },
      options.accessToken,
    );
    return data.Page.media.map((m) => this.mapSearchResult(m));
  }

  async getViewer(auth: TrackerAuth): Promise<TrackerUser> {
    const { Viewer: v } = await this.graphql<{
      Viewer: {
        id: number;
        name: string;
        siteUrl: string;
        avatar?: { large?: string; medium?: string };
        mediaListOptions?: { scoreFormat?: string };
        statistics?: {
          anime?: { count: number; episodesWatched: number; minutesWatched: number; meanScore: number };
          manga?: { count: number; chaptersRead: number; volumesRead: number; meanScore: number };
        };
      };
    }>(VIEWER_QUERY, {}, auth);
    const mean = (s?: number) => normalizeUserScore(s, v.mediaListOptions?.scoreFormat);
    const a = v.statistics?.anime;
    const m = v.statistics?.manga;
    return {
      provider: 'anilist',
      id: v.id,
      name: v.name,
      avatarUrl: v.avatar?.large ?? v.avatar?.medium,
      siteUrl: v.siteUrl,
      scoreFormat: v.mediaListOptions?.scoreFormat,
      stats: {
        anime: a && {
          count: a.count,
          episodesWatched: a.episodesWatched,
          minutesWatched: a.minutesWatched,
          daysWatched: Math.round((a.minutesWatched / 1440) * 10) / 10,
          meanScore: mean(a.meanScore),
        },
        manga: m && {
          count: m.count,
          chaptersRead: m.chaptersRead,
          volumesRead: m.volumesRead,
          meanScore: mean(m.meanScore),
        },
      },
    };
  }

  async getEntry(auth: TrackerAuth, _type: MediaType, mediaId: number): Promise<TrackerListItem | null> {
    const { Media } = await this.graphql<{ Media: AlMedia & { mediaListEntry: AlListEntry | null } }>(
      ENTRY_QUERY,
      { id: mediaId },
      auth,
    );
    if (!Media?.mediaListEntry) return null;
    return this.mapListEntry({ ...Media.mediaListEntry, media: Media });
  }

  async updateProgress(auth: TrackerAuth, update: TrackerProgressUpdate): Promise<TrackerListItem> {
    const variables: Record<string, unknown> = { mediaId: update.mediaId };
    if (update.status) variables.status = toAniListStatus(update.status, update.isRepeating);
    else if (update.isRepeating) variables.status = 'REPEATING';
    if (update.progress !== undefined) variables.progress = Math.max(0, Math.floor(update.progress));
    if (update.progressVolumes !== undefined) variables.progressVolumes = Math.max(0, Math.floor(update.progressVolumes));
    if (update.score !== undefined) variables.scoreRaw = toPoint100(update.score);
    if (update.startedAt) variables.startedAt = parseDateParts(update.startedAt);
    if (update.completedAt) variables.completedAt = parseDateParts(update.completedAt);

    const { SaveMediaListEntry } = await this.graphql<{ SaveMediaListEntry: AlListEntry }>(
      SAVE_ENTRY_MUTATION,
      variables,
      auth,
    );
    return this.mapListEntry(SaveMediaListEntry);
  }

  async fetchUserList(auth: TrackerAuth, type: MediaType, options: FetchUserListOptions = {}): Promise<TrackerListItem[]> {
    const userId =
      options.userId ?? (typeof auth !== 'string' ? auth.userId : undefined) ?? (await this.getViewer(auth)).id;
    const statusIn = options.statuses?.flatMap((s) => (s === 'CURRENT' ? ['CURRENT', 'REPEATING'] : [s]));
    const { MediaListCollection } = await this.graphql<{
      MediaListCollection: { lists: Array<{ isCustomList: boolean; entries: AlListEntry[] }> };
    }>(LIST_COLLECTION_QUERY, { userId, type: toAlType(type), statusIn }, auth);

    // Custom lists repeat entries already present in status lists — dedupe by entry id.
    const seen = new Set<number>();
    const items: TrackerListItem[] = [];
    for (const list of MediaListCollection.lists) {
      if (list.isCustomList) continue;
      for (const entry of list.entries) {
        if (seen.has(entry.id)) continue;
        seen.add(entry.id);
        items.push(this.mapListEntry(entry));
      }
    }
    return items;
  }

  // ── mapping ────────────────────────────────────────────────────────────────

  private mapSearchResult(m: AlMedia): TrackerSearchResult {
    const type = fromAlType(m.type);
    const alt = [m.title.romaji, m.title.english, m.title.native, ...(m.synonyms ?? [])].filter(
      (t): t is string => !!t && t !== m.title.userPreferred,
    );
    const score = m.averageScore ?? m.meanScore;
    return {
      provider: 'anilist',
      remoteId: m.id,
      type,
      title: m.title.userPreferred,
      alternativeTitles: [...new Set(alt)],
      coverUrl: m.coverImage?.extraLarge ?? m.coverImage?.large ?? undefined,
      bannerUrl: m.bannerImage ?? undefined,
      description: stripHtml(m.description),
      format: m.format ?? undefined,
      publishingStatus: m.status ?? undefined,
      score: score ? score / 10 : undefined,
      totalCount: (type === 'manga' ? m.chapters : m.episodes) ?? undefined,
      totalVolumes: m.volumes ?? undefined,
      startDate: formatDateParts(m.startDate),
      year: m.startDate?.year ?? m.seasonYear ?? undefined,
      genres: m.genres ?? [],
      isAdult: m.isAdult,
      idMal: m.idMal ?? undefined,
      url: m.siteUrl,
    };
  }

  private mapListEntry(e: AlListEntry): TrackerListItem {
    const media = e.media;
    const type = media ? fromAlType(media.type) : 'manga';
    const { status, isRepeating } = fromAniListStatus(e.status);
    return {
      provider: 'anilist',
      remoteId: e.mediaId,
      entryId: e.id,
      type,
      title: media?.title.userPreferred ?? '',
      coverUrl: media?.coverImage?.large ?? undefined,
      status,
      isRepeating,
      progress: e.progress ?? 0,
      progressVolumes: e.progressVolumes ?? undefined,
      score: fromPoint100(e.score),
      totalCount: (type === 'manga' ? media?.chapters : media?.episodes) ?? undefined,
      startedAt: formatDateParts(e.startedAt),
      completedAt: formatDateParts(e.completedAt),
      updatedAt: e.updatedAt ? e.updatedAt * 1000 : undefined,
      url: media?.siteUrl ?? `https://anilist.co/${type}/${e.mediaId}`,
    };
  }
}
