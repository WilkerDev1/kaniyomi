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
    .replace(/×/g, ' x ')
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

/** A year of its own: «(2011)», «2011», but not part of a longer number. */
const YEAR = /(?<!\d)(?:19|20)\d{2}(?!\d)/;
const YEARS = new RegExp(YEAR.source, 'g');

/**
 * The number that ends a title by itself, as a sequel mark: «One Piece 2» → `season 2`. Read on the
 * title without bracketed notes; never when the title is only that number («86»), nor when the
 * number belongs to a season / part / volume word. A number that is part of the name keeps its mark on
 * both sides, so «Mob Psycho 100» still equals «Mob Psycho 100»; only one added to an otherwise
 * identical title tells them apart. Big numbers get `number N`, not a season.
 */
function trailingNumber(normalized: string): string | null {
  const m = /^(.*\S)\s+(\d+)$/.exec(normalized);
  // A year is a mark of its own, wherever it is (see `titleMarkers`).
  if (!m || MARKER_WORDS.test(m[1]) || YEAR.test(m[2])) return null;
  const n = Number.parseInt(m[2], 10);
  return n >= 1 && n <= 20 && !m[2].startsWith('0') ? `season ${n}` : `number ${m[2]}`;
}

/**
 * What tells apart seasons, parts and spin-offs of one work, even inside brackets: «Naruto
 * (Season 2)» → `season 2`; «Attack on Titan Final Season» → `season 99`; «Kaguya-sama III» → `season 3`;
 * «Rurouni Kenshin (第2期)» → `season 2`; «One Piece 2» → `season 2`; «One Piece [Oneshot]» → `oneshot`;
 * «… Movie» / «OVA» / «Special» → `movie` / `ova` / `special`. Editions too: «(Official Colored)» / «Full
 * Color» → `colored`, «Fan comic» / «Doujinshi» → `fan`, «(Pre-Serialization)» / «Pilot» → `pilot`, «Anthology», «Remake», «Novel». A season 1 mark is the same as none.
 * A year too, in brackets or not: «Hunter x Hunter (2011)» → `year 2011`.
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
  if (/\bpre ?serialization\b|\bpilot(?:o|\s+chapter)?\b|\bprototype\b/.test(t)) out.add('pilot');
  if (/\bantholog(?:y|ies)\b|\bantologia\b|アンソロジー/.test(t)) out.add('anthology');
  for (const w of ['movie', 'pelicula', 'film', 'ova', 'ona', 'special', 'especial', 'recap', 'spin off', 'spinoff', 'gaiden', 'novel', 'novela']) {
    if (new RegExp(`\\b${w}\\b`).test(t)) out.add(w === 'pelicula' || w === 'film' ? 'movie' : w === 'especial' ? 'special' : w === 'spinoff' ? 'spin off' : w === 'novela' ? 'novel' : w);
  }
  for (const [year] of t.matchAll(YEARS)) out.add(`year ${year}`);
  out.delete('season 1');
  out.delete('part 1');
  return [...out].sort();
}

/** Below every threshold that accepts a match without asking. */
const DIFFERENT_INSTALMENT = 0.75;

/** The same title romanized another way («Koi o» / «Koi wo»): safe to pick, but not «the same title». */
const ROMANIZED = 0.95;
/** Alike but not the same: a word or a letter more is often another work, so it never gets past this without asking. */
const ALIKE = 0.8;

/** Whether both read the same, bracketed notes included: with `titleSimilarity` 1 they may still differ in them. */
export const sameText = (a: string, b: string): boolean => basic(a) === basic(b);

/** «!», «!!» at the end tell seasons apart («K-On!» / «K-On!!»), when both titles have them. */
const endMarks = (title: string) => /[!?！？]+$/.exec(stripBrackets(title).trim())?.[0].normalize('NFKC') ?? '';

/**
 * How alike two titles are, from 0 to 1. 1 means the same title once case, accents, punctuation,
 * spacing and bracketed notes are ignored («Yanisuu» = «Yani Suu»). Only that, or the same title
 * romanized another way, reaches `CONFIDENT_MATCH`: a word, a letter or a year of difference («Dragon
 * Ball Z», «Black Lover», «(2011)») is for the user to judge. Two instalments of one work («Season 2» vs.
 * none, «Movie», «Part 2», «第3期», «Oneshot», «Title 2»…) never score above 0.75.
 */
