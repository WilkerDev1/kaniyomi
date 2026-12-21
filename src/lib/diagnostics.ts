/**
 * Diagnostic logs from the renderer. `log.error/warn/info/debug(area, event, message, context?, error?)`
 * group identical entries, keep a ring of breadcrumbs, and send batches to the core every 1.5 s
 * (`logDiagnostics`), which writes them with its own. Nothing here ever throws.
 *
 * Privacy and grouping mirror `src-tauri/src/diagnostics/redact.rs`: only allow-listed context
 * keys are kept, and URLs and free text lose their secrets (`redaction.ts`). The core checks
 * everything again.
 */
import type { DiagnosticsArea, DiagnosticsCrumb, DiagnosticsEntryInput, DiagnosticsLevel } from '@shared/types';
import { cleanText, trimChars, cleanUrl, isSensitiveName, truncate } from './redaction';

export { isSensitiveName, isSensitiveParam, truncate } from './redaction';

/* ───────────────────────── redaction (same rules as redact.rs) ───────────────────────── */

export const MAX_STR = 2048;
export const MAX_CONTEXT_STR = 512;
const MAX_SAMPLE_STR = 200;
export const MAX_STACK = 4096;
export const MAX_CHAIN = 8;
export const MAX_SAMPLES = 10;
/** A restore has to name every title it left out. */
const MAX_RESTORE_SAMPLES = 100;
/** Samples an entry of this area gathers; `MAX_CONTEXT_BYTES` can stop it before. */
const maxSamples = (area: DiagnosticsArea): number => (area === 'restore' ? MAX_RESTORE_SAMPLES : MAX_SAMPLES);
const MAX_CONTEXT_BYTES = 8 * 1024;

/** Keep in step with `CONTEXT_KEYS` in redact.rs. */
export const CONTEXT_KEYS = [
  'source.id',
  'source.name',
  'source.lang',
  'extension.name',
  'extension.pkg',
  'extension.version',
  'extension.type',
  'media.id',
  'media.title',
  'media.type',
  'item.url',
  'item.name',
  'url.full',
  'url.host',
  'http.method',
  'http.status_code',
  'attempt',
  'duration_ms',
  'code.function',
  'count',
  'total',
  'index',
  'reason',
  'step',
  'op',
  'outcome',
  'category',
  'screen',
  'file.name',
  'backup.format',
  'intervention.kind',
  'stats',
  'samples',
] as const;
export type ContextKey = (typeof CONTEXT_KEYS)[number];
export type LogContext = Partial<Record<ContextKey, unknown>>;

const SUBJECT_KEYS = ['media.id', 'media.title', 'item.url', 'item.name', 'index'];
const SAMPLE_KEYS = ['media.id', 'media.title', 'source.id', 'item.name', 'item.url', 'index', 'step', 'reason'];

const asText = (raw: unknown): string => (typeof raw === 'string' ? raw : String(raw ?? ''));

/** Scheme, host, port and path stay. User-info, sensitive parameters and path segments that are a key become `***`. */
export const redactUrl = (raw: string): string => truncate(cleanUrl(asText(raw)), MAX_STR);

/** Free text without credentials, e-mail addresses or the home folder, capped. */
export const redactText = (raw: unknown): string => truncate(cleanText(asText(raw)), MAX_STR);

/** Like `redactText`, with the room a stack needs. */
export const redactStack = (raw: unknown): string => truncate(cleanText(asText(raw)), MAX_STACK);

/** `source::url`, the id of a title: its URL is redacted as one. */
function redactMediaId(id: string): string {
  const at = id.indexOf('::');
  return at < 0 ? redactText(id) : `${redactText(id.slice(0, at))}::${redactUrl(id.slice(at + 2))}`;
}

export function hostOf(raw: string | undefined | null): string | undefined {
  try {
    const host = new URL(String(raw ?? '')).hostname.toLowerCase();
    return host.replace(/^www\./, '') || undefined;
  } catch {
    return undefined;
  }
}

function cleanValue(key: string, value: unknown, max: number): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') return truncate(key === 'media.id' ? redactMediaId(value) : key === 'item.url' || key === 'url.full' ? redactUrl(value) : redactText(value), max);
  return undefined;
}

