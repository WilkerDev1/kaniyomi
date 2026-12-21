/** The ⋮ menu of a row opens where all its options can be seen. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { placeMenu } from '../src/lib/menuPlacement.ts';

const phone = { top: 0, bottom: 800 };
const button = (top: number) => ({ top, bottom: top + 48 });

test('below when it fits, above when it does not', () => {
  assert.deepEqual(placeMenu(button(200), 208, phone), { side: 'down', top: 248, maxHeight: 784 });
  const last = placeMenu(button(660), 208, phone);
  assert.equal(last.side, 'up');
  assert.equal(last.top + 208, 660, 'it ends at the button');
});

test('any length: every option is on screen, at every height of the button', () => {
  for (const bounds of [phone, { top: 0, bottom: 360 }, { top: 40, bottom: 1000 }])
    for (const height of [64, 112, 208, 304, 500, 900, 1500])
      for (let top = bounds.top; top <= bounds.bottom - 48; top += 20) {
        const place = placeMenu(button(top), height, bounds);
        const room = bounds.bottom - bounds.top - 16;
        const shown = Math.min(height, place.maxHeight);
        assert.equal(shown, Math.min(height, room), 'it only scrolls when it is taller than the screen');
        assert.ok(place.top >= bounds.top + 8 && place.top + shown <= bounds.bottom - 8, `${height} at ${top}`);
        // It only covers its button when it fits neither below nor above.
        const fits = height <= bounds.bottom - 8 - (top + 48) || height <= top - (bounds.top + 8);
        if (fits) assert.ok(place.top >= top + 48 || place.top + shown <= top, `${height} at ${top} covers its button`);
      }
});

test('landscape: neither below nor above, so over the button, on the side with more room', () => {
  assert.deepEqual(placeMenu(button(130), 208, { top: 0, bottom: 360 }), { side: 'down', top: 144, maxHeight: 344 });
  assert.deepEqual(placeMenu(button(170), 208, { top: 0, bottom: 360 }), { side: 'up', top: 8, maxHeight: 344 });
});

test('a button outside the screen does not break it', () => {
  for (const top of [-300, 2000]) {
    const place = placeMenu(button(top), 200, phone);
    assert.ok(place.top >= 8 && place.top + 200 <= 792);
  }
});
