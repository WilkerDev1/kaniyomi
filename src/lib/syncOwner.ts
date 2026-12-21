/**
 * Whose library is in this device. A sync joins what is here with what the account has, so when another account signs
 * in it would upload the library of the first one to it: `sync.tsx` asks before that, and applies the answer with this.
 */
import type { CategoryEntry, MediaType } from '@shared/types';
import { rawApi } from '@/lib/api';
import { bookmarkKeeper } from '@/lib/bookmarks';
import { journal } from '@/lib/journal';
import { getSession, mustBeSignedInAs, syncPeer, type SyncPeer } from '@/lib/socialClient';
import { writeStored } from '@/lib/storage';
import { BASELINE_KEY, SYNC_STORAGE_KEYS, categoryName, changeTurn, emptyAppliedLedger, forgetChanges, queuePendingOps, readPendingOps, readTombstones, saveAppliedLedger, writeSyncStorage, type PendingOp } from '@/lib/syncResolver';
import { trackerKeeper } from '@/lib/trackerStore';

const OWNER_KEY = 'kaniyomi:sync.owner';
/** When each account last synced here: `{ [account]: { library?, history? } }`. */
export const MARKS_KEY = 'kaniyomi:sync.lastSync';
/** What was decided without asking (`addToLog`). */
export const LOG_KEY = 'kaniyomi:sync.log';

export interface LibraryOwner {
  account: string;
  /** Unknown when it synced for the last time with a version that did not write it down. */
  username?: string;
}

function read<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') as T | null;
  } catch {
    return null;
  }
}
const marks = () => read<Record<string, { library?: number; history?: number }>>(MARKS_KEY) ?? {};
/** The same person may use two addresses of one server. */
const userOf = (account: string) => account.slice(account.lastIndexOf('|') + 1);

/* What is of a person and only this device has: it follows the library, so whoever reads here updates their own lists. */

const KEEPERS = [trackerKeeper, bookmarkKeeper];
const NO_ROOM = 'No queda espacio en este dispositivo para guardar la respuesta.';

/** `job` for each store. `spare`: what can go if there is no room. */
function eachKeeper(job: (keeper: (typeof KEEPERS)[number]) => boolean, spare: readonly string[] = [LOG_KEY]): void {
  for (const keeper of KEEPERS) {
    if (job(keeper) || spare.some((key) => writeStored(key, null) && job(keeper))) continue;
    throw new Error(NO_ROOM);
  }
}

/** The trackers and bookmarks in use are of `peer` from now on; those of `owner` wait for it to come back. */
function handOver(owner: LibraryOwner, peer: SyncPeer, spare?: readonly string[]): void {
  const [from, to] = [userOf(owner.account), userOf(peer.account)];
  try {
    eachKeeper((k) => k.handOver(from, to), spare);
  } catch (err) {
    KEEPERS.forEach((k) => k.handOver(from, from));
    throw err;
  }
}

/**
 * The owner of the library is signed in: its trackers and bookmarks are in use. They are not only if the app closed
 * while they were changing hands, or if some were put aside before joining two libraries.
 */
export function keepWithLibrary(): void {
  const [owner, peer] = [libraryOwner(), syncPeer()];
  if (owner && peer && userOf(owner.account) === userOf(peer.account)) handOver(owner, peer);
}

/** Why no login can be added yet: the library, and the trackers in use, are still of the account that was here before. */
export function loginsMustWait(): string | null {
  const [owner, peer] = [libraryOwner(), syncPeer()];
  if (!owner || !peer || userOf(owner.account) === userOf(peer.account)) return null;
  return 'Este dispositivo aún tiene la biblioteca de otra cuenta. Sincroniza y elige qué hacer con ella antes de conectar la tuya.';
}

/* The server only knows the category of each title: their order, the hidden ones and the empty ones are of this device. */

const CATEGORIES_KEY = 'kaniyomi:sync.categories';
type Shelf = ReadonlyArray<Pick<CategoryEntry, 'name' | 'type' | 'hidden'>>;
const sameCategory = (a: Shelf[number]) => (b: Shelf[number]) => a.type === b.type && categoryName(a.name) === categoryName(b.name);

async function putCategoriesAside(user: string): Promise<void> {
  const kept = read<Record<string, Shelf>>(CATEGORIES_KEY) ?? {};
  const here = (await rawApi().listCategories()).map(({ name, type, hidden }) => ({ name, type, hidden }));
  // Some are already there when the app closed while they were being removed.
  const before = kept[user] ?? [];
  // Without room only the order is lost.
  if (here.length) writeStored(CATEGORIES_KEY, { ...kept, [user]: [...before, ...here.filter((c) => !before.some(sameCategory(c)))] });
}

/** Before the titles of `peer` arrive, which would create theirs in any order. */
export async function bringCategoriesBack(peer: SyncPeer): Promise<void> {
  const user = userOf(peer.account);
  const { [user]: mine, ...others } = read<Record<string, Shelf>>(CATEGORIES_KEY) ?? {};
  if (!mine) return;
  const bridge = rawApi();
  const here = await bridge.listCategories();
  for (const type of ['manga', 'anime'] satisfies MediaType[]) {
    const ids: number[] = [];
    for (const c of mine.filter((m) => m.type === type)) {
      let entry = here.find(sameCategory(c));
      if (!entry) {
        mustBeSignedInAs(peer);
        entry = await bridge.createCategory({ name: c.name, type });
        if (c.hidden) await bridge.updateCategory({ id: entry.id, hidden: true });
      }
      ids.push(entry.id);
    }
    if (ids.length) await bridge.reorderCategories(type, ids);
  }
  writeStored(CATEGORIES_KEY, Object.keys(others).length ? others : null);
}

