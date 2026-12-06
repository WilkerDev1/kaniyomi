/**
 * Tracker package verification.
 *   npx tsx packages/trackers/scripts/verify.mts            # offline + live AniList
 *   OFFLINE=1 npx tsx packages/trackers/scripts/verify.mts  # skip network
 */
import assert from 'node:assert/strict';
import {
  AniListTracker,
  MalTracker,
  TrackerError,
  buildMalAuthUrl,
  createTracker,
  fromAniListStatus,
  fromMalStatus,
  generatePkcePair,
  isValidPkceVerifier,
  normalizeUserScore,
  syncProgressToTrackers,
  toAniListStatus,
  toMalStatus,
  TRACKER_LIST_STATUSES,
  type FetchLike,
  type TrackerClient,
  type TrackerListItem,
  type TrackerProgressUpdate,
  type TrackerSearchResult,
} from '../index';

let passed = 0;
let failed = 0;
async function test(name: string, fn: () => unknown | Promise<unknown>) {
  try {
    await fn();
    passed++;
    console.log(`  ✔ ${name}`);
  } catch (err) {
    failed++;
    console.log(`  ✘ ${name}\n    ${(err as Error).stack ?? err}`);
  }
}

function printResults(label: string, results: TrackerSearchResult[]) {
  console.log(`\n    ${label}: ${results.length} results`);
  for (const r of results.slice(0, 4)) {
    console.log(
      `    • [${r.remoteId}${r.idMal ? ` / MAL ${r.idMal}` : ''}] ${r.title} — ${r.format ?? '?'} ${r.publishingStatus ?? ''}` +
        `\n      score=${r.score ?? '–'}/10  total=${r.totalCount ?? 'ongoing/unknown'}${r.totalVolumes ? `  vols=${r.totalVolumes}` : ''}  year=${r.year ?? '?'}` +
        `\n      cover=${r.coverUrl}\n      url=${r.url}`,
    );
  }
}

// ─────────────────────────────────────────────────────────────────────────────
console.log('\nMAL — PKCE / auth URL / status mapping');

await test('generatePkcePair: plain method, verifier === challenge, RFC 7636 charset/length', () => {
  const p = generatePkcePair();
  assert.equal(p.codeChallengeMethod, 'plain');
  assert.equal(p.codeChallenge, p.codeVerifier);
  assert.equal(p.codeVerifier.length, 128);
  assert.ok(isValidPkceVerifier(p.codeVerifier), p.codeVerifier);
  assert.equal(generatePkcePair(43).codeVerifier.length, 43);
  assert.throws(() => generatePkcePair(42), RangeError);
  assert.throws(() => generatePkcePair(129), RangeError);
  const many = new Set(Array.from({ length: 200 }, () => generatePkcePair(43).codeVerifier));
  assert.equal(many.size, 200, 'verifiers must be unique');
});

await test('MAL auth URL matches spec (response_type=code, code_challenge_method=plain)', () => {
  const { codeChallenge } = generatePkcePair();
  const url = new URL(
    new MalTracker().getAuthUrl({ clientId: 'abc123', redirectUri: 'kaniyomi://mal-auth', codeChallenge, state: 'xyz' }),
  );
  assert.equal(url.origin + url.pathname, 'https://myanimelist.net/v1/oauth2/authorize');
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('client_id'), 'abc123');
  assert.equal(url.searchParams.get('code_challenge'), codeChallenge);
  assert.equal(url.searchParams.get('code_challenge_method'), 'plain');
  assert.equal(url.searchParams.get('redirect_uri'), 'kaniyomi://mal-auth');
  assert.equal(url.searchParams.get('state'), 'xyz');
  assert.equal(buildMalAuthUrl('abc123', 'kaniyomi://mal-auth', codeChallenge, 'xyz'), url.toString());
  assert.throws(() => new MalTracker().getAuthUrl({ clientId: 'abc' }), /codeChallenge/);
});

await test('MAL status mapping (manga + anime, round-trip)', () => {
  assert.equal(toMalStatus('CURRENT', 'manga'), 'reading');
  assert.equal(toMalStatus('CURRENT', 'anime'), 'watching');
  assert.equal(toMalStatus('PLANNING', 'manga'), 'plan_to_read');
  assert.equal(toMalStatus('PLANNING', 'anime'), 'plan_to_watch');
  assert.equal(toMalStatus('PAUSED', 'anime'), 'on_hold');
  assert.equal(toMalStatus('COMPLETED', 'manga'), 'completed');
  assert.equal(toMalStatus('DROPPED', 'anime'), 'dropped');
  for (const type of ['manga', 'anime'] as const) {
    for (const s of TRACKER_LIST_STATUSES) assert.equal(fromMalStatus(toMalStatus(s, type)), s);
  }
  assert.equal(fromMalStatus(undefined), 'PLANNING');
});

