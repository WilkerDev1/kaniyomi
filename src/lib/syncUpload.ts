/**
 * Uploads the plan of a sync in pieces of a bounded size: a library with 100,000 rows neither reaches the
 * limit of the server (32 MB) nor has to travel within one timeout.
 *
 * The order makes any prefix safe, in case the connection is cut: first what is added, then the migrations,
 * and at the end what disappears. Nothing here is remembered: the next sync compares with the server
 * again and only sends what is missing.
 */
import type { SyncPlan } from '@/lib/syncResolver';
import type { ExternalRepoConfig } from '@shared/types';
import { SocialApiError, mustBeSignedInAs, pushSnapshot, type SyncPeer, type SyncSnapshot } from '@/lib/socialClient';

export interface UploadLimits {
  /** Of the JSON of a piece. */
  chars: number;
  rows: number;
}
export const UPLOAD_LIMITS: UploadLimits = { chars: 1_000_000, rows: 2_500 };
/** The server before the protocol answers each piece with everything it has: a few large ones cost less. */
export const OLD_SERVER_LIMITS: UploadLimits = { chars: 8_000_000, rows: 25_000 };
/** Below this, the size is not what makes an upload fail. */
const SMALLEST = 60_000;

type Piece = Pick<SyncPlan['push'], 'library' | 'progress' | 'deletedMediaIds' | 'migrations'> & { externalRepos: ExternalRepoConfig[] };
type Row = { key: keyof Piece; row: unknown };

function inOrder(push: SyncPlan['push'], externalRepos: ExternalRepoConfig[]): Row[] {
  const rows = (key: keyof Piece, list: readonly unknown[]): Row[] => list.map((row) => ({ key, row }));
  const gone = push.progress.filter((p) => p.resetAt && !p.completed && p.position === 0);
  const cleared = new Set(gone);
  return [
    ...rows('externalRepos', externalRepos),
    ...rows('library', push.library),
    ...rows('progress', push.progress.filter((p) => !cleared.has(p))),
    ...rows('migrations', push.migrations),
    ...rows('progress', gone),
    ...rows('deletedMediaIds', push.deletedMediaIds),
  ];
}

/** How many rows from `start` fit in one piece; at least one. */
function take(rows: readonly Row[], start: number, { chars, rows: most }: UploadLimits): number {
  let size = 0;
  let end = start;
  while (end < rows.length && end - start < most) {
    size += JSON.stringify(rows[end].row).length + 1;
    if (size > chars && end > start) break;
    end++;
  }
  return end - start;
}

/**
 * Sends everything to `peer`, or throws the error of the piece that could not be sent. It stops if another account signs in.
 * Returns how many pieces it took.
 */
export async function uploadPlan(peer: SyncPeer, push: SyncPlan['push'], externalRepos: ExternalRepoConfig[], deviceId: string, limits: UploadLimits = UPLOAD_LIMITS): Promise<number> {
  const rows = inOrder(push, externalRepos);
  const quiet = new Set(push.quietMediaIds);
  let size = limits;
  let pieces = 0;
  for (let start = 0; start < rows.length; ) {
    mustBeSignedInAs(peer);
    const count = take(rows, start, size);
    const piece: Piece = { library: [], progress: [], deletedMediaIds: [], migrations: [], externalRepos: [] };
    for (const { key, row } of rows.slice(start, start + count)) (piece[key] as unknown[]).push(row);
    try {
      const quietMediaIds = piece.library.flatMap((e) => (quiet.has(e.mediaId) ? [e.mediaId] : []));
      await pushSnapshot(peer, { ...piece, quietMediaIds, deviceId } as Partial<SyncSnapshot> & { deviceId: string });
    } catch (err) {
      // Too large for the server or a proxy before it, or too slow for this connection: smaller from here on.
      const tooMuch = err instanceof SocialApiError && (err.status === 413 || err.timedOut);
      const sent = err instanceof SocialApiError ? (err.sentChars ?? 0) : 0;
      if (!tooMuch || count === 1 || sent < SMALLEST) throw err;
      size = { chars: Math.floor(Math.min(size.chars, sent) / 2), rows: Math.ceil(count / 2) };
      continue;
    }
    start += count;
    pieces++;
  }
  return pieces;
}
