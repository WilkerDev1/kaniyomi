import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { DiagnosticsEntryInput } from '../shared/types.ts';
import {
  BREADCRUMBS_ATTACHED,
  BREADCRUMBS_KEPT,
  MAX_CONTEXT_STR,
  MAX_STR,
  classifyError,
  createDiagnostics,
  describeError,
  fingerprint,
  fnv1a64,
  normalizeMessage,
  redactText,
  redactUrl,
  sanitizeContext,
} from '../src/lib/diagnostics.ts';
import { startRunLog } from '../src/lib/runLog.ts';
import { log } from '../src/lib/diagnostics.ts';

/** A logger whose batches stay here. */
function capture(options: Parameters<typeof createDiagnostics>[0] = {}) {
  const batches: Array<{ entries: DiagnosticsEntryInput[]; flush: boolean }> = [];
  const diagnostics = createDiagnostics({ send: (entries, flush) => void batches.push({ entries, flush }), ...options });
  return { ...diagnostics, batches, entries: () => batches.flatMap((b) => b.entries) };
}

/* ───────────── redaction ───────────── */

test('URLs keep scheme, host and path; user-info and sensitive parameters go', () => {
  assert.equal(redactUrl('https://user:pw@a.com/manga/1?page=2&token=abc&api_key=k&Signature=s'), 'https://a.com/manga/1?page=2');
  assert.equal(redactUrl('https://a.com/cb#access_token=abc&state=1&tab=2'), 'https://a.com/cb#tab=2');
  assert.equal(redactUrl('https://a.com/x?sessionid=1&auth=2&code=3'), 'https://a.com/x');
  assert.equal(redactUrl('https://a.com/x?%74oken=abc&q=1'), 'https://a.com/x?q=1', 'an encoded name is still a token');
  assert.doesNotMatch(redactUrl('data:text/plain,secret'), /secret/);
});

test('free text loses credentials, headers, tokens, URLs with secrets and e-mails', () => {
  const secrets = [
    'Authorization: Bearer abcdef1234567890',
    'authorization: Basic dXNlcjpwYXNz',
    'Set-Cookie: sid=abcdef1234567890; Path=/',
    'cookie: cf_clearance=abcdef1234567890',
    'sent Bearer abcdef1234567890 twice',
    '{"password":"abcdef1234567890"}',
    'access_token=abcdef1234567890',
    'api_key: abcdef1234567890',
    'failed: https://a.com/x?token=abcdef1234567890',
    'eyJhbGciOiJI.eyJzdWIiOiIx.abcdef1234567890',
  ];
  for (const text of secrets) assert.doesNotMatch(redactText(text), /abcdef1234567890|dXNlcjpwYXNz/, text);
  assert.equal(redactText('status code: 503, code=4f9a1b, pin: 123'), 'status code: 503, code=***, pin: ***');
  assert.equal(redactText('hola someone@example.org'), 'hola <email>');
  assert.equal(redactText('HTTP 503 al abrir «One Piece»'), 'HTTP 503 al abrir «One Piece»');
});

test('contexts are allow-listed, capped and redacted', () => {
  const context = sanitizeContext({
    'source.id': 'demo',
    'media.title': 'x'.repeat(5000),
    'item.url': 'https://a.com/1?token=abc',
    password: 'abc',
    cookies: 'abc',
    stats: { ok: 1, token: 'abc', bySource: { 'demo.monkeytoon': 4, other: 'abc' }, nested: { failed: 2, apiKey: 'abc' } },
    samples: [{ 'media.id': 'a', secret: 'abc' }],
  });
  assert.doesNotMatch(JSON.stringify(context), /abc/);
  assert.equal(context['item.url'], 'https://a.com/1');
  assert.equal((context['media.title'] as string).length, MAX_CONTEXT_STR);
  assert.deepEqual(context.stats, { ok: 1, bySource: { 'demo.monkeytoon': 4 }, nested: { failed: 2 } });
  assert.deepEqual(context.samples, [{ 'media.id': 'a' }]);
  assert.ok(redactText('y'.repeat(100_000)).length <= MAX_STR);
});

/* ───────────── same rules as the core (vectors shared with redact.rs) ───────────── */

test('the fingerprint is the one of the core', () => {
  assert.equal(fnv1a64(''), 'cbf29ce484222325');
  assert.equal(fnv1a64('a'), 'af63dc4c8601ec8c');
  assert.equal(
    normalizeMessage('Chapter 12 of «One Piece» at https://a.com/x failed: 0badc0ffee12 9f8e7d6c-1a2b-3c4d-5e6f-7a8b9c0d1e2f'),
    'chapter <n> of <q> at <url> failed: <id> <id>',
  );
  assert.equal(fingerprint('source', 'source.details_failed', 'http.5xx', 'HTTP 503 for https://a.com/manga/1 «One Piece»', 's'), 'dd86a963bed46bec');
});

