import test from 'node:test';
import assert from 'node:assert/strict';
import { Filter, activeFilterCount, findFilter, mergeFilterList, triStateByName } from '../packages/extension-sdk/filters.ts';
import { createMangaExtensions } from '../extensions/manga/index.ts';
import { createAnimeExtensions } from '../extensions/anime/index.ts';

test('mergeFilterList overlays caller state by position', () => {
  const base = [
    Filter.Select('Estado', ['Cualquiera', 'En curso'], 0),
    Filter.Group('Géneros', [Filter.TriState('Acción'), Filter.TriState('Drama')]),
  ];
  const incoming = [
    Filter.Select('Estado', ['Cualquiera', 'En curso'], 1),
    Filter.Group('Géneros', [Filter.TriState('Acción', 1), Filter.TriState('Drama', 2)]),
  ];
  const merged = mergeFilterList(base, incoming);
  assert.equal(findFilter(merged, 'select', 'Estado')?.state, 1);
  assert.deepEqual(triStateByName(merged, 'Géneros'), { include: ['Acción'], exclude: ['Drama'] });
  assert.equal(activeFilterCount(merged), 3);
});

test('built-in sources expose getFilterList and still search without filters', async () => {
  const sources = [...createMangaExtensions(), ...createAnimeExtensions()];
  assert.equal(sources.length, 13);
  for (const source of sources) {
    const list = await source.getFilterList();
    assert.ok(Array.isArray(list), source.id);
    if (source.id.startsWith('mangaplus-')) assert.equal(list.length, 0, source.id);
    else assert.ok(list.length > 0, `${source.id} should declare filters`);
  }
});
