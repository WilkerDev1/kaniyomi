import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HostCooldownError, HostGuard, LIMITS, classify, isLocal, normalizeHost } from '../runtime/hostGuard.ts';
import { KaniyomiHttpError, mapLimit } from '../packages/extension-sdk/base.ts';
import { TrackerError, parseRetryAfter, requestJson } from '../packages/trackers/http.ts';
import type { HostCooldown } from '../shared/types.ts';

const MINUTE = 60_000;
const START = Date.UTC(2026, 11, 7, 12);
const CHALLENGE = { status: 403, headers: { 'cf-mitigated': 'challenge' } };

type Answer = { status?: number; headers?: Record<string, string>; body?: string; url?: string };

/** A guard with a clock that only moves by hand or by sleeping, in front of a scripted site. */
function setup(answer: (url: string, call: number) => Answer | Promise<Answer> = () => ({})) {
  const clock = { now: START };
  const started: HostCooldown[] = [];
  const cleared: string[] = [];
  const calls: Array<{ url: string; at: number; init?: RequestInit }> = [];
  const sleeping: Array<{ until: number; wake: () => void }> = [];
  /** One at a time and in order, so that each one wakes at its own hour. */
  const wakeNext = () => {
    const next = sleeping.sort((a, b) => a.until - b.until).shift()!;
    clock.now = Math.max(clock.now, next.until);
    next.wake();
  };
  const guard = new HostGuard({
    now: () => clock.now,
    sleep: (ms) =>
      new Promise<void>((wake) => {
        sleeping.push({ until: clock.now + ms, wake });
        setImmediate(wakeNext);
      }),
    onCooldown: (cooldown) => started.push(cooldown),
    onCleared: (host) => cleared.push(host),
  });
  const fetch = guard.wrap(async (input, init) => {
    const asked = String(input);
    calls.push({ url: asked, at: clock.now, init });
    const { status = 200, headers, body = 'ok', url = asked } = await answer(asked, calls.length);
    const res = new Response([204, 304].includes(status) ? null : body, { status, headers });
    return Object.defineProperty(res, 'url', { value: url });
  });
  const paused = async (url: string, init?: RequestInit) => {
    const error = await fetch(url, init).then(() => assert.fail('the request was not refused'), (err) => err);
    assert.ok(error instanceof HostCooldownError, String(error));
    return error.cooldown;
  };
  return { guard, fetch, paused, clock, calls, started, cleared };
}

const site = 'https://site.test/a';
/** Resolves once everything that can run has run. */
const settle = () => new Promise((done) => setTimeout(done, 5));

test('hosts are normalized and MangaDex is one', () => {
  for (const [url, host] of [
    ['https://WWW.Site.test/x', 'site.test'],
    ['https://site.test:443/', 'site.test'],
    ['http://site.test:8080/', 'site.test:8080'],
    ['https://api.mangadex.org/manga', 'mangadex.org'],
    ['https://abc.mangadex.network/1.png', 'abc.mangadex.network'],
    ['https://notmangadex.org/', 'notmangadex.org'],
  ]) assert.equal(normalizeHost(new URL(url)), host);
});

test('local addresses are recognised', () => {
  const local = ['127.0.0.1', 'localhost', '[::1]', '10.1.2.3', '192.168.1.5:4567', '172.16.0.1', '172.31.0.1', '100.100.1.1', '169.254.1.1', '[fd00::1]', '[fe80::1]', '[::ffff:192.168.1.5]', 'nas', 'nas.local', 'nas.home.arpa'];
  const remote = ['site.test', '8.8.8.8', '172.32.0.1', '100.128.0.1', '192.169.0.1', '[2606:4700::1]', '[::ffff:8.8.8.8]', 'local.site.test'];
  for (const host of local) assert.ok(isLocal(new URL(`http://${host}/`)), host);
  for (const host of remote) assert.ok(!isLocal(new URL(`http://${host}/`)), host);
});

