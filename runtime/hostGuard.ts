/**
 * Regulates the requests extensions make from the desktop host: per-host limits and a per-host
 * circuit breaker. Same rules as `src-tauri/src/host_guard.rs`, for traffic Rust does not see. Android
 * does not use it: there extensions go through the Rust `/fetch` proxy.
 *
 * A site that asks to slow down, shows an anti-bot challenge or bans the address enters a *cooldown*,
 * and requests to it throw `HostCooldownError` without leaving the machine. Challenges are only
 * detected, never solved. After the cooldown one request goes first as a trial, and the host is asked
 * more slowly until it has answered well for a while.
 *
 * Rust owns the list: it sends every change through `sync()`, and hears about what is found here
 * through `onCooldown` / `onCleared`.
 */
import { parseRetryAfter } from '../packages/trackers/http';
import type { CooldownReason, HostCooldown } from '../shared/types';

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const MIN_COOLDOWN = 5 * SECOND;
const MAX_COOLDOWN = 6 * HOUR;
/** How long after its cooldown a host that was not tried again keeps its strikes, and its slower pace. */
const STRIKE_MEMORY = 6 * HOUR;
/** For a 429 without `Retry-After`, and for repeated plain 403 / 503. */
const BACKOFF = [MINUTE, 2 * MINUTE, 5 * MINUTE, 15 * MINUTE, 30 * MINUTE];
/** First pause and longest one: each block in a row doubles it. */
const CHALLENGE = [10 * MINUTE, 2 * HOUR] as const;
const BLOCKED = [30 * MINUTE, 6 * HOUR] as const;
const SOFT_STRIKES = 3;
const SOFT_WINDOW = MINUTE;

const MAX_CONCURRENT = 3;
const REQUESTS = { max: 4, span: SECOND };
/** MangaDex allows 40 calls a minute to `/at-home/server`. */
const AT_HOME = { max: 30, span: MINUTE };
/** Time between two requests to a host that warned, by how many times it did. See `SLOW_GAPS` in `host_guard.rs`. */
const SLOW_GAPS = [500, 1000, 2000, 4000];
/** Good answers in a row to go one step faster. */
const RECOVER_AFTER = 20;

const BODY_PREFIX = 4 * 1024;
const BODY_TIMEOUT = 5 * SECOND;
const EDGE_CHALLENGE = '/edge/challenge';
const MAX_REDIRECTS = 10;
/** Cloudflare: address banned (1006, 1007, 1008, 1106) or stopped by a firewall rule (1020). */
const BAN_CODE = /\berror(?:[\s_:"'-]|code)*(?:1006|1007|1008|1106|1020)\b/i;
const CHALLENGE_PAGE = /<title>\s*(?:just a moment|attention required)|cf-chl-|_cf_chl_opt|\/cdn-cgi\/challenge-platform\//i;
const MEDIA_PATH = /\.(?:m3u8?|mp4|m4v|m4s|m4a|ts|webm|mkv|aac|vtt|srt|ass|key)$/i;

/** For the test that compares them with the other runtimes. Images are not told apart here: extensions ask for pages. */
export const LIMITS = {
  minCooldown: MIN_COOLDOWN,
  maxCooldown: MAX_COOLDOWN,
  strikeMemory: STRIKE_MEMORY,
  backoff: BACKOFF,
  challenge: CHALLENGE,
  blocked: BLOCKED,
  softStrikes: SOFT_STRIKES,
  softWindow: SOFT_WINDOW,
  bodyPrefix: BODY_PREFIX,
  documentsAtOnce: MAX_CONCURRENT,
  requests: REQUESTS,
  atHome: AT_HOME,
  slowGaps: SLOW_GAPS,
  recoverAfter: RECOVER_AFTER,
};

const describe: Record<CooldownReason, (host: string) => string> = {
  rate_limited: (host) => `${host} pidió ir más despacio. Kaniyomi hace una pausa antes de volver a intentarlo.`,
  challenge: (host) => `${host} pide una verificación anti-bot, que Kaniyomi no intenta saltarse. Prueba de nuevo más tarde.`,
  blocked: (host) => `${host} bloqueó temporalmente esta conexión. Prueba de nuevo más tarde.`,
};

/** Its message has the `[cooldown host=… until=… reason=…]` mark the interface reads. */
export class HostCooldownError extends Error {
  readonly status?: number;

  constructor(readonly cooldown: HostCooldown) {
    const { host, until, reason, message } = cooldown;
    super(`[cooldown host=${host} until=${until} reason=${reason}] ${message ?? describe[reason](host)}`);
    this.name = 'HostCooldownError';
    this.status = cooldown.httpStatus;
  }
}

// ───────────────────────────────────────────────────────────────────────────── hosts

/** Lowercase host without `www.`, plus any non-default port. `*.mangadex.org` is one host. */
export function normalizeHost(url: URL): string {
  const host = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^www\./, '');
  if (host === 'mangadex.org' || host.endsWith('.mangadex.org')) return 'mangadex.org';
  return url.port ? `${host}:${url.port}` : host;
}

function isLocalIpv4(a: number, b: number): boolean {
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 172 && b >= 16 && b < 32) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b < 128) // carrier-grade NAT: Tailscale and similar
  );
}

