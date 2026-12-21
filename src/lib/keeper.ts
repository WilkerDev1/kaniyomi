/**
 * What is personal and only this device has (logins and links of the trackers, bookmarks) when two accounts use it.
 * A store keeps in one single key what is in use, whose it is, and what the others left here. Changing hands is
 * therefore one write: wherever the app is closed, a login is in use for its account or put aside for it.
 */

export interface Kept<T> {
  mine: T;
  /** Whose `mine` is. Without it, of whoever the library of this device belongs to. */
  holder?: string;
  /** Put aside, by user. */
  others: Record<string, T>;
}

export interface Keeper {
  /** `to` uses its own things from now on; those in use (of `from`, if nobody is written down) are put aside. False: no room, nothing changed. */
  handOver(from: string, to: string): boolean;
  /** Those of `owner` stay in use, for `to`, who gets its library. What `to` will use of its own instead waits for `owner`. */
  leaveWithLibrary(owner: string, to: string): boolean;
}

interface Store<T> {
  read: () => Kept<T>;
  /** One write, all or nothing. */
  write: (next: Kept<T>) => boolean;
  empty: T;
  /** Two sets of the same person; `mine` wins. */
  join: (mine: T, theirs: T) => T;
  /** What is lost of `theirs` when they are joined; undefined when nothing is. */
  displaced?: (mine: T, theirs: T) => T | undefined;
}

/** The fields that go beside `mine` in the stored value; none while a single account uses the device. */
export const asideOf = ({ holder, others }: Pick<Kept<unknown>, 'holder' | 'others'>) => ({
  ...(holder ? { holder } : null),
  ...(Object.keys(others).length ? { others } : null),
});

/** Reads them back; `parse` cleans each set as it does with the one in use. */
export function parseAside<T>(value: unknown, parse: (v: unknown) => T): Omit<Kept<T>, 'mine'> {
  const { holder, others } = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const sets = others && typeof others === 'object' && !Array.isArray(others) ? Object.entries(others) : [];
  return { ...(typeof holder === 'string' && holder ? { holder } : null), others: Object.fromEntries(sets.map(([user, v]) => [user, parse(v)])) };
}

export function createKeeper<T>({ read, write, empty, join, displaced }: Store<T>): Keeper {
  const isEmpty = (v: T) => JSON.stringify(v) === JSON.stringify(empty);
  const change = (kept: Kept<T>, from: string, to: string): Kept<T> => {
    const holder = kept.holder ?? from;
    const { [to]: theirs, ...others } = kept.others;
    // What is in use may have come with a library that was joined: their own login goes first.
    if (holder === to) return theirs ? { mine: join(theirs, kept.mine), holder: to, others } : kept;
    if (!isEmpty(kept.mine)) others[holder] = others[holder] ? join(kept.mine, others[holder]) : kept.mine;
    return { mine: theirs ?? empty, holder: to, others };
  };
  const save = (before: Kept<T>, next: Kept<T>) => next === before || write(next);
  return {
    handOver: (from, to) => {
      const kept = read();
      return save(kept, change(kept, from, to));
    },
    leaveWithLibrary: (owner, to) => {
      const kept = read();
      const next = change(kept, owner, owner);
      const lost = owner !== to && next.others[to] && displaced?.(next.others[to], next.mine);
      if (!next.holder && !lost) return save(kept, next);
      return save(kept, { mine: next.mine, others: lost ? { ...next.others, [owner]: lost } : next.others });
    },
  };
}