test('a 429 pauses the host for what Retry-After says, in seconds or as a date', async () => {
  for (const value of ['120', new Date(START + 2 * MINUTE).toUTCString()]) {
    const { fetch, paused, calls, started } = setup(() => ({ status: 429, headers: { 'retry-after': value } }));
    const cooldown = await paused(site);
    assert.equal(cooldown.until, START + 2 * MINUTE);
    assert.equal(cooldown.reason, 'rate_limited');
    assert.equal(cooldown.httpStatus, 429);
    await assert.rejects(fetch('https://www.site.test/b'), {
      message: `[cooldown host=site.test until=${cooldown.until} reason=rate_limited] ${cooldown.message}`,
    });
    assert.equal(calls.length, 1);
    assert.deepEqual(started, [cooldown]);
  }
});

test('MangaDex says when its limit resets as a UNIX second', async () => {
  const reset = String((START + 10 * MINUTE) / 1000);
  const { paused } = setup(() => ({ status: 429, headers: { 'x-ratelimit-retry-after': reset } }));
  assert.equal((await paused('https://api.mangadex.org/manga')).until, START + 10 * MINUTE);
  assert.equal((await paused('https://mangadex.org/')).host, 'mangadex.org');
});

test('pauses stay between 5 seconds and 6 hours', async () => {
  for (const [value, wait] of [['0', 5_000], ['999999', 6 * 60 * MINUTE]] as const) {
    const { paused } = setup(() => ({ status: 429, headers: { 'retry-after': value } }));
    assert.equal((await paused(site)).until, START + wait);
  }
});

test('anti-bot pages are recognised and never asked for again', async () => {
  const answers: Array<[Answer, string, number]> = [
    [CHALLENGE, 'challenge', 10],
    [{ status: 403, headers: { server: 'cloudflare', 'content-type': 'text/html' }, body: '<title>Attention Required! | Cloudflare</title>' }, 'challenge', 10],
    [{ status: 503, headers: { server: 'cloudflare' }, body: '<script src="/cdn-cgi/challenge-platform/h/b"></script>' }, 'challenge', 10],
    [{ status: 503, body: '<html><title>Just a moment...</title>' }, 'challenge', 10],
    [{ status: 302, headers: { location: 'https://site.test/edge/challenge?x' } }, 'challenge', 10],
    [{ status: 200, url: 'https://site.test/edge/challenge?x' }, 'challenge', 10],
    [{ status: 403, headers: { server: 'cloudflare' }, body: 'Error <span>1006</span>' }, 'blocked', 30],
    [{ status: 403, body: 'error code: 1020' }, 'blocked', 30],
    [{ status: 403, headers: { 'content-type': 'application/json' }, body: '{"error_code":1020}' }, 'blocked', 30],
  ];
  for (const [answer, reason, minutes] of answers) {
    const { paused, calls } = setup(() => answer);
    const cooldown = await paused(site);
    assert.deepEqual([cooldown.reason, cooldown.until], [reason, START + minutes * MINUTE], JSON.stringify(answer));
    await paused(site);
    assert.equal(calls.length, 1);
  }
});

test('errors that are not about limits do not pause the host', async () => {
  for (const status of [404, 410, 500, 502, 504]) {
    const { fetch, guard } = setup(() => ({ status }));
    for (let i = 0; i < 5; i++) assert.equal((await fetch(site)).status, status);
    assert.deepEqual(guard.cooldowns(), []);
  }
  const { fetch, guard } = setup(() => Promise.reject(new TypeError('offline')));
  for (let i = 0; i < 5; i++) await assert.rejects(fetch(site), /offline/);
  assert.deepEqual(guard.cooldowns(), []);
});

test('errors of a site behind Cloudflare are not a challenge', async () => {
  for (const [status, type, body, reason] of [
    [403, 'application/json', '{"message":"login required"}', 'blocked'],
    [403, 'application/json', '{"message":"see <title>Just a moment"}', 'blocked'],
    [403, 'text/html', '<title>Members only</title>', 'blocked'],
    [503, 'text/html; charset=utf-8', '<html><title>Maintenance</title>', 'rate_limited'],
  ] as const) {
    const { fetch, paused, guard } = setup(() => ({ status, headers: { server: 'cloudflare', 'content-type': type }, body }));
    for (let i = 0; i < 2; i++) assert.equal(await (await fetch(site)).text(), body);
    assert.deepEqual(guard.cooldowns(), [], body);
    // Like any other plain error, three in a minute are a short pause.
    const cooldown = await paused(site);
    assert.deepEqual([cooldown.reason, cooldown.until - START], [reason, MINUTE]);
  }
});

