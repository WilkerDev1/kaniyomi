import assert from 'node:assert/strict';
import test from 'node:test';
import { buildApkCoverUrl, buildProxyImageUrl, bumpImageCacheGeneration } from '../src/lib/proxy';

const proxy = 'http://127.0.0.1:4321';

test('APK page stays on its authenticated route and follows image cache generations', () => {
  const page = `${proxy}/apk-image?token=cap&kind=page&key=opaque`;
  assert.equal(buildProxyImageUrl(proxy, page), `${page}&v=2`);
  bumpImageCacheGeneration();
  assert.equal(buildProxyImageUrl(proxy, page), `${page}&v=2.1`);
  assert.match(buildProxyImageUrl(proxy, 'https://external.test/apk-image?key=other'), /\/image\?url=/);
});

test('APK cover queries carry source and original URL, while local images stay local', () => {
  const cover = 'https://img.example/título.png?format=webp&x=1';
  const result = new URL(buildApkCoverUrl(proxy, 'cap', 'apk-manga::pkg::1', cover));
  assert.equal(result.pathname, '/apk-image');
  assert.equal(result.searchParams.get('key'), cover);
  assert.equal(result.searchParams.get('source'), 'apk-manga::pkg::1');
  assert.equal(result.searchParams.get('token'), 'cap');
  assert.equal(buildApkCoverUrl(proxy, 'cap', 'apk-manga::pkg::1', 'data:image/png;base64,AA=='), 'data:image/png;base64,AA==');
});
