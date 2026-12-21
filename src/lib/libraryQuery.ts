/**
 * What the library shows: order, filters and the count of each category. Pure, so
 * `tests/library-query.test.mts` runs it in Node with thousands of titles.
 *
 * Each step only depends on what it needs, so typing in the search does not sort everything again.
 */
import type { LibraryEntry } from '../../shared/types';
import { matchesFolded } from './text';

export type LibrarySortKey = 'title' | 'added' | 'recent' | 'unread';

/** One collator for all: `localeCompare` with options makes a new one for each comparison. */
const collator = new Intl.Collator('es', { numeric: true });
export const compareTitles = (a: { title: string }, b: { title: string }): number => collator.compare(a.title, b.title);

/** By title. The base of any other order: sorting is stable, so ties stay in this one. */
export const byTitle = (entries: readonly LibraryEntry[]): LibraryEntry[] => [...entries].sort(compareTitles);

export function sortLibrary(titled: readonly LibraryEntry[], key: LibrarySortKey, reversed: boolean, unreadOf: ReadonlyMap<string, number>): LibraryEntry[] {
  if (key === 'title') return reversed ? [...titled].reverse() : [...titled];
  const value: (e: LibraryEntry) => number =
    key === 'added' ? (e) => e.addedAt : key === 'recent' ? (e) => e.lastUpdatedAt : (e) => unreadOf.get(e.mediaId) ?? 0;
  const way = reversed ? 1 : -1;
  return [...titled].sort((a, b) => way * (value(a) - value(b)));
}

/** `query` comes folded (see `fold`). */
export const searchLibrary = (entries: readonly LibraryEntry[], query: string): readonly LibraryEntry[] =>
  query ? entries.filter((e) => matchesFolded(query, e.title, e.author)) : entries;

/** How many titles each category has, by the name `nameOf` gives it. */
export function countByCategory(entries: readonly LibraryEntry[], nameOf: (stored: string | undefined) => string): Map<string, number> {
  const out = new Map<string, number>();
  for (const e of entries) {
    const name = nameOf(e.category);
    out.set(name, (out.get(name) ?? 0) + 1);
  }
  return out;
}

const same = (a: LibraryEntry, b: LibraryEntry): boolean => {
  const keys = Object.keys(b) as Array<keyof LibraryEntry>;
  if (keys.length !== Object.keys(a).length) return false;
  return keys.every((k) => a[k] === b[k] || (k === 'headers' && JSON.stringify(a[k]) === JSON.stringify(b[k])));
};

/**
 * `next`, reusing the entries of `prev` that did not change, or `prev` itself when none did: then
 * nothing that depends on it has to be worked out or drawn again.
 */
export function reuseEntries(prev: LibraryEntry[] | undefined, next: LibraryEntry[]): LibraryEntry[] {
  if (!prev) return next;
  const old = new Map(prev.map((e) => [e.mediaId, e]));
  let changed = prev.length !== next.length;
  const out = next.map((entry, i) => {
    const before = old.get(entry.mediaId);
    const kept = before && same(before, entry) ? before : entry;
    if (kept !== prev[i]) changed = true;
    return kept;
  });
  return changed ? out : prev;
}
