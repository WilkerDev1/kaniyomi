/**
 * Pure helpers of the migration: title matching, smart-search queries and chapter mapping.
 *
 * Nothing here talks to the backend, so `tests/migration.test.mts` runs it in Node. The flow that
 * uses them lives in `migration.ts`.
 *
 * Compared with Mihon's smart search (`SmartSourceSearchEngine`), titles are compared
 * case- and accent-insensitively, a lone search result is never accepted just for being alone,
 * and progress keeps its page / second and the read state of each chapter, not only a high-water mark.
 */
import type { ChapterOrEpisode, ProgressEntry } from '../../shared/types';

/* ═════════════════════ Titles ═════════════════════ */

/** At or above it two titles are taken as the same work. */
export const SAME_TITLE = 0.99;
/** At or above it a match is safe to pick without asking. */
export const CONFIDENT_MATCH = 0.85;
/** Below it a result is not a candidate at all. */
export const MIN_MATCH = 0.6;

const OPEN = '([{<【「『（［｛';
const CLOSE = ')]}>】」』）］｝';

/** Removes bracketed text, nested brackets included: «Title (Official) [Español]» → «Title». */
export function stripBrackets(title: string): string {
  let depth = 0;
  let out = '';
  for (const ch of title) {
    if (OPEN.includes(ch)) depth++;
    else if (CLOSE.includes(ch)) depth = Math.max(0, depth - 1);
    else if (depth === 0) out += ch;
  }
  return out;
}

