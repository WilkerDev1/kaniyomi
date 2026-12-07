/**
 * Kaniyomi · Material 3 theme engine.
 *
 * `applyM3Theme(themeId, colorMode, amoledBlack)` writes every `--md-*` role on <html>
 * and remaps the legacy tokens (`--color-panel`, `--color-crab`, …), so screens that still
 * use the old utilities follow the active theme too. `src/index.css` ships the same values
 * for Naranja Kaniyomi · Dark, so the first paint is correct before any JS runs.
 *
 * This module does not persist anything: the preferences store owns the user's choice
 * and calls `applyM3Theme` whenever it changes.
 */
import { useSyncExternalStore } from 'react';
import { M3_THEMES, type M3ColorScheme, type M3ThemeId, type M3ThemePalette } from './m3Palettes';

export { M3_THEMES };
export type { M3ColorScheme, M3ThemeId, M3ThemePalette };

export type M3ColorMode = 'dark' | 'light' | 'system';

export const DEFAULT_M3_THEME: M3ThemeId = 'kaniyomi';
export const DEFAULT_M3_COLOR_MODE: M3ColorMode = 'dark';

/** Ordered list for theme pickers (Naranja Kaniyomi first). */
export const M3_THEME_LIST: M3ThemePalette[] = Object.values(M3_THEMES);

export const M3_COLOR_MODES: Array<{ value: M3ColorMode; label: string }> = [
  { value: 'system', label: 'Del sistema' },
  { value: 'light', label: 'Claro' },
  { value: 'dark', label: 'Oscuro' },
];

/** Aniyomi's empty-screen faces (`EmptyScreen.kt`), used by `M3KaomojiEmpty`. */
export const KAOMOJIS = [
  '(╥﹏╥)',
  '(·Д·。)',
  '(·o·;)',
  '(╬ಠ益ಠ)',
  '(>_<)',
  "(='X'=)",
  '¯\\_(ツ)_/¯',
  'Σ(っ°Д°;)っ',
] as const;

export function isM3ThemeId(value: unknown): value is M3ThemeId {
  return typeof value === 'string' && Object.hasOwn(M3_THEMES, value);
}

/** Aniyomi's `BaseColorScheme.getColorScheme(isAmoled = true)` override. */
const AMOLED_OVERRIDE: Partial<M3ColorScheme> = {
  background: '#000000',
  onBackground: '#FFFFFF',
  surface: '#000000',
  onSurface: '#FFFFFF',
  // Containers cannot be pure black: content scrolls behind the navigation bar, and cards
  // (`surfaceContainerLow`) need a visible edge. Each tier stays lighter than the one before.
  surfaceVariant: '#171514',
  surfaceContainerLowest: '#0C0C0C',
  surfaceContainerLow: '#141211',
  surfaceContainer: '#171514',
  surfaceContainerHigh: '#1F1C1B',
  surfaceContainerHighest: '#292624',
};

/**
 * Where Kaniyomi departs from the upstream palettes, which stay a 1:1 port. Most of these are label
 * colors below 4.5:1 (WCAG AA) on their own container; `tests/theme-contrast.test.mts` checks them.
 */
const DARK_OVERRIDE: Partial<Record<M3ThemeId, Partial<M3ColorScheme>>> = {
  // Upstream repeats `primaryContainer` here, which leaves tonal buttons without a tier of their own.
  kaniyomi: { secondaryContainer: '#5D4037', onSecondaryContainer: '#FFDBCF' },
  // White on this pink is 4.0:1, and a darker pink would be lost on the background.
  midnight: { onPrimary: '#14141B', onSecondary: '#14141B', onSecondaryContainer: '#FFD9E1', inversePrimary: '#F56BA2' },
  lavender: { onPrimary: '#35007D', onSecondary: '#35007D', onPrimaryContainer: '#1F0057', onSecondaryContainer: '#E9DDFF' },
  nord: { onSecondaryContainer: '#ECEFF4', inversePrimary: '#2F6978' },
  teal: { onTertiaryContainer: '#E03E4E', inversePrimary: '#006D6D' },
  monochrome: { tertiary: '#757575' },
};
const LIGHT_OVERRIDE: Partial<Record<M3ThemeId, Partial<M3ColorScheme>>> = {
  // Secondary text a little darker than upstream, so it stays readable on tinted cards.
  kaniyomi: { onSurfaceVariant: '#4A3B36' },
  strawberry: { onSecondaryContainer: '#FFFFFF' },
  midnight: { onSecondaryContainer: '#3E001D', onTertiaryContainer: '#080400' },
  lavender: { onPrimaryContainer: '#FFFFFF', onSecondaryContainer: '#23005C', inversePrimary: '#A882FF' },
  nord: { inversePrimary: '#97B1D2' },
  teal: { onSecondaryContainer: '#00403F' },
  monochrome: { onSecondaryContainer: '#000000', tertiary: '#757575' },
};