export function titleSimilarity(a: string, b: string): number {
  const base = baseSimilarity(a, b);
  const ma = titleMarkers(a).join('|');
  const mb = titleMarkers(b).join('|');
  const ea = endMarks(a);
  const eb = endMarks(b);
  if (ma !== mb || (ea && eb && ea !== eb)) return Math.min(base, DIFFERENT_INSTALMENT);
  // Same instalment written two ways («II» / «2nd Season»): compare what is left without it.
  return ma ? Math.max(base, baseSimilarity(withoutMarkers(a), withoutMarkers(b))) : base;
}

/** The title without its season / part words (see `titleMarkers`). */
function withoutMarkers(title: string): string {
  return normalizeTitle(title)
    .replace(YEARS, ' ')
    .trim()
    // Only what `titleMarkers` reads as a sequel: the «X» of «Mega Man X» is part of the name.
    .replace(/(?:^|\s)(?:ii|iii|iv|vi|vii|viii|ix|xi|xii|\d+)$/, (m, offset: number, s: string) => (MARKER_WORDS.test(s.slice(0, offset)) ? m : ' '))
    .replace(new RegExp(`\\b(?:season|temporada|saison|staffel|cour|s|part|parte|partie)\\s*(?:\\d+|${ROMAN_RE})\\b`, 'g'), ' ')
    .replace(/\b(?:\d+(?:st|nd|rd|th|a|ra|da)|first|second|third|fourth|fifth|final)\s+(?:season|temporada)\b/g, ' ')
    .replace(/第\s*(?:\d+|[一二三四五六七八九十]+)\s*[期季部]|シーズン\s*\d+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** A word that may be romanized Japanese: only syllables it can have («kyoujin», not «bisque»). */
const JAPANESE_WORD = /^(?:(?:tch|cch|ssh|tts|ch|sh|ts|dz|[kgnhbpmrjtdsz]y|kky|ppy|kk|ss|tt|pp|mm|[kgsztdnhbpmyrwjfc])?[aeiou]|n(?![aeiou])|m(?=[bmp]))+$/;

/** One spelling for the usual romanizations of a word: «wo» = «o», «kyoujin» = «kyojin», «shimmai» = «shinmai». */
function romanized(word: string): string {
  if (word in ROMAN || !JAPANESE_WORD.test(word)) return word;
  if (word === 'wo') return 'o';
  if (word === 'ha') return 'wa';
  if (word === 'he') return 'e';
  return word
    .replace(/[ct]ch/g, 'tch')
    .replace(/m(?=[bmp])/g, 'n')
    .replace(/chi/g, 'ti')
    .replace(/ch/g, 'ty')
    .replace(/shi/g, 'si')
    .replace(/sh/g, 'sy')
    .replace(/tsu/g, 'tu')
    .replace(/dz?u/g, 'zu')
    .replace(/ji/g, 'zi')
    .replace(/jy?/g, 'zy')
    .replace(/fu/g, 'hu')
    .replace(/o[ou]/g, 'o')
    .replace(/([aeiu])\1/g, '$1');
}

/** Shorter ones are too easy to mistake: «Mao» and «Maou» are two works. */
const MIN_ROMANIZED = 8;
const romanizedTitle = (normalized: string) => normalized.split(' ').map(romanized).join('');

function baseSimilarity(a: string, b: string): number {
  const x = normalizeTitle(a);
  const y = normalizeTitle(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  const cx = x.replace(/ /g, '');
  const cy = y.replace(/ /g, '');
  if (cx === cy) return SAME_TITLE;
  const rx = romanizedTitle(x);
  if (rx.length >= MIN_ROMANIZED && rx === romanizedTitle(y)) return ROMANIZED;
  const alike = Math.max(editRatio(cx, cy), 0.97 * wordOverlap(x, y));
  // Squeezed, not cut, so the most alike still comes first.
  return alike > ALIKE ? ALIKE + (alike - ALIKE) * 0.2 : alike;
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
const NOISE = /\b(?:\d{3,4}p|[xh]\.?26[45]|(?:19|20)\d{2}|(?:vol(?:umen|ume)?|tom[oe]|season|temporada|s)\.?\s*\d+|\d+(?:st|nd|rd|th|ª|º|a|ra|da)?\s+(?:season|temporada))\b/gi;
/** Chapters outside the main numbering: extras, specials, omakes, OVAs, side stories. */
const EXTRA_IN_NAME = /(?<![\p{L}\p{N}])(?:extras?|specials?|especial(?:es)?|omake|ova|oad|ona|side[\s_-]*stor(?:y|ies)|bonus|gaiden|spin[\s_-]*off)(?![\p{L}\p{N}])/iu;

/** «Vol. 3», «Volumen 3», «Tomo 3», «Tome 3», «第3巻». */
const VOLUME = /(?<![\p{L}\p{N}])(?:vol(?:umen|ume)?|tom[oe])\s*\.?\s*(\d+(?:[.,]\d+)?)|第?\s*(\d+)\s*巻/iu;
/** A chapter number right after the volume: «Tomo 3 - 12», «Vol.3 12: El final». Not «Tomo 3-4» nor «Tomo 3: Los 7 pecados». */
const AFTER_VOLUME = /^(?:\s+[-–—]\s+|\s+)(\d+(?:[.,]\d+)?)\s*(?:$|[:(\[–—-])/;

type Numbered = { number?: number; itemNumber?: number; name?: string; itemName?: string; mediaTitle?: string };

/** What a chapter name says, parsed once. */
interface ParsedName {
  /** Labelled number («Capítulo 7», «S02E03.5» → 3.5) and where its label starts. */
  labelled?: { n: number; at: number };
  /** The season it belongs to, when the name gives one. */
  season?: number;
  /** The chapter comes first («Capítulo 45 - Temporada 2»), as in lists that never start their numbers again. */
  seasonLast: boolean;
  /** «S02E03»: the number is always the one inside the season. */
  seasonEpisode: boolean;
  volume?: number;
  /** The name has a volume and no chapter: «Tomo 3», «Vol. 3: El rey». */
  volumeOnly: boolean;
  /** A lone number left once labels, times, resolutions, years and volumes are removed (the last one). */
  guess?: number;
  /** More than one such number was left: the guess is a coin flip. */
  guessAmbiguous: boolean;
  /** An extra / special / omake / OVA / side story, not a chapter of the main numbering. */
  extra: boolean;
}

const blank = (m: string) => ' '.repeat(m.length);
const toNumber = (raw: string) => Number(raw.replace(',', '.'));

const EXTRAS_IN_NAME = new RegExp(EXTRA_IN_NAME.source, 'giu');
/** Cheap look before `EXTRA_IN_NAME`: almost no name has any of these. */
const MAY_BE_EXTRA = /extra|spec|omake|ova|oad|ona|side|bonus|gaiden|spin/i;
const findExtra = (name: string) => (MAY_BE_EXTRA.test(name) ? EXTRA_IN_NAME.exec(name) : null);

/** Where a word for an extra is, leaving out the title of the work («The Novel's Extra - Chapter 5»). */
function extraIndex(name: string, titles: readonly string[]): number | undefined {
  const first = findExtra(name)?.index;
  if (first === undefined || !titles.length) return first;
  const lower = name.toLowerCase();
  const inTitle = titles.map((t) => [lower.indexOf(t), t.length]).filter(([at]) => at >= 0);
  for (const m of name.matchAll(EXTRAS_IN_NAME)) if (!inTitle.some(([at, length]) => m.index >= at && m.index < at + length)) return m.index;
  return undefined;
}

/** `needGuess`: also look for an unlabelled number (only worth it when the source gave none). */
function parseName(raw: string, needGuess = true, titles: readonly string[] = []): ParsedName {
  const name = raw.includes(':') ? raw.replace(TIMESTAMP, ' ') : raw;
  let labelled: ParsedName['labelled'];
  let season: number | undefined;
  let seasonLast = false;
  const se = SEASON_EPISODE.exec(name);
  if (se) {
    season = Number(se[1]);
    labelled = { n: toNumber(se[2]), at: se.index };
  } else {
    const sw = /season|temporada|saison|staffel/i.test(name) ? SEASON_IN_NAME.exec(name) : null;
    if (sw) season = Number(sw[1] ?? sw[2]);
    // Blanked (same length, so positions hold): resolutions, and the season phrase, so «Season 2 - Ep 3» reads 3 and not the 2.
    const cleaned = name.replace(/\b\d{3,4}p\b/gi, blank);
    const label = NUMBER_IN_NAME.exec(sw ? cleaned.replace(sw[0], blank) : cleaned);
    if (label) labelled = { n: toNumber(label[1]), at: label.index };
    seasonLast = Boolean(sw && label && label.index < sw.index);
  }
  const vol = /vol|tom|巻/i.test(name) ? VOLUME.exec(name) : null;
  if (vol && !labelled) {
    const at = vol.index + vol[0].length;
    const after = AFTER_VOLUME.exec(name.slice(at));
    if (after && !/^(?:19|20)\d{2}$/.test(after[1])) labelled = { n: toNumber(after[1]), at };
  }
  const left = needGuess && !labelled ? (name.replace(NOISE, ' ').match(/\d+(?:[.,]\d+)?/g) ?? []) : [];
  const extraAt = extraIndex(name, titles);
  // «Extra 2», «Omake», «Especial 1080p» are extras; «Capítulo 10: Special training» is chapter 10.
  const extra = extraAt !== undefined && (!labelled || extraAt < labelled.at);
  // «One Piece 12 (Vol. 3)» without a number from the source: 12 may be the chapter, so it is not volume 3.
  const numberBefore = Boolean(vol && left.length && /\d/.test(name.slice(0, vol.index).replace(NOISE, ' ')));
  return {
    labelled: labelled && Number.isFinite(labelled.n) ? labelled : undefined,
    season: season && season > 0 ? season : undefined,
    seasonLast,
    seasonEpisode: Boolean(se),
    volume: vol ? toNumber(vol[1] ?? vol[2]) : undefined,
    volumeOnly: Boolean(vol) && !labelled && !extra && !numberBefore,
    guess: left.length ? toNumber(left[left.length - 1]) : undefined,
    guessAmbiguous: left.length > 1,
    extra,
  };
}

/**
 * The chapter / episode number and how sure it is: the one the source gave, or the labelled one in
 * the name («Vol.2 Capítulo 10.5» → 10.5, «S02E03» → 3) are `sure`; a lone number left in the name
 * once times, resolutions, years and volumes are removed is not. -1 when there is none. A source that
 * gives the volume or the season as the number («Tomo 3 Capítulo 12» → 3, as Android's parser does) is
 * corrected by the name.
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
  const { labelled } = parsed;
  if (hasGiven(item)) {
    const given = givenNumber(item) as number;
    return { n: labelled && (given === parsed.volume || given === parsed.season) ? labelled.n : given, sure: true, ...meta };
  }
  if (labelled) return { n: labelled.n, sure: true, ...meta };
  if (parsed.volumeOnly) return { n: parsed.volume as number, sure: true, ...meta };
  if (parsed.guess !== undefined && Number.isFinite(parsed.guess)) return { n: parsed.guess, sure: false, ...meta };
  return { n: -1, sure: false, ...meta };
}

/** The chapter / episode number (see `itemNumberInfo`), or -1. */
export function itemNumber(item: Numbered): number {
  return itemNumberInfo(item).n;
}

/**
 * Who a chapter is when matching: its class, season, volume and number within it.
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
  /** Chapter of the main numbering, extra, or a whole volume («Tomo 3»). Each only meets its own. */
  kind: 'm' | 'x' | 'v';
  volume?: number;
  /** The volume its number belongs to, when numbers start again in each one; 1 in any other list. */
  vol: number;
  /** `itemNumberInfo().n`: the number as the source gives it (absolute across seasons, maybe). */
  given: number;
  /** Its number across seasons, when it is known (see `numberAcross`). */
  across?: number;
}

function identify(item: Numbered, titles: readonly string[]): { id: Identity; parsed: ParsedName } {
  const parsed = parseName(item.name ?? item.itemName ?? '', !hasGiven(item), titles);
  const info = numberInfo(item, parsed);
  const n = parsed.season !== undefined && parsed.labelled ? parsed.labelled.n : info.n;
  return {
    id: {
      n,
      sure: info.sure,
      weak: !info.sure && parsed.guessAmbiguous,
      season: parsed.season,
      // «Tomo 3» numbered 25 by its source is chapter 25.
      kind: parsed.extra ? 'x' : parsed.volumeOnly && info.n === parsed.volume ? 'v' : 'm',
      volume: parsed.volume,
      vol: 1,
      given: info.n,
    },
    parsed,
  };
}

/** Exact enough that 10.001 and 10.004 stay two chapters, loose enough that float noise does not split one. */
const numberKey = (n: number) => String(Math.round(n * 1e6) / 1e6);
const classKey = (id: Identity, n = id.n) => `${id.kind}|${id.vol}|${numberKey(n)}`;
const nameKey = (s: string) => basic(s);

const push = <K, V>(map: Map<K, V[]>, key: K, value: V) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

/**
 * The titles, among those known, that hold a word for extras («The Novel's Extra», «… Gaiden»), lowercase.
 * A list whose chapters mostly start with the same words up to one says its own («X Gaiden - Capítulo 3»):
 * sources write the title their way. One word alone («Extra - Capítulo 3») is not a title.
 */
function titlesWithExtra(items: readonly Numbered[], known: readonly string[]): string[] {
  const several = (t: string) => EXTRA_IN_NAME.test(t) && basic(t).includes(' ');
  const out = new Set([...known, ...new Set(items.map((it) => it.mediaTitle ?? ''))].map((t) => t.trim().toLowerCase()).filter(several));
  const starts = new Map<string, number>();
  for (const it of items) {
    const name = it.name ?? it.itemName ?? '';
    const m = findExtra(name);
    if (!m || !NUMBER_IN_NAME.test(name.slice(m.index + m[0].length))) continue;
    const start = name.slice(0, m.index + m[0].length).trim().toLowerCase();
    if (!/\d/.test(start) && several(start)) starts.set(start, (starts.get(start) ?? 0) + 1);
  }
  for (const [start, times] of starts) if (times >= 3 && times > items.length / 2) out.add(start);
  return [...out];
}

/** Whether chapter numbers start again in each volume; `unknown` when the names do not tell. */
type Volumes = 'restart' | 'straight' | 'unknown';

function volumeNumbering(ids: readonly Identity[]): Volumes {
  const byVolume = new Map<number, Set<number>>();
  for (const id of ids) {
    if (id.kind !== 'm' || !id.sure || id.volume === undefined || id.n < 0) continue;
    const numbers = byVolume.get(id.volume);
    if (numbers) numbers.add(id.n);
    else byVolume.set(id.volume, new Set([id.n]));
  }
  const volumes = [...byVolume].sort((a, b) => a[0] - b[0]);
  if (!volumes.length) return 'unknown';
  // The 1st chapter of volume 2 cannot be chapter 1 of the work.
  if (volumes.length === 1) return Math.max(...volumes[0][1]) < volumes[0][0] ? 'restart' : 'unknown';
  // One upload with the wrong volume must not decide: the ends are left out when there are enough numbers.
  const ends = volumes.map(([, numbers]) => {
    const sorted = [...numbers].sort((a, b) => a - b);
    const skip = sorted.length >= 4 ? 1 : 0;
    return { low: sorted[skip], high: sorted[sorted.length - 1 - skip] };
  });
  const again = ends.slice(1).filter((v, i) => v.low < ends[i].high || v.low <= ends[i].low).length;
  return again * 2 >= volumes.length - 1 ? 'restart' : 'straight';
}

/** «Capítulo 45 - Temporada 2», alone: no first season is that short, so 45 counts from the beginning. */
const LONGER_THAN_A_SEASON = 25;

/** Sets the number each chapter has across seasons, when something says it; a number inside its season never passes for it. */
function numberAcross(list: ReadonlyArray<{ id: Identity; parsed: ParsedName }>): void {
  const ends = new Map<number, { min: number; max: number }>();
  for (const { id, parsed } of list) {
    if (id.kind !== 'm' || !id.sure || id.season === undefined || !parsed.labelled) continue;
    const e = ends.get(id.season);
    ends.set(id.season, { min: Math.min(e?.min ?? id.n, id.n), max: Math.max(e?.max ?? id.n, id.n) });
  }
  /** Seasons whose numbers go on from the one before, instead of starting again. */
  const continued = new Set<number>();
  for (const [season, { min }] of ends) {
    const before = [...ends].filter(([s]) => s < season).map(([, e]) => e.max);
    if (before.length && min > Math.max(...before) && min > 10 * (season - 1)) continued.add(season);
  }
  for (const { id, parsed } of list) {
    if (!id.sure || id.n < 0) continue;
    if (id.season === undefined || id.season === 1) id.across = id.n;
    else if (numberKey(id.given) !== numberKey(id.n)) id.across = id.given;
    else if (parsed.seasonEpisode || !parsed.labelled) continue;
    else if (continued.has(id.season) || (![...ends.keys()].some((s) => s < (id.season as number)) && parsed.seasonLast && id.n > LONGER_THAN_A_SEASON * (id.season - 1)))
      id.across = id.n;
  }
}

/** Every chapter of a list. Together, since part of what a number means only shows in the whole list. */
function identifyAll(items: readonly Numbered[], titles: readonly string[] = []): { ids: Identity[]; volumes: Volumes } {
  const withExtra = titlesWithExtra(items, titles);
  const list = items.map((it) => identify(it, withExtra));
  const ids = list.map((it) => it.id);
  numberAcross(list);
  const volumes = volumeNumbering(ids);
  if (volumes === 'restart') byVolume(ids);
  return { ids, volumes };
}

const byVolume = (ids: readonly Identity[]) => {
  for (const id of ids) {
    if (id.kind === 'v') continue;
    id.vol = id.volume ?? 1;
    // Past the first volume, its number says nothing about its place in the work.
    if (id.vol !== 1) id.across = undefined;
  }
};

const goesOn = (id: Identity) => id.season !== undefined && id.season > 1 && id.across === id.n;
/** One season numbered from its start and the other from the beginning of the work: the same number is not the same chapter. */
const sameNumbering = (a: Identity, b: Identity) => {
  return a.season === undefined || b.season === undefined || goesOn(a) === goesOn(b);
};

interface Indexed {
  ch: ChapterOrEpisode;
  id: Identity;
}

/**
 * The one way an old chapter finds its chapter in the new source, shared by progress (`mapChapters`)
 * and bookmarks (`mapChapterUrls`), so a chapter with both never lands on two different chapters.
 *
 * 1. Sure number: same class (chapter / extra / volume), same number, compatible season (see `seasonsMatch`)
 *    and, when numbers start again in each volume, same volume.
 * 2. The number across seasons, when one side has no season or both have the same: «Episode 13» → «S02E01»
 *    numbered 13, «[Season 2] Ep. 5» numbered 45 → «Chapter 45». Only if a single chapter has it.
 * 3. Same name, unless both sides carry sure numbers (or seasons) that disagree: «Final» numbered 25
 *    is not «Final» numbered 12.
 * 4. Guessed numbers — conservative rule: a guess is only taken when nothing contradicts it. It comes
 *    after the name (a chapter with the same name wins), never meets another guess, never crosses
 *    classes or seasons, and is dropped when the name held more than one stray number («Kingdom 2 - 45»).
 *    An old guess takes the first sure chapter with that number, unless the new source also has a
 *    guessed chapter claiming it. A sure old number may land on a guessed one in the new source only when
 *    it is the single chapter with that number and none is sure.
 */
function chapterResolver(old: readonly Numbered[], target: readonly ChapterOrEpisode[], titles: readonly string[] = []) {
  const from = identifyAll(old, titles);
  const to = identifyAll(target, [...titles, ...new Set(old.map((it) => it.mediaTitle ?? ''))]);
  // One list alone may not show that its numbers start again («Tomo 2 Capítulo 3» is all that was read): the other tells.
  if (from.volumes === 'restart' && to.volumes === 'unknown') byVolume(to.ids);
  if (to.volumes === 'restart' && from.volumes === 'unknown') byVolume(from.ids);

  const sure = new Map<string, Indexed[]>();
  const guessed = new Map<string, Indexed[]>();
  const byName = new Map<string, Indexed>();
  /** By the number across seasons (S02E01 numbered 13). */
  const across = new Map<string, Indexed[]>();
  const seasons = new Set<number>();
  let seasonless = false;
  let numberedAcross = false;
  const indexed: Indexed[] = target.map((ch, i) => ({ ch, id: to.ids[i] }));
  for (const it of indexed) {
    const { id } = it;
    if (id.season === undefined) seasonless = true;
    else seasons.add(id.season);
    if (id.n >= 0 && !id.weak) push(id.sure ? sure : guessed, classKey(id), it);
    if (id.across !== undefined) {
      push(across, classKey(id, id.across), it);
      if (id.season !== undefined && id.season > 1) numberedAcross = true;
    }
    const k = nameKey(it.ch.name);
    if (k && !byName.has(k)) byName.set(k, it);
  }
  // A new source whose every chapter is in one same season («S02E01»…): an old chapter without season belongs
  // to it, unless its numbers across seasons say which one it is.
  const onlySeason = !seasonless && seasons.size === 1 && !numberedAcross ? [...seasons][0] : undefined;

  /**
   * Seasons are equal, or one side has none and the other is season 1 (most sources leave the first
   * season unnamed). An old chapter without season also fits a new source that is all one season.
   * Season 2 never fits a chapter without season: «S02E01» does not go to «Episode 1».
   */
  const seasonsMatch = (a: number | undefined, b: number | undefined) =>
    a === b || (a === undefined && (b === 1 || b === onlySeason)) || (b === undefined && a === 1);

  const candidates = (index: Map<string, Indexed[]>, id: Identity) =>
    (index.get(classKey(id)) ?? []).filter((c) => seasonsMatch(id.season, c.id.season) && sameNumbering(id, c.id));

  const resolve = (item: Numbered, id: Identity): Indexed | undefined => {
    const numbered = id.n >= 0 && !id.weak;
    if (numbered && id.sure) {
      const hit = candidates(sure, id)[0];
      if (hit) return hit;
      if (id.across !== undefined) {
        const same = (across.get(classKey(id, id.across)) ?? []).filter((c) => id.season === undefined || c.id.season === undefined || c.id.season === id.season);
        // Several uploads of it are one chapter.
        if (new Set(same.map((c) => `${c.id.season ?? ''}|${classKey(c.id)}`)).size === 1) return same[0];
      }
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

  return { indexed, oldIds: from.ids, resolve, seasonsMatch, volumesRestart: to.volumes === 'restart' };
}

/**
 * What makes two rows the same chapter for the reader: season, volume (when numbers start again in each),
 * class and number, else the name. Uploads of one chapter by several groups share it, so counts say «31
 * capítulos» and not «60».
 */
const chapterKey = (id: Identity, name: string, url: string) => (id.n >= 0 && id.sure ? `${id.season ?? 1}|${classKey(id)}` : nameKey(name) || url);

/** How many different chapters / episodes a list has: several uploads of one count once. */
export function countChapters(list: ReadonlyArray<{ url: string } & Numbered>): number {
  const { ids } = identifyAll(list);
  return new Set(list.map((it, i) => chapterKey(ids[i], it.name ?? it.itemName ?? '', it.url))).size;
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
 *   Volumes read mark earlier volumes, never chapters. When only one side names seasons, the number across
 *   them counts instead (see `Identity.across`).
 *
 * `old` (the list of the old source) and `titles` (names of the work) only help to understand the names.
 */
export function mapChapters(
  progress: readonly ProgressEntry[],
  target: readonly ChapterOrEpisode[],
  { fillGaps = true, old = [], titles }: { fillGaps?: boolean; old?: readonly ChapterOrEpisode[]; titles?: readonly string[] } = {},
): ChapterMapping {
  const { indexed, oldIds, resolve, seasonsMatch, volumesRestart } = chapterResolver([...progress, ...old], target, titles);
  const idOf = new Map(progress.map((p, i) => [p, oldIds[i]]));

  const real = new Map<string, ProgressMove>();
  const unmatched: ProgressEntry[] = [];
  const urlMap = new Map<string, string>();
  /** Highest sure chapter read, for each class, season and volume. */
  const readUpTo = new Map<string, Identity>();
  /** Highest number across seasons read in chapters without season, and in those that name one. */
  const readAcross = { plain: -1, seasoned: -1 };
  /** Chapter of the old title → whether any of its rows found its place. */
  const saved = new Map<string, boolean>();
  const finished: Identity[] = [];
  let matched = 0;
  // Oldest first, so the last one read is written last and stays the latest in the history.
  for (const from of [...progress].sort((a, b) => a.updatedAt - b.updatedAt)) {
    // Only a sure number may mark earlier chapters read («1080p» must not read 1 079 episodes).
    const id = idOf.get(from) as Identity;
    if (from.completed && id.sure && id.kind !== 'x') {
      finished.push(id);
      const group = `${id.kind}|${id.season ?? ''}|${id.vol}`;
      if (id.n > (readUpTo.get(group)?.n ?? -1)) readUpTo.set(group, id);
      if (id.kind === 'm' && id.across !== undefined) {
        const side = id.season === undefined ? 'plain' : 'seasoned';
        readAcross[side] = Math.max(readAcross[side], id.across);
      }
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
    const marks = [...readUpTo.values()];
    const isRead = (id: Identity) =>
      marks.some(
        (mark) =>
          mark.kind === id.kind &&
          seasonsMatch(mark.season, id.season) &&
          sameNumbering(mark, id) &&
          (mark.vol === id.vol ? id.n <= mark.n : volumesRestart && id.volume !== undefined && id.vol < mark.vol),
      ) ||
      (id.kind === 'm' && id.vol === 1 && id.across !== undefined && id.across <= (id.season === undefined ? readAcross.seasoned : readAcross.plain));
    const seen = new Set<string>();
    for (const { ch, id } of indexed) {
      if (id.n < 0 || !id.sure || id.kind === 'x' || real.has(ch.url) || seen.has(ch.url) || !isRead(id)) continue;
      seen.add(ch.url);
      inferred.push({ to: ch, completed: true, position: 0, total: 0, id });
    }
    inferred.sort((a, b) => (a.id.season ?? 1) - (b.id.season ?? 1) || a.id.vol - b.id.vol || a.id.n - b.id.n);
  }

  return {
    moves: [...inferred.map(({ id: _id, ...move }) => move), ...real.values()],
    matched,
    inferred: inferred.length,
    unmatched,
    coverage: { covered: [...saved.values()].filter(Boolean).length, total: saved.size },
    lastRead: highest(finished),
    urlMap,
  };
}

/** Volumes hardly ever have more chapters: past it, a number counts from the beginning of the work. */
const LONGER_THAN_A_VOLUME = 20;

/**
 * Whether only the list of the old source can tell if its numbers start again in each volume: «Tomo 2 Capítulo 3» is
 * all that was read, and the new source does not show it either (see `chapterResolver`).
 */
export function needsOldList(progress: readonly ProgressEntry[], target: readonly ChapterOrEpisode[]): boolean {
  const from = identifyAll(progress);
  const later = from.ids.filter((id) => id.kind === 'm' && id.sure && id.volume !== undefined && id.volume > 1);
  if (!later.length || from.volumes === 'restart' || later.some((id) => id.n > LONGER_THAN_A_VOLUME)) return false;
  return identifyAll(target).volumes !== 'restart';
}

/**
 * The saved chapters that would not survive the migration, one row each, given the rows the new title
 * now stands for (`represented`, by item URL). A finished chapter is only safe if a finished row of it is.
 */
export function chaptersLeftBehind(progress: readonly ProgressEntry[], represented: ReadonlySet<string>): ProgressEntry[] {
  const groups = new Map<string, ProgressEntry[]>();
  const ids = identifyAll(progress).ids;
  for (const [i, row] of progress.entries()) {
    const key = chapterKey(ids[i], row.itemName, row.itemUrl);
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
export function mapChapterUrls(old: ReadonlyArray<{ url: string } & Numbered>, target: readonly ChapterOrEpisode[], titles?: readonly string[]): Map<string, string> {
  const { oldIds, resolve } = chapterResolver(old, target, titles);
  const out = new Map<string, string>();
  for (const [i, ch] of old.entries()) {
    if (out.has(ch.url)) continue;
    const to = resolve(ch, oldIds[i]);
    if (to) out.set(ch.url, to.ch.url);
  }
  return out;
}

/** Highest number of the chapters; of the volumes when there are no chapters; -1 without numbers. */
function highest(ids: readonly Identity[]): number {
  const max = (kinds: string) => ids.reduce((m, id) => (kinds.includes(id.kind) ? Math.max(m, id.across ?? id.given) : m), -1);
  const chapters = max('m');
  return chapters >= 0 ? chapters : max('v');
}

/** Highest chapter number of a list (extras only when there is nothing else), or -1. */
export function latestNumber(items: readonly Numbered[]): number {
  const { ids } = identifyAll(items);
  const latest = highest(ids);
  return latest >= 0 ? latest : ids.reduce((m, id) => Math.max(m, id.given), -1);
}

/**
 * `latestNumber` of a match, to set against the last chapter read (`hasNewChapters`); -1, «unknown», when
 * the two do not count the same way: volumes and chapters, or numbers that start again in each volume
 * or season.
 */
export function comparableLatest(chapters: readonly ChapterOrEpisode[], progress: readonly ProgressEntry[]): number {
  const counts = [identifyAll(chapters), identifyAll(progress)].map(({ ids, volumes }) => {
    const main = ids.filter((id) => id.kind === 'm' && id.sure);
    const local = main.some((id) => id.across === undefined) && new Set(main.map((id) => id.season ?? 1)).size > 1;
    return { whole: volumes !== 'restart' && !local, kind: main.length ? 'm' : ids.some((id) => id.kind === 'v') ? 'v' : null };
  });
  const [a, b] = counts;
  if (!a.whole || !b.whole || (a.kind && b.kind && a.kind !== b.kind)) return -1;
  return latestNumber(chapters);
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
 * The same title romanized another way («Koi o» / «Koi wo») counts; other seasons, parts, years and
 * editions, or a title with a word more, never do (`titleSimilarity` keeps them below `CONFIDENT_MATCH`). `self` is the title itself. Ties go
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
