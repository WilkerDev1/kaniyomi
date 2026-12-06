/** Tiny dependency-free TypeScript tokenizer for the Extension Studio code viewer. */

export type TokenKind = 'kw' | 'str' | 'num' | 'com' | 'fn' | 'type' | 'punct' | 'plain';
export interface Token {
  text: string;
  kind: TokenKind;
}

const KEYWORDS = new Set([
  'abstract', 'as', 'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete',
  'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'get', 'if', 'implements',
  'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'of', 'private', 'protected', 'public', 'readonly',
  'return', 'satisfies', 'set', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'type', 'typeof',
  'undefined', 'var', 'void', 'while', 'yield', 'override', 'keyof', 'declare', 'module', 'require',
]);

const TOKEN_RE =
  /(\/\*[\s\S]*?\*\/|\/\/[^\n]*)|(`(?:\\[\s\S]|[^`\\])*`|'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*")|(\b\d[\d_]*(?:\.\d+)?\b)|([A-Za-z_$][\w$]*)|(\s+)|([^\s\w$])/g;

export function tokenize(code: string): Token[] {
  const out: Token[] = [];
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(code))) {
    const [text, com, str, num, ident, ws] = m;
    if (com) out.push({ text, kind: 'com' });
    else if (str) out.push({ text, kind: 'str' });
    else if (num) out.push({ text, kind: 'num' });
    else if (ident) {
      if (KEYWORDS.has(ident)) out.push({ text, kind: 'kw' });
      else if (code[TOKEN_RE.lastIndex] === '(' || (code[TOKEN_RE.lastIndex] === '<' && /^[a-z]/.test(ident))) out.push({ text, kind: 'fn' });
      else if (/^[A-Z]/.test(ident)) out.push({ text, kind: 'type' });
      else out.push({ text, kind: 'plain' });
    } else if (ws) out.push({ text, kind: 'plain' });
    else out.push({ text, kind: 'punct' });
  }
  return out;
}

/** Splits a token stream into per-line token arrays (multi-line tokens are split). */
export function tokenizeLines(code: string): Token[][] {
  const lines: Token[][] = [[]];
  for (const tok of tokenize(code.replace(/\r\n/g, '\n'))) {
    const parts = tok.text.split('\n');
    parts.forEach((part, i) => {
      if (i > 0) lines.push([]);
      if (part) lines[lines.length - 1].push({ text: part, kind: tok.kind });
    });
  }
  return lines;
}
