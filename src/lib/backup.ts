/**
 * Kaniyomi full backup (.json): library + categories + progress/history + bookmarks + links to
 * trackers + external repos + local preferences + backend-owned settings.
 *
 * Restores through `rawApi()` on purpose: replaying hundreds of progress rows
 * must NOT trigger the tracker auto-sync listeners wired on `api().saveProgress`.
 */
import type { AppSettings, BackupContents, BackupParts, CategoryEntry, ExternalRepoConfig, LibraryEntry, MediaItem, MediaType, ProgressEntry } from '@shared/types';
import { errorMessage, rawApi, sourceContext } from './api';
import { appSettingsToSave, restoreAppSettings } from './backupExtras';
import { USUAL_PARTS, normalizeParts } from './backupParts';
import { getBookmarks, type Bookmarks } from './bookmarks';
import { log } from './diagnostics';
import { formatCount } from './format';
import { addsProgress, copyTime, joinProgress } from './joinProgress';
import { restoreLocal } from './restoreLocal';
import { startRunLog, type RunLog } from './runLog';
import { collectLocalSyncData } from './socialClient';
import { noteRestore, restoreTurn } from './syncResolver';
import { getTrackerState } from './trackerStore';
import { pickBackendSettings, type Preferences } from './preferences';

export const BACKUP_FORMAT = 'kaniyomi-backup';
export const BACKUP_VERSION = 1;

export interface KaniyomiBackup {
  format: typeof BACKUP_FORMAT;
  version: number;
  exportedAt: number;
  appVersion?: string;
  platform?: string;
  library: LibraryEntry[];
  /** Latest entry per title, newest first. */
  history: ProgressEntry[];
  /** Every chapter / episode progress row (superset of `history`). */
  progress: ProgressEntry[];
  externalRepos: ExternalRepoConfig[];
  preferences: Partial<Preferences>;
  settings: Partial<AppSettings>;
  /** Older copies do not have the ones below. */
  categories?: CategoryEntry[];
  bookmarks?: Bookmarks;
  /** `TrackerBinding`s by media id; never the sessions. */
  tracking?: Record<string, unknown[]>;
}

/** One row of the file that could not be restored, for the user. */
export interface SkippedEntry {
  title: string;
  source: string;
  reason: string;
}

/** The `skipped…` fields are those of `BackupRestoreSummary`, the summary of the `.tachibk` ones. */
export interface RestoreSummary {
  library: number;
  progress: number;
  /** Categories added. */
  categories: number;
  /** Of the copy, here now. */
  bookmarks: number;
  trackers: number;
  repos: number;
  preferences: boolean;
  settings: boolean;
  /** Titles that were already here. */
  existing: number;
  skippedTitles: number;
  /** Progress rows: each one is a chapter or an episode. */
  skippedItems: number;
  skippedChapters: number;
  /** The first `MAX_SKIPPED` of them, titles first. */
  skipped: SkippedEntry[];
  /** Those that do not fit in `skipped`. */
  skippedUnlisted: number;
  warnings: string[];
  /** Media id of every title written, or already here and in the copy. */
  restoredIds: string[];
  /** Whether the library had nothing before starting; false when it could not be read. */
  libraryWasEmpty: boolean;
}

/** The restore stopped halfway: what was written until then stays. */
export class RestoreStopped extends Error {
  readonly restoredIds: string[];
  readonly libraryWasEmpty: boolean;
  constructor(message: string, summary: Pick<RestoreSummary, 'restoredIds' | 'libraryWasEmpty'>, cause: unknown) {
    super(message, { cause });
    this.name = 'RestoreStopped';
    this.restoredIds = summary.restoredIds;
    this.libraryWasEmpty = summary.libraryWasEmpty;
  }
}

export const MAX_SKIPPED = 100;

/* ───────────────────────── create ───────────────────────── */

type Unread = 'history' | 'repositories' | 'progress' | 'settings' | 'categories';

