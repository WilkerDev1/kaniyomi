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
  isSensitiveName,
  normalizeMessage,
  redactText,
  redactUrl,
  sanitizeContext,
  truncate,
} from '../src/lib/diagnostics.ts';
import vectors from './diagnostics-vectors.json' with { type: 'json' };
import { startRunLog } from '../src/lib/runLog.ts';
import { log } from '../src/lib/diagnostics.ts';

/** A logger whose batches stay here. */
function capture(options: Parameters<typeof createDiagnostics>[0] = {}) {
  const batches: Array<{ entries: DiagnosticsEntryInput[]; flush: boolean }> = [];
  const diagnostics = createDiagnostics({ send: (entries, flush) => void batches.push({ entries, flush }), ...options });
  return { ...diagnostics, batches, entries: () => batches.flatMap((b) => b.entries) };
}

/* ───────────── redaction ───────────── */

/** `[input, expected]`; a second pass changes nothing, because the core redacts again. */
function sameAs(list: string[][], f: (s: string) => string) {
  for (const [input, expected] of list) {
    assert.equal(f(input), expected, input);
    assert.equal(f(expected), expected, `twice: ${input}`);
  }
}

test('secrets in free text and URLs are masked, and what identifies a failure stays', () => {
  sameAs(vectors.text, redactText);
  sameAs(vectors.url, redactUrl);
});

test('names are sensitive by word: «signed» is not «sig»', () => {
  for (const name of vectors.sensitiveNames.yes) assert.equal(isSensitiveName(name), true, name);
  for (const name of vectors.sensitiveNames.no) assert.equal(isSensitiveName(name), false, name);
});

test('redacting 8 KB of anything does not block the screen', () => {
  for (const unit of ['a.', 'a@', '\\', '"', '[', '{"', '://', '=', '%3D', 'token ', 'key «', 'a.a:', 'key:', 'name:"', '/home/', 'eyJ', '«', 'a=[', 'token=\\"', '😀@', '<', '>', '<token>', '<token ', 'value="', 'value:«name:"token"', 'name="token"\r\n', 'name="token"\r\n\r\n', '%40', '%3A%40', 'curl -u ', ' -u "', '\ntoken\t', ']=', '[1]=', 'name=token,', '/mnt/c/users/', 'access=']) {
    const text = unit.repeat(8192 / unit.length);
    redactText(text); // the first one also compiles the code
    const startedAt = performance.now();
    redactText(text);
    redactUrl(text);
    const elapsed = performance.now() - startedAt;
    // It takes 1 to 10 ms; the patterns took 50 to 85 for one text, and seconds when nested.
    assert.ok(elapsed < 100, `${unit}: ${elapsed.toFixed(0)} ms`);
  }
});

/** A page of a source, a base64 body or a database dump inside an error: nothing caps them before they get here. */
test('an enormous error message does not block the screen', async () => {
  const Health = await import('../src/lib/sourceHealth.ts');
  const { needsSettings } = await import('../src/lib/sourceSettings.ts');
  const jobs: Record<string, (text: string) => unknown> = {
    classifyError,
    describeError: (text) => describeError(new Error(text, { cause: text })),
    redactUrl,
    normalizeMessage,
    sanitizeContext: (text) => sanitizeContext({ reason: text, 'item.url': text, 'media.id': `a::${text}` }),
    'sourceHealth.classifyError': Health.classifyError,
    stripCooldownPrefix: Health.stripCooldownPrefix,
    needsSettings,
  };
  const units = ['a', 'a.', 'A1b2', ' ', 'x ', '«', '"', 'http ', 'http   ', 'status', 'source "', '[cooldown ', '[cooldown host=', '[cooldown host=a until=1', 'https://', 'set ', 'server ', 'settings\n', 'request to '];
  for (const [name, job] of Object.entries(jobs)) {
    for (const unit of units) {
      const text = `x${unit.repeat(200_000 / unit.length)}x`;
      const startedAt = performance.now();
      job(text);
      const elapsed = performance.now() - startedAt;
      assert.ok(elapsed < 250, `${name}(«${unit}»…): ${elapsed.toFixed(0)} ms`);
    }
  }
  // What matters of a message is at its beginning.
  assert.equal(classifyError(`HTTP 503 ${'a'.repeat(100_000)}`), 'http.5xx');
});

test('cuts are by character: never half an emoji', () => {
  for (const [text, max, expected] of vectors.truncate as Array<[string, number, string]>) assert.equal(truncate(text, max), expected);
  const cut = redactText(`${'a'.repeat(MAX_STR - 2)}😀😀😀`);
  assert.equal(Array.from(cut).length, MAX_STR);
  assert.doesNotMatch(cut, /[\ud800-\udfff]…$/u);
  assert.equal(redactText('mitad \ud83d y \ude00\ude00 fin'), 'mitad \ufffd y \ufffd\ufffd fin');
});

test('contexts are allow-listed, capped and redacted', () => {
  const context = sanitizeContext({
    'source.id': 'demo',
    'media.title': 'x'.repeat(5000),
    'item.url': 'https://a.com/1?token=abc',
    password: 'abc',
    cookies: 'abc',
    stats: { ok: 1, token: 'abc', bySource: { 'demo.monkeytoon': 4, other: 'abc' }, nested: { failed: 2, apiKey: 'abc' } },
    samples: [{ 'media.id': 'a', secret: 'abc', step: 'chapters', index: 3, reason: 'x' }],
  });
  assert.doesNotMatch(JSON.stringify(context), /abc/);
  assert.equal(context['item.url'], 'https://a.com/1?token=***');
  assert.equal((context['media.title'] as string).length, MAX_CONTEXT_STR);
  assert.deepEqual(context.stats, { ok: 1, bySource: { 'demo.monkeytoon': 4 }, nested: { failed: 2 } });
  assert.deepEqual(context.samples, [{ 'media.id': 'a', step: 'chapters', index: 3, reason: 'x' }]);
  assert.ok(redactText('y'.repeat(100_000)).length <= MAX_STR);
});