test('an expired video behind Cloudflare is not a challenge', async () => {
  const { fetch, guard, paused } = setup((url) => ({ status: url.endsWith('real.m3u8') ? 429 : 403, headers: { server: 'cloudflare' } }));
  for (let i = 0; i < 4; i++) {
    assert.equal((await fetch('https://cdn.test/v.m3u8?t=1')).status, 403);
    assert.equal((await fetch('https://cdn.test/play', { headers: { Range: 'bytes=0-1' } })).status, 403);
  }
  assert.deepEqual(guard.cooldowns(), []);
  await paused('https://cdn.test/real.m3u8');
});

test('plain 403 needs three in a minute, and its body stays readable', async () => {
  const { fetch, paused, clock, guard } = setup(() => ({ status: 403, body: 'private page' }));
  assert.equal(await (await fetch(site)).text(), 'private page');
  await fetch(site);
  clock.now += 2 * MINUTE;
  await fetch(site);
  await fetch(site);
  assert.deepEqual(guard.cooldowns(), []);
  assert.equal((await paused(site)).until, clock.now + MINUTE);
});

test('after the pause one request goes first: success forgets, another block lasts longer', async () => {
  let blocked = true;
  let open = () => {};
  const gate = new Promise<void>((done) => (open = done));
  const { fetch, paused, clock, calls, cleared } = setup(async (_, call) => {
    if (blocked) return CHALLENGE;
    if (call === 3) await gate;
    return {};
  });
  assert.equal((await paused(site)).strikes, 1);
  clock.now += 10 * MINUTE;
  const second = await paused(site);
  assert.deepEqual([second.strikes, second.until - clock.now], [2, 20 * MINUTE]);

  clock.now += 20 * MINUTE;
  blocked = false;
  const all = Promise.all([fetch(site), fetch(site), fetch(site)]);
  await settle();
  assert.equal(calls.length, 3);
  open();
  await all;
  assert.equal(calls.length, 5);
  assert.deepEqual(cleared, ['site.test']);
});

test('an answer sent before the pause does not end it', async () => {
  let finish = () => {};
  const slow = new Promise<void>((done) => (finish = done));
  const { fetch, paused, guard, cleared } = setup(async (url) => {
    if (!url.endsWith('slow')) return CHALLENGE;
    await slow;
    return {};
  });
  const late = fetch('https://site.test/slow');
  await settle();
  await paused(site);
  finish();
  assert.equal((await late).status, 200);
  assert.equal(guard.cooldowns().length, 1);
  assert.deepEqual(cleared, []);
});

test('a burst of blocks is one strike', async () => {
  const { paused, started } = setup(async () => {
    await settle();
    return CHALLENGE;
  });
  const burst = await Promise.all([paused(site), paused(site), paused(site)]);
  assert.deepEqual(burst.map((cooldown) => cooldown.strikes), [1, 1, 1]);
  assert.equal(started.length, 1);
});

test('three requests at once and four a second per host', async () => {
  let active = 0;
  let most = 0;
  const { fetch, calls } = setup(async () => {
    most = Math.max(most, ++active);
    await settle();
    active--;
    return {};
  });
  await Promise.all(Array.from({ length: 12 }, (_, i) => fetch(`https://site.test/${i}`)));
  assert.equal(most, 3);
  const times = calls.map((call) => call.at);
  for (let i = 4; i < times.length; i++) assert.ok(times[i] - times[i - 4] >= 1_000, times.join());
});

test('MangaDex chapters stay under 30 a minute', async () => {
  const { fetch, calls } = setup();
  for (let i = 0; i < 31; i++) await fetch(`https://api.mangadex.org/at-home/server/${i}`);
  assert.ok(calls[30].at - calls[0].at >= MINUTE);
});

test('a waiting request can be aborted without taking the place of others', async () => {
  let finish = () => {};
  const gate = new Promise<void>((done) => (finish = done));
  const { fetch, calls } = setup(async () => {
    await gate;
    return {};
  });
  const running = [1, 2, 3].map((n) => fetch(`https://site.test/${n}`));
  const controller = new AbortController();
  const waiting = fetch('https://site.test/aborted', { signal: controller.signal });
  const next = fetch('https://site.test/next');
  await settle();
  controller.abort(new Error('cancelled'));
  await assert.rejects(waiting, /cancelled/);
  finish();
  await Promise.all([...running, next]);
  assert.deepEqual(calls.map((call) => call.url.split('/').pop()), ['1', '2', '3', 'next']);
});

