/**
 * Finds and masks secrets in URLs and free text. A mirror of `src-tauri/src/diagnostics/mask.rs`:
 * the same steps in the same order, checked with the same vectors (`tests/diagnostics-vectors.json`).
 * The reasons for each rule are explained there; change both or neither.
 *
 * Scanners instead of regular expressions: this runs on the UI thread, where a backtracking
 * pattern takes 80 ms on an 8 KB `a.a.a…`. Every scan is linear.
 */

/** What is examined of a text, in characters. */
const MAX_INPUT = 8192;
const MAX_NAME = 64;
const MAX_DEPTH = 3;
const MASK = '***';
const RANDOM_CHARS = 24;

/** Indexable by character: the string itself, or its code points when it has astral ones. */
type Chars = string | string[];
const ASTRAL_RE = /[\ud800-\udfff]/;
const chars = (s: string): Chars => (ASTRAL_RE.test(s) ? Array.from(s) : s);
const text = (t: Chars): string => (typeof t === 'string' ? t : t.join(''));
const slice = (t: Chars, from: number, to = t.length): string => text(t.slice(from, to));
const lengthOf = (s: string): number => chars(s).length;

/** Half an emoji cannot be written as UTF-8: the core would refuse the whole batch. */
const LONE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(^|[^\ud800-\udbff])[\udc00-\udfff]/g;
export function wellFormed(s: string): string {
  if (!ASTRAL_RE.test(s)) return s;
  let out = s;
  // Twice: two halves in a row share the character in front.
  for (let i = 0; i < 2; i++) out = out.replace(LONE_RE, (_, before?: string) => `${before ?? ''}\ufffd`);
  return out;
}

/** Without any of `set` at the ends. `/[…]+$/` is quadratic on a long run of spaces in the middle. */
export function trimChars(s: string, set: string): string {
  let [from, to] = [0, s.length];
  while (from < to && set.includes(s[from])) from++;
  while (to > from && set.includes(s[to - 1])) to--;
  return s.slice(from, to);
}

/** At most `max` characters, the mark of the cut included; never splits an emoji. */
export function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  const t = chars(s);
  return t.length <= max ? s : `${slice(t, 0, Math.max(0, max - 1))}…`;
}

const code = (c: string | undefined): number => (c === undefined ? -1 : c.charCodeAt(0));
const isWs = (c: string | undefined): boolean => c !== undefined && ' \t\r\n\v\f\u00a0'.includes(c);
const isDigit = (c: string | undefined): boolean => code(c) >= 48 && code(c) <= 57;
const isUpper = (c: string | undefined): boolean => code(c) >= 65 && code(c) <= 90;
const isLower = (c: string | undefined): boolean => code(c) >= 97 && code(c) <= 122;
const isAlpha = (c: string | undefined): boolean => isUpper(c) || isLower(c);
const isAlnum = (c: string | undefined): boolean => isAlpha(c) || isDigit(c);
const isAccented = (c: string | undefined): boolean => code(c) >= 0xc0 && code(c) <= 0x24f;
const isLetter = (c: string | undefined): boolean => isAlpha(c) || isAccented(c);
/** `c` is one of `set`; both are BMP characters. */
const oneOf = (c: string | undefined, set: string): boolean => c !== undefined && c.length === 1 && set.includes(c);
const isName = (c: string | undefined): boolean => isAlnum(c) || oneOf(c, '_-.$') || isAccented(c);

function closing(c: string | undefined): string | undefined {
  switch (c) {
    case '"':
    case "'":
    case '`':
      return c;
    case '«':
      return '»';
    case '“':
      return '”';
    case '‘':
      return '’';
    default:
      return undefined;
  }
}

const lowerAscii = (c: string): string => (isUpper(c) ? c.toLowerCase() : c);
/** ASCII case does not matter. */
function startsWith(t: Chars, at: number, word: string): boolean {
  for (let i = 0; i < word.length; i++) {
    const c = t[at + i];
    if (c === undefined || lowerAscii(c) !== lowerAscii(word[i])) return false;
  }
  return true;
}

/* ───────────────────────── names ───────────────────────── */

function words(name: string): string[] {
  const t = chars(name);
  const out: string[] = [];
  let current = '';
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (!(isAlnum(c) || isAccented(c))) {
      if (current) out.push(current);
      current = '';
      continue;
    }
    if (isUpper(c) && current) {
      const prev = t[i - 1];
      if (isLower(prev) || isDigit(prev) || (isUpper(prev) && isLower(t[i + 1]))) {
        out.push(current);
        current = '';
      }
    }
    current += c.toLowerCase();
  }
  if (current) out.push(current);
  return out;
}

