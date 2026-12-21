/**
 * Kaniyomi Sync · Social HTTP client.
 *
 * ES: Cliente para el servidor multiusuario `kaniyomi-sync` (por defecto en
 *     `https://kaniyomi.ishiroart.com`; `http://naski:8787` queda como opción
 *     LAN / Tailscale). Guarda la sesión en localStorage, expone los endpoints
 *     de perfil / amigos / grupos / extensiones y obras compartidas / watch
 *     party y sincroniza biblioteca + progreso + repos externos locales.
 * EN: Client for the multi-user `kaniyomi-sync` server. Persists the session,
 *     wraps the social endpoints and syncs local library/progress/repos.
 *
 * Never throws raw `TypeError`s: every failure is a `SocialApiError` with
 * `offline` / `unauthorized` flags so the UI can degrade gracefully.
 */
import { useSyncExternalStore } from 'react';
import type { ExternalRepoConfig, LibraryEntry, MediaType, ProgressEntry, ProgressPage } from '@shared/types';
import type {
  ActivityEvent,
  AuthSession,
  DirectMediaShare,
  FriendRecord,
  GroupMember,
  GroupMessage,
  GroupRecommendation,
  PublicProfileBundle,
  SharedExtension,
  SocialGroup,
  UserProfile,
  WatchPartyState,
} from '@shared/social-types';
import { rawApi } from './api';
import { hostOf, log, type LogContext } from './diagnostics';
import type { MigrationRecord } from './migrationRecords';
import { isDeviceOffline } from './sourceHealth';
import { writeStored } from './storage';
import { renameSyncAccount } from './syncResolver';

/** Production Kaniyomi Sync server (HTTPS, public). */
export const DEFAULT_SYNC_SERVER_URL = 'https://kaniyomi.ishiroart.com';
/** Back-compat alias used across the renderer. */
export const DEFAULT_SYNC_SERVER = DEFAULT_SYNC_SERVER_URL;
/** Optional LAN / Tailscale fallback (self-hosted on naski). */
export const LAN_SYNC_SERVER_URL = 'http://naski:8787';
/** Authenticated Suwayomi bridge on the production sync server (needs a Kaniyomi login). */
export const DEFAULT_SUWAYOMI_URL = `${DEFAULT_SYNC_SERVER_URL}/suwayomi`;
/** Authenticated Anime Bridge on the production sync server (needs a Kaniyomi login). */
export const DEFAULT_ANIME_BRIDGE_URL = `${DEFAULT_SYNC_SERVER_URL}/aniyomi`;
/** Suwayomi straight on the LAN / Tailscale (no login, only reachable at home). */
export const LAN_SUWAYOMI_URL = 'http://naski:4567';

const SESSION_KEY = 'kaniyomi:social.session';
const SERVER_KEY = 'kaniyomi:social.serverUrl';
const SYNC_META_KEY = 'kaniyomi:social.syncMeta';
const DEVICE_KEY = 'kaniyomi:social.deviceId';
const REQUEST_TIMEOUT_MS = 12_000;

/* ───────────────────────── storage helpers ───────────────────────── */

function readJson<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

/** Hosts that only make sense over plain HTTP (LAN, Tailscale, loopback, explicit ports). */
function looksLocal(hostPart: string): boolean {
  const host = hostPart.split('/')[0];
  const name = host.replace(/:\d+$/, '');
  return (
    /:\d+$/.test(host) ||
    !name.includes('.') ||
    name === 'localhost' ||
    /^\d{1,3}(\.\d{1,3}){3}$/.test(name) ||
    /\.(local|lan|home|internal|ts\.net)$/i.test(name)
  );
}

/**
 * `naski:8787/` → `http://naski:8787` · `kaniyomi.ishiroart.com` → `https://kaniyomi.ishiroart.com`
 */
