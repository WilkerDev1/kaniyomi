/**
 * Whose library is in this device. A sync joins what is here with what the account has, so when another account signs
 * in it would upload the library of the first one to it: `sync.tsx` asks before that, and applies the answer with this.
 */
import { rawApi } from '@/lib/api';
import { getSession, mustBeSignedInAs, type SyncPeer } from '@/lib/socialClient';
import { writeStored } from '@/lib/storage';
import { BASELINE_KEY, SYNC_STORAGE_KEYS, changeTurn, emptyAppliedLedger, forgetChanges, queuePendingOps, readPendingOps, readTombstones, saveAppliedLedger, writeSyncStorage, type PendingOp } from '@/lib/syncResolver';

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
  // Nothing of the other one is left, only what it removed.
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
  if (!ownLibrary(peer)) throw new Error('No queda espacio en este dispositivo para guardar la respuesta.');
  const { [peer.account]: _old, ...others } = marks();
  writeStored(MARKS_KEY, others);
  // What was removed without a session was not removed from this account.
  writeSyncStorage(SYNC_STORAGE_KEYS.tombstones, readTombstones().filter((t) => t.account));
  // «Borrar historial» while the question was waiting was about the history that is here, not about the one in the account.
  queuePendingOps([], readPendingOps().filter((op) => takesAway(op, peer.account)));
}

/** Leaves the device without library, history or categories, for those of `peer`. Extensions, downloads and settings stay. */
export function clearLibraryFor(peer: SyncPeer): Promise<void> {
  return changeTurn(async () => {
    mustBeSignedInAs(peer);
    // First: if the app closes halfway, nothing of what is missing counts as removed, and it asks again.
    const owner = libraryOwner();
    forgetSync();
    writeStored(OWNER_KEY, owner);
    const bridge = rawApi();
    for (const { mediaId } of await bridge.getLibrary()) await bridge.removeFromLibrary(mediaId);
    await bridge.clearHistory();
    for (const { id } of await bridge.listCategories()) await bridge.deleteCategory(id);
    forgetDates();
    ownLibrary(peer);
  });
}
