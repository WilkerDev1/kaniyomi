/**
 * Kaniyomi full backup (.json): library + progress/history + external repos +
 * local preferences + backend-owned settings.
 *
 * Restores through `rawApi()` on purpose: replaying hundreds of progress rows
 * must NOT trigger the tracker auto-sync listeners wired on `api().saveProgress`.
 */
import type { AppSettings, ExternalRepoConfig, LibraryEntry, MediaItem, ProgressEntry } from '@shared/types';
import { rawApi } from './api';
import { startRunLog, type RunLog } from './runLog';
import { collectLocalSyncData } from './socialClient';
import { BACKEND_SETTING_KEYS, getPreferences, importPreferences, pickBackendSettings, type Preferences } from './preferences';

export const BACKUP_FORMAT = 'kaniyomi-backup';
export const BACKUP_VERSION = 1;

export interface KaniyomiBackup {
  format: typeof BACKUP_FORMAT;
  version: number;
  exportedAt: number;
  appVersion?: string;
  platform?: string;
  library: LibraryEntry[];
  /** Latest entry per title (as returned by `getHistory(1000)`). */
  history: ProgressEntry[];
  /** Every chapter / episode progress row (superset of `history`). */
  progress: ProgressEntry[];
  externalRepos: ExternalRepoConfig[];
  preferences: Preferences;
  settings: Partial<AppSettings>;
}

export interface RestoreSummary {
  library: number;
  progress: number;
  repos: number;
  preferences: boolean;
  settings: boolean;
  skipped: number;
}

export async function buildBackup(meta: { appVersion?: string; platform?: string } = {}): Promise<KaniyomiBackup> {
  const bridge = rawApi();
  const [{ library, progress, externalRepos }, history, settings] = await Promise.all([
    collectLocalSyncData(),
    bridge.getHistory(1000).catch(() => [] as ProgressEntry[]),
    bridge.getSettings().catch(() => null),
  ]);
  return {
    format: BACKUP_FORMAT,
    version: BACKUP_VERSION,
    exportedAt: Date.now(),
    appVersion: meta.appVersion,
    platform: meta.platform,
    library,
    history,
    progress,
    externalRepos,
    preferences: getPreferences(),
    settings: settings ? pickBackendSettings(settings) : {},
  };
}

export function backupFileName(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `kaniyomi-backup-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.json`;
}

/** Triggers a browser download of the backup JSON. */
export function downloadBackup(backup: KaniyomiBackup): string {
  const name = backupFileName();
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 4000);
  return name;
}

function arr<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

/** Parses + shallow-validates a backup file. Throws a Spanish message when invalid. */
export function parseBackup(text: string): KaniyomiBackup {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('El archivo no es un JSON válido.');
  }
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== 'object' || (o.format !== BACKUP_FORMAT && !Array.isArray(o.library))) {
    throw new Error('Este archivo no parece un respaldo de Kaniyomi.');
  }
  return {
    format: BACKUP_FORMAT,
    version: Number(o.version) || 1,
    exportedAt: Number(o.exportedAt) || 0,
    appVersion: typeof o.appVersion === 'string' ? o.appVersion : undefined,
    platform: typeof o.platform === 'string' ? o.platform : undefined,
    library: arr<LibraryEntry>(o.library).filter((l) => l && typeof l.mediaId === 'string' && typeof l.url === 'string'),
    history: arr<ProgressEntry>(o.history).filter((p) => p && typeof p.mediaId === 'string' && typeof p.itemUrl === 'string'),
    progress: arr<ProgressEntry>(o.progress).filter((p) => p && typeof p.mediaId === 'string' && typeof p.itemUrl === 'string'),
    externalRepos: arr<ExternalRepoConfig>(o.externalRepos).filter((r) => r && typeof r.url === 'string'),
    preferences: (o.preferences ?? {}) as Preferences,
    settings: pickBackendSettings(o.settings),
  };
}

/** Machine-specific settings that should never be restored onto another device. */
const NON_PORTABLE: ReadonlyArray<(typeof BACKEND_SETTING_KEYS)[number]> = ['userExtensionsDir', 'proxyPort'];