export function normalizeServerUrl(url: string | undefined | null): string {
  let u = (url ?? '').trim();
  if (!u) return DEFAULT_SYNC_SERVER_URL;
  if (!/^https?:\/\//i.test(u)) u = `${looksLocal(u) ? 'http' : 'https'}://${u}`;
  return u.replace(/\/+$/, '');
}

/** True when `url` is a sync server's Suwayomi bridge (`<server>/suwayomi`), which needs a login. */
export function isSuwayomiBridgeUrl(url: string | undefined | null): boolean {
  return /^https?:\/\/[^/]+\/suwayomi$/i.test((url ?? '').trim().replace(/\/+$/, '').replace(/\/api\/graphql$/i, ''));
}

/**
 * Session token to send to the Suwayomi at `url`: only when it is the bridge of the very
 * server the user is logged in to. '' for a plain Suwayomi or any other server.
 */
export function suwayomiTokenFor(url: string | undefined | null, session: AuthSession | null = state.session): string {
  if (!session || !isSuwayomiBridgeUrl(url)) return '';
  const base = (url ?? '').trim().replace(/\/+$/, '').replace(/\/api\/graphql$/i, '');
  return base.toLowerCase() === `${normalizeServerUrl(session.serverUrl)}/suwayomi`.toLowerCase() ? session.token : '';
}

/** Same clean-up as the core (`aniyomi.rs`), which also reads '' as the default. */
const animeBridgeBase = (url: string | undefined | null) =>
  (url?.trim() || DEFAULT_ANIME_BRIDGE_URL).replace(/\/+$/, '').replace(/\/api(?:\/health)?$/i, '').replace(/\/+$/, '');

/** Like `suwayomiTokenFor`, for the Anime Bridge (`<server>/aniyomi`). */
export function animeBridgeTokenFor(url: string | undefined | null, session: AuthSession | null = state.session): string {
  if (!session) return '';
  return animeBridgeBase(url).toLowerCase() === `${normalizeServerUrl(session.serverUrl)}/aniyomi`.toLowerCase() ? session.token : '';
}

/**
 * What this account may do with the Anime Bridge at `url`. A sync server's bridge needs a session there
 * (`login`), and only its admins can change the extensions (others: `admin`). One without accounts is open.
 */
export function animeBridgeAccess(url: string | undefined | null, session: AuthSession | null = state.session): 'ok' | 'login' | 'admin' {
  if (!/^https?:\/\/[^/]+\/aniyomi$/i.test(animeBridgeBase(url))) return 'ok';
  if (!session || !animeBridgeTokenFor(url, session)) return 'login';
  return session.user.role === 'admin' ? 'ok' : 'admin';
}

/* ───────────────────────── session store ───────────────────────── */

export interface SyncMeta {
  lastSyncAt?: number;
  serverTime?: number;
  lastError?: string;
}

interface SocialState {
  session: AuthSession | null;
  serverUrl: string;
  syncMeta: SyncMeta;
}

const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';
/** The page of a captive portal, or any other answer with a 200, is not a user. */
const isUser = (v: unknown): v is UserProfile => {
  const u = v as UserProfile | null | undefined;
  return Boolean(u && typeof u === 'object' && isText(u.id) && isText(u.username));
};
const isSession = (v: unknown): v is AuthSession => {
  const s = v as AuthSession | null;
  return Boolean(s && typeof s === 'object' && isText(s.token) && isUser(s.user));
};

/** A session that an older version stored without its user (see `healSession`). */
let nameless: { serverUrl: string; token: string } | null = null;

let state: SocialState = (() => {
  const stored = readJson<AuthSession>(SESSION_KEY);
  const session = isSession(stored) ? { ...stored, serverUrl: normalizeServerUrl(stored.serverUrl) } : null;
  if (!session && isText(stored?.token) && isText(stored?.serverUrl)) nameless = { serverUrl: normalizeServerUrl(stored.serverUrl), token: stored.token };
  let storedServer = readJson<string>(SERVER_KEY);
  // Migration: logged-out installs that only ever had the old LAN default move to production.
  if (!session && !nameless && storedServer && normalizeServerUrl(storedServer) === LAN_SYNC_SERVER_URL) storedServer = null;
  const serverUrl = normalizeServerUrl(session?.serverUrl ?? nameless?.serverUrl ?? storedServer ?? DEFAULT_SYNC_SERVER_URL);
  return { session, serverUrl, syncMeta: readJson<SyncMeta>(SYNC_META_KEY) ?? {} };
})();

const listeners = new Set<() => void>();

function setState(patch: Partial<SocialState>): void {
  state = { ...state, ...patch };
  if ('session' in patch) {
    nameless = null;
    writeStored(SESSION_KEY, state.session);
  }
  if ('serverUrl' in patch) writeStored(SERVER_KEY, state.serverUrl);
  if ('syncMeta' in patch) writeStored(SYNC_META_KEY, state.syncMeta);
  listeners.forEach((l) => l());
}

export function subscribeSocial(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getSocialState(): SocialState {
  return state;
}

export function getSession(): AuthSession | null {
  return state.session;
}

/** Server URL the next request will target (session server wins when logged in). */
export function getServerUrl(): string {
  return state.session?.serverUrl ?? state.serverUrl;
}

export function setServerUrl(url: string): void {
  const serverUrl = normalizeServerUrl(url);
  if (state.session && state.session.serverUrl !== serverUrl) {
    // Different server ⇒ the token is meaningless there.
    const { session } = state;
    setState({ serverUrl, session: null });
    revoke(session);
  } else {
    setState({ serverUrl });
  }
}

const REVOKE_TIMEOUT_MS = 5_000;
/**
 * The server forgets a token this device no longer keeps. Nobody waits for it: without a connection, or in a server that
 * cannot do it, signing out here is all there is.
 */
function revoke({ serverUrl, token }: Pick<AuthSession, 'serverUrl' | 'token'>): void {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), REVOKE_TIMEOUT_MS);
  void (async () => fetch(`${serverUrl}/api/auth/logout`, { method: 'POST', headers: { Accept: 'application/json', Authorization: `Bearer ${token}` }, signal: ctrl.signal }))()
    .then(
      (res) => res.status,
      () => undefined,
    )
    .then((status) => {
      clearTimeout(timer);
      if (status !== 200) log.info('network', 'server.session_not_revoked', 'El servidor no pudo cerrar la sesión: su clave sigue siendo válida allí, aunque ya no está en este dispositivo', { 'url.host': hostOf(serverUrl), 'http.status_code': status });
    });
}