function cleanStats(value: unknown, depth = 0): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value) || depth > 2) return undefined;
  const out: Record<string, unknown> = {};
  let n = 0;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (n >= 64) break;
    if (k === 'bySource') {
      // Source ids are the keys here (one may well contain «key»); only their counts are kept.
      const counts = Object.entries((v ?? {}) as Record<string, unknown>)
        .filter(([, c]) => typeof c === 'number' && Number.isFinite(c))
        .slice(0, 64)
        .map(([id, c]) => [truncate(redactText(id), 96), c]);
      if (counts.length) {
        out[k] = Object.fromEntries(counts);
        n++;
      }
      continue;
    }
    if (k.length > 48 || !/^[A-Za-z0-9_.:-]+$/.test(k) || isSensitiveName(k)) continue;
    let kept: unknown;
    if (typeof v === 'number' || typeof v === 'boolean') kept = typeof v === 'number' && !Number.isFinite(v) ? undefined : v;
    else if (typeof v === 'string') kept = truncate(redactText(v), 120);
    else if (v && typeof v === 'object') kept = cleanStats(v, depth + 1);
    if (kept !== undefined) {
      out[k] = kept;
      n++;
    }
  }
  return n ? out : undefined;
}

function cleanSamples(value: unknown): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: unknown[] = [];
  for (const item of value) {
    if (out.length >= MAX_RESTORE_SAMPLES) break;
    if (!item || typeof item !== 'object') continue;
    const kept: Record<string, unknown> = {};
    for (const k of SAMPLE_KEYS) {
      const v = cleanValue(k, (item as Record<string, unknown>)[k], MAX_SAMPLE_STR);
      if (v !== undefined) kept[k] = v;
    }
    if (Object.keys(kept).length) out.push(kept);
  }
  return out.length ? out : undefined;
}

/** Keeps the allow-listed keys, redacted and capped. Unknown keys are dropped. */
export function sanitizeContext(raw: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw || typeof raw !== 'object') return out;
  const src = raw as Record<string, unknown>;
  for (const key of CONTEXT_KEYS) {
    if (!(key in src)) continue;
    const v = key === 'stats' ? cleanStats(src[key]) : key === 'samples' ? cleanSamples(src[key]) : cleanValue(key, src[key], MAX_CONTEXT_STR);
    if (v !== undefined) out[key] = v;
  }
  // The size cap drops samples from the end, then the statistics.
  const tooBig = () => utf8Length(JSON.stringify(out)) > MAX_CONTEXT_BYTES;
  const samples = out.samples as unknown[] | undefined;
  while (samples && samples.length > 1 && tooBig()) samples.pop();
  for (const bulky of ['stats', 'samples']) {
    if (!tooBig()) break;
    delete out[bulky];
  }
  return out;
}

/* ───────────────────────── grouping (same as redact.rs) ───────────────────────── */

const N_URL_RE = /(?:https?|wss?):\/\/[^\s"'<>]+/g;
const N_QUOTED_RE = /«[^»]*»|"[^"]*"|“[^”]*”/g;
const N_UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const N_HEX_RE = /[0-9a-f]{8,}/g;
const N_NUM_RE = /[0-9]+/g;
const N_SPACE_RE = /[ \t\r\n]+/g;

export function normalizeMessage(message: string): string {
  const raw = String(message ?? '');
  const s = (raw.length <= 1024 ? raw : Array.from(raw.slice(0, 2048)).slice(0, 1024).join(''))
    .toLowerCase()
    .replace(N_URL_RE, '<url>')
    .replace(N_QUOTED_RE, '<q>')
    .replace(N_UUID_RE, '<id>')
    .replace(N_HEX_RE, (m) => (/[0-9]/.test(m) ? '<id>' : m))
    .replace(N_NUM_RE, '<n>')
    .replace(N_SPACE_RE, ' ')
    .replace(/^ +| +$/g, '');
  return s.length <= 200 ? s : Array.from(s).slice(0, 200).join('');
}

const encoder = new TextEncoder();
/** Bytes in UTF-8, only counted when it could matter. */
const utf8Length = (s: string): number => (s.length * 3 <= MAX_CONTEXT_BYTES ? s.length : encoder.encode(s).length);