/** Resolves the concrete scheme. `amoledBlack` only affects dark. */
export function getM3Scheme(themeId: M3ThemeId, isDark: boolean, amoledBlack = false): M3ColorScheme {
  const palette = M3_THEMES[themeId] ?? M3_THEMES[DEFAULT_M3_THEME];
  if (!isDark) return { ...palette.light, ...LIGHT_OVERRIDE[palette.id] };
  return { ...palette.dark, ...DARK_OVERRIDE[palette.id], ...(amoledBlack && AMOLED_OVERRIDE) };
}

const kebab = (role: string) => role.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** `--md-*` roles + the legacy Kaniyomi tokens derived from them. */
export function m3CssVars(s: M3ColorScheme, isDark: boolean): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [role, value] of Object.entries(s)) vars[`--md-${kebab(role)}`] = value;
  return {
    ...vars,
    '--color-ink': s.background,
    '--color-canvas': s.background,
    '--color-panel': s.surfaceContainerLow,
    '--color-card': s.surfaceContainer,
    '--color-raised': s.surfaceContainerHigh,
    '--color-line': s.outlineVariant,
    '--color-line-strong': s.outline,
    '--color-crab': s.primary,
    '--color-crab-deep': `color-mix(in srgb, ${s.primary} 88%, ${s.onPrimary})`,
    '--color-glow': s.primary,
    '--color-bone': s.onSurface,
    '--color-muted': s.onSurfaceVariant,
    // 90% on light keeps it above 4.5:1 (WCAG AA) on every surface container of every theme.
    '--color-faint': `color-mix(in srgb, ${s.onSurfaceVariant} ${isDark ? 78 : 90}%, ${s.surface})`,
    '--color-danger': s.error,
    // M3 has no success / warning roles: fixed hues with a readable tone per mode.
    '--color-jade': isDark ? '#7FD6A6' : '#1B6B43',
    '--color-amber': isDark ? '#F2BF62' : '#7A5200',
    // Legacy `bg-white/5`-style overlays act as state layers; on light they must darken.
    '--color-white': isDark ? '#FFFFFF' : s.onSurface,
  };
}

/* ───────────────────────── active theme ───────────────────────── */

export interface ActiveM3Theme {
  themeId: M3ThemeId;
  colorMode: M3ColorMode;
  amoledBlack: boolean;
  /** Resolved appearance (`system` already evaluated). */
  isDark: boolean;
}

let active: ActiveM3Theme = {
  themeId: DEFAULT_M3_THEME,
  colorMode: DEFAULT_M3_COLOR_MODE,
  amoledBlack: false,
  isDark: true,
};
const listeners = new Set<() => void>();
const systemDark = typeof window !== 'undefined' ? window.matchMedia?.('(prefers-color-scheme: dark)') : undefined;

systemDark?.addEventListener('change', () => {
  if (active.colorMode === 'system') applyM3Theme(active.themeId, 'system', active.amoledBlack);
});

/**
 * The reader and the player sit on black in every theme, so in light mode their subtree keeps
 * the dark scheme. `.k-media` opts any other over-artwork surface into the same scope.
 */
const MEDIA_SCOPE = '.k-media, .fixed.inset-0.z-50';
const MEDIA_STYLE_ID = 'm3-media-scope';

function syncMediaScope(themeId: M3ThemeId, isDark: boolean): void {
  let el = document.getElementById(MEDIA_STYLE_ID);
  if (isDark) {
    el?.remove();
    return;
  }
  if (!el) {
    el = document.createElement('style');
    el.id = MEDIA_STYLE_ID;
    document.head.append(el);
  }
  const body = Object.entries(m3CssVars(getM3Scheme(themeId, true), true))
    .map(([k, v]) => `${k}:${v}`)
    .join(';');
  el.textContent = `${MEDIA_SCOPE}{${body};color-scheme:dark}`;
}

/** Applies a theme to the whole document. Safe to call repeatedly. */
export function applyM3Theme(
  themeId: M3ThemeId = DEFAULT_M3_THEME,
  colorMode: M3ColorMode = DEFAULT_M3_COLOR_MODE,
  amoledBlack = false,
): ActiveM3Theme {
  const id = isM3ThemeId(themeId) ? themeId : DEFAULT_M3_THEME;
  const isDark = colorMode === 'system' ? (systemDark?.matches ?? true) : colorMode === 'dark';
  const scheme = getM3Scheme(id, isDark, amoledBlack);

  const root = document.documentElement;
  for (const [name, value] of Object.entries(m3CssVars(scheme, isDark))) root.style.setProperty(name, value);
  root.style.colorScheme = isDark ? 'dark' : 'light';
  root.classList.toggle('dark', isDark);
  root.dataset.m3Theme = id;
  root.dataset.m3Mode = isDark ? 'dark' : 'light';
  syncMediaScope(id, isDark);

  // Android tints the status bar area / task switcher from this.
  let meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.append(meta);
  }
  meta.content = scheme.surface;

  active = { themeId: id, colorMode, amoledBlack, isDark };
  listeners.forEach((l) => l());
  return active;
}

export function getActiveM3Theme(): ActiveM3Theme {
  return active;
}

export function subscribeM3Theme(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** React view of the applied theme (re-renders on change, including system switches). */
export function useM3Theme(): ActiveM3Theme {
  return useSyncExternalStore(subscribeM3Theme, getActiveM3Theme, getActiveM3Theme);
}