/** The user signs out: only this device. */
export function logout(): void {
  const { session } = state;
  endSession();
  if (session) revoke(session);
}

/** The server does not take the token any more. */
function endSession(): void {
  setState({ session: null });
}

const NOT_THE_SERVER = 'La respuesta no es del servidor de Kaniyomi. Si la red pide iniciar sesión en una página, hazlo y vuelve a intentarlo.';
/** `asked`: the session that asked. If another one was opened meanwhile, the answer says nothing about it. */
function updateSessionUser(user: UserProfile, asked: AuthSession | null): UserProfile {
  if (!isUser(user) || (asked && user.id !== asked.user.id)) throw new SocialApiError(NOT_THE_SERVER, { offline: true });
  if (state.session && state.session.token === asked?.token) setState({ session: { ...state.session, user } });
  return user;
}

/**
 * Whose sync it is, read once when it starts: every request and every write of a round is for this account, even if
 * another one signs in meanwhile.
 */
export interface SyncPeer {
  /** `<server>|<user>` */
  account: string;
  serverUrl: string;
  token: string;
}
export function syncPeer(): SyncPeer | null {
  const s = state.session;
  return s && { account: `${s.serverUrl}|${s.user.id}`, serverUrl: s.serverUrl, token: s.token };
}
export class AccountChangedError extends Error {
  constructor() {
    super('La sesión cambió durante la sincronización.');
    this.name = 'AccountChangedError';
  }
}
export const isSignedInAs = (peer: SyncPeer): boolean => syncPeer()?.account === peer.account;
/** Stops what was being done for an account that is no longer the one signed in. */
export function mustBeSignedInAs(peer: SyncPeer): void {
  if (!isSignedInAs(peer)) throw new AccountChangedError();
}

/** React hook: live social state (session, server URL, last sync). */
export function useSocial(): SocialState {
  return useSyncExternalStore(subscribeSocial, getSocialState, getSocialState);
}

/* ───────────────────────── HTTP core ───────────────────────── */

export class SocialApiError extends Error {
  readonly status?: number;
  readonly offline: boolean;
  /** Offline because it took too long, not because nobody was there. */
  readonly timedOut: boolean;
  readonly body?: unknown;
  /** Size of the request's body, in characters: an upload may be too large for the server or the connection. */
  readonly sentChars?: number;
  constructor(message: string, opts: { status?: number; offline?: boolean; timedOut?: boolean; body?: unknown; sentChars?: number; cause?: unknown } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause });
    this.name = 'SocialApiError';
    this.status = opts.status;
    this.offline = Boolean(opts.offline);
    this.timedOut = Boolean(opts.timedOut);
    this.body = opts.body;
    this.sentChars = opts.sentChars;
  }
  get unauthorized(): boolean {
    return this.status === 401;
  }
  /** The server no longer syncs with this version of the app. Everything else goes on. */
  get outdated(): boolean {
    return this.status === 426;
  }
}

