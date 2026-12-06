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

/**
 * Performs a request, retrying on 429 (`Retry-After` seconds, capped at 60s),
 * and returns parsed JSON. Throws `TrackerError` on non-2xx.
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
    if (res.status === 429 && attempt < maxRetries) {
      const retryAfter = Number(res.headers.get('retry-after'));
      await sleep(Math.min(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2000, 60_000));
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
