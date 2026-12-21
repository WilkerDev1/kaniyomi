/** Local searches without accents, and the initial of a title without a cover. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fold, initialOf, matchesFolded } from '../src/lib/text.ts';

test('fold: case and accents do not count, other scripts stay whole', () => {
  assert.equal(fold('DRAGÓN'), 'dragon');
  assert.equal(fold('Ñandú'), 'nandu');
  assert.equal(fold('Plain 12'), 'plain 12');
  assert.equal(fold('転生したらテストだった件'), '転生したらテストだった件');
  assert.equal(fold('한국어'), '한국어');
  assert.equal(fold('dragón'.normalize('NFD')), 'dragon');
});

test('matchesFolded skips what is missing', () => {
  assert.equal(matchesFolded('dragon', undefined, 'El Dragón'), true);
  assert.equal(matchesFolded('dragon', undefined, ''), false);
  assert.equal(matchesFolded('', undefined), true);
});

test('the initial is a whole character', () => {
  assert.equal(initialOf('🐉 Dragón'), '🐉');
  assert.equal(initialOf('👨‍👩‍👧 Familia'), '👨‍👩‍👧', 'several code points joined');
  assert.equal(initialOf('🇪🇸 Uno'), '🇪🇸');
  assert.equal(initialOf('  ñandú'), 'Ñ');
  assert.equal(initialOf('e\u0301xito'), 'E\u0301');
  assert.equal(initialOf('転生'), '転');
  assert.equal(initialOf('   '), '?');
});