const SECRET_PARTS = [
  'token', 'secret', 'passw', 'passphrase', 'contrase', 'cookie', 'credential', 'credencial', 'bearer', 'jwt', 'signature', 'hmac',
  'clearance', 'session', 'sessid', 'csrf', 'xsrf', 'nonce', 'ticket', 'invite', 'verifier', 'cfduid',
];
const SECRET_WORDS = new Set(['pass', 'pwd', 'pswd', 'pw', 'pin', 'otp', 'totp', 'sid', 'sess', 'sig', 'clave', 'claves', 'jwe', 'jws']);
const NOT_KEYS = new Set(['monkey', 'donkey', 'turkey', 'hockey', 'jockey', 'whiskey', 'hotkey']);
const PLAIN_CODES = new Set([
  'status', 'error', 'http', 'country', 'lang', 'language', 'exit', 'response', 'zip', 'postal', 'result', 'reason', 'event', 'chapter',
  'episode', 'source', 'version',
]);
const COOKIE_NAMES = ['cf_bm', 'cf_chl', 'remember_web', 'remember_me', 'wordpress_logged', 'wordpress_sec'];

const isCode = (w: string[]): boolean => ['code', 'codigo', 'código'].includes(w[w.length - 1]);

function isSecret(w: string[]): boolean {
  if (isCode(w) && !w.some((p) => PLAIN_CODES.has(p))) return true;
  const joined = w.join('_');
  return (
    COOKIE_NAMES.some((c) => joined.includes(c)) ||
    w.some(
      (p) =>
        (p.includes('auth') && (!p.includes('author') || p.includes('authoriz') || p.includes('authoris'))) ||
        SECRET_PARTS.some((s) => p.includes(s)) ||
        SECRET_WORDS.has(p) ||
        (p.endsWith('key') && !NOT_KEYS.has(p)) ||
        (p.startsWith('ddg') && lengthOf(p) <= 6),
    )
  );
}

function wordsOf(name: string): string[] {
  const t = chars(name);
  return words(slice(t, Math.max(0, t.length - MAX_NAME)));
}

/** Names whose value is masked wherever they appear. */
export const isSensitiveName = (name: string): boolean => isSecret(wordsOf(name));

const PARAMS = new Set(['state', 'hash', 'st', 'policy', 'headers', 'username', 'email']);
/** Query, fragment and matrix parameters: also short names that only mean a signature there. */
export function isSensitiveParam(name: string): boolean {
  const w = wordsOf(name);
  return isSecret(w) || PARAMS.has(w.join('_')) || w.some((p) => p === 'md5' || p === 'sign' || p === 'verify' || p.startsWith('hdn'));
}

/** `access=<md5>` signs a URL; `access=public` does not. */
function isAccessKey(name: string, value: string): boolean {
  return value.length >= 32 && value.length <= 128 && words(name).pop() === 'access' && /^[0-9A-Fa-f]*$/.test(value) && /[0-9]/.test(value);
}

/** Looked at before the end of the value, which may be far. */
function startsHex(t: Chars, from: number): boolean {
  for (let i = from; i < from + 32; i++) if (!/^[0-9A-Fa-f]$/.test(t[i] ?? '')) return false;
  return true;
}

const isPlain = (value: string): boolean => ['', 'null', 'undefined', 'true', 'false', 'none', 'nan', '***'].includes(value.toLowerCase());

function isPlainCode(w: string[], value: string): boolean {
  if (!isCode(w) || !value) return false;
  if (/^[0-9]{1,3}$/.test(value)) return true;
  return w.length === 1 && value.length >= 5 && /^[A-Z0-9_]+$/.test(value) && (value.includes('_') || (value[0] === 'E' && !/[0-9]/.test(value)));
}

/* ───────────────────────── random-looking values ───────────────────────── */

function looksRandom(s: string): boolean {
  if (s.length < 16) return false;
  if (s.startsWith('eyJ') && /^[A-Za-z0-9\-_.+/=]*$/.test(s)) return true;
  let mixed = 0;
  let i = 0;
  while (i < s.length) {
    const start = i;
    let kinds = 0;
    for (; isAlnum(s[i]); i++) kinds |= isUpper(s[i]) ? 1 : isLower(s[i]) ? 2 : 4;
    if (kinds === 7) mixed += i - start;
    i++;
  }
  return mixed >= RANDOM_CHARS;
}

function extensionOf(s: string): string | undefined {
  const dot = s.lastIndexOf('.');
  const extension = dot < 0 ? '' : s.slice(dot);
  return /^\.[A-Za-z0-9]{1,5}$/.test(extension) ? extension : undefined;
}