test('local and own servers are never limited', async () => {
  const { fetch, guard } = setup(() => ({ status: 429 }));
  guard.sync([], ['mine.test']);
  for (const url of ['http://127.0.0.1:4567/', 'http://192.168.1.5/', 'https://mine.test/suwayomi']) {
    for (let i = 0; i < 6; i++) assert.equal((await fetch(url)).status, 429);
  }
  assert.deepEqual(guard.cooldowns(), []);
});

test('the list from Rust replaces the local one without echoing it', async () => {
  const { fetch, guard, paused, clock, calls, started, cleared } = setup();
  const cooldown: HostCooldown = { host: 'site.test', until: START + MINUTE, reason: 'blocked', strikes: 2 };
  guard.sync([cooldown], []);
  assert.equal((await paused(site)).until, cooldown.until);
  // "Try now": the pause is over but the strikes stay until the trial works.
  guard.sync([{ ...cooldown, until: clock.now }], []);
  await fetch(site);
  assert.deepEqual(cleared, ['site.test']);
  guard.sync([cooldown], []);
  guard.sync([], []);
  await fetch(site);
  assert.equal(calls.length, 2);
  assert.deepEqual(started, []);
});

test('a redirect is judged by the host that answered', async () => {
  const { paused, fetch } = setup((url) => (url === site ? { ...CHALLENGE, url: 'https://other.test/x' } : {}));
  assert.equal((await paused(site)).host, 'other.test');
  assert.equal((await fetch('https://site.test/b')).status, 200);
});

test('a redirect to a paused host is not followed', async () => {
  const { fetch, guard, paused, calls, started, cleared, clock } = setup((url) =>
    url.startsWith('https://old.test') ? { status: 302, headers: { location: 'https://new.test/a' } } : {},
  );
  const cooldown: HostCooldown = { host: 'new.test', until: START + 10 * MINUTE, reason: 'challenge', strikes: 1 };
  guard.sync([cooldown], []);
  for (let i = 0; i < 3; i++) assert.deepEqual(await paused('https://old.test/a').then(({ host, until, strikes }) => [host, until, strikes]), ['new.test', cooldown.until, 1]);
  assert.deepEqual(calls.map((call) => call.url), Array(3).fill('https://old.test/a'));
  assert.deepEqual([started, cleared], [[], []]);

  // Over: the same redirect is the trial.
  clock.now = cooldown.until;
  const res = await fetch('https://old.test/a');
  assert.deepEqual([res.status, res.url, res.redirected], [200, 'https://new.test/a', true]);
  assert.deepEqual(cleared, ['new.test']);
});

test('a redirect to an anti-bot page is not followed, on any hop', async () => {
  const { paused, calls } = setup((url) => {
    if (url === site) return { status: 301, headers: { location: 'https://api.mangadex.org/b' } };
    return { status: 302, headers: { location: '/edge/challenge?to=%2Fb' } };
  });
  const cooldown = await paused(site);
  assert.deepEqual([cooldown.host, cooldown.reason, cooldown.httpStatus], ['mangadex.org', 'challenge', 302]);
  assert.deepEqual(calls.map((call) => call.url), [site, 'https://api.mangadex.org/b']);
});

test('a redirect inside a host does not count as a good answer', async () => {
  const { paused, clock, cleared } = setup((url) => (url === site ? { status: 302, headers: { location: '/es/' } } : CHALLENGE));
  assert.equal((await paused(site)).strikes, 1);
  clock.now += 10 * MINUTE;
  assert.equal((await paused(site)).strikes, 2);
  assert.deepEqual(cleared, []);
});

test('a result that arrives during a pause neither ends it nor adds a strike', async () => {
  for (const answer of [{}, CHALLENGE, { status: 429, headers: { 'retry-after': '30' } }]) {
    let finish = () => {};
    const gate = new Promise<void>((done) => (finish = done));
    const { fetch, guard, started, cleared } = setup(async () => {
      await gate;
      return answer;
    });
    const cooldown: HostCooldown = { host: 'site.test', until: START, reason: 'challenge', strikes: 1 };
    guard.sync([cooldown], []);
    const trial = fetch(site).catch((err) => err);
    await settle();
    // Meanwhile Rust learns that the pause has to be longer.
    guard.sync([{ ...cooldown, until: START + 5 * MINUTE }], []);
    finish();
    await trial;
    assert.deepEqual(guard.cooldowns().map(({ until, strikes }) => [until, strikes]), [[START + 5 * MINUTE, 1]]);
    assert.deepEqual([started, cleared], [[], []]);
  }
});