const CLASSIFY_VECTORS: Array<[string, number | undefined, string]> = [
  ['[cooldown host=a.com until=1 reason=rate_limited] wait', undefined, 'host.cooldown'],
  ['AbortError: The operation was aborted', undefined, 'cancelled'],
  ['HTTP 403: Just a moment... cloudflare', undefined, 'http.cloudflare'],
  ['Too many requests', undefined, 'http.rate_limited'],
  ['HTTP 404 Not Found', undefined, 'http.4xx'],
  ['upstream failed', 502, 'http.5xx'],
  ['operation timed out', undefined, 'network.timeout'],
  ['dns error: failed to lookup address', undefined, 'network.dns'],
  ['error sending request for url', undefined, 'network.connection'],
  ['invalid certificate', undefined, 'network.tls'],
  ['Invalid backup file: it is empty', undefined, 'backup.malformed'],
  ['Unknown source backup:123', undefined, 'extension.missing'],
  ['TypeError: x is not a function', undefined, 'extension.crash'],
  ['Unexpected token < in JSON at position 0', undefined, 'parse.json'],
  ['UNIQUE constraint failed: library.media_id', undefined, 'db.constraint'],
  ['Permission denied (os error 13)', undefined, 'io.permission'],
  ['something odd', undefined, 'unknown'],
];
test('errors get the same kinds as in the core', () => {
  for (const [message, status, kind] of CLASSIFY_VECTORS) assert.equal(classifyError(message, status), kind, message);
});

test('an error keeps its cause chain and a capped stack', () => {
  const info = describeError(new Error('outer', { cause: new TypeError('inner', { cause: 'token=abcdef123456' }) }));
  assert.equal(info.message, 'outer');
  assert.deepEqual(info.chain, ['TypeError: inner', 'token=***']);
  assert.ok(info.stack && info.stack.length <= 4096);
});

/* ───────────── batches and groups ───────────── */

test('identical failures travel as one entry with a count and samples', async () => {
  const l = capture();
  for (let i = 0; i < 300; i++) {
    l.error('sync', 'sync.entry_failed', 'No se pudo', { 'source.id': 's', 'media.id': `s::/${i}` }, new Error(`UNIQUE constraint failed at row ${i}`));
  }
  l.error('sync', 'sync.entry_failed', 'No se pudo', { 'source.id': 'other' }, new Error('UNIQUE constraint failed at row 1'));
  await l.flush();
  assert.equal(l.batches.length, 1);
  const [first, second] = l.entries();
  assert.equal(first.count, 300);
  assert.equal((first.context?.samples as unknown[]).length, 10);
  assert.equal(second.context?.['source.id'], 'other');
});

test('a batch goes out by itself once it is due, and at once when it is full', async () => {
  let due: (() => void) | null = null;
  const l = capture({ flushAt: 3, setTimer: (fn) => (due = fn), clearTimer: () => (due = null) });
  l.warn('ui', 'a', 'uno');
  assert.equal(l.batches.length, 0);
  (due as unknown as () => void)();
  await l.flush();
  assert.equal(l.entries().length, 1);
  for (const event of ['b', 'c', 'd']) l.warn('ui', event, event);
  await l.flush();
  assert.equal(l.entries().length, 4);
});

test('levels: Normal keeps errors, warnings and run summaries; Detallado keeps all; off keeps crashes', async () => {
  const l = capture();
  const all = () => {
    l.error('ui', 'e', 'e');
    l.warn('ui', 'w', 'w');
    l.info('ui', 'i', 'i');
    l.debug('ui', 'd', 'd');
    l.startRun('sync', 'inicio').end('ok', { total: 1 });
    l.error('ui', 'crash', 'crash', undefined, new Error('boom'), { crash: true });
  };
  const seen = async (setup: Parameters<typeof l.configure>[0]) => {
    l.configure(setup);
    l.batches.length = 0;
    all();
    await l.flush();
    return l.entries().map((e) => e.event);
  };
  assert.deepEqual(await seen({}), ['e', 'w', 'run.start', 'run.end', 'crash']);
  assert.deepEqual(await seen({ level: 'detailed' }), ['e', 'w', 'i', 'd', 'run.start', 'run.end', 'crash']);
  assert.deepEqual(await seen({ enabled: false }), ['crash']);
});

test('cancelling is not a failure', async () => {
  const l = capture();
  l.error('source', 'source.search_failed', 'x', undefined, new DOMException('The operation was aborted', 'AbortError'));
  await l.flush();
  assert.equal(l.entries().length, 0);
});

