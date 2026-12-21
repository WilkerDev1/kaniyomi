/**
 * `.tachibk` backups from the renderer: create, download, restore, and the automatic copies.
 *
 * Automatic copies are kept in IndexedDB (the webview cannot write files silently), newest first,
 * with Aniyomi's limit of four. Manual copies are downloaded *and* kept, so a webview that
 * ignores the download still leaves the copy reachable from «Copias guardadas».
 */
import type { AppSettings, BackupParts, BackupRestoreSummary, ExtensionMeta, InstalledSource } from '@shared/types';
import { api } from '@/lib/api';
import { readExtras, restoreExtras, type ExtrasRestored } from '@/lib/backupExtras';
import { PARTS, USUAL_PARTS, normalizeParts } from '@/lib/backupParts';
import { getBookmarks } from '@/lib/bookmarks';
import { log } from '@/lib/diagnostics';
import { setPreferences } from '@/lib/preferences';
import { restoreLocal } from '@/lib/restoreLocal';
import { noteRestore, restoreTurn } from '@/lib/syncResolver';
import { getTrackerState } from '@/lib/trackerStore';

/** `switch`: what there was before the library of another account took its place. */
export type BackupKind = 'auto' | 'manual' | 'switch';
export interface StoredBackup {
  id: number;
  kind: BackupKind;
  fileName: string;
  createdAt: number;
  size: number;
  entries: number;
  /** The user left something out, or something could not be read. */
  partial?: boolean;
  blob: Blob;
}

const MAX_KEPT: Record<BackupKind, number> = { auto: 4, manual: 2, switch: 2 };
/** Fired on `window` when the stored copies change. */
export const BACKUPS_EVENT = 'kaniyomi:backups-changed';

/* ───────────── files ───────────── */

const pad = (n: number) => String(n).padStart(2, '0');

export function dateStamp(d = new Date()): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
/** As Aniyomi names its own: two copies of the same day are told apart. */
const timeStamp = (d = new Date()) => `${dateStamp(d)}_${pad(d.getHours())}-${pad(d.getMinutes())}`;

export function downloadBlob(blob: Blob, fileName: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

export const downloadText = (text: string, fileName: string, type = 'text/plain') =>
  downloadBlob(new Blob([text], { type: `${type};charset=utf-8` }), fileName);

function base64ToBlob(data: string): Blob {
  const bin = atob(data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: 'application/octet-stream' });
}

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const url = String(r.result);
      resolve(url.slice(url.indexOf(',') + 1));
    };
    r.onerror = () => reject(new Error('No se pudo leer el archivo.'));
    r.readAsDataURL(blob);
  });
}

/* ───────────── stored copies ───────────── */

const STORE = 'copies';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('kaniyomi-backups', 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('IndexedDB no disponible'));
  });
}

async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = run(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      // At this point only the request knows why.
      tx.onerror = () => reject(tx.error ?? req.error ?? new Error('IndexedDB no pudo guardar la copia'));
      tx.onabort = () => reject(tx.error ?? new Error('No hay espacio para guardar la copia'));
    });
  } finally {
    db.close();
  }
}

const notify = () => window.dispatchEvent(new CustomEvent(BACKUPS_EVENT));

export async function listStoredBackups(): Promise<StoredBackup[]> {
  const all = await withStore<StoredBackup[]>('readonly', (s) => s.getAll());
  return all.sort((a, b) => b.createdAt - a.createdAt);
}

export async function deleteStoredBackup(id: number): Promise<void> {
  await withStore('readwrite', (s) => s.delete(id));
  notify();
}

async function keep(copy: Omit<StoredBackup, 'id'>): Promise<void> {
  await withStore('readwrite', (s) => s.add(copy));
  // Copies of only a part are counted apart: they must not push out a whole one.
  const stale = (await listStoredBackups()).filter((b) => b.kind === copy.kind && Boolean(b.partial) === Boolean(copy.partial)).slice(MAX_KEPT[copy.kind]);
  for (const b of stale) await withStore('readwrite', (s) => s.delete(b.id));
  notify();
}

/* ───────────── create & restore ───────────── */

export interface CreatedBackup {
  fileName: string;
  size: number;
  mangaCount: number;
  animeCount: number;
  categoriesCount: number;
  /** What could not be read, in the words of the user. */
  missing: string[];
}

/**
 * Creates a copy with `picked` through the core. Returns null when an automatic copy was skipped because the
 * library is empty: it would push out copies that do have something in them.
 */