await test('MAL exchangeCode / updateProgress send correct form bodies (mock fetch)', async () => {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const mockFetch: FetchLike = async (url, init) => {
    calls.push({ url, init });
    if (url.includes('/oauth2/token')) {
      return Response.json({ token_type: 'Bearer', expires_in: 2678400, access_token: 'AT', refresh_token: 'RT' });
    }
    return Response.json({ status: 'reading', score: 8, num_chapters_read: 12, is_rereading: false, updated_at: '2026-12-05T10:00:00+00:00' });
  };
  const mal = new MalTracker({ fetch: mockFetch, clientId: 'cid' });
  const creds = await mal.exchangeCode({ code: 'CODE', codeVerifier: 'v'.repeat(43), redirectUri: 'kaniyomi://cb' });
  assert.equal(creds.accessToken, 'AT');
  assert.equal(creds.refreshToken, 'RT');
  assert.ok(creds.expiresAt! > Date.now());
  const tokenBody = new URLSearchParams(String(calls[0].init?.body));
  assert.equal(tokenBody.get('grant_type'), 'authorization_code');
  assert.equal(tokenBody.get('code_verifier'), 'v'.repeat(43));
  assert.equal(tokenBody.get('client_id'), 'cid');

  const item = await mal.updateProgress(creds, { mediaId: 126287, type: 'manga', status: 'CURRENT', progress: 12.5, score: 8 });
  const patch = calls[1];
  assert.equal(patch.url, 'https://api.myanimelist.net/v2/manga/126287/my_list_status');
  assert.equal(patch.init?.method, 'PATCH');
  assert.equal((patch.init?.headers as Record<string, string>).Authorization, 'Bearer AT');
  const body = new URLSearchParams(String(patch.init?.body));
  assert.deepEqual(Object.fromEntries(body), { status: 'reading', num_chapters_read: '12', score: '8' });
  assert.equal(item.status, 'CURRENT');
  assert.equal(item.progress, 12);

  await mal.updateProgress('AT', { mediaId: 52991, type: 'anime', status: 'PLANNING', progress: 3 });
  assert.deepEqual(Object.fromEntries(new URLSearchParams(String(calls[2].init?.body))), {
    status: 'plan_to_watch',
    num_watched_episodes: '3',
  });
});

await test('MAL search without token or client id fails fast with TrackerError', async () => {
  await assert.rejects(new MalTracker({ fetch: async () => { throw new Error('should not fetch'); } }).search('Frieren', 'manga'), TrackerError);
});

// ─────────────────────────────────────────────────────────────────────────────
console.log('\nAniList — offline');

await test('AniList status mapping incl. REPEATING', () => {
  for (const s of TRACKER_LIST_STATUSES) assert.deepEqual(fromAniListStatus(toAniListStatus(s)), { status: s, isRepeating: false });
  assert.equal(toAniListStatus('CURRENT', true), 'REPEATING');
  assert.deepEqual(fromAniListStatus('REPEATING'), { status: 'CURRENT', isRepeating: true });
});

await test('AniList auth URLs (code + implicit) and implicit redirect parsing', () => {
  const al = createTracker('anilist', { clientId: '12345' });
  const code = new URL(al.getAuthUrl({ redirectUri: 'https://anilist.co/api/v2/oauth/pin' }));
  assert.equal(code.searchParams.get('response_type'), 'code');
  assert.equal(code.searchParams.get('client_id'), '12345');
  const implicit = new URL(al.getAuthUrl({ responseType: 'token' }));
  assert.equal(implicit.searchParams.get('response_type'), 'token');
  assert.equal(implicit.searchParams.has('redirect_uri'), false);
  const creds = AniListTracker.parseImplicitRedirect('kaniyomi://anilist#access_token=TOKEN123&token_type=Bearer&expires_in=31536000');
  assert.equal(creds.accessToken, 'TOKEN123');
  assert.ok(creds.expiresAt! > Date.now() + 364 * 86400_000);
});