/** FNV-1a 64 on UTF-8, with two 32-bit halves (no BigInt on the hot path). */
export function fnv1a64(text: string): string {
  const bytes = encoder.encode(text);
  let hi = 0xcbf29ce4;
  let lo = 0x84222325;
  for (let i = 0; i < bytes.length; i++) {
    lo = (lo ^ bytes[i]) >>> 0;
    // × 0x100000001b3 = × 0x1b3 + << 40
    const p = lo * 0x1b3;
    const carry = Math.floor(p / 4294967296);
    const nextLo = p >>> 0;
    hi = (Math.imul(hi, 0x1b3) + carry + (lo << 8)) >>> 0;
    lo = nextLo;
  }
  return hi.toString(16).padStart(8, '0') + lo.toString(16).padStart(8, '0');
}

/** Stable id of «the same problem»: what failed, how, and what was being done. */
export function fingerprint(area: string, event: string, kind: string, message: string, context: Record<string, unknown>): string {
  const of = (key: ContextKey): string => (typeof context[key] === 'string' ? (context[key] as string) : '');
  return fnv1a64(
    [area, event, kind, normalizeMessage(message), of('source.id'), of('step'), of('op'), of('code.function'), of('url.host'), normalizeMessage(of('reason'))].join('|'),
  );
}

/** What is examined of an error to tell its kind, as in redact.rs: a source can put a whole page in it. */
const MAX_CLASSIFIED = 8192;
// The scheme is bounded: without that, a long word without spaces is walked again from each of its letters.
const QUIET_RE = /[a-z][a-z0-9+.-]{0,31}:\/\/[^ \t\r\n"'<>«»]+|«[^«»]*»/g;
const HTTP_RE =
  /\b(?:http(?:\/[0-9](?:\.[0-9])?)?(?:[ \t]+(?:error|status))?|status(?:[ \t]+code)?|response(?:[ \t]+(?:code|status))?|respond(?:ed|ió)(?:[ \t]+(?:with|con))?)[ \t\r\n:=]*([1-5][0-9][0-9])\b/;
const CODE_RE = /(?:nullpointer|classcast|indexoutofbounds|numberformat|illegalstate|nosuchelement)exception/;
const MISSING_RE = /source (?:file for )?"[^"]*" (?:is disabled|(?:was )?not found)/;
/** The texts the app itself uses for «the user cancelled»: whole messages, never words inside one. */
const CANCEL_MESSAGES = new Set(['cancelado', 'canceled', 'download canceled', 'la extensión falló: canceled']);

