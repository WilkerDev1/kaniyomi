/**
 * MyAnimeList tracker (API v2 + OAuth2 PKCE) — port of Mihon/Aniyomi's
 * `MyAnimeList` + `MyAnimeListApi`.
 *
 * ES: MAL sólo soporta PKCE con `code_challenge_method=plain` (el challenge es
 *     el mismo verifier). Los tokens duran ~31 días y se renuevan con
 *     `refreshToken`. La API de MAL NO envía cabeceras CORS: úsala desde el
 *     proceso principal de Electron / Node, o inyecta un `fetch` que pase por él.
 * EN: MAL only supports PKCE with `code_challenge_method=plain` (challenge ===
 *     verifier). Tokens last ~31 days and are renewed via `refreshToken`. The
 *     MAL API sends NO CORS headers — call it from Electron's main process / Node,
 *     or inject a `fetch` that is proxied through it.
 *
 * Flow:
 *   const { codeVerifier, codeChallenge } = generatePkcePair();
 *   open(mal.getAuthUrl({ clientId, redirectUri, codeChallenge, state }));
 *   // redirect → ?code=…&state=…
 *   const creds = await mal.exchangeCode({ code, clientId, redirectUri, codeVerifier });
 */
import type { MediaType } from '../../shared/types';
import { TrackerError, clampScore, requestJson, resolveFetch, tokenOf } from './http';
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

export const MAL_API_URL = 'https://api.myanimelist.net/v2';
export const MAL_AUTHORIZE_URL = 'https://myanimelist.net/v1/oauth2/authorize';
export const MAL_TOKEN_URL = 'https://myanimelist.net/v1/oauth2/token';
/** MAL rejects `q` longer than 64 chars. */
export const MAL_MAX_QUERY_LENGTH = 64;

export type MalAnimeStatus = 'watching' | 'completed' | 'on_hold' | 'dropped' | 'plan_to_watch';
export type MalMangaStatus = 'reading' | 'completed' | 'on_hold' | 'dropped' | 'plan_to_read';
export type MalListStatus = MalAnimeStatus | MalMangaStatus;

// ─────────────────────────────────────────────────────────────────────────────
// PKCE (RFC 7636, `plain` method as required by MAL)
// ─────────────────────────────────────────────────────────────────────────────

/** RFC 7636 §4.1 unreserved characters: [A-Z] [a-z] [0-9] "-" "." "_" "~". */
export const PKCE_CHARSET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~';

export interface PkcePair {
  codeVerifier: string;
  /** With `plain`, identical to `codeVerifier`. */
  codeChallenge: string;
  codeChallengeMethod: 'plain';
}

/**
 * Generates a cryptographically random verifier (43–128 chars, default 128)
 * using unbiased rejection sampling over the unreserved charset.
 */
export function generatePkcePair(length = 128): PkcePair {
  if (!Number.isInteger(length) || length < 43 || length > 128) {
    throw new RangeError('PKCE verifier length must be an integer between 43 and 128');
  }
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj?.getRandomValues) throw new Error('Web Crypto (crypto.getRandomValues) is unavailable');
  const limit = 256 - (256 % PKCE_CHARSET.length); // 198 → avoid modulo bias
  let verifier = '';
  while (verifier.length < length) {
    const bytes = cryptoObj.getRandomValues(new Uint8Array(length * 2));
    for (const b of bytes) {
      if (b < limit) verifier += PKCE_CHARSET[b % PKCE_CHARSET.length];
      if (verifier.length === length) break;
    }
  }
  return { codeVerifier: verifier, codeChallenge: verifier, codeChallengeMethod: 'plain' };
}

export function isValidPkceVerifier(v: string): boolean {
  return /^[A-Za-z0-9\-._~]{43,128}$/.test(v);
}

