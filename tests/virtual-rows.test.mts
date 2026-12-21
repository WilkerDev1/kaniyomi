/** Which rows of a long list exist: never a gap on screen, and never the whole list. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autoColumns, evenRows, mixedRows, moveFocus, rangeAt, rowsToDraw } from '../src/lib/virtualRows.ts';

test('the visible area is always covered, at any point of the list', () => {
  const rows = evenRows(1834, 173.3);
  for (let top = 0; top < rows.total; top += 997) {
    for (const direction of [-1, 0, 1] as const) {
      const { first, end } = rangeAt(rows, top, 640, direction);
      assert.ok(rows.topOf(first) <= top, `start at ${top}`);
      assert.ok(end === rows.count || rows.topOf(end) >= top + 640, `end at ${top}`);
      assert.ok(end - first < 16, `${end - first} rows at ${top}`);
    }
  }
});

test('more is drawn on the side the list moves to', () => {
  const rows = evenRows(1000, 100);
  const down = rangeAt(rows, 50_000, 800, 1);
  const up = rangeAt(rows, 50_000, 800, -1);
  assert.ok(down.end > up.end && up.first < down.first);
});

test('bounces, hidden lists and empty lists', () => {
  const rows = evenRows(3, 100);
  assert.deepEqual(rangeAt(rows, -80, 800), { first: 0, end: 3 });
  assert.deepEqual(rangeAt(rows, 9999, 800), { first: 2, end: 3 }, 'the list got shorter than the scroll');
  assert.deepEqual(rangeAt(rows, 0, 0), { first: 0, end: 0 }, 'hidden');
  assert.deepEqual(rangeAt(evenRows(0, 100), 0, 800), { first: 0, end: 0 });
  assert.equal(rowsToDraw({ first: 0, end: 0 }, null, 0).length, 0);
});

test('rows of two heights: the headings of Historial', () => {
  const heading = (row: number) => row % 10 === 0;
  const rows = mixedRows(500, (row) => (heading(row) ? 40 : 84));
  assert.equal(rows.total, 50 * 40 + 450 * 84);
  assert.equal(rows.topOf(11), 40 + 9 * 84 + 40);
  assert.equal(rows.heightOf(10), 40);
  for (let row = 0; row < 500; row++) {
    assert.equal(rows.rowAt(rows.topOf(row)), row);
    assert.equal(rows.rowAt(rows.topOf(row) + rows.heightOf(row) - 0.5), row);
  }
  assert.equal(rows.rowAt(-5), 0);
  assert.equal(rows.rowAt(1e9), 499);
});

test('the row with the focus stays, wherever the list goes', () => {
  assert.deepEqual(rowsToDraw({ first: 4, end: 7 }, null, 100), [4, 5, 6]);
  assert.deepEqual(rowsToDraw({ first: 4, end: 7 }, 5, 100), [4, 5, 6]);
  assert.deepEqual(rowsToDraw({ first: 4, end: 7 }, 1, 100), [1, 4, 5, 6]);
  assert.deepEqual(rowsToDraw({ first: 4, end: 7 }, 60, 100), [4, 5, 6, 60]);
  assert.deepEqual(rowsToDraw({ first: 4, end: 7 }, 100, 100), [4, 5, 6], 'the list got shorter');
});

test('the arrow keys, Home and End', () => {
  // 11 items in 3 columns: the last row has 2.
  assert.equal(moveFocus('ArrowDown', 1, 11, 3), 4);
  assert.equal(moveFocus('ArrowDown', 8, 11, 3), 10, 'to the last of a shorter row');
  assert.equal(moveFocus('ArrowDown', 10, 11, 3), 10);
  assert.equal(moveFocus('ArrowUp', 2, 11, 3), 2);
  assert.equal(moveFocus('ArrowUp', 5, 11, 3), 2);
  assert.equal(moveFocus('ArrowRight', 2, 11, 3), 3);
  assert.equal(moveFocus('ArrowRight', 2, 11, 1), null, 'in a list of one column they do nothing');
  assert.equal(moveFocus('End', 0, 11, 3), 10);
  assert.equal(moveFocus('Home', 10, 11, 3), 0);
  assert.equal(moveFocus('a', 0, 11, 3), null);
});

test('automatic columns', () => {
  assert.deepEqual([320, 360, 412, 767, 768, 1024, 1280, 1536, 2560].map(autoColumns), [2, 3, 3, 3, 4, 5, 6, 7, 7]);
});