function shorten(s: string): string {
  return `${slice(chars(s), 0, 4)}${MASK}${s.startsWith('eyJ') ? '' : (extensionOf(s) ?? '')}`;
}

/* ───────────────────────── URLs ───────────────────────── */

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { ignoreBOM: true });

function percentDecode(s: string, plus: boolean): string {
  if (!s.includes('%') && !(plus && s.includes('+'))) return s;
  const b = encoder.encode(s);
  const hex = (x: number | undefined): number => {
    const v = x === undefined ? NaN : parseInt(String.fromCharCode(x), 16);
    return Number.isNaN(v) ? -1 : v;
  };
  const out = new Uint8Array(b.length);
  let n = 0;
  for (let i = 0; i < b.length; i++) {
    if (b[i] === 0x25 && hex(b[i + 1]) >= 0 && hex(b[i + 2]) >= 0) {
      out[n++] = hex(b[i + 1]) * 16 + hex(b[i + 2]);
      i += 2;
    } else out[n++] = plus && b[i] === 0x2b ? 0x20 : b[i];
  }
  return decoder.decode(out.subarray(0, n));
}

function percentEncode(s: string): string {
  let out = '';
  for (const b of encoder.encode(s)) {
    const c = String.fromCharCode(b);
    out += b < 128 && (isAlnum(c) || '-_.~*:/?=@,'.includes(c)) ? c : `%${b.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

function cleanPair(pair: string, depth: number): string {
  const eq = pair.indexOf('=');
  if (eq < 0) return looksRandom(pair) ? shorten(pair) : pair;
  const name = pair.slice(0, eq);
  const raw = pair.slice(eq + 1);
  if (isPlain(raw)) return pair;
  if (isSensitiveParam(percentDecode(name, true)) || isAccessKey(name, raw)) return `${name}=${MASK}`;
  const value = percentDecode(raw, true);
  const cleaned = looksRandom(value) ? shorten(value) : depth < MAX_DEPTH ? mask(value, depth + 1) : value;
  return cleaned === value ? pair : `${name}=${percentEncode(cleaned)}`;
}

const cleanQuery = (query: string, depth: number): string =>
  query
    .split('&')
    .map((p) => cleanPair(p, depth))
    .join('&');

const KEY_PARENTS = new Set(['opds', 'webhook', 'webhooks', 'invite', 'verify', 'reset', 'rss', 'feed']);

function isKeySegment(s: string, named: boolean): boolean {
  const digits = s.replace(/[^0-9]/g, '').length;
  const long = lengthOf(s);
  const parts = s.split(/[-_]/);
  const slug = parts.length > 1 && parts.every((w) => /^[0-9]*$/.test(w) || !/[0-9]/.test(w));
  const version = /^v[0-9.]*$/.test(s);
  const file = long < 16 && extensionOf(s) !== undefined;
  if (slug || version || file || s.includes(MASK)) return false;
  return (long >= 16 && (named || digits > 0)) || (named && long >= 8 && digits > 0 && digits < long);
}

function cleanPath(path: string): string {
  let previous = '';
  const out: string[] = [];
  for (const segment of path.split('/')) {
    const [head, ...params] = segment.split(';');
    const decoded = percentDecode(head, false);
    const named = isSensitiveName(previous);
    const eq = head.indexOf('=');
    let cleaned: string;
    if (eq > 0 && !isPlain(head.slice(eq + 1)) && isSensitiveParam(percentDecode(head.slice(0, eq), false))) cleaned = `${head.slice(0, eq)}=${MASK}`;
    else if ((named || KEY_PARENTS.has(previous)) && isKeySegment(decoded, named)) cleaned = MASK;
    else cleaned = looksRandom(decoded) ? shorten(decoded) : head;
    for (const param of params) {
      const at = param.indexOf('=');
      const secret = at >= 0 && !isPlain(param.slice(at + 1)) && isSensitiveParam(param.slice(0, at));
      cleaned += `;${secret ? `${param.slice(0, at)}=${MASK}` : param}`;
    }
    previous = eq >= 0 ? '' : decoded.toLowerCase();
    out.push(cleaned);
  }
  return out.join('/');
}

const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]{0,19}$/;
const splitOnce = (s: string, by: string): [string, string | undefined] => {
  const at = s.indexOf(by);
  return at < 0 ? [s, undefined] : [s.slice(0, at), s.slice(at + 1)];
};

function cleanRef(raw: string, depth: number): string {
  let out = '';
  let rest = raw;
  const scheme = raw.indexOf('://');
  if (scheme >= 0 && SCHEME_RE.test(raw.slice(0, scheme))) {
    const start = scheme + 3;
    const found = raw.slice(start).search(/[/?#]/);
    const end = found < 0 ? raw.length : start + found;
    const authority = raw.slice(start, end);
    const at = authority.lastIndexOf('@');
    out = raw.slice(0, start) + (at >= 0 ? MASK + authority.slice(at) : authority);
    rest = raw.slice(end);
  }
  const [beforeFragment, fragment] = splitOnce(rest, '#');
  const [path, query] = splitOnce(beforeFragment, '?');
  out += cleanPath(path);
  if (query !== undefined) out += `?${cleanQuery(query, depth)}`;
  if (fragment !== undefined) out += `#${/^[/!]/.test(fragment) && depth < MAX_DEPTH ? cleanRef(fragment, depth + 1) : cleanQuery(fragment, depth)}`;
  return out;
}

const endsUrl = (c: string | undefined): boolean => isWs(c) || oneOf(c, '"\'<>\\`«»“”‘’|{}');

function maskUrls(t: Chars, depth: number): string {
  let out = '';
  let done = 0;
  let i = 0;
  while (i < t.length) {
    let start = -1;
    if (t[i] === ':' && t[i + 1] === '/' && t[i + 2] === '/') {
      let s = i;
      while (s > done && i - s < 20 && (isAlnum(t[s - 1]) || oneOf(t[s - 1], '+.-'))) s--;
      while (s < i && !isAlpha(t[s])) s++;
      if (s < i) start = s;
    } else if (t[i] === '/' && (i === done || isWs(t[i - 1]) || oneOf(t[i - 1], '"\'`«“([{,=:>|'))) start = i;
    if (start < 0) {
      i++;
      continue;
    }
    let end = i;
    while (end < t.length && !endsUrl(t[end])) end++;
    while (end > i + 1 && oneOf(t[end - 1], '.,;:!)]')) end--;
    out += slice(t, done, start) + cleanRef(slice(t, start, end), depth);
    done = end;
    i = Math.max(end, i + 1);
  }
  return out + slice(t, done);
}

/* ───────────────────────── names with a value ───────────────────────── */

function endOfQuote(t: Chars, open: number, escapes: number): number {
  const close = closing(t[open]);
  let slashes = 0;
  for (let i = open + 1; i < t.length; i++) {
    const c = t[i];
    if (c === close && slashes <= escapes) return i - slashes;
    slashes = c === '\\' ? slashes + 1 : 0;
  }
  return -1;
}

function endOfGroup(t: Chars, open: number): number {
  let depth = 0;
  let slashes = 0;
  for (let i = open; i < t.length; i++) {
    const c = t[i];
    if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') {
      if (--depth === 0) return i;
    } else if (c === '"') {
      const end = endOfQuote(t, i, slashes);
      if (end < 0) return -1;
      i = Math.max(end, i) + slashes;
    }
    slashes = t[i] === '\\' ? slashes + 1 : 0;
  }
  return -1;
}

