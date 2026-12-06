/**
 * Live, read-only smoke test of the production Kaniyomi Sync server.
 *
 *   npx tsx tests/verify-production-naski.mts
 *   npx tsx tests/verify-production-naski.mts https://staging.example.com   # other base URL
 *   KANIYOMI_PROD_URL=https://… npx tsx tests/verify-production-naski.mts
 *   npx tsx tests/verify-production-naski.mts --json                        # machine-readable
 *
 * Never sends credentials and never writes anything: GET/OPTIONS plus one POST that
 * is expected to be rejected (401) by the auth guard before it reaches Suwayomi.
 * Exit code 0 = every check passed, 1 = at least one failed.
 */

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const BASE = (args.find((a) => /^https?:\/\//.test(a)) ?? process.env.KANIYOMI_PROD_URL ?? 'https://kaniyomi.ishiroart.com').replace(/\/+$/, '');
const TIMEOUT_MS = Number(process.env.KANIYOMI_SMOKE_TIMEOUT_MS ?? 20_000);
const TAURI_ORIGIN = 'http://tauri.localhost';

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
  ms: number;
}

/** fetch with timeout + a single retry on network errors (not on HTTP errors). */
async function request(path: string, init: RequestInit = {}): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await fetch(`${BASE}${path}`, { redirect: 'manual', ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

const kb = (n: number) => `${(n / 1024).toFixed(1)} KB`;

type Check = { name: string; run: () => Promise<string> };

const checks: Check[] = [
  {
    name: 'GET /api/health → 200 { ok: true }',
    async run() {
      const res = await request('/api/health', { headers: { accept: 'application/json' } });
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { ok?: unknown; service?: string; version?: string; uptimeSecs?: number };
      if (body.ok !== true) throw new Error(`body.ok is ${JSON.stringify(body.ok)}`);
      return `ok=true service=${body.service ?? '?'} version=${body.version ?? '?'} uptime=${body.uptimeSecs ?? '?'}s`;
    },
  },
  {
    name: 'GET /mirror/keiyoushi/index.pb → 200 (>100 KB)',
    async run() {
      const res = await request('/mirror/keiyoushi/index.pb');
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      const size = (await res.arrayBuffer()).byteLength;
      if (size <= 100 * 1024) throw new Error(`only ${kb(size)}`);
      return `${kb(size)} (${res.headers.get('content-type') ?? 'no content-type'})`;
    },
  },
  {
    name: 'GET /mirror/yuzono-anime/index.min.json → 200 (>50 KB, JSON array)',
    async run() {
      const res = await request('/mirror/yuzono-anime/index.min.json');
      if (res.status !== 200) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const size = Buffer.byteLength(text);
      if (size <= 50 * 1024) throw new Error(`only ${kb(size)}`);
      let entries: number;
      try {
        const parsed = JSON.parse(text);
        if (!Array.isArray(parsed)) throw new Error('not an array');
        entries = parsed.length;
      } catch (err) {
        throw new Error(`invalid catalog JSON: ${(err as Error).message}`);
      }
      return `${kb(size)}, ${entries} extensions`;
    },
  },
  {
    name: 'POST /suwayomi/api/graphql without token → 401',
    async run() {
      const res = await request('/suwayomi/api/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ query: '{ aboutServer { name version } }' }),
      });
      if (res.status !== 401) throw new Error(`expected 401, got HTTP ${res.status} — auth guard may be OPEN`);
      const challenge = res.headers.get('www-authenticate');
      return `401${challenge ? ` (WWW-Authenticate: ${challenge})` : ''}`;
    },
  },
  {
    name: `OPTIONS /api/health (Origin: ${TAURI_ORIGIN}) → CORS headers`,
    async run() {
      const res = await request('/api/health', {
        method: 'OPTIONS',
        headers: {
          Origin: TAURI_ORIGIN,
          'Access-Control-Request-Method': 'GET',
          'Access-Control-Request-Headers': 'authorization,content-type',
        },
      });
      if (res.status >= 400) throw new Error(`preflight HTTP ${res.status}`);
      const allowOrigin = res.headers.get('access-control-allow-origin');
      if (!allowOrigin) throw new Error(`HTTP ${res.status} but no Access-Control-Allow-Origin header`);
      if (allowOrigin !== '*' && allowOrigin !== TAURI_ORIGIN) throw new Error(`Access-Control-Allow-Origin is "${allowOrigin}"`);
      const methods = res.headers.get('access-control-allow-methods') ?? '—';
      return `HTTP ${res.status}, allow-origin=${allowOrigin}, allow-methods=${methods}`;
    },
  },
];

const results: CheckResult[] = await Promise.all(
  checks.map(async (c): Promise<CheckResult> => {
    const t0 = performance.now();
    try {
      const detail = await c.run();
      return { name: c.name, ok: true, detail, ms: Math.round(performance.now() - t0) };
    } catch (err) {
      const e = err as Error & { cause?: { code?: string; message?: string } };
      const detail = e.name === 'TimeoutError' ? `timed out after ${TIMEOUT_MS} ms` : e.cause?.code ? `${e.message} (${e.cause.code})` : e.message;
      return { name: c.name, ok: false, detail, ms: Math.round(performance.now() - t0) };
    }
  }),
);

const failed = results.filter((r) => !r.ok).length;

if (asJson) {
  console.log(JSON.stringify({ base: BASE, passed: results.length - failed, failed, results }, null, 2));
} else {
  console.log(`\nKaniyomi production smoke test → ${BASE}\n`);
  for (const r of results) {
    console.log(`  ${r.ok ? '✔ PASS' : '✖ FAIL'}  ${r.name}  [${r.ms} ms]`);
    console.log(`          ${r.detail}`);
  }
  console.log(`\n  ${results.length - failed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}\n`);
}

process.exit(failed ? 1 : 0);
