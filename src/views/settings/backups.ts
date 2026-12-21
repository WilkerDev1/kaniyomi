/**
 * `.tachibk` backups from the renderer: create, download, restore, and the automatic copies.
 *
 * Automatic copies are kept in IndexedDB (the webview cannot write files silently), newest first,
 * with Aniyomi's limit of four. Manual copies are downloaded *and* kept, so a webview that
 * ignores the download still leaves the copy reachable from «Copias guardadas».
 */
import type { BackupRestoreSummary, ExtensionMeta, InstalledSource } from '@shared/types';
import { api } from '@/lib/api';
import { getBookmarks } from '@/lib/bookmarks';
import { log } from '@/lib/diagnostics';
import { setPreferences } from '@/lib/preferences';
import { restoreLocal } from '@/lib/restoreLocal';
import { noteRestore, restoreTurn } from '@/lib/syncResolver';

/** `switch`: what there was before the library of another account took its place. */
export type BackupKind = 'auto' | 'manual' | 'switch';
export interface StoredBackup {
  id: number;
  kind: BackupKind;
  fileName: string;
  createdAt: number;
  size: number;
  entries: number;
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

function blobToBase64(blob: Blob): Promise<string> {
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
  const stale = (await listStoredBackups()).filter((b) => b.kind === copy.kind).slice(MAX_KEPT[copy.kind]);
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
}

/**
 * Creates a copy through the core. Returns null when an automatic copy was skipped because the
 * library is empty: it would push out copies that do have something in them.
 */
export async function createBackup(kind: BackupKind): Promise<CreatedBackup | null> {
  const r = await api().createBackup({ bookmarks: getBookmarks() });
  if (r.bookmarksLeftOut) log.warn('backup', 'backup.bookmarks_left_out', 'Marcadores de obras que Kaniyomi ya no conoce: no van en la copia', { count: r.bookmarksLeftOut, op: kind });
  const entries = r.mangaCount + r.animeCount;
  if (kind === 'auto' && entries === 0) return null;
  const blob = base64ToBlob(r.dataBase64);
  const fileName = `kaniyomi_${dateStamp()}.tachibk`;
  const copy = { kind, fileName, createdAt: Date.now(), size: blob.size, entries, blob };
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
  setPreferences({ lastBackupAt: copy.createdAt });
  return { fileName, size: blob.size, mangaCount: r.mangaCount, animeCount: r.animeCount, categoriesCount: r.categoriesCount };
}

/** What the user reads of a restored `.tachibk`: bookmarks and links to trackers, already in place, as numbers. */
export interface TachibkSummary extends Omit<BackupRestoreSummary, 'bookmarks' | 'tracking'> {
  bookmarks: number;
  trackers: number;
}

/** The Android sources behind the extensions of this device, whose ids are those that a copy uses. */
function installedSources(extensions: readonly Pick<ExtensionMeta, 'id' | 'type'>[]): InstalledSource[] {
  const out = new Map<string, InstalledSource>();
  for (const { id: sourceId, type } of extensions) {
    const id = /^(?:apk-(?:manga|anime)::.+|aniyomi-bridge)::(-?\d+)$/.exec(sourceId)?.[1];
    // The same source can be in both: the one of this device is better than the remote bridge.
    if (id && (!out.has(`${type}:${id}`) || sourceId.startsWith('apk-'))) out.set(`${type}:${id}`, { type, id, sourceId });
  }
  return [...out.values()];
}

/** `extensions`: those of this device, so that the titles of a copy go straight to their source. */
export async function restoreTachibk(file: Blob, fileName: string, extensions: readonly Pick<ExtensionMeta, 'id' | 'type'>[] = []): Promise<TachibkSummary> {
  const dataBase64 = await blobToBase64(file);
  const { bookmarks, tracking, ...summary } = await restoreTurn(async () => {
    const at = Date.now();
    // All or nothing: when it fails there is nothing to note.
    const restored = await api().restoreBackup({ dataBase64, fileName, installedSources: installedSources(extensions) });
    noteRestore({ at, mediaIds: restored.restoredIds, libraryWasEmpty: restored.libraryWasEmpty });
    return restored;
  });
  const local = restoreLocal(bookmarks, tracking);
  return { ...summary, bookmarks: local.bookmarks, trackers: local.trackers, warnings: [...summary.warnings, ...local.warnings] };
}
