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
import { stripCooldownPrefix } from './sourceHealth';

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

function load(): TrackerState {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (raw) return { ...DEFAULT_STATE, ...(JSON.parse(raw) as Partial<TrackerState>) };
  } catch {
    /* ignore */
  }
  return DEFAULT_STATE;
}

let state: TrackerState = load();
const listeners = new Set<() => void>();

function setState(patch: Partial<TrackerState>): void {
  state = { ...state, ...patch };
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(state));
  } catch {
    /* storage blocked */
  }
  listeners.forEach((l) => l());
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
  if (!reply?.status) throw new Error(`Sin conexión con MyAnimeList: ${reply?.error ?? `el proxy local respondió ${res.status}`}`);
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
const malFetch: FetchLike = async (input, init) => {
  const core = await getProxyBaseUrl();
  if (core) return fetchThroughCore(core, input, init);
  const prefix = state.malProxyPrefix.trim();
  return fetch(prefix ? `${prefix}${encodeURIComponent(input)}` : input, init);
};

let clientCache: { key: string; anilist: AniListTracker; mal: MalTracker } | null = null;

function clients() {
  const key = `${state.malClientId}|${state.anilistClientId}`;
  if (!clientCache || clientCache.key !== key) {
    clientCache = {
      key,
      anilist: new AniListTracker({ clientId: state.anilistClientId || undefined }),
      mal: new MalTracker({ fetch: malFetch, clientId: state.malClientId || undefined }),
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

/** Human-friendly error text, with the MAL/CORS hint when relevant. */
export function trackerErrorMessage(err: unknown, provider?: TrackerProviderId): string {
  const msg = stripCooldownPrefix(err);
  if (err instanceof TrackerError && err.isAuthError) {
    return `${PROVIDER_LABEL[err.provider]}: sesión caducada o token inválido. Vuelve a conectar la cuenta en Ajustes.`;
  }
  if ((provider === 'mal' || (err instanceof TrackerError && err.provider === 'mal')) && !hasDesktopBridge() && /fetch|network|cors/i.test(msg)) {
    return 'MyAnimeList bloquea CORS desde el navegador. Usa la app de escritorio o Android, o configura un proxy MAL en Ajustes → Trackers.';
  }
  return msg;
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
  if (!input) throw new Error('Pega tu token de AniList.');
  const creds = input.includes('access_token=') ? AniListTracker.parseImplicitRedirect(input) : AniListTracker.fromToken(input);
  const viewer = await clients().anilist.getViewer(creds);
  setState({
    credentials: { ...state.credentials, anilist: { ...creds, userId: viewer.id, username: viewer.name } },
    viewers: { ...state.viewers, anilist: viewer },
  });
  return viewer;
}

/** Starts MAL PKCE: stores the verifier and returns the authorize URL. */
export function startMalAuth(): string {
  const clientId = state.malClientId.trim();
  if (!clientId) throw new Error('Introduce primero el Client ID de tu app MAL.');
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
  if (!input) throw new Error('Pega el código de autorización de MAL.');
  if (!state.malPkceVerifier) throw new Error('Pulsa primero «Abrir autorización MAL» para generar el PKCE.');
  let code = input;
  const m = /[?&]code=([^&#]+)/.exec(input);
  if (m) code = decodeURIComponent(m[1]);
  const mal = clients().mal;
  const creds = await mal.exchangeCode({
    code,
    codeVerifier: state.malPkceVerifier,
    clientId: state.malClientId.trim(),
    redirectUri: state.malRedirectUri.trim() || undefined,
  });
  const viewer = await mal.getViewer(creds);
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
  const viewer = await trackerClient(provider).getViewer(creds);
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
      throw new Error('Para buscar en MAL necesitas un Client ID o conectar tu cuenta (Ajustes → Trackers).');
    }
    return clients().mal.search(q.slice(0, 64), type, {
      accessToken: creds?.accessToken,
      clientId: state.malClientId.trim() || creds?.clientId,
      limit: 12,
    });
  }
  return clients().anilist.search(q, type, { accessToken: state.credentials.anilist?.accessToken, limit: 12 });
}

export function bindingsFor(mediaId: string): TrackerBinding[] {
  return state.bindings[mediaId] ?? [];
}

function saveBinding(mediaId: string, binding: TrackerBinding): void {
  const list = (state.bindings[mediaId] ?? []).filter((b) => b.provider !== binding.provider);
  setState({ bindings: { ...state.bindings, [mediaId]: [...list, binding] } });
}

export function unbindTracker(mediaId: string, provider: TrackerProviderId): void {
  const list = (state.bindings[mediaId] ?? []).filter((b) => b.provider !== provider);
  const bindings = { ...state.bindings };
  if (list.length) bindings[mediaId] = list;
  else delete bindings[mediaId];
  setState({ bindings });
}

/**
 * Gives `toMediaId` the tracker links of `fromMediaId`, with no network call. A provider the new
 * title already links to another entry keeps that link. Returns the providers copied.
 */
export function copyTrackerBindings(fromMediaId: string, toMediaId: string): TrackerProviderId[] {
  if (fromMediaId === toMediaId) return [];
  const mine = state.bindings[toMediaId] ?? [];
  const copied = (state.bindings[fromMediaId] ?? []).filter((b) => !mine.some((m) => m.provider === b.provider && m.remoteId !== b.remoteId));
  if (!copied.length) return [];
  const kept = mine.filter((m) => !copied.some((b) => b.provider === m.provider));
  setState({ bindings: { ...state.bindings, [toMediaId]: [...kept, ...copied.map((b) => ({ ...b, localMediaId: toMediaId }))] } });
  return copied.map((b) => b.provider);
}

/** Unlinks `providers` from a title. */
export function removeTrackerBindings(mediaId: string, providers: readonly TrackerProviderId[]): void {
  const left = (state.bindings[mediaId] ?? []).filter((b) => !providers.includes(b.provider));
  const bindings = { ...state.bindings };
  if (left.length) bindings[mediaId] = left;
  else delete bindings[mediaId];
  setState({ bindings });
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
  if (creds) {
    try {
      const entry = await trackerClient(result.provider).getEntry(creds, result.type, result.remoteId);
      if (entry) binding = mergeItem(binding, entry);
    } catch {
      /* keep the local binding even if the lookup fails */
    }
  }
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
  const entry = await trackerClient(provider).getEntry(creds, binding.type, binding.remoteId);
  const next = entry ? mergeItem(binding, entry) : binding;
  saveBinding(mediaId, next);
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
  let next: TrackerBinding = { ...binding, ...patch };
  if (creds) {
    const item = await trackerClient(provider).updateProgress(creds, {
      mediaId: binding.remoteId,
      type: binding.type,
      status: patch.status,
      score: patch.score,
      progress: patch.status === 'COMPLETED' && binding.totalCount ? binding.totalCount : undefined,
    });
    next = mergeItem(next, item);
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
  try {
    const results = await syncProgressToTrackers(bindings, state.credentials, n, {
      clients: { anilist: clients().anilist, mal: clients().mal },
      onCredentialsRefreshed: (creds) => setState({ credentials: { ...state.credentials, [creds.provider]: creds } }),
    });
    results.forEach((r) => saveBinding(mediaId, r.updatedBinding));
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