/** Null when nobody has synced here yet: what there is belongs to whoever does it first. */
export function libraryOwner(): LibraryOwner | null {
  const owner = read<LibraryOwner>(OWNER_KEY);
  if (typeof owner?.account === 'string') return owner;
  // `undefined`: 0.4.2 could keep a session without its user (`healSession`).
  const [last] = Object.entries(marks())
    .filter(([account]) => userOf(account) !== 'undefined')
    .sort(([, a], [, b]) => Math.max(b.library ?? 0, b.history ?? 0) - Math.max(a.library ?? 0, a.history ?? 0));
  return last ? { account: last[0] } : null;
}

/** Before anything of `peer` is mixed with what is here. Returns whether it is written down: without room it is tried again in the next round. */
export function ownLibrary(peer: SyncPeer): boolean {
  const username = getSession()?.user.username;
  const owner = read<LibraryOwner>(OWNER_KEY);
  if (owner?.account === peer.account && owner.username === username) return true;
  const next: LibraryOwner = { account: peer.account, username };
  if (writeStored(OWNER_KEY, next)) return true;
  writeStored(LOG_KEY, null); // it is shorter, and only information
  return writeStored(OWNER_KEY, next);
}

/** The library here is of another account. Null when it is of `peer`, or when there is nothing to mix. */
export async function libraryOfAnother(peer: SyncPeer): Promise<{ owner: LibraryOwner; titles: number } | null> {
  const owner = libraryOwner();
  if (!owner || userOf(owner.account) === userOf(peer.account)) return null;
  const titles = (await rawApi().getLibrary()).length;
  if (titles) return { owner, titles };
  const { entries, unreadable, next } = await rawApi().getProgressPage();
  if (entries.length || unreadable.length || next !== null) return { owner, titles };
  mustBeSignedInAs(peer);
  // Nothing of the other one is left, only what it removed and what it cannot see from the library.
  handOver(owner, peer);
  forgetSync();
  forgetDates();
  ownLibrary(peer);
  return null;
}

/** As a device that never synced: with an agreement but without its titles, they would look removed by the user. */
function forgetSync(): void {
  writeStored(BASELINE_KEY, null);
  writeStored(MARKS_KEY, null);
  forgetChanges();
}
/** Not before the rows it is about are gone: they would go up with the date they were received here. */
const forgetDates = () => saveAppliedLedger(emptyAppliedLedger());

/** Of the queue, what only takes things away from the account. */
const takesAway = (op: PendingOp, account: string) => op.account === account && (op.kind === 'progress-cleared' || op.kind === 'progress-reset');

/** What is here goes to `peer` too, with the next sync, which joins both as a first one does: nothing is taken from either. */
export function joinLibrary(peer: SyncPeer): void {
  mustBeSignedInAs(peer);
  // First, without a name on them: closed right here they are still of the first one, and after the next line of `peer`.
  const owner = libraryOwner();
  if (owner) eachKeeper((k) => k.leaveWithLibrary(userOf(owner.account), userOf(peer.account)));
  if (!ownLibrary(peer)) throw new Error(NO_ROOM);
  const { [peer.account]: _old, ...others } = marks();
  writeStored(MARKS_KEY, others);
  // What was removed without a session was not removed from this account.
  writeSyncStorage(SYNC_STORAGE_KEYS.tombstones, readTombstones().filter((t) => t.account));
  // «Borrar historial» while the question was waiting was about the history that is here, not about the one in the account.
  // And what is here is no news for the friends of this one.
  queuePendingOps([{ kind: 'joined', at: Date.now(), account: peer.account }], readPendingOps().filter((op) => takesAway(op, peer.account)));
}

/** Leaves the device without library, history or categories, for those of `peer`, and puts aside trackers and bookmarks. Extensions, downloads and settings stay. */
export function clearLibraryFor(peer: SyncPeer): Promise<void> {
  return changeTurn(async () => {
    mustBeSignedInAs(peer);
    const owner = libraryOwner();
    // Before anything is removed: while there is something of the first one here, it asks again.
    if (owner) handOver(owner, peer, [LOG_KEY, BASELINE_KEY]);
    // If the app closes halfway, nothing of what is missing counts as removed.
    forgetSync();
    writeStored(OWNER_KEY, owner);
    await journal?.flush(); // the database is on disk at once, and the storage is not
    if (owner) await putCategoriesAside(userOf(owner.account));
    const bridge = rawApi();
    for (const { mediaId } of await bridge.getLibrary()) await bridge.removeFromLibrary(mediaId);
    await bridge.clearHistory();
    for (const { id } of await bridge.listCategories()) await bridge.deleteCategory(id);
    forgetDates();
    ownLibrary(peer);
  });
}
