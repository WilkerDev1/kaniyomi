import type { KaniyomiApi, ProgressEntry } from '@shared/types';
import { createMockApi } from './mockApi';

let mockInstance: KaniyomiApi | null = null;
let wrapped: { base: KaniyomiApi; api: KaniyomiApi } | null = null;

type ProgressListener = (entry: ProgressEntry) => void;
const progressListeners = new Set<ProgressListener>();

/**
 * Subscribe to every successful `saveProgress` (reader, player, resume…).
 * Used for tracker auto-sync (AniList / MAL) without touching each caller.
 * Returns an unsubscribe function.
 */
export function onProgressSaved(listener: ProgressListener): () => void {
  progressListeners.add(listener);
  return () => progressListeners.delete(listener);
}

/** True when running inside Electron with the preload bridge exposed. */
export function hasDesktopBridge(): boolean {
  return typeof window !== 'undefined' && Boolean((window as { kaniyomi?: KaniyomiApi }).kaniyomi);
}

/** Underlying bridge (desktop or mock) without the progress-listener wrapper. */
export function rawApi(): KaniyomiApi {
  if (hasDesktopBridge()) return window.kaniyomi;
  if (!mockInstance) mockInstance = createMockApi();
  return mockInstance;
}

function wrap(base: KaniyomiApi): KaniyomiApi {
  const saveProgress: KaniyomiApi['saveProgress'] = async (entry) => {
    const saved = await base.saveProgress(entry);
    const payload = saved ?? ({ ...entry, updatedAt: Date.now() } as ProgressEntry);
    progressListeners.forEach((l) => {
      try {
        l(payload);
      } catch {
        /* listeners never break progress persistence */
      }
    });
    return saved;
  };
  // Empty proxy target: the bridge may be frozen (contextBridge), and Proxy
  // invariants forbid overriding non-configurable properties of the target.
  return new Proxy({} as KaniyomiApi, {
    get(_target, prop) {
      if (prop === 'saveProgress') return saveProgress;
      const value = Reflect.get(base, prop);
      return typeof value === 'function' ? value.bind(base) : value;
    },
    has(_target, prop) {
      return prop in base;
    },
  });
}

/**
 * Returns the desktop bridge, or a mock-safe in-memory implementation when the
 * renderer is previewed in a plain browser (`npm run dev:web`). Never throws.
 */
export function api(): KaniyomiApi {
  const base = rawApi();
  if (!wrapped || wrapped.base !== base) wrapped = { base, api: wrap(base) };
  return wrapped.api;
}

/** Cleans Electron IPC noise: "Error invoking remote method 'x': Error: msg" → "msg". */
export function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : JSON.stringify(err);
  return raw
    .replace(/^Error invoking remote method '[^']+':\s*/i, '')
    .replace(/^(Type)?Error:\s*/i, '')
    .trim() || 'Error desconocido';
}