test('redirects change the request like fetch does', async () => {
  const headers = { Authorization: 'Bearer x', Cookie: 'a=1', 'Content-Type': 'text/plain', 'X-Own': '1' };
  const run = async (status: number, location: string, method: string) => {
    const { fetch, calls } = setup((_, call) => (call === 1 ? { status, headers: { location } } : {}));
    await fetch(site, { method, headers, body: method === 'GET' ? undefined : 'data' });
    assert.ok(calls.every((call) => call.init?.redirect === 'manual'));
    const { init, url } = calls[1];
    return [url, init?.method, init?.body, Object.keys(Object.fromEntries(new Headers(init?.headers))).join()];
  };
  const all = 'authorization,content-type,cookie,x-own';
  for (const status of [301, 302, 303]) {
    assert.deepEqual(await run(status, '/b', 'POST'), ['https://site.test/b', 'GET', undefined, 'authorization,cookie,x-own']);
  }
  assert.deepEqual(await run(303, '/b', 'PUT'), ['https://site.test/b', 'GET', undefined, 'authorization,cookie,x-own']);
  assert.deepEqual(await run(302, '/b', 'PUT'), ['https://site.test/b', 'PUT', 'data', all]);
  assert.deepEqual(await run(307, '/b', 'POST'), ['https://site.test/b', 'POST', 'data', all]);
  assert.deepEqual(await run(308, 'https://other.test/b', 'POST'), ['https://other.test/b', 'POST', 'data', 'content-type,x-own']);
  assert.deepEqual(await run(302, 'https://www.site.test/b', 'GET'), ['https://www.site.test/b', 'GET', undefined, 'content-type,x-own']);

  const loop = setup(() => ({ status: 302, headers: { location: '/a' } }));
  await assert.rejects(loop.fetch(site), (err: Error) => err instanceof TypeError && /redirect count/.test(String(err.cause)));
  assert.equal(loop.calls.length, 11);
  for (const redirect of ['manual', 'error'] as const) {
    const { fetch, calls } = setup(() => ({ status: 302, headers: { location: '/b' } }));
    assert.equal((await fetch(site, { redirect })).status, 302);
    assert.deepEqual(calls.map((call) => call.init?.redirect), [redirect]);
  }
});