export function isOfflineError(err: unknown): boolean {
  return err instanceof SocialApiError && err.offline;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT';
  body?: unknown;
  /** Attach the bearer token (default true). */
  auth?: boolean;
  /** Override the target server (login/register/health before a session exists). */
  serverUrl?: string;
  /** Explicit token (e.g. right after login, before the session is stored). */
  token?: string;
  timeoutMs?: number;
}

function extractError(body: unknown): string | undefined {
  if (!body) return undefined;
  // The error page of a proxy says nothing to the user: its status does.
  if (typeof body === 'string') return /^\s*</.test(body) ? undefined : body.slice(0, 240);
  const b = body as Record<string, unknown>;
  if (typeof b.error === 'string') return b.error;
  if (typeof b.message === 'string') return b.message;
  return undefined;
}

/* What a failed request leaves in the log: route, host, status, time and size. Never the body of the
 * request or of the answer, nor who it is about: ids and user names in the path are replaced. */

const ROUTE_WORDS = new Set(
  'api auth login register me change-password health profile users friends request accept activity groups join recommendations watch-party shared extensions media sync snapshot push'.split(' '),
);
const routeOf = (path: string) =>
  path
    .split(/[?#]/)[0]
    .split('/')
    .map((part) => (!part || ROUTE_WORDS.has(part) ? part : ':id'))
    .join('/');

/** While nobody answers, the same request fails again and again: one entry until something works. */
const unreachable = new Set<string>();

function requestLogger(base: string, path: string, method: string, sentChars: number | undefined) {
  const startedAt = Date.now();
  const route = routeOf(path);
  const area = route.startsWith('/api/sync/') ? 'sync' : 'network';
  const context = (extra?: LogContext): LogContext => ({
    op: `${method} ${route}`,
    'http.method': method,
    'url.host': hostOf(base),
    duration_ms: Date.now() - startedAt,
    ...(sentChars !== undefined && { stats: { sentChars } }),
    ...extra,
  });
  return {
    offline(error: SocialApiError, timedOut: boolean): void {
      const known = `${base}|${route}`;
      const level = unreachable.has(known) ? 'info' : 'error';
      unreachable.add(known);
      log[level](area, 'server.unreachable', `${method} ${route}: ${timedOut ? 'sin respuesta a tiempo' : 'sin conexión con el servidor'}`, context({ reason: timedOut ? 'timeout' : 'connection' }), error);
    },
    refused(status: number, statusText: string): void {
      unreachable.clear();
      const what = `${method} ${route}: HTTP ${status}${statusText ? ` ${statusText}` : ''}`;
      // An expired session, a wrong password or an app to update are answers, not faults.
      log[status === 401 || status === 426 ? 'warn' : 'error'](area, 'server.request_failed', what, context({ 'http.status_code': status }), what);
    },
    unreadable(reason: 'body' | 'json', receivedChars: number, error: unknown): void {
      log.warn(
        area,
        'server.bad_answer',
        `${method} ${route}: ${reason === 'body' ? 'la respuesta se cortó' : 'la respuesta no es JSON'}`,
        context({ reason, stats: { ...(sentChars !== undefined && { sentChars }), receivedChars } }),
        error,
      );
    },
    answered: () => unreachable.clear(),
  };
}

/** In step with `kaniyomi_network_security.xml`, which cannot name a range of addresses. */
export const PLAIN_HTTP_NAMES = ['127.0.0.1', 'localhost', 'naski', 'local', 'lan', 'home', 'home.arpa', 'internal', 'ts.net'];
export const PLAIN_HTTP_HINT = 'Android no permite conectar por http:// con esta dirección. Usa https:// o el nombre del equipo, como servidor.local.';

/** Whether the Android app refuses `base` by itself, without asking the network. */
export function plainHttpBlocked(base: string, android = /android/i.test(globalThis.navigator?.userAgent ?? '')): boolean {
  const host = /^http:\/\/([^/:]+)/i.exec(base)?.[1].toLowerCase();
  return android && host !== undefined && !PLAIN_HTTP_NAMES.some((name) => host === name || host.endsWith(`.${name}`));
}

/** Nobody answered, for the user. The technical part is in the log (`diary.offline`). */
export function noAnswer(base: string, timedOut: boolean, offline = isDeviceOffline()): string {
  if (offline) return 'Sin conexión a internet. Revisa el wifi o los datos móviles.';
  if (timedOut) return 'El servidor no respondió a tiempo. Revisa tu conexión o inténtalo más tarde.';
  if (plainHttpBlocked(base)) return PLAIN_HTTP_HINT;
  // Whoever chose the server can do something about it.
  return base === DEFAULT_SYNC_SERVER_URL
    ? 'No se pudo conectar con el servidor. Revisa tu conexión o inténtalo más tarde.'
    : `No se pudo conectar con ${base.replace(/^https?:\/\//, '')}. Revisa que la dirección sea correcta y que el servidor esté encendido.`;
}

async function request<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const base = normalizeServerUrl(opts.serverUrl ?? getServerUrl());
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.auth !== false) {
    const token = opts.token ?? state.session?.token;
    if (!token) throw new SocialApiError('Inicia sesión en Kaniyomi Sync para usar esta función.', { status: 401 });
    headers.Authorization = `Bearer ${token}`;
  }

  const method = opts.method ?? 'GET';
  const payload = opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
  const diary = requestLogger(base, path, method, payload?.length);
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? REQUEST_TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: payload,
      signal: ctrl.signal,
    });
  } catch (err) {
    const aborted = (err as { name?: string })?.name === 'AbortError';
    const error = new SocialApiError(noAnswer(base, aborted), { offline: true, timedOut: aborted, sentChars: payload?.length, cause: err });
    diary.offline(error, aborted);
    throw error;
  } finally {
    clearTimeout(timer);
  }

  const text = await res.text().catch((err: unknown) => {
    diary.unreadable('body', 0, err);
    return '';
  });
  let body: unknown;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
      // A captive portal or a proxy answered instead of the server. The parser's message quotes the body.
      if (res.ok) diary.unreadable('json', text.length, 'La respuesta no es JSON');
    }
  }
  if (!res.ok) {
    diary.refused(res.status, res.statusText);
    const msg =
      extractError(body) ??
      (res.status === 401
        ? 'Sesión caducada o credenciales inválidas.'
        : res.status === 404
          ? `Endpoint ${path.split('?')[0]} no disponible en este servidor (¿versión antigua de kaniyomi-sync?).`
          : res.statusText || `HTTP ${res.status}`);
    throw new SocialApiError(msg, { status: res.status, body, sentChars: payload?.length });
  }
  diary.answered();
  return body as T;
}

