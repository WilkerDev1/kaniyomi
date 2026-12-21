/**
 * Durable records of the migrations a user made, on any device, and what they mean together.
 *
 * Each one says «this title is now that one». Devices that were offline may have made contradictory ones, so
 * `resolveMigrations` replays them all in one order that depends only on the records themselves: every
 * device gets the same answer, whatever order they arrive in and however many times. Pure: no storage nor
 * clock here. The rules are explained in `docs/SYNC_EDGE_CASES.md` §9.
 */
import type { LibraryEntry } from '@shared/types';

/** What a migration may leave with the old title when the user turned it off. */
export type LeftOut = 'progress' | 'bookmarks' | 'category' | 'trackers';

export interface MigrationRecord {
  id: string;
  /** `mediaId` of the old title and of the new one. */
  from: string;
  to: string;
  /** Local clock until it is uploaded; from then on, what the server stored. */
  at: number;
  device?: string;
  /** Records this device already knew about these titles: this one was decided after them, whatever the clocks say. */
  after?: string[];
  /** Category the old title had. */
  category?: string;
  leave?: LeftOut[];
  /** The new title, for a device where it has to appear without having received it. */
  entry?: Pick<LibraryEntry, 'sourceId' | 'type' | 'url' | 'title'> & Partial<Pick<LibraryEntry, 'thumbnailUrl' | 'author' | 'status' | 'headers'>>;
}

/** The same limits as the server (`sync-server/src/db.rs`): a record past them would be refused. */
export const RECORD_LIMITS = { id: 64, mediaId: 2_048, after: 64, chars: 8_192 } as const;
/** More than enough: only those about the same titles are listed, and each one brings its own. */
const AFTER_SIZE = 20;

const LEFT_OUT: readonly string[] = ['progress', 'bookmarks', 'category', 'trackers'];
const text = (v: unknown, max: number): v is string => typeof v === 'string' && v !== '' && v.length <= max;

/** A valid record out of anything, or null. Unknown or damaged optional fields are left out. */
export function parseRecord(v: unknown): MigrationRecord | null {
  const r = v as Partial<Record<keyof MigrationRecord, unknown>> | null;
  if (!r || typeof r !== 'object') return null;
  const { id, from, to, at } = r;
  if (!text(id, RECORD_LIMITS.id) || !text(from, RECORD_LIMITS.mediaId) || !text(to, RECORD_LIMITS.mediaId) || from === to) return null;
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return null;
  const e = r.entry as Partial<LibraryEntry> | undefined;
  const entry = e && typeof e === 'object' && text(e.sourceId, 512) && text(e.url, RECORD_LIMITS.mediaId) && text(e.title, 2_048) && (e.type === 'manga' || e.type === 'anime');
  return {
    id,
    from,
    to,
    at,
    ...(text(r.device, 128) ? { device: r.device } : null),
    ...(Array.isArray(r.after) ? { after: r.after.filter((a): a is string => text(a, RECORD_LIMITS.id)).slice(0, RECORD_LIMITS.after) } : null),
    ...(text(r.category, 256) ? { category: r.category } : null),
    ...(Array.isArray(r.leave) ? { leave: r.leave.filter((l): l is LeftOut => LEFT_OUT.includes(l as string)) } : null),
    ...(entry ? { entry: e as MigrationRecord['entry'] } : null),
  };
}

/** What another device can do without, from the first to go: it asks for it when it opens the title. */
const SPARE = [['thumbnailUrl', 'author', 'status'], ['headers'], ['sourceId', 'type', 'url', 'title']] as const;

/** The record as the server takes it: a longer one would be refused there, and no device would hear of the migration. */
export function fitRecord<R extends MigrationRecord>(record: R): R {
  let { entry } = record;
  const fits = () => JSON.stringify({ ...record, entry }).length <= RECORD_LIMITS.chars;
  for (const fields of SPARE) {
    if (!entry || fits()) break;
    entry = fields[0] === 'sourceId' ? undefined : { ...entry, ...Object.fromEntries(fields.map((f) => [f, undefined])) };
  }
  if (entry === record.entry) return record;
  const { entry: _entry, ...rest } = record;
  return { ...rest, ...(entry ? { entry } : null) } as R;
}

/** One of each id, the first of them. */
export function mergeRecords(...lists: ReadonlyArray<readonly MigrationRecord[]>): MigrationRecord[] {
  const byId = new Map<string, MigrationRecord>();
  for (const r of lists.flat()) if (!byId.has(r.id)) byId.set(r.id, r);
  return [...byId.values()];
}