/** Loopback, private networks and names that only resolve inside one. */
export function isLocal(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host.startsWith('[')) {
    const mapped = /^\[::ffff:([\da-f]+):[\da-f]+\]$/.exec(host);
    if (mapped) {
      const high = parseInt(mapped[1], 16);
      return isLocalIpv4(high >> 8, high & 0xff);
    }
    return /^\[(?:::1?\]|f[cd][\da-f]{2}:|fe[89ab][\da-f]:)/.test(host);
  }
  const ipv4 = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (ipv4) return isLocalIpv4(Number(ipv4[1]), Number(ipv4[2]));
  return !host.includes('.') || /\.(?:localhost|local|lan|home\.arpa|internal)$/.test(host);
}

// ───────────────────────────────────────────────────────────────────────────── classification

type Verdict =
  /** The host is answering us. */
  | { kind: 'open' }
  /** Says nothing about limits. */
  | { kind: 'neutral' }
  /** Could be about this one page: it takes several to pause the host. */
  | { kind: 'suspicious'; reason: CooldownReason }
  | { kind: 'block'; reason: CooldownReason; wait?: number };

/** The pause a response asks for, between 5 s and 6 h. */
export function retryAfterMs(headers: Headers, now: number): number | undefined {
  const waits: number[] = [];
  const standard = parseRetryAfter(headers.get('retry-after'), now);
  if (standard !== undefined) waits.push(standard);
  // MangaDex: the UNIX second when the limit resets.
  const reset = headers.get('x-ratelimit-retry-after')?.trim();
  if (reset && /^\d+$/.test(reset)) waits.push(Number(reset) * SECOND - now);
  return waits.length ? clamp(Math.max(...waits), MIN_COOLDOWN, MAX_COOLDOWN) : undefined;
}

