import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createProxiedFetch } from '../packages/mobile-runtime/proxyFetch.ts';

/** Node keeps `Set-Cookie` in the headers of a `Response`; browsers, and so the WebView, drop it. */
const NodeResponse = globalThis.Response;
class BrowserResponse extends NodeResponse {
  constructor(body?: BodyInit | null, init: ResponseInit = {}) {
    const headers = new Headers(init.headers);
    headers.delete('set-cookie');
    super(body, { ...init, headers });
  }
}

async function fetchFromBridge(reply: object) {
  const server = createServer((_, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ status: 200, statusText: 'OK', url: 'https://site.example/', body: 'ok', bodyEncoding: 'utf8', ...reply }));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  globalThis.Response = BrowserResponse;
  try {
    const bridged = createProxiedFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    return await bridged('https://site.example/');
  } finally {
    globalThis.Response = NodeResponse;
    server.closeAllConnections();
    server.close();
  }
}

test('a response with several cookies exposes each one', async () => {
  const setCookies = ['XSRF-TOKEN=a; expires=Wed, 21 Oct 2037 07:28:00 GMT; path=/', 'session=b; HttpOnly'];
  const res = await fetchFromBridge({ headers: { 'content-type': 'text/html', vary: 'a, b' }, setCookies });
  assert.equal(await res.text(), 'ok');
  assert.deepEqual(res.headers.getSetCookie(), setCookies);
  assert.equal(res.headers.get('content-type'), 'text/html');
  assert.equal(res.headers.get('vary'), 'a, b');
});

test('a response without cookies has none', async () => {
  const res = await fetchFromBridge({ headers: { location: '/next' }, setCookies: [], status: 302 });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/next');
  assert.deepEqual(res.headers.getSetCookie(), []);
});

test('cookies can be read in a WebView without Headers.getSetCookie', async () => {
  const native = Object.getOwnPropertyDescriptor(Headers.prototype, 'getSetCookie')!;
  Reflect.deleteProperty(Headers.prototype, 'getSetCookie');
  try {
    const res = await fetchFromBridge({ headers: {}, setCookies: ['a=1', 'b=2'] });
    assert.deepEqual(res.headers.getSetCookie(), ['a=1', 'b=2']);
  } finally {
    Object.defineProperty(Headers.prototype, 'getSetCookie', native);
  }
});
