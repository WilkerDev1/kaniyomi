/**
 * Passive source health and per-host request spacing.
 *
 * Kaniyomi never pings sites on its own: what it knows about a source comes from the requests the user
 * already makes (`api.ts`), from the core (`kaniyomi:host-health`) and from manual checks. Cooldowns
 * belong to a host, so every source that shares it (language variants included) is paused with it.
 *
 *  - `sourceHealth`  what is known about each source. `AppContext` publishes its snapshot.
 *  - `hostGate`      one request at a time per host, spaced, for everything that sends them in bulk.
 *
 * The core enforces cooldowns. Nothing here sends requests or blocks the ones the user asks for.
 */
import type { CooldownReason, ExtensionHealth, ExtensionMeta, HostCooldown, HostHealthEvent } from '@shared/types';
import { connection } from './connection';
import { log } from './diagnostics';
import { writeRaw } from './storage';

const MINUTE = 60_000;
/** Older observations say nothing about the source now. */
export const HEALTH_TTL_MS = 30 * MINUTE;
/** A host seen this recently is not probed again. */
export const PROBE_FRESH_MS = 5 * MINUTE;
/** A source whose site asks everyone for a browser check is asked last for this long, in case it changes. */
export const PROTECTED_TTL_MS = 24 * 60 * MINUTE;
/** Challenges in a row that mean the same for a source that had worked. */
const LASTING_STRIKES = 3;
/** «Probar conexión» tapped again this soon shows what is already known. */
export const MANUAL_PING_GAP_MS = MINUTE;
/** Different hosts failing this close together point to the device's own connection. */
const OUTAGE_WINDOW_MS = 15_000;
/** Same-status updates (a new latency) are grouped: every snapshot re-renders the whole app. */
const QUIET_EMIT_MS = 1000;

/* ───────────────────────── hosts ───────────────────────── */

/** Sites whose subdomains share one rate limit. */
const HOST_GROUPS = ['mangadex.org'];

/** Host of a URL or bare host: lowercase, without `www.` or a default port. '' when there is none. */
export function normalizeHost(input: string | undefined | null): string {
  const raw = input?.trim();
  if (!raw) return '';
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return '';
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
  const name = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  const port = url.port && url.port !== '80' && url.port !== '443' ? `:${url.port}` : '';
  const group = HOST_GROUPS.find((g) => name === g || name.endsWith(`.${g}`));
  return `${group ?? name}${port}`;
}

/**
 * What the requests of a source are counted against. The Anime Bridge reaches the sites from the
 * address of the server, so a pause there says nothing about this device, nor the other way round.
 */
function hostKeyOf({ id, baseUrl }: SourceInfo): string {
  const host = normalizeHost(baseUrl);
  return host && id.startsWith('aniyomi-bridge::') ? `aniyomi-bridge:${host}` : host;
}

/* ───────────────────────── errors ───────────────────────── */

const REASONS: readonly CooldownReason[] = ['rate_limited', 'challenge', 'blocked'];
// Bounded: an error can carry a whole page, and an open bracket would be looked for again from each one.
const COOLDOWN_RE = /\[cooldown host=(\S{1,255}) until=(\d{1,20}) reason=(\w{1,32})\]\s*/;
/** Also removes a malformed prefix: whatever is inside is never meant for the user. */
const COOLDOWN_PREFIX_RE = /\[cooldown host=\S{1,255} until=\d{1,20} reason=\w{1,32}\]\s*|\[cooldown\b[^\]]{0,400}\]\s*/g;

const textOf = (err: unknown): string => (err instanceof Error ? err.message : typeof err === 'string' ? err : (JSON.stringify(err) ?? ''));

export interface ParsedCooldown {
  host: string;
  until: number;
  reason: CooldownReason;
  message: string;
}

/** Reads `[cooldown host=<h> until=<ms> reason=<r>] <message>`, wherever it is inside the error. */
export function parseCooldownError(err: unknown): ParsedCooldown | null {
  const text = textOf(err);
  const match = COOLDOWN_RE.exec(text);
  const host = normalizeHost(match?.[1]);
  if (!match || !host) return null;
  const reason = REASONS.find((r) => r === match[3]) ?? 'blocked';
  return { host, until: Number(match[2]), reason, message: stripCooldownPrefix(text) };
}

