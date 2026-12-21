/** Text for local searches and initials. Pure, so `tests/text.test.mts` runs it in Node. */

const MARKS = /[\u0300-\u036f]/g;
/** Plain Latin: nothing to take apart, and by far the most common. */
const ASCII = /^[\0-\x7f]*$/;

/** Lower case and without accents: «Dragón» and «dragon» are the same search. */
export function fold(text: string): string {
  return ASCII.test(text) ? text.toLowerCase() : text.normalize('NFD').replace(MARKS, '').normalize('NFC').toLowerCase();
}

/** Whether any of `texts` contains `query`, which is already folded. An empty query matches everything. */
export function matchesFolded(query: string, ...texts: ReadonlyArray<string | undefined>): boolean {
  return !query || texts.some((text) => Boolean(text) && fold(text!).includes(query));
}

const segmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;

/** First character as people see it: an emoji is several code units, and some are several code points. */
export function initialOf(text: string): string {
  const clean = text.trim();
  if (!clean) return '?';
  const first = segmenter ? segmenter.segment(clean)[Symbol.iterator]().next().value?.segment : Array.from(clean)[0];
  return (first ?? '?').toUpperCase();
}
