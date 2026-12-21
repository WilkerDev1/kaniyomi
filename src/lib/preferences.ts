/**
 * Kaniyomi · preferencias locales (Aniyomi / Mihon-style).
 *
 * ES: Todas las preferencias de Ajustes viven aquí: tipadas, validadas, guardadas en
 *     localStorage y reactivas (`usePreferences()` / `usePreference()` / `subscribePreferences()`).
 *     Los campos que también pertenecen al backend (`AppSettings`: `readerMode`,
 *     `readerDirection`, `playerAutoNext`) se guardan en ambos sitios desde Ajustes y se
 *     reflejan al arrancar; el backend manda.
 * EN: Small external store (`useSyncExternalStore`), synced across windows. Older keys still read
 *     by the reader / player (`readerFit`, `playerSkipSeconds`…) are kept as aliases: writing
 *     either side updates the other (see `linkAliases`).
 */
import { useCallback, useSyncExternalStore } from 'react';
import type { AppSettings, NativePlayRequest } from '@shared/types';
import { normalizeTs, setDateFormatter } from './format';
import type { ReaderBuffer } from './pageQueue';
import { writeStored } from './storage';

/* ───────────────────────── types ───────────────────────── */

export type ThemeMode = 'dark' | 'light' | 'system';
export type ThemePalette =
  | 'kaniyomi'
  | 'tachiyomi'
  | 'strawberry'
  | 'midnight'
  | 'greenapple'
  | 'lavender'
  | 'nord'
  | 'teal'
  | 'monochrome';
export type DateFormat = 'relative' | 'dd/MM/yy' | 'MM/dd/yy' | 'yyyy-MM-dd';
export type LibraryDisplayMode = 'compact' | 'comfortable' | 'list';
export type GlobalUpdateFrequency = 'manual' | '12h' | '24h' | '48h' | 'weekly';
export type ChapterSwipeAction = 'bookmark' | 'read' | 'download' | 'none';
export type ReaderModePref = AppSettings['readerMode'];
export type ReaderDirectionPref = AppSettings['readerDirection'];
export type ReaderBackground = 'black' | 'gray' | 'white' | 'auto';
export type ReaderScale = 'fit-width' | 'fit-height' | 'original' | 'smart';
export type TapZones = 'default' | 'l-shaped' | 'kindle' | 'edge' | 'disabled';
export type PlayerBackend = 'auto' | 'native' | 'webview';
export type PlayerOrientation = 'landscape' | 'sensor' | 'portrait';
export type DecoderHwdec = 'auto-safe' | 'auto' | 'no';
export type DecoderPixelFormat = 'auto' | 'yuv420p' | 'rgb888';
export type DecoderDebanding = 'none' | 'cpu' | 'gpu';
export type AudioChannels = 'auto' | 'stereo' | 'mono' | '5.1';
export type AutoBackupFrequency = 'off' | '6h' | '12h' | '24h' | '48h' | 'weekly';
export type DohProvider = 'none' | 'cloudflare' | 'google' | 'adguard';

export interface CustomButton {
  id: string;
  name: string;
  luaCode: string;
  enabled: boolean;
}
export interface MpvScript {
  id: string;
  name: string;
  content: string;
  enabled: boolean;
}

/* Older names, still imported by the reader, the player and the poster grid. */
export type GridDensity = 'compact' | 'normal' | 'wide';
export type LibraryCategory = string;
export type LibrarySort = 'recent' | 'added' | 'title';
export type ReaderFit = 'width' | 'height' | 'original';
export type PlayerQuality = 'auto' | '1080p' | '720p' | '480p';
export type PlayerAudio = 'sub' | 'dub';
/** `'off'` or the first preferred language code. */
export type SubtitleLang = string;
export type SubtitleSize = 'small' | 'normal' | 'large';
/** Minutes between automatic source checks. 0 = only when the user asks. */
export type HealthProbeMinutes = 0 | 30 | 60 | 180;

export interface Preferences {
  /* Apariencia */
  themeMode: ThemeMode;
  themePalette: ThemePalette;
  amoledBlack: boolean;
  dateFormat: DateFormat;
  relativeTimestamps: boolean;
  showCoverBadges: boolean;
  reducedMotion: boolean;

