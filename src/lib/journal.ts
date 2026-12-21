/**
 * Durable copy of `localStorage` in the core's database.
 *
 * The webview writes `localStorage` to disk about a second later, and minutes later after many writes:
 * whatever changed just before Android or the user closed the app came back as it was. Every
 * `writeRaw` is told here too and reaches the database at once. When the app starts, `restore` puts
 * back the writes that the webview lost. The stamp of the last write travels in `localStorage` with the
 * writes themselves, so it says how far they got.
 */
import type { JournalEntry, KaniyomiApi } from '@shared/types';

export const STAMP_KEY = 'kaniyomi:journal.stamp';

/** Large, and made again by themselves: the known chapters of each title and the news worked out from them. */
const NOT_KEPT = new Set(['kaniyomi:updates.known.v1', 'kaniyomi:updates.feed.v1']);
/** Writes of the same moment go together: a slider writes on every step. */
export const GATHER_MS = 30;

interface JournalOptions {
  core: () => Pick<KaniyomiApi, 'journalRead' | 'journalWrite'> | null;
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  now?: () => number;
  /** The page is hidden: its timers may never fire. */
  hidden?: () => boolean;
}

export interface Journal {
  /** `key` has just been written to the storage. */
  note(key: string, value: string | null): void;
  /** Sends now what is waiting. */
  flush(): Promise<void>;
  /** Puts back what the storage lost. Returns how many keys. Never throws. */
  restore(timeoutMs?: number): Promise<number>;
}

export function createJournal({ core, storage, now = Date.now, hidden = () => false }: JournalOptions): Journal {
  const waiting = new Map<string, JournalEntry>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stored = (): number => Number(storage.getItem(STAMP_KEY)) || 0;
  let last = 0;

  const flush = async (): Promise<void> => {
    clearTimeout(timer);
    timer = undefined;
    const target = core();
    if (!waiting.size || !target) return;
    const entries = [...waiting.values()];
    waiting.clear();
    try {
      await target.journalWrite(entries);
    } catch {
      // It goes again with the next write, unless something newer took its place. The core logs the failure.
      for (const entry of entries) if (!waiting.has(entry.key)) waiting.set(entry.key, entry);
    }
  };

  return {
    flush,
    note(key, value) {
      if (NOT_KEPT.has(key) || !core()) return;
      // Always growing, also when the clock goes back.
      last = Math.max(now(), last + 1, stored() + 1);
      waiting.set(key, { key, value, stamp: last });
      try {
        storage.setItem(STAMP_KEY, String(last));
      } catch {
        /* full: at worst this write is put back with the same value */
      }
      if (hidden()) void flush();
      else timer ??= setTimeout(() => void flush(), GATHER_MS);
    },
    async restore(timeoutMs = 1500) {
      const target = core();
      if (!target) return 0;
      let late: ReturnType<typeof setTimeout> | undefined;
      try {
        const after = stored();
        const timeout = new Promise<JournalEntry[]>((resolve) => (late = setTimeout(() => resolve([]), timeoutMs)));
        const lost = await Promise.race([target.journalRead(after), timeout]);
        for (const { key, value } of lost) {
          if (value === null) storage.removeItem(key);
          else storage.setItem(key, value);
        }
        if (lost.length) storage.setItem(STAMP_KEY, String(lost[lost.length - 1].stamp));
        return lost.length;
      } catch {
        return 0;
      } finally {
        clearTimeout(late);
      }
    },
  };
}

const available = typeof window !== 'undefined' && typeof localStorage !== 'undefined';

export const journal: Journal | null = available
  ? createJournal({
      core: () => (window as { kaniyomi?: KaniyomiApi }).kaniyomi ?? null,
      storage: localStorage,
      hidden: () => document.visibilityState === 'hidden',
    })
  : null;

if (journal) {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void journal.flush();
  });
  window.addEventListener('pagehide', () => void journal.flush());
}
