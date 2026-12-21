/** Order, search and counts of the library, also with 5,500 titles. Never compares whole lists. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LibraryEntry } from '../shared/types.ts';
import { byTitle, countByCategory, reuseEntries, searchLibrary, sortLibrary } from '../src/lib/libraryQuery.ts';
import { fold } from '../src/lib/text.ts';

const entry = (id: string, title: string, more: Partial<LibraryEntry> = {}): LibraryEntry => ({
  mediaId: id, sourceId: 's', type: 'manga', url: `/${id}`, title, category: 'Default', addedAt: 0, lastUpdatedAt: 0, ...more,
});
const ids = (list: readonly LibraryEntry[]) => list.map((e) => e.mediaId).join(' ');
const NONE = new Map<string, number>();

test('orders, with ties by title in both directions', () => {
  const list = byTitle([
    entry('b10', 'Obra 10', { addedAt: 5 }),
    entry('b2', 'Obra 2', { addedAt: 5 }),
    entry('n', 'Ñandú', { addedAt: 9 }),
    entry('a', 'Árbol', { addedAt: 1 }),
  ]);
  assert.equal(ids(list), 'a n b2 b10');
  assert.equal(ids(sortLibrary(list, 'title', true, NONE)), 'b10 b2 n a');
  assert.equal(ids(sortLibrary(list, 'added', false, NONE)), 'n b2 b10 a');
  assert.equal(ids(sortLibrary(list, 'added', true, NONE)), 'a b2 b10 n');
  assert.equal(ids(sortLibrary(list, 'unread', false, new Map([['a', 3]]))), 'a n b2 b10');
});

test('the search does not mind accents, in titles and authors', () => {
  const list = [entry('1', 'El dragón rojo'), entry('2', 'DRAGON Ball'), entry('3', 'Otra', { author: 'Inés Dragó' }), entry('4', '転生')];
  assert.equal(ids(searchLibrary(list, fold('dragon'))), '1 2');
  assert.equal(ids(searchLibrary(list, fold('Dragón'))), '1 2');
  assert.equal(ids(searchLibrary(list, fold('ines'))), '3');
  assert.equal(ids(searchLibrary(list, fold('転'))), '4');
  assert.equal(searchLibrary(list, ''), list, 'without a search it is the same list');
});

test('counts by category', () => {
  const counts = countByCategory([entry('1', 'a'), entry('2', 'b', { category: 'Viendo' }), entry('3', 'c')], (c) => (c === 'Default' ? 'Por defecto' : (c ?? '')));
  assert.deepEqual([...counts], [['Por defecto', 2], ['Viendo', 1]]);
});

test('reading the library again keeps what did not change', () => {
  const read = () => [entry('1', 'a', { headers: { Referer: 'x' } }), entry('2', 'b'), entry('3', 'c')];
  const first = read();
  assert.equal(reuseEntries(undefined, first), first);
  assert.equal(reuseEntries(first, read()), first);
  const edited = read();
  edited[1] = { ...edited[1], category: 'Viendo' };
  const next = reuseEntries(first, edited);
  assert.notEqual(next, first);
  assert.ok(next[0] === first[0] && next[1] === edited[1] && next[2] === first[2]);
  assert.equal(reuseEntries(first, read().slice(1)).length, 2);
  assert.notEqual(reuseEntries(first, read().reverse()), first, 'another order is a change');
  const { author: _none, ...bare } = entry('1', 'a', { author: 'x' });
  assert.notEqual(reuseEntries([entry('1', 'a', { author: 'x' })], [bare as LibraryEntry])[0].author, 'x', 'a field that is gone');
});

test('5,500 titles: every step together stays short', () => {
  const list = Array.from({ length: 5500 }, (_, i) => entry(`m${i}`, `${i % 7 ? 'Obra de prueba' : 'Dragón número'} ${(i * 7919) % 5500}`, { addedAt: i % 40, author: 'Autor de prueba' }));
  let best = Infinity;
  let found = 0;
  for (let run = 0; run < 3; run++) {
    const at = performance.now();
    const sorted = sortLibrary(byTitle(list), 'added', false, NONE);
    found = searchLibrary(sorted, fold('dragon')).length;
    countByCategory(sorted, String);
    reuseEntries(list, list.map((e) => ({ ...e })));
    best = Math.min(best, performance.now() - at);
  }
  assert.equal(found, Math.ceil(5500 / 7));
  assert.ok(best < 250, `${Math.round(best)} ms`);
});
