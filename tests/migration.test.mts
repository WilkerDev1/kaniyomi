import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChapterOrEpisode, ProgressEntry } from '../shared/types.ts';
import {
  CONFIDENT_MATCH,
  MIN_MATCH,
  SAME_TITLE,
  itemNumber,
  latestNumber,
  mapChapterUrls,
  mapChapters,
  normalizeTitle,
  smartQueries,
  stripBrackets,
  titleMarkers,
  titleSimilarity,
} from '../src/lib/migrationMatch.ts';

/* ───────────── titles ───────────── */

test('the same title written differently is the same title', () => {
  assert.equal(titleSimilarity('Super no Ura de Yani Suu Futari', 'super no ura de yani suu futari'), 1);
  assert.equal(titleSimilarity('Sono Bisque Doll wa Koi o Suru', 'Sono Bisque Doll wa Koi wo Suru!'), titleSimilarity('Sono Bisque Doll wa Koi wo Suru', 'Sono Bisque Doll wa Koi o Suru'));
  assert.equal(titleSimilarity('Kaguya-sama: Love is War', 'Kaguya sama Love is War'), 1);
  assert.equal(titleSimilarity('Pokémon Adventures', 'Pokemon Adventures'), 1);
  assert.equal(titleSimilarity('One Piece (Official Colored) [Español]', 'One Piece'), 1);
  assert.ok(titleSimilarity('Super no Ura de Yanisuu Futari', 'Super no Ura de Yani Suu Futari') >= SAME_TITLE);
});

test('near titles are candidates, different ones are not', () => {
  const near = titleSimilarity('Super no Ura de Yani Suu Futari', 'Super no Ura de Yani Suu Hanashi');
  assert.ok(near >= MIN_MATCH && near < SAME_TITLE, `near = ${near}`);
  const other = titleSimilarity('Super no Ura de Yani Suu Futari', 'Smoking Behind the Supermarket with You');
  assert.ok(other < MIN_MATCH, `other = ${other}`);
  assert.ok(titleSimilarity('Naruto', 'Boruto') < CONFIDENT_MATCH);
  assert.equal(titleSimilarity('', 'x'), 0);
});

test('word order alone never reaches «same title»', () => {
  assert.ok(titleSimilarity('Love Is War', 'War Is Love') < SAME_TITLE);
});

test('brackets are stripped unless nothing would be left', () => {
  assert.equal(stripBrackets('Title (Official) [ES] {x [y]}'), 'Title   ');
  assert.equal(normalizeTitle('[Oshi no Ko]'), 'oshi no ko');
  assert.equal(normalizeTitle('Oshi no Ko 【推しの子】'), 'oshi no ko');
});

test('smart queries: plain is just the title; deep adds Mihon-like variants', () => {
  assert.deepEqual(smartQueries('Sono Bisque Doll', false), ['Sono Bisque Doll']);
  assert.deepEqual(smartQueries('Sono Bisque Doll', false, ' manga '), ['Sono Bisque Doll manga']);
  const deep = smartQueries('Tensei Shitara Slime Datta Ken (Novela) - Spin off', true);
  assert.equal(deep[0], 'Tensei Shitara Slime Datta Ken (Novela) - Spin off');
  assert.ok(deep.includes('Tensei Shitara Slime Datta Ken Spin off'));
  assert.ok(deep.includes('Shitara Tensei') || deep.includes('Tensei Shitara'));
  assert.ok(deep.every((q) => q.length >= 3));
  assert.equal(new Set(deep.map((q) => q.toLowerCase())).size, deep.length, 'no duplicates');
  // Words of 1-2 letters are never searched alone.
  assert.ok(!smartQueries('No Ko', true).some((q) => q === 'No' || q === 'Ko'));
});

/* ───────────── chapters ───────────── */

const ch = (number: number, url = `/c/${number}`, name = `Capítulo ${number}`): ChapterOrEpisode => ({
  id: `t::${url}`,
  sourceId: 't',
  mediaUrl: '/m',
  url,
  name,
  number,
});
let clock = 1;
const read = (itemNumber: number, completed = true, position = 0, itemName = `Chapter ${itemNumber}`): ProgressEntry => ({
  mediaId: 'o::/m',
  sourceId: 'o',
  type: 'manga',
  mediaTitle: 'Old',
  mediaUrl: '/m',
  itemUrl: `/old/${itemNumber}`,
  itemName,
  itemNumber,
  position,
  total: 20,
  completed,
  updatedAt: clock++,
});

test('chapter numbers come from the source, or from the name', () => {
  assert.equal(itemNumber({ number: 4, name: 'Capítulo 9' }), 4);
  assert.equal(itemNumber({ number: -1, name: 'Vol.6 Ch.42' }), 42);
  assert.equal(itemNumber({ number: -1, name: 'Capítulo 10,5: El final' }), 10.5);
  assert.equal(itemNumber({ itemNumber: -1, itemName: 'Episodio 7' }), 7);
  assert.equal(itemNumber({ number: -1, name: 'Oneshot' }), -1);
  assert.equal(latestNumber([ch(1), ch(12.5), { name: 'Ep 3' }]), 12.5);
});

