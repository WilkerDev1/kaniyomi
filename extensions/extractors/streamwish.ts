/**
 * StreamWish / VidHide family extractor.
 *
 * EN: StreamWish (hgcloud.to, playerwish.com, ghbrisk.com…) and VidHide
 *     (ryderjet.com, vidhide*, filelions…) run the same player software. The
 *     embed page has a packed script that, once unpacked, contains
 *       var links = {"hls4":"/stream/…/master.m3u8","hls3":"…/master.txt","hls2":"https://…/master.m3u8?t=…"};
 *     `hls4` is relative to the embed host. We try hls4 → hls2 → hls3 and keep
 *     the first one that really answers `#EXTM3U`.
 *
 *     Some domains (e.g. hgcloud.to) first serve a JS "loading…" page that picks
 *     a mirror in the browser. Instead of running that script we simply request
 *     the same `/e/<id>` path on the host's other public mirror domains — the
 *     same strategy Aniyomi's `StreamWishExtractor` uses.
 *
 * ES: StreamWish y VidHide comparten software. Desempaquetamos el script,
 *     leemos `links.hls4/hls2/hls3` y validamos el primero que responda HLS.
 *     Si el dominio sirve una página "cargando…", probamos los mirrors públicos.
 */
import type { VideoSource } from '../../shared/types';
import { hlsSources } from './hls-generic';
import type { ExtractorOptions, VideoExtractor } from './types';
import { unpackAll } from './unpacker';
import { absolutize, httpGet, playbackHeaders, withHost } from './utils';

const STREAMWISH_HOSTS =
  /(?:streamwish|strwish|hgcloud|playerwish|ghbrisk|hgplaycdn|swiftplayers|wishembed|wishfast|sfastwish|awish|dwish|mwish|embedwish|cybervynx|dhcplay|hlswish|swhoi|swdyu|iplayerhls|streamhg|hglink|dhtpre)\.\w+/i;
const VIDHIDE_HOSTS =
  /(?:vidhide\w*|ryderjet|filelions|vidhidepro|vidhidevip|vidhidepre|dintezuvio|mivalyo|dinisglows|dingtezuvi|alions|smoothpre|movearnpre|callistanise|luluvdo|lulustream)\.\w+/i;

/** Mirror domains verified to serve the packed player directly (2026-12). */
const STREAMWISH_MIRRORS = ['playerwish.com', 'ghbrisk.com', 'hgplaycdn.com'];
const VIDHIDE_MIRRORS = ['ryderjet.com'];

interface ParsedPlayer {
  pageUrl: string;
  candidates: string[];
}

function parsePlayer(html: string, pageUrl: string): ParsedPlayer | null {
  const script = unpackAll(html);
  if (!script) return null;
  const candidates: string[] = [];
  // Order of preference: hls4 (same host), hls2 (signed CDN), hls3.
  for (const key of ['hls4', 'hls2', 'hls3']) {
    const m = new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`).exec(script);
    if (m) candidates.push(absolutize(m[1], pageUrl));
  }
  // Older layout: sources:[{file:"https://…m3u8"}]
  for (const m of script.matchAll(/file\s*:\s*"([^"]+\.m3u8[^"]*)"/g)) candidates.push(absolutize(m[1], pageUrl));
  return candidates.length ? { pageUrl, candidates } : null;
}

async function loadPlayer(url: string, mirrors: string[], options: ExtractorOptions): Promise<ParsedPlayer> {
  const tried = new Set<string>();
  const urls = [url, ...mirrors.map((host) => withHost(url, host))];
  for (const candidate of urls) {
    if (tried.has(candidate)) continue;
    tried.add(candidate);
    try {
      const page = await httpGet(candidate, { Referer: options.referer ?? `${new URL(candidate).origin}/` }, options.timeoutMs);
      const parsed = parsePlayer(page.text, page.url);
      if (parsed) return parsed;
    } catch {
      // try next mirror
    }
  }
  throw new Error(`player script not found on ${url} or its mirrors`);
}

function makeExtractor(name: string, hosts: RegExp, mirrors: string[]): VideoExtractor {
  return {
    name,
    matches: (url) => hosts.test(url) && /\/(?:e|v|f|embed|file)\//i.test(url),
    async extract(url: string, options: ExtractorOptions = {}): Promise<VideoSource[]> {
      // Normalise /f/, /v/, /file/ → /e/ (embed page carries the player script).
      const embedUrl = url.replace(/\/(?:f|v|file)\//, '/e/');
      const player = await loadPlayer(embedUrl, mirrors, options);
      const headers = playbackHeaders(player.pageUrl, { Origin: new URL(player.pageUrl).origin });
      for (const candidate of player.candidates) {
        try {
          return await hlsSources(candidate, { ...options, server: name, headers });
        } catch {
          // e.g. hls2 sometimes answers HTTP 500 → try the next link
        }
      }
      throw new Error(`${name}: no working HLS link`);
    },
  };
}

export const streamWishExtractor = makeExtractor('StreamWish', STREAMWISH_HOSTS, STREAMWISH_MIRRORS);
export const vidHideExtractor = makeExtractor('VidHide', VIDHIDE_HOSTS, VIDHIDE_MIRRORS);