  /* Biblioteca */
  /** 0 = automático (según el ancho disponible). */
  gridColumnsMobile: number;
  /** 0 = automático (según el ancho disponible). */
  gridColumnsDesktop: number;
  displayMode: LibraryDisplayMode;
  showUnreadBadge: boolean;
  showDownloadBadge: boolean;
  showCategoryTabs: boolean;
  showItemCount: boolean;
  globalUpdateFrequency: GlobalUpdateFrequency;
  chapterSwipeRight: ChapterSwipeAction;
  chapterSwipeLeft: ChapterSwipeAction;
  defaultCategory: LibraryCategory;
  libraryStartMode: 'all' | 'manga' | 'anime';
  librarySort: LibrarySort;

  /* Lector */
  /** Mirrors `AppSettings.readerMode`. */
  readerMode: ReaderModePref;
  /** Mirrors `AppSettings.readerDirection`. */
  readerDirection: ReaderDirectionPref;
  /** Token, not a colour: paint it with `resolveReaderBackground()`. */
  readerBackground: ReaderBackground;
  readerScale: ReaderScale;
  keepScreenOn: boolean;
  fullscreenReader: boolean;
  showPageNumber: boolean;
  tapZones: TapZones;
  volumeKeysNav: boolean;
  readerPreload: 2 | 4 | 6 | 8;
  /** The most that is stored beyond `readerPreload`, as the user reads. */
  readerBuffer: ReaderBuffer;
  /** In a long strip, the next chapter follows without stopping. */
  readerContinuous: boolean;
  readerHideHudOnOpen: boolean;

  /* Reproductor · interno */
  playerBackend: PlayerBackend;
  /** Mirrors `AppSettings.playerAutoNext`. */
  playerAutoNext: boolean;
  playerDefaultSpeed: number;
  playerSkipIntroSec: number;
  playerMarkWatchedPercent: number;
  playerOrientation: PlayerOrientation;
  playerRememberBrightness: boolean;
  playerQuality: PlayerQuality;
  playerAudio: PlayerAudio;
  /* Reproductor · gestos */
  gestureHorizontalSeek: boolean;
  gestureBrightness: boolean;
  gestureVolume: boolean;
  /** 0 = desactivado. */
  gestureDoubleTapSec: number;
  gestureMediaControls: boolean;
  /* Reproductor · decodificador */
  decoderHwdec: DecoderHwdec;
  decoderPixelFormat: DecoderPixelFormat;
  decoderDebanding: DecoderDebanding;
  /* Reproductor · subtítulos */
  subtitlePreferredLangs: string;
  subtitleWhitelist: string;
  subtitleBlacklist: string;
  /** mpv units (`sub-font-size`, 55 by default, relative to a 720p-high window). */
  subtitleFontSize: number;
  subtitleBold: boolean;
  /* Reproductor · audio */
  audioPreferredLangs: string;
  audioPitchCorrection: boolean;
  audioChannels: AudioChannels;
  /* Reproductor · botones, scripts y avanzado */
  customButtons: CustomButton[];
  mpvScripts: MpvScript[];
  mpvConf: string;
  inputConf: string;

  /* Descargas */
  downloadAutoNew: boolean;
  downloadAheadCount: number;
  deleteAfterRead: boolean;
  downloadWifiOnly: boolean;
  saveAsCbz: boolean;

  /* Explorar */
  showNsfw: boolean;
  checkExtensionUpdates: boolean;
  globalSearchConcurrent: number;
  /** Replaces `pingInterval` (seconds): a new name, so values saved by older versions are dropped. */
  healthProbeMinutes: HealthProbeMinutes;

  /* Datos y almacenamiento */
  autoBackupFrequency: AutoBackupFrequency;
  lastBackupAt: number | null;
  clearCacheOnLaunch: boolean;

  /* Seguridad y privacidad */
  appLockEnabled: boolean;
  /** Salted hash, never the PIN itself: use `setAppLockPin()` / `verifyAppLockPin()`. */
  appLockPin: string;
  secureScreen: boolean;
  incognitoMode: boolean;

  /* Avanzado */
  customUserAgent: string;
  dohProvider: DohProvider;
  autoCheckUpdates: boolean;

