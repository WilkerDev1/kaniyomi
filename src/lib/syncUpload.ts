/**
 * Uploads the plan of a sync in pieces of a bounded size: a library with 100,000 rows neither reaches the
 * limit of the server (32 MB) nor has to travel within one timeout.
 *
 * The order makes any prefix safe, in case the connection is cut: first what is added, then the migrations,
 * and at the end what disappears. Nothing here is remembered: the next sync compares with the server
 * again and only sends what is missing.
 *
 * The rows come clean (`syncRows.ts`). If the server refuses a piece anyway, the row to blame is found by halves
 * and left out: one bad row never stops the others.
 */
import type { SyncPlan } from '@/lib/syncResolver';
import type { ExternalRepoConfig } from '@shared/types';
import { SocialApiError, mustBeSignedInAs, pushSnapshot, type SyncPeer, type SyncSnapshot } from '@/lib/socialClient';
import { cleanRepo, cleanRows, describeRow, wellFormed, type LeftOutRow } from '@/lib/syncRows';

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
/** With this many rows refused and none accepted, it is not the rows. */
const TOO_MANY_REFUSED = 25;
/** Refused since the app started, with their server: they are not sent again until they change. */
const refused = new Set<string>();

type Piece = Pick<SyncPlan['push'], 'library' | 'progress' | 'deletedMediaIds' | 'migrations'> & { externalRepos: ExternalRepoConfig[] };
/** `chars`: of its JSON. */
type Row = { key: keyof Piece; row: unknown; chars: number };

/** Half of an emoji, as `JSON.stringify` writes it. A text with these six characters is found too, and nothing happens to it. */
const HALF_EMOJI = /\\ud[89a-f]/i;

function inOrder(push: SyncPlan['push'], externalRepos: ExternalRepoConfig[]): Row[] {
  const rows = (key: keyof Piece, list: readonly unknown[]): Row[] =>
    list.map((given) => {
      const text = JSON.stringify(given);
      if (!HALF_EMOJI.test(text)) return { key, row: given, chars: text.length };
      const row = wellFormed(given);
      return { key, row, chars: text.length };
    });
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
    size += rows[end].chars + 1;
    if (size > chars && end > start) break;
    end++;
  }
  return end - start;
}

const LIST_NAMES: Record<keyof Piece, string> = { library: 'biblioteca', progress: 'progreso', deletedMediaIds: 'obra quitada', migrations: 'migración', externalRepos: 'repositorio' };

/**
 * Sends everything to `peer`, or throws the error of the piece that could not be sent. It stops if another account signs in.
 * Returns the rows that stayed out because they are damaged or the server does not take them.
 */
export async function uploadPlan(peer: SyncPeer, push: SyncPlan['push'], externalRepos: ExternalRepoConfig[], deviceId: string, limits: UploadLimits = UPLOAD_LIMITS): Promise<LeftOutRow[]> {
  const leftOut: LeftOutRow[] = [];
  const known = (r: Row) => `${peer.serverUrl}|${r.key}|${JSON.stringify(r.row)}`;
  const rows = inOrder(push, cleanRows(LIST_NAMES.externalRepos, externalRepos, cleanRepo, leftOut)).filter((r) => !refused.size || !refused.has(known(r)));
  const quiet = new Set(push.quietMediaIds);
  let size = limits;
  let accepted = 0;
  /** Up to where the server refuses something, while it is being looked for. */
  let suspect = 0;
  const bad: Row[] = [];
  for (let start = 0; start < rows.length; ) {
    mustBeSignedInAs(peer);
    const fits = take(rows, start, size);
    const count = start < suspect ? Math.min(fits, Math.max(1, Math.floor((suspect - start) / 2))) : fits;
    const piece: Piece = { library: [], progress: [], deletedMediaIds: [], migrations: [], externalRepos: [] };
    for (const { key, row } of rows.slice(start, start + count)) (piece[key] as unknown[]).push(row);
    try {
      const quietMediaIds = piece.library.flatMap((e) => (quiet.has(e.mediaId) ? [e.mediaId] : []));
      await pushSnapshot(peer, { ...piece, quietMediaIds, deviceId } as Partial<SyncSnapshot> & { deviceId: string });
    } catch (err) {
      const { status, timedOut = false, sentChars: sent = 0 } = err instanceof SocialApiError ? err : {};
      const notValid = status === 400 || status === 422;
      const tooLarge = status === 413 && sent >= SMALLEST;
      if (count === 1 && (notValid || tooLarge)) {
        bad.push(rows[start]);
        if (!accepted && bad.length >= TOO_MANY_REFUSED) throw err;
        leftOut.push(describeRow(LIST_NAMES[rows[start].key], rows[start].row, `el servidor no la acepta (HTTP ${status})`));
        start++;
        suspect = accepted ? 0 : start + 1; // until one is accepted, one by one
        continue;
      }
      if (notValid) {
        suspect = start + count;
        continue;
      }
      // Too large for the server or a proxy before it, or too slow for this connection: smaller from here on.
      if (!(tooLarge || (timedOut && sent >= SMALLEST)) || count === 1) throw err;
      size = { chars: Math.floor(Math.min(size.chars, sent) / 2), rows: Math.ceil(count / 2) };
      continue;
    }
    start += count;
    accepted += count;
  }
  bad.forEach((r) => refused.add(known(r)));
  return leftOut;
}
