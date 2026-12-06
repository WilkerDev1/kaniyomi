/**
 * Helpers that route remote images & streams through Kaniyomi's local proxy
 * (running in the Electron main process) so that per-source headers such as
 * Referer / User-Agent / cookies are applied and CORS never gets in the way.
 */

/** UTF-8 safe base64url encoding (no padding). Decodable by Node's `base64` and `base64url`. */
export function utf8ToBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function encodeProxyHeaders(headers?: Record<string, string>): string {
  return encodeURIComponent(utf8ToBase64Url(JSON.stringify(headers || {})));
}

function isLocalOnly(url: string): boolean {
  return url.startsWith('data:') || url.startsWith('blob:');
}

function trimBase(proxyBaseUrl: string): string {
  return proxyBaseUrl.replace(/\/+$/, '');
}

/**
 * Cache generation of proxied image URLs. The proxy answers images with
 * `Cache-Control: public, max-age=604800, immutable`, so the WebView never revalidates an
 * entry: whatever was stored under a URL is replayed for a week. Bump this whenever the proxy
 * may have stored non-image bodies under image URLs.
 *
 * 2 — early builds forwarded upstream HTML (MangaDex "Browser verification" page) as a
 *     cacheable 200, poisoning the WebKit disk cache for every cover requested with the
 *     Referer-only fallback headers (library, history, social).
 */
const IMAGE_CACHE_EPOCH = 2;

export function buildProxyImageUrl(
  proxyBaseUrl: string | undefined | null,
  url: string,
  headers?: Record<string, string>,
): string {
  if (!url) return '';
  if (!proxyBaseUrl || isLocalOnly(url)) return url;
  return `${trimBase(proxyBaseUrl)}/image?url=${encodeURIComponent(url)}&headers=${encodeProxyHeaders(headers)}&v=${IMAGE_CACHE_EPOCH}`;
}

export function buildProxyStreamUrl(
  proxyBaseUrl: string | undefined | null,
  url: string,
  headers?: Record<string, string>,
): string {
  if (!url) return '';
  if (!proxyBaseUrl || isLocalOnly(url)) return url;
  return `${trimBase(proxyBaseUrl)}/stream?url=${encodeURIComponent(url)}&headers=${encodeProxyHeaders(headers)}`;
}

export function looksLikeHls(url: string, isHls?: boolean): boolean {
  return Boolean(isHls) || /\.m3u8(\?|#|$)/i.test(url) || url.includes('.m3u8');
}
