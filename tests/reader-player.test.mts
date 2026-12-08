/**
 * Page cache of the reader, sideways swipes between tabs, and when the player offers to skip the intro.
 *
 *   npx tsx tests/reader-player.test.mts
 */
import assert from 'node:assert/strict';
import { mock } from 'node:test';
import { pagesAhead, PageQueue, ReadingPace } from '../src/lib/pageQueue.ts';
import { swipeAxis, swipeStep } from '../src/lib/swipeTabs.ts';
import { offersSkipIntro } from '../src/player/seeking.ts';

mock.timers.enable({ apis: ['setTimeout'] });
const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};
const names = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `p${from + i}`);

function fakeNetwork() {
  const active = new Map<string, { ok: () => void; fail: () => void }>();
  const asked: string[] = [];
  const cancelled: string[] = [];
  const queue = new PageQueue<string>((src) => {
    asked.push(src);
    let settle!: { ok: () => void; fail: () => void };
    const done = new Promise<string>((resolve, reject) => {
      settle = { ok: () => resolve(src), fail: () => reject(new Error(src)) };
    });
    active.set(src, settle);
    return {
      done,
      cancel: () => {
        cancelled.push(src);
        active.delete(src);
      },
    };
  });
  const answer = async (src: string, how: 'ok' | 'fail' = 'ok') => {
    const request = active.get(src);
    assert(request, `${src} was not being loaded`);
    active.delete(src);
    request[how]();
    await flush();
  };
  return { queue, asked, cancelled, answer, active: () => [...active.keys()] };
}

// The next pages go first, three at a time. The rest of the chapter waits for them, then goes one by one.
{
  const net = fakeNetwork();
  net.queue.update({ near: names(0, 5), later: names(5, 8) });
  assert.deepEqual(net.active(), ['p0', 'p1', 'p2']);
  for (const p of names(0, 5)) {
    assert(!net.active().includes('p5'));
    await net.answer(p);
  }
  assert.deepEqual(net.active(), ['p5']);
  await net.answer('p5');
  assert.deepEqual(net.active(), ['p6']);

  // Turning the page asks for nothing twice: p6 keeps loading and p0 stays in memory for turning back.
  net.queue.update({ near: names(1, 5), later: names(5, 8), behind: ['p0'] });
  net.queue.update({ near: names(0, 5), later: names(5, 8) });
  await net.answer('p6');
  await net.answer('p7');
  assert.deepEqual(net.active(), []);
  assert.deepEqual(net.asked, names(0, 8));
}

// A jump cancels what is no longer wanted, and a late answer of a cancelled page changes nothing.
{
  const net = fakeNetwork();
  net.queue.update({ near: names(0, 3), later: names(3, 40) });
  net.queue.update({ near: names(20, 23), later: names(23, 40) });
  assert.deepEqual(net.cancelled, names(0, 3));
  assert.deepEqual(net.active(), names(20, 23));
  net.queue.stop();
  assert.deepEqual(net.active(), []);
}

// Failures make the whole queue wait, longer each time, and a broken page does not stop the others.
{
  const net = fakeNetwork();
  net.queue.update({ near: ['bad'], later: ['good'] });
  for (const wait of [2_000, 4_000, 8_000]) {
    await net.answer('bad', 'fail');
    mock.timers.tick(wait - 1);
    assert.deepEqual(net.active(), []);
    mock.timers.tick(1);
  }
  assert.deepEqual(net.active(), ['good']);
  assert.deepEqual(net.asked, ['bad', 'bad', 'bad', 'good']);
}

// A background page that fails is not retried on a timer: it waits until the user turns the page.
{
  const net = fakeNetwork();
  const later = ['bad', 'good'];
  net.queue.update({ near: ['p0'], later });
  await net.answer('p0');
  await net.answer('bad', 'fail');
  mock.timers.tick(60_000);
  net.queue.update({ near: ['p0'], later });
  assert.deepEqual(net.active(), []);
  net.queue.update({ near: ['p1'], later });
  await net.answer('p1');
  assert.deepEqual(net.active(), ['bad']);
}

// Reading wins pages. Waiting, skimming, going back and jumping do not.
{
  const pace = new ReadingPace();
  const at = (page: number, now: number, chapter = 0) => pace.moveTo(chapter, page, page + 4, now);
  assert.equal(at(0, 0), 4);
  assert.equal(at(1, 5_000), 7);
  assert.equal(at(1, 60_000), 7, 'waiting');
  assert.equal(at(2, 61_000), 10);
  for (const page of [3, 4, 5, 6]) assert.equal(at(page, 61_000 + page * 50), 10, 'skimming');
  assert.equal(at(7, 61_400), 11, 'skimming past the margin');
  assert.equal(at(6, 70_000), 11, 'going back');
  assert.equal(at(50, 90_000), 54, 'jumping ahead');
  assert.equal(at(3, 95_000), 7, 'jumping back');
  assert.equal(at(0, 99_000, 1), 4, 'another chapter');
}
{
  // Page by page back to the start of a margin won long ago.
  const pace = new ReadingPace();
  let limit = 0;
  for (let page = 20; page >= 15; page--) limit = pace.moveTo(0, page, page + 4, (20 - page) * 5_000);
  assert.equal(limit, 19);
}

assert.equal(pagesAhead('near', 100, 4), 4);
assert.equal(pagesAhead('half', 21, 4), 11);
assert.equal(pagesAhead('half', 4, 4), 4);
assert.equal(pagesAhead('chapter', 21, 4), 21);
assert.equal(pagesAhead('chapter', 300, 4), 300);

// Swipes: vertical wins when in doubt, and letting go early or slowly stays on the tab.
assert.equal(swipeAxis(5, 5), null);
assert.equal(swipeAxis(-30, 4), 'x');
assert.equal(swipeAxis(20, 18), 'y');
assert.equal(swipeStep(-120, 600, 400), 1);
assert.equal(swipeStep(120, 600, 400), -1);
assert.equal(swipeStep(-60, 600, 400), 0);
assert.equal(swipeStep(-60, 100, 400), 1);
assert.equal(swipeStep(-15, 10, 400), 0);

// «Saltar intro» belongs to the beginning, goes away once used, and comes back only after rewinding.
assert.equal(offersSkipIntro(60, 1440, 85, null), true);
assert.equal(offersSkipIntro(300, 1440, 85, null), false);
assert.equal(offersSkipIntro(1000, 1440, 85, null), false);
assert.equal(offersSkipIntro(145, 1440, 85, 60), false);
assert.equal(offersSkipIntro(60, 1440, 85, 60), false);
assert.equal(offersSkipIntro(30, 1440, 85, 60), true);
assert.equal(offersSkipIntro(5, 150, 85, null), false);
assert.equal(offersSkipIntro(5, Number.NaN, 85, null), false);

console.log('✓ page cache, swipes and skip intro');