export async function restoreBackup(
  backup: KaniyomiBackup,
  applySettings: (patch: Partial<AppSettings>) => Promise<void>,
): Promise<RestoreSummary> {
  const diary = startRunLog('restore', 'Restauración de un respaldo .json iniciada', {
    'backup.format': `${backup.format} v${backup.version}`,
    stats: { library: backup.library.length, progress: backup.progress.length, history: backup.history.length, repositories: backup.externalRepos.length },
  });
  try {
    const summary = await writeBackup(backup, applySettings, diary);
    diary.end({ ...summary });
    return summary;
  } catch (err) {
    diary.abort('settings', err);
    throw err;
  }
}

async function writeBackup(backup: KaniyomiBackup, applySettings: (patch: Partial<AppSettings>) => Promise<void>, diary: RunLog): Promise<RestoreSummary> {
  const bridge = rawApi();
  const summary: RestoreSummary = { library: 0, progress: 0, repos: 0, preferences: false, settings: false, skipped: 0 };

  // Library
  const local = await bridge.getLibrary().catch(() => [] as LibraryEntry[]);
  const have = new Set(local.map((l) => l.mediaId));
  for (const e of backup.library) {
    if (have.has(e.mediaId)) {
      summary.skipped++;
      continue;
    }
    const item: MediaItem = {
      id: e.mediaId,
      sourceId: e.sourceId,
      type: e.type,
      url: e.url,
      title: e.title,
      thumbnailUrl: e.thumbnailUrl,
      author: e.author,
      status: e.status,
      headers: e.headers,
    };
    try {
      await bridge.addToLibrary(item, e.category || undefined);
      have.add(e.mediaId);
      summary.library++;
    } catch (err) {
      diary.failed('library-add', e, err);
      summary.skipped++;
    }
  }

  // Progress (newest wins)
  const rows = new Map<string, ProgressEntry>();
  for (const p of [...backup.history, ...backup.progress]) {
    const k = `${p.mediaId}|${p.itemUrl}`;
    const prev = rows.get(k);
    if (!prev || (p.updatedAt ?? 0) > (prev.updatedAt ?? 0)) rows.set(k, p);
  }
  const mediaIds = [...new Set([...rows.values()].map((p) => p.mediaId))];
  const localProgress = new Map<string, number>();
  for (let i = 0; i < mediaIds.length; i += 8) {
    const chunk = await Promise.all(mediaIds.slice(i, i + 8).map((id) => bridge.getProgressForMedia(id).catch(() => [] as ProgressEntry[])));
    chunk.flat().forEach((p) => localProgress.set(`${p.mediaId}|${p.itemUrl}`, p.updatedAt ?? 0));
  }
  for (const [k, p] of rows) {
    const mine = localProgress.get(k);
    if (mine !== undefined && mine >= (p.updatedAt ?? 0)) continue;
    const { updatedAt: _ignored, ...rest } = p;
    try {
      await bridge.saveProgress(rest);
      summary.progress++;
    } catch (err) {
      diary.failed('progress', { ...p, title: p.mediaTitle }, err); // the rest goes on
    }
  }

  // External repos
  const repos = await bridge.listExternalRepos().catch(() => [] as ExternalRepoConfig[]);
  const urls = new Set(repos.map((r) => r.url));
  for (const r of backup.externalRepos) {
    if (urls.has(r.url)) continue;
    try {
      await bridge.addExternalRepo({ name: r.name, url: r.url, type: r.type });
      urls.add(r.url);
      summary.repos++;
    } catch (err) {
      diary.failed('repository', { itemUrl: r.url }, err);
    }
  }

  // Preferences + portable backend settings
  if (backup.preferences && typeof backup.preferences === 'object' && Object.keys(backup.preferences).length) {
    importPreferences(backup.preferences);
    summary.preferences = true;
  }
  const portable = { ...backup.settings };
  for (const k of NON_PORTABLE) delete portable[k];
  if (Object.keys(portable).length) {
    await applySettings(portable);
    summary.settings = true;
  }

  return summary;
}
