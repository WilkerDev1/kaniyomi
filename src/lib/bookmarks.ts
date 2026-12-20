/**
 * Bookmarked chapters / episodes, as item URLs per title. Kept on this device: the backend has no
 * bookmark column.
 *
 * localStorage is the only source of truth. Every read and every toggle starts from what is stored
 * right now, so the detail screen, the reader and other windows can never overwrite each other.
 */
import { useSyncExternalStore } from 'react';

export type Bookmarks = Readonly<Record<string, readonly string[]>>;

const KEY = 'kaniyomi:bookmarks.v1';
const listeners = new Set<() => void>();

/** Last parsed value; its identity only changes when the stored text does. */
let raw: string | null = null;
let parsed: Bookmarks = {};

/** What is stored, keeping only titles with a list of URLs and, in it, only the strings. */
export function parseBookmarks(text: string | null): Bookmarks {
  try {
    const value: unknown = JSON.parse(text ?? '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    const out: Record<string, readonly string[]> = {};
    for (const [mediaId, urls] of Object.entries(value)) {
      if (!Array.isArray(urls)) continue;
      const valid = [...new Set(urls.filter((u): u is string => typeof u === 'string' && u.length > 0))];
      if (valid.length) out[mediaId] = valid;
    }
    return out;
  } catch {
    return {};
  }
}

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

export function isChapterBookmarked(mediaId: string, chapterUrl: string): boolean {
  return getBookmarks()[mediaId]?.includes(chapterUrl) ?? false;
}

/** Returns whether the change could be saved; nothing changes when it could not. */
export function toggleChapterBookmark(mediaId: string, chapterUrl: string): boolean {
  const { [mediaId]: mine = [], ...others } = getBookmarks();
  const next = mine.includes(chapterUrl) ? mine.filter((u) => u !== chapterUrl) : [...mine, chapterUrl];
  try {
    localStorage.setItem(KEY, JSON.stringify(next.length ? { ...others, [mediaId]: next } : others));
  } catch {
    return false;
  }
  listeners.forEach((l) => l());
  return true;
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
  try {
    localStorage.setItem(KEY, JSON.stringify({ ...all, [toMediaId]: next }));
  } catch {
    return [];
  }
  listeners.forEach((l) => l());
  return copied;
}

/** Removes some bookmarks of a title (all of them when `urls` is omitted). */
export function removeChapterBookmarks(mediaId: string, urls?: readonly string[]): void {
  const { [mediaId]: mine = [], ...others } = getBookmarks();
  if (!mine.length) return;
  const left = urls ? mine.filter((u) => !urls.includes(u)) : [];
  try {
    localStorage.setItem(KEY, JSON.stringify(left.length ? { ...others, [mediaId]: left } : others));
  } catch {
    return;
  }
  listeners.forEach((l) => l());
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