test('redirects work with the real fetch', async () => {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url === '/303') return void res.writeHead(303, { location: '/echo' }).end('moved');
    if (req.url === '/307') return void res.writeHead(307, { location: '/303b' }).end();
    if (req.url === '/303b') return void res.writeHead(308, { location: '/echo' }).end();
    if (req.url === '/utf8') return void res.writeHead(302, { location: Buffer.from('/ni\u00f1o').toString('latin1') }).end();
    res.end(JSON.stringify([req.method, req.url, body, req.headers['content-type'] ?? null]));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const guarded = new HostGuard().wrap(fetch);
  const post = { method: 'POST', body: new URLSearchParams({ a: '1' }) };
  const form = 'application/x-www-form-urlencoded;charset=UTF-8';
  try {
    for (const ask of [(path: string) => guarded(base + path, post), (path: string) => guarded(new Request(base + path, post))]) {
      const seen = await ask('/303');
      assert.deepEqual([seen.url, seen.redirected, await seen.json()], [`${base}/echo`, true, ['GET', '/echo', '', null]]);
      assert.deepEqual(await (await ask('/307')).json(), ['POST', '/echo', 'a=1', form]);
    }
    assert.equal((await (await guarded(`${base}/utf8`)).json())[1], '/ni%C3%B1o');
    assert.equal((await guarded(`${base}/303`, { redirect: 'manual' })).status, 303);
    await assert.rejects(guarded(`${base}/303`, { redirect: 'error' }), TypeError);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

// ───────────────────────── The rules every runtime shares (host-guard-vectors.json)

interface Step { class?: 'image'; status: number; headers?: Record<string, string>; body?: string; after?: number; do?: 'trial' | 'reset'; times?: number; pause?: number; strikes?: number; slow: number }
interface AnswerRow extends Omit<Step, 'slow'> { name: string; is: string; reason?: string; wait?: number }
const vectors = JSON.parse(readFileSync(new URL('./host-guard-vectors.json', import.meta.url), 'utf8')) as {
  limits: Record<string, unknown>;
  answers: AnswerRow[];
  timelines: Array<{ name: string; steps: Step[] }>;
  paces: Array<{ class?: 'image'; warnings: number; starts: number[] }>;
};
const headersOf = (row: Pick<Step, 'headers'>, now: number): Record<string, string> =>
  Object.fromEntries(
    Object.entries(row.headers ?? {}).map(([name, value]) => {
      const [, kind, secs] = /^\{(unix|date)\+(\d+)\}$/.exec(value) ?? [];
      const at = Math.floor(now / 1000) + Number(secs);
      return [name, kind === 'unix' ? String(at) : kind ? new Date(at * 1000).toUTCString() : value];
    }),
  );
/** Extensions of the desktop host ask for pages; Rust brings the images. */
const ofPages = <T extends { class?: string }>(rows: T[]) => rows.filter((row) => row.class !== 'image');

test('the limits are those of every runtime', () => {
  const { imagesAtOnce, imageSpeed, persistOver, ...shared } = vectors.limits;
  assert.deepEqual(LIMITS, shared);
  assert.ok(imagesAtOnce && imageSpeed && persistOver);
});

test('answers mean the same in every runtime', () => {
  for (const row of ofPages(vectors.answers)) {
    const verdict = classify(new URL(site), false, row.status, new Headers(headersOf(row, START)), row.body ?? '', START);
    const kind = ['open', 'neutral', 'suspicious'].includes(row.is) ? row.is : 'block';
    const expected = kind === 'block' ? { kind, reason: row.is, wait: row.wait } : row.reason ? { kind, reason: row.reason } : { kind };
    assert.deepEqual({ ...verdict }, kind === 'block' && !('wait' in verdict) ? { kind, reason: row.is } : expected, row.name);
  }
});

test('a host that warns goes through the same steps in every runtime', async () => {
  for (const { name, steps } of vectors.timelines.filter(({ steps }) => ofPages(steps).length === steps.length)) {
    let step = steps[0];
    const { guard, fetch, clock } = setup(() => ({ status: step.status, headers: headersOf(step, clock.now), body: step.body }));
    for (const [index, next] of steps.entries()) {
      const at = `${name}, step ${index}`;
      step = next;
      clock.now += step.after ?? 0;
      // Asked to Rust, which sends its new list. A reset does not say that the pace is forgotten too.
      if (step.do === 'trial') guard.sync(guard.cooldowns().map((cooldown) => ({ ...cooldown, until: clock.now })), []);
      if (step.do === 'reset') break;
      for (let i = 0; i < (step.times ?? 1); i++) {
        const error = await fetch(site).then(() => null, (err: HostCooldownError) => err);
        assert.deepEqual(error && [error.cooldown.until - clock.now, error.cooldown.strikes], step.pause ? [step.pause, step.strikes] : null, `${at}: ${error}`);
      }
      assert.equal(guard.slowness('site.test'), step.slow, at);
    }
  }
});

test('after a pause one goes first and the others follow at the pace of the host', async () => {
  for (const { warnings, starts } of ofPages(vectors.paces)) {
    let status = 429;
    let open = () => {};
    const gate = new Promise<void>((done) => (open = done));
    const { fetch, paused, clock, calls } = setup(async (url) => {
      if (url.endsWith('trial')) await gate;
      return { status, headers: status === 429 ? { 'retry-after': '60' } : {} };
    });
    for (let i = 0; i < warnings; i++) {
      await paused(site);
      clock.now += MINUTE;
    }
    status = 200;
    const sent = calls.length;
    const trial = fetch('https://site.test/trial');
    const others = starts.map(() => fetch(site));
    await settle();
    assert.equal(calls.length, sent + 1);
    open();
    await Promise.all([trial, ...others]);
    const [first, ...rest] = calls.slice(sent).map((call) => call.at);
    assert.deepEqual(rest.map((at) => at - first), starts, `${warnings} warnings`);
  }
});

test('a host without warnings keeps its pace, and so does a video', async () => {
  const { fetch, paused, clock, calls } = setup((url) => ({ status: url.includes('other') ? 429 : 200 }));
  await paused('https://other.test/');
  for (let i = 0; i < 4; i++) await fetch(site);
  assert.deepEqual(calls.map((call) => call.at), Array(5).fill(START));

  const video = setup((_, call) => ({ status: call === 1 ? 429 : 200 }));
  await video.paused(site);
  video.clock.now += 2 * MINUTE;
  await video.fetch(site);
  const from = video.clock.now + 1000;
  video.clock.now = from;
  for (let i = 0; i < 4; i++) await video.fetch('https://site.test/a.ts');
  assert.equal(video.clock.now, from);
  assert.ok(clock.now === START);
});

test('a pause that Rust knew before also slows the host down', () => {
  const { guard } = setup();
  const pause = (host: string, reason: HostCooldown['reason'], strikes: number): HostCooldown => ({ host, reason, strikes, until: START + MINUTE });
  guard.sync([pause('a.test', 'rate_limited', 9), pause('b.test', 'challenge', 3)], []);
  assert.deepEqual([guard.slowness('a.test'), guard.slowness('b.test')], [4, 0]);
});

test('SDK errors keep what the answer said', async () => {
  const plain = await KaniyomiHttpError.from(
    new Response('', { status: 503, statusText: 'Busy', headers: { 'retry-after': '30', 'cf-mitigated': 'challenge' } }),
    site,
  );
  assert.equal(plain.message, `HTTP 503 Busy for ${site}`);
  assert.deepEqual([plain.status, plain.url, plain.retryAfterMs, plain.cfMitigated, plain.cooldown], [503, site, 30_000, true, undefined]);

  const message = '[cooldown host=site.test until=123 reason=challenge] Pausa';
  const paused = await KaniyomiHttpError.from(
    new Response(message, { status: 503, headers: { 'x-kaniyomi-cooldown': '123;challenge' } }),
    site,
  );
  assert.equal(paused.message, message);
  assert.deepEqual(paused.cooldown, { until: 123, reason: 'challenge' });
});

test('mapLimit keeps the order and the limit', async () => {
  let active = 0;
  let most = 0;
  const result = await mapLimit([5, 1, 3, 2, 4], 2, async (n) => {
    most = Math.max(most, ++active);
    await new Promise((done) => setTimeout(done, n));
    active--;
    return n * 10;
  });
  assert.deepEqual(result, [50, 10, 30, 20, 40]);
  assert.equal(most, 2);
  assert.deepEqual(await mapLimit([], 3, async () => 1), []);
});

test('Retry-After is read as seconds or as an HTTP date', () => {
  for (const [value, wait] of [
    ['0', 0],
    [' 90 ', 90_000],
    [new Date(START + 5_000).toUTCString(), 5_000],
    [new Date(START - 5_000).toUTCString(), 0],
    ['Mon Dec  7 12:00:05 2026', 5_000],
    ['-5', undefined],
    ['1.5', undefined],
    ['soon', undefined],
    ['', undefined],
    [null, undefined],
  ] as const) assert.equal(parseRetryAfter(value, START), wait, String(value));
});

test('trackers wait for a short Retry-After and give up on a long one', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START });
  const run = async (retryAfter: string) => {
    let calls = 0;
    const request = requestJson('anilist', async () => {
      if (++calls === 1) return new Response('{"message":"slow down"}', { status: 429, headers: { 'retry-after': retryAfter } });
      return new Response('{"ok":true}');
    }, 'https://tracker.test', {}).catch((err) => err);
    const flush = () => new Promise((done) => setImmediate(done));
    await flush();
    const before = calls;
    t.mock.timers.tick(19_999);
    await flush();
    const early = calls;
    t.mock.timers.tick(1);
    return { before, early, result: await request, calls };
  };
  for (const value of ['20', () => new Date(Date.now() + 20_000).toUTCString()]) {
    const { before, early, result, calls } = await run(typeof value === 'string' ? value : value());
    assert.deepEqual([before, early, calls, result], [1, 1, 2, { ok: true }]);
  }
  const { result, calls } = await run('600');
  assert.ok(result instanceof TrackerError);
  assert.deepEqual([calls, result.status, result.retryAfterMs], [1, 429, 600_000]);
});