function endOfValue(t: Chars, from: number): number {
  let i = from;
  for (; i < t.length; i++) {
    const c = t[i];
    if (endsUrl(c) || oneOf(c, '&,;)]')) break;
    if (c === '%' && ['%26', '%22', '%2C', '%7D', '%3B', '%23'].some((e) => startsWith(t, i, e))) break;
  }
  return i;
}

const SCHEMES = new Set(['bearer', 'basic', 'digest', 'token', 'bot', 'apikey']);

/** A line break at `i`, also written as `\\r\\n`: its length, or 0. */
function newlineAt(t: Chars, i: number): number {
  if (t[i] === '\n') return 1;
  if (t[i] === '\r') return t[i + 1] === '\n' ? 2 : 1;
  if (startsWith(t, i, '\\r\\n')) return 4;
  return startsWith(t, i, '\\n') ? 2 : 0;
}

/** The body of a multipart part whose header has the sensitive name that ends at `from`: after a blank line, up to the next boundary. */
function partBody(t: Chars, from: number): [number, number] | null {
  let i = from;
  for (let line = 0; line < 4; line++) {
    const limit = i + 200;
    while (i < t.length && i < limit && !newlineAt(t, i)) i++;
    const end = newlineAt(t, i);
    if (!end) return null;
    i += end;
    const blank = newlineAt(t, i);
    if (!blank) continue;
    const start = i + blank;
    for (i = start; i < t.length; i++) {
      const cut = newlineAt(t, i);
      if (cut && t[i + cut] === '-' && t[i + cut + 1] === '-') break;
    }
    return [start, i];
  }
  return null;
}