export async function createBackup(kind: BackupKind, picked: Readonly<BackupParts> = USUAL_PARTS): Promise<CreatedBackup | null> {
  const parts = normalizeParts(picked);
  const { missing, ...extras } = await readExtras(parts);
  const r = await api().createBackup({
    parts,
    ...(parts.bookmarks && { bookmarks: getBookmarks() }),
    ...(parts.tracking && { tracking: Object.entries(getTrackerState().bindings).flatMap(([localMediaId, links]) => links.map((link) => ({ ...link, localMediaId }))) }),
    ...extras,
  });
  if (r.bookmarksLeftOut) log.warn('backup', 'backup.bookmarks_left_out', 'Marcadores de obras que Kaniyomi ya no conoce: no van en la copia', { count: r.bookmarksLeftOut, op: kind });
  const entries = r.mangaCount + r.animeCount;
  if (kind === 'auto' && entries === 0) return null;
  const blob = base64ToBlob(r.dataBase64);
  const fileName = `kaniyomi_${timeStamp()}.tachibk`;
  const chosen = PARTS.some((p) => p !== 'logins' && !parts[p]);
  const partial = chosen || missing.length > 0;
  const copy = { kind, fileName, createdAt: Date.now(), size: blob.size, entries, blob, ...(partial && { partial }) };
  const notKept = (level: 'warn' | 'error', err: unknown) =>
    log[level]('backup', 'backup.copy_not_kept', 'La copia no se pudo guardar dentro de la app', { op: kind, step: 'keep', stats: { bytes: blob.size, entries } }, err);
  if (kind === 'manual') {
    downloadBlob(blob, fileName);
    // The download is the copy the user asked for; failing to also keep it here is not an error.
    await keep(copy).catch((err: unknown) => notKept('warn', err));
  } else {
    await keep(copy).catch((err: unknown) => {
      notKept('error', err);
      throw err;
    });
  }
  // One of a part that was chosen does not put off the next automatic copy. One where something could not be read does:
  // with an extension that always fails there would be a new copy at each check.
  if (!chosen) setPreferences({ lastBackupAt: copy.createdAt });
  return { fileName, size: blob.size, mangaCount: r.mangaCount, animeCount: r.animeCount, categoriesCount: r.categoriesCount, missing };
}

/** What the user reads of a restored `.tachibk`: bookmarks and links to trackers, already in place, as numbers. */
export interface TachibkSummary extends Omit<BackupRestoreSummary, 'bookmarks' | 'tracking' | 'settings' | 'sourceSettings' | 'logins'> {
  bookmarks: number;
  trackers: number;
  extras: ExtrasRestored;
}

/** The Android sources behind the extensions of this device, whose ids are those that a copy uses. */
export function installedSources(extensions: readonly Pick<ExtensionMeta, 'id' | 'type'>[]): InstalledSource[] {
  const out = new Map<string, InstalledSource>();
  for (const { id: sourceId, type } of extensions) {
    const id = /^(?:apk-(?:manga|anime)::.+|aniyomi-bridge)::(-?\d+)$/.exec(sourceId)?.[1];
    // The same source can be in both: the one of this device is better than the remote bridge.
    if (id && (!out.has(`${type}:${id}`) || sourceId.startsWith('apk-'))) out.set(`${type}:${id}`, { type, id, sourceId });
  }
  return [...out.values()];
}

interface RestoreOptions {
  parts?: Readonly<BackupParts>;
  /** Saves the settings that the core keeps. */
  apply?: (patch: Partial<AppSettings>) => Promise<void>;
}

/** `extensions`: those of this device, so that the titles of a copy go straight to their source. */
export async function restoreTachibk(
  file: Blob,
  fileName: string,
  extensions: readonly Pick<ExtensionMeta, 'id' | 'type' | 'configurable'>[] = [],
  { parts: picked = USUAL_PARTS, apply = async () => undefined }: RestoreOptions = {},
): Promise<TachibkSummary> {
  const parts = normalizeParts(picked);
  const dataBase64 = await blobToBase64(file);
  const { bookmarks, tracking, settings, sourceSettings, logins, ...summary } = await restoreTurn(async () => {
    const at = Date.now();
    // All or nothing: when it fails there is nothing to note.
    const restored = await api().restoreBackup({ dataBase64, fileName, installedSources: installedSources(extensions), parts });
    // Settings or categories alone bring no title back.
    if (parts.library) noteRestore({ at, mediaIds: restored.restoredIds, libraryWasEmpty: restored.libraryWasEmpty, half: parts.progress ? undefined : 'library' });
    return restored;
  });
  // The core already leaves out what was not picked; here it cannot come in by mistake either.
  const local = restoreLocal(parts.bookmarks ? bookmarks : [], parts.tracking ? tracking : []);
  const extras = await restoreExtras(
    { settings: parts.settings ? settings : undefined, sourceSettings: parts.sourceSettings ? sourceSettings : undefined, logins: parts.logins ? logins : undefined },
    apply,
    extensions,
  );
  return { ...summary, bookmarks: local.bookmarks, trackers: local.trackers, extras, warnings: [...summary.warnings, ...local.warnings, ...extras.warnings] };
}
