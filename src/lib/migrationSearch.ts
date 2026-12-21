/**
 * Pure rules of the migration search: the order of the sources, which result is suggested first
 * and when a source takes its place on screen. No backend, so `tests/migration-search.test.mts`
 * runs it in Node.
 */
import type { ExtensionMeta } from '../../shared/types';
import { GOOD_COVERAGE, SAME_TITLE, coverageRatio, type Coverage } from './migrationMatch';

/* ═════════════════════ Order of the sources ═════════════════════ */

/** MangaDex first (full catalogue, every scanlation); MANGA Plus, with only first and latest chapters, last. */
export function sourceTier(source: Pick<ExtensionMeta, 'name'>): number {
  const name = source.name.toLowerCase();
  if (/mangadex/.test(name)) return 0;
  if (/manga\s*plus/.test(name)) return 2;
  return 1;
}

const normalizeLang = (lang: string | undefined) => {
  const l = String(lang ?? '').toLowerCase().replace('_', '-');
  return !l || l === 'multi' ? 'all' : l === 'es-la' ? 'es-419' : l;
};

/** The user's languages in order: «Idiomas preferidos» first, then the rest of «Filtrar idiomas». */
export function userLangs(preferred: readonly string[] | undefined, enabled: readonly string[]): string[] {
  return [...new Set([...(preferred ?? []), ...enabled].map(normalizeLang))];
}

/** Place of a language in `langs`; a regional variant counts as its base language too. */
function langRank(lang: string | undefined, langs: readonly string[]): number {
  const l = normalizeLang(lang);
  const found = [langs.indexOf(l), langs.indexOf(l.split('-')[0])].filter((i) => i >= 0);
  return found.length ? Math.min(...found) : langs.length;
}

/** Default priority: pinned, the user's languages in their order, `sourceTier`, then the name. */
export function compareSources(
  a: Pick<ExtensionMeta, 'id' | 'name' | 'lang'>,
  b: Pick<ExtensionMeta, 'id' | 'name' | 'lang'>,
  { pinned, langs }: { pinned: readonly string[]; langs: readonly string[] },
): number {
  return (
    Number(pinned.includes(b.id)) - Number(pinned.includes(a.id)) ||
    langRank(a.lang, langs) - langRank(b.lang, langs) ||
    sourceTier(a) - sourceTier(b) ||
    a.name.localeCompare(b.name, 'es')
  );
}

/**
 * The order in which they are asked: those protected by their site go last, so that the ones that do
 * answer are not kept waiting. Their priority among the results is still their own.
 */
export const protectedLast = <T,>(list: readonly T[], isProtected: (item: T) => boolean): T[] => [...list.filter((x) => !isProtected(x)), ...list.filter(isProtected)];

/* ═════════════════════ Best match ═════════════════════ */

/** What decides between two results for the same title. */
export interface Rankable {
  score: number;
  coverage: Coverage;
  /** Position of its source in the priority order. */
  rank: number;
}

/** Whether a source has (almost) all that was read (see `GOOD_COVERAGE`). */
export const hasGoodCoverage = (m: Pick<Rankable, 'coverage'>): boolean => coverageRatio(m.coverage) >= GOOD_COVERAGE;

/** Most of the progress first, then the more alike title, then priority. */
export const byCoverage = (a: Rankable, b: Rankable): number => coverageRatio(b.coverage) - coverageRatio(a.coverage) || b.score - a.score || a.rank - b.rank;

/**
 * The one to suggest, for one title and for mass migration alike: among those with (almost) all that was
 * read, the exact title before one written another way, then the first source by priority; when none
 * has it, the one with most of it.
 */
export function pickMatch<M extends Rankable>(matches: readonly M[]): M | null {
  const exact = (m: M) => Number(m.score >= SAME_TITLE);
  const good = matches.filter(hasGoodCoverage).sort((a, b) => exact(b) - exact(a) || a.rank - b.rank || byCoverage(a, b));
  return good[0] ?? [...matches].sort(byCoverage)[0] ?? null;
}

/* ═════════════════════ Rows that stay where they are ═════════════════════ */

export interface RowState {
  id: string;
  /** `hit`: something like the title. `weak`: results, none of them like it. `none`: nothing to show. */
  state: 'loading' | 'hit' | 'weak' | 'none';
  /** When it answered (ms). */
  at: number;
}

/** How long a source that answered waits for the ones with more priority. */
export const ROW_GRACE_MS = 2000;

/**
 * Rows on screen after an answer. New ones only go at the end, so what is already shown never moves.
 * To keep the priority anyway, a source waits up to `ROW_GRACE_MS` for those before it; `weak` ones
 * wait for the search to end. `sources` come in priority order; `wait` is when to ask again, if ever.
 */
export function placeRows(shown: readonly string[], sources: readonly RowState[], now: number): { shown: string[]; wait: number | null } {
  const visible = new Set(sources.filter((s) => s.state === 'hit' || s.state === 'weak').map((s) => s.id));
  const next = shown.filter((id) => visible.has(id));
  const placed = new Set(next);
  let wait: number | null = null;
  let blocked = false;
  for (const s of sources) {
    if (s.state === 'loading') blocked = true;
    if (s.state !== 'hit' || placed.has(s.id)) continue;
    const left = blocked ? s.at + ROW_GRACE_MS - now : 0;
    if (left > 0) wait = Math.min(wait ?? left, left);
    else next.push(s.id);
  }
  if (!blocked) for (const s of sources) if (s.state === 'weak' && !placed.has(s.id)) next.push(s.id);
  return { shown: next, wait };
}
