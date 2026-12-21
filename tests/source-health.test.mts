import test from 'node:test';
import assert from 'node:assert/strict';
import type { ExtensionHealth, HostCooldown } from '../shared/types.ts';
import {
  HEALTH_TTL_MS,
  PROTECTED_TTL_MS,
  classifyError,
  cooldownExplanation,
  createHostGate,
  createSourceHealth,
  formatPause,
  healthLabel,
  normalizeHost,
  parseCooldownError,
  searchProblem,
  stripCooldownPrefix,
} from '../src/lib/sourceHealth.ts';

const T0 = 1_800_000_000_000;
const MIN = 60_000;

const SOURCES = [
  { id: 'mangadex-es', name: 'MangaDex (ES)', baseUrl: 'https://mangadex.org' },
  { id: 'mangadex-en', name: 'MangaDex (EN)', baseUrl: 'https://api.mangadex.org/' },
  { id: 'foo', name: 'Foo', baseUrl: 'https://www.foo.com/' },
  { id: 'bar', name: 'Bar', baseUrl: 'https://bar.net' },
  { id: 'manhwaweb-es', name: 'ManhwaWeb', baseUrl: 'https://manhwaweb.com' },
];

function setup() {
  const clock = { now: T0, offline: false };
  const engine = createSourceHealth({ now: () => clock.now, isOffline: () => clock.offline });
  engine.setSources(SOURCES);
  const ok = (id: string, ms = 100) => {
    const t = engine.begin(id);
    clock.now += ms;
    engine.succeeded(t);
  };
  return { clock, engine, ok, status: (id: string) => engine.health(id).status };
}

const cooldownError = (host: string, until: number, reason = 'rate_limited') => new Error(`[cooldown host=${host} until=${until} reason=${reason}] Demasiadas peticiones. Espera un poco.`);
const cooldown = (host: string, until: number): HostCooldown => ({ host, until, reason: 'rate_limited', strikes: 1 });

/* ───── errors ───── */

test('the cooldown prefix is read and never shown', () => {
  const parsed = parseCooldownError(cooldownError('api.mangadex.org', T0, 'challenge'));
  assert.deepEqual(parsed, { host: 'mangadex.org', until: T0, reason: 'challenge', message: 'Demasiadas peticiones. Espera un poco.' });
  // Other layers wrap it.
  const wrapped = `La extensión falló: [cooldown host=foo.com:8443 until=${T0} reason=blocked] Foo está en pausa`;
  assert.equal(parseCooldownError(wrapped)?.host, 'foo.com:8443');
  assert.equal(stripCooldownPrefix(wrapped), 'La extensión falló: Foo está en pausa');
  // Malformed or empty ones do not leak either.
  assert.equal(stripCooldownPrefix('[cooldown host=foo.com] Espera'), 'Espera');
  assert.doesNotMatch(stripCooldownPrefix(`[cooldown host=foo.com until=${T0} reason=blocked]`), /cooldown/);
  assert.equal(stripCooldownPrefix('El sitio respondió con HTTP 500'), 'El sitio respondió con HTTP 500');
  assert.equal(stripCooldownPrefix(undefined), '');
  assert.equal(parseCooldownError('HTTP 429'), null);
});

test('errors are told apart', () => {
  const kinds: Array<[string, string]> = [
    [`[cooldown host=a.b until=${T0} reason=blocked] x`, 'cooldown'],
    ['HTTP 429 Too Many Requests for https://foo.com', 'blocked'],
    ['El sitio bloqueó la petición (HTTP 403), posiblemente por Cloudflare', 'blocked'],
    ['El sitio respondió con un error HTTP 500', 'server'],
    ['HTTP 404 Not Found for https://foo.com/cloudflare-challenge', 'answered'],
    ['No se pudo encontrar el sitio. Revisa tu conexión (Unable to resolve host "foo.com")', 'network'],
    ['Request to api.mangadex.org failed: timed out', 'network'],
    ['Kaniyomi fetch bridge returned HTTP 502', 'network'],
    ['fetch failed', 'network'],
    ['La extensión falló: Index 0 out of bounds for length 0', 'other'],
  ];
  for (const [message, kind] of kinds) assert.equal(classifyError(message).kind, kind, message);
});

