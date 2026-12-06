/**
 * Mixdrop extractor (mixdrop.co / .top / .ps / mxdrop.* / m1xdrop.*).
 *
 * EN: The embed page contains a P.A.C.K.E.R. script. Once unpacked it sets
 *       MDCore.wurl = "//<node>.mxcontent.net/v2/<id>.mp4?s=…&e=…"
 *     That protocol-relative URL is the MP4. Requests must carry the embed
 *     origin as Referer.
 * ES: La página trae un script empaquetado; al desempaquetarlo aparece
 *     `MDCore.wurl` con el MP4. Requiere el Referer del embed.
 */
import type { VideoSource } from '../../shared/types';
import type { ExtractorOptions, VideoExtractor } from './types';
import { unpackAll } from './unpacker';
import { absolutize, httpGet, label, playbackHeaders } from './utils';

export const mixdropExtractor: VideoExtractor = {
  name: 'Mixdrop',
  matches: (url) => /m[i1]?xdro?p\w*\.\w+\/(?:e|f)\//i.test(url),

  async extract(url: string, options: ExtractorOptions = {}): Promise<VideoSource[]> {
    const embedUrl = url.replace('/f/', '/e/');
    const page = await httpGet(embedUrl, { Referer: options.referer ?? embedUrl }, options.timeoutMs);
    const script = unpackAll(page.text) || page.text;
    const wurl = /MDCore\.wurl\s*=\s*"([^"]+)"/.exec(script)?.[1];
    if (!wurl) throw new Error('Mixdrop: MDCore.wurl not found (file removed?)');
    return [
      {
        url: absolutize(wurl, page.url),
        quality: label(options.prefix, 'Mixdrop', 'MP4'),
        server: 'Mixdrop',
        isHls: false,
        // page.url is the final mirror (mixdrop.top → mxdrop.click…).
        headers: playbackHeaders(page.url),
      },
    ];
  },
};