/** `<password>x</password>`: where the text of the element that opens at `gt` ends, or -1 when its name says nothing. */
function endOfSecretElement(t: Chars, gt: number): number {
  let open = gt - 1;
  while (open >= 0 && gt - open < 128 && t[open] !== '<' && t[open] !== '>') open--;
  if (t[open] !== '<' || t[gt - 1] === '/') return -1;
  let start = open + 1;
  let end = start;
  while (end < gt && (isName(t[end]) || t[end] === ':')) {
    if (t[end] === ':') start = end + 1;
    end++;
  }
  const name = slice(t, start, end);
  // `<Key>` and `<Code>` are the file and the reason in the errors of a storage service.
  if (['', 'key', 'code'].includes(name.toLowerCase()) || !isSensitiveName(name)) return -1;
  let to = gt + 1;
  while (to < t.length && t[to] !== '<') to++;
  return to;
}

function maskPairs(t: Chars): string {
  /** What is masked; almost always in order. */
  const cuts: Array<[from: number, to: number]> = [];
  /** `value: 'abc'` before its `name`. */
  let pending: { open: number; escapes: number; opens: boolean } | null = null;
  /** After `name: 'cf_clearance'`: the `value` that follows is the secret. */
  let named = false;
  let done = 0;
  let i = 0;
  while (i < t.length) {
    const c = t[i];
    let sep = 0;
    const arrow = c === '=' && t[i + 1] === '>';
    if (c === '>' && t[i - 1] !== '=') {
      const to = endOfSecretElement(t, i);
      if (to > i + 1 && !isPlain(slice(t, i + 1, to).trim()) && !startsWith(t, i + 1, MASK)) {
        cuts.push([i + 1, to]);
        done = to;
        i = to;
        continue;
      }
    }
    if (arrow) sep = 2;
    else if (c === '=' || c === ':' || c === ',' || c === '\t') sep = 1;
    else if (c === '%' && (startsWith(t, i, '%3D') || startsWith(t, i, '%3A'))) sep = 3;
    if (!sep) {
      i++;
      continue;
    }
    const at = i;
    i += sep;
    let end = at;
    while (end > done && at - end < 3 && isWs(t[end - 1])) end--;
    // `user[password]=`, `token[0]=`, `user%5Bpassword%5D=`
    if (c === '=' || c === '%') {
      if (t[end - 1] === ']') {
        let inner = end - 1;
        while (inner > done && end - inner < 8 && isDigit(t[inner - 1])) inner--;
        end = t[inner - 1] === '[' ? inner - 1 : end - 1;
      } else if (end - 3 >= done && startsWith(t, end - 3, '%5D')) end -= 3;
    }
    let quoted = false;
    const limit = end;
    while (end > done && limit - end < 8 && oneOf(t[end - 1], '"\'`\\')) {
      end--;
      quoted ||= t[end] !== '\\';
    }
    let start = end;
    while (start > done && end - start < MAX_NAME && isName(t[start - 1])) start--;
    if (start > done && t[start - 1] === '%' && end - start >= 2) start += 2;
    if (start === end) continue;
    let before = start;
    while (before > done && oneOf(t[before - 1], '"\'`\\')) before--;
    const previous = before > 0 ? t[before - 1] : undefined;
    if (c === '\t' && (quoted || !(previous === undefined || previous === '\n' || previous === '\r'))) continue; // `Name<TAB>value` is a whole line
    let from = at + sep;
    while (t[from] === ' ' || t[from] === '\t' || (quoted && (t[from] === '\n' || t[from] === '\r'))) from++;
    if (startsWith(t, from, 'Some(')) from += 5; // Rust's Debug
    let escapes = 0;
    while (t[from + escapes] === '\\') escapes++;
    const first = t[from + escapes];
    const opens = closing(first) !== undefined;
    if (c === ',' && !(quoted && opens && oneOf(previous, '(['))) continue;
    if (c === '\t' && (first === undefined || oneOf(first, ':=\r\n'))) continue;
    const name = slice(t, start, end);
    const inQuery = !quoted && oneOf(previous, '?&;%');
    if ((opens && (name === 'name' || name === 'key')) || (!opens && c === '=' && name === 'name')) {
      const open = opens ? from + escapes + 1 : from;
      const close = opens ? endOfQuote(t, open - 1, escapes) : endOfValue(t, from);
      const before = pending;
      pending = null;
      named = false;
      if (close > open && close - open < MAX_NAME && isSensitiveName(slice(t, open, close))) {
        i = close + (opens ? 1 : 0);
        if (before) {
          const to = before.opens ? endOfQuote(t, before.open - 1, before.escapes) : endOfValue(t, before.open);
          // In the same object: `{"value":1},{"name":"token"}` are two.
          let k = to;
          while (k >= 0 && k < start && !oneOf(t[k], '{}()<>')) k++;
          if (k === start) {
            if (!isPlain(slice(t, before.open, to))) cuts.push([before.open, to]);
            continue;
          }
        }
        const body = opens ? partBody(t, close + 1) : null;
        if (body) {
          if (!isPlain(slice(t, body[0], body[1]))) cuts.push(body);
          done = body[1];
          i = body[1];
          continue;
        }
        named = true;
        continue;
      }
    }
    const valueOfNamed = named && name === 'value';
    if (name === 'value' && !named) pending = { open: from + (opens ? escapes + 1 : 0), escapes, opens };
    if (!(valueOfNamed || isSensitiveName(name) || (inQuery && isSensitiveParam(name)) || (name.toLowerCase().endsWith('access') && startsHex(t, from) && isAccessKey(name, slice(t, from, endOfValue(t, from)))))) continue;
    named = false;
    if (c === ':' && !quoted && name.includes('.') && isDigit(t[at + 1])) continue;
    const w = words(name);
    if (c === '\t' && w.length === 1 && WEAK_NOUNS.has(w[0])) continue; // the head of a table: «Key<TAB>Value»
    const header = w.some((p) => p.includes('cookie') || p.includes('authoriz'));
    let a: number;
    let b: number;
    if (opens) {
      a = from + escapes + 1;
      b = endOfQuote(t, a - 1, escapes);
    } else if (first === '[' || (first === '{' && header)) {
      a = from + escapes + 1;
      b = endOfGroup(t, a - 1);
    } else if (first === '{') {
      continue;
    } else if (header && !quoted && !inQuery) {
      a = from;
      b = from;
      while (b < t.length && t[b] !== '\r' && t[b] !== '\n') b++;
    } else {
      a = from;
      b = endOfValue(t, from);
      if (SCHEMES.has(slice(t, a, b).toLowerCase()) && t[b] === ' ') b = endOfValue(t, b + 1);
    }
    if (b < 0) b = t.length;
    const content = slice(t, a, b);
    if ((startsWith(t, a, MASK) && !(header && !opens)) || isPlain(content) || isPlainCode(w, content)) {
      i = Math.max(i, b);
      continue;
    }
    cuts.push([a, b]);
    done = b;
    i = Math.max(i, b + (opens ? 1 : 0));
  }
  if (!cuts.length) return text(t);
  let out = '';
  let last = 0;
  // A value found from the name after it may have others inside: it comes first and covers them.
  for (const [a, b] of cuts.sort((x, y) => x[0] - y[0] || y[1] - x[1])) {
    if (a < last) continue;
    out += slice(t, last, a) + MASK;
    last = b;
  }
  return out + slice(t, last);
}