/** Positional helper matching MAL's docs: authorize URL for the PKCE code flow. */
export function buildMalAuthUrl(clientId: string, redirectUri: string | undefined, codeChallenge: string, state?: string): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    code_challenge: codeChallenge,
    code_challenge_method: 'plain',
  });
  if (redirectUri) params.set('redirect_uri', redirectUri);
  if (state) params.set('state', state);
  return `${MAL_AUTHORIZE_URL}?${params}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// Status mapping
// ─────────────────────────────────────────────────────────────────────────────

export function toMalStatus(status: TrackerListStatus, type: MediaType): MalListStatus {
  switch (status) {
    case 'CURRENT':
      return type === 'manga' ? 'reading' : 'watching';
    case 'COMPLETED':
      return 'completed';
    case 'PAUSED':
      return 'on_hold';
    case 'DROPPED':
      return 'dropped';
    case 'PLANNING':
      return type === 'manga' ? 'plan_to_read' : 'plan_to_watch';
  }
}

export function fromMalStatus(status: MalListStatus | string | null | undefined): TrackerListStatus {
  switch (status) {
    case 'reading':
    case 'watching':
      return 'CURRENT';
    case 'completed':
      return 'COMPLETED';
    case 'on_hold':
      return 'PAUSED';
    case 'dropped':
      return 'DROPPED';
    default:
      return 'PLANNING';
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Raw shapes
// ─────────────────────────────────────────────────────────────────────────────

interface MalPicture {
  medium?: string;
  large?: string;
}

interface MalNode {
  id: number;
  title: string;
  main_picture?: MalPicture;
  alternative_titles?: { synonyms?: string[]; en?: string; ja?: string };
  synopsis?: string;
  mean?: number;
  media_type?: string;
  status?: string;
  num_episodes?: number;
  num_chapters?: number;
  num_volumes?: number;
  start_date?: string;
  genres?: Array<{ id: number; name: string }>;
  nsfw?: 'white' | 'gray' | 'black';
  my_list_status?: MalRawListStatus;
}

interface MalRawListStatus {
  status?: MalListStatus;
  score?: number;
  num_episodes_watched?: number;
  num_chapters_read?: number;
  num_volumes_read?: number;
  is_rewatching?: boolean;
  is_rereading?: boolean;
  start_date?: string;
  finish_date?: string;
  updated_at?: string;
}

interface MalTokenResponse {
  token_type: string;
  expires_in: number;
  access_token: string;
  refresh_token: string;
}

const SEARCH_FIELDS = {
  anime: 'id,title,main_picture,alternative_titles,synopsis,mean,media_type,status,num_episodes,start_date,genres,nsfw',
  manga: 'id,title,main_picture,alternative_titles,synopsis,mean,media_type,status,num_chapters,num_volumes,start_date,genres,nsfw',
} as const;

const ENTRY_FIELDS = {
  anime: 'id,title,main_picture,num_episodes,my_list_status',
  manga: 'id,title,main_picture,num_chapters,num_volumes,my_list_status',
} as const;

const LIST_FIELDS = {
  anime: 'list_status,num_episodes',
  manga: 'list_status,num_chapters,num_volumes',
} as const;

const mediaUrl = (type: MediaType, id: number) => `https://myanimelist.net/${type}/${id}`;

// ─────────────────────────────────────────────────────────────────────────────
// Client
// ─────────────────────────────────────────────────────────────────────────────

export class MalTracker implements TrackerClient {
  readonly id = 'mal' as const;
  readonly name = 'MyAnimeList';
  private readonly fetchFn: FetchLike;

  constructor(private readonly options: TrackerClientOptions = {}) {
    this.fetchFn = resolveFetch(options.fetch);
  }

  static generatePkcePair = generatePkcePair;

  getAuthUrl({ clientId = this.options.clientId, redirectUri, codeChallenge, state }: AuthUrlParams = {}): string {
    if (!clientId) throw new Error('MAL getAuthUrl requires a clientId');
    if (!codeChallenge) throw new Error('MAL getAuthUrl requires a PKCE codeChallenge (see generatePkcePair)');
    return buildMalAuthUrl(clientId, redirectUri, codeChallenge, state);
  }

  async exchangeCode({
    code,
    codeVerifier,
    redirectUri,
    clientId = this.options.clientId,
    clientSecret = this.options.clientSecret,
  }: ExchangeCodeParams): Promise<TrackerCredentials> {
    if (!clientId) throw new Error('MAL exchangeCode requires a clientId');
    if (!codeVerifier) throw new Error('MAL exchangeCode requires the PKCE codeVerifier');
    const form: Record<string, string> = {
      client_id: clientId,
      grant_type: 'authorization_code',
      code: code.trim(),
      code_verifier: codeVerifier,
    };
    if (clientSecret) form.client_secret = clientSecret;
    if (redirectUri) form.redirect_uri = redirectUri;
    return this.tokenRequest(form, clientId);
  }

