/**
 * What this device still has under a title that was migrated goes to the title that took its place: what
 * another device kept reading in the old one, and the bookmarks and tracker, which are not synced.
 *
 * It runs after each sync round, with the pairs `reconcileSyncState` found. Chapters are matched like in
 * a migration, but nothing is inferred. What has no counterpart stays visible under the old title and is
 * tried again later, each time less often. Any device that has the source can do it; doing it twice, or
 * on two devices at once, ends the same.
 */
import type { ChapterOrEpisode, ExtensionMeta, ProgressEntry } from '@shared/types';
import { api, rawApi } from '@/lib/api';
import { isSignedInAs, type SyncPeer } from '@/lib/socialClient';
import { copyChapterBookmarks, getBookmarks, removeChapterBookmarks } from '@/lib/bookmarks';
import { log } from '@/lib/diagnostics';
import { betweenMigrations, carriedOps, carriesProgress, clearCarriedHistory, copyReaderSettings, gated, withDeadline } from '@/lib/migration';
import { mapChapterUrls, mapChapters, needsOldList } from '@/lib/migrationMatch';
import { writeStored } from '@/lib/storage';
import { queuePendingOps, type FollowMigration, type PendingOp, type SyncReconcileResult } from '@/lib/syncResolver';
import { bindingsFor, copyTrackerBindings, removeTrackerBindings } from '@/lib/trackerStore';

const MEMO_KEY = 'kaniyomi:sync.carry';
const PARALLEL = 4;
const READ_TIMEOUT_MS = 20_000;
/** Titles not reached in this time wait for the next sync. */
const BUDGET_MS = 60_000;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** First and longest wait: when the source did not answer, and when it lacks some chapter. */
const WAITS = { failed: [5 * MINUTE, DAY / 4], left: [DAY / 2, 14 * DAY] } as const;

/** Why a pair waits: what the old title had then, until when, and how many times it has been tried. */
type Memo = Record<string, { had: string; until: number; tries: number; why: keyof typeof WAITS }>;

function readMemo(): Memo {
  try {
    const v = JSON.parse(localStorage.getItem(MEMO_KEY) ?? 'null') as unknown;
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Memo) : {};
  } catch {
    return {};
  }
}

export interface FollowInput {
  follow: readonly FollowMigration[];
  /** Titles with progress in this device. */
  withProgress: ReadonlySet<string>;
  extensions: readonly ExtensionMeta[];
  sourceMappings: SyncReconcileResult['sourceMappings'];
  /** The user asked for it: a source that did not answer is asked again now. */
  manual: boolean;
  /** Whose migrations these are: with another account signed in, nothing more is moved. */
  peer: SyncPeer;
}

/** Returns how many chapters moved: with any, there is something new to upload. Never throws. */
export async function followMigrations({ follow, withProgress, extensions, sourceMappings, manual, peer }: FollowInput): Promise<number> {
  const bookmarks = getBookmarks();
  const pending = follow.filter(({ from }) => withProgress.has(from) || bookmarks[from]?.length || bindingsFor(from).length);
  if (!pending.length || !isSignedInAs(peer)) return 0;
  const before = readMemo();
  const memo: Memo = {};
  const installed = new Set(extensions.filter((e) => e.enabled !== false).map((e) => e.id));
  const deadline = Date.now() + BUDGET_MS;
  let moved = 0;

  const one = async (item: FollowMigration): Promise<void> => {
    const { from, to, leave } = item;
    const key = `${from} → ${to.mediaId}`;
    const known = before[key];
    if (known) memo[key] = known;
    copyReaderSettings(from, to.mediaId);
    if (!leave.includes('trackers')) {
      const copied = copyTrackerBindings(from, to.mediaId);
      if (copied.length) removeTrackerBindings(from, copied);
    }
    const rows = leave.includes('progress') || !withProgress.has(from) ? [] : await rawApi().getProgressForMedia(from);
    const marks = leave.includes('bookmarks') ? [] : (bookmarks[from] ?? []);
    if (!rows.length && !marks.length) return void delete memo[key];

    // The chapter addresses are those of the source it was saved from, or of the same extension run elsewhere.
    const mapping = sourceMappings[to.sourceId];
    const source = installed.has(to.sourceId) ? to.sourceId : mapping?.lookup === 'url' ? mapping.resolvedSourceId : null;
    if (!source) return;
    const had = `${rows.length}|${rows.reduce((latest, p) => Math.max(latest, p.updatedAt), 0)}|${marks.length}`;
    const now = Date.now();
    const waits = known && known.had === had && now < known.until && known.until - now <= WAITS[known.why][1];
    if ((waits && !(manual && known.why === 'failed')) || now > deadline) return;
    const postpone = (why: keyof typeof WAITS) => {
      const tries = known?.why === why && known.had === had ? known.tries + 1 : 0;
      const [first, longest] = WAITS[why];
      memo[key] = { had, why, tries, until: Date.now() + Math.min(first * 2 ** Math.min(tries, 20), longest) };
    };

    const list = (id: string, url: string) => withDeadline(gated(id, () => api().getChaptersOrEpisodes(id, url)), READ_TIMEOUT_MS);
    let chapters: ChapterOrEpisode[];
    try {
      chapters = await list(source, to.url);
    } catch (err) {
      log.warn('migration', 'migration.follow_waits', 'La nueva fuente no dio sus capítulos: lo leído en el título anterior espera', { 'media.id': to.mediaId, 'media.title': to.title, 'source.id': source, count: rows.length }, err);
      return postpone('failed');
    }
    // A bookmark is only an address: unless that chapter was read, the old source has to say which one it is. Also what
    // the number of a chapter means, when its volumes may start again (`needsOldList`).
    const cut = from.lastIndexOf('::');
    const oldSource = from.slice(0, cut);
    const unknown = marks.some((url) => !rows.some((p) => p.itemUrl === url)) || needsOldList(rows, chapters);
    const old = unknown && installed.has(oldSource) ? await list(oldSource, from.slice(cut + 2)).catch((): ChapterOrEpisode[] => []) : [];

    if (!isSignedInAs(peer)) return;
    const written = await betweenMigrations(() => carry(peer.account, item, chapters, old, now));
    moved += written.moved;
    if (written.left) postpone('left');
    else delete memo[key];
  };

  const line = [...pending];
  await Promise.all(
    Array.from({ length: Math.min(PARALLEL, line.length) }, async () => {
      for (let item = line.shift(); item && isSignedInAs(peer); item = line.shift()) {
        const { from, to } = item;
        await one(item).catch((err: unknown) => log.error('migration', 'migration.follow_failed', 'No se pudo pasar al nuevo título lo leído en el anterior', { 'media.id': from, 'media.title': to.title }, err));
      }
    }),
  );
  if (JSON.stringify(memo) !== JSON.stringify(before)) writeStored(MEMO_KEY, Object.keys(memo).length ? memo : null);
  if (moved) log.info('migration', 'migration.followed', 'Lo leído en títulos migrados pasó a los nuevos', { count: moved, total: pending.length });
  return moved;
}

