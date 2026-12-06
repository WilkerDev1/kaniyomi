/**
 * Generic HLS helper — the TS twin of Aniyomi's `lib/playlist-utils`.
 *
 * EN: An HLS "master" playlist (`#EXTM3U` + `#EXT-X-STREAM-INF` lines) lists the
 *     same video at several resolutions. Kaniyomi's player (hls.js) can switch
 *     qualities by itself, so by default we return the master URL as ONE source
 *     and only read the variants to build a nice label like "Auto (1080p)".
 *     `expandVariants: true` returns one source per resolution instead.
 *
 * ES: Un "master playlist" HLS enumera el mismo video en varias resoluciones.
 *     hls.js cambia de calidad solo, así que devolvemos el master como UNA fuente
 *     y usamos las variantes para la etiqueta ("Auto (1080p)").
 */
import type { VideoSource } from '../../shared/types';
import type { ExtractorOptions, VideoExtractor } from './types';
import { absolutize, httpGet, label, playbackHeaders } from './utils';

export interface HlsVariant {
  url: string;
  /** Vertical resolution, e.g. 1080. 0 when unknown. */
  height: number;
  bandwidth: number;
}

/** Parses `#EXT-X-STREAM-INF` entries of a master playlist. */
export function parseHlsVariants(playlist: string, playlistUrl: string): HlsVariant[] {
  const lines = playlist.split(/\r?\n/).map((l) => l.trim());
  const variants: HlsVariant[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
    const info = lines[i];
    const uri = lines.slice(i + 1).find((l) => l && !l.startsWith('#'));
    if (!uri) continue;
    const height = Number(/RESOLUTION=\d+x(\d+)/.exec(info)?.[1] ?? 0);
    const bandwidth = Number(/BANDWIDTH=(\d+)/.exec(info)?.[1] ?? 0);
    variants.push({ url: absolutize(uri, playlistUrl), height, bandwidth });
  }
  return variants.sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth);
}

export interface HlsSourceOptions extends ExtractorOptions {
  /** Server name shown in the UI. */
  server?: string;
  /** Headers the CDN needs (Referer/Origin…). */
  headers?: Record<string, string>;
  /** Return one `VideoSource` per resolution instead of the master. */
  expandVariants?: boolean;
  /** Skip downloading the playlist (no validation, label = "Auto"). */
  skipValidation?: boolean;
}

/**
 * Downloads an `.m3u8`, checks it really is HLS (`#EXTM3U`) and turns it into
 * `VideoSource[]`. Throws when the playlist is not valid.
 */
export async function hlsSources(masterUrl: string, options: HlsSourceOptions = {}): Promise<VideoSource[]> {
  const headers = options.headers ?? playbackHeaders(masterUrl);
  const server = options.server ?? 'HLS';
  if (options.skipValidation) {
    return [{ url: masterUrl, quality: label(options.prefix, server, 'Auto'), server, isHls: true, headers }];
  }

  const res = await httpGet(masterUrl, headers, options.timeoutMs);
  if (!res.text.trimStart().startsWith('#EXTM3U')) {
    throw new Error(`${server}: response is not an HLS playlist (${masterUrl})`);
  }
  const variants = parseHlsVariants(res.text, res.url);

  if (options.expandVariants && variants.length > 0) {
    return variants.map((v) => ({
      url: v.url,
      quality: label(options.prefix, server, v.height ? `${v.height}p` : 'Auto'),
      server,
      isHls: true,
      headers,
    }));
  }
  const best = variants[0]?.height;
  return [
    {
      url: masterUrl,
      quality: label(options.prefix, server, best ? `Auto (${best}p)` : 'Auto'),
      server,
      isHls: true,
      headers,
    },
  ];
}

/**
 * Fallback extractor for URLs that already point to a `.m3u8` file.
 * Registered last in `index.ts`.
 */
export const hlsGenericExtractor: VideoExtractor = {
  name: 'HLS',
  matches: (url) => /\.m3u8(\?|$)/i.test(url),
  extract: (url, options = {}) =>
    hlsSources(url, {
      ...options,
      headers: options.referer ? playbackHeaders(options.referer) : playbackHeaders(url),
    }),
};