  /* Aliases of the fields above (kept in step by `linkAliases`). */
  /** @deprecated alias of `gridColumnsDesktop` */
  gridDensity: GridDensity;
  /** @deprecated alias of `showUnreadBadge` */
  showUnreadCount: boolean;
  /** @deprecated alias of `readerScale` */
  readerFit: ReaderFit;
  /** @deprecated alias of `playerSkipIntroSec` */
  playerSkipSeconds: number;
  /** `'off'` = subtítulos apagados al abrir; otherwise the first of `subtitlePreferredLangs`. */
  playerSubtitleLang: SubtitleLang;
  /** @deprecated alias of `subtitleFontSize` */
  playerSubtitleSize: SubtitleSize;
  /** @deprecated alias of `!showNsfw` */
  hideNsfwSources: boolean;
}

export const DEFAULT_MPV_CONF = '';
export const DEFAULT_INPUT_CONF = '';

export const DEFAULT_PREFERENCES: Preferences = {
  themeMode: 'dark',
  themePalette: 'kaniyomi',
  amoledBlack: false,
  dateFormat: 'relative',
  relativeTimestamps: true,
  showCoverBadges: true,
  reducedMotion: false,

  gridColumnsMobile: 0,
  gridColumnsDesktop: 0,
  displayMode: 'compact',
  showUnreadBadge: true,
  showDownloadBadge: true,
  showCategoryTabs: true,
  showItemCount: false,
  globalUpdateFrequency: 'manual',
  chapterSwipeRight: 'read',
  chapterSwipeLeft: 'bookmark',
  defaultCategory: 'Por defecto',
  libraryStartMode: 'all',
  librarySort: 'recent',

  readerMode: 'single',
  readerDirection: 'rtl',
  readerBackground: 'black',
  readerScale: 'smart',
  keepScreenOn: true,
  fullscreenReader: true,
  showPageNumber: true,
  tapZones: 'default',
  volumeKeysNav: false,
  readerPreload: 4,
  readerBuffer: 'chapter',
  readerContinuous: true,
  readerHideHudOnOpen: false,

  playerBackend: 'auto',
  playerAutoNext: true,
  playerDefaultSpeed: 1,
  playerSkipIntroSec: 85,
  playerMarkWatchedPercent: 85,
  playerOrientation: 'landscape',
  playerRememberBrightness: false,
  playerQuality: 'auto',
  playerAudio: 'sub',
  gestureHorizontalSeek: true,
  gestureBrightness: true,
  gestureVolume: true,
  gestureDoubleTapSec: 10,
  gestureMediaControls: true,
  decoderHwdec: 'auto-safe',
  decoderPixelFormat: 'auto',
  decoderDebanding: 'none',
  subtitlePreferredLangs: 'es,spa,en,eng',
  subtitleWhitelist: '',
  subtitleBlacklist: '',
  subtitleFontSize: 55,
  subtitleBold: false,
  audioPreferredLangs: 'ja,jpn,es,spa,en,eng',
  audioPitchCorrection: true,
  audioChannels: 'auto',
  customButtons: [],
  mpvScripts: [],
  mpvConf: DEFAULT_MPV_CONF,
  inputConf: DEFAULT_INPUT_CONF,

  downloadAutoNew: false,
  downloadAheadCount: 0,
  deleteAfterRead: false,
  downloadWifiOnly: true,
  saveAsCbz: true,

  showNsfw: false,
  checkExtensionUpdates: true,
  globalSearchConcurrent: 5,
  healthProbeMinutes: 0,

  autoBackupFrequency: '12h',
  lastBackupAt: null,
  clearCacheOnLaunch: false,

  appLockEnabled: false,
  appLockPin: '',
  secureScreen: false,
  incognitoMode: false,

  customUserAgent: '',
  dohProvider: 'none',
  autoCheckUpdates: true,

  gridDensity: 'normal',
  showUnreadCount: true,
  readerFit: 'width',
  playerSkipSeconds: 85,
  playerSubtitleLang: 'es',
  playerSubtitleSize: 'normal',
  hideNsfwSources: true,
};

/* ───────────────────────── option tables ───────────────────────── */

/** `color` is what Aniyomi paints; `auto` follows the app theme (see `resolveReaderBackground`). */
export const READER_BACKGROUNDS: Array<{ value: ReaderBackground; label: string; color: string }> = [
  { value: 'black', label: 'Negro', color: '#000000' },
  { value: 'gray', label: 'Gris', color: '#202125' },
  { value: 'white', label: 'Blanco', color: '#ffffff' },
  { value: 'auto', label: 'Automático', color: 'linear-gradient(135deg, #202125 50%, #ffffff 50%)' },
];

