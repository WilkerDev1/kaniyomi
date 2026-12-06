/**
 * Registro de extensiones de manga integradas (built-in).
 * Built-in manga extension registry.
 *
 * ES: Equivale al catálogo de extensiones instaladas en Mihon. Cada fuente de
 *     esta lista fue probada en vivo (popular → detalles → capítulos → páginas
 *     + búsqueda). Para añadir una nueva: crea `mi-fuente.ts`, impórtala aquí,
 *     añádela a `createMangaExtensions()` y a `MANGA_EXTENSION_FILES`.
 *
 * EN: Every source listed here was live-tested end to end. To add one, create
 *     the file, import it, and register it in both exports below.
 */
import type { KaniyomiMangaSource } from '../../packages/extension-sdk';
import { MangaDexEnSource } from './mangadex-en';
import { MangaDexEsSource } from './mangadex-es';
import { MangaKatanaEnSource } from './mangakatana-en';
import { MangapillEnSource } from './mangapill-en';
import { MangaPlusEnSource } from './mangaplus-en';
import { MangaPlusEsSource } from './mangaplus-es';
import { ManhwaWebEsSource } from './manhwaweb-es';
import { WebtoonEnSource } from './webtoon-en';

export { MangaDexBaseSource } from './mangadex/mangadex-base';
export { MangaPlusBaseSource } from './mangaplus-base';
export {
  MangaDexEnSource, MangaDexEsSource, MangaKatanaEnSource, MangapillEnSource,
  MangaPlusEnSource, MangaPlusEsSource, ManhwaWebEsSource, WebtoonEnSource,
};

/** Returns fresh instances of every verified built-in manga source (ES first, then EN). */
export function createMangaExtensions(): KaniyomiMangaSource[] {
  return [
    // Español
    new MangaDexEsSource(),
    new MangaPlusEsSource(),
    new ManhwaWebEsSource(),
    // English
    new MangaDexEnSource(),
    new MangaPlusEnSource(),
    new MangapillEnSource(),
    new MangaKatanaEnSource(),
    new WebtoonEnSource(),
  ];
}

/**
 * Extension id → repo-relative source file, so the Extension Studio can show
 * the code. MangaDex variants are tiny subclasses; the real logic lives in
 * `MANGA_EXTENSION_SHARED_FILES['mangadex']`.
 */
export const MANGA_EXTENSION_FILES: Record<string, string> = {
  'mangadex-es': 'extensions/manga/mangadex-es.ts',
  'mangaplus-es': 'extensions/manga/mangaplus-es.ts',
  'manhwaweb-es': 'extensions/manga/manhwaweb-es.ts',
  'mangadex-en': 'extensions/manga/mangadex-en.ts',
  'mangaplus-en': 'extensions/manga/mangaplus-en.ts',
  'mangapill-en': 'extensions/manga/mangapill-en.ts',
  'mangakatana-en': 'extensions/manga/mangakatana-en.ts',
  'webtoon-en': 'extensions/manga/webtoon-en.ts',
};

/** Shared helper modules (not sources themselves) that the Studio may also want to display. */
export const MANGA_EXTENSION_SHARED_FILES: Record<string, string> = {
  mangadex: 'extensions/manga/mangadex/mangadex-base.ts',
  mangaplus: 'extensions/manga/mangaplus-base.ts',
  'mangaplus-protobuf': 'extensions/manga/mangaplus-protobuf.ts',
};
