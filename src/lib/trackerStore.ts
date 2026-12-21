/**
 * Tracker store (AniList + MyAnimeList) for the renderer.
 *
 * ES: Guarda credenciales, perfil cacheado y "vínculos" (obra local ↔ id
 *     remoto) en localStorage y sincroniza el progreso automáticamente con
 *     `syncProgressToTrackers` cada vez que se completa un capítulo/episodio.
 *
 *     MyAnimeList NO permite CORS desde navegador: en la app (escritorio y
 *     Android) sus llamadas salen por el proxy local de Rust (`POST /fetch`).
 *     El "proxy MAL" (prefijo al que se añade la URL codificada) solo hace
 *     falta en la vista previa web. AniList (GraphQL) funciona directamente,
 *     incluso la búsqueda sin iniciar sesión.
 */
import { useSyncExternalStore } from 'react';
import type { MediaType, ProgressEntry } from '@shared/types';
import {
  ANILIST_PIN_REDIRECT_URI,
  AniListTracker,
  MalTracker,
  TrackerError,
  generatePkcePair,
  syncProgressToTrackers,
  type FetchLike,
  type SyncProgressResult,
  type TrackerBinding,
  type TrackerClient,
  type TrackerCredentials,
  type TrackerListItem,
  type TrackerListStatus,
  type TrackerProviderId,
  type TrackerSearchResult,
  type TrackerUser,
} from '../../packages/trackers';
import { getProxyBaseUrl, hasDesktopBridge } from './api';
import { log } from './diagnostics';
import { asideOf, createKeeper, parseAside, type Kept } from './keeper';
import { stripCooldownPrefix } from './sourceHealth';
import { plainSentence } from './plainErrors';
import { writeLargest, writeStored } from './storage';

const STORE_KEY = 'kaniyomi:trackers.v1';

export const PROVIDER_LABEL: Record<TrackerProviderId, string> = {
  anilist: 'AniList',
  mal: 'MyAnimeList',
};

export function statusLabel(status: TrackerListStatus, type: MediaType): string {
  switch (status) {
    case 'CURRENT':
      return type === 'manga' ? 'Leyendo' : 'Viendo';
    case 'COMPLETED':
      return 'Completado';
    case 'PLANNING':
      return 'Pendiente';
    case 'PAUSED':
      return 'Pausado';
    case 'DROPPED':
      return 'Abandonado';
  }
}

export const STATUS_ORDER: TrackerListStatus[] = ['CURRENT', 'COMPLETED', 'PLANNING', 'PAUSED', 'DROPPED'];

interface TrackerState {
  credentials: Partial<Record<TrackerProviderId, TrackerCredentials>>;
  viewers: Partial<Record<TrackerProviderId, TrackerUser>>;
  /** keyed by local mediaId (`${sourceId}::${url}`) */
  bindings: Record<string, TrackerBinding[]>;
  anilistClientId: string;
  malClientId: string;
  malRedirectUri: string;
  /** URL prefix; the target URL is appended URL-encoded. Empty = direct. */
  malProxyPrefix: string;
  /** Pending PKCE verifier while the user authorizes MAL in the browser. */
  malPkceVerifier?: string;
  autoSync: boolean;
}

const DEFAULT_STATE: TrackerState = {
  credentials: {},
  viewers: {},
  bindings: {},
  anilistClientId: '',
  malClientId: '',
  malRedirectUri: '',
  malProxyPrefix: '',
  autoSync: true,
};

const PROVIDERS: readonly TrackerProviderId[] = ['anilist', 'mal'];
const LIST_STATUSES: readonly string[] = ['CURRENT', 'COMPLETED', 'PLANNING', 'PAUSED', 'DROPPED'];

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const finite = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const text = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

/** A stored binding, or null when it is not one. Fields of the wrong type are dropped. */
function parseBinding(v: unknown): TrackerBinding | null {
  if (!isRecord(v) || !PROVIDERS.includes(v.provider as TrackerProviderId) || finite(v.remoteId) === undefined) return null;
  if (v.type !== 'manga' && v.type !== 'anime') return null;
  const binding: TrackerBinding = { provider: v.provider as TrackerProviderId, remoteId: v.remoteId as number, type: v.type };
  if (text(v.localMediaId) !== undefined) binding.localMediaId = v.localMediaId as string;
  if (text(v.title) !== undefined) binding.title = v.title as string;
  if (finite(v.totalCount) !== undefined) binding.totalCount = v.totalCount as number;
  if (finite(v.lastProgress) !== undefined) binding.lastProgress = v.lastProgress as number;
  if (finite(v.score) !== undefined) binding.score = v.score as number;
  if (typeof v.status === 'string' && LIST_STATUSES.includes(v.status)) binding.status = v.status as TrackerListStatus;
  return binding;
}