/** What the user will miss, in their words. */
function describeMissing(unread: Partial<Record<Unread, number>>): string[] {
  return [
    unread.progress ? (unread.progress === 1 ? 'El progreso de 1 obra' : `El progreso de ${formatCount(unread.progress)} obras`) : '',
    unread.history ? 'Parte del historial' : '',
    unread.categories ? 'El orden de las categorías' : '',
    unread.repositories ? 'Los repositorios' : '',
    unread.settings ? 'Los ajustes de la app' : '',
  ].filter(Boolean);
}

/** Those that say who the user is stay here: the source gives new ones. */
function withoutSessions<T extends { headers?: Record<string, string> }>(row: T): T {
  if (!row.headers || typeof row.headers !== 'object') return row;
  return { ...row, headers: Object.fromEntries(Object.entries(row.headers).filter(([name]) => !/cookie|authorization|token|session/i.test(name))) };
}

function latestPerTitle(progress: readonly ProgressEntry[]): ProgressEntry[] {
  const latest = new Map<string, ProgressEntry>();
  for (const p of progress) if (p.updatedAt >= (latest.get(p.mediaId)?.updatedAt ?? -Infinity)) latest.set(p.mediaId, p);
  return [...latest.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

/**
 * Creates the `.json` and hands it to the browser as a download. What could not be read does not
 * stop it, but comes back in `missing`: the user must know that the copy is not whole.
 */
export async function exportBackup(meta: { appVersion?: string; platform?: string } = {}): Promise<{ name: string; missing: string[] }> {
  const run = log.startRun('backup', 'Creación de un respaldo .json iniciada');
  const unread: Partial<Record<Unread, number>> = {};
  const failed = (what: Unread, err: unknown, mediaId?: string) => {
    unread[what] = (unread[what] ?? 0) + 1;
    run.error('backup.read_failed', `Falta algo en el respaldo (${what})`, { step: `read-${what}`, 'media.id': mediaId }, err);
  };
  let step = 'read';
  try {
    const bridge = rawApi();
    const [local, settings, categories] = await Promise.all([
      collectLocalSyncData(failed),
      bridge.getSettings().catch((err: unknown) => void failed('settings', err)),
      bridge.listCategories().catch((err: unknown) => void failed('categories', err)),
    ]);
    const { externalRepos } = local;
    const library = local.library.map(withoutSessions);
    const progress = local.progress.map(withoutSessions);
    const history = latestPerTitle(progress);
    step = 'write';
    const backup: KaniyomiBackup = {
      format: BACKUP_FORMAT,
      version: BACKUP_VERSION,
      exportedAt: Date.now(),
      appVersion: meta.appVersion,
      platform: meta.platform,
      library,
      history,
      progress,
      externalRepos,
      ...appSettingsToSave(settings ?? null),
      ...(categories && { categories }),
      bookmarks: getBookmarks(),
      tracking: getTrackerState().bindings,
    };
    const name = downloadBackup(backup);
    const missing = describeMissing(unread);
    run.end(missing.length ? 'partial' : 'ok', {
      library: library.length,
      progress: progress.length,
      history: history.length,
      repositories: externalRepos.length,
      unread,
    });
    return { name, missing };
  } catch (err) {
    run.error('backup.failed', `El respaldo se detuvo en «${step}»`, { step }, err);
    run.end('failed', { step, unread });
    throw err;
  }
}

export function backupFileName(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `kaniyomi-backup-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.json`;
}

function downloadBackup(backup: KaniyomiBackup): string {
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

/* ───────────────────────── read ───────────────────────── */

type Section = 'library' | 'progress' | 'repositories';

interface Rejected extends SkippedEntry {
  section: Section;
  mediaId?: string;
  itemUrl?: string;
}

/** Name for a title the copy does not name: the end of its address, without query nor extension. As `name_from_url` of the core. */
export function nameFromUrl(url: string): string {
  const last = url.split(/[?#]/)[0].split('/').filter((part) => part.trim()).pop() ?? '';
  let name = last;
  try {
    name = decodeURIComponent(last);
  } catch {
    /* a loose «%» */
  }
  return Array.from(name.trim().replace(/(?:\.html?)+$/, '').trim()).slice(0, 120).join('') || 'Sin título';
}

/** Names said in the notice; the log has more. */
const NAMES_SAID = 5;

/** As `describe_unnamed` of the core. */
export function describeUnnamed(names: readonly string[]): string {
  const quoted = names.slice(0, NAMES_SAID).map((name) => `«${name}»`);
  if (names.length === 1) return `1 obra no tenía nombre en la copia. Ahora se llama ${quoted[0]}`;
  const more = names.length - quoted.length;
  const list = more ? `${quoted.join(', ')} y ${formatCount(more)} más` : `${quoted.slice(0, -1).join(', ')} y ${quoted.at(-1)}`;
  return `${formatCount(names.length)} obras no tenían nombre en la copia. Ahora se llaman: ${list}`;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const record = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
/** Name of a source for the user; its id when this device does not know it. */
const sourceName = (sourceId: string): string => str(sourceContext(sourceId)['source.name']) || sourceId || 'Fuente desconocida';

/** Why a row cannot be restored, or null. The core asks for the same fields. */
function flawOf(section: Section, row: Record<string, unknown>): string | null {
  const needs: Array<[field: string, reason: string]> =
    section === 'library'
      ? [
          ['mediaId', 'No tiene identificador'],
          ['sourceId', 'No indica su fuente'],
          ['url', 'No tiene dirección'],
        ]
      : section === 'progress'
        ? [
            ['mediaId', 'No indica de qué obra es'],
            ['itemUrl', 'No indica el capítulo o episodio'],
          ]
        : [['url', 'No tiene dirección']];
  for (const [field, reason] of needs) if (!str(row[field])) return reason;
  return section !== 'repositories' && row.type !== 'manga' && row.type !== 'anime' ? 'No es ni manga ni anime' : null;
}

const NOTHING_CHANGED = 'No se cambió nada en tu biblioteca';

/** Reads the file and sets its damaged rows apart. Throws a Spanish message when it is not a backup. */
export function parseBackup(text: string): { backup: KaniyomiBackup; rejected: Rejected[]; damaged: Section[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (err) {
    // The parser quotes a piece of the file: only where it stopped is kept.
    const where = (err instanceof Error ? err.message : String(err)).replace(/["'][\s\S]*["']/, '…');
    throw new Error(`El archivo está incompleto o dañado. ${NOTHING_CHANGED}`, { cause: new Error(where) });
  }
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== 'object' || (o.format !== BACKUP_FORMAT && !Array.isArray(o.library))) {
    throw new Error(`Este archivo no parece un respaldo de Kaniyomi. ${NOTHING_CHANGED}`);
  }
  const rejected: Rejected[] = [];
  const damaged = new Set<Section>();
  const seen = new Set<string>();
  const rows = <T>(section: Section, value: unknown): T[] => {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) {
      damaged.add(section);
      return [];
    }
    return value.filter((item: unknown): item is T => {
      const row = (item && typeof item === 'object' ? item : {}) as Record<string, unknown>;
      const reason = flawOf(section, row);
      if (!reason) return true;
      const [mediaId, itemUrl] = [str(row.mediaId), str(row.itemUrl)];
      // `history` repeats rows of `progress`.
      const key = section === 'progress' && (mediaId || itemUrl) ? `${mediaId}|${itemUrl}` : '';
      if (key && seen.has(key)) return false;
      seen.add(key);
      rejected.push({
        section,
        title: str(row.title) || str(row.mediaTitle) || str(row.name) || str(row.itemName) || str(row.url) || 'Sin título',
        source: section === 'repositories' ? 'Repositorio' : sourceName(str(row.sourceId) || mediaId.split('::').slice(0, -1).join('::')),
        reason,
        mediaId,
        itemUrl,
      });
      return false;
    });
  };
  const backup: KaniyomiBackup = {
    format: BACKUP_FORMAT,
    version: Number(o.version) || 1,
    exportedAt: Number(o.exportedAt) || 0,
    appVersion: typeof o.appVersion === 'string' ? o.appVersion : undefined,
    platform: typeof o.platform === 'string' ? o.platform : undefined,
    library: rows<LibraryEntry>('library', o.library),
    history: rows<ProgressEntry>('progress', o.history),
    progress: rows<ProgressEntry>('progress', o.progress),
    externalRepos: rows<ExternalRepoConfig>('repositories', o.externalRepos),
    preferences: (o.preferences ?? {}) as Preferences,
    settings: pickBackendSettings(o.settings),
    categories: Array.isArray(o.categories) ? (o.categories as CategoryEntry[]) : undefined,
    bookmarks: record(o.bookmarks) as Bookmarks,
    tracking: record(o.tracking) as Record<string, unknown[]>,
  };
  return { backup, rejected, damaged: [...damaged] };
}

/** What the file has, as the core says of a `.tachibk` one. It writes nothing. */
export function jsonContents({ backup, rejected }: ReturnType<typeof parseBackup>): BackupContents {
  const inLibrary = new Set(backup.library.map((e) => e.mediaId));
  const rows = new Map([...backup.history, ...backup.progress].map((p) => [`${p.mediaId}|${p.itemUrl}`, p]));
  const outside = new Map([...rows.values()].filter((p) => !inLibrary.has(p.mediaId)).map((p) => [p.mediaId, p]));
  const sources = new Map<string, BackupContents['sources'][number]>();
  for (const { sourceId, mediaId, type } of [...backup.library, ...outside.values()]) {
    const id = str(sourceId) || mediaId.split('::').slice(0, -1).join('::');
    const entry = sources.get(id) ?? { sourceId: id, type, name: '', titles: 0 };
    sources.set(id, { ...entry, titles: entry.titles + 1 });
  }
  const count = (lists: Record<string, unknown> | undefined) => Object.values(lists ?? {}).reduce((n: number, list) => n + (Array.isArray(list) ? list.length : 0), 0);
  return {
    format: 'kaniyomi',
    createdAt: backup.exportedAt || undefined,
    manga: backup.library.filter((e) => e.type === 'manga').length,
    anime: backup.library.filter((e) => e.type === 'anime').length,
    outside: outside.size,
    progress: rows.size,
    bookmarks: count(backup.bookmarks),
    tracking: count(backup.tracking),
    categories: namedCategories(backup).size,
    repos: backup.externalRepos.length,
    settings: Object.keys(record(backup.preferences)).length + Object.keys(backup.settings).length > 0,
    sourceSettings: 0,
    logins: [],
    foreignSettings: false,
    damaged: rejected.filter((r) => r.section === 'library').length,
    sources: [...sources.values()],
  };
}

/* ───────────────────────── restore ───────────────────────── */

/** Drops what the user did not pick, before anything is written. */
function keepOnly({ backup, rejected, damaged }: ReturnType<typeof parseBackup>, picked: BackupParts): ReturnType<typeof parseBackup> {
  const parts = normalizeParts(picked);
  const inLibrary = new Set(backup.library.map((e) => e.mediaId));
  /** Titles that were read and are not in the library go only if they were picked. */
  const wanted = (mediaId: string) => parts.outside || inLibrary.has(mediaId);
  const rows = (list: ProgressEntry[]) => (parts.progress ? list.filter((p) => wanted(p.mediaId)) : []);
  const byTitle = <T>(on: boolean, all: Record<string, T> | undefined) => Object.fromEntries(Object.entries(on ? (all ?? {}) : {}).filter(([id]) => wanted(id)));
  const has: Record<Section, boolean> = { library: parts.library, progress: parts.progress, repositories: parts.repos };
  return {
    backup: {
      ...backup,
      library: parts.library ? backup.library.map((e) => (parts.categories ? e : { ...e, category: '' })) : [],
      history: rows(backup.history),
      progress: rows(backup.progress),
      externalRepos: parts.repos ? backup.externalRepos : [],
      preferences: parts.settings ? backup.preferences : {},
      settings: parts.settings ? backup.settings : {},
      categories: parts.categories ? ([...namedCategories(backup).values()] as unknown as CategoryEntry[]) : [],
      bookmarks: byTitle(parts.bookmarks, backup.bookmarks as Record<string, unknown>) as Bookmarks,
      tracking: byTitle(parts.tracking, backup.tracking),
    },
    rejected: rejected.filter((r) => has[r.section]),
    damaged: damaged.filter((section) => has[section]),
  };
}

const DAMAGED: Record<Section, string> = {
  library: 'La biblioteca del archivo está dañada y no se pudo leer.',
  progress: 'El progreso del archivo está dañado y no se pudo leer entero.',
  repositories: 'Los repositorios del archivo están dañados y no se pudieron leer.',
};

/** The database or the disk gave up: every other row would fail as well. */
const DEVICE_FAILURE_RE = /\bdisk\b|read-?only|is locked|unable to open|not a database|no such table|out of memory|no space left|enospc|permission denied|acceso denegado/i;
export const isDeviceFailure = (err: unknown): boolean => DEVICE_FAILURE_RE.test(errorMessage(err));

type ApplySettings = (patch: Partial<AppSettings>) => Promise<void>;

/**
 * Restores a `.json` file. A damaged row is skipped, counted and listed, and the rest goes on; a
 * file that is not a backup, or a database that cannot be written, stops it.
 */
export async function restoreBackupFile(file: Blob, name: string, applySettings: ApplySettings, picked: BackupParts = USUAL_PARTS): Promise<RestoreSummary> {
  const parts = normalizeParts(picked);
  const diary = startRunLog('restore', 'Restauración de un respaldo .json iniciada', { 'file.name': name, stats: { bytes: file.size } });
  const summary: RestoreSummary = {
    library: 0, progress: 0, categories: 0, bookmarks: 0, trackers: 0, repos: 0, preferences: false, settings: false,
    existing: 0, skippedTitles: 0, skippedItems: 0, skippedChapters: 0, skipped: [], skippedUnlisted: 0, warnings: [], restoredIds: [], libraryWasEmpty: false,
  };
  const at = { step: 'read' };
  let contents: Record<string, unknown> = { bytes: file.size };
  /** Numbers only: the list of what was skipped already is in the entries of the run. */
  const totals = () => {
    const { skipped: _list, warnings, restoredIds, ...counts } = summary;
    return { ...counts, titles: restoredIds.length, warnings: warnings.length, file: contents };
  };
  try {
    const text = await file.text().catch((err: unknown) => {
      throw new Error(`No se pudo leer el archivo. Vuelve a elegirlo. ${NOTHING_CHANGED}`, { cause: err });
    });
    at.step = 'parse';
    const parsed = keepOnly(parseBackup(text), parts);
    const { backup } = parsed;
    contents = {
      format: `${backup.format} v${backup.version}`,
      bytes: file.size,
      library: backup.library.length,
      progress: backup.progress.length,
      history: backup.history.length,
      repositories: backup.externalRepos.length,
      categories: backup.categories?.length ?? 0,
      damagedRows: parsed.rejected.length,
    };
    await restoreTurn(async () => {
      const startedAt = Date.now();
      let withoutNote = () => undefined as void;
      const noteForSync = (mediaIds: readonly string[]) => {
        // Settings or categories alone bring no title back.
        if (parts.library) withoutNote = noteRestore({ at: startedAt, mediaIds, libraryWasEmpty: summary.libraryWasEmpty, half: parts.progress ? undefined : 'library' });
      };
      try {
        await writeBackup(parsed, applySettings, diary, summary, at, noteForSync);
      } finally {
        withoutNote();
        noteForSync(summary.restoredIds);
      }
    });
    diary.end(totals());
    return summary;
  } catch (err) {
    diary.run.warn('restore.stopped', 'Lo que se había restaurado al detenerse', { step: at.step, stats: totals() });
    diary.abort(at.step, err);
    // Whatever it was, what is already written is known.
    if (err instanceof RestoreStopped || at.step === 'read' || at.step === 'parse') throw err;
    throw new RestoreStopped('La restauración se detuvo por un error de Kaniyomi. Lo que ya se había restaurado se conserva', summary, err);
  }
}

async function writeBackup(
  { backup, rejected, damaged }: ReturnType<typeof parseBackup>,
  applySettings: ApplySettings,
  diary: RunLog,
  summary: RestoreSummary,
  at: { step: string },
  noteForSync: (mediaIds: readonly string[]) => void,
): Promise<void> {
  const bridge = rawApi();
  const items: SkippedEntry[] = [];
  let lostRepos = 0;

  const skip = (section: Section, entry: SkippedEntry) => {
    if (section === 'library') summary.skippedTitles++;
    else if (section === 'progress') summary.skippedChapters = ++summary.skippedItems;
    else lostRepos++;
    const list = section === 'library' ? summary.skipped : section === 'progress' ? items : null;
    if (list && list.length < MAX_SKIPPED) list.push({ title: entry.title, source: entry.source, reason: entry.reason });
  };
  /** A row that this device refused. It only stops the restore when no other row could be saved either. */
  const refused = (section: Section, step: string, row: { mediaId?: string; sourceId?: string; title?: string; itemUrl?: string; category?: string }, err: unknown) => {
    if (isDeviceFailure(err)) throw stopped('No se puede escribir en la base de datos de Kaniyomi, así que la restauración se detuvo. Lo que ya se había restaurado se conserva', err);
    diary.failed(step, row, err);
    skip(section, { title: row.title || 'Sin título', source: sourceName(row.sourceId ?? ''), reason: section === 'library' ? 'No se pudo guardar en la biblioteca' : 'No se pudo guardar su progreso' });
  };
  /** The technical cause goes to the log. */
  const stopped = (message: string, err: unknown) => new RestoreStopped(message, summary, err);
  const touched = new Set<string>();
  const touch = (mediaId: string) => {
    if (touched.has(mediaId)) return;
    touched.add(mediaId);
    summary.restoredIds.push(mediaId);
  };

  for (const section of damaged) {
    diary.failed(`${section}-damaged`, {}, 'No es una lista');
    summary.warnings.push(DAMAGED[section]);
  }
  for (const row of rejected) {
    diary.failed(`${row.section}-damaged`, { mediaId: row.mediaId, title: row.title, itemUrl: row.itemUrl }, row.reason);
    skip(row.section, row);
  }

  // Library
  at.step = 'library';
  let readable = true;
  const local = await bridge.getLibrary().catch((err: unknown): LibraryEntry[] => {
    if (isDeviceFailure(err)) throw stopped('No se puede leer la base de datos de Kaniyomi, así que no se restauró nada', err);
    diary.failed('read-library', {}, err);
    readable = false;
    return [];
  });
  summary.libraryWasEmpty = readable && local.length === 0;
  // Before writing any: if the app closes halfway, those written until then are noted.
  noteForSync([...backup.library, ...backup.history, ...backup.progress].map((row) => row.mediaId));

  await restoreCategories(backup, diary, summary, (err) => {
    if (isDeviceFailure(err)) throw stopped('No se puede escribir en la base de datos de Kaniyomi, así que no se restauró nada', err);
  });

  const have = new Map(local.map((l) => [l.mediaId, l.category]));
  let otherCategory = 0;
  const unnamed: string[] = [];
  for (const row of backup.library) {
    const named = Boolean(str(row.title).trim());
    const e = named ? row : { ...row, title: nameFromUrl(row.url) };
    const category = categoryName(e.category);
    const mine = have.get(e.mediaId);
    if (mine !== undefined) {
      summary.existing++;
      touch(e.mediaId);
      if (!category || category === mine) continue;
      if (categoryName(mine)) {
        otherCategory++;
        continue;
      }
      try {
        await bridge.setLibraryCategory(e.mediaId, category);
        have.set(e.mediaId, category);
      } catch (err) {
        refused('library', 'library-category', e, err);
      }
      continue;
    }
    const item: MediaItem = {
      id: e.mediaId,
      sourceId: e.sourceId,
      type: e.type,
      url: e.url,
      title: e.title,
      thumbnailUrl: str(e.thumbnailUrl) || undefined,
      author: str(e.author) || undefined,
      status: (str(e.status) || undefined) as MediaItem['status'],
      headers: e.headers && typeof e.headers === 'object' ? e.headers : undefined,
    };
    try {
      await bridge.addToLibrary(item, category || undefined, copyTime(e.addedAt) || undefined, copyTime(e.lastUpdatedAt) || undefined);
      have.set(e.mediaId, category);
      touch(e.mediaId);
      summary.library++;
      if (!named) {
        unnamed.push(e.title);
        diary.run.warn('restore.title_unnamed', 'Obra sin nombre en la copia: lleva el final de su dirección', { ...sourceContext(e.sourceId), 'media.id': e.mediaId, 'media.title': e.title });
      }
    } catch (err) {
      refused('library', 'library-add', e, err);
    }
  }
  if (otherCategory) summary.warnings.push(otherCategory === 1 ? '1 obra ya estaba en otra categoría y sigue en ella' : `${formatCount(otherCategory)} obras ya estaban en otra categoría y siguen en ella`);

  if (unnamed.length) summary.warnings.push(describeUnnamed(unnamed));

  // Progress: it joins what is here (see `joinProgress`).
  at.step = 'progress';
  const rows = new Map<string, ProgressEntry>();
  for (const raw of [...backup.history, ...backup.progress]) {
    const p: ProgressEntry = {
      mediaId: raw.mediaId,
      sourceId: str(raw.sourceId) || raw.mediaId.split('::').slice(0, -1).join('::'),
      type: raw.type,
      mediaTitle: str(raw.mediaTitle),
      mediaUrl: str(raw.mediaUrl),
      thumbnailUrl: str(raw.thumbnailUrl) || undefined,
      itemUrl: raw.itemUrl,
      itemName: str(raw.itemName),
      itemNumber: num(raw.itemNumber),
      position: num(raw.position),
      total: num(raw.total),
      completed: raw.completed === true,
      updatedAt: copyTime(raw.updatedAt),
      ...(raw.headers && typeof raw.headers === 'object' ? { headers: raw.headers } : {}),
    };
    const k = `${p.mediaId}|${p.itemUrl}`;
    const prev = rows.get(k);
    rows.set(k, prev ? { ...prev, ...joinProgress(prev, p) } : p);
  }
  const mediaIds = [...new Set([...rows.values()].map((p) => p.mediaId))];
  const localProgress = new Map<string, ProgressEntry>();
  for (let i = 0; i < mediaIds.length; i += 8) {
    const chunk = await Promise.all(
      mediaIds.slice(i, i + 8).map((mediaId) =>
        bridge.getProgressForMedia(mediaId).catch((err: unknown): ProgressEntry[] => {
          diary.failed('read-progress', { mediaId }, err);
          return [];
        }),
      ),
    );
    chunk.flat().forEach((p) => localProgress.set(`${p.mediaId}|${p.itemUrl}`, p));
  }
  for (const [k, p] of rows) {
    const mine = localProgress.get(k);
    try {
      if (!mine || addsProgress(mine, p)) {
        await bridge.saveProgress({ ...p, merge: true });
        summary.progress++;
      }
      touch(p.mediaId);
    } catch (err) {
      refused('progress', 'progress', { ...p, title: [p.mediaTitle, p.itemName].filter(Boolean).join(' · ') }, err);
    }
  }

  // Bookmarks and links to trackers. Those of the library first: if they do not all fit, the others are left out.
  at.step = 'bookmarks';
  const byLibrary = <T>(all: Record<string, T>) => Object.entries(all).sort(([a], [b]) => Number(have.has(b)) - Number(have.has(a)));
  const kept = restoreLocal(
    byLibrary((backup.bookmarks ?? {}) as Record<string, string[]>),
    byLibrary(backup.tracking ?? {}).flatMap(([localMediaId, list]) => (Array.isArray(list) ? list.map((b) => ({ ...record(b), localMediaId })) : [])),
  );
  summary.bookmarks = kept.bookmarks;
  summary.trackers = kept.trackers;
  summary.warnings.push(...kept.warnings);

  // External repos
  at.step = 'repositories';
  const repos = await bridge.listExternalRepos().catch((err: unknown): ExternalRepoConfig[] => {
    diary.failed('read-repositories', {}, err);
    return [];
  });
  const urls = new Set(repos.map((r) => r.url));
  for (const r of backup.externalRepos) {
    if (urls.has(r.url)) continue;
    try {
      await bridge.addExternalRepo({ name: r.name, url: r.url, type: r.type });
      urls.add(r.url);
      summary.repos++;
    } catch (err) {
      refused('repositories', 'repository', { itemUrl: r.url }, err);
    }
  }

  // Titles first: they are what the user misses.
  summary.skipped = [...summary.skipped, ...items].slice(0, MAX_SKIPPED);
  summary.skippedUnlisted = summary.skippedTitles + summary.skippedItems - summary.skipped.length;
  if (lostRepos) summary.warnings.push(lostRepos === 1 ? '1 repositorio no se pudo añadir.' : `${formatCount(lostRepos)} repositorios no se pudieron añadir.`);

  // Preferences + portable backend settings
  at.step = 'settings';
  const settings = await restoreAppSettings({ preferences: backup.preferences, settings: backup.settings }, applySettings);
  summary.preferences = settings.preferences;
  summary.settings = settings.settings;
  summary.warnings.push(...settings.warnings);
}

/** Name of a category; empty for the default one, which is not a category. */
const categoryName = (v: unknown): string => {
  const name = str(v).trim();
  return name === 'Default' || name === 'Por defecto' ? '' : name;
};

/** Those of a copy, in their order. Copies of older versions only say which one each title has. */
function namedCategories(backup: Pick<KaniyomiBackup, 'categories' | 'library'>): Map<string, { type: MediaType; name: string; hidden: boolean }> {
  const found = new Map<string, { type: MediaType; name: string; hidden: boolean }>();
  const add = (type: unknown, rawName: unknown, hidden: boolean) => {
    const name = categoryName(rawName);
    if (name && (type === 'manga' || type === 'anime') && !found.has(`${type}|${name}`)) found.set(`${type}|${name}`, { type, name, hidden });
  };
  for (const c of [...(backup.categories ?? [])].map(record).sort((a, b) => num(a.sortOrder) - num(b.sortOrder))) add(c.type, c.name, c.hidden === true);
  for (const e of backup.library) add(e.type, e.category, false);
  return found;
}

/** Adds the categories that are missing, after those that are here. */
async function restoreCategories(backup: KaniyomiBackup, diary: RunLog, summary: RestoreSummary, stopIfDevice: (err: unknown) => void): Promise<void> {
  const bridge = rawApi();
  const wanted = namedCategories(backup);
  if (!wanted.size) return;
  const here = await bridge.listCategories().catch((err: unknown): CategoryEntry[] => {
    diary.failed('read-categories', {}, err);
    return [];
  });
  for (const c of here) wanted.delete(`${c.type}|${c.name}`);
  let lost = 0;
  for (const { type, name, hidden } of wanted.values()) {
    try {
      const created = await bridge.createCategory({ name, type });
      summary.categories++;
      if (hidden) await bridge.updateCategory({ id: created.id, hidden });
    } catch (err) {
      stopIfDevice(err);
      diary.failed('category', { category: name }, err);
      lost++;
    }
  }
  if (lost) summary.warnings.push(lost === 1 ? 'No se pudo restaurar una categoría' : `No se pudieron restaurar ${formatCount(lost)} categorías`);
}
