/** WCAG AA (4.5:1) for the text / background role pairs of every theme, in dark, pure black and light. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { M3_THEME_LIST, getM3Scheme, type M3ColorScheme } from '../src/theme/m3Themes.ts';

type Role = keyof M3ColorScheme;

const MIN = 4.5;
const SURFACES: Role[] = [
  'background',
  'surface',
  'surfaceVariant',
  'surfaceContainerLowest',
  'surfaceContainerLow',
  'surfaceContainer',
  'surfaceContainerHigh',
  'surfaceContainerHighest',
];
const PAIRS: Array<[text: Role, background: Role]> = [
  ['onPrimary', 'primary'],
  ['onPrimaryContainer', 'primaryContainer'],
  ['onSecondary', 'secondary'],
  ['onSecondaryContainer', 'secondaryContainer'],
  ['onTertiary', 'tertiary'],
  ['onTertiaryContainer', 'tertiaryContainer'],
  ['onError', 'error'],
  ['onErrorContainer', 'errorContainer'],
  ['inverseOnSurface', 'inverseSurface'],
  ['inversePrimary', 'inverseSurface'],
  ['onBackground', 'background'],
  ...SURFACES.flatMap((s): Array<[Role, Role]> => [
    ['onSurface', s],
    ['onSurfaceVariant', s],
  ]),
];
const MODES = [
  { name: 'dark', dark: true, amoled: false },
  { name: 'pure black', dark: true, amoled: true },
  { name: 'light', dark: false, amoled: false },
];

function luminance(hex: string): number {
  assert.match(hex, /^#[0-9a-f]{6}$/i);
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

for (const theme of M3_THEME_LIST) {
  test(`${theme.id}: text roles reach ${MIN}:1`, () => {
    const low = MODES.flatMap(({ name, dark, amoled }) => {
      const scheme = getM3Scheme(theme.id, dark, amoled);
      return PAIRS.filter(([text, bg]) => contrast(scheme[text], scheme[bg]) < MIN).map(
        ([text, bg]) => `${name}: ${text} ${scheme[text]} on ${bg} ${scheme[bg]} = ${contrast(scheme[text], scheme[bg]).toFixed(2)}`,
      );
    });
    assert.deepEqual(low, []);
  });
}

test('src/index.css paints Naranja Kaniyomi dark before any script runs', () => {
  const css = readFileSync(new URL('../src/index.css', import.meta.url), 'utf8');
  for (const [role, value] of Object.entries(getM3Scheme('kaniyomi', true))) {
    const name = `--md-${role.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
    assert.equal(css.match(new RegExp(`^  ${name}: (#[0-9a-f]{6});`, 'im'))?.[1].toUpperCase(), value.toUpperCase(), name);
  }
});