/** The message for the user, without the internal prefix. */
export function stripCooldownPrefix(err: unknown): string {
  const text = textOf(err);
  const clean = text.replace(COOLDOWN_PREFIX_RE, '').trim();
  return clean || (clean === text ? text : 'La fuente está en pausa. Inténtalo más tarde.');
}

export type ErrorKind =
  /** The core is holding requests to the host. */
  | 'cooldown'
  /** The site itself refused: 429, 403 or a browser check. */
  | 'blocked'
  /** The site answered 5xx. */
  | 'server'
  /** The site answered, so it is up (404 and similar). */
  | 'answered'
  /** Nobody answered: the site or the device is offline. */
  | 'network'
  /** Not about the connection: parsing, settings, a disabled source… */
  | 'other';

export interface ClassifiedError {
  kind: ErrorKind;
  httpStatus?: number;
  reason?: CooldownReason;
  cooldown?: ParsedCooldown;
}

const HTTP_RE = /\b(?:HTTP(?:\/\d(?:\.\d)?)?(?:\s+(?:error|status))?|status(?:\s+code)?)[\s:=]*(\d{3})\b/i;
const CHALLENGE_RE = /cloudflare|captcha|just a moment|anti-?bots?\b|browser verification|verificación del navegador|ddos-guard|\bchallenge\b/i;
const RATE_RE = /too many requests|rate.?limit|demasiadas peticiones/i;
const NETWORK_RE =
  /no se pudo (?:conectar|encontrar el sitio)|falló la conexión|request to \S+ failed|proxy error|unable to connect|typo in the url|network request failed|operation was aborted|tardó demasiado|no respond(?:e|ió)|did not respond|timed? ?out|unable to resolve|failed to (?:connect|fetch|lookup)|fetch failed|load failed|networkerror|network (?:error|is unreachable)|error sending request|dns error|connection (?:refused|reset|closed|aborted)|sin conexión|\b(?:ECONN\w+|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN|ETIMEDOUT|ERR_INTERNET_DISCONNECTED)\b/i;

/** The local `/fetch` proxy uses these when the site never answered. */
const BRIDGE_DOWN_RE = /fetch bridge returned HTTP 50[24]\b/i;

export function classifyError(err: unknown): ClassifiedError {
  const cooldown = parseCooldownError(err);
  if (cooldown) return { kind: 'cooldown', reason: cooldown.reason, cooldown };
  // A title inside a URL must not look like a reason.
  const text = textOf(err).replace(/https?:\/\/\S+/gi, '');
  if (BRIDGE_DOWN_RE.test(text)) return { kind: 'network' };
  const httpStatus = Number(HTTP_RE.exec(text)?.[1]) || undefined;
  if (httpStatus === 429 || (!httpStatus && RATE_RE.test(text))) return { kind: 'blocked', reason: 'rate_limited', httpStatus };
  if ((!httpStatus || httpStatus === 403 || httpStatus === 503) && CHALLENGE_RE.test(text)) return { kind: 'blocked', reason: 'challenge', httpStatus };
  if (httpStatus === 403 || httpStatus === 451) return { kind: 'blocked', reason: 'blocked', httpStatus };
  if (httpStatus && httpStatus >= 500) return { kind: 'server', httpStatus };
  if (httpStatus) return { kind: 'answered', httpStatus };
  return { kind: NETWORK_RE.test(text) ? 'network' : 'other' };
}

/** Also when Android cut the network because the app is in the background (`connection.ts`). */
export const isDeviceOffline = (): boolean => connection.isCut() || (typeof navigator !== 'undefined' && navigator.onLine === false);

/** Whether `err` is Android's cut and not the source. The first one that fails is how it is known. */
export const isBackgroundCut = (err: unknown): boolean => classifyError(err).kind === 'network' && connection.unanswered();