export const READER_BUFFERS: Array<{ value: ReaderBuffer; label: string }> = [
  { value: 'chapter', label: 'Capítulo completo' },
  { value: 'half', label: 'Medio capítulo' },
  { value: 'near', label: 'Solo las precargadas' },
];

export const PLAYER_SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;

/** Minimum poster width (px) per density → used by `PosterGrid`. */
export const GRID_MIN_WIDTH: Record<GridDensity, number> = { compact: 124, normal: 152, wide: 192 };

const HOUR = 3_600_000;
/** Interval in ms of `autoBackupFrequency` / `globalUpdateFrequency`; 0 = never / manual. */
export const FREQUENCY_MS: Record<AutoBackupFrequency | GlobalUpdateFrequency, number> = {
  off: 0,
  manual: 0,
  '6h': 6 * HOUR,
  '12h': 12 * HOUR,
  '24h': 24 * HOUR,
  '48h': 48 * HOUR,
  weekly: 7 * 24 * HOUR,
};

const ENUMS: { [K in keyof Preferences]?: ReadonlyArray<Preferences[K]> } = {
  themeMode: ['dark', 'light', 'system'],
  themePalette: ['kaniyomi', 'tachiyomi', 'strawberry', 'midnight', 'greenapple', 'lavender', 'nord', 'teal', 'monochrome'],
  dateFormat: ['relative', 'dd/MM/yy', 'MM/dd/yy', 'yyyy-MM-dd'],
  displayMode: ['compact', 'comfortable', 'list'],
  globalUpdateFrequency: ['manual', '12h', '24h', '48h', 'weekly'],
  chapterSwipeRight: ['bookmark', 'read', 'download', 'none'],
  chapterSwipeLeft: ['bookmark', 'read', 'download', 'none'],
  libraryStartMode: ['all', 'manga', 'anime'],
  librarySort: ['recent', 'added', 'title'],
  readerMode: ['vertical', 'single', 'double'],
  readerDirection: ['rtl', 'ltr'],
  readerBackground: ['black', 'gray', 'white', 'auto'],
  readerScale: ['fit-width', 'fit-height', 'original', 'smart'],
  tapZones: ['default', 'l-shaped', 'kindle', 'edge', 'disabled'],
  readerPreload: [2, 4, 6, 8],
  readerBuffer: ['chapter', 'half', 'near'],
  playerBackend: ['auto', 'native', 'webview'],
  playerOrientation: ['landscape', 'sensor', 'portrait'],
  playerQuality: ['auto', '1080p', '720p', '480p'],
  playerAudio: ['sub', 'dub'],
  decoderHwdec: ['auto-safe', 'auto', 'no'],
  decoderPixelFormat: ['auto', 'yuv420p', 'rgb888'],
  decoderDebanding: ['none', 'cpu', 'gpu'],
  audioChannels: ['auto', 'stereo', 'mono', '5.1'],
  healthProbeMinutes: [0, 30, 60, 180],
  autoBackupFrequency: ['off', '6h', '12h', '24h', '48h', 'weekly'],
  dohProvider: ['none', 'cloudflare', 'google', 'adguard'],
  gridDensity: ['compact', 'normal', 'wide'],
  readerFit: ['width', 'height', 'original'],
  playerSubtitleSize: ['small', 'normal', 'large'],
};

/** Numeric fields: [min, max, integer]. */
const RANGES: { [K in keyof Preferences]?: readonly [number, number, boolean] } = {
  gridColumnsMobile: [0, 6, true],
  gridColumnsDesktop: [0, 12, true],
  playerDefaultSpeed: [0.25, 3, false],
  playerSkipIntroSec: [10, 240, true],
  playerSkipSeconds: [10, 240, true],
  playerMarkWatchedPercent: [50, 100, true],
  gestureDoubleTapSec: [0, 60, true],
  subtitleFontSize: [20, 100, true],
  downloadAheadCount: [0, 10, true],
  globalSearchConcurrent: [1, 15, true],
};

/* ───────────────────────── backend-owned settings ───────────────────────── */