/** `curl -u user:pass`, also `--user` and `--proxy-user`. */
function maskCurl(s: string): string {
  const at = s.indexOf('curl');
  if (at < 0) return s;
  return s.slice(0, at) + s.slice(at).replace(/(\s(?:-[uU][ =]?|--(?:proxy-)?user[ =]))("[^"\n]{0,256}"|'[^'\n]{0,256}'|[^\s"']{1,256})/g, (all, flag: string, value: string) => {
    const quote = /^["']/.test(value) ? value[0] : '';
    return /[^:]:./.test(value) ? `${flag}${quote}${MASK}${quote}` : all;
  });
}

/* ───────────────────────── prose ───────────────────────── */

const NOUNS = new Set([
  'token', 'contraseña', 'password', 'passwd', 'clave', 'secret', 'secreto', 'otp', 'pin', 'jwt', 'credential', 'credentials', 'credencial',
  'credenciales', 'cookie', 'apikey',
]);
const WEAK_NOUNS = new Set(['key', 'code', 'código', 'codigo', 'session', 'sesión', 'invite', 'invitación']);
const BEARER_WORDS = new Set([
  'authentication', 'authorization', 'token', 'tokens', 'scheme', 'header', 'required', 'invalid', 'missing', 'expired', 'credentials',
  'challenge', 'realm',
]);
const PROSE_SCHEMES = new Set(['bearer', 'basic', 'digest', 'token', 'bot']);

