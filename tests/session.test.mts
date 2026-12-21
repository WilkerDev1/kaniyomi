/**
 * What the app takes for a session: only what a sync server says. The page of a captive portal answers 200 to
 * everything. Also a session that an older version stored like that.
 *
 *   npx tsx tests/session.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const SERVER = 'https://sync.example';
const LOST = `${SERVER}|undefined`;
const at = Date.UTC(2026, 10, 30);
// As the previous versions left it: the page instead of the user, and what was removed or migrated meanwhile under nobody.
process.env.DEVICE_STORAGE = JSON.stringify([
  ['kaniyomi:social.session', JSON.stringify({ serverUrl: SERVER, token: 'u1', user: '<html>Conéctate</html>' })],
  ['kaniyomi:social.serverUrl', JSON.stringify(SERVER)],
  ['kaniyomi:sync.tombstones', JSON.stringify([{ mediaId: 'a::/m', deletedAt: at, account: LOST }])],
  ['kaniyomi:sync.pendingOps', JSON.stringify([{ kind: 'progress-reset', mediaId: 'a::/m', itemUrl: '/a/1', at, account: LOST }])],
  ['kaniyomi:sync.migrations', JSON.stringify({ [LOST]: [{ id: 'm2', from: 'a::/m', to: 'b::/m', at }], [`${SERVER}|u1`]: [{ id: 'm1', from: 'c::/m', to: 'a::/m', at: at - 1 }] })],
]);
const { S, Social, g } = await import('./sync-harness.mts');
type Any = any; // eslint-disable-line @typescript-eslint/no-explicit-any
const harness = g.fetch;
const wait = (ms = 20) => new Promise((r) => setTimeout(r, ms));
const answers = (body: string, status = 200) => void (g.fetch = async () => new Response(body, { status }));
const PAGES = ['<html>Conéctate a la red</html>', '{}', '[]', 'null', '""', '', '{"id":5,"username":"x"}', '{"id":"","username":"x"}', '{"ok":true}'];

test('M4: a session stored with a page instead of the user is put right with its own token', async () => {
  assert.equal(Social.getSession(), null, 'nobody is taken for signed in until the server says who it is');
  assert.ok(g.localStorage.getItem('kaniyomi:social.session'), 'but it is not thrown away');
  answers(PAGES[0]);
  await Social.healSession();
  assert.equal(Social.getSession(), null, 'still behind the portal');
  g.fetch = async () => {
    throw new Error('offline');
  };
  await Social.healSession();
  assert.ok(g.localStorage.getItem('kaniyomi:social.session'));
  g.fetch = async (url: string, init: Any) => {
    assert.deepEqual([url, init.headers.Authorization], [`${SERVER}/api/auth/me`, 'Bearer u1']);
    return new Response(JSON.stringify({ id: 'u1', username: 'ana' }));
  };
  await Social.healSession();
  assert.deepEqual([Social.getSession()?.token, Social.getSession()?.user.username], ['u1', 'ana']);
  // What was done meanwhile is of this account.
  const account = `${SERVER}|u1`;
  assert.deepEqual(S.readTombstones().map((t: Any) => t.account), [account]);
  assert.deepEqual(S.readPendingOps().map((op: Any) => op.account), [account]);
  assert.deepEqual(S.unsentMigrations(account).map((r: Any) => r.id).sort(), ['m1', 'm2']);
  assert.equal(S.unsentMigrations(LOST).length, 0);
});

test('M4: no other answer replaces the user, and none closes the session', async () => {
  const before = JSON.stringify(Social.getSession());
  for (const page of [...PAGES, JSON.stringify({ id: 'u9', username: 'other' })]) {
    answers(page);
    await assert.rejects(Social.fetchMe(), undefined, page);
    await assert.rejects(Social.updateProfile({ bio: 'x' }), undefined, page);
    assert.equal(JSON.stringify(Social.getSession()), before, page);
    assert.equal(g.localStorage.getItem('kaniyomi:social.session'), before, page);
  }
  answers('<html>');
  assert.equal((await Social.checkServerHealth()).ok, false);
  await assert.rejects(Social.changePassword('a', 'b'));
  answers('{}', 401);
  await assert.rejects(Social.fetchMe());
  assert.equal(Social.getSession(), null, 'an expired one does');
});

test('M4: signing in and creating an account need a token and a user', async () => {
  for (const user of PAGES.filter((p) => p.startsWith('{') || p.startsWith('<'))) {
    for (const body of [user, `{"token":"t","user":${user.startsWith('<') ? JSON.stringify(user) : user}}`, `{"token":5,"user":{"id":"u1","username":"x"}}`]) {
      answers(body);
      await assert.rejects(Social.login('ana', 'x', SERVER), undefined, body);
      await assert.rejects(Social.register({ username: 'ana', displayName: '', password: 'x', inviteCode: '' }, SERVER), undefined, body);
      assert.equal(Social.getSession(), null);
    }
  }
  g.fetch = harness;
  await Social.login('u1', 'x', SERVER);
  assert.equal(Social.getSession()?.user.id, 'u1');
  await wait();
});

test('signing out ends the session in the server too, only this one, and never waits for it', async () => {
  const sent: string[] = [];
  const answering: Array<(url: string) => Promise<Response>> = [
    async () => new Response('{"ok":true}'),
    async () => new Response('{"ok":false,"error":"not found"}', { status: 404 }), // a server that cannot
    async () => Promise.reject(new Error('offline')),
    () => new Promise<Response>(() => undefined), // nobody ever answers
  ];
  for (const answer of answering) {
    for (const leave of [() => Social.logout(), () => Social.setServerUrl('https://otro.example')]) {
      g.fetch = harness;
      await Social.login('u1', 'x', SERVER);
      sent.length = 0;
      g.fetch = (url: string, init: Any) => (sent.push(`${init.method} ${url} ${init.headers.Authorization}`), answer(url));
      leave();
      assert.equal(Social.getSession(), null);
      assert.equal(g.localStorage.getItem('kaniyomi:social.session'), null);
      await wait();
      assert.deepEqual(sent, [`POST ${SERVER}/api/auth/logout Bearer u1`]);
    }
  }
  // A token that the server no longer takes has nothing to end.
  g.fetch = harness;
  await Social.login('u1', 'x', SERVER);
  sent.length = 0;
  g.fetch = async (url: string) => (sent.push(url), new Response('{}', { status: 401 }));
  await assert.rejects(Social.fetchMe());
  await wait();
  assert.deepEqual([Social.getSession(), sent], [null, [`${SERVER}/api/auth/me`]]);
  g.fetch = harness;
});