/** `AppSettings` keys owned by the desktop backend (persisted through `updateSettings`). */
export const BACKEND_SETTING_KEYS = [
  'preferredLangs',
  'readerMode',
  'readerDirection',
  'playerAutoNext',
  'suwayomiEnabled',
  'suwayomiUrl',
  'animeBridgeEnabled',
  'animeBridgeUrl',
  'userExtensionsDir',
  'proxyPort',
] as const satisfies ReadonlyArray<keyof AppSettings>;

export function pickBackendSettings(input: unknown): Partial<AppSettings> {
  if (!input || typeof input !== 'object') return {};
  const src = input as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of BACKEND_SETTING_KEYS) if (k in src && src[k] !== undefined) out[k] = src[k];
  return out as Partial<AppSettings>;
}

/** Copies the fields shared with the backend into the local store (the backend wins). */
export function mirrorBackendSettings(s: Pick<AppSettings, 'readerMode' | 'readerDirection' | 'playerAutoNext'>): void {
  const { readerMode, readerDirection, playerAutoNext } = s;
  if (current.readerMode === readerMode && current.readerDirection === readerDirection && current.playerAutoNext === playerAutoNext) return;
  setPreferences({ readerMode, readerDirection, playerAutoNext });
}

/* ───────────────────────── validation & aliases ───────────────────────── */

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** Keeps the same array reference when it is already valid, so selectors stay stable. */
function cleanList<T extends { id: string }>(v: unknown, body: 'luaCode' | 'content'): T[] | null {
  if (!Array.isArray(v)) return null;
  const ok = (e: unknown) =>
    isRecord(e) && typeof e.id === 'string' && typeof e.name === 'string' && typeof e[body] === 'string' && typeof e.enabled === 'boolean';
  return (v.every(ok) ? v : v.filter(ok)) as T[];
}

/** Keeps only known keys holding a valid value; everything else falls back to the default. */
function sanitize(input: unknown): Preferences {
  const out: Record<string, unknown> = { ...DEFAULT_PREFERENCES };
  if (!isRecord(input)) return out as unknown as Preferences;
  for (const key of Object.keys(DEFAULT_PREFERENCES) as Array<keyof Preferences>) {
    const v = input[key];
    if (v === undefined) continue;
    if (key === 'lastBackupAt') {
      out[key] = typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
    } else if (key === 'customButtons') {
      out[key] = cleanList<CustomButton>(v, 'luaCode') ?? out[key];
    } else if (key === 'mpvScripts') {
      out[key] = cleanList<MpvScript>(v, 'content') ?? out[key];
    } else if (ENUMS[key]) {
      if ((ENUMS[key] as readonly unknown[]).includes(v)) out[key] = v;
    } else if (RANGES[key]) {
      const [min, max, int] = RANGES[key]!;
      if (typeof v === 'number' && Number.isFinite(v)) out[key] = Math.max(min, Math.min(max, int ? Math.round(v) : v));
    } else if (typeof v === typeof DEFAULT_PREFERENCES[key]) {
      out[key] = v;
    }
  }
  return out as unknown as Preferences;
}

const LEGACY_BACKGROUNDS: Record<string, ReaderBackground> = {
  '#000000': 'black',
  '#0f0d0c': 'black',
  '#1e1e1e': 'gray',
  '#f5efe9': 'white',
};

