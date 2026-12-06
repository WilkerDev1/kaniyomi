import { createAnimeExtensions } from '../../extensions/anime';
import { createMangaExtensions } from '../../extensions/manga';

export interface RepoSourceEntry {
  pkg: string;
  name: string;
  lang: string;
  type: 'manga' | 'anime';
  sources?: ReadonlyArray<{ name: string; baseUrl: string; lang?: string }>;
}

function sourceKey(name: string): string {
  return name.toLowerCase()
    .replace(/^(?:tachiyomi|mihon|aniyomi|keiyoushi|yuzono)\s*:\s*/i, '')
    .replace(/\s*\((?:en|es|english|español|spanish)\)\s*$/i, '')
    .replace(/[^a-z0-9]/g, '')
    .replace(/^mangaplusbyshueisha$/, 'mangaplus');
}

function hostname(baseUrl: string): string {
  try {
    return new URL(baseUrl).hostname.replace(/^(?:www|api)\./, '');
  } catch {
    return '';
  }
}

function langCode(lang: string): string {
  const primary = lang.trim().toLowerCase().split(/[-_]/)[0];
  if (['eng', 'english'].includes(primary)) return 'en';
  if (['spa', 'esp', 'spanish', 'español'].includes(primary)) return 'es';
  return primary;
}

const builtIns = [...createMangaExtensions(), ...createAnimeExtensions()].map((source) => ({
  id: source.id,
  key: sourceKey(source.id.slice(0, source.id.lastIndexOf('-'))),
  host: hostname(source.baseUrl),
  type: source.type,
  lang: source.lang,
}));

/** Resolve a catalog package to an existing native source, using English for a multilingual package with no language preference. */
export function matchBuiltInSourceForRepoEntry(entry: RepoSourceEntry): string | null {
  const packageParts = entry.pkg.split('.');
  const namedLanguage = /\((en|es|english|español|spanish)\)\s*$/i.exec(entry.name)?.[1];
  const catalogLanguage = langCode(entry.lang);
  const packageLanguage = langCode(packageParts.at(-2) ?? '');
  const multilingual = !catalogLanguage || catalogLanguage === 'all' || catalogLanguage === 'multi';
  const lang = multilingual
    ? langCode(namedLanguage ?? (['en', 'es'].includes(packageLanguage) ? packageLanguage : ''))
    : catalogLanguage;
  const packageKey = sourceKey(packageParts.at(-1) ?? '');
  const nameKey = sourceKey(entry.name);
  const candidates = builtIns.flatMap((source) => {
    if (source.type !== entry.type || (lang && source.lang !== lang)) return [];
    const matchesChild = entry.sources?.some((child) => {
      if (child.lang && langCode(child.lang) !== source.lang) return false;
      return sourceKey(child.name) === source.key || hostname(child.baseUrl) === source.host;
    });
    const score = Number(packageKey === source.key) * 4 +
      Number(nameKey === source.key) * 2 + Number(matchesChild ?? false);
    return score ? [{ id: source.id, key: source.key, lang: source.lang, score }] : [];
  });
  candidates.sort((a, b) => b.score - a.score);
  const [best, next] = candidates;
  if (!best) return null;
  if (best.score !== next?.score) return best.id;
  const tied = candidates.filter((candidate) => candidate.score === best.score);
  // A multilingual package can expose the same source in several languages.
  return tied.every((candidate) => candidate.key === best.key)
    ? tied.find((candidate) => candidate.lang === 'en')?.id ?? null
    : null;
}
