import { createMangaExtensions } from '../extensions/manga/index';
import { createAnimeExtensions } from '../extensions/anime/index';

async function main() {
  const mangaExts = createMangaExtensions();
  const animeExts = createAnimeExtensions();

  console.log(`\n=== Kaniyomi Live Extension Smoke Test (${mangaExts.length} Manga + ${animeExts.length} Anime) ===\n`);

  let passed = 0;
  let failed = 0;

  for (const ext of mangaExts) {
    const start = Date.now();
    try {
      const pop = await ext.getPopular(1);
      if (!pop.items.length) throw new Error('Popular returned 0 items');
      let chaptersCount = 0;
      let pagesCount = 0;
      for (const candidate of pop.items.slice(0, 5)) {
        const chs = await ext.getChaptersOrEpisodes(candidate.url);
        if (chs.length > 0) {
          chaptersCount = chs.length;
          const pages = await ext.getPageList(chs[0].url);
          pagesCount = pages.length;
          if (pagesCount > 0) break;
        }
      }
      if (pagesCount === 0) throw new Error('No readable chapter pages found in top 5 popular');
      console.log(
        `[PASS] [MANGA/${ext.lang.toUpperCase()}] ${ext.name} (${ext.id}) — popular:${pop.items.length} chapters:${chaptersCount} pages:${pagesCount} (${Date.now() - start}ms)`,
      );
      passed++;
    } catch (err) {
      console.error(`[FAIL] [MANGA/${ext.lang.toUpperCase()}] ${ext.name} (${ext.id}):`, err instanceof Error ? err.message : err);
      failed++;
    }
  }

  for (const ext of animeExts) {
    const start = Date.now();
    try {
      const pop = await ext.getPopular(1);
      if (!pop.items.length) throw new Error('Popular returned 0 items');
      const eps = await ext.getChaptersOrEpisodes(pop.items[0].url);
      if (!eps.length) throw new Error('Episodes returned 0 items');
      const videos = await ext.getVideoList(eps[0].url);
      if (!videos.length) throw new Error('Video list returned 0 playable sources');
      console.log(
        `[PASS] [ANIME/${ext.lang.toUpperCase()}] ${ext.name} (${ext.id}) — popular:${pop.items.length} episodes:${eps.length} videos:${videos.length} (${Date.now() - start}ms)`,
      );
      passed++;
    } catch (err) {
      console.error(`[FAIL] [ANIME/${ext.lang.toUpperCase()}] ${ext.name} (${ext.id}):`, err instanceof Error ? err.message : err);
      failed++;
    }
  }

  console.log(`\nSummary: ${passed} passed, ${failed} failed\n`);
  if (failed > 0) process.exit(1);
}

main();