/** Only the providers it knows, each with an object (credentials need their token). */
function parseByProvider<T>(v: unknown, valid: (x: Record<string, unknown>) => boolean): Partial<Record<TrackerProviderId, T>> {
  const out: Partial<Record<TrackerProviderId, T>> = {};
  if (!isRecord(v)) return out;
  for (const p of PROVIDERS) {
    const x = v[p];
    if (isRecord(x) && valid(x)) out[p] = x as T;
  }
  return out;
}

/**
 * Reads the stored state field by field: whatever is missing or of the wrong type (a hand-edited
 * or corrupted store) falls back to its default instead of breaking the app.
 */
export function parseTrackerState(raw: string | null): TrackerState {
  return stateFrom(parseJson(raw));
}

function parseJson(raw: string | null): unknown {
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function stateFrom(stored: unknown): TrackerState {
  if (!isRecord(stored)) return DEFAULT_STATE;
  const bindings: Record<string, TrackerBinding[]> = {};
  if (isRecord(stored.bindings)) {
    for (const [mediaId, list] of Object.entries(stored.bindings)) {
      if (!Array.isArray(list)) continue;
      const valid = list.map(parseBinding).filter((b): b is TrackerBinding => b !== null);
      if (valid.length) bindings[mediaId] = valid;
    }
  }
  const str = (key: 'anilistClientId' | 'malClientId' | 'malRedirectUri' | 'malProxyPrefix') => text(stored[key]) ?? DEFAULT_STATE[key];
  return {
    credentials: parseByProvider<TrackerCredentials>(stored.credentials, (c) => typeof c.accessToken === 'string'),
    viewers: parseByProvider<TrackerUser>(stored.viewers, () => true),
    bindings,
    anilistClientId: str('anilistClientId'),
    malClientId: str('malClientId'),
    malRedirectUri: str('malRedirectUri'),
    malProxyPrefix: str('malProxyPrefix'),
    ...(text(stored.malPkceVerifier) ? { malPkceVerifier: stored.malPkceVerifier as string } : {}),
    autoSync: typeof stored.autoSync === 'boolean' ? stored.autoSync : DEFAULT_STATE.autoSync,
  };
}

function load(): Kept<TrackerState> {
  try {
    const stored = parseJson(localStorage.getItem(STORE_KEY));
    return { mine: stateFrom(stored), ...parseAside(stored, stateFrom) };
  } catch {
    /* storage blocked */
    return { mine: DEFAULT_STATE, others: {} };
  }
}

/** `aside`: whose `state` is, and what other accounts left here. Out of `state`, so no screen and no backup ever sees it. */
let { mine: state, ...aside } = load();
const listeners = new Set<() => void>();
const stored = (mine: TrackerState, rest = aside) => ({ ...mine, ...asideOf(rest) });

function setState(patch: Partial<TrackerState>): void {
  state = { ...state, ...patch };
  writeStored(STORE_KEY, stored(state)); // logged when it does not fit: links and sessions would be lost
  listeners.forEach((l) => l());
}

/** Grows each time another account starts using this device. */
let turnOf = 0;
/** Throws once the logins are of another account: what was being done with the earlier ones stops where it is. */
function whileMine(): () => void {
  const mine = turnOf;
  return () => {
    if (mine !== turnOf) throw new Error('La cuenta de este dispositivo ha cambiado.');
  };
}

export const trackerKeeper = createKeeper<TrackerState>({
  read: () => ({ mine: state, ...aside }),
  write: ({ mine, ...rest }) => {
    if (!writeStored(STORE_KEY, stored(mine, rest))) return false;
    if (rest.holder !== aside.holder) turnOf++;
    state = mine;
    aside = rest;
    listeners.forEach((l) => l());
    return true;
  },
  empty: DEFAULT_STATE,
  join: joinStates,
  // Only the logins: the links to titles are the same for everyone.
  displaced: (mine, theirs) => {
    const lost = PROVIDERS.filter((p) => mine.credentials[p] && theirs.credentials[p]);
    const of = <T>(all: Partial<Record<TrackerProviderId, T>>) => Object.fromEntries(lost.filter((p) => all[p]).map((p) => [p, all[p]]));
    return lost.length ? { ...theirs, bindings: {}, credentials: of(theirs.credentials), viewers: of(theirs.viewers) } : undefined;
  },
});

function joinStates(mine: TrackerState, theirs: TrackerState): TrackerState {
  const out: TrackerState = { ...theirs, ...mine, credentials: { ...theirs.credentials, ...mine.credentials }, viewers: {}, bindings: { ...theirs.bindings } };
  /** Whose login of `p` stays: its token is renewed with the id of the app that asked for it. */
  const from = (p: TrackerProviderId) => (theirs.credentials[p] && !mine.credentials[p] ? theirs : mine);
  for (const p of PROVIDERS) {
    const viewer = from(p).viewers[p];
    if (viewer) Object.assign(out.viewers, { [p]: viewer });
  }
  const keys = { anilistClientId: 'anilist', malClientId: 'mal', malRedirectUri: 'mal', malProxyPrefix: 'mal' } as const;
  for (const [key, p] of Object.entries(keys) as Array<[keyof typeof keys, TrackerProviderId]>) out[key] = from(p)[key] || mine[key] || theirs[key];
  for (const [mediaId, list] of Object.entries(mine.bindings)) {
    const others = (theirs.bindings[mediaId] ?? []).filter((t) => !list.some((b) => b.provider === t.provider));
    out.bindings[mediaId] = [...list, ...others];
  }
  return out;
}

/** The service replaced a login: the new one goes wherever the old one is now, also if that account has left meanwhile. */
function saveRefreshed(old: TrackerCredentials | undefined, fresh: TrackerCredentials): void {
  const renew = (s: TrackerState): TrackerState =>
    old && s.credentials[old.provider]?.accessToken === old.accessToken ? { ...s, credentials: { ...s.credentials, [old.provider]: fresh } } : s;
  aside = { ...aside, others: Object.fromEntries(Object.entries(aside.others).map(([user, s]) => [user, renew(s)])) };
  setState(renew(state));
}

export function getTrackerState(): TrackerState {
  return state;
}

export function subscribeTrackers(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}

export function useTrackers(): TrackerState {
  return useSyncExternalStore(subscribeTrackers, getTrackerState, getTrackerState);
}

export function updateTrackerConfig(
  patch: Partial<Pick<TrackerState, 'anilistClientId' | 'malClientId' | 'malRedirectUri' | 'malProxyPrefix' | 'autoSync'>>,
): void {
  setState(patch);
}

/* ───────────────────────── clients ───────────────────────── */

/** Answer of the Rust `/fetch` endpoint. `status: 0` = the upstream was never reached. */
interface ProxyFetchReply {
  status: number;
  statusText?: string;
  headers?: Record<string, string>;
  body?: string;
  bodyEncoding?: string;
  error?: string;
}

const MAL_TIMEOUT_MS = 30_000;

/** MAL request made by the Rust core, where CORS does not apply. */
async function fetchThroughCore(proxyBaseUrl: string, url: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(`${proxyBaseUrl.replace(/\/+$/, '')}/fetch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      url,
      method: init?.method ?? 'GET',
      headers: Object.fromEntries(new Headers(init?.headers)),
      body: init?.body == null ? undefined : String(init.body),
      timeoutMs: MAL_TIMEOUT_MS,
    }),
    signal: init?.signal,
  });
  const reply = (await res.json().catch(() => null)) as ProxyFetchReply | null;
  if (!reply?.status) throw new Error(`Sin conexión con MyAnimeList. (${reply?.error ?? `el proxy local respondió ${res.status}`})`);
  const body =
    reply.bodyEncoding === 'base64' ? Uint8Array.from(atob(reply.body ?? ''), (c) => c.charCodeAt(0)) : (reply.body ?? '');
  // The body arrives decoded, so the upstream's transfer headers no longer describe it.
  const headers = new Headers(reply.headers);
  headers.delete('content-encoding');
  headers.delete('content-length');
  const bodyless = [204, 205, 304].includes(reply.status);
  return new Response(bodyless ? null : body, { status: reply.status, statusText: reply.statusText, headers });
}

/** Local core when there is one; else the configured prefix; else direct (MAL refuses it from browsers). */
const malFetch = (still: () => void): FetchLike => async (input, init) => {
  const core = await getProxyBaseUrl();
  still();
  if (core) return fetchThroughCore(core, input, init);
  const prefix = state.malProxyPrefix.trim();
  return fetch(prefix ? `${prefix}${encodeURIComponent(input)}` : input, init);
};

let clientCache: { key: string; anilist: AniListTracker; mal: MalTracker } | null = null;

function clients() {
  const key = `${turnOf}|${state.malClientId}|${state.anilistClientId}`;
  if (!clientCache || clientCache.key !== key) {
    // Checked before every request: an update is several, and none may go out after the account changed.
    const still = whileMine();
    const anilistFetch: FetchLike = async (input, init) => (still(), fetch(input, init));
    clientCache = {
      key,
      anilist: new AniListTracker({ fetch: anilistFetch, clientId: state.anilistClientId || undefined }),
      mal: new MalTracker({ fetch: malFetch(still), clientId: state.malClientId || undefined }),
    };
  }
  return clientCache;
}

export function trackerClient(provider: 'anilist'): AniListTracker;
export function trackerClient(provider: 'mal'): MalTracker;
export function trackerClient(provider: TrackerProviderId): TrackerClient;
export function trackerClient(provider: TrackerProviderId): TrackerClient {
  return clients()[provider];
}

/** The error in plain words; the technical one is in the logs (see `logFailure`). `otherwise`: when nothing more is known. */
export function trackerErrorMessage(err: unknown, provider?: TrackerProviderId, otherwise?: string): string {
  const msg = stripCooldownPrefix(err);
  // While connecting there is no session yet: `otherwise` says what to check.
  if (!otherwise && err instanceof TrackerError && err.isAuthError) {
    return `${PROVIDER_LABEL[err.provider]}: la sesión ha caducado o la clave no es válida. Vuelve a conectar la cuenta en Ajustes → Seguimiento.`;
  }
  if ((provider === 'mal' || (err instanceof TrackerError && err.provider === 'mal')) && !hasDesktopBridge() && /fetch|network|cors/i.test(msg)) {
    return 'MyAnimeList no funciona desde un navegador. Usa la app de escritorio o de Android, o pon un proxy en Ajustes → Seguimiento → Opciones avanzadas.';
  }
  const from = provider ?? (err instanceof TrackerError ? err.provider : undefined);
  return plainSentence(err, otherwise ?? `${from ? PROVIDER_LABEL[from] : 'el servicio'} no aceptó la petición. Vuelve a intentarlo más tarde`);
}

/** A failed request to a tracker: which one, what for and which title. Never the credentials. */
function logFailure(op: string, provider: TrackerProviderId, err: unknown, mediaId?: string, title?: string): void {
  const status = err instanceof TrackerError ? err.status : undefined;
  log.error('tracker', 'tracker.request_failed', `${PROVIDER_LABEL[provider]}: ${op}`, { op: `${provider}.${op}`, 'http.status_code': status, 'media.id': mediaId, 'media.title': title }, err);
}

async function logged<T>(op: string, provider: TrackerProviderId, request: Promise<T>, mediaId?: string, title?: string): Promise<T> {
  try {
    return await request;
  } catch (err) {
    logFailure(op, provider, err, mediaId, title);
    throw err;
  }
}

/* ───────────────────────── auth flows ───────────────────────── */

export function isConnected(provider: TrackerProviderId): boolean {
  return Boolean(state.credentials[provider]?.accessToken);
}

/** AniList implicit-grant link (redirect registered as the PIN page shows the token). */
export function anilistTokenUrl(clientId = state.anilistClientId): string | null {
  if (!clientId.trim()) return null;
  return clients().anilist.getAuthUrl({ clientId: clientId.trim(), responseType: 'token' });
}

export const ANILIST_PIN_REDIRECT = ANILIST_PIN_REDIRECT_URI;

/** Accepts a raw token or the full redirect URL (`…#access_token=…`). */
export async function connectAniList(tokenOrUrl: string): Promise<TrackerUser> {
  const input = tokenOrUrl.trim();
  if (!input) throw new Error('Pega la clave que te dio AniList.');
  const creds = input.includes('access_token=') ? AniListTracker.parseImplicitRedirect(input) : AniListTracker.fromToken(input);
  const still = whileMine();
  const viewer = await logged('connect', 'anilist', clients().anilist.getViewer(creds));
  still();
  setState({
    credentials: { ...state.credentials, anilist: { ...creds, userId: viewer.id, username: viewer.name } },
    viewers: { ...state.viewers, anilist: viewer },
  });
  return viewer;
}

/** Starts MAL PKCE: stores the verifier and returns the authorize URL. */
export function startMalAuth(): string {
  const clientId = state.malClientId.trim();
  if (!clientId) throw new Error('Escribe primero el «Client ID» de MyAnimeList.');
  const pkce = generatePkcePair();
  setState({ malPkceVerifier: pkce.codeVerifier });
  return clients().mal.getAuthUrl({
    clientId,
    codeChallenge: pkce.codeChallenge,
    redirectUri: state.malRedirectUri.trim() || undefined,
    state: Math.random().toString(36).slice(2),
  });
}

/** Accepts the bare `code` or the full redirect URL (`…?code=…&state=…`). */
export async function finishMalAuth(codeOrUrl: string): Promise<TrackerUser> {
  const input = codeOrUrl.trim();
  if (!input) throw new Error('Pega la dirección que se abrió al dar permiso.');
  if (!state.malPkceVerifier) throw new Error('Pulsa primero «Dar permiso en MyAnimeList».');
  let code = input;
  const m = /[?&]code=([^&#]+)/.exec(input);
  if (m) code = decodeURIComponent(m[1]);
  const mal = clients().mal;
  const still = whileMine();
  const exchange = mal.exchangeCode({
    code,
    codeVerifier: state.malPkceVerifier,
    clientId: state.malClientId.trim(),
    redirectUri: state.malRedirectUri.trim() || undefined,
  });
  const creds = await logged('connect', 'mal', exchange);
  const viewer = await logged('connect', 'mal', mal.getViewer(creds));
  still();
  setState({
    credentials: { ...state.credentials, mal: { ...creds, userId: viewer.id, username: viewer.name } },
    viewers: { ...state.viewers, mal: viewer },
    malPkceVerifier: undefined,
  });
  return viewer;
}

export async function refreshViewer(provider: TrackerProviderId): Promise<TrackerUser> {
  const creds = state.credentials[provider];
  if (!creds) throw new Error(`${PROVIDER_LABEL[provider]} no está conectado.`);
  const still = whileMine();
  const viewer = await logged('viewer', provider, trackerClient(provider).getViewer(creds));
  still();
  setState({ viewers: { ...state.viewers, [provider]: viewer } });
  return viewer;
}

export function disconnectTracker(provider: TrackerProviderId): void {
  const credentials = { ...state.credentials };
  const viewers = { ...state.viewers };
  delete credentials[provider];
  delete viewers[provider];
  setState({ credentials, viewers });
}

/* ───────────────────────── search & bindings ───────────────────────── */

export async function searchTracker(provider: TrackerProviderId, query: string, type: MediaType): Promise<TrackerSearchResult[]> {
  const q = query.trim();
  if (!q) return [];
  if (provider === 'mal') {
    const creds = state.credentials.mal;
    if (!creds && !state.malClientId.trim()) {
      throw new Error('Para buscar en MyAnimeList, conecta antes tu cuenta en Ajustes → Seguimiento.');
    }
    const search = clients().mal.search(q.slice(0, 64), type, {
      accessToken: creds?.accessToken,
      clientId: state.malClientId.trim() || creds?.clientId,
      limit: 12,
    });
    return logged('search', 'mal', search);
  }
  return logged('search', 'anilist', clients().anilist.search(q, type, { accessToken: state.credentials.anilist?.accessToken, limit: 12 }));
}

export function bindingsFor(mediaId: string): TrackerBinding[] {
  return state.bindings[mediaId] ?? [];
}

function saveBinding(mediaId: string, binding: TrackerBinding): void {
  const list = (state.bindings[mediaId] ?? []).filter((b) => b.provider !== binding.provider);
  setState({ bindings: { ...state.bindings, [mediaId]: [...list, binding] } });
}

/** Same remote entry: what identifies a binding, whatever its progress or status. */
export function sameTrackerEntry(a: Pick<TrackerBinding, 'provider' | 'remoteId' | 'type'>, b: Pick<TrackerBinding, 'provider' | 'remoteId' | 'type'>): boolean {
  return a.provider === b.provider && a.remoteId === b.remoteId && a.type === b.type;
}

/**
 * Saves the answer of a remote call made for `sent`, only if the title is still linked to that
 * same entry: a link removed (a migration, «Desvincular») or changed meanwhile is not brought back.
 */
function saveBindingIfStill(mediaId: string, sent: TrackerBinding, next: TrackerBinding): boolean {
  const now = (state.bindings[mediaId] ?? []).find((b) => b.provider === sent.provider);
  if (!now || !sameTrackerEntry(now, sent)) return false;
  saveBinding(mediaId, next);
  return true;
}

export function unbindTracker(mediaId: string, provider: TrackerProviderId): void {
  const list = (state.bindings[mediaId] ?? []).filter((b) => b.provider !== provider);
  const bindings = { ...state.bindings };
  if (list.length) bindings[mediaId] = list;
  else delete bindings[mediaId];
  setState({ bindings });
}

/** Two bindings of the same entry, as one: the furthest progress and the newest list state. */
function mergeSameEntry(mine: TrackerBinding, theirs: TrackerBinding): TrackerBinding {
  const ahead = (theirs.lastProgress ?? -1) > (mine.lastProgress ?? -1) ? theirs : mine;
  return {
    ...theirs,
    ...mine,
    lastProgress: ahead.lastProgress,
    // The state that goes with the furthest progress is the most recent one we know.
    status: ahead.status ?? mine.status ?? theirs.status,
    score: ahead.score ?? mine.score ?? theirs.score,
    totalCount: mine.totalCount ?? theirs.totalCount,
    title: mine.title || theirs.title,
  };
}

/**
 * Gives `toMediaId` the tracker links of `fromMediaId`, with no network call.
 * - A provider the new title already links to another entry keeps that link (nothing copied).
 * - Both linked to the same entry: the new title keeps its link, merged with the furthest progress.
 * Returns the links of the old title that the new one now has, as they were (pass them to
 * `removeTrackerBindings`).
 */
export function copyTrackerBindings(fromMediaId: string, toMediaId: string): TrackerBinding[] {
  if (fromMediaId === toMediaId) return [];
  const mine = state.bindings[toMediaId] ?? [];
  const copied = (state.bindings[fromMediaId] ?? []).filter((b) => {
    const here = mine.find((m) => m.provider === b.provider);
    return !here || sameTrackerEntry(here, b);
  });
  if (!copied.length) return [];
  const next = [
    ...mine.filter((m) => !copied.some((b) => b.provider === m.provider)),
    ...copied.map((b) => {
      const here = mine.find((m) => m.provider === b.provider);
      return here ? mergeSameEntry(here, b) : { ...b, localMediaId: toMediaId };
    }),
  ];
  setState({ bindings: { ...state.bindings, [toMediaId]: next } });
  return copied.map((b) => ({ ...b }));
}

/**
 * Unlinks from a title the `copied` links (see `copyTrackerBindings`), only those still linking
 * the same entry: a link changed meanwhile to another entry stays.
 */
export function removeTrackerBindings(mediaId: string, copied: readonly TrackerBinding[]): void {
  const list = state.bindings[mediaId] ?? [];
  const left = list.filter((b) => !copied.some((c) => sameTrackerEntry(c, b)));
  if (left.length === list.length) return;
  const bindings = { ...state.bindings };
  if (left.length) bindings[mediaId] = left;
  else delete bindings[mediaId];
  setState({ bindings });
}

/**
 * Adds the links of a copy, each one for its `localMediaId`, in order while they fit and with no
 * network call. A title already linked to another entry of that provider keeps its link; the same
 * entry keeps the furthest progress. `kept`: links of the copy that are here now.
 */
export function importTrackerBindings(copy: readonly unknown[]): { kept: number; leftOut: number } {
  const links = copy.map(parseBinding).filter((b): b is TrackerBinding => Boolean(b?.localMediaId));
  const changes: Array<[mediaId: string, binding: TrackerBinding]> = [];
  let already = 0;
  for (const link of links) {
    const here = (state.bindings[link.localMediaId!] ?? []).find((b) => b.provider === link.provider);
    if (here && !sameTrackerEntry(here, link)) continue;
    const next = here ? mergeSameEntry(here, link) : link;
    if (here && JSON.stringify(parseBinding(next)) === JSON.stringify(parseBinding(here))) already++;
    else changes.push([link.localMediaId!, next]);
  }
  const withFirst = (n: number): TrackerState => {
    const bindings = { ...state.bindings };
    for (const [id, link] of changes.slice(0, n)) bindings[id] = [...(bindings[id] ?? []).filter((b) => b.provider !== link.provider), link];
    return { ...state, bindings };
  };
  const fitted = writeLargest(STORE_KEY, changes.length, (n) => JSON.stringify(stored(withFirst(n))));
  if (fitted) {
    state = withFirst(fitted);
    listeners.forEach((l) => l());
  }
  return { kept: already + fitted, leftOut: changes.length - fitted };
}

/** Binds a local title to a remote entry and pulls the remote list state if logged in. */
export async function bindTracker(mediaId: string, result: TrackerSearchResult): Promise<TrackerBinding> {
  let binding: TrackerBinding = {
    provider: result.provider,
    remoteId: result.remoteId,
    type: result.type,
    localMediaId: mediaId,
    title: result.title,
    totalCount: result.totalCount,
  };
  const creds = state.credentials[result.provider];
  const still = whileMine();
  if (creds) {
    try {
      const entry = await trackerClient(result.provider).getEntry(creds, result.type, result.remoteId);
      if (entry) binding = mergeItem(binding, entry);
    } catch (err) {
      logFailure('entry', result.provider, err, mediaId, result.title); // the local binding stays
    }
  }
  still();
  saveBinding(mediaId, binding);
  return binding;
}

function mergeItem(binding: TrackerBinding, item: TrackerListItem): TrackerBinding {
  return {
    ...binding,
    lastProgress: item.progress,
    status: item.status,
    score: item.score,
    totalCount: item.totalCount ?? binding.totalCount,
    title: binding.title || item.title,
  };
}

/** Refreshes a binding from the remote list (status/score/progress). */
export async function refreshBinding(mediaId: string, provider: TrackerProviderId): Promise<TrackerBinding | undefined> {
  const binding = bindingsFor(mediaId).find((b) => b.provider === provider);
  const creds = state.credentials[provider];
  if (!binding || !creds) return binding;
  const still = whileMine();
  const entry = await logged('entry', provider, trackerClient(provider).getEntry(creds, binding.type, binding.remoteId), mediaId, binding.title);
  still();
  const next = entry ? mergeItem(binding, entry) : binding;
  // Unlinked or moved to another entry while it was asking: the answer is stale.
  if (!saveBindingIfStill(mediaId, binding, next)) return bindingsFor(mediaId).find((b) => b.provider === provider);
  return next;
}

/** Sets status / score on the remote list (or only locally when not logged in). */
export async function updateBindingEntry(
  mediaId: string,
  provider: TrackerProviderId,
  patch: { status?: TrackerListStatus; score?: number },
): Promise<TrackerBinding> {
  const binding = bindingsFor(mediaId).find((b) => b.provider === provider);
  if (!binding) throw new Error('Esta obra no está vinculada.');
  const creds = state.credentials[provider];
  const still = whileMine();
  let next: TrackerBinding = { ...binding, ...patch };
  if (creds) {
    const update = trackerClient(provider).updateProgress(creds, {
      mediaId: binding.remoteId,
      type: binding.type,
      status: patch.status,
      score: patch.score,
      progress: patch.status === 'COMPLETED' && binding.totalCount ? binding.totalCount : undefined,
    });
    const item = await logged('update', provider, update, mediaId, binding.title);
    still();
    next = mergeItem(next, item);
    // The remote list has it; the local link is only saved if nothing unlinked it meanwhile.
    saveBindingIfStill(mediaId, binding, next);
    return next;
  }
  saveBinding(mediaId, next);
  return next;
}

/* ───────────────────────── auto-sync ───────────────────────── */

const inFlight = new Set<string>();

/**
 * Push `progress` (chapter/episode number) for a local title to every bound,
 * logged-in tracker. Never throws.
 */
export async function syncMediaProgress(mediaId: string, progress: number, force = false): Promise<SyncProgressResult[]> {
  const n = Math.floor(progress);
  if (!Number.isFinite(n) || n <= 0) return [];
  const bindings = bindingsFor(mediaId).filter(
    (b) => state.credentials[b.provider] && (force || (b.lastProgress ?? 0) < n),
  );
  if (!bindings.length) return [];
  const key = `${mediaId}#${n}`;
  if (inFlight.has(key)) return [];
  inFlight.add(key);
  const [mine, { credentials }] = [turnOf, state];
  try {
    const results = await syncProgressToTrackers(bindings, credentials, n, {
      clients: { anilist: clients().anilist, mal: clients().mal },
      onCredentialsRefreshed: (fresh) => saveRefreshed(credentials[fresh.provider], fresh),
    });
    if (mine !== turnOf) return []; // of the account that has left: nothing to save, nor to say to this one
    const sent = new Map(bindings.map((b) => [b.provider, b]));
    // Only links still as they were sent: a migration or «Desvincular» meanwhile must not be undone.
    results.forEach((r) => {
      if (r.outcome === 'error') logFailure('progress', r.binding.provider, r.error ?? r.reason, mediaId, r.binding.title);
      const was = sent.get(r.updatedBinding.provider);
      if (was) saveBindingIfStill(mediaId, was, r.updatedBinding);
    });
    return results;
  } finally {
    inFlight.delete(key);
  }
}

/** Hook target for `onProgressSaved`: only completed items trigger a sync. */
export async function handleProgressSaved(entry: ProgressEntry): Promise<SyncProgressResult[]> {
  if (!state.autoSync || !entry.completed) return [];
  return syncMediaProgress(entry.mediaId, entry.itemNumber);
}

/* ───────────────────────── logins in a copy ───────────────────────── */

/** The connected accounts, for a copy whose maker asked for them. Never the half-done authorisation of MyAnimeList. */
export function exportTrackerLogins(): Record<string, unknown> {
  const { credentials, viewers, anilistClientId, malClientId, malRedirectUri } = state;
  return {
    ...(credentials.anilist && { anilist: { credentials: credentials.anilist, viewer: viewers.anilist, clientId: anilistClientId } }),
    ...(credentials.mal && { mal: { credentials: credentials.mal, viewer: viewers.mal, clientId: malClientId, redirectUri: malRedirectUri } }),
  };
}

/** Connects the accounts of a copy. Where there is one already, that one stays (`kept`). */
export function importTrackerLogins(logins: Record<string, unknown>): { added: TrackerProviderId[]; kept: TrackerProviderId[] } {
  const accounts = Object.fromEntries(PROVIDERS.map((p) => [p, isRecord(logins[p]) ? logins[p] : {}])) as Record<TrackerProviderId, Record<string, unknown>>;
  const pick = (field: 'credentials' | 'viewer') => Object.fromEntries(PROVIDERS.map((p) => [p, accounts[p][field]]));
  const credentials = parseByProvider<TrackerCredentials>(pick('credentials'), (c) => typeof c.accessToken === 'string' && c.accessToken !== '');
  const viewers = parseByProvider<TrackerUser>(pick('viewer'), () => true);
  const [added, kept]: [TrackerProviderId[], TrackerProviderId[]] = [[], []];
  const next: Partial<TrackerState> = { credentials: { ...state.credentials }, viewers: { ...state.viewers } };
  for (const p of PROVIDERS) {
    if (!credentials[p]) continue;
    if (state.credentials[p]) {
      if (state.credentials[p]!.accessToken !== credentials[p]!.accessToken) kept.push(p);
      continue;
    }
    next.credentials![p] = credentials[p];
    if (viewers[p]) next.viewers![p] = viewers[p];
    added.push(p);
  }
  // The token is renewed with the id of the app that asked for it.
  if (added.includes('anilist')) next.anilistClientId = text(accounts.anilist.clientId) || state.anilistClientId;
  if (added.includes('mal')) {
    next.malClientId = text(accounts.mal.clientId) || state.malClientId;
    next.malRedirectUri = text(accounts.mal.redirectUri) || state.malRedirectUri;
  }
  if (added.length) setState(next);
  return { added, kept };
}
