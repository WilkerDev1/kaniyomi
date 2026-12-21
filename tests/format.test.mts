import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dayBucket, formatDate, formatRelative, normalizeTs } from '../src/lib/format.ts';
import { DEFAULT_PREFERENCES, formatPreferredDate, setPreferences } from '../src/lib/preferences.ts';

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

test('every screen follows «Formato de fecha»', () => {
  const day = (iso: string) => Date.parse(`${iso}T12:00:00`);
  try {
    setPreferences({ dateFormat: 'yyyy-MM-dd', relativeTimestamps: true });
    assert.equal(formatDate(day('2020-02-29')), '2020-02-29');
    assert.equal(formatRelative(day('2020-02-29')), '2020-02-29');
    assert.equal(dayBucket(day('2020-02-29')), '2020-02-29');
    assert.equal(dayBucket(Date.now()), 'Hoy');
    setPreferences({ dateFormat: 'dd/MM/yy' });
    assert.equal(formatDate(day('2020-02-29')), '29/02/20');
  } finally {
    setPreferences({ dateFormat: DEFAULT_PREFERENCES.dateFormat, relativeTimestamps: DEFAULT_PREFERENCES.relativeTimestamps });
  }
});

test('the reader starts with one page, whole and from right to left, as the core does', () => {
  const { readerMode, readerDirection, readerScale } = DEFAULT_PREFERENCES;
  assert.deepEqual([readerMode, readerDirection, readerScale], ['single', 'rtl', 'smart']);
  const core = readFileSync(new URL('../src-tauri/src/models.rs', import.meta.url), 'utf8');
  assert.ok(core.includes(`reader_mode: "${readerMode}".into()`) && core.includes(`reader_direction: "${readerDirection}".into()`));
});