const basic = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[’'`´]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/**
 * Lowercase words without accents or punctuation. Bracketed text goes too, unless almost nothing
 * would be left («[Oshi no Ko]»).
 */
export function normalizeTitle(title: string): string {
  const stripped = basic(stripBrackets(title));
  return stripped.replace(/\s+/g, '').length >= 3 ? stripped : basic(title);
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  let cur = new Array<number>(b.length + 1);
  for (let i = 1; i <= a.length; i++) {
    cur[0] = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    [prev, cur] = [cur, prev];
  }
  return prev[b.length];
}

/** 1 − edit distance / longest length. */
function editRatio(a: string, b: string): number {
  const max = Math.max(a.length, b.length);
  return max === 0 ? 1 : 1 - levenshtein(a, b) / max;
}

/** Dice coefficient of the word sets. */
function wordOverlap(a: string, b: string): number {
  const x = new Set(a.split(' ').filter(Boolean));
  const y = new Set(b.split(' ').filter(Boolean));
  if (!x.size || !y.size) return 0;
  let common = 0;
  for (const w of x) if (y.has(w)) common++;
  return (2 * common) / (x.size + y.size);
}

/**
 * How alike two titles are, from 0 to 1. 1 means the same title once case, accents, punctuation,
 * spacing and bracketed notes are ignored («Yanisuu» = «Yani Suu»).
 */
export function titleSimilarity(a: string, b: string): number {
  const x = normalizeTitle(a);
  const y = normalizeTitle(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const cx = x.replace(/ /g, '');
  const cy = y.replace(/ /g, '');
  if (cx === cy) return SAME_TITLE;
  // Word overlap is capped below a real edit match: same words in another order are not the same title.
  return Math.min(0.98, Math.max(editRatio(cx, cy), 0.97 * wordOverlap(x, y)));
}

/** The best similarity of `title` with any of `candidates` (alternative titles, for instance). */
export function bestSimilarity(title: string, candidates: readonly string[]): number {
  return candidates.reduce((best, c) => Math.max(best, titleSimilarity(title, c)), 0);
}

/**
 * Queries for one title, best first.
 *
 * Plain: the title itself. Deep («búsqueda avanzada»), like Mihon's: also the title without
 * bracketed notes, its two longest words, its longest word, its first two words and its first word.
 * Words shorter than 3 letters are never searched alone. `extra` is appended to every query.
 */
export function smartQueries(title: string, deep: boolean, extra = ''): string[] {
  const add = (q: string) => [q, extra.trim()].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
  const out = [add(title.trim())];
  if (deep) {
    const clean = stripBrackets(title)
      .replace(/\s+-\s+/g, ' ')
      .replace(/[^\p{L}\p{N}' -]+/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const words = clean.split(' ').filter((w) => w.length >= 3);
    const longest = [...words].sort((a, b) => b.length - a.length);
    const candidates = [clean, longest.slice(0, 2).join(' '), longest[0] ?? '', words.slice(0, 2).join(' '), words[0] ?? ''];
    for (const q of candidates) if (q.replace(/\s+/g, '').length >= 3) out.push(add(q));
  }
  const seen = new Set<string>();
  return out.filter((q) => {
    const key = q.toLowerCase();
    if (!q || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/* ═════════════════════ Chapters ═════════════════════ */

const NUMBER_IN_NAME = /(?:cap[ií]tulo|chapter|chap|ch|ep(?:isodio|isode)?|episodio|#)\s*\.?\s*(\d+(?:[.,]\d+)?)/i;

/**
 * The chapter / episode number: the one the source gave, or else the one in its name
 * («Vol.2 Capítulo 10.5» → 10.5). -1 when there is none.
 */
export function itemNumber(item: { number?: number; itemNumber?: number; name?: string; itemName?: string }): number {
  const given = item.number ?? item.itemNumber;
  if (typeof given === 'number' && Number.isFinite(given) && given >= 0) return given;
  const name = item.name ?? item.itemName ?? '';
  const labelled = NUMBER_IN_NAME.exec(name)?.[1];
  const any = labelled ?? /(\d+(?:[.,]\d+)?)(?!.*\d)/.exec(name)?.[1];
  const n = any ? Number(any.replace(',', '.')) : NaN;
  return Number.isFinite(n) ? n : -1;
}

const numberKey = (n: number) => n.toFixed(2);
const nameKey = (s: string) => basic(s);

export interface ProgressMove {
  /** The saved progress it comes from; absent when it was inferred (see `fillGaps`). */
  from?: ProgressEntry;
  to: ChapterOrEpisode;
  completed: boolean;
  position: number;
  total: number;
}

export interface ChapterMapping {
  /** In the order they must be written: inferred ones first, then the real ones from oldest to newest. */
  moves: ProgressMove[];
  /** Saved progress rows that found their chapter in the new source. */
  matched: number;
  /** Chapters of the new source marked read because an older one was read past them. */
  inferred: number;
  /** Saved progress rows with no counterpart: they stay in the history of the old title. */
  unmatched: ProgressEntry[];
  /** Highest chapter number read in the old title, or -1. */
  lastRead: number;
  /** Item URL of each old chapter → its chapter in the new source (bookmarks follow it). */
  urlMap: Map<string, string>;
}

/**
 * Maps the progress of the old title onto the chapters of the new one.
 *
 * - Same number (or, without numbers, same name) → same chapter, with its read state and page / second.
 * - `fillGaps` (what Mihon and Aniyomi do): every chapter of the new source numbered at or below the
 *   highest one read is marked read too, since sources split and number chapters differently.
 *   Chapters that already have progress of their own are never touched by it.
 */
export function mapChapters(progress: readonly ProgressEntry[], target: readonly ChapterOrEpisode[], { fillGaps = true }: { fillGaps?: boolean } = {}): ChapterMapping {
  const byNumber = new Map<string, ChapterOrEpisode>();
  const byName = new Map<string, ChapterOrEpisode>();
  for (const ch of target) {
    const n = itemNumber(ch);
    if (n >= 0 && !byNumber.has(numberKey(n))) byNumber.set(numberKey(n), ch);
    const k = nameKey(ch.name);
    if (k && !byName.has(k)) byName.set(k, ch);
  }

  const real = new Map<string, ProgressMove>();
  const unmatched: ProgressEntry[] = [];
  const urlMap = new Map<string, string>();
  let matched = 0;
  let lastRead = -1;
  // Oldest first, so the last one read is written last and stays the latest in the history.
  for (const from of [...progress].sort((a, b) => a.updatedAt - b.updatedAt)) {
    const n = itemNumber(from);
    if (from.completed && n > lastRead) lastRead = n;
    const to = (n >= 0 ? byNumber.get(numberKey(n)) : undefined) ?? byName.get(nameKey(from.itemName));
    if (!to) {
      unmatched.push(from);
      continue;
    }
    matched++;
    urlMap.set(from.itemUrl, to.url);
    const prev = real.get(to.url);
    // Two old rows on one new chapter (duplicates by scanlator): finished wins, else the latest.
    const move: ProgressMove = {
      from,
      to,
      completed: from.completed || Boolean(prev?.completed),
      position: from.completed || !prev ? from.position : prev.position,
      total: from.total || prev?.total || 0,
    };
    real.delete(to.url);
    real.set(to.url, move);
  }

  const inferred: ProgressMove[] = [];
  if (fillGaps && lastRead >= 0) {
    for (const ch of target) {
      const n = itemNumber(ch);
      if (n < 0 || n > lastRead || real.has(ch.url) || inferred.some((m) => m.to.url === ch.url)) continue;
      inferred.push({ to: ch, completed: true, position: 0, total: 0 });
    }
    inferred.sort((a, b) => itemNumber(a.to) - itemNumber(b.to));
  }

  return { moves: [...inferred, ...real.values()], matched, inferred: inferred.length, unmatched, lastRead, urlMap };
}

/** Highest chapter number of a list, or -1. */
export function latestNumber(items: ReadonlyArray<{ number?: number; name?: string }>): number {
  return items.reduce((max, it) => Math.max(max, itemNumber(it)), -1);
}