/** Writes one title, with everything read again: it may have changed while its source answered. */
async function carry(account: string, { from, to, leave, at }: FollowMigration, chapters: readonly ChapterOrEpisode[], old: readonly ChapterOrEpisode[], plannedAt: number): Promise<{ moved: number; left: number }> {
  const bridge = rawApi();
  const library = await bridge.getLibrary();
  // Added again, or the new one removed, meanwhile.
  if (library.some((e) => e.mediaId === from) || !library.some((e) => e.mediaId === to.mediaId)) return { moved: 0, left: 0 };
  const rows = leave.includes('progress') ? [] : await bridge.getProgressForMedia(from);
  const names = [to.title];
  const { moves } = mapChapters(rows, chapters, { fillGaps: false, old, titles: names });

  let moved = 0;
  if (moves.length) {
    const already = await bridge.getProgressForMedia(to.mediaId);
    // Marked as unread in the new title after migrating: it stays so. Whatever a migration took out of it
    // before does not count, since this is where it ends.
    const announce = (): PendingOp[] => {
      const ops = carriedOps(account, to.mediaId, false, [], [...already, ...moves.map((m) => ({ itemUrl: m.to.url }) as ProgressEntry)]);
      return [...ops, ...carriedOps(account, to.mediaId, false, moves, already).map((op) => ({ ...op, at: Math.min(at, op.at) }))];
    };
    const announced = announce();
    queuePendingOps(announced);
    const carried = new Set<string>();
    for (const { from: row, to: chapter, completed, position, total } of moves) {
      if (!row) continue;
      const { entry } = await bridge.carryProgress(
        {
          mediaId: to.mediaId,
          sourceId: to.sourceId,
          type: to.type,
          mediaTitle: to.title,
          mediaUrl: to.url,
          thumbnailUrl: to.thumbnailUrl,
          itemUrl: chapter.url,
          itemName: chapter.name,
          itemNumber: chapter.number,
          position: completed ? 0 : position,
          total,
          completed,
          headers: to.headers,
        },
        { notAfter: plannedAt, sourceUpdatedAt: row.updatedAt, at: row.updatedAt },
      );
      if (carriesProgress(row, entry)) carried.add(row.itemUrl);
    }
    queuePendingOps(announce(), announced);
    // Two uploads of one chapter: the one left out is also represented by its row.
    if (carried.size) await clearCarriedHistory(account, from, rows, carried);
    moved = carried.size;
  }

  const marks = leave.includes('bookmarks') ? [] : (getBookmarks()[from] ?? []);
  let copied: string[] = [];
  if (marks.length) {
    const known = rows.map((p) => ({ url: p.itemUrl, itemNumber: p.itemNumber, itemName: p.itemName, mediaTitle: p.mediaTitle }));
    copied = copyChapterBookmarks(from, to.mediaId, mapChapterUrls([...known, ...old], chapters, names));
    if (copied.length) removeChapterBookmarks(from, copied);
  }
  return { moved, left: rows.length - moved + marks.length - copied.length };
}
