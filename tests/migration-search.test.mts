/**
 * Rules of the migration search: order of the sources, best match by coverage and stable rows.
 *
 *   npx tsx tests/migration-search.test.mts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROW_GRACE_MS, compareSources, pickMatch, placeRows, protectedLast, userLangs, type RowState } from '../src/lib/migrationSearch.ts';

const src = (name: string, lang: string) => ({ id: `${name}-${lang}`, name, lang });
const order = (list: Array<ReturnType<typeof src>>, pinned: string[], langs: string[]) => [...list].sort((a, b) => compareSources(a, b, { pinned, langs })).map((s) => s.id);

const ALL = [src('MangaDex', 'en'), src('MangaDex', 'es'), src('MangaKatana', 'en'), src('Mangapill', 'en'), src('ManhwaWeb', 'es'), src('WEBTOON', 'en'), src('MANGA Plus', 'en'), src('MANGA Plus', 'es')];

test('sources: the first language first, MangaDex first and MANGA Plus last within it', () => {
  assert.deepEqual(order(ALL, [], ['es', 'en']), ['MangaDex-es', 'ManhwaWeb-es', 'MANGA Plus-es', 'MangaDex-en', 'MangaKatana-en', 'Mangapill-en', 'WEBTOON-en', 'MANGA Plus-en']);
  assert.equal(order(ALL, [], ['en', 'es'])[0], 'MangaDex-en');
});

test('sources: pinned go before any language', () => {
  assert.deepEqual(order(ALL, ['WEBTOON-en', 'MANGA Plus-es'], ['es', 'en']).slice(0, 3), ['MANGA Plus-es', 'WEBTOON-en', 'MangaDex-es']);
});

test('sources: regional variants go with their language, unknown languages last', () => {
  assert.deepEqual(order([src('A', 'fr'), src('B', 'en'), src('C', 'es-419'), src('D', 'multi')], [], ['es', 'en', 'all']), ['C-es-419', 'B-en', 'D-multi', 'A-fr']);
  assert.deepEqual(userLangs(['es', 'en'], ['es', 'es-419', 'en', 'all']), ['es', 'en', 'es-419', 'all']);
  assert.deepEqual(userLangs(undefined, ['en']), ['en']);
});

const match = (id: string, rank: number, covered: number, total = 13, score = 1) => ({ id, rank, score, coverage: { covered, total } });

test('sources: those protected by their site are asked last, the rest keeps its order', () => {
  const closed = new Set(['b', 'd']);
  assert.deepEqual(protectedLast(['a', 'b', 'c', 'd', 'e'], (id) => closed.has(id)), ['a', 'c', 'e', 'b', 'd']);
});

test('best match: the source that has what was read beats the one with more priority', () => {
  assert.equal(pickMatch([match('plus', 0, 3), match('pill', 1, 13)])?.id, 'pill');
  // Almost all of it is enough: the priority decides, not one renumbered chapter.
  assert.equal(pickMatch([match('en', 1, 13), match('es', 0, 12)])?.id, 'es');
  assert.equal(pickMatch([match('a', 0, 2), match('b', 1, 6), match('c', 2, 5)])?.id, 'b');
  assert.equal(pickMatch([]), null);
});

test('best match: ties go to the title, then to the priority; nothing read, to the priority', () => {
  assert.equal(pickMatch([match('a', 0, 5, 13, 0.9), match('b', 1, 5)])?.id, 'b');
  assert.equal(pickMatch([match('b', 1, 5), match('a', 0, 5)])?.id, 'a');
  assert.equal(pickMatch([match('b', 1, 0, 0), match('a', 0, 0, 0)])?.id, 'a');
  // R2-3: the exact title goes before one spelled another way, whatever the priority.
  assert.equal(pickMatch([match('b', 1, 0, 0), match('a', 0, 0, 0, 0.95)])?.id, 'b');
  assert.equal(pickMatch([match('b', 1, 13), match('a', 0, 13, 13, 0.95)])?.id, 'b');
  // Not when it lacks what was read.
  assert.equal(pickMatch([match('b', 1, 3), match('a', 0, 13, 13, 0.95)])?.id, 'a');
});

const row = (id: string, state: RowState['state'], at = 0): RowState => ({ id, state, at });

test('rows: a quick source waits for the ones before it, but not forever', () => {
  const early = placeRows([], [row('a', 'loading'), row('b', 'hit', 100)], 200);
  assert.deepEqual(early, { shown: [], wait: ROW_GRACE_MS - 100 });
  assert.deepEqual(placeRows([], [row('a', 'loading'), row('b', 'hit', 100)], 100 + ROW_GRACE_MS), { shown: ['b'], wait: null });
  assert.deepEqual(placeRows([], [row('a', 'none'), row('b', 'hit', 100)], 101).shown, ['b']);
});

test('rows: what is shown never moves, whatever answers later', () => {
  const ids = ['a', 'b', 'c', 'd', 'e'];
  // Every order of arrival, one answer every 700 ms.
  const permute = (l: string[]): string[][] => (l.length < 2 ? [l] : l.flatMap((x) => permute(l.filter((y) => y !== x)).map((p) => [x, ...p])));
  for (const arrival of permute(ids)) {
    let shown: string[] = [];
    for (let i = 0; i < arrival.length; i++) {
      const now = i * 700;
      const states = ids.map((id) => {
        const k = arrival.indexOf(id);
        return row(id, k > i ? 'loading' : id === 'c' ? 'weak' : id === 'd' ? 'none' : 'hit', k * 700);
      });
      const next = placeRows(shown, states, now).shown;
      assert.deepEqual(next.slice(0, shown.length), shown);
      shown = next;
    }
    assert.deepEqual([...shown].sort(), ['a', 'b', 'c', 'e']);
    assert.equal(shown.at(-1), 'c', 'results unlike the title go last');
  }
});