test('hosts are normalized', () => {
  const cases: Array<[string | undefined, string]> = [
    ['https://www.Foo.com/path?q=1', 'foo.com'],
    ['WWW.FOO.COM', 'foo.com'],
    ['foo.com:443', 'foo.com'],
    ['http://foo.com:80/', 'foo.com'],
    ['https://foo.com:8443/', 'foo.com:8443'],
    ['https://api.foo.com', 'api.foo.com'],
    ['https://uploads.mangadex.org/covers/a.jpg', 'mangadex.org'],
    ['api.mangadex.org', 'mangadex.org'],
    ['https://notmangadex.org', 'notmangadex.org'],
    ['data:image/png;base64,AAAA', ''],
    ['', ''],
    [undefined, ''],
  ];
  for (const [input, host] of cases) assert.equal(normalizeHost(input), host, String(input));
});

/* ───── passive health ───── */

test('a cooldown pauses every source of the host until it ends', () => {
  const { clock, engine, ok, status } = setup();
  assert.equal(status('foo'), 'unknown');
  ok('foo', 230);
  assert.equal(healthLabel(engine.health('foo'), clock.now), 'Activa · 230 ms');

  const until = clock.now + 4 * MIN;
  engine.failed(engine.begin('mangadex-es'), cooldownError('api.mangadex.org', until));
  for (const id of ['mangadex-es', 'mangadex-en']) {
    const h = engine.health(id);
    assert.equal(h.status, 'cooldown');
    assert.equal(h.cooldownUntil, until);
    assert.equal(h.cooldownReason, 'rate_limited');
    assert.equal(healthLabel(h, clock.now), 'En pausa · 4 min');
  }
  assert.equal(status('foo'), 'online');
  assert.deepEqual(engine.activeCooldowns().map((c) => c.host), ['mangadex.org']);
  assert.throws(() => engine.assertNotPaused('mangadex-en'), /^Error: \[cooldown host=mangadex\.org /);

  clock.now = until;
  assert.equal(status('mangadex-en'), 'unknown');
  assert.equal(engine.activeCooldowns().length, 0);
});

test('a request sent before the cooldown cannot end it', () => {
  const { clock, engine, ok, status } = setup();
  const early = engine.begin('foo');
  clock.now += 500;
  engine.applyEvent({ host: 'www.foo.com', cooldown: cooldown('www.foo.com', clock.now + 10 * MIN) });
  clock.now += 500;
  engine.succeeded(early);
  assert.equal(status('foo'), 'cooldown');
  // Nor does an event without `cleared`.
  engine.applyEvent({ host: 'foo.com', status: 'online', latencyMs: 80, checkedAt: clock.now });
  assert.equal(status('foo'), 'cooldown');
  // The same pause reported again does not move its start.
  engine.failed(engine.begin('foo'), cooldownError('foo.com', clock.now - 500 + 10 * MIN));
  // «Reintentar ahora»: sent during the pause and answered.
  clock.now += 10;
  ok('foo');
  assert.equal(status('foo'), 'online');
});

test('an error that arrives after the cooldown was cleared does not bring it back', () => {
  const { clock, engine, status } = setup();
  const until = clock.now + 10 * MIN;
  engine.applyEvent({ host: 'foo.com', cooldown: cooldown('foo.com', until) });
  const late = engine.begin('foo');
  clock.now += 100;
  engine.applyEvent({ host: 'foo.com', cleared: true });
  clock.now += 100;
  engine.failed(late, cooldownError('foo.com', until));
  assert.notEqual(status('foo'), 'cooldown');
  // A new one does.
  engine.failed(engine.begin('foo'), cooldownError('foo.com', clock.now + 20 * MIN));
  assert.equal(status('foo'), 'cooldown');
});

test('the API of a site pauses its sources, but a video host does not', () => {
  const { clock, engine, status } = setup();
  engine.failed(engine.begin('bar', true), cooldownError('videos.example', clock.now + MIN));
  assert.notEqual(status('bar'), 'cooldown');
  assert.ok(engine.cooldownForHost('videos.example'));
  engine.failed(engine.begin('bar'), cooldownError('api.bar.net', clock.now + MIN));
  assert.equal(status('bar'), 'cooldown');
  engine.applyEvent({ host: 'api.bar.net', cleared: true });
  assert.notEqual(status('bar'), 'cooldown');
});

test('a pause of this device does not reach the Anime Bridge, nor the other way round', () => {
  const { clock, engine, ok, status } = setup();
  const local = 'apk-anime::x.es.foo::7';
  const [bridge, otherLang, otherSite] = ['aniyomi-bridge::7', 'aniyomi-bridge::8', 'aniyomi-bridge::9'];
  engine.setSources([
    { id: local, name: 'Foo', baseUrl: 'https://www.foo.com' },
    { id: bridge, name: 'Foo', baseUrl: 'https://www.foo.com' },
    { id: otherLang, name: 'Foo (EN)', baseUrl: 'https://foo.com/en' },
    { id: otherSite, name: 'Bar', baseUrl: 'https://bar.net' },
  ]);
  ok(bridge);
  engine.failed(engine.begin(local), cooldownError('foo.com', T0 + 10 * MIN));
  assert.deepEqual([status(local), status(bridge)], ['cooldown', 'online']);
  engine.assertNotPaused(bridge);
  // Nor does an answer that the server got end the pause of this device.
  clock.now += 1000;
  ok(bridge);
  engine.applyEvent({ host: 'foo.com', status: 'offline' });
  assert.deepEqual([status(local), status(bridge)], ['cooldown', 'online']);

  engine.applyEvent({ host: 'foo.com', cleared: true });
  ok(local);
  engine.failed(engine.begin(bridge), new Error('El servidor del Puente de Anime está dejando descansar a este sitio: demasiadas peticiones'));
  assert.deepEqual([status(local), status(bridge)], ['online', 'degraded']);

  // Bulk requests still wait for each other when the server sends them to the same site.
  assert.equal(engine.hostOfSource(bridge), engine.hostOfSource(otherLang));
  assert.equal(new Set([local, bridge, otherSite].map(engine.hostOfSource)).size, 3);
});

test('an answer after the pause of its API ends it, but one sent before or from a third party does not', () => {
  const { clock, engine, ok, status } = setup();
  const early = engine.begin('bar');
  clock.now += 10;
  engine.failed(engine.begin('bar'), cooldownError('api.bar.net', clock.now + 10 * MIN));
  assert.equal(engine.health('bar').host, 'api.bar.net');
  clock.now += 10;
  engine.succeeded(early);
  engine.succeeded(engine.begin('bar', true));
  assert.equal(status('bar'), 'cooldown');

  ok('bar');
  assert.equal(status('bar'), 'online');
  assert.equal(engine.cooldownForHost('api.bar.net'), undefined);
  assert.equal(engine.getSnapshot().bar.status, 'online');

  // The site and its API paused at once: the answer ends both.
  engine.applyEvent({ host: 'bar.net', cooldown: cooldown('bar.net', clock.now + 5 * MIN) });
  engine.applyEvent({ host: 'api.bar.net', cooldown: cooldown('api.bar.net', clock.now + 10 * MIN) });
  clock.now += 10;
  ok('bar');
  assert.equal(status('bar'), 'online');
  assert.equal(engine.activeCooldowns().length, 0);
});

test('a probe answered by another host pauses the source', () => {
  const probe = (until: number): ExtensionHealth => ({
    id: 'manhwaweb-es',
    status: 'cooldown',
    latencyMs: 0,
    checkedAt: T0,
    cooldownUntil: until,
    cooldownReason: 'rate_limited',
    host: 'api.manhwaweb.com',
    message: `[cooldown host=api.manhwaweb.com until=${until} reason=rate_limited] Espera`,
  });
  // Whether the core had already announced the pause of that host or not.
  for (const announced of [false, true]) {
    const { clock, engine, ok, status } = setup();
    const until = clock.now + 10 * MIN;
    ok('manhwaweb-es');
    if (announced) {
      engine.applyEvent({ host: 'api.manhwaweb.com', cooldown: cooldown('api.manhwaweb.com', until) });
      assert.equal(status('manhwaweb-es'), 'online');
    }
    assert.ok(engine.mergeProbe([probe(until)]));
    const h = engine.health('manhwaweb-es');
    assert.deepEqual([h.status, h.host, h.cooldownUntil], ['cooldown', 'api.manhwaweb.com', until]);
    assert.equal(engine.getSnapshot()['manhwaweb-es'].status, 'cooldown');
    if (!announced) assert.equal(h.message, 'Espera');
    assert.equal(status('foo'), 'unknown');
    clock.now += 10;
    ok('manhwaweb-es');
    assert.equal(status('manhwaweb-es'), 'online');
  }
});

test('the prefix is removed from the pauses listed by the core', () => {
  const { clock, engine } = setup();
  const until = clock.now + MIN;
  engine.replaceCooldowns([{ ...cooldown('foo.com', until), message: `[cooldown host=foo.com until=${until} reason=blocked] Espera` }], clock.now);
  assert.equal(engine.health('foo').message, 'Espera');
});

test('observations expire after 30 minutes, cooldowns only when they end', () => {
  const { clock, engine, ok, status } = setup();
  ok('foo');
  engine.applyEvent({ host: 'bar.net', cooldown: cooldown('bar.net', clock.now + 120 * MIN) });
  clock.now += HEALTH_TTL_MS - 1;
  assert.equal(status('foo'), 'online');
  clock.now += 1;
  assert.equal(status('foo'), 'unknown');
  assert.equal(healthLabel(engine.health('foo')), 'Sin datos todavía');
  assert.equal(status('bar'), 'cooldown');
  engine.refresh();
  assert.equal(engine.getSnapshot().foo.status, 'unknown');
  assert.equal(engine.getSnapshot().bar.status, 'cooldown');
});

test('without connection nothing changes and no cooldown starts', () => {
  const { clock, engine, ok, status } = setup();
  ok('foo');
  ok('bar');
  clock.offline = true;
  for (const id of ['foo', 'bar', 'mangadex-es']) engine.failed(engine.begin(id), new Error('fetch failed'));
  assert.deepEqual([status('foo'), status('bar'), status('mangadex-es')], ['online', 'online', 'unknown']);
  assert.equal(engine.mergeProbe([{ id: 'foo', status: 'offline', latencyMs: 0, checkedAt: clock.now }]), false);
  assert.equal(status('foo'), 'online');
  assert.equal(engine.activeCooldowns().length, 0);
});

test('several hosts failing at once are the fault of the device, even if it says it is online', () => {
  const { clock, engine, ok, status } = setup();
  ok('foo');
  ok('bar');
  clock.now += 1000;
  engine.failed(engine.begin('foo'), new Error('fetch failed'));
  assert.equal(status('foo'), 'offline');
  clock.now += 1000;
  engine.failed(engine.begin('bar'), new Error('fetch failed'));
  assert.deepEqual([status('foo'), status('bar')], ['online', 'online']);
  assert.equal(engine.activeCooldowns().length, 0);

  const down = (id: string): ExtensionHealth => ({ id, status: 'offline', latencyMs: 0, checkedAt: clock.now });
  assert.equal(engine.mergeProbe([down('foo'), down('bar')]), false);
  assert.equal(status('foo'), 'online');

  // One host alone is really down, and says so.
  ok('bar');
  clock.now += MIN;
  engine.failed(engine.begin('foo'), new Error('fetch failed'));
  assert.deepEqual([status('foo'), status('bar')], ['offline', 'online']);
  assert.equal(healthLabel(engine.health('foo')), 'Sin conexión');
});

test('a refusal without a cooldown is shown as such', () => {
  const { engine, ok } = setup();
  ok('foo');
  engine.failed(engine.begin('foo'), 'El sitio bloqueó la petición (HTTP 403), posiblemente por Cloudflare');
  engine.failed(engine.begin('bar'), 'HTTP 403 Forbidden for https://bar.net/x');
  assert.equal(healthLabel(engine.health('foo')), 'Bloqueo Cloudflare');
  assert.equal(healthLabel(engine.health('bar')), 'Restringida');
});

/* ───── protected by their site ───── */

const challenge = (host: string, until: number, strikes = 1): HostCooldown => ({ host, until, reason: 'challenge', strikes });
const asked = (cooldown: HostCooldown) => ({ host: cooldown.host, cooldown });

test('a challenge at first contact is «Protegida por su web», without a time, and only for that site', () => {
  const { clock, engine } = setup();
  engine.failed(engine.begin('foo'), cooldownError('foo.com', T0 + 10 * MIN, 'challenge'));
  const paused = engine.health('foo');
  assert.deepEqual([paused.status, paused.protectedBySite, healthLabel(paused, clock.now)], ['cooldown', true, 'Protegida por su web']);
  assert.doesNotMatch(cooldownExplanation('Foo', paused.cooldownReason, true) + searchProblem('cooldown', false, true), /\d|min|rato|más tarde/);
  assert.deepEqual([engine.isProtected('bar'), engine.isProtected('manhwaweb-es')], [false, false]);
  // The pause ends, the site is still like that as far as anyone knows.
  clock.now += 11 * MIN;
  assert.equal(engine.cooldownForSource('foo'), undefined);
  assert.doesNotThrow(() => engine.assertNotPaused('foo'));
  assert.equal(healthLabel(engine.health('foo')), 'Protegida por su web');
  // The other pauses are not that.
  engine.failed(engine.begin('bar'), cooldownError('bar.net', clock.now + 10 * MIN));
  assert.equal(engine.isProtected('bar'), false);
  assert.equal(healthLabel(engine.health('bar'), clock.now), 'En pausa · 10 min');
});

test('an extension that says so itself, without a pause, is protected too', () => {
  const { engine } = setup();
  engine.failed(engine.begin('foo'), 'Cloudflare bypass currently disabled');
  assert.equal(engine.isProtected('foo'), true);
  // A video host asking for it says nothing of the source.
  engine.failed(engine.begin('bar', true), 'HTTP 403 captcha');
  assert.equal(engine.isProtected('bar'), false);
});

test('a source that worked is only paused, until its site has asked three times in a row', () => {
  const { clock, engine, ok, status } = setup();
  ok('foo');
  engine.applyEvent(asked(challenge('foo.com', clock.now + 10 * MIN)));
  assert.deepEqual([status('foo'), engine.isProtected('foo')], ['cooldown', false]);
  engine.applyEvent(asked(challenge('foo.com', clock.now + 40 * MIN, 3)));
  assert.equal(engine.isProtected('foo'), true);
});

test('a protected source comes back by itself: with an answer, or a day later', () => {
  const { clock, engine, ok, status } = setup();
  for (const host of ['mangadex.org', 'foo.com']) engine.applyEvent(asked(challenge(host, T0 + 10 * MIN)));
  clock.now += 11 * MIN;
  // One answer is enough for every source of the site.
  ok('mangadex-es');
  assert.deepEqual([engine.isProtected('mangadex-es'), engine.isProtected('mangadex-en'), engine.isProtected('foo')], [false, false, true]);
  assert.equal(status('mangadex-es'), 'online');
  clock.now = T0 + PROTECTED_TTL_MS - 1;
  assert.equal(engine.isProtected('foo'), true);
  clock.now += 1;
  assert.deepEqual([engine.isProtected('foo'), status('foo')], [false, 'unknown']);
});

test('protected sources are remembered between runs, never for longer than a day', () => {
  let saved: Record<string, number> = {};
  const clock = { now: T0 };
  const start = () => {
    const engine = createSourceHealth({ now: () => clock.now, isOffline: () => false, memory: { load: () => saved, save: (list) => void (saved = list) } });
    engine.setSources(SOURCES);
    return engine;
  };
  start().applyEvent(asked(challenge('foo.com', T0 + 10 * MIN)));
  assert.deepEqual(saved, { foo: T0 + PROTECTED_TTL_MS });
  clock.now += 60 * MIN;
  const next = start();
  assert.equal(healthLabel(next.health('foo')), 'Protegida por su web');
  // A clock moved back does not make it longer.
  clock.now = T0 - 48 * 60 * MIN;
  assert.equal(next.isProtected('foo'), false);
  clock.now = T0 + 60 * MIN;
  next.forgetProtected();
  assert.deepEqual([next.isProtected('foo'), saved], [false, {}]);
});

test('probes are merged by source and skip what is paused or fresh', () => {
  const { clock, engine, ok, status } = setup();
  ok('foo');
  engine.applyEvent({ host: 'mangadex.org', cooldown: cooldown('mangadex.org', clock.now + 10 * MIN) });
  assert.deepEqual(engine.probePlan(['mangadex-es', 'mangadex-en', 'foo', 'bar']), { due: ['bar.net'], paused: ['mangadex.org'], fresh: ['foo.com'] });
  assert.ok(
    engine.mergeProbe([
      { id: 'bar', status: 'online', latencyMs: 42, checkedAt: clock.now },
      { id: 'mangadex-es', status: 'online', latencyMs: 42, checkedAt: clock.now },
      { id: 'foo', status: 'offline', latencyMs: 0, checkedAt: clock.now - 5000 },
    ]),
  );
  assert.deepEqual([status('foo'), status('bar'), status('mangadex-es')], ['online', 'online', 'cooldown']);
});

test('the list of the core wins over what was known before asking for it', () => {
  const { clock, engine, status } = setup();
  engine.applyEvent({ host: 'foo.com', cooldown: cooldown('foo.com', clock.now + 10 * MIN) });
  const requestedAt = ++clock.now;
  clock.now += 5;
  engine.applyEvent({ host: 'bar.net', cooldown: cooldown('bar.net', clock.now + 10 * MIN) });
  engine.replaceCooldowns([cooldown('mangadex.org', clock.now + MIN)], requestedAt);
  assert.deepEqual([status('foo'), status('bar'), status('mangadex-en')], ['unknown', 'cooldown', 'cooldown']);
});

test('pauses are written in minutes and hours', () => {
  assert.equal(formatPause(T0 + 1, T0), '1 min');
  assert.equal(formatPause(T0 + 12 * MIN, T0), '12 min');
  assert.equal(formatPause(T0 + 60 * MIN, T0), '1 h');
  assert.equal(formatPause(T0 + 80 * MIN, T0), '1 h 20 min');
});

/* ───── one request at a time per host ───── */

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

test('a host never gets two requests at once, not even after a timeout', async () => {
  const gate = createHostGate({ gap: () => 0 });
  let running = 0;
  let most = 0;
  const job = (ms: number) => async () => {
    most = Math.max(most, ++running);
    await tick(ms);
    running--;
    return ms;
  };
  const slow = gate.run('a', job(60), { timeoutMs: 10 });
  const next = gate.run('a', job(1));
  const other = gate.run('b', async () => 'b');
  assert.equal(await other, 'b');
  await assert.rejects(slow, /tardó demasiado/);
  assert.equal(running, 1); // still busy with the one that timed out
  assert.equal(await next, 1);
  await gate.whenIdle('a');
  assert.equal(most, 1);
  assert.equal(running, 0);
});

test('requests to the same host are spaced', async () => {
  const gate = createHostGate({ gap: () => 40 });
  await gate.run('a', async () => undefined);
  const before = Date.now();
  await gate.run('a', async () => undefined);
  assert.ok(Date.now() - before >= 35);
});

test('queued work is dropped when its host is paused, and does not wait forever for a stuck one', async () => {
  const gate = createHostGate({ gap: () => 0, stuckMs: 20 });
  let sent = 0;
  const guard = () => {
    throw new Error('en pausa');
  };
  await assert.rejects(gate.run('a', async () => ++sent, { guard }), /en pausa/);
  assert.equal(sent, 0);

  let finish = () => {};
  const stuck = gate.run('a', () => new Promise<void>((r) => (finish = r)));
  await assert.rejects(gate.run('a', async () => ++sent), /ocupada/);
  await gate.whenIdle('a');
  await assert.rejects(gate.run('a', async () => ++sent), /ocupada/);
  assert.equal(sent, 0);
  finish();
  await stuck;
  assert.equal(await gate.run('a', async () => ++sent), 1);
});

/* ───── preferences ───── */

test('the old ping interval is dropped, on upgrade and from backups', async () => {
  const stored = new Map([['kaniyomi:prefs.v1', JSON.stringify({ pingInterval: 60, globalSearchConcurrent: 3 })]]);
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (k: string) => stored.get(k) ?? null, setItem: (k: string, v: string) => void stored.set(k, v), removeItem: (k: string) => void stored.delete(k) },
  });
  const prefs = await import('../src/lib/preferences.ts');
  assert.equal(prefs.getPreferences().globalSearchConcurrent, 3); // the blob was read
  assert.equal(prefs.getPreferences().healthProbeMinutes, 0);
  assert.ok(!('pingInterval' in prefs.getPreferences()));

  prefs.importPreferences({ pingInterval: 60 });
  assert.equal(prefs.getPreferences().healthProbeMinutes, 0);
  assert.doesNotMatch(stored.get('kaniyomi:prefs.v1')!, /pingInterval/);

  prefs.setPreferences({ healthProbeMinutes: 60 });
  assert.equal(prefs.getPreferences().healthProbeMinutes, 60);
  prefs.importPreferences({ healthProbeMinutes: 1 });
  assert.equal(prefs.getPreferences().healthProbeMinutes, 0); // not an option: the default
});