await test('AniList updateProgress → SaveMediaListEntry variables (scoreRaw, fuzzy dates)', async () => {
  let sent: any;
  const al = new AniListTracker({
    fetch: async (_url, init) => {
      sent = JSON.parse(String(init?.body));
      return Response.json({
        data: {
          SaveMediaListEntry: {
            id: 1, mediaId: 118586, status: 'CURRENT', progress: 7, progressVolumes: null, repeat: 0, updatedAt: 1764900000,
            score: 85, startedAt: { year: 2026, month: 12, day: 5 }, completedAt: { year: null, month: null, day: null },
            media: { id: 118586, type: 'MANGA', siteUrl: 'https://anilist.co/manga/118586', chapters: null, episodes: null, title: { userPreferred: 'Sousou no Frieren' }, coverImage: { large: 'x' } },
          },
        },
      });
    },
  });
  const item = await al.updateProgress('TOKEN', { mediaId: 118586, type: 'manga', status: 'CURRENT', progress: 7.9, score: 8.5, startedAt: '2026-12-05' });
  assert.deepEqual(sent.variables, { mediaId: 118586, status: 'CURRENT', progress: 7, scoreRaw: 85, startedAt: { year: 2026, month: 12, day: 5 } });
  assert.match(sent.query, /SaveMediaListEntry/);
  assert.equal(item.score, 8.5);
  assert.equal(item.startedAt, '2026-12-05');
  assert.equal(item.completedAt, undefined);
  assert.equal(item.updatedAt, 1764900000 * 1000);
});

await test('normalizeUserScore handles user formats and 100-point fallback', () => {
  assert.equal(normalizeUserScore(78.5, 'POINT_100'), 7.9);
  assert.equal(normalizeUserScore(7.85, 'POINT_10_DECIMAL'), 7.9);
  assert.equal(normalizeUserScore(4, 'POINT_5'), 8);
  assert.equal(normalizeUserScore(78.5, 'POINT_10'), 7.9);
  assert.equal(normalizeUserScore(0, 'POINT_10'), undefined);
});

// ─────────────────────────────────────────────────────────────────────────────
console.log('\nsyncProgressToTrackers — Mihon semantics (fake clients)');

function fakeClient(id: 'anilist' | 'mal', entry: TrackerListItem | null, log: TrackerProgressUpdate[]): TrackerClient {
  return {
    id,
    name: id,
    getAuthUrl: () => '',
    exchangeCode: async () => { throw new Error('n/a'); },
    getViewer: async () => { throw new Error('n/a'); },
    search: async () => [],
    getEntry: async () => entry,
    updateProgress: async (_a, u) => {
      log.push(u);
      return { provider: id, remoteId: u.mediaId, type: u.type, title: '', status: u.status ?? entry!.status, progress: u.progress ?? 0, url: '' };
    },
    fetchUserList: async () => [],
  };
}
const entry = (p: Partial<TrackerListItem>): TrackerListItem => ({
  provider: 'anilist', remoteId: 1, type: 'manga', title: 'X', status: 'CURRENT', progress: 0, url: '', ...p,
});
const now = new Date(2026, 11, 5);

await test('PLANNING → CURRENT with startedAt; skips when tracker is ahead; not-logged-in skipped', async () => {
  const alLog: TrackerProgressUpdate[] = [];
  const malLog: TrackerProgressUpdate[] = [];
  const res = await syncProgressToTrackers(
    [
      { provider: 'anilist', remoteId: 1, type: 'manga' },
      { provider: 'mal', remoteId: 2, type: 'manga' },
    ],
    { anilist: { provider: 'anilist', accessToken: 'a', tokenType: 'Bearer' }, mal: { provider: 'mal', accessToken: 'm', tokenType: 'Bearer' } },
    5.5,
    {
      now,
      clients: {
        anilist: fakeClient('anilist', entry({ status: 'PLANNING', progress: 0 }), alLog),
        mal: fakeClient('mal', entry({ provider: 'mal', remoteId: 2, progress: 9 }), malLog),
      },
    },
  );
  assert.equal(res[0].outcome, 'updated');
  assert.deepEqual(alLog[0], { mediaId: 1, type: 'manga', progress: 5, status: 'CURRENT', startedAt: '2026-12-05' });
  assert.equal(res[0].updatedBinding.lastProgress, 5);
  assert.equal(res[1].outcome, 'skipped');
  assert.equal(res[1].reason, 'already-up-to-date');
  assert.equal(malLog.length, 0);

  const none = await syncProgressToTrackers([{ provider: 'mal', remoteId: 2, type: 'anime' }], {}, 3);
  assert.equal(none[0].reason, 'not-logged-in');
});