test('an error carries the last breadcrumbs, redacted', async () => {
  const l = capture();
  for (let i = 0; i < 80; i++) l.breadcrumb('user', `paso ${i} https://a.com/?token=abc`);
  assert.equal(l.breadcrumbs().length, BREADCRUMBS_KEPT);
  l.error('ui', 'e', 'e');
  await l.flush();
  const crumbs = l.entries()[0].breadcrumbs ?? [];
  assert.equal(crumbs.length, BREADCRUMBS_ATTACHED);
  assert.equal(crumbs.at(-1)?.message, 'paso 79 https://a.com/');
});

test('the entries of a run share its id, and it ends once', async () => {
  const l = capture();
  const run = l.startRun('sync', 'Sincronización iniciada');
  run.error('sync.entry_failed', 'x', { 'source.id': 's' }, new Error('nope'));
  run.end('partial', { failures: 1 });
  run.end('ok');
  await l.flush();
  const entries = l.entries();
  assert.deepEqual(entries.map((e) => e.event), ['run.start', 'sync.entry_failed', 'run.end']);
  assert.ok(entries.every((e) => e.runId === run.id));
  assert.deepEqual(entries[2].context, { outcome: 'partial', stats: { failures: 1 } });
});

test('a run log counts its failures by step, kind and source', async () => {
  const seen: DiagnosticsEntryInput[] = [];
  log.setSender((entries) => void seen.push(...entries));
  const diary = startRunLog('sync', 'Sincronización iniciada');
  diary.failed('library-add', { mediaId: 'aniyomi-bridge::9::/a', title: 'Uno' }, new Error('UNIQUE constraint failed'));
  diary.failed('library-add', { mediaId: 'aniyomi-bridge::9::/b', title: 'Dos' }, new Error('UNIQUE constraint failed'));
  diary.failed('progress', { sourceId: 'demo' }, new Error('database is locked'));
  diary.end({ library: 2 });
  await log.flush();
  const end = seen.find((e) => e.event === 'run.end');
  const stats = end?.context?.stats as Record<string, unknown>;
  assert.equal(end?.context?.outcome, 'partial');
  assert.equal(stats.failures, 3);
  assert.deepEqual(stats.byStep, { 'library-add': 2, progress: 1 });
  assert.deepEqual(stats.byKind, { 'db.constraint': 2, 'db.error': 1 });
  assert.deepEqual(stats.bySource, { 'aniyomi-bridge::9': 2, demo: 1 });
  assert.equal(seen.find((e) => e.event === 'sync.entry_failed')?.count, 2);
});

/* ───────────── it never breaks the app ───────────── */

test('logging never throws, whatever it is given', async () => {
  const l = capture({
    send: () => {
      throw new Error('the core is gone');
    },
  });
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const hostile = {
    get message(): string {
      throw new Error('no');
    },
  };
  for (const err of [undefined, null, 0, 'text', circular, hostile, new Error('x'), Symbol('s'), 10n, () => 1]) {
    l.error('ui', 'e', 'message', { 'source.id': circular, 'media.title': err } as never, err);
  }
  l.error('ui', undefined as never, undefined as never, null as never, null);
  l.warn(null as never, 'x', { not: 'a string' } as never);
  l.breadcrumb(undefined as never, undefined as never);
  await l.flush(true);
  assert.ok(l.stats().failedSends >= 1);
});

/* ───────────── cost ───────────── */

test('a sync with 10,000 failures of 200 sources is cheap', async () => {
  const l = capture();
  const run = l.startRun('sync', 'Sincronización iniciada');
  const startedAt = performance.now();
  for (let i = 0; i < 10_000; i++) {
    run.error('sync.entry_failed', 'No se pudo completar un cambio (library-add)', { 'source.id': `source-${i % 200}`, 'media.id': `source-${i % 200}::/manga/${i}`, 'media.title': `Obra ${i}` }, new Error(`HTTP 503 for https://site-${i % 200}.example/manga/${i}`));
  }
  const elapsed = performance.now() - startedAt;
  run.end('partial', { failures: 10_000 });
  await l.flush();
  const failed = l.entries().filter((e) => e.event === 'sync.entry_failed');
  assert.equal(
    failed.reduce((n, e) => n + (e.count ?? 1), 0),
    10_000,
    'every failure is counted',
  );
  assert.ok(l.entries().length < 1000, `${l.entries().length} entries sent`);
  console.log(`10,000 failures logged in ${elapsed.toFixed(0)} ms, ${l.entries().length} entries sent`);
  assert.ok(elapsed < 1500, `${elapsed.toFixed(0)} ms`);
});