export interface Redirect {
  /** Title that holds it now: never one that is itself redirected. */
  end: string;
  /** Record that sent it away. */
  by: MigrationRecord;
  /** When that counts as decided: its date, but never before the ones it knew of. */
  at: number;
}

export interface MigrationResolution {
  /** Every title that is another one now. */
  redirects: Map<string, Redirect>;
  /** Latest record that made each title a destination, and when. */
  arrivals: Map<string, { by: MigrationRecord; at: number }>;
}

/**
 * What all the records say together. In order of date (and always after the ones each device knew):
 *
 * - A→B and later B→C: everything ends in C.
 * - Back again, B→A: A is a title of its own once more.
 * - A→B on one device and A→C on another that did not know: the last one decides, and B goes to C too.
 * - A→C when A→B was already known (A was added again on purpose): B stays as it was.
 */
export function resolveMigrations(records: readonly MigrationRecord[]): MigrationResolution {
  // From the lowest id, so not even records that go round in circles (damaged ones) depend on the order.
  const ordered = mergeRecords(records).sort((a, b) => (a.id < b.id ? -1 : 1));
  const byId = new Map(ordered.map((r) => [r.id, r]));
  const knownBy = (r: MigrationRecord) => (r.after ?? []).flatMap((id) => byId.get(id) ?? []);

  /** Its date, but later than all the ones it knew of. Without recursion: thousands may follow one another. */
  const dates = new Map<string, number>();
  const open = new Set<string>();
  for (const first of ordered) {
    const pending = [first];
    for (let r = pending.at(-1); r; r = pending.at(-1)) {
      const before = dates.has(r.id) ? [] : knownBy(r).filter((k) => !dates.has(k.id) && !open.has(k.id) && k !== r);
      if (before.length) {
        open.add(r.id);
        pending.push(...before);
        continue;
      }
      if (!dates.has(r.id)) dates.set(r.id, knownBy(r).reduce((latest, k) => Math.max(latest, (dates.get(k.id) ?? 0) + 1), r.at));
      open.delete(r.id);
      pending.pop();
    }
  }
  const dateOf = (r: MigrationRecord) => dates.get(r.id) as number;
  /** Whether `r` was decided knowing of `older`, directly or through others. All of those in between have dates in between. */
  const knew = (r: MigrationRecord, older: MigrationRecord): boolean => {
    const seen = new Set([r.id]);
    const pending = [r];
    for (let at = pending.pop(); at; at = pending.pop()) {
      for (const k of knownBy(at)) {
        if (k.id === older.id) return true;
        if (seen.has(k.id) || dateOf(k) <= dateOf(older)) continue;
        seen.add(k.id);
        pending.push(k);
      }
    }
    return false;
  };

  const next = new Map<string, { to: string; by: MigrationRecord }>();
  const path = (id: string): string[] => {
    const seen = [id];
    for (let hop = next.get(id); hop && !seen.includes(hop.to); hop = next.get(hop.to)) seen.push(hop.to);
    return seen;
  };
  const endOf = (id: string) => path(id).at(-1) as string;

  ordered.sort((a, b) => dateOf(a) - dateOf(b) || (a.id < b.id ? -1 : 1));
  const arrivals: MigrationResolution['arrivals'] = new Map();
  for (const r of ordered) {
    const { from, to } = r;
    arrivals.set(to, { by: r, at: dateOf(r) });
    const before = next.get(from);
    // Decided without knowing that another device had sent it elsewhere: that title comes along.
    const rival = before && !knew(r, before.by) ? endOf(from) : null;
    const away = next.get(to);
    if (away && (knew(r, away.by) || path(to).some((id) => id === from || id === rival))) next.delete(to);
    next.set(from, { to, by: r });
    if (rival && rival !== endOf(to)) next.set(rival, { to, by: r });
  }

  const redirects: MigrationResolution['redirects'] = new Map();
  for (const [from, { by }] of next) redirects.set(from, { end: endOf(from), by, at: dateOf(by) });
  return { redirects, arrivals };
}

/** The records about these titles, or about those they ended in, newest first: what a new one is `after`. */
export function recordsAbout(records: readonly MigrationRecord[], mediaIds: readonly string[]): string[] {
  const about = new Set(mediaIds);
  const found = records.filter((r) => about.has(r.from) || about.has(r.to));
  const { redirects } = resolveMigrations(records);
  for (const id of mediaIds) {
    const by = redirects.get(id)?.by;
    if (by && !found.includes(by)) found.push(by);
  }
  return found
    .sort((a, b) => b.at - a.at)
    .slice(0, AFTER_SIZE)
    .map((r) => r.id);
}