await test('Reaching total → COMPLETED + completedAt; errors are captured per binding', async () => {
  const log: TrackerProgressUpdate[] = [];
  const failing: TrackerClient = { ...fakeClient('mal', null, []), getEntry: async () => { throw new TrackerError('mal HTTP 401', 'mal', 401); } };
  const res = await syncProgressToTrackers(
    [
      { provider: 'anilist', remoteId: 1, type: 'anime' },
      { provider: 'mal', remoteId: 2, type: 'anime' },
    ],
    [
      { provider: 'anilist', accessToken: 'a', tokenType: 'Bearer' },
      { provider: 'mal', accessToken: 'm', tokenType: 'Bearer' },
    ],
    28,
    { now, clients: { anilist: fakeClient('anilist', entry({ type: 'anime', progress: 27, totalCount: 28, startedAt: '2023-09-29' }), log), mal: failing } },
  );
  assert.deepEqual(log[0], { mediaId: 1, type: 'anime', progress: 28, status: 'COMPLETED', isRepeating: false, completedAt: '2026-12-05' });
  assert.equal(res[0].updatedBinding.status, 'COMPLETED');
  assert.equal(res[1].outcome, 'error');
  assert.ok(res[1].error instanceof TrackerError && res[1].error.isAuthError);
});

await test('Expired MAL token is refreshed once and reported via onCredentialsRefreshed', async () => {
  const refreshed: string[] = [];
  let refreshCalls = 0;
  const mal = new MalTracker({
    fetch: async (url, init) => {
      if (url.includes('/oauth2/token')) {
        refreshCalls++;
        assert.equal(new URLSearchParams(String(init?.body)).get('grant_type'), 'refresh_token');
        return Response.json({ token_type: 'Bearer', expires_in: 2678400, access_token: 'NEW', refresh_token: 'RT2' });
      }
      assert.equal((init?.headers as Record<string, string>).Authorization, 'Bearer NEW');
      if (init?.method === 'PATCH') return Response.json({ status: 'watching', num_episodes_watched: 4 });
      return Response.json({ id: 52991, title: 'Sousou no Frieren', num_episodes: 28, my_list_status: { status: 'watching', num_episodes_watched: 3, start_date: '2026-01-01' } });
    },
  });
  const res = await syncProgressToTrackers(
    [
      { provider: 'mal', remoteId: 52991, type: 'anime' },
      { provider: 'mal', remoteId: 52991, type: 'anime' },
    ],
    { mal: { provider: 'mal', accessToken: 'OLD', tokenType: 'Bearer', refreshToken: 'RT', clientId: 'cid', expiresAt: Date.now() - 1000 } },
    4,
    { clients: { mal }, onCredentialsRefreshed: (c) => { refreshed.push(c.accessToken); } },
  );
  assert.equal(refreshCalls, 1);
  assert.deepEqual(refreshed, ['NEW']);
  assert.ok(res.every((r) => r.outcome === 'updated'), JSON.stringify(res.map((r) => r.reason)));
  assert.equal(res[0].item?.title, 'Sousou no Frieren');
  assert.equal(res[0].item?.totalCount, 28);
});

// ─────────────────────────────────────────────────────────────────────────────
if (!process.env.OFFLINE) {
  console.log('\nAniList — LIVE (https://graphql.anilist.co, no credentials)');
  const anilist = createTracker('anilist');

  await test('search("Frieren", manga) returns real metadata', async () => {
    const results = await anilist.search('Frieren', 'manga', { limit: 5 });
    printResults('MANGA', results);
    assert.ok(results.length > 0);
    const top = results.find((r) => /frieren/i.test([r.title, ...r.alternativeTitles].join(' ')));
    assert.ok(top, 'expected a Frieren manga');
    assert.equal(top.type, 'manga');
    assert.match(top.coverUrl ?? '', /^https:\/\/s4\.anilist\.co\//);
    assert.ok((top.score ?? 0) > 5, 'expected a community score');
    assert.match(top.url, /^https:\/\/anilist\.co\/manga\/\d+/);
  });

  await test('search("Frieren", anime) returns real metadata with episode count', async () => {
    const results = await anilist.search('Frieren', 'anime', { limit: 5 });
    printResults('ANIME', results);
    const top = results.find((r) => /frieren/i.test([r.title, ...r.alternativeTitles].join(' ')) && r.totalCount);
    assert.ok(top, 'expected a Frieren anime with an episode count');
    assert.equal(top.type, 'anime');
    assert.ok(top.totalCount! >= 1);
    assert.match(top.coverUrl ?? '', /^https:\/\//);
    assert.ok((top.score ?? 0) > 5);
    assert.ok(top.idMal, 'AniList exposes the MAL cross-reference id');
  });

  await test('authenticated call with a bogus token raises TrackerError', async () => {
    await assert.rejects(anilist.getViewer('not-a-real-token'), (e: unknown) => {
      assert.ok(e instanceof TrackerError);
      assert.ok(e.isAuthError, 'bad token must be flagged as auth error');
      console.log(`    → ${e.message} (status ${e.status})`);
      return true;
    });
  });
}

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
