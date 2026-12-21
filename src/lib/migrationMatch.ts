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

/**
 * Lowercase, punctuation-free text. Accents go only from Latin, Greek and Cyrillic letters
 * («Pokémon» = «Pokemon»): kana voicing marks (U+3099 / U+309A) are part of the word, so
 * «がっこう» stays different from «かっこう». NFC puts the kana back together afterwards.
 */
const basic = (s: string) =>
  // Plain ASCII needs no Unicode tables (the same result, several times faster on long chapter lists).
  /^[\x20-\x7e]*$/.test(s)
    ? s
        .toLowerCase()
        .replace(/['`]/g, '')
        .replace(/&/g, ' and ')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim()
    : basicUnicode(s);

const basicUnicode = (s: string) =>
  s
    .normalize('NFKD')
    .replace(/([\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}])\p{M}+/gu, '$1')
    .normalize('NFC')
    .toLowerCase()
    .replace(/[’'`´]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ')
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

/** Longest stretch compared letter by letter: Levenshtein is quadratic, and past it titles differ anyway. */
const MAX_COMPARED = 200;

/** 1 − edit distance / longest length (of the first `MAX_COMPARED` characters). */
function editRatio(a: string, b: string): number {
  const x = a.slice(0, MAX_COMPARED);
  const y = b.slice(0, MAX_COMPARED);
  const max = Math.max(x.length, y.length);
  return max === 0 ? 1 : 1 - levenshtein(x, y) / max;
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

const ROMAN: Record<string, number> = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8, ix: 9, x: 10, xi: 11, xii: 12 };
const ORDINAL_WORDS: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, final: 99 };
const KANJI_DIGITS: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
/** Roman numerals accepted after a season / part word («Season VII»). */
const ROMAN_RE = 'xii|xi|ix|x|viii|vii|vi|iv|v|iii|ii';
/** Roman numerals taken as a sequel when they end the title alone («Kaguya-sama III»). «V» and «X» are left out: «Mega Man X». */
const TRAILING_ROMAN = /(?:^|\s)(ii|iii|iv|vi|vii|viii|ix|xi|xii)$/;
/** Words after which a number belongs to that word, not to the title («Part 5», «Vol 3»). */
const MARKER_WORDS = /(?:^|\s)(?:season|temporada|saison|staffel|cour|s|part|parte|partie|arc|vol|volume|tomo)$/;

/** «12», «xii», «十二» → 12. */
function parseOrdinal(raw: string): number {
  if (raw in ORDINAL_WORDS) return ORDINAL_WORDS[raw];
  if (raw in ROMAN) return ROMAN[raw];
  if (/^\d+$/.test(raw)) return Number.parseInt(raw, 10);
  // Kanji: 二 = 2, 十 = 10, 十二 = 12, 二十 = 20.
  const [tens, units] = raw.includes('十') ? raw.split('十') : ['', raw];
  const t = raw.includes('十') ? (tens ? (KANJI_DIGITS[tens] ?? 0) : 1) : 0;
  return t * 10 + (units ? (KANJI_DIGITS[units] ?? 0) : 0);
}

/**
 * The number that ends a title by itself, as a sequel mark: «One Piece 2» → `season 2`. Read on the
 * title without bracketed notes; never when the title is only that number («86»), nor when the
 * number belongs to a season / part / volume word. A number that is part of the name keeps its mark on
 * both sides, so «Mob Psycho 100» still equals «Mob Psycho 100»; only one added to an otherwise
 * identical title tells them apart. Big numbers and years get `number N`, not a season.
 */
function trailingNumber(normalized: string): string | null {
  const m = /^(.*\S)\s+(\d+)$/.exec(normalized);
  if (!m || MARKER_WORDS.test(m[1])) return null;
  const n = Number.parseInt(m[2], 10);
  return n >= 1 && n <= 20 && !m[2].startsWith('0') ? `season ${n}` : `number ${m[2]}`;
}

/**
 * What tells apart seasons, parts and spin-offs of one work, even inside brackets: «Naruto
 * (Season 2)» → `season 2`; «Attack on Titan Final Season» → `season 99`; «Kaguya-sama III» → `season 3`;
 * «Rurouni Kenshin (第2期)» → `season 2`; «One Piece 2» → `season 2`; «One Piece [Oneshot]» → `oneshot`;
 * «… Movie» / «OVA» / «Special» → `movie` / `ova` / `special`. Editions too: «(Official Colored)» / «Full
 * Color» → `colored`, «Fan comic» / «Doujinshi» → `fan`, «Remake», «Novel». A season 1 mark is the same as none.
 */
export function titleMarkers(title: string): string[] {
  const t = basic(title);
  const out = new Set<string>();
  const season = (raw: string) => out.add(`season ${parseOrdinal(raw)}`);
  for (const m of t.matchAll(new RegExp(`\\b(?:season|temporada|saison|staffel|cour|s)\\s*(\\d+|${ROMAN_RE})\\b`, 'g'))) season(m[1]);
  // The ordinal suffix is required: in «Kaiju No. 8 Season 2» the 8 is not a season.
  for (const m of t.matchAll(/\b(\d+)(?:st|nd|rd|th|a|ª|ra|da)\s+(?:season|temporada)\b/g)) season(m[1]);
  for (const m of t.matchAll(/\b(first|second|third|fourth|fifth|final)\s+season\b/g)) season(m[1]);
  // 第2期 / 第二季 / シーズン2 (\b does not work next to CJK letters).
  for (const m of t.matchAll(/第\s*(\d+|[一二三四五六七八九十]+)\s*[期季]/g)) season(m[1]);
  for (const m of t.matchAll(/シーズン\s*(\d+)/g)) season(m[1]);
  for (const m of t.matchAll(new RegExp(`\\b(?:part|parte|partie|arc|vol|volume)\\s*(\\d+|${ROMAN_RE})\\b`, 'g'))) out.add(`part ${parseOrdinal(m[1])}`);
  for (const m of t.matchAll(/第\s*(\d+|[一二三四五六七八九十]+)\s*部/g)) out.add(`part ${parseOrdinal(m[1])}`);
  // A Roman numeral alone inside brackets: «Title (III)».
  for (const m of title.matchAll(/[([【（［]\s*([ivxIVX]{1,4})\s*[)\]】）］]/g)) {
    const r = m[1].toLowerCase();
    if (r in ROMAN) season(r);
  }
  // A first season / part says nothing, so it does not hide a sequel mark either.
  const marked = () => [...out].some((m) => m !== 'season 1' && m !== 'part 1');
  const bare = normalizeTitle(title);
  const roman = TRAILING_ROMAN.exec(bare) ?? TRAILING_ROMAN.exec(t);
  if (roman && !marked()) season(roman[1]);
  const trailing = trailingNumber(bare);
  if (trailing && !marked()) out.add(trailing);
  if (/\bone ?shot\b/.test(t) || t.includes('読切') || t.includes('読み切り')) out.add('oneshot');
  // Editions of the same work: never «the same title» as the plain one.
  if (/\b(?:(?:official|digital|digitally|fully)\s+)?colou?red\b|\bfull\s+colou?r\b|\bcolou?r\s+edition\b|\bcoloreado\b|\ba\s+(?:todo\s+)?color\b|フルカラー/.test(t)) out.add('colored');
  if (/\bfan\s*(?:comic|made|manga)\b|\bfancomic\b|\bdoujin(?:shi)?\b|同人/.test(t)) out.add('fan');
  if (/\bremake\b/.test(t)) out.add('remake');
  for (const w of ['movie', 'pelicula', 'film', 'ova', 'ona', 'special', 'especial', 'recap', 'spin off', 'spinoff', 'gaiden', 'novel', 'novela']) {
    if (new RegExp(`\\b${w}\\b`).test(t)) out.add(w === 'pelicula' || w === 'film' ? 'movie' : w === 'especial' ? 'special' : w === 'spinoff' ? 'spin off' : w === 'novela' ? 'novel' : w);
  }
  out.delete('season 1');
  out.delete('part 1');
  return [...out].sort();
}

/** Below every threshold that accepts a match without asking. */
const DIFFERENT_INSTALMENT = 0.75;

/**
 * How alike two titles are, from 0 to 1. 1 means the same title once case, accents, punctuation,
 * spacing and bracketed notes are ignored («Yanisuu» = «Yani Suu»). Two instalments of one work
 * («Season 2» vs. none, «Movie», «Part 2», «第3期», «Oneshot», «Title 2»…) never score above 0.75.
 */
export function titleSimilarity(a: string, b: string): number {
  const base = baseSimilarity(a, b);
  const ma = titleMarkers(a).join('|');
  const mb = titleMarkers(b).join('|');
  if (ma !== mb) return Math.min(base, DIFFERENT_INSTALMENT);
  // Same instalment written two ways («II» / «2nd Season»): compare what is left without it.
  return ma ? Math.max(base, baseSimilarity(withoutMarkers(a), withoutMarkers(b))) : base;
}

/** The title without its season / part words (see `titleMarkers`). */
function withoutMarkers(title: string): string {
  return normalizeTitle(title)
    .replace(new RegExp(`(?:^|\\s)(?:${ROMAN_RE}|\\d+)$`), (m, offset: number, s: string) => (MARKER_WORDS.test(s.slice(0, offset)) ? m : ' '))
    .replace(new RegExp(`\\b(?:season|temporada|saison|staffel|cour|s|part|parte|partie)\\s*(?:\\d+|${ROMAN_RE})\\b`, 'g'), ' ')
    .replace(/\b(?:\d+(?:st|nd|rd|th|a|ra|da)|first|second|third|fourth|fifth|final)\s+(?:season|temporada)\b/g, ' ')
    .replace(/第\s*(?:\d+|[一二三四五六七八九十]+)\s*[期季部]|シーズン\s*\d+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function baseSimilarity(a: string, b: string): number {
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

/** A number right after a chapter / episode label. Alphabetic labels need a word boundary before them: «Bleach 12» has no «ch». */
const NUMBER_IN_NAME = /(?:(?<![\p{L}\p{N}])(?:cap[ií]tulo|capitulo|cap|chapter|chap|ch|episodio|episode|ep)|#)\s*\.?\s*(\d+(?:[.,]\d+)?)/iu;
/** «S02E03», «s2 e3.5»: season and episode. */
const SEASON_EPISODE = /(?<![\p{L}\p{N}])s(\d{1,2})[\s._-]*e(\d{1,4}(?:[.,]\d+)?)(?!\d)/iu;
/** «Temporada 2», «Season 2», «2nd Season», «2ª temporada». */
const SEASON_IN_NAME = /(?<![\p{L}\p{N}])(?:(?:season|temporada|saison|staffel)\s*\.?\s*(\d{1,2})(?!\d)|(\d{1,2})\s*(?:st|nd|rd|th|ª|º|a|ra|da|na|ta)?\s+(?:season|temporada|saison|staffel)(?![\p{L}\p{N}]))/iu;
/** Times are not chapter numbers: «12 - 00:16:45». */
const TIMESTAMP = /(?<!\d)\d{1,2}:\d{2}(?::\d{2})?(?:[.,]\d+)?(?!\d)/g;
/** Numbers that are not the chapter: resolutions, years, codecs, volumes, seasons. */
const NOISE = /\b(?:\d{3,4}p|[xh]\.?26[45]|(?:19|20)\d{2}|(?:vol(?:umen|ume)?|tomo|season|temporada|s)\.?\s*\d+|\d+(?:st|nd|rd|th|ª|º|a|ra|da)?\s+(?:season|temporada))\b/gi;
/** Chapters outside the main numbering: extras, specials, omakes, OVAs, side stories. */
const EXTRA_IN_NAME = /(?<![\p{L}\p{N}])(?:extras?|specials?|especial(?:es)?|omake|ova|oad|ona|side[\s_-]*stor(?:y|ies)|bonus|gaiden|spin[\s_-]*off)(?![\p{L}\p{N}])/iu;

type Numbered = { number?: number; itemNumber?: number; name?: string; itemName?: string };

/** What a chapter name says, parsed once. */
interface ParsedName {
  /** Labelled number («Capítulo 7», «S02E03.5» → 3.5) and where its label starts. */
  labelled?: { n: number; at: number };
  /** The season it belongs to, when the name gives one. */
  season?: number;
  /** A lone number left once labels, times, resolutions, years and volumes are removed (the last one). */
  guess?: number;
  /** More than one such number was left: the guess is a coin flip. */
  guessAmbiguous: boolean;
  /** An extra / special / omake / OVA / side story, not a chapter of the main numbering. */
  extra: boolean;
}

const toNumber = (raw: string) => Number(raw.replace(',', '.'));

/** `needGuess`: also look for an unlabelled number (only worth it when the source gave none). */
function parseName(raw: string, needGuess = true): ParsedName {
  const name = raw.includes(':') ? raw.replace(TIMESTAMP, ' ') : raw;
  let labelled: ParsedName['labelled'];
  let season: number | undefined;
  const se = SEASON_EPISODE.exec(name);
  if (se) {
    season = Number(se[1]);
    labelled = { n: toNumber(se[2]), at: se.index };
  } else {
    const sw = /season|temporada|saison|staffel/i.test(name) ? SEASON_IN_NAME.exec(name) : null;
    if (sw) season = Number(sw[1] ?? sw[2]);
    // Blanked (same length, so positions hold): resolutions, and the season phrase, so «Season 2 - Ep 3» reads 3 and not the 2.
    const blank = (m: string) => ' '.repeat(m.length);
    const cleaned = name.replace(/\b\d{3,4}p\b/gi, blank);
    const label = NUMBER_IN_NAME.exec(sw ? cleaned.replace(sw[0], blank) : cleaned);
    if (label) labelled = { n: toNumber(label[1]), at: label.index };
  }
  const left = needGuess && !labelled ? (name.replace(NOISE, ' ').match(/\d+(?:[.,]\d+)?/g) ?? []) : [];
  const extraAt = EXTRA_IN_NAME.exec(name)?.index;
  // «Extra 2», «Omake», «Especial 1080p» are extras; «Capítulo 10: Special training» is chapter 10.
  const extra = extraAt !== undefined && (!labelled || extraAt < labelled.at);
  return {
    labelled: labelled && Number.isFinite(labelled.n) ? labelled : undefined,
    season: season && season > 0 ? season : undefined,
    guess: left.length ? toNumber(left[left.length - 1]) : undefined,
    guessAmbiguous: left.length > 1,
    extra,
  };
}

/**
 * The chapter / episode number and how sure it is: the one the source gave, or the labelled one in
 * the name («Vol.2 Capítulo 10.5» → 10.5, «S02E03» → 3) are `sure`; a lone number left in the name
 * once times, resolutions, years and volumes are removed is not. -1 when there is none.
 *
 * Also says the `season` the name gives («S02E03», «Temporada 2 Episodio 3») and whether it is an
 * `extra` (extra / special / omake / OVA / side story) outside the main numbering.
 */
export function itemNumberInfo(item: Numbered): { n: number; sure: boolean; season?: number; extra: boolean } {
  return numberInfo(item, parseName(item.name ?? item.itemName ?? '', !hasGiven(item)));
}

const givenNumber = (item: Numbered) => item.number ?? item.itemNumber;
const hasGiven = (item: Numbered) => {
  const given = givenNumber(item);
  return typeof given === 'number' && Number.isFinite(given) && given >= 0;
};

function numberInfo(item: Numbered, parsed: ParsedName): { n: number; sure: boolean; season?: number; extra: boolean } {
  const meta = { ...(parsed.season ? { season: parsed.season } : {}), extra: parsed.extra };
  if (hasGiven(item)) return { n: givenNumber(item) as number, sure: true, ...meta };
  if (parsed.labelled) return { n: parsed.labelled.n, sure: true, ...meta };
  if (parsed.guess !== undefined && Number.isFinite(parsed.guess)) return { n: parsed.guess, sure: false, ...meta };
  return { n: -1, sure: false, ...meta };
}

/** The chapter / episode number (see `itemNumberInfo`), or -1. */
export function itemNumber(item: Numbered): number {
  return itemNumberInfo(item).n;
}

/**
 * Who a chapter is when matching: its class (main / extra), season and number within it.
 *
 * When the name spells out season and episode («S02E03», «Season 2 - Ep 3») that pair is the identity,
 * even if the source numbers episodes across seasons (13 for S02E01): both sources agree on the name.
 */
interface Identity {
  n: number;
  sure: boolean;
  /** A guess that should not be trusted at all (several stray numbers in the name). */
  weak: boolean;
  season?: number;
  extra: boolean;
  /** `itemNumberInfo().n`: the number as the source gives it (absolute across seasons, maybe). */
  given: number;
}

function identify(item: Numbered): Identity {
  const parsed = parseName(item.name ?? item.itemName ?? '', !hasGiven(item));
  const info = numberInfo(item, parsed);
  const n = parsed.season !== undefined && parsed.labelled ? parsed.labelled.n : info.n;
  return { n, sure: info.sure, weak: !info.sure && parsed.guessAmbiguous, season: parsed.season, extra: parsed.extra, given: info.n };
}

/** Exact enough that 10.001 and 10.004 stay two chapters, loose enough that float noise does not split one. */
const numberKey = (n: number) => String(Math.round(n * 1e6) / 1e6);
const classKey = (id: Identity) => `${id.extra ? 'x' : 'm'}|${numberKey(id.n)}`;
const nameKey = (s: string) => basic(s);

interface Indexed {
  ch: ChapterOrEpisode;
  id: Identity;
}

/**
 * The one way an old chapter finds its chapter in the new source, shared by progress (`mapChapters`)
 * and bookmarks (`mapChapterUrls`), so a chapter with both never lands on two different chapters.
 *
 * 1. Sure number: same class (main / extra), same number, compatible season (see `seasonsMatch`).
 *    An old chapter without season may also take the single new chapter that its source numbered
 *    that way across seasons («Episode 13» → «S02E01» numbered 13).
 * 2. Same name, unless both sides carry sure numbers (or seasons) that disagree: «Final» numbered 25
 *    is not «Final» numbered 12.
 * 3. Guessed numbers — conservative rule: a guess is only taken when nothing contradicts it. It comes
 *    after the name (a chapter with the same name wins), never meets another guess, never crosses
 *    classes or seasons, and is dropped when the name held more than one stray number («Kingdom 2 - 45»).
 *    An old guess takes the first sure chapter with that number, unless the new source also has a
 *    guessed chapter claiming it. A sure old number may land on a guessed one in the new source only when
 *    it is the single chapter with that number and none is sure.
 */
function chapterResolver(target: readonly ChapterOrEpisode[]) {
  const sure = new Map<string, Indexed[]>();
  const guessed = new Map<string, Indexed[]>();
  const byName = new Map<string, Indexed>();
  /** Chapters whose source numbers across seasons (S02E01 numbered 13), by that absolute number. */
  const absolute = new Map<string, Indexed[]>();
  const seasons = new Set<number>();
  let seasonless = false;
  const indexed: Indexed[] = target.map((ch) => ({ ch, id: identify(ch) }));
  for (const it of indexed) {
    if (it.id.season === undefined) seasonless = true;
    else seasons.add(it.id.season);
    if (it.id.n >= 0 && !it.id.weak) {
      const index = it.id.sure ? sure : guessed;
      const key = classKey(it.id);
      const list = index.get(key);
      if (list) list.push(it);
      else index.set(key, [it]);
    }
    const given = it.ch.number;
    if (it.id.sure && it.id.season !== undefined && Number.isFinite(given) && given >= 0 && numberKey(given) !== numberKey(it.id.n)) {
      const key = classKey({ ...it.id, n: given });
      const list = absolute.get(key);
      if (list) list.push(it);
      else absolute.set(key, [it]);
    }
    const k = nameKey(it.ch.name);
    if (k && !byName.has(k)) byName.set(k, it);
  }
  // A new source whose every chapter is in one same season («S02E01»…): an old chapter without season belongs to it.
  const onlySeason = !seasonless && seasons.size === 1 ? [...seasons][0] : undefined;

  /**
   * Seasons are equal, or one side has none and the other is season 1 (most sources leave the first
   * season unnamed). An old chapter without season also fits a new source that is all one season.
   * Season 2 never fits a chapter without season: «S02E01» does not go to «Episode 1».
   */
  const seasonsMatch = (old: number | undefined, neu: number | undefined) =>
    old === neu || (old === undefined && (neu === 1 || neu === onlySeason)) || (neu === undefined && old === 1);

  const candidates = (index: Map<string, Indexed[]>, id: Identity) => (index.get(classKey(id)) ?? []).filter((c) => seasonsMatch(id.season, c.id.season));

  const resolve = (item: Numbered, id: Identity = identify(item)): Indexed | undefined => {
    const numbered = id.n >= 0 && !id.weak;
    if (numbered && id.sure) {
      const hit = candidates(sure, id)[0];
      if (hit) return hit;
      // «Episode 13» from a source without seasons → the one chapter numbered 13 across seasons («S02E01»).
      const across = id.season === undefined ? absolute.get(classKey(id)) : undefined;
      if (across?.length === 1) return across[0];
    }
    const named = byName.get(nameKey(item.name ?? item.itemName ?? ''));
    if (named) {
      const contradicts =
        id.sure && named.id.sure && id.n >= 0 && named.id.n >= 0 && (classKey(id) !== classKey(named.id) || !seasonsMatch(id.season, named.id.season));
      if (!contradicts) return named;
    }
    if (!numbered) return undefined;
    if (id.sure) {
      const loose = candidates(guessed, id);
      return loose.length === 1 ? loose[0] : undefined;
    }
    return candidates(guessed, id).length ? undefined : candidates(sure, id)[0];
  };

  return { indexed, resolve, seasonsMatch };
}

/**
 * What makes two rows the same chapter for the reader: season, class and number, else the name. Uploads
 * of one chapter by several groups share it, so counts say «31 capítulos» and not «60».
 */
const chapterKey = (id: Identity, name: string, url: string) => (id.n >= 0 && id.sure ? `${id.season ?? 1}|${classKey(id)}` : nameKey(name) || url);

/** How many different chapters / episodes a list has: several uploads of one count once. */
export function countChapters(list: ReadonlyArray<{ url: string } & Numbered>): number {
  return new Set(list.map((it) => chapterKey(identify(it), it.name ?? it.itemName ?? '', it.url))).size;
}

/** Of the chapters with saved progress (each counted once), how many the new source has. */
export interface Coverage {
  covered: number;
  total: number;
}

/**
 * Share of the saved chapters a source must have to be taken without looking further. Sources rarely
 * agree on extras and split chapters (10.5), so asking for all of them would search every source for
 * almost every title; a tenth missing is that noise, more is a source with holes (or, as with
 * official sites, only the first and last chapters). Any chapter left behind still sends the row to
 * review: this only decides when to stop searching.
 */
export const GOOD_COVERAGE = 0.9;

/** From 0 to 1. A title without saved progress has nothing to lose: 1. */
export const coverageRatio = (c: Coverage): number => (c.total > 0 ? c.covered / c.total : 1);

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
  /** The same in chapters instead of rows (see `Coverage`). */
  coverage: Coverage;
  /** Highest chapter number read in the old title (extras aside), or -1. */
  lastRead: number;
  /** Item URL of each old chapter → its chapter in the new source (bookmarks follow it). */
  urlMap: Map<string, string>;
}

/**
 * Maps the progress of the old title onto the chapters of the new one.
 *
 * - Each row finds its chapter like a bookmark does (see `chapterResolver`): same number in the same
 *   season and class, else same name; guessed numbers only when nothing contradicts them.
 * - `fillGaps` (what Mihon and Aniyomi do): every chapter of the new source numbered at or below the
 *   highest one read *in the same season* is marked read too, since sources split and number chapters
 *   differently. Only sure numbers of the main numbering count, on both sides: extras are neither
 *   inferred nor push the mark. Chapters that already have progress of their own are never touched by it.
 */
export function mapChapters(progress: readonly ProgressEntry[], target: readonly ChapterOrEpisode[], { fillGaps = true }: { fillGaps?: boolean } = {}): ChapterMapping {
  const { indexed, resolve, seasonsMatch } = chapterResolver(target);

  const real = new Map<string, ProgressMove>();
  const unmatched: ProgressEntry[] = [];
  const urlMap = new Map<string, string>();
  /** Old season (undefined: none) → highest sure episode read in it. */
  const readUpTo = new Map<number | undefined, number>();
  /** Chapter of the old title → whether any of its rows found its place. */
  const saved = new Map<string, boolean>();
  let matched = 0;
  let lastRead = -1;
  // Oldest first, so the last one read is written last and stays the latest in the history.
  for (const from of [...progress].sort((a, b) => a.updatedAt - b.updatedAt)) {
    // Only a sure number may mark earlier chapters read («1080p» must not read 1 079 episodes).
    const id = identify(from);
    if (from.completed && id.sure && !id.extra) {
      if (id.given > lastRead) lastRead = id.given;
      if (id.n > (readUpTo.get(id.season) ?? -1)) readUpTo.set(id.season, id.n);
    }
    const to = resolve(from, id)?.ch;
    const key = chapterKey(id, from.itemName, from.itemUrl);
    saved.set(key, Boolean(to) || Boolean(saved.get(key)));
    if (!to) {
      unmatched.push(from);
      continue;
    }
    matched++;
    urlMap.set(from.itemUrl, to.url);
    const prev = real.get(to.url);
    // Two old rows on one new chapter (duplicates by scanlator): finished wins, else the latest
    // (rows come oldest first). Everything is taken from the winner.
    if (prev?.completed && !from.completed) continue;
    real.delete(to.url);
    real.set(to.url, { from, to, completed: from.completed, position: from.position, total: from.total });
  }

  const inferred: Array<ProgressMove & { id: Identity }> = [];
  if (fillGaps && readUpTo.size) {
    const seen = new Set<string>();
    for (const { ch, id } of indexed) {
      if (id.n < 0 || !id.sure || id.extra || real.has(ch.url) || seen.has(ch.url)) continue;
      let upTo = -1;
      for (const [season, n] of readUpTo) if (n > upTo && seasonsMatch(season, id.season)) upTo = n;
      if (id.n > upTo) continue;
      seen.add(ch.url);
      inferred.push({ to: ch, completed: true, position: 0, total: 0, id });
    }
    inferred.sort((a, b) => (a.id.season ?? 1) - (b.id.season ?? 1) || a.id.n - b.id.n);
  }

  return {
    moves: [...inferred.map(({ id: _id, ...move }) => move), ...real.values()],
    matched,
    inferred: inferred.length,
    unmatched,
    coverage: { covered: [...saved.values()].filter(Boolean).length, total: saved.size },
    lastRead,
    urlMap,
  };
}

/**
 * The saved chapters that would not survive the migration, one row each, given the rows the new title
 * now stands for (`represented`, by item URL). A finished chapter is only safe if a finished row of it is.
 */
export function chaptersLeftBehind(progress: readonly ProgressEntry[], represented: ReadonlySet<string>): ProgressEntry[] {
  const groups = new Map<string, ProgressEntry[]>();
  for (const row of progress) {
    const key = chapterKey(identify(row), row.itemName, row.itemUrl);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  const lost: ProgressEntry[] = [];
  for (const rows of groups.values()) {
    const finished = rows.filter((row) => row.completed);
    const relevant = finished.length ? finished : rows;
    if (!relevant.some((row) => represented.has(row.itemUrl))) lost.push(relevant[0]);
  }
  return lost;
}

/**
 * Old chapter URL → new chapter URL for chapters known by number or name (bookmarks follow it).
 * `old` are the chapters of the old title: its source's list, or its saved progress. It resolves each
 * one exactly like `mapChapters` does. When one URL comes more than once (a progress row, then the same
 * chapter in the source's list), the first that finds a chapter wins: pass progress rows first and
 * a bookmark always follows its progress.
 */
export function mapChapterUrls(old: ReadonlyArray<{ url: string } & Numbered>, target: readonly ChapterOrEpisode[]): Map<string, string> {
  const { resolve } = chapterResolver(target);
  const out = new Map<string, string>();
  for (const ch of old) {
    if (out.has(ch.url)) continue;
    const to = resolve(ch);
    if (to) out.set(ch.url, to.ch.url);
  }
  return out;
}

/** Highest chapter number of a list, or -1. */
export function latestNumber(items: ReadonlyArray<{ number?: number; name?: string }>): number {
  return items.reduce((max, it) => Math.max(max, itemNumber(it)), -1);
}

/**
 * Whether a match has chapters past the last one read, for «Solo con capítulos nuevos». Unknown on
 * either side (-1: unnumbered chapters, or nothing read) keeps the title: it cannot be ruled out.
 */
export function hasNewChapters(latest: number, lastRead: number): boolean {
  if (!(latest >= 0) || !(lastRead >= 0)) return true;
  return latest > lastRead;
}

/**
 * Library titles that look like the same work as `title` (Mihon's duplicate check), best first.
 * Romanizations that differ a little («Koi o» / «Koi wo») count; other seasons, parts and editions
 * never do (`titleSimilarity` keeps them below `CONFIDENT_MATCH`). `self` is the title itself. Ties go
 * to the copy updated last.
 */
export function findDuplicates<E extends { mediaId: string; type: string; title: string; lastUpdatedAt?: number }>(
  entries: readonly E[],
  title: string,
  type: string,
  self: string,
): Array<{ entry: E; score: number }> {
  if (!title.trim()) return [];
  return entries
    .filter((e) => e.type === type && e.mediaId !== self)
    .map((entry) => ({ entry, score: titleSimilarity(entry.title, title) }))
    .filter((d) => d.score >= CONFIDENT_MATCH)
    // Equally alike: the one used last first.
    .sort((a, b) => b.score - a.score || (b.entry.lastUpdatedAt ?? 0) - (a.entry.lastUpdatedAt ?? 0));
}