test('progress follows the chapter number and keeps the page', () => {
  const target = [ch(1), ch(2), ch(3), ch(3.5), ch(4)];
  const m = mapChapters([read(1), read(2), read(4, false, 7)], target, { fillGaps: false });
  assert.equal(m.matched, 3);
  assert.equal(m.inferred, 0);
  assert.equal(m.unmatched.length, 0);
  const last = m.moves.at(-1)!;
  assert.equal(last.to.url, '/c/4');
  assert.equal(last.completed, false);
  assert.equal(last.position, 7);
  assert.equal(m.urlMap.get('/old/2'), '/c/2');
});

test('fillGaps marks earlier chapters read without touching the ones with progress', () => {
  const target = [ch(1), ch(2), ch(2.5), ch(3), ch(4), ch(5)];
  const m = mapChapters([read(3), read(4, false, 5)], target);
  assert.equal(m.lastRead, 3);
  assert.deepEqual(
    m.moves.filter((x) => !x.from).map((x) => x.to.number),
    [1, 2, 2.5],
  );
  // Inferred first, real ones last: the latest read stays the latest in the history.
  assert.deepEqual(
    m.moves.map((x) => x.to.number),
    [1, 2, 2.5, 3, 4],
  );
  assert.equal(m.moves.find((x) => x.to.number === 4)!.completed, false);
});

test('chapters without numbers match by name', () => {
  const target = [ch(-1, '/special', 'Extra: Beach episode'), ch(1)];
  const m = mapChapters([read(-1, true, 0, 'Extra - Beach Episode')], target);
  assert.equal(m.matched, 1);
  assert.equal(m.moves[0].to.url, '/special');
});

test('rows with no counterpart are reported, not lost', () => {
  const m = mapChapters([read(1), read(99)], [ch(1)]);
  assert.equal(m.matched, 1);
  assert.deepEqual(
    m.unmatched.map((p) => p.itemNumber),
    [99],
  );
});

test('seasons, parts and movies are never «the same title»', () => {
  assert.ok(titleSimilarity('Naruto (Season 1)', 'Naruto (Season 2)') < CONFIDENT_MATCH);
  assert.ok(titleSimilarity('Kaguya-sama wa Kokurasetai', 'Kaguya-sama wa Kokurasetai III') < CONFIDENT_MATCH);
  assert.ok(titleSimilarity('Shingeki no Kyojin', 'Shingeki no Kyojin: The Final Season') < CONFIDENT_MATCH);
  assert.ok(titleSimilarity('Kimetsu no Yaiba', 'Kimetsu no Yaiba Movie') < CONFIDENT_MATCH);
  // A first season is the same as no season.
  assert.equal(titleSimilarity('Frieren (Season 1)', 'Frieren'), 1);
  assert.equal(titleSimilarity('Mob Psycho 100 II', 'Mob Psycho 100 2nd Season'), 1);
  assert.deepEqual(titleMarkers('JoJo Part 5 [OVA]'), ['ova', 'part 5']);
});

test('resolutions, years and seasons are not episode numbers', () => {
  assert.equal(itemNumber({ number: -1, name: 'S02E03 (1080p)' }), 3);
  assert.equal(itemNumber({ number: -1, name: 'Episodio 7 [720p] 2023' }), 7);
  // A completed row whose number is only a guess never marks earlier episodes as seen.
  const m = mapChapters([read(-1, true, 0, 'Especial 1080p')], [ch(1), ch(2), ch(3)]);
  assert.equal(m.inferred, 0);
});

test('bookmarks map by chapter, with or without progress', () => {
  const map = mapChapterUrls(
    [
      { url: '/old/10', name: 'Capítulo 10', number: 10 },
      { url: '/old/x', name: 'Nada parecido', number: -1 },
    ],
    [ch(9), ch(10)],
  );
  assert.equal(map.get('/old/10'), '/c/10');
  assert.equal(map.has('/old/x'), false);
});

test('two incomplete rows on one chapter: the newest wins, with its own page', () => {
  const older = read(5, false, 4);
  const newer = { ...read(5, false, 22), itemUrl: '/old/5-other-scan' };
  const m = mapChapters([older, newer], [ch(5)]);
  assert.equal(m.moves.length, 1);
  assert.equal(m.moves[0].position, 22);
  assert.equal(m.moves[0].from, newer);
});

test('two old rows on one chapter: finished wins', () => {
  const a = read(5, false, 3);
  const b = { ...read(5, true, 0), itemUrl: '/old/5-other-scan' };
  const m = mapChapters([a, b], [ch(5)]);
  assert.equal(m.moves.length, 1);
  assert.equal(m.moves[0].completed, true);
});
