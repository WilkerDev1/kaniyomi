/**
 * VOE extractor (voe.sx + its rotating mirror domains).
 *
 * How it works / Cómo funciona:
 *  1. `voe.sx/e/<id>` answers with a tiny page that does
 *     `window.location.href = 'https://<random-mirror>/e/<id>'` → we follow it.
 *  2. The mirror page contains `<script type="application/json">["…"]</script>`:
 *     an obfuscated string holding the player config.
 *  3. Decoding (same steps as Aniyomi's `VoeExtractor`):
 *       ROT13 → strip junk markers (@$, ^^, ~@, %?, *~, !!, #&) → base64 →
 *       shift every char by −3 → reverse → base64 → JSON
 *  4. The JSON has `source` (HLS master) and `direct_access_url` (plain MP4).
 *
 * Verified live on 2026-12-05: HLS + MP4 both play without special headers.
 */
import type { VideoSource } from '../../shared/types';
import { hlsSources } from './hls-generic';
import type { ExtractorOptions, VideoExtractor } from './types';
import { httpGet, label, playbackHeaders } from './utils';

const JUNK_MARKERS = ['@$', '^^', '~@', '%?', '*~', '!!', '#&'];

function rot13(input: string): string {
  return input.replace(/[a-zA-Z]/g, (c) => {
    const base = c <= 'Z' ? 65 : 97;
    return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
  });
}

/** Decodes VOE's obfuscated JSON payload. Exported so the Studio can show it. */
export function decodeVoePayload(encoded: string): Record<string, unknown> {
  let s = rot13(encoded);
  for (const marker of JUNK_MARKERS) s = s.split(marker).join('');
  s = atob(s); // binary string (one char per byte)
  s = Array.from(s, (ch) => String.fromCharCode(ch.charCodeAt(0) - 3)).join('');
  s = s.split('').reverse().join('');
  const bytes = Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));
  return JSON.parse(new TextDecoder('utf-8').decode(bytes)) as Record<string, unknown>;
}

export const voeExtractor: VideoExtractor = {
  name: 'VOE',
  // voe.sx plus the dozens of mirrors it redirects to; sites always link voe.sx.
  matches: (url) => /\/\/(?:www\.)?voe\.sx\//i.test(url) || /voe(?:un)?(?:block)?\.\w+\/e\//i.test(url),

  async extract(url: string, options: ExtractorOptions = {}): Promise<VideoSource[]> {
    let page = await httpGet(url, {}, options.timeoutMs);

    // Step 1: JS redirect to the current mirror domain.
    const redirect = /window\.location\.href\s*=\s*'([^']+)'/.exec(page.text)?.[1];
    if (redirect && !page.text.includes('application/json">')) {
      page = await httpGet(redirect, { Referer: url }, options.timeoutMs);
    }

    // Step 2-3: decode the JSON blob.
    const blob = /<script type="application\/json">([\s\S]*?)<\/script>/.exec(page.text)?.[1];
    if (!blob) throw new Error('VOE: player JSON not found (file removed?)');
    const encoded = (JSON.parse(blob) as string[])[0];
    const config = decodeVoePayload(encoded);

    const headers = playbackHeaders(page.url);
    const sources: VideoSource[] = [];
    if (typeof config.source === 'string' && config.source) {
      sources.push(...(await hlsSources(config.source, { ...options, server: 'VOE', headers })));
    }
    if (typeof config.direct_access_url === 'string' && config.direct_access_url) {
      sources.push({
        url: config.direct_access_url,
        quality: label(options.prefix, 'VOE', 'MP4'),
        server: 'VOE',
        isHls: false,
        headers,
      });
    }
    if (sources.length === 0) throw new Error('VOE: no source in decoded config');
    return sources;
  },
};
