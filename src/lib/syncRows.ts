/**
 * Rows as the sync server takes them (`sync-server/src/models.rs`). It refuses a whole upload for one value it does
 * not know, and old databases, copies and extensions leave all kinds of them: what can be put right is, and a row
 * without what tells it apart stays out. Cleaning twice changes nothing. Pure.
 */
import type { ExternalRepoConfig, LibraryEntry, MediaStatus, MediaType, ProgressEntry } from '@shared/types';

const STATUSES: readonly string[] = ['UNKNOWN', 'ONGOING', 'COMPLETED', 'LICENSED', 'HIATUS', 'CANCELLED'] satisfies MediaStatus[];
/** The last date JavaScript can write. */
const LAST_DATE = 8.64e15;
/** Covers inside the address (`data:`) may take more than a whole upload. */
const LONGEST_COVER = 1_000_000;
/** Half of an emoji, from a text cut in the middle: not valid in the JSON of the server. */
const HALF = /\p{Surrogate}/gu;

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const isText = (v: unknown): v is string => typeof v === 'string' && v !== '';
const isId = (v: unknown): v is string => isText(v) && v.search(HALF) < 0;
const text = (v: unknown): string => (typeof v === 'string' ? (v.search(HALF) < 0 ? v : v.replace(HALF, '\ufffd')) : '');
const optional = (v: unknown): string | undefined => text(v) || undefined;
const date = (v: unknown): number => Math.min(Math.max(0, Math.trunc(num(v))), LAST_DATE);
const amount = (v: unknown): number => Math.max(0, num(v));
const cover = (v: unknown): string | undefined => (isText(v) && v.length <= LONGEST_COVER ? text(v) : undefined);

export const mediaType = (v: unknown): MediaType | null => {
  const type = typeof v === 'string' ? v.toLowerCase() : '';
  return type === 'manga' || type === 'anime' ? type : null;
};
const mediaStatus = (v: unknown): MediaStatus | undefined => {
  const status = typeof v === 'string' ? v.trim().toUpperCase().replace(/^CANCELED$/, 'CANCELLED') : '';
  return STATUSES.includes(status) ? (status as MediaStatus) : undefined;
};
/** `suwayomi:1::/manga/2` → `suwayomi:1`. */
const sourceOf = (mediaId: string) => mediaId.slice(0, Math.max(0, mediaId.lastIndexOf('::')));

/** The row put right, or null when it cannot be told which title it is. */
export function cleanLibraryEntry<T extends LibraryEntry>(e: T): T | null {
  const type = mediaType(e?.type);
  if (!type || !isId(e.mediaId) || !isId(e.sourceId) || !isText(e.title)) return null;
  const { unreadCount } = e;
  return {
    ...e,
    type,
    url: text(e.url),
    title: text(e.title),
    category: text(e.category),
    thumbnailUrl: cover(e.thumbnailUrl),
    author: optional(e.author),
    status: mediaStatus(e.status),
    addedAt: date(e.addedAt),
    lastUpdatedAt: date(e.lastUpdatedAt),
    unreadCount: typeof unreadCount === 'number' && Number.isFinite(unreadCount) ? date(unreadCount) : undefined,
  };
}

export function cleanProgressEntry<T extends ProgressEntry>(p: T): T | null {
  const type = mediaType(p?.type);
  if (!type || !isId(p.mediaId) || !isId(p.itemUrl)) return null;
  return {
    ...p,
    type,
    sourceId: isId(p.sourceId) ? p.sourceId : sourceOf(p.mediaId),
    mediaTitle: text(p.mediaTitle),
    mediaUrl: text(p.mediaUrl),
    thumbnailUrl: cover(p.thumbnailUrl),
    itemName: text(p.itemName),
    // -1: a chapter without a number.
    itemNumber: typeof p.itemNumber === 'number' && Number.isFinite(p.itemNumber) ? p.itemNumber : -1,
    position: amount(p.position),
    total: amount(p.total),
    completed: Boolean(p.completed),
    updatedAt: date(p.updatedAt),
  };
}

export function cleanRepo(r: ExternalRepoConfig): ExternalRepoConfig | null {
  const type = mediaType(r?.type);
  if (!type || !isId(r.id) || !isId(r.url)) return null;
  const format = r.format === 'pb' || r.format === 'json' ? r.format : /\.pb(?:$|[?#])/i.test(r.url) ? 'pb' : 'json';
  return { ...r, type, format, name: text(r.name) || r.url, enabled: r.enabled !== false, addedAt: date(r.addedAt) };
}

/** The same value without halves of emoji anywhere inside. */
export function wellFormed<T>(value: T): T {
  if (typeof value === 'string') return text(value) as T;
  if (Array.isArray(value)) return value.map(wellFormed) as T;
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [text(k), wellFormed(v)])) as T;
}

/** A row that is not synced: which one, and why. */
export interface LeftOutRow {
  list: string;
  mediaId?: string;
  title?: string;
  itemUrl?: string;
  reason: string;
}
const str = (v: unknown): string | undefined => (isText(v) ? v : undefined);
export const describeRow = (list: string, row: unknown, reason: string): LeftOutRow => {
  const r = (row ?? {}) as Partial<Record<string, unknown>>;
  return { list, mediaId: str(r.mediaId) ?? str(r.from), title: str(r.title) ?? str(r.mediaTitle) ?? str(r.name), itemUrl: str(r.itemUrl) ?? str(r.url), reason };
};

/** Every row that can be synced, put right. `leftOut` hears of the others. */
export function cleanRows<T>(list: string, rows: readonly T[], clean: (row: T) => T | null, leftOut: LeftOutRow[]): T[] {
  return rows.flatMap((row) => {
    const good = clean(row);
    if (!good) leftOut.push(describeRow(list, row, 'le falta el tipo, la fuente, el título o su dirección'));
    return good ?? [];
  });
}