/* ───────────────────────── auth ───────────────────────── */

export interface RegisterInput {
  username: string;
  displayName: string;
  password: string;
  inviteCode: string;
}

export async function checkServerHealth(
  serverUrl = getServerUrl(),
): Promise<{ ok: boolean; version?: string; service?: string; error?: string }> {
  try {
    const res = await request<{ ok?: boolean; version?: string; service?: string }>('/api/health', {
      auth: false,
      serverUrl,
      timeoutMs: 6000,
    });
    if (!res || typeof res !== 'object' || res.ok !== true) return { ok: false, error: NOT_THE_SERVER };
    return { ok: true, version: res?.version, service: res?.service };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function startSession(serverUrl: string, res: { token: string; user: UserProfile }): AuthSession {
  if (!isText(res?.token) || !isUser(res.user)) {
    log.error('network', 'server.bad_session', 'El servidor aceptó la cuenta, pero su respuesta no trae una sesión', { 'url.host': hostOf(serverUrl), reason: isText(res?.token) ? 'user' : 'session' });
    throw new SocialApiError(NOT_THE_SERVER);
  }
  const session: AuthSession = { serverUrl: normalizeServerUrl(serverUrl), token: res.token, user: res.user };
  setState({ session, serverUrl: session.serverUrl });
  return session;
}

export async function login(username: string, password: string, serverUrl = getServerUrl()): Promise<AuthSession> {
  const res = await request<{ token: string; user: UserProfile }>('/api/auth/login', {
    method: 'POST',
    auth: false,
    serverUrl,
    body: { username: username.trim().replace(/^@/, ''), password },
  });
  return startSession(serverUrl, res);
}

export async function register(input: RegisterInput, serverUrl = getServerUrl()): Promise<AuthSession> {
  const res = await request<{ token: string; user: UserProfile }>('/api/auth/register', {
    method: 'POST',
    auth: false,
    serverUrl,
    body: {
      username: input.username.trim().replace(/^@/, ''),
      displayName: input.displayName.trim() || input.username.trim(),
      password: input.password,
      inviteCode: input.inviteCode.trim(),
    },
  });
  return startSession(serverUrl, res);
}

/** Refreshes the cached profile; logs out on 401. */
export async function fetchMe(): Promise<UserProfile> {
  const asked = state.session;
  try {
    return updateSessionUser(await request<UserProfile>('/api/auth/me'), asked);
  } catch (err) {
    if (err instanceof SocialApiError && err.unauthorized && state.session?.token === asked?.token) endSession();
    throw err;
  }
}

/**
 * Asks again who the session of an older version belongs to, if it was stored without its user: its token is still
 * good. Until the server answers it waits, and nobody is signed in. Never throws.
 */
export async function healSession(): Promise<void> {
  const mine = nameless;
  if (!mine) return;
  try {
    const user = await request<UserProfile>('/api/auth/me', mine);
    if (nameless !== mine || !isUser(user)) return;
    // What was removed or migrated meanwhile was written down under nobody.
    renameSyncAccount(`${mine.serverUrl}|undefined`, `${mine.serverUrl}|${user.id}`);
    setState({ session: { ...mine, user }, serverUrl: mine.serverUrl });
  } catch (err) {
    if (err instanceof SocialApiError && err.unauthorized && nameless === mine) endSession();
  }
}
if (nameless && typeof window !== 'undefined') {
  const again = () => void healSession().then(() => nameless && setTimeout(again, 60_000));
  setTimeout(again, 0);
}

export interface ProfilePatch {
  displayName?: string;
  bio?: string;
  avatarUrl?: string;
  bannerColor?: string;
  shareActivity?: boolean;
  shareFavorites?: boolean;
  shareStats?: boolean;
  shareExtensions?: boolean;
}

export async function updateProfile(patch: ProfilePatch): Promise<UserProfile> {
  const asked = state.session;
  return updateSessionUser(await request<UserProfile>('/api/profile', { method: 'PATCH', body: patch }), asked);
}

/** `POST /api/auth/change-password` — the session token stays valid. */
export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  const res = await request<{ ok?: boolean } | null>('/api/auth/change-password', { method: 'POST', body: { currentPassword, newPassword } });
  if (res?.ok !== true) throw new SocialApiError(NOT_THE_SERVER);
}

/** Full public profile of a friend / club member (respects their privacy switches). */
export const getUserProfile = (username: string) =>
  request<PublicProfileBundle>(`/api/users/${encodeURIComponent(username.replace(/^@/, ''))}/profile`).then((b) => ({
    profile: b.profile,
    favorites: b.favorites ?? [],
    sharedExtensions: b.sharedExtensions ?? [],
    recentActivity: b.recentActivity ?? [],
  }));

/* ───────────────────────── friends & activity ───────────────────────── */

export const listFriends = () => request<FriendRecord[]>('/api/friends');
export const sendFriendRequest = (query: string) =>
  request<FriendRecord>('/api/friends/request', { method: 'POST', body: { query: query.trim() } });
export const acceptFriend = (friendshipId: string) =>
  request<FriendRecord>(`/api/friends/${encodeURIComponent(friendshipId)}/accept`, { method: 'POST' });
export const removeFriend = (friendshipId: string) =>
  request<void>(`/api/friends/${encodeURIComponent(friendshipId)}`, { method: 'DELETE' });
export const listActivity = () => request<ActivityEvent[]>('/api/activity');

/* ───────────────────────── groups ───────────────────────── */

export interface GroupDetail {
  group: SocialGroup;
  members: GroupMember[];
  recommendations: GroupRecommendation[];
  /** Legacy: still returned by the server, no longer rendered (no chat UI). */
  messages?: GroupMessage[];
  sharedExtensions?: SharedExtension[];
  watchParty?: WatchPartyState | null;
}

export interface RecommendationInput {
  mediaType: MediaType;
  sourceId: string;
  mediaUrl: string;
  title: string;
  thumbnailUrl?: string;
  comment: string;
  rating?: number;
}

export const listGroups = () => request<SocialGroup[]>('/api/groups');
export const createGroup = (name: string, description: string) =>
  request<SocialGroup>('/api/groups', { method: 'POST', body: { name: name.trim(), description: description.trim() } });
export const joinGroup = (inviteCode: string) =>
  request<SocialGroup>('/api/groups/join', { method: 'POST', body: { inviteCode: inviteCode.trim() } });
export const getGroup = (groupId: string) => request<GroupDetail>(`/api/groups/${encodeURIComponent(groupId)}`);
export const recommendToGroup = (groupId: string, input: RecommendationInput) =>
  request<GroupRecommendation>(`/api/groups/${encodeURIComponent(groupId)}/recommendations`, {
    method: 'POST',
    body: input,
  });
/** Alias matching the server naming (`POST /api/groups/:id/recommendations`). */
export const postRecommendation = recommendToGroup;
export const broadcastWatchParty = (groupId: string, party: WatchPartyState) =>
  request<WatchPartyState>(`/api/groups/${encodeURIComponent(groupId)}/watch-party`, { method: 'POST', body: party });

/* ───────────────────────── shared extensions ───────────────────────── */

export type ShareExtensionInput = Pick<
  SharedExtension,
  'extId' | 'name' | 'type' | 'lang' | 'version' | 'baseUrl' | 'kind'
> &
  Partial<Pick<SharedExtension, 'description' | 'groupId' | 'code' | 'pkgName' | 'repoUrl'>>;

export const listSharedExtensions = () =>
  request<SharedExtension[]>('/api/shared/extensions').then((l) => l ?? []);
export const shareExtension = (payload: ShareExtensionInput) =>
  request<SharedExtension>('/api/shared/extensions', { method: 'POST', body: payload, timeoutMs: 30_000 });
export const deleteSharedExtension = (id: string) =>
  request<void>(`/api/shared/extensions/${encodeURIComponent(id)}`, { method: 'DELETE' });

/* ───────────────────────── direct media shares ───────────────────────── */

export interface ShareMediaInput {
  /** Recipient (accepted friend). Both are sent; the server resolves whichever it prefers. */
  toUserId?: string;
  toUsername: string;
  mediaType: MediaType;
  sourceId: string;
  mediaUrl: string;
  title: string;
  thumbnailUrl?: string;
  note: string;
  rating?: number;
}

export const listDirectShares = () =>
  request<{ incoming?: DirectMediaShare[]; outgoing?: DirectMediaShare[] }>('/api/shared/media').then((r) => ({
    incoming: r?.incoming ?? [],
    outgoing: r?.outgoing ?? [],
  }));
export const shareMediaToFriend = (payload: ShareMediaInput) =>
  request<DirectMediaShare>('/api/shared/media', { method: 'POST', body: payload });
export const deleteDirectShare = (id: string) =>
  request<void>(`/api/shared/media/${encodeURIComponent(id)}`, { method: 'DELETE' });

/* ───────────────────────── library sync ───────────────────────── */

export interface SyncSnapshot {
  library: LibraryEntry[];
  progress: ProgressEntry[];
  externalRepos: ExternalRepoConfig[];
  deletedMediaIds?: Array<{ mediaId: string; deletedAt: number; removedAt?: number }>;
  deletedRepoIds?: Array<{ id: string; deletedAt: number }>;
  /** Absent in servers that keep none. */
  migrations?: MigrationRecord[];
  serverTime?: number;
}

export function getDeviceId(): string {
  let id = readJson<string>(DEVICE_KEY);
  if (!id) {
    id = `desktop-${Math.random().toString(36).slice(2, 10)}`;
    writeStored(DEVICE_KEY, id);
  }
  return id;
}

const progressKey = (p: Pick<ProgressEntry, 'mediaId' | 'itemUrl'>) => `${p.mediaId}|${p.itemUrl}`;

type Unread = 'history' | 'repositories' | 'progress';
type OnUnread = (what: Unread, err: unknown, mediaId?: string) => void;

/**
 * Every progress row, page by page, so a huge history neither blocks the screen nor is cut at the
 * 1,000 titles of `getHistory`. A damaged row only loses its title («progress»); when a page cannot
 * be read at all («history»), the titles of the library are still asked for one by one.
 */
async function readAllProgress(library: readonly LibraryEntry[], onError?: OnUnread): Promise<ProgressEntry[]> {
  const bridge = rawApi();
  const rows = new Map<string, ProgressEntry>();
  const add = (list: readonly ProgressEntry[]) => list.forEach((p) => rows.set(progressKey(p), p));
  const damaged = new Set<string>();
  try {
    let after: number | null = 0;
    while (after !== null) {
      const page: ProgressPage = await bridge.getProgressPage(after);
      add(page.entries);
      for (const { mediaId, error } of page.unreadable) {
        if (!damaged.has(mediaId)) onError?.('progress', new Error(error), mediaId);
        damaged.add(mediaId);
      }
      after = page.next;
    }
  } catch (err) {
    onError?.('history', err);
    const ids = library.map((l) => l.mediaId);
    for (let i = 0; i < ids.length; i += 8) {
      const chunk = await Promise.all(
        ids.slice(i, i + 8).map((id) =>
          bridge.getProgressForMedia(id).catch((e: unknown): ProgressEntry[] => {
            onError?.('progress', e, id);
            return [];
          }),
        ),
      );
      chunk.forEach(add);
    }
  }
  return [...rows.values()];
}

/** Gathers everything worth syncing from the local bridge. `onError` hears of what could not be read. */
export async function collectLocalSyncData(
  onError?: OnUnread,
): Promise<Pick<SyncSnapshot, 'library' | 'progress' | 'externalRepos'>> {
  const bridge = rawApi();
  const [library, externalRepos] = await Promise.all([
    bridge.getLibrary(),
    bridge.listExternalRepos().catch((err: unknown): ExternalRepoConfig[] => {
      onError?.('repositories', err);
      return [];
    }),
  ]);
  return { library, progress: await readAllProgress(library, onError), externalRepos };
}

/**
 * How this app syncs, told in every request so the server can ask to update one that is too old. In the
 * address and not in a header: the servers before it only allow the headers they know.
 * 1 (says nothing): up to v0.4.2. 2: migration records and uploads in pieces.
 */
export const SYNC_PROTOCOL = 2;
const syncPath = (path: string) => `/api/sync/${path}?protocol=${SYNC_PROTOCOL}`;
/** A cut answer, or the page of a captive portal, must not pass for an empty cloud. */
const whole = <T extends object>(answer: T | string | undefined, valid: (answer: T) => boolean): T => {
  if (answer && typeof answer === 'object' && valid(answer)) return answer;
  throw new SocialApiError('La respuesta del servidor llegó incompleta. Inténtalo de nuevo.');
};

export const fetchSnapshot = async ({ serverUrl, token }: SyncPeer): Promise<SyncSnapshot> =>
  whole(await request<SyncSnapshot>(syncPath('snapshot'), { serverUrl, token, timeoutMs: 60_000 }), (s) => Array.isArray(s.library) && Array.isArray(s.progress));
/** `reply=stats`: without it (and in older servers) the answer is everything the account has. */
export const pushSnapshot = async ({ serverUrl, token }: SyncPeer, payload: Partial<SyncSnapshot> & { deviceId?: string }): Promise<void> =>
  void whole(await request<object>(`${syncPath('push')}&reply=stats`, { serverUrl, token, method: 'POST', body: payload, timeoutMs: 60_000 }), () => true);

/* ───────────────────────── avatars ───────────────────────── */

/** Built-in crab mascot avatars, stored as `preset:<id>` in `avatarUrl`. */
export const AVATAR_PRESETS: Array<{ id: string; label: string; hue: number; bg: string }> = [
  { id: 'crab', label: 'Ramen Crab', hue: 0, bg: '#2a1a10' },
  { id: 'crab-jade', label: 'Jade', hue: 130, bg: '#11231a' },
  { id: 'crab-amber', label: 'Ámbar', hue: 25, bg: '#2a2210' },
  { id: 'crab-sakura', label: 'Sakura', hue: 300, bg: '#2a1020' },
  { id: 'crab-ice', label: 'Hielo', hue: 180, bg: '#10202a' },
  { id: 'crab-violet', label: 'Violeta', hue: 240, bg: '#1a1030' },
];

export function avatarPreset(avatarUrl?: string) {
  if (!avatarUrl?.startsWith('preset:')) return undefined;
  const id = avatarUrl.slice('preset:'.length);
  return AVATAR_PRESETS.find((p) => p.id === id) ?? AVATAR_PRESETS[0];
}
