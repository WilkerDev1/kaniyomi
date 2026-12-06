/**
 * Streamtape extractor.
 *
 * EN: The page builds the download link in JavaScript to confuse scrapers:
 *       document.getElementById('robotlink').innerHTML =
 *         '//streamtape.com/ge' + ('xyzat_video?id=…&token=…').substring(4);
 *     Several decoy elements (`ideoolink`, `botlink`…) hold almost-correct
 *     tokens; `robotlink` is the one the player really uses. We evaluate that
 *     tiny expression with string operations only (no `eval`) and append
 *     `&stream=1`. The `get_video` URL redirects (302) to the real MP4 on
 *     `*.tapecontent.net`.
 * ES: La página arma el enlace con JS para confundir scrapers; evaluamos la
 *     expresión de `robotlink` con operaciones de cadenas (sin eval).
 */
import type { VideoSource } from '../../shared/types';
import type { ExtractorOptions, VideoExtractor } from './types';
import { DEFAULT_USER_AGENT, httpGet, label } from './utils';

/** Evaluates `'a' + ('xyzb').substring(2).substring(1) + "c"` style expressions. */
export function evalStringConcat(expression: string): string {
  let out = '';
  const part = /\(?\s*(['"])(.*?)\1\s*\)?((?:\.substring\(\d+\))*)/g;
  for (const m of expression.matchAll(part)) {
    let value = m[2];
    for (const sub of (m[3] ?? '').matchAll(/\.substring\((\d+)\)/g)) value = value.substring(Number(sub[1]));
    out += value;
  }
  return out;
}

export const streamtapeExtractor: VideoExtractor = {
  name: 'Streamtape',
  matches: (url) => /stre?a?mtape\.\w+\/|streamta\.pe\/|strtape\.\w+\/|tapecontent/i.test(url),

  async extract(url: string, options: ExtractorOptions = {}): Promise<VideoSource[]> {
    // Normalise `/v/<id>` and `/e/<id>/file.mp4` to the embed page.
    const id = /\/(?:e|v)\/([A-Za-z0-9]+)/.exec(url)?.[1];
    const embedUrl = id ? `https://streamtape.com/e/${id}/` : url;
    const page = await httpGet(embedUrl, {}, options.timeoutMs);

    const expr = /getElementById\('robotlink'\)\.innerHTML\s*=\s*(.+?);\s*\n/.exec(page.text)?.[1];
    if (!expr) throw new Error('Streamtape: robotlink not found (file removed?)');
    const path = evalStringConcat(expr); // "//streamtape.com/get_video?id=…"
    const videoUrl = `https:${path.startsWith('//') ? path : `/${path}`}&stream=1`;

    return [
      {
        url: videoUrl,
        quality: label(options.prefix, 'Streamtape', 'MP4'),
        server: 'Streamtape',
        isHls: false,
        headers: { 'User-Agent': DEFAULT_USER_AGENT, Referer: 'https://streamtape.com/' },
      },
    ];
  },
};
