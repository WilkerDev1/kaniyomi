/**
 * Helpers that route remote images & streams through Kaniyomi's local proxy
 * (running in the Rust core) so that per-source headers such as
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
  return url.startsWith('data:') || url.startsWith('blob:') || isOfflineFileUrl(url);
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

/**
 * User-driven half of the generation: «Borrar caché de capítulos» empties the proxy's disk cache,
 * but the WebView would keep replaying its own immutable copies under the old URLs.
 */
const CACHE_GENERATION_KEY = 'kaniyomi:imageCache.generation';
let cacheGeneration = readCacheGeneration();

function readCacheGeneration(): number {
  try {
    const n = Number(localStorage.getItem(CACHE_GENERATION_KEY));
    return Number.isSafeInteger(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

/** Makes every proxied image URL built from now on miss the WebView's HTTP cache. */
export function bumpImageCacheGeneration(): void {
  cacheGeneration = Math.max(cacheGeneration, readCacheGeneration()) + 1;
  try {
    localStorage.setItem(CACHE_GENERATION_KEY, String(cacheGeneration));
  } catch {
    /* storage blocked: the bump still applies to this session */
  }
}

const imageCacheTag = () => (cacheGeneration ? `${IMAGE_CACHE_EPOCH}.${cacheGeneration}` : String(IMAGE_CACHE_EPOCH));

/** URL of a file inside the downloads folder; `localPath` is relative to it (`DownloadTask.localPath`). */
export function offlineFileUrl(proxyBaseUrl: string, localPath: string): string {
  return `${trimBase(proxyBaseUrl)}/offline-file?path=${encodeURIComponent(localPath)}`;
}

/** Already served by the local proxy from disk: proxying it again would only add a hop (or be refused). */
export function isOfflineFileUrl(url: string): boolean {
  return /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/offline-file\?/i.test(url);
}

export function buildProxyImageUrl(
  proxyBaseUrl: string | undefined | null,
  url: string,
  headers?: Record<string, string>,
): string {
  if (!url) return '';
  if (!proxyBaseUrl || isLocalOnly(url)) return url;
  const base = trimBase(proxyBaseUrl);
  if (url.startsWith(`${base}/apk-image?`)) return `${url}&v=${imageCacheTag()}`;
  return `${base}/image?url=${encodeURIComponent(url)}&headers=${encodeProxyHeaders(headers)}&v=${imageCacheTag()}`;
}

/** Android covers retain their original URLs in the library and in backups. */
export function buildApkCoverUrl(
  proxyBaseUrl: string,
  token: string,
  sourceId: string,
  url: string,
  headers?: Record<string, string>,
): string {
  const base = trimBase(proxyBaseUrl);
  if (!/^https?:\/\//i.test(url) || url.startsWith(`${base}/apk-image?`) || isLocalOnly(url)) {
    return buildProxyImageUrl(base, url, headers);
  }
  const query = new URLSearchParams({ token, source: sourceId, kind: 'cover', key: url, v: imageCacheTag() });
  return `${base}/apk-image?${query}&headers=${encodeProxyHeaders(headers)}`;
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