function maskProse(t: Chars): string {
  let out = '';
  let done = 0;
  let i = 0;
  let previous = '';
  /** Quotes already known not to close: looking again each time would be quadratic. */
  const unclosed = new Set<string>();
  while (i < t.length) {
    if (!isLetter(t[i])) {
      i++;
      continue;
    }
    const start = i;
    while (isLetter(t[i])) i++;
    const word = i - start <= 20 ? slice(t, start, i).toLowerCase() : '';
    const last = previous;
    previous = word;
    if (PROSE_SCHEMES.has(word) && t[i] === ' ') {
      let from = i;
      while (t[from] === ' ') from++;
      let to = from;
      while (isAlnum(t[to]) || oneOf(t[to], '._~+/=%-')) to++;
      const value = slice(t, from, to);
      const mixed = /[A-Z]/.test(value.slice(1)) && /[a-z]/.test(value);
      const plain = BEARER_WORDS.has(value.replace(/\.+$/, '').toLowerCase());
      if (value.length >= 6 && (/[0-9]/.test(value) || mixed || value.length >= 24 || (word === 'bearer' && !plain))) {
        out += slice(t, done, from) + MASK;
        done = to;
        i = to;
        continue;
      }
    }
    const weak = WEAK_NOUNS.has(word);
    if (!weak && !NOUNS.has(word)) continue;
    let from = i;
    let between = 0;
    let colon = false;
    let unexpected = last === 'unexpected' || last === 'expected';
    for (;;) {
      const spaces = from;
      while (t[from] === ' ') from++;
      if (t[from] === ':' && !colon) {
        colon = true;
        from++;
        continue;
      }
      if (from === spaces && from !== i && !colon) break;
      if (colon || between === 3 || !isLetter(t[from])) break;
      const wordStart = from;
      while (isLetter(t[from]) && from - wordStart <= 20) from++;
      unexpected ||= slice(t, wordStart, from).toLowerCase() === 'inesperado';
      between++;
    }
    if (from === i || !(t[from - 1] === ' ' || t[from - 1] === ':')) continue;
    let escapes = 0;
    while (t[from + escapes] === '\\') escapes++;
    const open = from + escapes;
    const quoted = closing(t[open]) !== undefined;
    let a: number;
    let b: number;
    if (quoted) {
      a = open + 1;
      const quote = `${t[open]}${escapes}`;
      b = unclosed.has(quote) ? -1 : endOfQuote(t, open, escapes);
      if (b < 0) {
        unclosed.add(quote);
        b = weak ? endOfValue(t, a) : t.length;
      }
    } else if (colon && between > 0) {
      a = from;
      b = endOfValue(t, from);
    } else continue;
    const content = slice(t, a, b);
    const long = b - a;
    const digit = /[0-9]/.test(content);
    let secret: boolean;
    if (unexpected) secret = long >= 20 && digit && !content.includes(' ');
    else if (weak || !quoted) secret = (long >= 6 && digit) || (long >= 16 && !content.includes(' '));
    else secret = /[A-Za-z0-9]/.test(content);
    if (!secret || isPlain(content) || content.startsWith(MASK)) continue;
    out += slice(t, done, a) + MASK;
    done = b;
    i = b + (quoted ? 1 : 0);
  }
  return out + slice(t, done);
}

const maskRandom = (s: string): string => s.replace(/[A-Za-z0-9_.-]{16,}/g, (run) => (looksRandom(run) ? shorten(run) : run));

const FILE_TYPES = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'svg', 'js', 'css', 'ts', 'mjs']);

/** What ends a user name or an address in a URL inside another one: `@ / ? & = # , ; space " ' < >` and line breaks. */
const ENCODED_STOPS = new Set(['40', '2F', '3F', '26', '3D', '23', '2C', '3B', '20', '22', '27', '3C', '3E', '0A', '0D']);

function maskAt(s: string): string {
  if (!s.includes('@') && !s.includes('%40')) return s;
  const t = chars(s);
  let out = '';
  let done = 0;
  for (let at = 0; at < t.length; at++) {
    const encoded = t[at] === '%' && startsWith(t, at, '%40');
    if (!(t[at] === '@' || encoded) || at < done) continue;
    let start = at;
    while (start > done && at - start < 128 && !endsUrl(t[start - 1]) && !oneOf(t[start - 1], '/()[],;=&?@')) {
      if (encoded && start - 3 >= done && t[start - 3] === '%' && ENCODED_STOPS.has(slice(t, start - 2, start).toUpperCase())) break;
      start--;
    }
    const after = at + (encoded ? 3 : 1);
    let end = after;
    while (end < t.length && end - at < 254 && (isAlnum(t[end]) || oneOf(t[end], '.-'))) end++;
    const port = (t[end] === ':' && isDigit(t[end + 1])) || (encoded && startsWith(t, end, '%3A') && isDigit(t[end + 3]));
    while (end > after && oneOf(t[end - 1], '.-')) end--;
    const host = slice(t, after, end);
    let colon = start;
    let width = 1;
    while (colon < at && t[colon] !== ':') {
      if (encoded && startsWith(t, colon, '%3A')) {
        width = 3;
        break;
      }
      colon++;
    }
    if (colon > start && colon + width < at && host && (host.includes('.') || port || host === 'localhost')) {
      out += slice(t, done, start) + MASK;
      done = at;
      continue;
    }
    let local = at;
    while (local > start && (isAlnum(t[local - 1]) || oneOf(t[local - 1], '._%+-'))) local--;
    const dot = host.lastIndexOf('.');
    const domain = dot < 0 ? '' : host.slice(dot + 1);
    if (local < at && /^[A-Za-z]{2,}$/.test(domain) && !FILE_TYPES.has(domain.toLowerCase())) {
      out += `${slice(t, done, local)}<email>`;
      done = end;
    }
  }
  return out + slice(t, done);
}