export function splitCodes(list: string): string[] {
  return list
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function smartFit(): ReaderFit {
  return typeof window !== 'undefined' && window.innerWidth > window.innerHeight ? 'height' : 'width';
}

/**
 * Completes a patch so each field and its older alias always agree. When both are present the
 * current field wins; when only the alias is (the reader's fit button, a v0.2 backup or
 * localStorage blob) the current field is derived from it.
 */
function linkAliases(patch: Record<string, unknown>, base: Preferences): Record<string, unknown> {
  const p: Record<string, unknown> = { ...patch };
  const has = (k: keyof Preferences) => p[k] !== undefined;

  if (typeof p.readerBackground === 'string') p.readerBackground = LEGACY_BACKGROUNDS[p.readerBackground.toLowerCase()] ?? p.readerBackground;

  if (has('readerScale')) {
    p.readerFit = p.readerScale === 'fit-height' ? 'height' : p.readerScale === 'original' ? 'original' : p.readerScale === 'smart' ? smartFit() : 'width';
  } else if (has('readerFit')) {
    p.readerScale = p.readerFit === 'original' ? 'original' : `fit-${String(p.readerFit)}`;
  }

  if (has('playerSkipIntroSec')) p.playerSkipSeconds = p.playerSkipIntroSec;
  else if (has('playerSkipSeconds')) p.playerSkipIntroSec = p.playerSkipSeconds;

  if (has('showUnreadBadge')) p.showUnreadCount = p.showUnreadBadge;
  else if (has('showUnreadCount')) p.showUnreadBadge = p.showUnreadCount;

  if (has('showNsfw')) p.hideNsfwSources = !p.showNsfw;
  else if (has('hideNsfwSources')) p.showNsfw = !p.hideNsfwSources;

  if (has('gridColumnsDesktop')) {
    const n = Number(p.gridColumnsDesktop);
    p.gridDensity = !n ? 'normal' : n >= 8 ? 'compact' : n <= 4 ? 'wide' : 'normal';
  } else if (has('gridDensity')) {
    p.gridColumnsDesktop = p.gridDensity === 'compact' ? 8 : p.gridDensity === 'wide' ? 4 : 0;
  }

  if (has('subtitleFontSize')) {
    const n = Number(p.subtitleFontSize);
    p.playerSubtitleSize = n < 46 ? 'small' : n > 66 ? 'large' : 'normal';
  } else if (has('playerSubtitleSize')) {
    p.subtitleFontSize = p.playerSubtitleSize === 'small' ? 40 : p.playerSubtitleSize === 'large' ? 75 : 55;
  }

  // The language follows the list, unless subtitles are switched off.
  if (has('subtitlePreferredLangs')) {
    const off = (p.playerSubtitleLang ?? base.playerSubtitleLang) === 'off';
    if (!off) p.playerSubtitleLang = splitCodes(String(p.subtitlePreferredLangs))[0] ?? 'es';
  } else if (has('playerSubtitleLang') && p.playerSubtitleLang !== 'off') {
    const first = String(p.playerSubtitleLang).toLowerCase();
    const codes = splitCodes(base.subtitlePreferredLangs);
    if (first && codes[0] !== first) {
      const group = [first, ...(first === 'es' ? ['spa'] : first === 'en' ? ['eng'] : [])];
      p.subtitlePreferredLangs = [...group, ...codes.filter((c) => !group.includes(c))].join(',');
    }
  }
  return p;
}

/* ───────────────────────── store ───────────────────────── */

const STORAGE_KEY = 'kaniyomi:prefs.v1';

function load(): Preferences {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : null;
    if (!isRecord(parsed)) return sanitize(null);
    // The defaults until 0.5.0, before the ones of now come from the core. One page at a time, only `smart` shows it whole on a wide screen.
    if (parsed.readerMode === 'vertical' && parsed.readerDirection === 'ltr' && parsed.readerScale === 'fit-width') parsed.readerScale = 'smart';
    return sanitize(linkAliases(parsed, DEFAULT_PREFERENCES));
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

let current: Preferences = load();
const listeners = new Set<() => void>();

function emit(): void {
  listeners.forEach((l) => l());
}

function persist(): void {
  writeStored(STORAGE_KEY, current); // when it fails, they last until the app closes
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== STORAGE_KEY) return;
    current = load();
    emit();
  });
}

function commit(next: Preferences): Preferences {
  current = next;
  persist();
  emit();
  return current;
}

export function getPreferences(): Preferences {
  return current;
}

export function setPreferences(patch: Partial<Preferences>): Preferences {
  return commit(sanitize({ ...current, ...linkAliases(patch as Record<string, unknown>, current) }));
}

/** Tied to this device: neither «Restablecer» nor a restored backup may change them. */
const DEVICE_KEYS = ['appLockEnabled', 'appLockPin', 'lastBackupAt'] as const satisfies ReadonlyArray<keyof Preferences>;
/** What a copy may carry: never the lock of the app. */
export function exportPreferences(): Partial<Preferences> {
  const out: Partial<Preferences> = { ...current };
  for (const k of DEVICE_KEYS) delete out[k];
  return out;
}
/** Text the user wrote: «Restablecer» keeps it. */
const AUTHORED_KEYS = ['customButtons', 'mpvScripts', 'mpvConf', 'inputConf'] as const satisfies ReadonlyArray<keyof Preferences>;

