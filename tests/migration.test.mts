import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { ChapterOrEpisode, ProgressEntry } from '../shared/types.ts';
import {
  CONFIDENT_MATCH,
  MIN_MATCH,
  SAME_TITLE,
  findDuplicates,
  hasNewChapters,
  itemNumber,
  itemNumberInfo,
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
  assert.equal(titleSimilarity('One Piece (Official) [Español]', 'One Piece'), 1);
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

/* ───────────── edge cases (EC-6 … EC-14, P-4) ───────────── */

/** A progress row with its own URL and name. */
const row = (itemUrl: string, itemNumber: number, itemName: string, completed = true, position = 0): ProgressEntry => ({ ...read(itemNumber, completed, position, itemName), itemUrl });
const bookmarkOf = (p: ProgressEntry) => ({ url: p.itemUrl, itemNumber: p.itemNumber, itemName: p.itemName });

test('EC-6: seasons that restart their numbering stay apart, in either target order', () => {
  const s1e1 = ch(1, '/s1e1', 'S01E01');
  const s1e2 = ch(2, '/s1e2', 'S01E02');
  const s2e1 = ch(1, '/s2e1', 'S02E01');
  const s2e2 = ch(2, '/s2e2', 'S02E02');
  for (const target of [
    [s1e1, s1e2, s2e1, s2e2],
    [s2e2, s2e1, s1e2, s1e1],
  ]) {
    // S02E01 completed: it lands on S02E01, and nothing of season 1 is inferred.
    const done = row('/old/s2e1', 1, 'S02E01');
    const m = mapChapters([done], target);
    assert.equal(m.urlMap.get('/old/s2e1'), '/s2e1');
    assert.deepEqual(
      m.moves.map((x) => x.to.url),
      ['/s2e1'],
    );
    assert.equal(mapChapterUrls([bookmarkOf(done)], target).get('/old/s2e1'), '/s2e1');

    // Partial position on S02E02 + S02E02 completed elsewhere: inference stays inside season 2.
    const partial = row('/old/s2e2', 2, 'S02E02', false, 321);
    const m2 = mapChapters([row('/old/s2e2-done', 2, 'S02E02'), partial], target);
    assert.deepEqual(m2.moves.filter((x) => !x.from).map((x) => x.to.url), ['/s2e1']);
    const real = m2.moves.find((x) => x.from)!;
    assert.equal(real.to.url, '/s2e2');

    // Partial S02E01 only: the page goes to S02E01, never to S01E01.
    const m3 = mapChapters([row('/old/p', 1, 'S02E01', false, 77)], target);
    assert.equal(m3.moves.length, 1);
    assert.equal(m3.moves[0].to.url, '/s2e1');
    assert.equal(m3.moves[0].position, 77);

    // Season 1 read up to E02 infers S01E01 only.
    const m4 = mapChapters([row('/old/s1e2', 2, 'S01E02')], target);
    assert.deepEqual(m4.moves.map((x) => x.to.url), ['/s1e1', '/s1e2']);
  }
});

test('EC-6: long-form seasons, absolute numbering and chapters without season', () => {
  const target = [ch(3, '/s1e3', 'Season 1 - Ep 3'), ch(3, '/s2e3', 'Season 2 - Ep 3')];
  assert.equal(mapChapters([row('/o', 3, 'Temporada 2 Episodio 3')], target).urlMap.get('/o'), '/s2e3');
  // A source that numbers across seasons (S02E01 = 13) still meets one that numbers within them.
  const absolute = [ch(12, '/s1e12', 'S01E12'), ch(13, '/s2e1', 'S02E01')];
  assert.equal(mapChapters([row('/o', 1, 'S02E01')], absolute).urlMap.get('/o'), '/s2e1');
  assert.equal(mapChapters([row('/o', 13, 'Episode 13')], absolute).urlMap.get('/o'), '/s2e1');
  // No season on the old side = season 1; season 2 never lands on an episode without season.
  assert.equal(mapChapters([row('/o', 1, 'Episode 1')], [ch(1, '/s1e1', 'S01E01'), ch(1, '/s2e1', 'S02E01')]).urlMap.get('/o'), '/s1e1');
  assert.equal(mapChapters([row('/o', 1, 'S02E01')], [ch(1, '/e1', 'Episode 1')]).matched, 0);
  // A new source that is all one season («S02E01»…) takes an old title without seasons.
  assert.equal(mapChapters([row('/o', 1, 'Episodio 1')], [ch(1, '/s2e1', 'S02E01'), ch(2, '/s2e2', 'S02E02')]).urlMap.get('/o'), '/s2e1');
});

test('EC-7: a label needs a word boundary («Bleach» has no «ch»)', () => {
  assert.equal(itemNumberInfo({ number: -1, name: 'Bleach 2024' }).sure, false);
  assert.deepEqual(itemNumberInfo({ number: -1, name: 'Bleach 12' }), { n: 12, sure: false, extra: false });
  assert.deepEqual(itemNumberInfo({ number: -1, name: 'Ch.12' }), { n: 12, sure: true, extra: false });
  assert.deepEqual(itemNumberInfo({ number: -1, name: 'Vol.3 Ch.25' }), { n: 25, sure: true, extra: false });
  assert.deepEqual(itemNumberInfo({ number: -1, name: 'Capítulo 7' }), { n: 7, sure: true, extra: false });
  assert.deepEqual(itemNumberInfo({ number: -1, name: 'Ep 3' }), { n: 3, sure: true, extra: false });
  assert.deepEqual(itemNumberInfo({ number: -1, name: 'Cap. 4' }), { n: 4, sure: true, extra: false });
  assert.equal(itemNumber({ number: -1, name: 'Ch 10.5' }), 10.5);
  assert.equal(itemNumber({ number: -1, name: 'Episode 1080p' }), -1);
  // «Bleach 2024» completed must not mark 2 023 earlier episodes as seen.
  const m = mapChapters([row('/o', -1, 'Bleach 2024')], [ch(1), ch(2), ch(3)]);
  assert.equal(m.inferred, 0);
  assert.equal(m.lastRead, -1);
});

test('EC-8: decimal episodes inside SxxEyy', () => {
  assert.deepEqual(itemNumberInfo({ number: -1, name: 'S02E03.5' }), { n: 3.5, sure: true, season: 2, extra: false });
  const target = [ch(-1, '/e3', 'S02E03'), ch(-1, '/e35', 'S02E03.5'), ch(-1, '/e4', 'S02E04')];
  for (const [name, url] of [
    ['S02E03', '/e3'],
    ['S02E03.5', '/e35'],
    ['S02E04', '/e4'],
  ]) {
    assert.equal(mapChapters([row('/o', -1, name, false, 5)], target).urlMap.get('/o'), url, name);
  }
});

test('EC-9: times are not numbers; extras keep to themselves; guesses need no contradiction', () => {
  assert.deepEqual(itemNumberInfo({ number: -1, name: '12 - 00:16:45' }), { n: 12, sure: false, extra: false });
  // A lone guess finds the single sure chapter with it…
  assert.equal(mapChapters([row('/o', -1, '12 - 00:16:45', false, 1005)], [ch(12), ch(45)]).urlMap.get('/o'), '/c/12');
  // …but never another guess, nor a name with several stray numbers.
  assert.equal(mapChapters([row('/o', -1, 'Bleach 12', false)], [ch(-1, '/g12', 'Batalla 12')]).matched, 0);
  assert.equal(mapChapters([row('/o', -1, 'Kingdom 2 - 45', false)], [ch(2), ch(45)]).matched, 0);
  // Scanlator duplicates of the chapter are no contradiction; a guessed chapter with the number is.
  assert.equal(mapChapters([row('/o', -1, 'Bleach 12', false)], [ch(12, '/a'), ch(12, '/b')]).urlMap.get('/o'), '/a');
  assert.equal(mapChapters([row('/o', -1, 'Bleach 12', false)], [ch(12, '/a'), ch(-1, '/g', 'Batalla 12')]).matched, 0);
  // Extras only meet extras (or their own name), never the regular chapter with the same number.
  assert.equal(itemNumberInfo({ number: 2, name: 'Extra 2' }).extra, true);
  assert.equal(itemNumberInfo({ number: 10, name: 'Capítulo 10: Special training' }).extra, false);
  assert.equal(mapChapters([row('/o', 2, 'Extra 2')], [ch(1), ch(2)]).matched, 0);
  assert.equal(mapChapters([row('/o', 2, 'Extra 2')], [ch(2), ch(2, '/x2', 'Extra 2')]).urlMap.get('/o'), '/x2');
  assert.equal(mapChapters([row('/o', 2, 'Omake 2')], [ch(2), ch(2, '/x', 'Side story 2')]).urlMap.get('/o'), '/x');
  // A finished extra marks nothing else read, and extras are never inferred.
  const m = mapChapters([row('/o', 5, 'OVA 5')], [ch(1), ch(2), ch(3, '/ova3', 'OVA 3')]);
  assert.equal(m.inferred, 0);
  assert.equal(m.lastRead, -1);
  const m2 = mapChapters([row('/o', 4, 'Capítulo 4')], [ch(1), ch(3, '/sp', 'Especial 3'), ch(4)]);
  assert.deepEqual(m2.moves.filter((x) => !x.from).map((x) => x.to.url), ['/c/1']);
});

test('EC-10: a bookmark and its progress land on the same chapter', () => {
  const target = [ch(12, '/c/12', 'Final'), ch(25, '/c/25', 'Capítulo 25'), ch(7), ch(3, '/s2e3', 'S02E03'), ch(3, '/s1e3', 'S01E03')];
  const rows = [
    row('/old/final', -1, 'Final'),
    row('/old/bleach', -1, 'Bleach 7', false, 3),
    row('/old/s2', 3, 'S02E03'),
    row('/old/25', 25, 'Capítulo 25'),
    row('/old/none', 99, 'Capítulo 99'),
  ];
  const progress = mapChapters(rows, target).urlMap;
  const bookmarks = mapChapterUrls(rows.map(bookmarkOf), target);
  assert.deepEqual([...bookmarks].sort(), [...progress].sort());
  // migration.ts passes the progress rows first, then the old source's chapters: the row wins even
  // when the old source numbers the same URL differently.
  const both = mapChapterUrls([bookmarkOf(rows[0]), { url: '/old/final', number: 25, name: 'Final' }], target);
  assert.equal(both.get('/old/final'), progress.get('/old/final'));
});

test('EC-11: close decimals keep their own keys', () => {
  const target = [ch(10.001, '/a'), ch(10.004, '/b')];
  assert.equal(mapChapters([row('/o', 10.004, 'x', false)], target).urlMap.get('/o'), '/b');
  assert.equal(mapChapters([row('/o', 10.001, 'x', false)], target).urlMap.get('/o'), '/a');
});

test('EC-12: a shared name does not beat two sure numbers that disagree', () => {
  assert.equal(mapChapters([row('/o', 25, 'Final')], [ch(12, '/c/12', 'Final')]).matched, 0);
  assert.equal(mapChapterUrls([{ url: '/o', number: 25, name: 'Final' }], [ch(12, '/c/12', 'Final')]).size, 0);
  // Without a number of its own, the name is still enough.
  assert.equal(mapChapters([row('/o', -1, 'Final')], [ch(12, '/c/12', 'Final')]).urlMap.get('/o'), '/c/12');
});

test('EC-13: other instalments stay below a confident match', () => {
  for (const [a, b] of [
    ['One Piece', 'One Piece [Oneshot]'],
    ['One Piece', 'One-Shot: One Piece'],
    ['One Piece', 'One Piece 読切'],
    ['One Piece', 'One Piece (Season VII)'],
    ['Rurouni Kenshin (第2期)', 'Rurouni Kenshin (第3期)'],
    ['Rurouni Kenshin', 'Rurouni Kenshin 第二期'],
    ['Kenshin', 'Kenshin シーズン2'],
    ['Kenshin', 'Kenshin 2nd Season'],
    ['Kenshin', 'Kenshin (III)'],
    ['One Piece', 'One Piece 2'],
    ['One Piece 2', 'One Piece 3'],
    ['Mob Psycho 100', 'Mob Psycho 100 II'],
    ['Naruto', 'Naruto Season 2'],
    ['Naruto', 'Naruto 2ª temporada'],
    ['Overlord', 'Overlord Part II'],
    ['Slime', 'Slime (Novela)'],
  ]) {
    assert.ok(titleSimilarity(a, b) < CONFIDENT_MATCH, `${a} / ${b} = ${titleSimilarity(a, b)}`);
  }
  assert.deepEqual(titleMarkers('Rurouni Kenshin (第2期)'), ['season 2']);
  assert.deepEqual(titleMarkers('One Piece (Season VII)'), ['season 7']);
  assert.deepEqual(titleMarkers('Kaiju No. 8 Season 2'), ['season 2']);
  // A number that is part of the name still matches itself.
  for (const t of ['Mob Psycho 100', '86', 'Kaiju No. 8', 'Chainsaw Man', 'Steins;Gate 0']) assert.equal(titleSimilarity(t, t), 1, t);
  assert.equal(titleSimilarity('Mob Psycho 100', 'Mob Psycho 100 (Official) [Español]'), 1);
  assert.equal(titleSimilarity('Mob Psycho 100', 'Mob Psycho 100 (Season 1)'), 1);
  assert.equal(titleSimilarity('Kaguya-sama 2', 'Kaguya-sama II'), 1);
  assert.equal(titleSimilarity('Mob Psycho 100 II', 'Mob Psycho 100 2nd Season'), 1);
});

test('EC-14: kana voicing marks are part of the word', () => {
  assert.ok(titleSimilarity('がっこう', 'かっこう') < SAME_TITLE);
  assert.notEqual(normalizeTitle('がっこう'), normalizeTitle('かっこう'));
  assert.equal(normalizeTitle('ｶﾞｯｺｳ'), normalizeTitle('ガッコウ'));
  assert.equal(titleSimilarity('Pokémon', 'Pokemon'), 1);
  assert.equal(normalizeTitle('Ёлка Ελλάδα'), 'елка ελλαδα');
});

test('reviewed behaviour that must hold: 0, NaN, reversed and shorter targets', () => {
  // 0 is a chapter (prologue); NaN / -1 fall back to the name.
  assert.equal(mapChapters([row('/o', 0, 'Prólogo')], [ch(0, '/p', 'Prologue'), ch(1)]).urlMap.get('/o'), '/p');
  assert.equal(mapChapters([row('/o', Number.NaN, 'Capítulo 3')], [ch(-1, '/n', 'Capítulo 3')]).urlMap.get('/o'), '/n');
  const reversed = mapChapters([row('/o', 3, 'Capítulo 3')], [ch(4), ch(3), ch(2), ch(1)]);
  assert.deepEqual(reversed.moves.map((x) => x.to.url), ['/c/1', '/c/2', '/c/3']);
  const shorter = mapChapters([row('/a', 2, 'Capítulo 2'), row('/b', 9, 'Capítulo 9')], [ch(1), ch(2)]);
  assert.equal(shorter.matched, 1);
  assert.equal(shorter.unmatched.length, 1);
});

test('P-4: long titles and long chapter lists stay fast', () => {
  const t0 = performance.now();
  const long = 'Isekai '.repeat(2000);
  titleSimilarity(long, `${long}x`);
  assert.ok(performance.now() - t0 < 100, `long titles took ${performance.now() - t0} ms`);

  const target = Array.from({ length: 10_000 }, (_, i) => ch(i + 1));
  const progress = Array.from({ length: 10_000 }, (_, i) => row(`/old/${i}`, i + 1, `Capítulo ${i + 1}`, i < 9_000));
  const t1 = performance.now();
  const m = mapChapters(progress, target);
  const t2 = performance.now();
  const urls = mapChapterUrls(progress.map(bookmarkOf), target);
  const t3 = performance.now();
  assert.equal(m.matched, 10_000);
  assert.equal(urls.size, 10_000);
  assert.ok(t2 - t1 < 200, `mapChapters on 10 000 chapters took ${t2 - t1} ms`);
  assert.ok(t3 - t2 < 200, `mapChapterUrls on 10 000 chapters took ${t3 - t2} ms`);
  // Only the read ones, never twice.
  const inferredOnly = mapChapters([row('/o', 9_000, 'Capítulo 9000')], target);
  assert.equal(inferredOnly.inferred, 8_999);
  assert.equal(new Set(inferredOnly.moves.map((x) => x.to.url)).size, inferredOnly.moves.length);
});

/* ───────────── R1: editions, duplicates, new chapters ───────────── */

test('R1: colored, fan-made, remake and novel editions are not «the same title»', () => {
  const editions: Array<[string, string]> = [
    ['Chainsaw Man (Official Colored)', 'CHAINSAW MAN'],
    ['Chainsaw Man', 'CHAINSAW MAN (Fan Comic)'],
    ['One Piece (Official Colored) [Español]', 'One Piece'],
    ['One Piece - Full Color', 'One Piece'],
    ['Dr. Stone (Digital Colored Comics)', 'Dr. Stone'],
    ['Naruto (Doujinshi)', 'Naruto'],
    ['Fullmetal Alchemist Remake', 'Fullmetal Alchemist'],
    ['Kimetsu no Yaiba (Novel)', 'Kimetsu no Yaiba'],
  ];
  for (const [a, b] of editions) {
    const score = titleSimilarity(a, b);
    assert.ok(score < CONFIDENT_MATCH, `${a} vs ${b} = ${score}`);
  }
  assert.ok(titleMarkers('Chainsaw Man (Official Colored)').includes('colored'));
  assert.ok(titleMarkers('Boruto (Fan comic)').includes('fan'));
  assert.ok(titleMarkers('Naruto Doujinshi').includes('fan'));
  // The same edition on both sides is still the same title; a word that is part of the name too.
  assert.equal(titleSimilarity('Chainsaw Man (Official Colored)', 'Chainsaw Man [Official Colored]'), 1);
  assert.equal(titleSimilarity('Bokutachi no Remake', 'Bokutachi no Remake'), 1);
  assert.deepEqual(titleMarkers('Chainsaw Man'), []);
});

test('R1: the duplicate check catches romanizations, never other seasons', () => {
  const lib = [
    { mediaId: 'a::1', type: 'manga', title: 'Sono Bisque Doll wa Koi wo Suru' },
    { mediaId: 'b::1', type: 'manga', title: 'Sono Bisque Doll wa Koi o Suru!' },
    { mediaId: 'c::1', type: 'anime', title: 'Sono Bisque Doll wa Koi o Suru' },
    { mediaId: 'd::1', type: 'manga', title: 'Sono Bisque Doll wa Koi o Suru' },
    { mediaId: 'e::1', type: 'manga', title: 'Kaguya-sama wa Kokurasetai' },
  ];
  const found = findDuplicates(lib, 'Sono Bisque Doll wa Koi o Suru', 'manga', 'd::1');
  // Every copy, best first; not the title itself, not the anime, not another work.
  assert.deepEqual(found.map((d) => d.entry.mediaId), ['b::1', 'a::1']);
  assert.ok(found.every((d) => d.score >= CONFIDENT_MATCH && d.score <= 1));
  assert.ok(titleSimilarity('Sono Bisque Doll wa Koi o Suru', 'Sono Bisque Doll wa Koi wo Suru') < SAME_TITLE, 'below the old threshold: it was missed');

  const seasons = [
    { mediaId: 's1', type: 'anime', title: 'Spy x Family' },
    { mediaId: 's2', type: 'anime', title: 'Spy x Family Season 2' },
    { mediaId: 'mv', type: 'anime', title: 'Spy x Family Movie' },
  ];
  assert.deepEqual(findDuplicates(seasons, 'Spy x Family Season 2', 'anime', 'new').map((d) => d.entry.mediaId), ['s2']);
  assert.deepEqual(findDuplicates(seasons, 'Spy x Family', 'anime', 'new').map((d) => d.entry.mediaId), ['s1']);
  assert.deepEqual(findDuplicates(seasons, 'Spy x Family (Season 1)', 'anime', 'new').map((d) => d.entry.mediaId), ['s1']);
  assert.deepEqual(findDuplicates([{ mediaId: 'x', type: 'manga', title: 'Chainsaw Man' }], 'Chainsaw Man (Official Colored)', 'manga', 'new'), []);
  assert.deepEqual(findDuplicates(lib, '   ', 'manga', 'new'), []);
});

test('R1: «solo con capítulos nuevos» keeps a title it cannot judge', () => {
  assert.equal(hasNewChapters(12, 10), true);
  assert.equal(hasNewChapters(10, 10), false);
  assert.equal(hasNewChapters(9, 10), false);
  // Unnumbered chapters on either side, or nothing read: kept.
  assert.equal(hasNewChapters(-1, -1), true);
  assert.equal(hasNewChapters(-1, 10), true);
  assert.equal(hasNewChapters(10, -1), true);
  assert.equal(hasNewChapters(Number.NaN, 3), true);
});