/** Stable error codes; the order of the checks and the reasons are those of `classify_error` in redact.rs. */
export function classifyError(message: string, status?: number): string {
  const lower = String(message ?? '')
    .slice(0, MAX_CLASSIFIED)
    .toLowerCase()
    .replace(QUIET_RE, ' ');
  const has = (...list: string[]): boolean => list.some((w) => lower.includes(w));
  const code = status ?? (Number(HTTP_RE.exec(lower)?.[1]) || undefined);
  if (has('[cooldown')) return 'host.cooldown';
  const cloudflare = has('cloudflare', 'cf-ray', 'just a moment', 'captcha', 'ddos-guard', 'challenge');
  if (cloudflare && (code === 403 || code === 503)) return 'http.cloudflare';
  if (code === 429) return 'http.rate_limited';
  if (code !== undefined && code >= 400 && code <= 499) return 'http.4xx';
  if (code !== undefined && code >= 500 && code <= 599) return 'http.5xx';
  const whole = trimChars(lower, ' .\t\r\n');
  if (CANCEL_MESSAGES.has(whole) || /(?:^|: )aborterror(?::|$)/.test(whole)) return 'cancelled';
  if (cloudflare && code === undefined) return 'http.cloudflare';
  if (has('too many requests', 'rate limit', 'rate-limit', 'demasiadas peticiones')) return 'http.rate_limited';
  if (has('quotaexceedederror', 'exceeded the quota', 'quota has been exceeded', 'dom_quota_reached')) return 'storage.quota';
  if (
    has('is not a function', 'is not iterable', 'is not a constructor', 'cannot read prop', 'undefined is not', 'null is not', 'referenceerror') ||
    CODE_RE.test(lower)
  )
    return 'code.error';
  if (has('timed out', 'timeout', 'time out', 'tardó demasiado', 'no respondió', 'a tiempo', 'deadline')) return 'network.timeout';
  if (/\bdns\b/.test(lower) || has('enotfound', 'eai_again', 'failed to lookup', 'unable to resolve', 'name or service not known', 'no se pudo encontrar el sitio'))
    return 'network.dns';
  if (has('err_internet_disconnected', 'sin conexión', 'network is unreachable', 'enetunreach', 'offline')) return 'network.offline';
  if (/\b(?:tls|ssl)\b/.test(lower) || has('certificate', 'handshake')) return 'network.tls';
  if (
    has(
      'connection refused',
      'connection reset',
      'connection closed',
      'econn',
      'unable to connect',
      'error sending request',
      'network error',
      'networkerror',
      'fetch failed',
      'failed to fetch',
      'load failed',
      'no se pudo conectar',
    )
  )
    return 'network.connection';
  if (has('typeerror')) return 'code.error';
  if (has('invalid backup', 'not an aniyomi', 'unreadable', 'truncated', 'malformed varint')) return 'backup.malformed';
  if (
    has('unknown source', 'source not found', 'no such source', 'fuente desconocida', 'extension not found', 'extensión no instalada', 'not installed') ||
    MISSING_RE.test(lower)
  )
    return 'extension.missing';
  if (has('incompatible', 'unsupported extension', 'unsupported lib', 'not compatible', 'minsdk', 'nosuchmethoderror', 'abstractmethoderror', 'noclassdeffounderror'))
    return 'extension.incompatible';
  if (has('extension host stopped', 'extension host exited', 'extension host closed', 'extension host keeps crashing', 'extension process', 'process exited', 'panicked')) return 'extension.crash';
  if (has('instead of an image', 'instead of media', 'unsupported image encoding', 'image exceeds the size', 'playlist too large', 'returned an invalid image'))
    return 'media.invalid';
  if (has('json', 'unexpected token', 'expected value', 'invalid type', 'missing field', 'serde')) return 'parse.json';
  if (has('selector', 'html', 'parse', 'no se encontr')) return 'parse.html';
  if (has('constraint', 'foreign key')) return 'db.constraint';
  if (has('no space left', 'enospc', 'disk full', 'disk is full', 'no queda espacio')) return 'io.disk_full';
  if (has('sqlite', 'database', 'base de datos')) return 'db.error';
  if (has('permission denied', 'eacces', 'eperm', 'access is denied', 'read-only file system', 'operation not permitted')) return 'io.permission';
  if (has('no such file', 'enoent', 'not found')) return 'io.not_found';
  return 'unknown';
}

/* ───────────────────────── errors ───────────────────────── */

export interface ErrorInfo {
  kind: string;
  message: string;
  chain?: string[];
  stack?: string;
}