export function classify(url: URL, media: boolean, status: number, headers: Headers, body: string, now: number): Verdict {
  const has = (name: string, text: string) => Boolean(headers.get(name)?.toLowerCase().includes(text));
  const block = (reason: CooldownReason): Verdict => ({ kind: 'block', reason, wait: retryAfterMs(headers, now) });
  if (url.pathname.includes(EDGE_CHALLENGE) || (status >= 300 && status < 400 && has('location', EDGE_CHALLENGE))) {
    return { kind: 'block', reason: 'challenge' };
  }
  if (status === 429) return block('rate_limited');
  if (status === 403 && BAN_CODE.test(body.replace(/<[^>]*>/g, ' '))) return block('blocked');
  if (has('cf-mitigated', 'challenge')) return block('challenge');
  if (status === 403 || status === 503) {
    // `Server: cloudflare` is not enough: it also signs the errors of the sites behind it, such as a chapter
    // that needs an account or a maintenance page.
    const type = headers.get('content-type') ?? '';
    if (!/json|^(?:image|video|audio)\//i.test(type) && CHALLENGE_PAGE.test(body)) return block('challenge');
    if (status === 503 && headers.has('retry-after')) return block('rate_limited');
    if (media) return { kind: 'neutral' };
    return { kind: 'suspicious', reason: status === 403 ? 'blocked' : 'rate_limited' };
  }
  return { kind: status >= 500 ? 'neutral' : 'open' };
}

const BODY_HEADERS = ['content-encoding', 'content-language', 'content-length', 'content-location', 'content-type'];
/** Only for the site they were written for. */
const PRIVATE_HEADERS = ['authorization', 'proxy-authorization', 'cookie', 'host'];

const failedFetch = (reason: string) => new TypeError('fetch failed', { cause: new Error(reason) });

/** Where an answer leads, unless it has to be judged itself: `classify` knows redirects to an anti-bot page. */
function redirectTarget(res: Response, from: URL): URL | undefined {
  let location = res.headers.get('location');
  if (![301, 302, 303, 307, 308].includes(res.status) || location === null) return undefined;
  if (/challenge/i.test(res.headers.get('cf-mitigated') ?? '')) return undefined;
  if (/^[\0-\xff]*[\x80-\xff][\0-\xff]*$/.test(location)) {
    // Headers are read as Latin-1, but sites that do not escape their addresses send UTF-8.
    try {
      location = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(location, (char) => char.charCodeAt(0)));
    } catch {
      /* it was Latin-1 */
    }
  }
  const target = URL.canParse(location, from) ? new URL(location, from) : undefined;
  if (!target) throw failedFetch(`invalid redirect: ${location}`);
  return target.pathname.includes(EDGE_CHALLENGE) ? undefined : target;
}

/** Beginning of an error page, leaving `res` unread. A body that stalls or breaks is not a problem. */
async function bodyPrefix(res: Response): Promise<string> {
  const reader = res.clone().body?.getReader();
  if (!reader) return '';
  const timer = setTimeout(() => void reader.cancel().catch(() => {}), BODY_TIMEOUT);
  const decoder = new TextDecoder();
  let text = '';
  try {
    while (text.length < BODY_PREFIX) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    /* what was read is enough */
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => {});
  }
  return text.slice(0, BODY_PREFIX);
}

const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

// ───────────────────────────────────────────────────────────────────────────── guard

interface Breaker {
  until: number;
  setAt: number;
  /** Requests sent before it are late. */
  sequence: number;
  reason: CooldownReason;
  strikes: number;
  httpStatus?: number;
  /** A trial request is on its way. */
  trial: boolean;
}

interface Host {
  running: number;
  starts: number[];
  atHome: number[];
  suspicious: number[];
  breaker?: Breaker;
  /** How much slower than usual it is asked, from 0 to `SLOW_GAPS.length`. */
  slow: number;
  /** Good answers since `slow` changed. */
  answered: number;
  /** When `slow` is forgotten. */
  slowUntil: number;
  lastStart: number;
  /** It has answered well since this process started, so a challenge is about how it was asked. */
  worked: boolean;
}

interface Permit {
  sequence: number;
  release(): void;
}

export interface HostGuardOptions {
  /** A cooldown started or got longer because of a response seen here. */
  onCooldown?(cooldown: HostCooldown): void;
  /** A host answered after its cooldown. */
  onCleared?(host: string): void;
  now?(): number;
  sleep?(ms: number, signal?: AbortSignal): Promise<void>;
}

export class HostGuard {
  private readonly hosts = new Map<string, Host>();
  private ownHosts = new Set<string>();
  private readonly waiting = new Set<() => void>();
  private sequence = 0;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;

  constructor(private readonly options: HostGuardOptions = {}) {
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? abortableSleep;
  }