/* ───────────── same rules as the core (vectors shared with redact.rs) ───────────── */

test('the fingerprint is the one of the core', () => {
  assert.equal(fnv1a64(''), 'cbf29ce484222325');
  assert.equal(fnv1a64('a'), 'af63dc4c8601ec8c');
  for (const [message, expected] of vectors.normalize) assert.equal(normalizeMessage(message), expected);
  for (const { message, context, fingerprint: expected } of vectors.fingerprints) {
    assert.equal(fingerprint('source', 'source.details_failed', 'http.5xx', message, context), expected);
  }
});

test('errors get the same kinds as in the core', () => {
  for (const [message, status, kind] of vectors.classify as Array<[string, number | null, string]>) assert.equal(classifyError(message, status ?? undefined), kind, message);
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

test('a restore names up to 100 titles, within the size', async () => {
  const l = capture();
  for (let i = 0; i < 24; i++) l.warn('restore', 'restore.few', 'x', { 'media.title': `T${i}` }, new Error('malformed'));
  for (let i = 0; i < 300; i++) l.warn('restore', 'restore.many', 'x', { 'media.title': `T${i}` }, new Error('malformed'));
  for (let i = 0; i < 300; i++) l.warn('restore', 'restore.long', 'x', { 'media.title': `${i} ${'título larguísimo '.repeat(8)}` }, new Error('malformed'));
  await l.flush();
  const [few, many, long] = l.entries().map((e) => e.context?.samples as unknown[]);
  assert.deepEqual([few.length, many.length], [24, 100]);
  assert.ok(long.length < 100 && JSON.stringify(long).length <= 8 * 1024 + 256, String(long.length));
});

test('different failures with the same text stay apart, and samples are merged', async () => {
  const l = capture();
  const fail = (context: Record<string, unknown>, runId?: string) => l.error('sync', 'sync.entry_failed', 'No se pudo', context, new Error('HTTP 500'), { runId });
  fail({ 'source.id': 's', step: 'details' }, 'r1');
  fail({ 'source.id': 's', step: 'chapters' }, 'r1');
  fail({ 'source.id': 's', step: 'details' }, 'r2');
  for (let i = 0; i < 3; i++) fail({ 'source.id': 's', step: 'details', 'media.title': `T${i}`, samples: [{ 'media.title': `S${i}`, reason: 'por qué' }] }, 'r1');
  await l.flush();
  assert.equal(l.entries().length, 3);
  assert.deepEqual(l.entries()[0].context?.samples, [
    { 'media.title': 'S0', reason: 'por qué' },
    { 'media.title': 'T0', step: 'details' },
    { 'media.title': 'S1', reason: 'por qué' },
    { 'media.title': 'T1', step: 'details' },
    { 'media.title': 'S2', reason: 'por qué' },
    { 'media.title': 'T2', step: 'details' },
  ]);
});

test('a batch the core refuses is sent one by one, and what is lost is told', async () => {
  const got: DiagnosticsEntryInput[] = [];
  const l = createDiagnostics({
    send: async (entries) => {
      if (entries.some((e) => e.event === 'bad')) throw new Error('invalid args');
      got.push(...entries);
    },
  });
  for (const event of ['a', 'bad', 'b', 'c']) l.warn('ui', event, event);
  await l.flush();
  assert.deepEqual(got.map((e) => e.event), ['a', 'b', 'c']);
  await l.flush();
  assert.equal(got.at(-1)?.event, 'logs.renderer_lost');
  assert.equal(got.at(-1)?.context?.count, 1);
  assert.equal(l.stats().lost, 1);
});

test('with the core down there are few calls, and the count of losses survives', async () => {
  let down = true;
  let calls = 0;
  const got: DiagnosticsEntryInput[] = [];
  const l = createDiagnostics({
    send: async (entries) => {
      calls++;
      if (down) throw new Error('gone');
      got.push(...entries);
    },
  });
  for (let i = 0; i < 100; i++) l.warn('ui', `e${String.fromCharCode(97 + (i % 26))}${Math.floor(i / 26)}`, 'x');
  await l.flush();
  assert.ok(calls <= 6, `${calls} calls`);
  l.warn('ui', 'more', 'x');
  await l.flush();
  down = false;
  l.warn('ui', 'back', 'x');
  await l.flush();
  assert.equal(got.find((e) => e.event === 'logs.renderer_lost')?.context?.count, 101);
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
  // The word inside a real failure, or an operation that says it failed, stays.
  l.error('source', 'source.search_failed', 'x', undefined, new Error('Transaction aborted: disk I/O error'));
  l.error('restore', 'restore.failed', 'x', undefined, new Error('Cancelado'));
  await l.flush();
  assert.deepEqual(l.entries().map((e) => e.level), ['error', 'error']);
});

test('an error carries the last breadcrumbs, redacted', async () => {
  const l = capture();
  for (let i = 0; i < 80; i++) l.breadcrumb('user', `paso ${i} https://a.com/?token=abc`);
  assert.equal(l.breadcrumbs().length, BREADCRUMBS_KEPT);
  l.error('ui', 'e', 'e');
  await l.flush();
  const crumbs = l.entries()[0].breadcrumbs ?? [];
  assert.equal(crumbs.length, BREADCRUMBS_ATTACHED);
  assert.equal(crumbs.at(-1)?.message, 'paso 79 https://a.com/?token=***');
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