function messageOf(err: unknown): string {
  if (err instanceof Error) return `${err.name && err.name !== 'Error' ? `${err.name}: ` : ''}${err.message}`;
  if (typeof err === 'string') return err;
  if (err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string') return (err as { message: string }).message;
  try {
    return JSON.stringify(err) ?? String(err);
  } catch {
    return String(err);
  }
}

/** Kind, redacted message, `cause` chain and a capped stack. */
export function describeError(err: unknown, status?: number): ErrorInfo {
  const message = redactText(messageOf(err));
  const chain: string[] = [];
  let cause = err instanceof Error ? (err as { cause?: unknown }).cause : undefined;
  while (cause !== undefined && cause !== null && chain.length < MAX_CHAIN) {
    chain.push(redactText(messageOf(cause)));
    cause = cause instanceof Error ? (cause as { cause?: unknown }).cause : undefined;
  }
  const stack = err instanceof Error && err.stack ? redactStack(err.stack) : undefined;
  const info: ErrorInfo = { kind: classifyError(messageOf(err), status), message };
  if (chain.length) info.chain = chain;
  if (stack) info.stack = stack;
  return info;
}

/** The `traceId` the bridge puts on errors of core calls. */
export const traceIdOf = (err: unknown): string | undefined => {
  const t = err && typeof err === 'object' ? (err as { traceId?: unknown }).traceId : undefined;
  return typeof t === 'string' ? t : undefined;
};

/* ───────────────────────── the logger ───────────────────────── */

export type Sender = (entries: DiagnosticsEntryInput[], flush: boolean) => Promise<void> | void;

export interface DiagnosticsOptions {
  send?: Sender;
  now?: () => number;
  /** Batch interval. */
  flushEveryMs?: number;
  /** Entries per call to the core. */
  maxBatch?: number;
  /** Groups that wait at most for the interval: grouping saves more than sending early. */
  flushAt?: number;
  /** Groups waiting at most; beyond that new ones are counted and dropped. */
  maxPending?: number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
}

export interface LogExtra {
  runId?: string;
  traceId?: string;
  /** Kept at the Normal level although it is `info`. */
  key?: boolean;
  crash?: boolean;
}

interface Group {
  entry: DiagnosticsEntryInput;
  count: number;
  lastTs: number;
  /** No room for more samples. */
  full?: boolean;
}

export const BREADCRUMBS_KEPT = 50;
export const BREADCRUMBS_ATTACHED = 20;
/** Entries of a run that carry their breadcrumbs: after so many, they repeat. */
const RUN_CRUMBS = 50;
const LOST_EVENT = 'logs.renderer_lost';
const MAX_MISSES = 5;

export interface Run {
  id: string;
  area: DiagnosticsArea;
  error(event: string, message: string, context?: LogContext, error?: unknown): void;
  warn(event: string, message: string, context?: LogContext, error?: unknown): void;
  info(event: string, message: string, context?: LogContext): void;
  debug(event: string, message: string, context?: LogContext): void;
  /** `run.end` with the outcome and its totals (`stats`). Only the first call counts. */
  end(outcome: 'ok' | 'partial' | 'failed' | 'cancelled', stats?: Record<string, unknown>, message?: string): void;
}

export function newId(chars = 10): string {
  let id = '';
  while (id.length < chars) id += Math.random().toString(36).slice(2);
  return id.slice(0, chars);
}

const safe =
  <A extends unknown[], R>(fn: (...args: A) => R, fallback: R) =>
  (...args: A): R => {
    try {
      return fn(...args);
    } catch {
      return fallback;
    }
  };

export function createDiagnostics(options: DiagnosticsOptions = {}) {
  const now = options.now ?? Date.now;
  const flushEveryMs = options.flushEveryMs ?? 1500;
  const maxBatch = options.maxBatch ?? 200;
  const flushAt = options.flushAt ?? 1000;
  const maxPending = options.maxPending ?? 2000;
  const setTimer =
    options.setTimer ??
    ((fn: () => void, ms: number) => {
      const t = setTimeout(fn, ms);
      (t as { unref?: () => void }).unref?.(); // Node (tests): never keeps the process alive
      return t;
    });
  const clearTimer = options.clearTimer ?? ((t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>));

  let send: Sender | null = options.send ?? null;
  let config = { enabled: true, detailed: false };
  const pending = new Map<string, Group>();
  const crumbs: DiagnosticsCrumb[] = [];
  let timer: unknown = null;
  let sending: Promise<void> = Promise.resolve();
  const counters = { logged: 0, grouped: 0, sent: 0, dropped: 0, failedSends: 0, lost: 0 };
  /** Entries the core refused, not told to it yet. */
  let lostUntold = 0;
  /** Entries of each run, to stop repeating the breadcrumbs after the first ones. */
  const inRun = new Map<string, number>();

  const pushCrumb = (crumb: DiagnosticsCrumb) => {
    crumbs.push(crumb);
    if (crumbs.length > BREADCRUMBS_KEPT) crumbs.splice(0, crumbs.length - BREADCRUMBS_KEPT);
  };

  const schedule = () => {
    if (timer !== null || !send) return;
    timer = setTimer(() => {
      timer = null;
      void flush(false);
    }, flushEveryMs);
  };

  const take = (): DiagnosticsEntryInput[] => {
    const out: DiagnosticsEntryInput[] = [];
    for (const g of pending.values()) {
      out.push(g.count > 1 ? { ...g.entry, count: g.count, lastTs: g.lastTs } : g.entry);
    }
    pending.clear();
    if (counters.dropped) {
      out.push({ ts: now(), level: 'warn', area: 'ui', event: 'logs.renderer_dropped', message: `${counters.dropped} entradas omitidas en la interfaz`, context: { count: counters.dropped } });
      counters.dropped = 0;
    }
    if (lostUntold) {
      out.push({ ts: now(), level: 'warn', area: 'ui', event: LOST_EVENT, message: `${lostUntold} entradas de la interfaz no se pudieron guardar`, context: { count: lostUntold } });
      lostUntold = 0;
    }
    return out;
  };

  /** Sends a batch; when the core refuses it, entry by entry, so that a bad one is lost alone. */
  const deliver = async (target: Sender, part: DiagnosticsEntryInput[], urgent: boolean): Promise<void> => {
    try {
      await target(part, urgent);
      counters.sent += part.length;
      return;
    } catch {
      counters.failedSends++;
    }
    let sent = 0;
    let missesInARow = 0;
    const lose = (entry: DiagnosticsEntryInput) => {
      const told = entry.event === LOST_EVENT;
      if (!told) counters.lost++;
      lostUntold += told ? Number(entry.context?.count) || 0 : 1;
    };
    for (const entry of part) {
      // The core is not answering at all: no point in one call for each entry.
      if (missesInARow >= MAX_MISSES) {
        lose(entry);
        continue;
      }
      try {
        await target([entry], false);
        sent++;
        missesInARow = 0;
      } catch {
        missesInARow++;
        lose(entry);
      }
    }
    counters.sent += sent;
    if (sent && urgent) await target([], true);
    if (sent && lostUntold) schedule();
  };

  /** Sends what is waiting. `urgent`: the core writes it to disk before answering. */
  function flush(urgent = false): Promise<void> {
    try {
      if (timer !== null) {
        clearTimer(timer);
        timer = null;
      }
      if (!send) return Promise.resolve();
      const batch = take();
      if (!batch.length && !urgent) return sending;
      const target = send;
      sending = sending
        .then(async () => {
          for (let i = 0; i < batch.length || (urgent && i === 0); i += maxBatch) {
            const part = batch.slice(i, i + maxBatch);
            const last = i + maxBatch >= batch.length;
            await deliver(target, part, urgent && last);
          }
        })
        .catch(() => {
          counters.failedSends++;
        });
      return sending;
    } catch {
      return Promise.resolve();
    }
  }

  function record(level: DiagnosticsLevel, area: DiagnosticsArea, event: string, message: string, context?: LogContext, error?: unknown, extra: LogExtra = {}): void {
    counters.logged++;
    const ts = now();
    const ctx = (context ?? {}) as Record<string, unknown>;
    const status = typeof ctx['http.status_code'] === 'number' ? (ctx['http.status_code'] as number) : undefined;
    const raw = error === undefined ? undefined : messageOf(error);
    const kind = raw === undefined ? '' : classifyError(raw, status);
    let lvl = level;
    // Not a failure; but an operation that says it failed did fail.
    if (kind === 'cancelled' && !event.endsWith('.failed') && !extra.crash) lvl = 'debug';

    if (lvl === 'info' || lvl === 'debug') {
      const data: Record<string, string | number | boolean> = {};
      for (const k of ['source.id', 'url.host', 'http.status_code', 'duration_ms'] as const) {
        const v = ctx[k];
        if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') data[k] = typeof v === 'string' ? truncate(redactText(v), 120) : v;
      }
      pushCrumb({ ts, category: area, message: truncate(redactText(message), 200), ...(Object.keys(data).length ? { data } : {}) });
    }
    const kept = extra.crash || (config.enabled && (lvl === 'error' || lvl === 'warn' || (lvl === 'info' && (extra.key || config.detailed)) || (lvl === 'debug' && config.detailed)));
    if (!kept) return;

    const runMarker = event.startsWith('run.');
    // The same problem in two runs is two entries: each run has to be complete by itself.
    const groupKey = runMarker || extra.crash ? `${event}|${counters.logged}` : `${extra.runId ?? ''}|${fingerprint(area, event, kind, raw ?? message, ctx)}`;
    const group = pending.get(groupKey);
    if (group) {
      // Same problem again: one more occurrence, and which title it was about.
      group.count++;
      group.lastTs = ts;
      counters.grouped++;
      const samples = group.entry.context?.samples as unknown[] | undefined;
      if ((lvl === 'error' || lvl === 'warn') && !group.full) {
        const merged = mergeSamples(samples, samplesOf(ctx, area), area);
        if (merged.samples) group.entry.context = { ...group.entry.context, samples: merged.samples };
        group.full = merged.full;
      }
      return;
    }
    if (pending.size >= maxPending) {
      counters.dropped++;
      return;
    }
    const entry: DiagnosticsEntryInput = { ts, level: lvl, area, event: truncate(event, 64), message: redactText(message) };
    const clean = sanitizeContext(ctx);
    if (lvl === 'error' || lvl === 'warn') {
      const { samples: seed } = mergeSamples(undefined, samplesOf(ctx, area), area);
      if (seed) clean.samples = seed;
    }
    if (Object.keys(clean).length) entry.context = clean;
    if (error !== undefined) entry.error = describeError(error, status);
    const traceId = extra.traceId ?? traceIdOf(error);
    if (traceId) entry.traceId = truncate(traceId, 64);
    if (extra.runId) entry.runId = extra.runId;
    if (extra.key || runMarker) entry.key = true;
    if (extra.crash) entry.crash = true;
    const nth = extra.runId ? (inRun.get(extra.runId) ?? 0) + 1 : 0;
    if (extra.runId) inRun.set(extra.runId, nth);
    if (lvl === 'error' && crumbs.length && nth <= RUN_CRUMBS) entry.breadcrumbs = crumbs.slice(-BREADCRUMBS_ATTACHED);
    if (event === 'run.end' && extra.runId) inRun.delete(extra.runId);
    pending.set(groupKey, { entry, count: 1, lastTs: ts });
    if (pending.size >= flushAt || extra.crash) void flush(Boolean(extra.crash));
    else schedule();
  }

  const at =
    (level: DiagnosticsLevel) =>
    (area: DiagnosticsArea, event: string, message: string, context?: LogContext, error?: unknown, extra?: LogExtra): void => {
      try {
        record(level, area, event, message, context, error, extra);
      } catch {
        /* logging never breaks the app */
      }
    };

  const api = {
    error: at('error'),
    warn: at('warn'),
    info: at('info'),
    debug: at('debug'),
    /** A screen, a tap, a request: attached to the next error, never written by itself at Normal. */
    breadcrumb: safe((category: string, message: string, data?: Record<string, string | number | boolean>) => {
      pushCrumb({ ts: now(), category: truncate(category, 32), message: truncate(redactText(message), 200), ...(data ? { data: cleanCrumb(data) } : {}) });
    }, undefined),
    /** A sync, restore or migration: its entries carry `runId`, and it ends with a summary. */
    startRun: (area: DiagnosticsArea, message: string, context?: LogContext): Run => {
      const id = newId(10);
      let ended = false;
      const scoped =
        (level: DiagnosticsLevel) =>
        (event: string, msg: string, ctx?: LogContext, error?: unknown): void =>
          at(level)(area, event, msg, ctx, error, { runId: id });
      at('info')(area, 'run.start', message, context, undefined, { runId: id, key: true });
      return {
        id,
        area,
        error: scoped('error'),
        warn: scoped('warn'),
        info: scoped('info'),
        debug: scoped('debug'),
        end: (outcome, stats, msg) => {
          if (ended) return;
          ended = true;
          at(outcome === 'failed' ? 'warn' : 'info')(area, 'run.end', msg ?? `Fin: ${outcome}`, { outcome, ...(stats ? { stats } : {}) }, undefined, { runId: id, key: true });
          void flush(false);
        },
      };
    },
    configure: safe((next: { enabled?: boolean; level?: 'normal' | 'detailed' }) => {
      if (next.enabled !== undefined) config = { ...config, enabled: next.enabled };
      if (next.level !== undefined) config = { ...config, detailed: next.level === 'detailed' };
    }, undefined),
    /** Where batches go; entries logged before it is set wait for it. */
    setSender: safe((next: Sender | null) => {
      send = next;
      if (pending.size) schedule();
    }, undefined),
    flush,
    breadcrumbs: (): DiagnosticsCrumb[] => crumbs.slice(),
    stats: () => ({ ...counters, pending: pending.size }),
  };
  return api;
}

/** Breadcrumb data of this module's callers: free keys, but never free text. */
const cleanCrumb = (data: Record<string, string | number | boolean>): Record<string, string | number | boolean> =>
  Object.fromEntries(Object.entries(data).map(([k, v]) => [k, isSensitiveName(k) ? '***' : typeof v === 'string' ? truncate(redactText(v), 120) : v]));

/** The titles or items an entry is about: the samples it came with, and then itself. */
function samplesOf(ctx: Record<string, unknown>, area: DiagnosticsArea): unknown[] {
  const all = Array.isArray(ctx.samples) ? ctx.samples.slice(0, maxSamples(area)) : [];
  if (SUBJECT_KEYS.some((k) => ctx[k] !== undefined)) {
    all.push(Object.fromEntries([...SUBJECT_KEYS, 'step', 'reason'].filter((k) => ctx[k] !== undefined).map((k) => [k, ctx[k]])));
  }
  return all;
}

/** The different ones, undefined when there are none, and whether there is no room for more. */
function mergeSamples(samples: unknown[] | undefined, more: unknown[], area: DiagnosticsArea): { samples?: unknown[]; full: boolean } {
  let full = false;
  const out = samples ? [...samples] : [];
  const seen = new Set(out.map((s) => JSON.stringify(s)));
  let size = [...seen].reduce((n, s) => n + utf8Length(s), 0);
  for (const raw of more) {
    if (out.length >= maxSamples(area)) break;
    const sample = cleanSamples([raw])?.[0];
    if (!sample) continue;
    const key = JSON.stringify(sample);
    if (seen.has(key)) continue;
    if (out.length && size + utf8Length(key) > MAX_CONTEXT_BYTES) {
      full = true;
      continue;
    }
    seen.add(key);
    size += utf8Length(key);
    out.push(sample);
  }
  return { samples: out.length ? out : undefined, full: full || out.length >= maxSamples(area) };
}

export type Diagnostics = ReturnType<typeof createDiagnostics>;

/** The app's logger. `api.ts` connects it to the core. */
export const log: Diagnostics = createDiagnostics();

/* ───────────────────────── global capture ───────────────────────── */

let started = false;

/** `window.onerror`, unhandled rejections, `console.error`/`warn`, navigation and the background flush. */
export function startDiagnostics(): void {
  if (started || typeof window === 'undefined') return;
  started = true;
  try {
    window.addEventListener('error', (e) => {
      // Resource errors (img, script) have no `error` and bubble only in the capture phase.
      if (!(e instanceof ErrorEvent)) return;
      const where = e.filename ? `${e.filename.split(/[?#]/)[0].split('/').pop()}:${e.lineno}:${e.colno}` : undefined;
      log.error('ui', 'ui.uncaught', e.message || 'Error no capturado', { 'code.function': where }, e.error ?? e.message);
    });
    window.addEventListener('unhandledrejection', (e) => {
      log.error('ui', 'ui.unhandled_rejection', 'Promesa rechazada sin capturar', undefined, e.reason);
    });
    // console.error becomes an entry (grouped like any other); console.warn only a breadcrumb,
    // since the places that matter log their warnings explicitly, with context.
    for (const level of ['error', 'warn'] as const) {
      const original = console[level].bind(console);
      let inside = false;
      console[level] = (...args: unknown[]) => {
        original(...args);
        if (inside) return;
        inside = true;
        try {
          const err = args.find((a) => a instanceof Error);
          const text = args.map((a) => (a instanceof Error ? a.message : typeof a === 'string' ? a : messageOf(a))).join(' ');
          const tag = /^\[([\w-]+)\]/.exec(text)?.[1]?.toLowerCase() ?? '';
          if (level === 'error') log.error(areaOfTag(tag), 'console.error', text, undefined, err ?? text);
          else log.breadcrumb('console', text);
        } catch {
          /* never */
        } finally {
          inside = false;
        }
      };
    }
    // The app can be killed in the background: what is pending goes to disk first.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') void log.flush(true);
    });
    window.addEventListener('pagehide', () => void log.flush(true));
  } catch {
    /* never */
  }
}

/** Area of a `console.*` line from its `[tag]`. */
export function areaOfTag(tag: string): DiagnosticsArea {
  if (/sync/.test(tag)) return 'sync';
  if (/backup/.test(tag)) return 'backup';
  if (/restore/.test(tag)) return 'restore';
  if (/migra/.test(tag)) return 'migration';
  if (/track|anilist|mal/.test(tag)) return 'tracker';
  if (/download/.test(tag)) return 'download';
  if (/reader|lector/.test(tag)) return 'reader';
  if (/player|mpv|exo/.test(tag)) return 'player';
  if (/ext|runtime|source|kaniyomi/.test(tag)) return 'extension';
  if (/proxy|fetch|net|host/.test(tag)) return 'network';
  return 'ui';
}
