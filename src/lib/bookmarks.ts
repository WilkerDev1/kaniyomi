/**
 * Bookmarked chapters / episodes, as item URLs per title. Kept on this device: the backend has no
 * bookmark column.
 *
 * localStorage is the only source of truth. Every read and every toggle starts from what is stored
 * right now, so the detail screen, the reader and other windows can never overwrite each other.
 */
import { useSyncExternalStore } from 'react';
import { asideOf, createKeeper, parseAside, type Kept } from './keeper';
import { writeLargest, writeRaw } from './storage';

export type Bookmarks = Readonly<Record<string, readonly string[]>>;

const KEY = 'kaniyomi:bookmarks.v1';
/** Beside the titles, whose they are and those put aside of other accounts (`keeper.ts`). It is not a list, so it is never taken for a title. */
const ASIDE = '#accounts';
const listeners = new Set<() => void>();
const changed = () => listeners.forEach((l) => l());

/** Last parsed value; its identity only changes when the stored text does. */
let raw: string | null = null;
let parsed: Bookmarks = {};

function parse(text: string | null): unknown {
  try {
    return JSON.parse(text ?? '{}');
  } catch {
    return {};
  }
}

function clean(value: unknown): Bookmarks {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const out: Record<string, readonly string[]> = {};
  for (const [mediaId, urls] of Object.entries(value)) {
    if (!Array.isArray(urls)) continue;
    const valid = [...new Set(urls.filter((u): u is string => typeof u === 'string' && u.length > 0))];
    if (valid.length) out[mediaId] = valid;
  }
  return out;
}

/** What is stored, keeping only titles with a list of URLs and, in it, only the strings. */
export const parseBookmarks = (text: string | null): Bookmarks => clean(parse(text));

export function getBookmarks(): Bookmarks {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored !== raw) {
      raw = stored;
      parsed = parseBookmarks(stored);
    }
  } catch {
    /* storage blocked → last known value */
  }
  return parsed;
}

function aside(): Omit<Kept<Bookmarks>, 'mine'> {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(KEY);
  } catch {
    /* storage blocked: nothing will be written either */
  }
  return parseAside((parse(stored) as Record<string, unknown> | null)?.[ASIDE], clean);
}
/** The text to store: the bookmarks in use and what is put aside. */
function textOf(mine: Bookmarks, rest = aside()): string {
  const accounts = asideOf(rest);
  return JSON.stringify(Object.keys(accounts).length ? { ...mine, [ASIDE]: accounts } : mine);
}
/** Returns whether they were stored; if not, everything is as it was. */
function save(mine: Bookmarks, rest?: Omit<Kept<Bookmarks>, 'mine'>): boolean {
  if (!writeRaw(KEY, textOf(mine, rest))) return false;
  changed();
  return true;
}

export const bookmarkKeeper = createKeeper<Bookmarks>({
  read: () => ({ mine: getBookmarks(), ...aside() }),
  write: ({ mine, ...rest }) => save(mine, rest),
  empty: {},
  join: (mine, theirs) => ({ ...theirs, ...Object.fromEntries(Object.entries(mine).map(([id, urls]) => [id, [...new Set([...urls, ...(theirs[id] ?? [])])]])) }),
});

export function isChapterBookmarked(mediaId: string, chapterUrl: string): boolean {
  return getBookmarks()[mediaId]?.includes(chapterUrl) ?? false;
}

/** Returns whether the change could be saved; nothing changes when it could not. */
export function toggleChapterBookmark(mediaId: string, chapterUrl: string): boolean {
  const { [mediaId]: mine = [], ...others } = getBookmarks();
  const next = mine.includes(chapterUrl) ? mine.filter((u) => u !== chapterUrl) : [...mine, chapterUrl];
  return save(next.length ? { ...others, [mediaId]: next } : others);
}

/**
 * Gives `toMediaId` the bookmarks of `fromMediaId`, each moved to its chapter through `urlMap`
 * (old chapter URL → new one). Returns the old URLs that were saved on the new title; bookmarks
 * without a counterpart, or nothing if storage failed.
 */
export function copyChapterBookmarks(fromMediaId: string, toMediaId: string, urlMap: ReadonlyMap<string, string>): string[] {
  const all = getBookmarks();
  const copied = (all[fromMediaId] ?? []).filter((url) => urlMap.has(url));
  if (!copied.length) return [];
  const next = [...new Set([...(all[toMediaId] ?? []), ...copied.map((url) => urlMap.get(url)!)])];
  return save({ ...all, [toMediaId]: next }) ? copied : [];
}

/** Removes some bookmarks of a title (all of them when `urls` is omitted). */
export function removeChapterBookmarks(mediaId: string, urls?: readonly string[]): void {
  const { [mediaId]: mine = [], ...others } = getBookmarks();
  if (!mine.length) return;
  const left = urls ? mine.filter((u) => !urls.includes(u)) : [];
  save(left.length ? { ...others, [mediaId]: left } : others);
}

/**
 * Adds the bookmarks of a copy to those that are here, in order while they fit. `kept`: how many of
 * them are here now, also those that already were; `leftOut`: the rest.
 */
export function importBookmarks(copy: ReadonlyArray<readonly [mediaId: string, urls: readonly string[]]>): { kept: number; leftOut: number; titlesLeftOut: string[] } {
  const here = new Map(Object.entries(getBookmarks()).map(([id, urls]) => [id, new Set(urls)]));
  const fresh: Array<[mediaId: string, url: string]> = [];
  let already = 0;
  const asked = new Set<string>();
  for (const [mediaId, urls] of copy) {
    if (!mediaId || !Array.isArray(urls)) continue;
    for (const url of urls as readonly unknown[]) {
      const key = `${mediaId}\n${String(url)}`;
      if (typeof url !== 'string' || !url || asked.has(key)) continue;
      asked.add(key);
      if (here.get(mediaId)?.has(url)) already++;
      else fresh.push([mediaId, url]);
    }
  }
  const rest = aside();
  const stored = writeLargest(KEY, fresh.length, (n) => {
    const next = new Map([...here].map(([id, urls]) => [id, [...urls]]));
    for (const [id, url] of fresh.slice(0, n)) {
      const mine = next.get(id);
      if (mine) mine.push(url);
      else next.set(id, [url]);
    }
    return textOf(Object.fromEntries(next), rest);
  });
  if (stored) changed();
  return { kept: already + stored, leftOut: fresh.length - stored, titlesLeftOut: [...new Set(fresh.slice(stored).map(([id]) => id))] };
}

function subscribe(listener: () => void): () => void {
  // `storage` only fires for changes made by other windows; `key` is null after a clear().
  const onStorage = (e: StorageEvent) => {
    if (e.key === KEY || e.key === null) listener();
  };
  listeners.add(listener);
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

/** Live bookmarks: re-renders on every change, wherever it was made. */
export function useBookmarks(): Bookmarks {
  return useSyncExternalStore(subscribe, getBookmarks, getBookmarks);
}
