/**
 * Small fetch helpers shared by the tracker clients.
 * ES: Envoltorio mínimo sobre `fetch` con errores tipados y reintento en 429.
 * EN: Thin `fetch` wrapper with typed errors and 429 back-off.
 */
import type { FetchLike, TrackerAuth, TrackerProviderId } from './types';

export class TrackerError extends Error {
  constructor(
    message: string,
    readonly provider: TrackerProviderId,
    readonly status?: number,
    readonly body?: unknown,
    /** How long the service asked to wait. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
    this.name = 'TrackerError';
  }

  /** True when the token is missing/expired/revoked — the UI should ask to re-login. */
  get isAuthError(): boolean {
    // AniList answers a bad/expired token with HTTP 400 "Invalid token".
    return this.status === 401 || this.status === 403 || /invalid[ _]token|unauthori[sz]ed/i.test(this.message);
  }
}

export function tokenOf(auth: TrackerAuth): string {
  const token = typeof auth === 'string' ? auth : auth.accessToken;
  if (!token) throw new Error('Missing tracker access token');
  return token;
}

export function resolveFetch(custom?: FetchLike): FetchLike {
  if (custom) return custom;
  if (typeof globalThis.fetch !== 'function') {
    throw new Error('No global fetch available; pass `fetch` in TrackerClientOptions');
  }
  return globalThis.fetch.bind(globalThis);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Longest pause worth waiting for inside a request. */
const MAX_RETRY_WAIT = 60_000;

/** `Retry-After` (seconds or an HTTP date) as milliseconds from `now`; `undefined` if missing or invalid. */
export function parseRetryAfter(value: string | null | undefined, now = Date.now()): number | undefined {
  const text = value?.trim() ?? '';
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  // `Date.parse` also accepts things like "-5", so ask for the weekday every HTTP date starts with.
  if (!/^(?:mon|tue|wed|thu|fri|sat|sun)/i.test(text)) return undefined;
  const at = Date.parse(/(?:GMT|UTC)$/i.test(text) ? text : `${text} GMT`);
  return Number.isNaN(at) ? undefined : Math.max(at - now, 0);
}

/**
 * Performs a request, retrying on 429 after its `Retry-After`, and returns parsed JSON.
 * Throws `TrackerError` on non-2xx, also when the pause is longer than a minute: asking
 * sooner would only make it longer.
 */
export async function requestJson<T>(
  provider: TrackerProviderId,
  fetchFn: FetchLike,
  url: string,
  init: RequestInit,
  maxRetries = 1,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchFn(url, init);
    const retryAfter = parseRetryAfter(res.headers.get('retry-after'));
    if (res.status === 429 && attempt < maxRetries && (retryAfter ?? 0) <= MAX_RETRY_WAIT) {
      await res.body?.cancel();
      await sleep(retryAfter || 2000);
      continue;
    }
    const text = await res.text();
    let body: unknown = undefined;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
    }
    if (!res.ok) {
      throw new TrackerError(
        `${provider} HTTP ${res.status}: ${extractMessage(body) ?? res.statusText}`,
        provider,
        res.status,
        body,
        retryAfter,
      );
    }
    return body as T;
  }
}

function extractMessage(body: unknown): string | undefined {
  if (!body) return undefined;
  if (typeof body === 'string') return body.slice(0, 300);
  const b = body as Record<string, any>;
  if (Array.isArray(b.errors) && b.errors[0]?.message) return String(b.errors[0].message);
  if (typeof b.message === 'string') return b.message;
  if (typeof b.error === 'string') return b.hint ? `${b.error} (${b.hint})` : b.error;
  return undefined;
}

/** `YYYY-MM-DD` / `YYYY-MM` / `YYYY` → parts. */
export function parseDateParts(date?: string | null): { year: number | null; month: number | null; day: number | null } | undefined {
  if (!date) return undefined;
  const m = /^(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?/.exec(date);
  if (!m) return undefined;
  return { year: Number(m[1]), month: m[2] ? Number(m[2]) : null, day: m[3] ? Number(m[3]) : null };
}

export function formatDateParts(d?: { year?: number | null; month?: number | null; day?: number | null } | null): string | undefined {
  if (!d?.year) return undefined;
  const pad = (n: number) => String(n).padStart(2, '0');
  let out = String(d.year);
  if (d.month) {
    out += `-${pad(d.month)}`;
    if (d.day) out += `-${pad(d.day)}`;
  }
  return out;
}

export function todayIso(now = new Date()): string {
  return formatDateParts({ year: now.getFullYear(), month: now.getMonth() + 1, day: now.getDate() })!;
}

export const clampScore = (score: number) => Math.min(10, Math.max(0, score));
