import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatDate, normalizeTs } from '../src/lib/format.ts';
import { formatPreferredDate } from '../src/lib/preferences.ts';

const DAYS = ['1963-01-01', '1970-06-01', '1988-01-05', '1995-10-04', '1999-12-31', '2000-02-29', '2001-09-08', '2001-09-10', '2026-12-07', '2100-01-01'];

test('seconds and milliseconds give the same date', () => {
  for (const day of DAYS) {
    const ms = Date.parse(`${day}T12:00:00Z`);
    assert.equal(normalizeTs(ms), ms, `${day} in ms`);
    assert.equal(normalizeTs(ms / 1000), ms, `${day} in seconds`);
  }
});

test('both formatters show the right year', () => {
  for (const day of DAYS) {
    const ms = Date.parse(`${day}T12:00:00Z`);
    for (const ts of [ms, ms / 1000]) {
      assert.match(formatDate(ts), new RegExp(`\\b${day.slice(0, 4)}$`));
      assert.equal(formatPreferredDate(ts, { dateFormat: 'yyyy-MM-dd', relativeTimestamps: false }), day);
    }
  }
});

test('no date stays empty', () => {
  assert.equal(formatDate(0), '');
  assert.equal(formatDate(undefined), '');
  assert.equal(formatPreferredDate(0), '');
});
