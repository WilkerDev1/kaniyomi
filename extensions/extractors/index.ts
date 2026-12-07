/**
 * Video extractor registry — Kaniyomi's equivalent of Aniyomi's `lib/` folder.
 *
 * EN: Anime extensions collect the embed URLs of an episode (VOE, Streamtape…)
 *     and call `extractVideos()` / `extractAll()`. The registry picks the right
 *     extractor by URL, runs a few at a time and swallows per-server failures
 *     (a dead mirror must never break the whole episode).
 *
 *     Only hosts that work over plain HTTP are included — no CAPTCHA or
 *     Cloudflare-challenge solving. Every extractor below was verified live
 *     (returned URL answered 200/206 with `#EXTM3U` or MP4 bytes).
 *
 *     Hosts deliberately NOT included (2026-12 status):
 *      - Byse / new Filemoon (byse*.com, bysekoze.com): SPA with an encrypted
 *        playback API; not a simple HTTP flow.
 *      - Mega, 1Fichier, Mediafire: downloads, not streams.
 *      - AllAnime "clock" API: now requires a client-side crypto token
 *        (`AA_CRYPTO_MISSING`), so it was not shipped.
 *      - Zilla Networks (AnimeAV1's "HLS" server): the playlist loads, but its
 *        segments sit behind a Cloudflare WAF rule that blocks non-browser
 *        requests and are wrapped in an HTML disguise. Getting past that would
 *        mean imitating a browser to dodge an anti-bot rule, so we skip it.
 *      - DoodStream (dood.*, myvidplay, playmogo…): the embed page loads
 *        Cloudflare Turnstile and, during testing, started answering with a
 *        Cloudflare "Just a moment…" challenge. Not reliable over plain HTTP.
 *
 * ES: Las extensiones reúnen los embeds del episodio y llaman a
 *     `extractVideos()` / `extractAll()`. El registro elige el extractor por URL,
 *     los ejecuta de tres en tres y tolera fallos individuales.
 *
 * Adding a new host / Añadir un host nuevo:
 *   1. Create `extensions/extractors/myhost.ts` exporting a `VideoExtractor`.
 *   2. Add it to `EXTRACTORS` below (before `hlsGenericExtractor`).
 */
import { mapLimit } from '../../packages/extension-sdk/base';
import type { VideoSource } from '../../shared/types';
import { hlsGenericExtractor } from './hls-generic';
import { mixdropExtractor } from './mixdrop';
import { mp4UploadExtractor } from './mp4upload';
import { streamtapeExtractor } from './streamtape';
import { streamWishExtractor, vidHideExtractor } from './streamwish';
import type { ExtractorOptions, VideoExtractor } from './types';
import { voeExtractor } from './voe';
import { yourUploadExtractor } from './yourupload';

export type { ExtractorOptions, VideoExtractor } from './types';
export { hlsSources, parseHlsVariants } from './hls-generic';
export { unpack, unpackAll, isPacked } from './unpacker';
export { probeMedia, httpGet, playbackHeaders, label } from './utils';
export {
  hlsGenericExtractor,
  mixdropExtractor,
  mp4UploadExtractor,
  streamtapeExtractor,
  streamWishExtractor,
  vidHideExtractor,
  voeExtractor,
  yourUploadExtractor,
};

/** Ordered list; the first extractor whose `matches()` returns true wins. */
export const EXTRACTORS: VideoExtractor[] = [
  voeExtractor,
  mp4UploadExtractor,
  yourUploadExtractor,
  streamtapeExtractor,
  mixdropExtractor,
  streamWishExtractor,
  vidHideExtractor,
  hlsGenericExtractor, // keep last: matches any *.m3u8
];

/** Repo-relative file of every extractor, for the Extension Studio code viewer. */
export const EXTRACTOR_FILES: Record<string, string> = {
  VOE: 'extensions/extractors/voe.ts',
  Mp4Upload: 'extensions/extractors/mp4upload.ts',
  YourUpload: 'extensions/extractors/yourupload.ts',
  Streamtape: 'extensions/extractors/streamtape.ts',
  Mixdrop: 'extensions/extractors/mixdrop.ts',
  StreamWish: 'extensions/extractors/streamwish.ts',
  VidHide: 'extensions/extractors/streamwish.ts',
  HLS: 'extensions/extractors/hls-generic.ts',
};

export function findExtractor(url: string): VideoExtractor | undefined {
  return EXTRACTORS.find((e) => e.matches(url));
}

/** True when some extractor can handle the URL (lets sources hide dead servers). */
export function isSupportedEmbed(url: string): boolean {
  return Boolean(findExtractor(url));
}

/**
 * Extracts one embed URL. Never throws: unsupported or broken hosts → `[]`.
 * Set `KANIYOMI_DEBUG_EXTRACTORS=1` to log why a server failed.
 */
export async function extractVideos(url: string, options: ExtractorOptions = {}): Promise<VideoSource[]> {
  const extractor = findExtractor(url);
  if (!extractor) return [];
  try {
    return await extractor.extract(url, options);
  } catch (err) {
    if (typeof process !== 'undefined' && process.env?.KANIYOMI_DEBUG_EXTRACTORS) {
      console.warn(`[extractor:${extractor.name}] ${url} → ${(err as Error).message}`);
    }
    return [];
  }
}

/** Servers asked at once: an episode can list a dozen mirrors. */
const MAX_CONCURRENT = 3;

export interface EmbedRef {
  url: string;
  /** e.g. "SUB", "DUB", "Latino". */
  prefix?: string;
}

/**
 * Runs many embeds, three at a time, and returns every source found, keeping the
 * input order (so a site's preferred server stays first).
 */
export async function extractAll(embeds: EmbedRef[], options: ExtractorOptions = {}): Promise<VideoSource[]> {
  const results = await mapLimit(embeds, MAX_CONCURRENT, (e) =>
    extractVideos(e.url, { ...options, prefix: e.prefix ?? options.prefix }),
  );
  // De-duplicate identical URLs (sites sometimes list the same mirror twice).
  const seen = new Set<string>();
  return results.flat().filter((v) => (seen.has(v.url) ? false : (seen.add(v.url), true)));
}
