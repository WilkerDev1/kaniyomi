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

function parse(text: string | null): Bookmarks {
  try {
    const value: unknown = JSON.parse(text ?? '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([, urls]) => Array.isArray(urls))) as Bookmarks;
  } catch {
    return {};
  }
}

export function getBookmarks(): Bookmarks {
  try {
    const stored = localStorage.getItem(KEY);
    if (stored !== raw) {
      raw = stored;
      parsed = parse(stored);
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