/** Runs `job` once there is a network, and again if Android cuts it half way. Only for what can be repeated. */
export async function throughCuts<T>(job: () => Promise<T>, stopped: () => boolean = () => false): Promise<T> {
  for (;;) {
    await connection.whenBack();
    try {
      return await job();
    } catch (err) {
      if (stopped() || !isBackgroundCut(err)) throw err;
    }
  }
}

/* ───────────────────────── text ───────────────────────── */

/** «4 min», «1 h 20 min». Rounds up, so it never says 0. */
export function formatPause(until: number, now = Date.now()): string {
  const minutes = Math.max(1, Math.ceil((until - now) / MINUTE));
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ''}`;
}

export function healthLabel(health: ExtensionHealth | undefined, now = Date.now()): string {
  if (health?.protectedBySite) return 'Protegida por su web';
  switch (health?.status) {
    case 'online':
      return health.latencyMs > 0 ? `Activa · ${Math.round(health.latencyMs)} ms` : 'Activa';
    case 'cooldown':
      return health.cooldownUntil ? `En pausa · ${formatPause(health.cooldownUntil, now)}` : 'En pausa';
    case 'degraded':
      if (health.cooldownReason === 'challenge' || CHALLENGE_RE.test(health.message ?? '')) return 'Bloqueo Cloudflare';
      return (health.httpStatus ?? 0) >= 500 ? 'Con errores' : 'Restringida';
    case 'offline':
      return 'Sin conexión';
    default:
      return 'Sin datos todavía';
  }
}

/** For a source nobody can say when to try again. */
export const PROTECTED_TEXT = 'Su web pide una verificación que Kaniyomi no se salta.';

/** Why a search got nothing from a source, for the user: the error itself is technical and often in English. */
export function searchProblem(kind: ErrorKind | undefined, offline = isDeviceOffline(), protectedBySite = false): string {
  if (protectedBySite) return PROTECTED_TEXT;
  switch (kind) {
    case 'network':
      return offline ? 'Sin conexión a internet' : 'La fuente no respondió';
    case 'server':
      return 'El sitio de la fuente está fallando';
    case 'cooldown':
    case 'blocked':
      return 'La fuente rechazó la búsqueda. Prueba más tarde';
    default:
      return 'No se pudo buscar en esta fuente';
  }
}

/** Why Kaniyomi paused a source, in plain words. */
export function cooldownExplanation(name: string, reason: CooldownReason | undefined, protectedBySite = false): string {
  if (protectedBySite) return `${PROTECTED_TEXT} Ábrela en el navegador o busca el título en otra fuente.`;
  const why =
    reason === 'rate_limited'
      ? `${name} avisó de que recibe demasiadas peticiones.`
      : reason === 'challenge'
        ? `${name} pide una verificación de navegador (Cloudflare) que Kaniyomi no puede completar.`
        : `${name} rechazó las últimas peticiones.`;
  return `${why} Kaniyomi ha dejado de enviarle más durante un rato para no sobrecargarla y evitar que bloquee tu IP.`;
}

/* ───────────────────────── engine ───────────────────────── */

export interface RequestToken {
  sourceId: string;
  startedAt: number;
  /** Pages and videos often come from a third party: its cooldown says nothing about the source. */
  thirdParty: boolean;
}

export interface ActiveCooldown extends HostCooldown {
  /** When Kaniyomi learned of it. Requests sent before cannot end it. */
  since: number;
}

type SourceInfo = Pick<ExtensionMeta, 'id' | 'name' | 'baseUrl'>;

export interface ProbePlan {
  /** Hosts worth probing now. */
  due: string[];
  paused: string[];
  fresh: string[];
}

interface EngineOptions {
  now?: () => number;
  isOffline?: () => boolean;
  /** Told of every request nobody answered; true when that was not the site's fault. */
  unanswered?: () => boolean;
  /** Where the sources protected by their site are remembered: id → until when. */
  memory?: { load: () => Record<string, number>; save: (list: Record<string, number>) => void };
}

export function createSourceHealth({ now = Date.now, isOffline = isDeviceOffline, unanswered = connection.unanswered, memory }: EngineOptions = {}) {
  const sources = new Map<string, { name: string; host: string }>();
  const observations = new Map<string, ExtensionHealth>();
  const cooldowns = new Map<string, ActiveCooldown>();
  /** Last cooldown that ended early, so a late error cannot bring it back. */
  const ended = new Map<string, { at: number; until: number }>();
  /** Host of a source → other hosts it calls (its API) that have been in cooldown. */
  const aliases = new Map<string, Set<string>>();
  const protectedUntil = new Map(Object.entries(memory?.load() ?? {}));
  /** Hosts whose sources have worked since the app started. */
  const worked = new Set<string>();
  let netFailures: Array<{ host: string; at: number; undo: () => void }> = [];

  const listeners = new Set<() => void>();
  let snapshot: Record<string, ExtensionHealth> = {};
  let quietTimer: ReturnType<typeof setTimeout> | undefined;
  let expiryTimer: ReturnType<typeof setTimeout> | undefined;

  /* ───── reads ───── */

  /** What requests of a source are counted against. Sources without a site only share with themselves. */
  const hostOfSource = (id: string) => sources.get(id)?.host || `source:${id}`;

  const cooldownForHost = (host: string): ActiveCooldown | undefined => {
    const c = cooldowns.get(host);
    return c && c.until > now() ? c : undefined;
  };

  /** Of its site and of the other hosts it calls. */
  const cooldownsOfSource = (id: string): ActiveCooldown[] => {
    const host = hostOfSource(id);
    return [host, ...(aliases.get(host) ?? [])].flatMap((h) => cooldownForHost(h) ?? []);
  };

  const cooldownForSource = (id: string): ActiveCooldown | undefined =>
    cooldownsOfSource(id).reduce<ActiveCooldown | undefined>((longest, c) => (!longest || c.until > longest.until ? c : longest), undefined);

  const isProtected = (id: string): boolean => {
    const left = (protectedUntil.get(id) ?? 0) - now();
    // More than it can last: the clock was moved back.
    return left > 0 && left <= PROTECTED_TTL_MS;
  };

  const saveProtected = () => {
    for (const id of protectedUntil.keys()) if (!isProtected(id)) protectedUntil.delete(id);
    memory?.save(Object.fromEntries(protectedUntil));
  };

  /** The site of `id` asked for a browser check, `strikes` times in a row. */
  const noteChallenge = (id: string, strikes: number) => {
    // One that was working is only paused: it may well come back.
    if (worked.has(hostOfSource(id)) && strikes < LASTING_STRIKES) return;
    protectedUntil.set(id, now() + PROTECTED_TTL_MS);
    saveProtected();
  };

  const noteWorked = (host: string) => {
    worked.add(host);
    const back = [...protectedUntil.keys()].filter((id) => hostOfSource(id) === host);
    back.forEach((id) => protectedUntil.delete(id));
    if (back.length) saveProtected();
  };

  const activeCooldowns = () => [...cooldowns.values()].filter((c) => c.until > now());

  const health = (id: string): ExtensionHealth => {
    const c = cooldownForSource(id);
    if (c) {
      return {
        id,
        status: 'cooldown',
        latencyMs: 0,
        httpStatus: c.httpStatus,
        message: c.message,
        checkedAt: c.since,
        cooldownUntil: c.until,
        cooldownReason: c.reason,
        host: c.host,
        source: 'passive',
        ...(c.reason === 'challenge' && isProtected(id) && { protectedBySite: true }),
      };
    }
    const seen = observations.get(id);
    const fresh = seen && now() - seen.checkedAt < HEALTH_TTL_MS;
    if (isProtected(id) && (!fresh || seen.cooldownReason === 'challenge')) {
      const about: ExtensionHealth = seen ?? { id, status: 'degraded', latencyMs: 0, checkedAt: 0, host: sources.get(id)?.host || undefined };
      return { ...about, status: 'degraded', cooldownReason: 'challenge', protectedBySite: true };
    }
    if (fresh) return seen;
    return { id, status: 'unknown', latencyMs: 0, checkedAt: seen?.checkedAt ?? 0, host: sources.get(id)?.host || undefined };
  };

  /* ───── snapshot ───── */

  const schedule = () => {
    clearTimeout(expiryTimer);
    const t = now();
    let next = Infinity;
    for (const c of cooldowns.values()) if (c.until > t) next = Math.min(next, c.until);
    for (const o of observations.values()) if (o.checkedAt + HEALTH_TTL_MS > t) next = Math.min(next, o.checkedAt + HEALTH_TTL_MS);
    for (const until of protectedUntil.values()) if (until > t) next = Math.min(next, until);
    if (next === Infinity) return;
    expiryTimer = setTimeout(refresh, Math.min(next - t + 50, 2 ** 31 - 1));
    (expiryTimer as { unref?: () => void }).unref?.();
  };

  /** Publishes the current state. Also call it after the device slept: timers may be late. */
  function refresh(): void {
    clearTimeout(quietTimer);
    quietTimer = undefined;
    for (const [host, c] of cooldowns) if (c.until <= now()) cooldowns.delete(host);
    snapshot = Object.fromEntries([...new Set([...sources.keys(), ...observations.keys()])].map((id) => [id, health(id)]));
    schedule();
    [...listeners].forEach((l) => l());
  }

  const observe = (next: ExtensionHealth) => {
    const before = snapshot[next.id]?.status;
    observations.set(next.id, next);
    if (before !== health(next.id).status) refresh();
    else if (!quietTimer) {
      quietTimer = setTimeout(refresh, QUIET_EMIT_MS);
      (quietTimer as { unref?: () => void }).unref?.();
    }
  };

  /* ───── cooldowns ───── */

  const sourcesUnder = (host: string) =>
    [...sources.keys()].filter((id) => hostOfSource(id) === host || aliases.get(hostOfSource(id))?.has(host));

  /** `host` is another host that the sources of `sourceHost` call. */
  const addAlias = (sourceHost: string, host: string) => {
    if (host !== sourceHost) aliases.set(sourceHost, (aliases.get(sourceHost) ?? new Set()).add(host));
  };

  const startCooldown = (c: HostCooldown) => {
    if (!c.host || !(c.until > now())) return;
    const current = cooldownForHost(c.host);
    const same = current?.until === c.until && current.reason === c.reason;
    const message = c.message ? stripCooldownPrefix(c.message) : current?.message;
    if (!current) {
      log.warn('network', 'host.cooldown', `${c.host} en pausa: ${c.reason}`, { 'url.host': c.host, reason: c.reason, 'http.status_code': c.httpStatus, duration_ms: c.until - now(), count: sourcesUnder(c.host).length });
    }
    cooldowns.set(c.host, { ...current, ...c, message, since: same ? current.since : now() });
    // What was known before the pause is no longer true when it ends.
    for (const id of sourcesUnder(c.host)) {
      observations.delete(id);
      if (c.reason === 'challenge') noteChallenge(id, c.strikes);
    }
    refresh();
  };

  const endCooldown = (host: string) => {
    const c = cooldowns.get(host);
    if (!c) return;
    ended.set(host, { at: now(), until: c.until });
    cooldowns.delete(host);
    refresh();
  };

  /** Nobody answered at `host`. Never a cooldown; not even «offline» when the device is the one to blame. */
  const networkFailure = (host: string, ids: string[], message?: string, source: 'passive' | 'probe' = 'passive') => {
    if (isOffline()) return;
    const at = now();
    netFailures = netFailures.filter((f) => at - f.at < OUTAGE_WINDOW_MS);
    if (netFailures.some((f) => f.host !== host)) {
      for (const f of netFailures) f.undo();
      netFailures = [...netFailures.map((f) => ({ ...f, undo: () => undefined })), { host, at, undo: () => undefined }];
      refresh();
      return;
    }
    const marks = ids.map((id) => {
      const previous = observations.get(id);
      const mark: ExtensionHealth = { id, status: 'offline', latencyMs: 0, message, checkedAt: at, host, source };
      return { id, previous: previous?.status === 'offline' ? undefined : previous, mark };
    });
    netFailures.push({
      host,
      at,
      undo: () => {
        for (const { id, previous, mark } of marks) {
          if (observations.get(id) !== mark) continue;
          if (previous) observations.set(id, previous);
          else observations.delete(id);
        }
      },
    });
    for (const { mark } of marks) observe(mark);
  };

  /* ───── inputs ───── */

  return {
    /** Installed sources: which host each one depends on. */
    setSources(list: readonly SourceInfo[]): void {
      sources.clear();
      for (const source of list) sources.set(source.id, { name: source.name, host: hostKeyOf(source) });
      for (const id of observations.keys()) if (!sources.has(id)) observations.delete(id);
      refresh();
    },

    begin: (sourceId: string, thirdParty = false): RequestToken => ({ sourceId, startedAt: now(), thirdParty }),

    /** A real request got its answer. */
    succeeded(token: RequestToken, latencyMs = now() - token.startedAt): void {
      netFailures = [];
      const { sourceId: id } = token;
      const paused = cooldownsOfSource(id);
      // Sent before the pause: an answer that was already on its way proves nothing.
      if (paused.some((c) => token.startedAt <= c.since)) return;
      const host = hostOfSource(id);
      // The paused host may be its API instead of its site.
      if (!token.thirdParty) {
        noteWorked(host);
        for (const c of paused) endCooldown(c.host);
      }
      observe({ id, status: 'online', latencyMs: Math.max(1, Math.round(latencyMs)), checkedAt: now(), host, source: 'passive' });
    },

    /** A real request failed. Returns what kind of failure it was. */
    failed(token: RequestToken, err: unknown): ClassifiedError {
      const found = classifyError(err);
      const { sourceId: id, startedAt, thirdParty } = token;
      const host = hostOfSource(id);
      const message = stripCooldownPrefix(err);
      if (found.kind === 'network' && unanswered()) return found;
      if (found.kind !== 'network' && found.kind !== 'other' && found.kind !== 'cooldown') netFailures = [];

      if (found.cooldown) {
        const c = found.cooldown;
        const last = ended.get(c.host);
        if (last && startedAt <= last.at && c.until <= last.until) return found;
        if (!thirdParty) addAlias(host, c.host);
        startCooldown({ host: c.host, until: c.until, reason: c.reason, strikes: cooldownForHost(c.host)?.strikes ?? 1, message });
        return found;
      }
      if (found.kind === 'other' || found.kind === 'answered' || cooldownForSource(id)) return found;
      if (thirdParty && found.kind !== 'network') return found;
      const seen = observations.get(id);
      // Something newer already worked.
      if (seen?.status === 'online' && seen.checkedAt > startedAt) return found;
      if (found.kind === 'network') {
        if (!thirdParty) networkFailure(host, [id], message);
        return found;
      }
      if (found.reason === 'challenge') noteChallenge(id, 1);
      observe({ id, status: 'degraded', latencyMs: 0, httpStatus: found.httpStatus, message, checkedAt: now(), cooldownReason: found.reason, host, source: 'passive' });
      return found;
    },

    /** `kaniyomi:host-health`: the core speaks for a whole host. */
    applyEvent(event: HostHealthEvent | undefined | null): void {
      const host = normalizeHost(event?.host);
      if (!event || !host) return;
      if (event.cleared) endCooldown(host);
      if (event.cooldown) {
        startCooldown({ ...event.cooldown, host });
        return;
      }
      const { status } = event;
      if (!status || status === 'unknown' || status === 'cooldown' || cooldownForHost(host)) return;
      const ids = [...sources].filter(([, s]) => s.host === host).map(([id]) => id);
      const message = event.message && stripCooldownPrefix(event.message);
      if (status === 'offline') {
        if (unanswered()) return;
        networkFailure(host, ids, message);
        return;
      }
      netFailures = [];
      const checkedAt = Math.min(event.checkedAt ?? now(), now());
      for (const id of ids) {
        if ((observations.get(id)?.checkedAt ?? 0) > checkedAt || cooldownForSource(id)) continue;
        observe({ id, status, latencyMs: event.latencyMs ?? 0, httpStatus: event.httpStatus, message, checkedAt, host, source: 'passive' });
      }
    },

    /** The core's full list, asked for at `requestedAt`. What was learned since then is kept. */
    replaceCooldowns(list: readonly HostCooldown[], requestedAt: number): void {
      const listed = new Map(list.map((c) => [normalizeHost(c.host), c]));
      for (const [host, c] of cooldowns) if (!listed.has(host) && c.since <= requestedAt) endCooldown(host);
      for (const [host, c] of listed) {
        if ((ended.get(host)?.at ?? 0) > requestedAt || (cooldownForHost(host)?.since ?? 0) > requestedAt) continue;
        startCooldown({ ...c, host });
      }
    },

    /** Merges a probe by source. False when the device turned out to be offline: nothing changes then. */
    mergeProbe(list: readonly ExtensionHealth[]): boolean {
      if (isOffline()) return false;
      const hostFor = (h: ExtensionHealth) => normalizeHost(h.host) || hostOfSource(h.id);
      const probed = list.filter((h) => h.status !== 'unknown' && h.status !== 'cooldown');
      const answered = probed.some((h) => h.status !== 'offline');
      if (!answered && new Set(probed.map(hostFor)).size > 1) return false;
      if (answered) netFailures = [];
      for (const h of list) {
        const host = hostFor(h);
        const message = h.message && stripCooldownPrefix(h.message);
        if (h.status === 'cooldown') {
          const until = h.cooldownUntil ?? 0;
          if (!(until > now())) continue;
          // Some sources are probed at their API instead of their site.
          addAlias(hostOfSource(h.id), host);
          if (cooldownForHost(host)?.until === until) {
            // Already known, but maybe not as a pause of this source.
            observations.delete(h.id);
            refresh();
          } else startCooldown({ host, until, reason: h.cooldownReason ?? 'blocked', strikes: 1, httpStatus: h.httpStatus, message });
        } else if (h.status !== 'unknown' && !cooldownForSource(h.id) && (observations.get(h.id)?.checkedAt ?? 0) <= h.checkedAt) {
          observe({ ...h, message, host, source: h.source ?? 'probe' });
        }
      }
      return true;
    },

    /** Which hosts of `ids` a check should contact. */
    probePlan(ids: readonly string[]): ProbePlan {
      const plan: ProbePlan = { due: [], paused: [], fresh: [] };
      const seenAt = new Map<string, number>();
      const paused = new Set<string>();
      for (const id of ids) {
        const host = hostOfSource(id);
        seenAt.set(host, Math.max(seenAt.get(host) ?? 0, observations.get(id)?.checkedAt ?? 0));
        if (cooldownForSource(id)) paused.add(host);
      }
      for (const [host, at] of seenAt) plan[paused.has(host) ? 'paused' : now() - at < PROBE_FRESH_MS ? 'fresh' : 'due'].push(host);
      return plan;
    },

    /** Throws like the core would, without asking it. For queued work that should stop by itself. */
    assertNotPaused(id: string): void {
      const c = cooldownForSource(id);
      if (c) throw new Error(`[cooldown host=${c.host} until=${c.until} reason=${c.reason}] ${sources.get(id)?.name ?? 'La fuente'} está en pausa (${formatPause(c.until, now())}) para protegerla.`);
    },

    /** Its site asks for a browser check from the first request, as far as it is known. It is asked last. */
    isProtected,
    /** «Limpiar enfriamiento»: every source starts again like the others. */
    forgetProtected(): void {
      protectedUntil.clear();
      saveProtected();
      refresh();
    },

    nameOf: (id: string) => sources.get(id)?.name,
    hostOfSource,
    cooldownForHost,
    cooldownForSource,
    activeCooldowns,
    health,
    refresh,
    /** Stable between changes, for `useSyncExternalStore`. */
    getSnapshot: () => snapshot,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export type SourceHealth = ReturnType<typeof createSourceHealth>;

const PROTECTED_KEY = 'kaniyomi:sources.protected';

/** Of this device: another one reaches the sites from another address. */
function loadProtected(): Record<string, number> {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(PROTECTED_KEY) ?? '{}');
    return Object.fromEntries(Object.entries(saved ?? {}).filter(([, until]) => typeof until === 'number'));
  } catch {
    return {};
  }
}

export const sourceHealth = createSourceHealth({
  memory: { load: loadProtected, save: (list) => void writeRaw(PROTECTED_KEY, Object.keys(list).length ? JSON.stringify(list) : null) },
});

/* ───────────────────────── one request at a time per host ───────────────────────── */

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 300–900 ms by default: an even rhythm looks like a bot. */
export const jitter = (min = 300, max = 900) => min + Math.random() * (max - min);

interface Lane {
  running: boolean;
  /** The current request has been going on for too long: nobody waits for it any more. */
  stuck: boolean;
  endedAt: number;
  queue: Array<{ start: () => Promise<void>; reject: (err: Error) => void }>;
  idle: Array<() => void>;
}

export interface GateOptions {
  /** The caller gives up after this long, but the host stays busy until the request really ends. */
  timeoutMs?: number;
  /** Runs right before the request. Throw to drop it without sending anything. */
  guard?: () => void;
}

export function createHostGate({ gap = jitter, stuckMs = 120_000 }: { gap?: () => number; stuckMs?: number } = {}) {
  const lanes = new Map<string, Lane>();

  const settle = (lane: Lane) => {
    lane.idle.splice(0).forEach((resolve) => resolve());
  };

  const pump = (lane: Lane) => {
    if (lane.running) return;
    const next = lane.queue.shift();
    if (next) {
      lane.running = true;
      void next.start();
    } else settle(lane);
  };

  const busy = () => new Error('La fuente sigue ocupada con una petición que no responde. Inténtalo más tarde.');

  return {
    /** Runs `job` when nothing else is being asked to `host`, a random moment after the last request. */
    run<T>(host: string, job: () => Promise<T>, { timeoutMs, guard }: GateOptions = {}): Promise<T> {
      let lane = lanes.get(host);
      if (!lane) lanes.set(host, (lane = { running: false, stuck: false, endedAt: 0, queue: [], idle: [] }));
      const l = lane;
      if (l.stuck) return Promise.reject(busy());
      return new Promise<T>((resolve, reject) => {
        const start = async () => {
          try {
            guard?.();
            const pause = gap();
            // Never longer than the pause: a clock set back must not leave the source waiting for hours.
            const wait = l.endedAt ? Math.min(pause, l.endedAt + pause - Date.now()) : 0;
            if (wait > 0) {
              await sleep(wait);
              guard?.();
            }
          } catch (err) {
            reject(err);
            l.running = false;
            pump(l);
            return;
          }
          const soft = timeoutMs ? setTimeout(() => reject(new Error('La fuente tardó demasiado en responder')), timeoutMs) : undefined;
          const hard = setTimeout(() => {
            l.stuck = true;
            log.error('network', 'host.stuck', `${host} no responde y bloquea su cola`, { 'url.host': host, duration_ms: stuckMs, count: l.queue.length });
            l.queue.splice(0).forEach((q) => q.reject(busy()));
            settle(l);
          }, stuckMs);
          try {
            resolve(await job());
          } catch (err) {
            reject(err);
          } finally {
            clearTimeout(soft);
            clearTimeout(hard);
            l.endedAt = Date.now();
            l.running = false;
            l.stuck = false;
            pump(l);
          }
        };
        l.queue.push({ start, reject });
        pump(l);
      });
    },

    /** Resolves when nothing is in flight or queued for `host` (or it is stuck). */
    whenIdle(host: string): Promise<void> {
      const lane = lanes.get(host);
      return !lane?.running || lane.stuck ? Promise.resolve() : new Promise((resolve) => lane.idle.push(resolve));
    },
  };
}

/** Shared by library updates, global search and downloads, so together they never exceed one per host. */
export const hostGate = createHostGate();