function mask(s: string, depth: number): string {
  return maskAt(maskRandom(maskProse(chars(maskPairs(chars(maskCurl(maskUrls(chars(s), depth))))))));
}

/* ───────────────────────── home folder ───────────────────────── */

const HOMES = ['/home/', '/Users/', '/var/home/', '/run/media/'];

function hideHome(t: Chars): string {
  let out = '';
  let done = 0;
  const slash = (i: number): boolean => t[i] === '\\' || t[i] === '/';
  for (let i = 0; i < t.length; i++) {
    let user = -1;
    const prefix = t[i] === '/' ? HOMES.find((p) => slice(t, i, i + p.length) === p) : undefined;
    if (prefix) {
      const before = t[i - 1];
      if (i === 0 || before === '.' || !(isName(before) || oneOf(before, '/~%*')) || (i >= 7 && slice(t, i - 7, i) === 'file://')) user = i + prefix.length;
    } else if (startsWith(t, i, '/mnt/') && isAlpha(t[i + 5]) && startsWith(t, i + 6, '/users/') && !(i > 0 && (isName(t[i - 1]) || t[i - 1] === '/'))) {
      user = i + 13; // the disk of Windows, seen from WSL
    } else if (isAlpha(t[i]) && !(i > 0 && isName(t[i - 1])) && t[i + 1] === ':' && slash(i + 2)) {
      let k = i + 2;
      while (slash(k) && k - i < 6) k++;
      if (startsWith(t, k, 'users') && slash(k + 5)) {
        k += 5;
        while (slash(k)) k++;
        user = k;
      }
    }
    if (user < 0) continue;
    let to = user;
    while (to < t.length && to - user < MAX_NAME && !oneOf(t[to], '\\/:*?"<>|\r\n') && (!prefix || !isWs(t[to]))) to++;
    if (!slash(to)) {
      for (let k = user; k < to; k++) {
        if (isWs(t[k]) || oneOf(t[k], "',;)]}")) {
          to = k;
          break;
        }
      }
    }
    if (to <= user) continue;
    // What follows a disk is not the home folder.
    out += `${slice(t, done, prefix === '/run/media/' ? user : i)}~`;
    done = to;
    i = to - 1;
  }
  return out + slice(t, done);
}

/* ─────────────────────────────────────────────────────────────── */

const ESCAPED: Record<string, string> = { '/': '/', u0026: '&', u003d: '=', u003D: '=', u002f: '/', u002F: '/', u003a: ':', u003A: ':' };
const unescapeJson = (s: string): string =>
  s.includes('\\') ? s.replace(/\\\//g, '/').replace(/\\(u0026|u003[dDaA]|u002[fF])/g, (_, c: string) => ESCAPED[c]) : s;

/** Free text without credentials, e-mail addresses or the home folder. */
export function cleanText(raw: string): string {
  return mask(hideHome(chars(unescapeJson(truncate(wellFormed(raw.length > MAX_INPUT * 2 ? raw.slice(0, MAX_INPUT * 2 + 1) : raw), MAX_INPUT)))), 0);
}

const OPAQUE = new Set(['data', 'blob', 'mailto', 'tel', 'javascript', 'about', 'magnet', 'intent']);

/** A URL or a path without credentials. What is neither is treated as text. */
export function cleanUrl(raw: string): string {
  const trimmed = trimChars(raw, ' \t\r\n\v\f\u00a0');
  const s = truncate(wellFormed(trimmed.length > MAX_INPUT * 2 ? trimmed.slice(0, MAX_INPUT * 2 + 1) : trimmed), MAX_INPUT);
  const at = s.indexOf(':');
  const scheme = at >= 0 && SCHEME_RE.test(s.slice(0, at)) ? s.slice(0, at).toLowerCase() : '';
  if (OPAQUE.has(scheme)) return `${s.slice(0, at)}:…`;
  if (/[ \t\r\n\v\f\u00a0{"\\]/.test(s) || (scheme && (!s.startsWith('://', at) || scheme === 'file'))) return cleanText(s);
  return maskAt(maskRandom(maskProse(chars(maskPairs(chars(cleanRef(s, 0)))))));
}