  /** Replaces what is known with Rust's list, which also has hosts waiting for a trial. */
  sync(cooldowns: readonly HostCooldown[], ownHosts: readonly string[]): void {
    this.ownHosts = new Set(ownHosts);
    const listed = new Map(cooldowns.map((cooldown) => [cooldown.host, cooldown]));
    for (const [key, host] of this.hosts) if (!listed.has(key)) host.breaker = undefined;
    for (const [key, { until, reason, strikes, httpStatus }] of listed) {
      const host = this.host(key);
      const current = host.breaker;
      if (current && current.reason === reason && current.strikes === strikes) {
        current.until = until;
      } else {
        host.breaker = { until, reason, strikes, httpStatus, setAt: this.now(), sequence: ++this.sequence, trial: false };
        if (reason === 'rate_limited') this.slowDown(host, strikes, until);
      }
    }
    this.changed();
  }

  /** Cooldowns in force. */
  cooldowns(): HostCooldown[] {
    return [...this.hosts.keys()].map((key) => this.active(key)).filter((cooldown) => cooldown !== undefined);
  }

  /** How much slower than usual a host is asked: 0 is the normal pace. */
  slowness(key: string): number {
    this.refresh(this.host(key));
    return this.host(key).slow;
  }

  /**
   * `fetch` that respects the limits. Rejects with `HostCooldownError` when a host is, or ends up, paused.
   * It follows redirects itself, so that none leads to a paused host or to an anti-bot page.
   */
  wrap(nativeFetch: typeof fetch): typeof fetch {
    const guarded = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request = input instanceof Request ? input : undefined;
      const asked = parseUrl(request?.url ?? String(input));
      if (!asked || !/^https?:$/.test(asked.protocol)) return nativeFetch(input, init);

      const signal = init?.signal ?? request?.signal;
      const headers = new Headers(init?.headers ?? request?.headers);
      const media = MEDIA_PATH.test(asked.pathname) || headers.has('range');
      const follow = (init?.redirect ?? request?.redirect ?? 'follow') === 'follow';
      let method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
      let body = init?.body ?? undefined;
      // A redirect may ask for the same body again.
      let copy = follow && !body && request?.body ? request.clone() : undefined;

      let url = asked;
      let key = this.keyOf(url);
      let permit = key ? await this.enter(key, url, media, signal) : undefined;
      try {
        let res = await nativeFetch(input, follow ? { ...init, redirect: 'manual' } : init);
        for (let redirects = 0; ; ) {
          const target: URL | undefined = follow ? redirectTarget(res, url) : undefined;
          if (!target) {
            const cooldown = key && permit && (await this.observe(key, permit, parseUrl(res.url) ?? url, media, res));
            if (cooldown) {
              void res.body?.cancel().catch(() => {});
              throw new HostCooldownError(cooldown);
            }
            return redirects ? Object.defineProperty(res, 'redirected', { value: true }) : res;
          }

          void res.body?.cancel().catch(() => {});
          if (++redirects > MAX_REDIRECTS) throw failedFetch('redirect count exceeded');
          if (!/^https?:$/.test(target.protocol)) throw failedFetch('URL scheme must be a HTTP(S) scheme');
          const { status } = res;
          if (status === 303 ? !/^(?:GET|HEAD)$/.test(method) : status < 303 && method === 'POST') {
            method = 'GET';
            body = copy = undefined;
            for (const name of BODY_HEADERS) headers.delete(name);
          } else if (copy) {
            body = await copy.arrayBuffer();
            copy = undefined;
          } else if (body && typeof body === 'object' && (body instanceof ReadableStream || Symbol.asyncIterator in body)) {
            throw failedFetch('a streamed body cannot be sent again');
          }
          if (target.origin !== url.origin) for (const name of PRIVATE_HEADERS) headers.delete(name);

          const nextKey = this.keyOf(target);
          if (nextKey === key) {
            // Same host, same request: only its last answer counts.
            if (key) this.failIfPaused(key);
          } else {
            if (key && permit) this.record(key, permit.sequence, media, { kind: 'open' }, status);
            permit?.release();
            permit = undefined;
            key = nextKey;
            if (key) permit = await this.enter(key, target, media, signal);
          }
          url = target;
          res = await nativeFetch(url.href, { ...init, method, headers, body, signal, redirect: 'manual' });
        }
      } finally {
        // With the headers, not the body: extensions often leave that unread.
        permit?.release();
      }
    };
    return Object.assign(guarded, nativeFetch);
  }

  /** `undefined` for hosts that are never limited. */
  private keyOf(url: URL): string | undefined {
    if (isLocal(url)) return undefined;
    const key = normalizeHost(url);
    return this.ownHosts.has(key) ? undefined : key;
  }

  private host(key: string): Host {
    let host = this.hosts.get(key);
    if (!host) this.hosts.set(key, (host = { running: 0, starts: [], atHome: [], suspicious: [], slow: 0, answered: 0, slowUntil: 0, lastStart: 0, worked: false }));
    return host;
  }

  /** Forgets old strikes, and keeps up with changes of the clock. */
  private refresh(host: Host): void {
    const now = this.now();
    const { breaker } = host;
    if (breaker && breaker.setAt > now) {
      // The clock was moved back: keep the pause at its intended length.
      breaker.until = now + clamp(breaker.until - breaker.setAt, 0, MAX_COOLDOWN);
      breaker.setAt = now;
    }
    if (breaker && now - breaker.until >= STRIKE_MEMORY) host.breaker = undefined;
    if (now >= host.slowUntil) host.slow = 0;
  }

  /** At least `level` steps slower. The memory of it starts to count at `from`. */
  private slowDown(host: Host, level: number, from: number): void {
    host.slow = clamp(level, host.slow, SLOW_GAPS.length);
    host.answered = 0;
    host.slowUntil = from + STRIKE_MEMORY;
  }

  private active(key: string): HostCooldown | undefined {
    const host = this.hosts.get(key);
    if (host) this.refresh(host);
    const breaker = host?.breaker;
    if (!breaker || breaker.until <= this.now()) return undefined;
    const { until, reason, strikes, httpStatus } = breaker;
    return { host: key, until, reason, strikes, httpStatus, message: describe[reason](key) };
  }

  private failIfPaused(key: string): void {
    const cooldown = this.active(key);
    if (cooldown) throw new HostCooldownError(cooldown);
  }

  // ─────────────────────────────────────────────────────────────────────────── admission

  private async enter(key: string, url: URL, media: boolean, signal?: AbortSignal | null): Promise<Permit> {
    const host = this.host(key);
    signal?.throwIfAborted();
    this.failIfPaused(key);
    // Without a slot: this wait can be long and must not hold back the rest of the API.
    if (key === 'mangadex.org' && url.pathname.startsWith('/at-home/server')) await this.pace(host.atHome, AT_HOME, signal);
    for (;;) {
      this.failIfPaused(key);
      if (host.running < MAX_CONCURRENT && !host.breaker?.trial) break;
      await this.nextChange(signal);
    }
    host.running++;
    const trial = host.breaker;
    if (trial) trial.trial = true;
    const release = () => {
      host.running--;
      if (trial) trial.trial = false;
      this.changed();
    };
    try {
      await this.pace(host.starts, REQUESTS, signal);
      this.failIfPaused(key);
      if (trial) host.lastStart = this.now();
      else if (host.slow && !media) {
        const now = this.now();
        // Never later than the queue can explain: the clock may have been moved back.
        const gap = SLOW_GAPS[host.slow - 1];
        host.lastStart = clamp(host.lastStart + gap, now, now + MAX_CONCURRENT * gap);
        if (host.lastStart > now) await this.sleep(host.lastStart - now, signal ?? undefined);
        this.failIfPaused(key);
      }
    } catch (err) {
      release();
      throw err;
    }
    return { sequence: ++this.sequence, release };
  }

  /** At most `max` starts in any `span`. */
  private async pace(starts: number[], { max, span }: { max: number; span: number }, signal?: AbortSignal | null): Promise<void> {
    const now = this.now();
    // Starts later than that were booked before the clock was moved back.
    if (starts.some((at) => at > now + span * (starts.length + 1))) starts.length = 0;
    const at = starts.length < max ? now : Math.max(now, starts.shift()! + span);
    starts.push(at);
    if (at > now) await this.sleep(at - now, signal ?? undefined);
  }

  private changed(): void {
    const waiting = [...this.waiting];
    this.waiting.clear();
    for (const wake of waiting) wake();
  }

  private nextChange(signal?: AbortSignal | null): Promise<void> {
    return new Promise((resolve, reject) => {
      const wake = () => {
        signal?.removeEventListener('abort', abort);
        resolve();
      };
      const abort = () => {
        this.waiting.delete(wake);
        reject(signal!.reason);
      };
      signal?.addEventListener('abort', abort, { once: true });
      this.waiting.add(wake);
    });
  }

  // ─────────────────────────────────────────────────────────────────────────── results

  private async observe(asked: string, { sequence }: Permit, url: URL, media: boolean, res: Response): Promise<HostCooldown | undefined> {
    const body = res.status === 403 || res.status === 503 ? await bodyPrefix(res) : '';
    const verdict = classify(url, media, res.status, res.headers, body, this.now());
    const answered = this.keyOf(url);
    // The host we asked answered with a redirect; the result belongs to the one after it.
    if (answered !== asked) this.record(asked, sequence, media, { kind: 'open' }, 302);
    return answered ? this.record(answered, sequence, media, verdict, res.status) : undefined;
  }

  private record(key: string, sequence: number, media: boolean, verdict: Verdict, status: number): HostCooldown | undefined {
    if (verdict.kind === 'neutral') return undefined;
    const now = this.now();
    const host = this.host(key);
    this.refresh(host);
    const { breaker } = host;
    // Sent before the current cooldown started, so its result is old news. While one is in force that is
    // always so, even if Rust set it: only a request sent after it ends can tell something new.
    const late = breaker !== undefined && (breaker.sequence > sequence || breaker.until > now);

    if (verdict.kind === 'open') {
      if (late) return undefined;
      host.suspicious = [];
      host.worked = true;
      if (breaker) {
        host.breaker = undefined;
        // Those that waited for this trial do not go out all at once.
        this.slowDown(host, 1, now);
        this.changed();
        this.options.onCleared?.(key);
      } else if (host.slow && !media && ++host.answered >= RECOVER_AFTER) {
        host.slow--;
        host.answered = 0;
      }
      return undefined;
    }
    if (late) {
      // One burst is one strike, but the longest wait it asked for counts.
      const until = now + (verdict.kind === 'block' ? (verdict.wait ?? 0) : 0);
      if (until <= breaker.until + SECOND) return this.active(key);
      breaker.until = until;
      return this.started(key);
    }
    if (verdict.kind === 'suspicious' && !breaker) {
      host.suspicious = host.suspicious.filter((at) => at <= now && now - at < SOFT_WINDOW);
      host.suspicious.push(now);
      if (host.suspicious.length < SOFT_STRIKES) return undefined;
    }

    host.suspicious = [];
    const strikes = (breaker?.strikes ?? 0) + 1;
    const backoff = BACKOFF[Math.min(strikes, BACKOFF.length) - 1];
    const doubling = ([first, cap]: readonly [number, number]) => Math.min(first * 2 ** (strikes - 1), cap);
    const { reason } = verdict;
    let pause = backoff;
    if (verdict.kind === 'block') {
      if (reason === 'rate_limited') pause = verdict.wait ?? backoff;
      else pause = Math.max(verdict.wait ?? 0, doubling(reason === 'challenge' ? CHALLENGE : BLOCKED));
    }
    const until = now + clamp(pause, MIN_COOLDOWN, MAX_COOLDOWN);
    // A site that refuses everyone from the first request does so at any pace.
    if (verdict.kind === 'block' && (reason === 'rate_limited' || host.worked)) this.slowDown(host, host.slow + 1, until);
    host.breaker = {
      until,
      setAt: now,
      sequence: ++this.sequence,
      reason,
      strikes,
      httpStatus: status,
      trial: false,
    };
    return this.started(key);
  }

  private started(key: string): HostCooldown | undefined {
    const cooldown = this.active(key);
    this.changed();
    if (cooldown) this.options.onCooldown?.(cooldown);
    return cooldown;
  }
}

function parseUrl(raw: string): URL | undefined {
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', abort, { once: true });
  });
}
