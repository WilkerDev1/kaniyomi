/**
 * Dean Edwards' P.A.C.K.E.R. unpacker — the TS twin of Aniyomi's `lib/unpacker`.
 *
 * EN: Many hosts (Mixdrop, StreamWish, VidHide…) hide their player config in
 *     `eval(function(p,a,c,k,e,d){…}('payload',62,123,'word|list'.split('|')))`.
 *     The packer replaces every identifier with a base-N index into the word
 *     list. Unpacking is pure string work — we never `eval` remote code.
 *
 * ES: Muchos hosts ocultan la configuración del reproductor con este "packer".
 *     Lo desempaquetamos con sustitución de cadenas, SIN ejecutar código remoto.
 */

/** Matches the arguments of the packed function call. */
const PACKED_ARGS = /}\s*\(\s*'((?:[^'\\]|\\.)*)'\s*,\s*(\d+|\[\])\s*,\s*(\d+)\s*,\s*'((?:[^'\\]|\\.)*)'\.split\('\|'\)/s;

/** Returns true when the HTML/JS contains a packed script. */
export function isPacked(source: string): boolean {
  return /eval\(function\(p,a,c,k,e,[rd]\)/.test(source);
}

/** Unpacks the first packed script found in `source`, or returns null. */
export function unpack(source: string): string | null {
  const m = PACKED_ARGS.exec(source);
  if (!m) return null;
  const payload = m[1].replace(/\\'/g, "'").replace(/\\\\/g, '\\');
  const radix = m[2] === '[]' ? 62 : Number.parseInt(m[2], 10);
  const count = Number.parseInt(m[3], 10);
  const words = m[4].split('|');

  // Same base-N encoder the packer used: 0-9, a-z, then A-Z (for radix > 36).
  const encode = (n: number): string =>
    (n < radix ? '' : encode(Math.floor(n / radix))) +
    ((n = n % radix) > 35 ? String.fromCharCode(n + 29) : n.toString(36));

  const dictionary = new Map<string, string>();
  for (let i = count - 1; i >= 0; i--) {
    const key = encode(i);
    dictionary.set(key, words[i] || key);
  }
  return payload.replace(/\b\w+\b/g, (word) => dictionary.get(word) ?? word);
}

/** Unpacks *every* packed script in the page and joins the results. */
export function unpackAll(html: string): string {
  const chunks = html.split(/eval\(function\(p,a,c,k,e,[rd]\)/).slice(1);
  return chunks
    .map((chunk) => unpack(chunk))
    .filter((x): x is string => Boolean(x))
    .join('\n');
}
