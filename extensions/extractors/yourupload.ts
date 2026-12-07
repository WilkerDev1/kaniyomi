/**
 * YourUpload extractor.
 *
 * EN: The embed page configures JW Player with `file: 'https://vidcache.net:8161/…/video.mp4'`.
 *     That URL is a load balancer: it answers 302 → a random node such as
 *     `https://s171.vidcache.net:8166/play/…/video.mp4`. Some nodes currently
 *     serve an EXPIRED TLS certificate, which makes the player fail at random.
 *     So we follow the redirect ourselves, probe the node with a 1-byte range
 *     request and retry, with a pause, until we get a healthy node (max 6 tries).
 *     A 403 / 429 ends it at once: that is the CDN saying no, not a bad node. The CDN
 *     only serves the file with `Referer: https://www.yourupload.com/`.
 *
 * ES: `vidcache.net:8161` redirige a un nodo aleatorio y algunos tienen el
 *     certificado TLS vencido. Seguimos la redirección a mano y nos quedamos
 *     con un nodo sano. El CDN exige `Referer: https://www.yourupload.com/`.
 */
import { delay } from '../../packages/extension-sdk/base';
import type { VideoSource } from '../../shared/types';
import type { ExtractorOptions, VideoExtractor } from './types';
import { DEFAULT_USER_AGENT, httpGet, label } from './utils';

const CDN_HEADERS = { 'User-Agent': DEFAULT_USER_AGENT, Referer: 'https://www.yourupload.com/' };

/** Follows the vidcache load balancer until a node answers with valid TLS + 200/206. */
async function pickHealthyNode(fileUrl: string, attempts = 6): Promise<string | null> {
  const refused = (res: Response) => res.status === 403 || res.status === 429 || res.headers.has('x-kaniyomi-cooldown');
  for (let i = 0; i < attempts; i++) {
    if (i > 0) await delay(500);
    try {
      const lb = await fetch(fileUrl, { redirect: 'manual', headers: CDN_HEADERS });
      await lb.body?.cancel();
      if (refused(lb)) return null;
      const node = lb.headers.get('location');
      if (!node) return lb.ok ? fileUrl : null; // no redirect: the URL itself serves the file
      const probe = await fetch(node, { headers: { ...CDN_HEADERS, Range: 'bytes=0-1' } });
      await probe.body?.cancel();
      if (probe.status === 200 || probe.status === 206) return node;
      if (refused(probe)) return null;
    } catch (err) {
      if ((err as { cooldown?: unknown }).cooldown) throw err; // Kaniyomi paused the CDN
      // CERT_HAS_EXPIRED / connection reset on that node → ask the balancer again
    }
  }
  return null;
}

export const yourUploadExtractor: VideoExtractor = {
  name: 'YourUpload',
  matches: (url) => /yourupload\.com\/(?:embed|watch)\//i.test(url),

  async extract(url: string, options: ExtractorOptions = {}): Promise<VideoSource[]> {
    const page = await httpGet(url, { Referer: options.referer ?? 'https://www.yourupload.com/' }, options.timeoutMs);
    // Prefer the JW Player config; fall back to the og:video meta tag.
    const file =
      /file:\s*'([^']+\.mp4[^']*)'/.exec(page.text)?.[1] ??
      /property="og:video"\s+content="([^"]+)"/.exec(page.text)?.[1];
    if (!file) throw new Error('YourUpload: video file not found');

    const node = await pickHealthyNode(file);
    if (!node) throw new Error('YourUpload: no CDN node with a valid certificate answered');
    return [
      {
        url: node,
        quality: label(options.prefix, 'YourUpload', 'MP4'),
        server: 'YourUpload',
        isHls: false,
        headers: CDN_HEADERS,
      },
    ];
  },
};
