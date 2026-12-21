/**
 * Writes to `localStorage` that may not fit: with a huge library the 5 MB quota does run out. A
 * failed write never throws; it leaves an entry in the log (one per key until it works again) and
 * tells whoever listens, so that a sync does not end «ok» and the user knows. A good one also goes to
 * the core's database (`journal.ts`), because the webview takes a while to reach the disk.
 */
import { areaOfTag, log } from './diagnostics';
import { journal } from './journal';

type FailureListener = (key: string, error: unknown) => void;

const failing = new Set<string>();
const listeners = new Set<FailureListener>();

/** Keys whose last write failed: their data will not survive closing the app. */
export const failingStorageKeys = (): string[] => [...failing];

/** Hears of every failed write. Returns the unsubscribe function. */
export function onStorageFailure(listener: FailureListener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

const LARGEST = 8;

/** What fills the quota: sizes in characters, never the values. */
function usage(): Record<string, unknown> {
  try {
    const sizes: Array<[string, number]> = [];
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key) sizes.push([key, localStorage.getItem(key)?.length ?? 0]);
    }
    sizes.sort((a, b) => b[1] - a[1]);
    return { storedChars: sizes.reduce((n, [, size]) => n + size, 0), storedItems: sizes.length, largest: Object.fromEntries(sizes.slice(0, LARGEST)) };
  } catch {
    return {};
  }
}

function failed(key: string, chars: number, error: unknown): void {
  const first = !failing.has(key);
  failing.add(key);
  if (first) {
    const name = key.replace(/^kaniyomi:/, '');
    log.error(areaOfTag(name), 'storage.write_failed', `No se pudo guardar ${name}`, { op: 'localStorage.setItem', step: name, stats: { chars, ...usage() } }, error);
  }
  for (const listener of [...listeners]) {
    try {
      listener(key, error);
    } catch {
      /* a listener never breaks a write */
    }
  }
}

/** Saves `raw` (removes the key with null). Returns whether it was stored. */
export function writeRaw(key: string, raw: string | null): boolean {
  if (typeof localStorage === 'undefined') return false;
  try {
    if (raw === null) localStorage.removeItem(key);
    else localStorage.setItem(key, raw);
    failing.delete(key);
    journal?.note(key, raw);
    return true;
  } catch (error) {
    failed(key, raw?.length ?? 0, error);
    return false;
  }
}

/** Left free by `writeLargest`: the rest of the app also saves here, and without it nothing else would fit. */
const ROOMS = [512 * 1024, 16 * 1024];
const ROOM_KEY = 'kaniyomi:restore.room';

/**
 * Saves as many of `total` things as fit: `build(n)` is the text with the first `n`. Returns how many
 * were stored; with 0 the key is as it was. What does not fit is an answer here, not a failure.
 */
export function writeLargest(key: string, total: number, build: (n: number) => string): number {
  if (typeof localStorage === 'undefined' || total <= 0) return 0;
  const fits = (k: string, raw: string): boolean => {
    try {
      localStorage.setItem(k, raw);
      return true;
    } catch {
      return false;
    }
  };
  try {
    for (const room of ROOMS) {
      if (!fits(ROOM_KEY, ' '.repeat(room))) continue;
      if (fits(key, build(total))) return total;
      let [stored, tooMany] = [0, total];
      while (tooMany - stored > 1) {
        const n = Math.floor((stored + tooMany) / 2);
        if (fits(key, build(n))) stored = n;
        else tooMany = n;
      }
      if (stored) return stored;
    }
    return 0;
  } finally {
    try {
      const stored = localStorage.getItem(key);
      if (stored !== null) journal?.note(key, stored);
      localStorage.removeItem(ROOM_KEY);
    } catch {
      /* storage blocked */
    }
  }
}

/** `writeRaw` of a value as JSON; null and undefined remove the key. */
export function writeStored(key: string, value: unknown): boolean {
  return writeRaw(key, value === null || value === undefined ? null : JSON.stringify(value));
}