/** Back to defaults, keeping the app lock, the last backup date and the user's mpv files. */
export function resetPreferences(): Preferences {
  const keep: Record<string, unknown> = {};
  for (const k of [...DEVICE_KEYS, ...AUTHORED_KEYS]) keep[k] = current[k];
  return commit(sanitize({ ...DEFAULT_PREFERENCES, ...keep }));
}

/** Restores preferences from a backup blob (unknown keys are ignored). */
export function importPreferences(input: unknown): Preferences {
  const patch: Record<string, unknown> = isRecord(input) ? { ...input } : {};
  for (const k of DEVICE_KEYS) delete patch[k];
  return commit(sanitize({ ...current, ...linkAliases(patch, current) }));
}

export function subscribePreferences(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** React hook: `[prefs, setPrefs]` — setter merges a partial patch. */
export function usePreferences(): [Preferences, (patch: Partial<Preferences>) => void] {
  const prefs = useSyncExternalStore(subscribePreferences, getPreferences, getPreferences);
  const set = useCallback((patch: Partial<Preferences>) => {
    setPreferences(patch);
  }, []);
  return [prefs, set];
}

/** Single-key selector (re-renders only when that key changes). */
export function usePreference<K extends keyof Preferences>(key: K): Preferences[K] {
  return useSyncExternalStore(
    subscribePreferences,
    () => current[key],
    () => current[key],
  );
}

/* ───────────────────────── derived values ───────────────────────── */

/** True when the app is currently painted dark (honours `themeMode: 'system'`). */
export function isDarkTheme(p: Pick<Preferences, 'themeMode'> = current): boolean {
  if (p.themeMode !== 'system') return p.themeMode === 'dark';
  return typeof window === 'undefined' || !window.matchMedia || window.matchMedia('(prefers-color-scheme: dark)').matches;
}

/** CSS colour of the reader background. `auto` = gris en tema oscuro, blanco en claro (Aniyomi). */
export function resolveReaderBackground(value: ReaderBackground = current.readerBackground): string {
  if (value === 'auto') return isDarkTheme() ? '#202125' : '#ffffff';
  return READER_BACKGROUNDS.find((b) => b.value === value)?.color ?? '#000000';
}

/** Added to «añadido a tu biblioteca» when the title comes from a +18 source and `showNsfw` is off. */
export const HIDDEN_NSFW_HINT = '. No se verá ahí mientras ocultes el contenido +18.';

const pad = (n: number) => String(n).padStart(2, '0');

/** Formats a date with «Formato de fecha» and «Marcas de tiempo relativas». Accepts s or ms. */
export function formatPreferredDate(ts: number, p: Pick<Preferences, 'dateFormat' | 'relativeTimestamps'> = current, now = Date.now()): string {
  if (!ts) return '';
  const d = new Date(normalizeTs(ts));
  if (p.relativeTimestamps) {
    const day = (x: Date) => Date.UTC(x.getFullYear(), x.getMonth(), x.getDate()) / 86_400_000;
    const delta = day(new Date(now)) - day(d);
    if (delta === 0) return 'Hoy';
    if (delta === 1) return 'Ayer';
    if (delta > 1 && delta < 7) return `Hace ${delta} días`;
  }
  const yy = pad(d.getFullYear() % 100);
  const [MM, dd] = [pad(d.getMonth() + 1), pad(d.getDate())];
  switch (p.dateFormat) {
    case 'dd/MM/yy':
      return `${dd}/${MM}/${yy}`;
    case 'MM/dd/yy':
      return `${MM}/${dd}/${yy}`;
    case 'yyyy-MM-dd':
      return `${d.getFullYear()}-${MM}-${dd}`;
    default:
      return d.toLocaleDateString('es', { day: 'numeric', month: 'short', year: 'numeric' });
  }
}

setDateFormatter((ts) => formatPreferredDate(ts, { dateFormat: current.dateFormat, relativeTimestamps: false }));

/** Index of the subtitle track to enable, or -1 for none (idiomas, lista blanca y lista negra). */
export function pickSubtitleTrack(tracks: ReadonlyArray<{ lang: string; label: string }>, p: Preferences = current): number {
  if (p.playerSubtitleLang === 'off') return -1;
  const black = splitCodes(p.subtitleBlacklist);
  const white = splitCodes(p.subtitleWhitelist);
  const pool = tracks
    .map((t, i) => ({ i, lang: t.lang.toLowerCase(), label: t.label.toLowerCase() }))
    .filter((t) => !black.some((w) => t.label.includes(w)));
  const listed = pool.find((t) => white.some((w) => t.label.includes(w)));
  if (listed) return listed.i;
  for (const code of splitCodes(p.subtitlePreferredLangs)) {
    const hit = pool.find((t) => t.lang === code || t.lang.startsWith(`${code}-`) || t.lang.startsWith(`${code}_`));
    if (hit) return hit.i;
  }
  return pool[0]?.i ?? -1;
}

/**
 * Player preferences expressed as `playNativeVideo()` input. Decoder, subtitle and audio options
 * become `mpv.conf` lines placed *before* the user's own file, so the user's lines win.
 */
export function nativePlayerOptions(
  p: Preferences = current,
): Pick<NativePlayRequest, 'mpvConf' | 'inputConf' | 'hwdec' | 'preferredAudioLang' | 'preferredSubtitleLang' | 'playbackSpeed'> {
  const conf: string[] = [
    `sub-font-size=${p.subtitleFontSize}`,
    `sub-bold=${p.subtitleBold ? 'yes' : 'no'}`,
    `audio-pitch-correction=${p.audioPitchCorrection ? 'yes' : 'no'}`,
    `audio-channels=${p.audioChannels === 'auto' ? 'auto-safe' : p.audioChannels}`,
  ];
  if (p.playerSubtitleLang === 'off') conf.push('sid=no');
  const filters: string[] = [];
  if (p.decoderDebanding === 'gpu') conf.push('deband=yes');
  if (p.decoderDebanding === 'cpu') filters.push('gradfun=radius=12');
  if (p.decoderPixelFormat === 'yuv420p') filters.push('format=yuv420p');
  if (p.decoderPixelFormat === 'rgb888') filters.push('format=rgb24');
  if (filters.length) conf.push(`vf=${filters.join(',')}`);
  return {
    mpvConf: [...conf, p.mpvConf.trim()].filter(Boolean).join('\n') + '\n',
    inputConf: p.inputConf.trim() ? p.inputConf : undefined,
    hwdec: p.decoderHwdec,
    preferredAudioLang: splitCodes(p.audioPreferredLangs).join(',') || undefined,
    preferredSubtitleLang: splitCodes(p.subtitlePreferredLangs).join(',') || undefined,
    playbackSpeed: p.playerDefaultSpeed,
  };
}

/** Custom buttons compiled to one mpv Lua script; each one is bound as `kaniyomi-button-N`. */
export function customButtonsLua(buttons: ReadonlyArray<CustomButton> = current.customButtons): string {
  const on = buttons.filter((b) => b.enabled && b.luaCode.trim());
  if (!on.length) return '';
  const body = on.map((b, i) => {
    const name = b.name.replace(/[\r\n]+/g, ' ');
    return `-- ${name}\nmp.add_key_binding(nil, "kaniyomi-button-${i + 1}", function()\n${b.luaCode.trimEnd()}\nend)\n`;
  });
  return `-- Generado por Kaniyomi. En input.conf:  F1 script-binding kaniyomi-button-1\n\n${body.join('\n')}`;
}

/* ───────────────────────── app lock ───────────────────────── */

export const PIN_PATTERN = /^\d{4,8}$/;

async function hashPin(pin: string, salt: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(pin), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: 150_000 }, key, 256);
  return Array.from(new Uint8Array(bits), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Stores a salted hash of the PIN and turns the lock on. */
export async function setAppLockPin(pin: string): Promise<void> {
  if (!PIN_PATTERN.test(pin)) throw new Error('El PIN debe tener entre 4 y 8 dígitos.');
  const salt = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
  setPreferences({ appLockPin: `${salt}:${await hashPin(pin, salt)}`, appLockEnabled: true });
}

export async function verifyAppLockPin(pin: string): Promise<boolean> {
  const [salt, hash] = current.appLockPin.split(':');
  return Boolean(salt && hash) && (await hashPin(pin, salt)) === hash;
}
