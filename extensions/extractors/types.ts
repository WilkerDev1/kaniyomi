/**
 * Video extractor contract — the TypeScript twin of Aniyomi's `lib/*-extractor`.
 *
 * EN: Anime sites rarely host video files themselves. An episode page usually
 *     embeds one or more third-party "hosts" (VOE, Streamtape, Mp4Upload…) in an
 *     <iframe>. An *extractor* takes that embed URL and returns the real,
 *     playable `.m3u8` / `.mp4` URL plus the HTTP headers the CDN expects.
 *     Extractors are site-agnostic: TioAnime, JKAnime and AnimeAV1 all reuse the
 *     same `voeExtractor`, exactly like `yuzono/anime-extensions/lib/voe-extractor`.
 *
 * ES: Los sitios de anime casi nunca alojan los videos. La página del episodio
 *     incrusta "hosts" de terceros en un <iframe>. Un *extractor* recibe esa URL
 *     de embed y devuelve la URL real `.m3u8` / `.mp4` + las cabeceras que exige
 *     el CDN. Son reutilizables entre extensiones (igual que `lib/` en Aniyomi).
 */
import type { VideoSource } from '../../shared/types';

export interface ExtractorOptions {
  /** Page that embedded the player (some hosts check it). / Página que incrustó el reproductor. */
  referer?: string;
  /**
   * Text prepended to every `quality` label, e.g. "SUB" or "Latino".
   * Texto que se antepone a cada etiqueta de calidad.
   */
  prefix?: string;
  /** Per-request timeout in ms (default 15000). */
  timeoutMs?: number;
}

export interface VideoExtractor {
  /** Display name, used as `VideoSource.server`. */
  readonly name: string;
  /** Returns true when this extractor understands the given embed URL. */
  matches(url: string): boolean;
  /**
   * Resolves the embed URL into playable sources.
   * Throws when the host is down / the file was removed; callers that process
   * many servers should use `extractVideos()` from `index.ts`, which catches errors.
   */
  extract(url: string, options?: ExtractorOptions): Promise<VideoSource[]>;
}
