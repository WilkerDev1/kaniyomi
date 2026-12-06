/**
 * Registro de extensiones de anime integradas (built-in).
 * Built-in anime extension registry.
 *
 * ES: Equivale a las extensiones instaladas en Aniyomi. Cada fuente fue probada
 *     en vivo de punta a punta (popular → detalles → episodios → videos +
 *     búsqueda) y sus URLs de video respondieron 200/206 con HLS o MP4 reales.
 *     Los videos se resuelven con la librería compartida `extensions/extractors/`.
 *     Para añadir una: crea `mi-fuente.ts`, impórtala aquí y regístrala abajo.
 *
 * EN: Every source here was live-tested end to end, including video URL
 *     reachability. Embeds are resolved by `extensions/extractors/`.
 */
import type { KaniyomiAnimeSource } from '../../packages/extension-sdk';
import { AnimeAv1EsSource } from './animeav1-es';
import { AnimeHeavenEnSource } from './animeheaven-en';
import { JkAnimeEsSource } from './jkanime-es';
import { MiruroEnSource } from './miruro-en';
import { TioAnimeEsSource } from './tioanime-es';

export { AnimeAv1EsSource, AnimeHeavenEnSource, JkAnimeEsSource, MiruroEnSource, TioAnimeEsSource };

/** Returns fresh instances of every verified built-in anime source (ES first, then EN). */
export function createAnimeExtensions(): KaniyomiAnimeSource[] {
  return [
    // Español
    new AnimeAv1EsSource(),
    new JkAnimeEsSource(),
    new TioAnimeEsSource(),
    // English
    new MiruroEnSource(),
    new AnimeHeavenEnSource(),
  ];
}

/** Extension id → repo-relative source file (Extension Studio code viewer). */
export const ANIME_EXTENSION_FILES: Record<string, string> = {
  'animeav1-es': 'extensions/anime/animeav1-es.ts',
  'jkanime-es': 'extensions/anime/jkanime-es.ts',
  'tioanime-es': 'extensions/anime/tioanime-es.ts',
  'miruro-en': 'extensions/anime/miruro-en.ts',
  'animeheaven-en': 'extensions/anime/animeheaven-en.ts',
};

/** Shared helper modules (not sources) that the Studio may also want to display. */
export const ANIME_EXTENSION_SHARED_FILES: Record<string, string> = {
  sveltekit: 'extensions/anime/lib/sveltekit.ts',
  extractors: 'extensions/extractors/index.ts',
};
