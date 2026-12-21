/** The notice of a title whose source failed: plain words, never the technical error. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { problemText, titleProblem, type TitleProblem } from '../src/lib/titleProblem.ts';

const NOT_FOUND = 'MangaDex HTTP 404 Not Found for https://api.mangadex.org/manga/00000000-0000?includes[]=author';
const SERVER = 'HTTP 500 Internal Server Error for https://mangapill.com/manga/b-37';
const NO_NETWORK = 'error sending request for url (https://api.mangadex.org/manga/1)';

test('each failure has its reason', () => {
  const cases: Array<[string, TitleProblem]> = [
    [NOT_FOUND, 'gone'],
    ['HTTP 410 Gone', 'gone'],
    [SERVER, 'failing'],
    [NO_NETWORK, 'silent'],
    ['Kaniyomi fetch bridge returned HTTP 502', 'silent'],
    ['HTTP 403 Forbidden', 'refused'],
    ['[cooldown host=a.test until=1 reason=blocked] Pausa', 'refused'],
    ['[cooldown host=a.test until=1 reason=challenge] Pausa', 'protected'],
    ["Cannot read properties of undefined (reading 'text')", 'other'],
  ];
  for (const [err, expected] of cases) assert.equal(titleProblem([err], false), expected, err);
  assert.equal(titleProblem([null, undefined, ''], false), null);
});

test('one notice for both failures, with the one that explains more', () => {
  assert.equal(titleProblem([NOT_FOUND, NO_NETWORK], false), 'gone');
  assert.equal(titleProblem([NO_NETWORK, SERVER], false), 'failing');
});

test('without a connection it is the connection, unless the site did answer', () => {
  assert.equal(titleProblem([NO_NETWORK, null], true), 'offline');
  assert.equal(titleProblem(['whatever'], true), 'offline');
  assert.equal(titleProblem([NOT_FOUND], true), 'gone');
});

test('the text is short, in Spanish and without addresses or codes', () => {
  for (const problem of ['gone', 'offline', 'silent', 'failing', 'refused', 'protected', 'other'] as const) {
    for (const saved of [true, false]) {
      const { title, text, migrate } = problemText(problem, { source: 'MangaDex (Español)', noun: 'capítulos', saved });
      assert.ok(title.length <= 60, title);
      assert.ok(text.length <= 140, text);
      assert.doesNotMatch(`${title} ${text}`, /https?:|HTTP|\d{3}|error/i);
      assert.equal(migrate, problem === 'gone' || problem === 'protected');
      assert.equal(/este dispositivo recuerda/.test(text), saved);
    }
  }
});
