/**
 * Small HTTP + parsing helpers shared by every extractor.
 *
 * EN: Extractors are plain functions (not `KaniyomiBaseSource` subclasses), so
 *     they cannot use the protected `fetchText()` of the SDK. These helpers give
 *     them the same behaviour: browser User-Agent, timeout, redirect following.
 * ES: Los extractores son funciones sueltas, así que no pueden usar los métodos
 *     protegidos del SDK. Estas utilidades replican ese comportamiento.
 */
import { DEFAULT_USER_AGENT } from '../../packages/extension-sdk/base';

export { DEFAULT_USER_AGENT };

export interface FetchResult {
  /** Final URL after redirects (useful: VOE / Mixdrop redirect to mirror domains). */
  url: string;
  status: number;
  headers: Headers;
  text: string;
}

/** GET (or POST) a URL as a desktop browser would and return the body as text. */
export async function httpGet(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 15000,
  init: { method?: 'GET' | 'POST'; body?: string } = {},
): Promise<FetchResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: init.method ?? 'GET',
      body: init.body,
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': DEFAULT_USER_AGENT,
        Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'Accept-Language': 'es-ES,es;q=0.9,en;q=0.8',
        ...headers,
      },
    });
    const text = await res.text();
    // Policy: we never try to solve Cloudflare / CAPTCHA challenges. Report them clearly.
    if (/<title>(?:Just a moment|Attention Required)/i.test(text)) {
      throw new Error(`Cloudflare challenge on ${url} (not bypassed by design)`);
    }
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return { url: res.url || url, status: res.status, headers: res.headers, text };
  } finally {
    clearTimeout(timer);
  }
}

/** `https://host.tld/path` → `https://host.tld` */
export function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

/** Standard headers for playing a video that was embedded on `embedUrl`. */
export function playbackHeaders(embedUrl: string, extra: Record<string, string> = {}): Record<string, string> {
  const origin = originOf(embedUrl);
  return {
    'User-Agent': DEFAULT_USER_AGENT,
    Referer: `${origin}/`,
    ...extra,
  };
}

/** Builds a quality label: ("SUB", "VOE", "720p") → "SUB · VOE · 720p". */
export function label(...parts: Array<string | undefined | null>): string {
  return parts.filter((p) => p && String(p).trim()).join(' · ');
}

/** Replaces the host of a URL, keeping path + query. Used for mirror fallbacks. */
export function withHost(url: string, host: string): string {
  const u = new URL(url);
  u.host = host;
  return u.toString();
}

/** Protocol-relative (`//cdn/x.mp4`) and relative URLs → absolute. */
export function absolutize(raw: string, base: string): string {
  if (raw.startsWith('//')) return `https:${raw}`;
  try {
    return new URL(raw, base).toString();
  } catch {
    return raw;
  }
}

/**
 * Probes a media URL with a tiny ranged GET and reports what came back.
 * EN: Used by the live tests to prove a URL is really playable.
 * ES: Lo usan las pruebas en vivo para demostrar que la URL reproduce.
 */
export async function probeMedia(
  url: string,
  headers: Record<string, string> = {},
  timeoutMs = 20000,
): Promise<{ ok: boolean; status: number; contentType: string; kind: 'hls' | 'mp4' | 'unknown'; finalUrl: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'User-Agent': DEFAULT_USER_AGENT, Range: 'bytes=0-2047', ...headers },
    });
    const contentType = res.headers.get('content-type') ?? '';
    const buf = new Uint8Array(await res.arrayBuffer()).slice(0, 2048);
    const head = new TextDecoder('latin1').decode(buf);
    let kind: 'hls' | 'mp4' | 'unknown' = 'unknown';
    if (head.trimStart().startsWith('#EXTM3U')) kind = 'hls';
    // MP4 files start with a box whose type is "ftyp" at byte offset 4.
    else if (head.slice(4, 8) === 'ftyp' || /video\/mp4|octet-stream/.test(contentType)) kind = 'mp4';
    const ok = (res.status === 200 || res.status === 206) && kind !== 'unknown';
    return { ok, status: res.status, contentType, kind, finalUrl: res.url || url };
  } catch (err) {
    return { ok: false, status: 0, contentType: String(err), kind: 'unknown', finalUrl: url };
  } finally {
    clearTimeout(timer);
  }
}
