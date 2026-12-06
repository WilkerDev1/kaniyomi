/**
 * Kaniyomi · local advanced preferences (Mihon / Aniyomi-style).
 *
 * ES: Preferencias del renderer que NO viven en el backend (densidad de la
 *     grilla, fondo del lector, velocidad por defecto, intervalo de ping…).
 *     Se guardan en localStorage y se exponen con `usePreferences()`.
 *     Los campos propiedad del backend (`AppSettings`: modo/dirección del
 *     lector, auto-siguiente, idiomas, Suwayomi, carpeta, puerto) se siguen
 *     guardando con `window.kaniyomi.updateSettings` vía `useApp().updateSettings`;
 *     `BACKEND_SETTING_KEYS` y `pickBackendSettings` sirven para respaldos.
 * EN: Renderer-only preferences persisted in localStorage with a tiny
 *     external store (`useSyncExternalStore`), cross-window synced.
 */
import { useCallback, useSyncExternalStore } from 'react';
import type { AppSettings } from '@shared/types';

export type GridDensity = 'compact' | 'normal' | 'wide';
export type LibraryCategory = 'Por defecto' | 'Favoritos' | 'Leyendo' | 'Pendientes';
export type LibrarySort = 'recent' | 'added' | 'title';
export type ReaderFit = 'width' | 'height' | 'original';
export type PlayerQuality = 'auto' | '1080p' | '720p' | '480p';
export type PlayerAudio = 'sub' | 'dub';
export type SubtitleLang = 'es' | 'en' | 'off';
export type SubtitleSize = 'small' | 'normal' | 'large';
/** Seconds between automatic extension health pings; 0 = manual only. */
export type PingInterval = 30 | 60 | 180 | 0;

export interface Preferences {
  /* Apariencia */
  gridDensity: GridDensity;
  showCoverBadges: boolean;
  showUnreadCount: boolean;
  reducedMotion: boolean;
  /* Biblioteca */
  defaultCategory: LibraryCategory;
  libraryStartMode: 'all' | 'manga' | 'anime';
  librarySort: LibrarySort;
  showNsfw: boolean;
  /* Lector de manga */
  readerFit: ReaderFit;
  readerBackground: string;
  readerPreload: 2 | 4 | 6 | 8;
  readerHideHudOnOpen: boolean;
  /* Reproductor de anime */
  playerQuality: PlayerQuality;
  playerAudio: PlayerAudio;
  playerSubtitleLang: SubtitleLang;
  playerSubtitleSize: SubtitleSize;
  playerDefaultSpeed: number;
  playerSkipSeconds: number;
  /* Explorar y extensiones */
  hideNsfwSources: boolean;
  pingInterval: PingInterval;
  /* Actualizaciones */
  autoCheckUpdates: boolean;
}

export const DEFAULT_PREFERENCES: Preferences = {
  gridDensity: 'normal',
  showCoverBadges: true,
  showUnreadCount: true,
  reducedMotion: false,
  defaultCategory: 'Por defecto',
  libraryStartMode: 'all',
  librarySort: 'recent',
  showNsfw: false,
  readerFit: 'width',
  readerBackground: '#0f0d0c',
  readerPreload: 4,
  readerHideHudOnOpen: false,
  playerQuality: 'auto',
  playerAudio: 'sub',
  playerSubtitleLang: 'es',
  playerSubtitleSize: 'normal',
  playerDefaultSpeed: 1,
  playerSkipSeconds: 85,
  hideNsfwSources: true,
  pingInterval: 60,
  autoCheckUpdates: true,
};

export const READER_BACKGROUNDS: Array<{ value: string; label: string }> = [
  { value: '#000000', label: 'Negro puro' },
  { value: '#0f0d0c', label: 'Obsidiana' },
  { value: '#1e1e1e', label: 'Gris neutro' },
  { value: '#f5efe9', label: 'Papel' },
];

export const PLAYER_SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2] as const;

/** Minimum poster width (px) per density → used by `PosterGrid`. */
export const GRID_MIN_WIDTH: Record<GridDensity, number> = { compact: 124, normal: 152, wide: 192 };

/** `AppSettings` keys owned by the desktop backend (persisted through `updateSettings`). */
export const BACKEND_SETTING_KEYS = [
  'preferredLangs',
  'readerMode',
  'readerDirection',
  'playerAutoNext',
  'suwayomiEnabled',
  'suwayomiUrl',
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

/* ───────────────────────── store ───────────────────────── */

const STORAGE_KEY = 'kaniyomi:prefs.v1';

/** Keeps only known keys whose runtime type matches the default. */
function sanitize(input: unknown): Preferences {
  const out: Preferences = { ...DEFAULT_PREFERENCES };
  if (!input || typeof input !== 'object') return out;
  const src = input as Record<string, unknown>;
  for (const key of Object.keys(DEFAULT_PREFERENCES) as Array<keyof Preferences>) {
    const v = src[key];
    if (v !== undefined && typeof v === typeof DEFAULT_PREFERENCES[key]) {
      (out as unknown as Record<string, unknown>)[key] = v;
    }
  }
  out.playerSkipSeconds = Math.max(10, Math.min(240, Math.round(out.playerSkipSeconds)));
  out.playerDefaultSpeed = Math.max(0.25, Math.min(3, out.playerDefaultSpeed));
  if (![2, 4, 6, 8].includes(out.readerPreload)) out.readerPreload = DEFAULT_PREFERENCES.readerPreload;
  if (![0, 30, 60, 180].includes(out.pingInterval)) out.pingInterval = DEFAULT_PREFERENCES.pingInterval;
  return out;
}

function load(): Preferences {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return sanitize(raw ? JSON.parse(raw) : null);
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
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(current));
  } catch {
    /* storage blocked — keep in memory */
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('storage', (e) => {
    if (e.key !== STORAGE_KEY) return;
    current = load();
    emit();
  });
}

export function getPreferences(): Preferences {
  return current;
}

export function setPreferences(patch: Partial<Preferences>): Preferences {
  current = sanitize({ ...current, ...patch });
  persist();
  emit();
  return current;
}

export function resetPreferences(): Preferences {
  current = { ...DEFAULT_PREFERENCES };
  persist();
  emit();
  return current;
}

/** Restores preferences from a backup blob (unknown keys are ignored). */
export function importPreferences(input: unknown): Preferences {
  current = sanitize({ ...current, ...(input && typeof input === 'object' ? input : {}) });
  persist();
  emit();
  return current;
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