  async refreshToken(
    refreshToken: string,
    clientId = this.options.clientId,
    clientSecret = this.options.clientSecret,
  ): Promise<TrackerCredentials> {
    if (!clientId) throw new Error('MAL refreshToken requires a clientId');
    const form: Record<string, string> = {
      client_id: clientId,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    };
    if (clientSecret) form.client_secret = clientSecret;
    return this.tokenRequest(form, clientId);
  }

  private async tokenRequest(form: Record<string, string>, clientId: string): Promise<TrackerCredentials> {
    const res = await requestJson<MalTokenResponse>('mal', this.fetchFn, MAL_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: new URLSearchParams(form).toString(),
    });
    return {
      provider: 'mal',
      accessToken: res.access_token,
      tokenType: 'Bearer',
      refreshToken: res.refresh_token,
      expiresAt: Date.now() + res.expires_in * 1000,
      clientId,
    };
  }

  /** Low-level API call. Uses Bearer auth when given, else `X-MAL-CLIENT-ID`. */
  async api<T>(
    pathOrUrl: string,
    init: { auth?: TrackerAuth; clientId?: string; method?: string; form?: Record<string, string> } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (init.auth) headers.Authorization = `Bearer ${tokenOf(init.auth)}`;
    else {
      const clientId = init.clientId ?? this.options.clientId;
      if (!clientId) throw new TrackerError('MAL requires an access token or a client id', 'mal', 401);
      headers['X-MAL-CLIENT-ID'] = clientId;
    }
    let body: string | undefined;
    if (init.form) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(init.form).toString();
    }
    const url = pathOrUrl.startsWith('http') ? pathOrUrl : `${MAL_API_URL}${pathOrUrl}`;
    return requestJson<T>(
      'mal',
      this.fetchFn,
      url,
      { method: init.method ?? 'GET', headers, body },
      this.options.maxRateLimitRetries ?? 1,
    );
  }

  async getViewer(auth: TrackerAuth): Promise<TrackerUser> {
    const u = await this.api<{
      id: number;
      name: string;
      picture?: string;
      anime_statistics?: { num_items: number; num_episodes: number; num_days: number; mean_score: number };
    }>('/users/@me?fields=anime_statistics', { auth });
    const a = u.anime_statistics;
    return {
      provider: 'mal',
      id: u.id,
      name: u.name,
      avatarUrl: u.picture,
      siteUrl: `https://myanimelist.net/profile/${encodeURIComponent(u.name)}`,
      scoreFormat: 'POINT_10',
      stats: {
        // MAL v2 exposes anime statistics only.
        anime: a && {
          count: a.num_items,
          episodesWatched: a.num_episodes,
          daysWatched: a.num_days,
          meanScore: a.mean_score || undefined,
        },
      },
    };
  }

  async search(query: string, type: MediaType, options: TrackerSearchOptions = {}): Promise<TrackerSearchResult[]> {
    const params = new URLSearchParams({
      q: query.trim().slice(0, MAL_MAX_QUERY_LENGTH),
      limit: String(Math.min(Math.max(options.limit ?? 20, 1), 100)),
      fields: SEARCH_FIELDS[type],
    });
    if (options.includeAdult) params.set('nsfw', 'true');
    const res = await this.api<{ data: Array<{ node: MalNode }> }>(`/${type}?${params}`, {
      auth: options.accessToken,
      clientId: options.clientId,
    });
    return res.data.map(({ node }) => this.mapSearchResult(node, type));
  }

  async getEntry(auth: TrackerAuth, type: MediaType, mediaId: number): Promise<TrackerListItem | null> {
    const node = await this.api<MalNode>(`/${type}/${mediaId}?fields=${ENTRY_FIELDS[type]}`, { auth });
    if (!node.my_list_status) return null;
    return this.mapListItem(node, node.my_list_status, type);
  }

  async updateProgress(auth: TrackerAuth, update: TrackerProgressUpdate): Promise<TrackerListItem> {
    const { type, mediaId } = update;
    const form: Record<string, string> = {};
    if (update.status) form.status = toMalStatus(update.status, type);
    if (update.isRepeating !== undefined) {
      form[type === 'manga' ? 'is_rereading' : 'is_rewatching'] = String(update.isRepeating);
    }
    if (update.progress !== undefined) {
      form[type === 'manga' ? 'num_chapters_read' : 'num_watched_episodes'] = String(Math.max(0, Math.floor(update.progress)));
    }
    if (update.progressVolumes !== undefined && type === 'manga') {
      form.num_volumes_read = String(Math.max(0, Math.floor(update.progressVolumes)));
    }
    if (update.score !== undefined) form.score = String(Math.round(clampScore(update.score)));
    if (update.startedAt) form.start_date = update.startedAt;
    if (update.completedAt) form.finish_date = update.completedAt;

    const status = await this.api<MalRawListStatus>(`/${type}/${mediaId}/my_list_status`, {
      auth,
      method: 'PATCH',
      form,
    });
    // The PATCH response carries only the list status (no title/cover/total).
    return this.mapListItem({ id: mediaId, title: '' }, status, type);
  }

  async fetchUserList(auth: TrackerAuth, type: MediaType, options: FetchUserListOptions = {}): Promise<TrackerListItem[]> {
    const params = new URLSearchParams({ fields: LIST_FIELDS[type], limit: '1000', nsfw: 'true' });
    // MAL filters by a single status server-side; multiple statuses are filtered locally.
    if (options.statuses?.length === 1) params.set('status', toMalStatus(options.statuses[0], type));

    const items: TrackerListItem[] = [];
    let next: string | undefined = `/users/@me/${type}list?${params}`;
    while (next) {
      const page: { data: Array<{ node: MalNode; list_status: MalRawListStatus }>; paging?: { next?: string } } =
        await this.api(next, { auth });
      for (const { node, list_status } of page.data) items.push(this.mapListItem(node, list_status, type));
      next = page.paging?.next;
    }
    const wanted = options.statuses?.length ? new Set(options.statuses) : undefined;
    return wanted ? items.filter((i) => wanted.has(i.status)) : items;
  }

  // ── mapping ────────────────────────────────────────────────────────────────

  private mapSearchResult(n: MalNode, type: MediaType): TrackerSearchResult {
    const alt = [n.alternative_titles?.en, n.alternative_titles?.ja, ...(n.alternative_titles?.synonyms ?? [])].filter(
      (t): t is string => !!t && t !== n.title,
    );
    const total = type === 'manga' ? n.num_chapters : n.num_episodes;
    return {
      provider: 'mal',
      remoteId: n.id,
      type,
      title: n.title,
      alternativeTitles: [...new Set(alt)],
      coverUrl: n.main_picture?.large ?? n.main_picture?.medium,
      description: n.synopsis || undefined,
      format: n.media_type,
      publishingStatus: n.status,
      score: n.mean || undefined,
      totalCount: total || undefined, // MAL uses 0 for "unknown"
      totalVolumes: n.num_volumes || undefined,
      startDate: n.start_date,
      year: n.start_date ? Number(n.start_date.slice(0, 4)) : undefined,
      genres: n.genres?.map((g) => g.name) ?? [],
      isAdult: n.nsfw === 'black',
      idMal: n.id,
      url: mediaUrl(type, n.id),
    };
  }

  private mapListItem(n: MalNode, s: MalRawListStatus, type: MediaType): TrackerListItem {
    const total = type === 'manga' ? n.num_chapters : n.num_episodes;
    return {
      provider: 'mal',
      remoteId: n.id,
      type,
      title: n.title,
      coverUrl: n.main_picture?.large ?? n.main_picture?.medium,
      status: fromMalStatus(s.status),
      isRepeating: !!(s.is_rereading ?? s.is_rewatching),
      progress: (type === 'manga' ? s.num_chapters_read : s.num_episodes_watched) ?? 0,
      progressVolumes: type === 'manga' ? s.num_volumes_read : undefined,
      score: s.score || undefined,
      totalCount: total || undefined,
      startedAt: s.start_date,
      completedAt: s.finish_date,
      updatedAt: s.updated_at ? Date.parse(s.updated_at) : undefined,
      url: mediaUrl(type, n.id),
    };
  }
}
