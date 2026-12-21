/** Which keys count as moving with the keyboard, and so show the focus ring. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isNavigationKey } from '../src/lib/inputModality.ts';

const press = (key: string, mod: Partial<Record<'ctrlKey' | 'metaKey' | 'altKey', boolean>> = {}) => ({ key, ctrlKey: false, metaKey: false, altKey: false, ...mod });

test('keys that move the focus or act on it', () => {
  for (const key of ['Tab', 'ArrowDown', 'Enter', ' ', 'Escape', 'Home']) assert.equal(isNavigationKey(press(key), false), true, key);
});

test('typing, shortcuts, the on-screen keyboard and the Back button are not', () => {
  for (const key of ['a', 'ArrowLeft', 'Enter']) assert.equal(isNavigationKey(press(key), true), false, `${key} in a field`);
  assert.equal(isNavigationKey(press('Tab'), true), true, 'Tab leaves the field');
  for (const key of ['Shift', 'Unidentified', 'Process', 'GoBack']) assert.equal(isNavigationKey(press(key), false), false, key);
  assert.equal(isNavigationKey(press('c', { ctrlKey: true }), false), false);
});
