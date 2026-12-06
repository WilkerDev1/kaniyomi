/**
 * Mp4Upload extractor.
 *
 * EN: The current player (Video.js 10) prints the file directly:
 *       <video src="https://a2.mp4upload.com:183/d/<token>/video.mp4">
 *     Older pages used `player.src({ type: "video/mp4", src: "…" })` or a packed
 *     script; we support all three. The CDN requires `Referer: https://www.mp4upload.com/`.
 * ES: El reproductor imprime el archivo en `<video src>`; el CDN exige el Referer.
 */
import type { VideoSource } from '../../shared/types';
import type { ExtractorOptions, VideoExtractor } from './types';
import { unpackAll } from './unpacker';
import { DEFAULT_USER_AGENT, httpGet, label } from './utils';

export const mp4UploadExtractor: VideoExtractor = {
  name: 'Mp4Upload',
  matches: (url) => /mp4upload\.com\//i.test(url),

  async extract(url: string, options: ExtractorOptions = {}): Promise<VideoSource[]> {
    // `https://www.mp4upload.com/<id>` (download page) → embed page.
    const id = /mp4upload\.com\/(?:embed-)?([a-z0-9]+)/i.exec(url)?.[1];
    const embedUrl = id ? `https://www.mp4upload.com/embed-${id}.html` : url;
    const page = await httpGet(embedUrl, { Referer: options.referer ?? 'https://www.mp4upload.com/' }, options.timeoutMs);

    const html = page.text + '\n' + unpackAll(page.text);
    const file =
      /<video[^>]+src="(https?:\/\/[^"]+)"/.exec(html)?.[1] ??
      /src:\s*"(https?:\/\/[^"]+\.mp4[^"]*)"/.exec(html)?.[1];
    if (!file) throw new Error('Mp4Upload: video URL not found (file removed?)');
    return [
      {
        url: file,
        quality: label(options.prefix, 'Mp4Upload', 'MP4'),
        server: 'Mp4Upload',
        isHls: false,
        headers: { 'User-Agent': DEFAULT_USER_AGENT, Referer: 'https://www.mp4upload.com/' },
      },
    ];
  },
};
