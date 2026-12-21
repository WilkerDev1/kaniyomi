/**
 * Ajustes → Sincronización: Kaniyomi Sync account and server, what travels between devices, and
 * the Suwayomi and Anime bridges. The HTTP side lives in `@/lib/socialClient`; this file adds the choice of
 * what to sync, the round with the server (rules in `@/lib/syncResolver`) and the automatic sync
 * (`startAutoSync`, started by `SettingsView.tsx`).
 */
import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent, type ReactNode } from 'react';
import { CircleCheck, RefreshCw } from 'lucide-react';
import type { AnimeBridgeStatus, ExtensionMeta, ExternalRepoExtension, LibraryEntry, ProgressEntry, RowResult, SourceOrigin } from '@shared/types';
import { clearSyncInterventions, openSyncInterventions, publishSyncInterventions, useSyncInterventions } from '@/components/SyncInterventionModal';
import { M3Button, M3Dialog } from '@/components/m3';
import { OutlinedField } from '@/components/social/SocialBits';
import { api, errorMessage, hasDesktopBridge, onProgressSaved, rawApi, syncAccount } from '@/lib/api';
import { cn } from '@/lib/cn';
import { connection } from '@/lib/connection';
import { log } from '@/lib/diagnostics';
import { formatCount, formatRelative, hostOf } from '@/lib/format';
import { closeMigration, loadBackupSourceNames } from '@/lib/migration';
import { followMigrations, type FollowInput } from '@/lib/migrationFollow';
import { logReconciled, startRunLog, statusOf, type RunLog } from '@/lib/runLog';
import { isBackgroundCut, throughCuts } from '@/lib/sourceHealth';
import { onStorageFailure, writeStored } from '@/lib/storage';
import { LOG_KEY, MARKS_KEY, bringCategoriesBack, clearLibraryFor, joinLibrary, keepWithLibrary, libraryOfAnother, ownLibrary, ownsLibrary } from '@/lib/syncOwner';
import { cleanLibraryEntry, cleanProgressEntry, cleanRows, type LeftOutRow } from '@/lib/syncRows';
import { OLD_SERVER_LIMITS, UPLOAD_LIMITS, uploadPlan } from '@/lib/syncUpload';
import {
  AccountChangedError,
  DEFAULT_ANIME_BRIDGE_URL,
  DEFAULT_SUWAYOMI_URL,
  DEFAULT_SYNC_SERVER_URL,
  LAN_SUWAYOMI_URL,
  SocialApiError,
  animeBridgeAccess,
  animeBridgeTokenFor,
  checkServerHealth,
  collectLocalSyncData,
  fetchMe,
  fetchSnapshot,
  getDeviceId,
  getServerUrl,
  getSession,
  isOfflineError,
  isSuwayomiBridgeUrl,
  login,
  mustBeSignedInAs,
  normalizeServerUrl,
  setServerUrl,
  subscribeSocial,
  suwayomiTokenFor,
  syncPeer,
  useSocial,
  type SyncPeer,
} from '@/lib/socialClient';
import {
  BASELINE_KEY,
  appliedLedgerSize,
  buildSyncBaseline,
  changesSoFar,
  claimMigrations,
  createSyncClock,
  databaseTurn,
  isChangeWaiting,
  isHistoryOp,
  progressKey,
  pruneAppliedLedger,
  queuePendingOps,
  readAppliedLedger,
  readPendingOps,
  readSnoozedInterventions,
  readTombstones,
  reconcileSyncState,
  recordAppliedLibrary,
  recordAppliedProgress,
  restoreLeft,
  restoredIds,
  saveAppliedLedger,
  saveSentMigrations,
  saveTombstones,
  unsentMigrations,
  type AppliedLedger,
  type AutoResolution,
  type PendingOp,
  type RemoteSyncState,
  type SourceContext,
  type SyncBaseline,
  type SyncInterventionItem,
  type SyncPlan,
  type SyncProgressEntry,
  type SyncReconcileResult,
} from '@/lib/syncResolver';
import { loadRepoEntries } from '@/views/ExtensionsView';
import { Row, Spinner } from './kit';
import { createBackup } from './backups';
import { group, type ScreenDef, type SettingsCtx } from './model';

/* ───────────── store ───────────── */

const PREFS_KEY = 'kaniyomi:sync.prefs';
const TOKEN_KEY = 'kaniyomi:sync.suwayomiToken';

export interface SyncPrefs {
  /** Syncs on its own as things change. Off until the user asks for it: it also feeds their activity. */
  auto: boolean;
  library: boolean;
  history: boolean;
}

interface SyncState {
  prefs: SyncPrefs;
  syncing: boolean;
  /** Result of the last «Sincronizar ahora» of this session. */
  outcome: { ok: boolean; text: string } | null;
  /** Last one of this session; `readMarks` has the ones before. */
  lastSyncAt: number;
  /** Why the automatic sync is waiting to try again. */
  syncError: string | null;
  /** The server no longer syncs with this version: nothing is lost, it goes on after updating. */
  outdated: boolean;
  /** The user has been told, here or in the notice of `App`: once per run is enough. */
  toldOutdated: boolean;
  /** The library here is of another account: nothing is synced until the user says what to do with it (`settleLibrary`). */
  otherLibrary: OtherLibrary | null;
  /** The question is on screen. */
  asking: boolean;
  /** What was decided without asking, newest first. */
  log: AutoResolution[];
}
export interface OtherLibrary {
  /** The account that has signed in. */
  account: string;
  username: string;
  /** Whose library it is, when it is known. */
  owner?: string;
  titles: number;
}

function read<T>(key: string): T | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') as T | null;
  } catch {
    return null;
  }
}
let state: SyncState = {
  prefs: { auto: false, library: true, history: true, ...read<Partial<SyncPrefs>>(PREFS_KEY) },
  syncing: false,
  outcome: null,
  lastSyncAt: 0,
  syncError: null,
  outdated: false,
  toldOutdated: false,
  otherLibrary: null,
  asking: false,
  log: read<AutoResolution[]>(LOG_KEY) ?? [],
};
const listeners = new Set<() => void>();
const update = (patch: Partial<SyncState>) => {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
const getState = () => state;
export const getSyncState = getState;

export const useSyncState = () => useSyncExternalStore(subscribe, getState, getState);

export const setToldOutdated = (): void => void (state.toldOutdated || update({ toldOutdated: true }));

function setSyncPrefs(patch: Partial<SyncPrefs>): void {
  const prefs = { ...state.prefs, ...patch };
  writeStored(PREFS_KEY, prefs);
  retryNow();
  lastSeen = null; // the half just switched on has to be compared again
  update({ prefs, syncError: null });
  if (prefs.auto) void autoSync();
}

/* ───────────── per-account memory ───────────── */

/**
 * Library as this device last agreed it with the server. Without it a title removed here would come
 * back with the next sync, and a change of category (which keeps its date) would go unnoticed.
 */
interface Baseline {
  account: string;
  entries: SyncBaseline;
}
/** Each half has its own date: one that was switched off until now has never been synced. */
interface SyncMarks {
  library?: number;
  history?: number;
}

const currentAccount = () => syncAccount() ?? '';
const readBaseline = (account: string) => {
  const b = read<Baseline>(BASELINE_KEY);
  return b?.entries && b.account === account ? b.entries : null;
};
const readMarks = (account: string): SyncMarks => read<Record<string, SyncMarks>>(MARKS_KEY)?.[account] ?? {};

const LOG_SIZE = 50;

function addToLog(entries: readonly AutoResolution[]): void {
  // Equivalent sources are found again by every sync; one line each is enough.
  const known = new Set(state.log.filter((l) => l.kind === 'source-mapped').map((l) => l.message));
  const fresh = entries.filter((e) => !known.has(e.message));
  if (!fresh.length) return;
  const log = [...fresh, ...state.log].slice(0, LOG_SIZE);
  writeStored(LOG_KEY, log);
  update({ log });
}

/* ───────────── popups ───────────── */

let watching = false;
let heldBack: readonly SyncInterventionItem[] | null = null;

function publish(items: readonly SyncInterventionItem[]): void {
  if (watching) heldBack = items;
  else publishSyncInterventions(items);
}

/** Nothing the automatic sync finds interrupts a chapter or an episode: it waits until it is closed. */
export function setSyncWatching(open: boolean): void {
  watching = open;
  if (open || !heldBack) return;
  const items = heldBack;
  heldBack = null;
  publishSyncInterventions(items);
}

/* ───────────── sync ───────────── */

/** What `resolveCrossDeviceSource` needs to know about this device. */
export async function sourceContextFor(extensions: readonly ExtensionMeta[]): Promise<SourceContext> {
  const [info, settings] = await Promise.all([api().getAppInfo(), api().getSettings()]);
  const { suwayomiEnabled, suwayomiUrl, animeBridgeEnabled, animeBridgeUrl } = settings;
  const suwayomiToken = suwayomiTokenFor(suwayomiUrl) || customSuwayomiToken(suwayomiUrl);
  const suwayomiBlocked = isSuwayomiBridgeUrl(suwayomiUrl) && !suwayomiToken ? 'login' : undefined;
  const access = animeBridgeAccess(animeBridgeUrl);
  // The bridges of a Kaniyomi server are not asked without a session: they would only answer 401.
  // With no sources listed, either the server has none or it does not answer.
  const online = async (origin: SourceOrigin, test: () => Promise<{ ok: boolean }>) =>
    extensions.some((e) => e.sourceOrigin === origin) || (await test().catch(() => ({ ok: false }))).ok;
  const [suwayomiOnline, animeBridgeOnline] = await Promise.all([
    suwayomiEnabled && !suwayomiBlocked ? online('suwayomi', () => api().testSuwayomiConnection(suwayomiUrl, suwayomiToken)) : undefined,
    animeBridgeEnabled && access !== 'login' ? online('aniyomi-bridge', () => api().testAnimeBridge(animeBridgeUrl, animeBridgeTokenFor(animeBridgeUrl))) : undefined,
  ]);
  return {
    isAndroid: /android/i.test(info.platform),
    suwayomiEnabled,
    suwayomiOnline,
    suwayomiBlocked,
    animeBridgeEnabled,
    animeBridgeOnline,
    animeBridgeBlocked: access === 'ok' ? undefined : access,
  };
}

/** Said once: it is the same at every sync, until the row changes. */
const saidLeftOut = new Set<string>();
function sayLeftOut(diary: RunLog, rows: readonly LeftOutRow[]): void {
  for (const { list, mediaId, title, itemUrl, reason } of rows) {
    const key = `${list}|${mediaId}|${itemUrl}|${title}`;
    if (saidLeftOut.has(key)) continue;
    saidLeftOut.add(key);
    diary.run.warn('sync.row_left_out', `Un dato dañado se queda en este dispositivo sin sincronizar (${list})`, { 'media.id': mediaId, 'media.title': title, 'item.url': itemUrl, reason });
  }
}

interface Received {
  library: number;
  moved: number;
  progress: number;
  removed: number;
}

/** A migration or a restore asked for its turn while a round was writing. Not a failure. */
class GivesWay extends Error {}
/** Rows written before giving way again: a mass migration must not stop the download for good. */
const LEAST_ROWS = 200;

/** «Borrar historial» on another device may delete tens of thousands. */
const DELETED_AT_ONCE = 1_000;

/** Rows per call to the core: one call per row takes minutes with a large library, as each one waits for the screen. */
const WRITTEN_AT_ONCE = 200;
const inBatches = <T,>(rows: readonly T[]): T[][] => Array.from({ length: Math.ceil(rows.length / WRITTEN_AT_ONCE) }, (_, i) => rows.slice(i * WRITTEN_AT_ONCE, (i + 1) * WRITTEN_AT_ONCE));

/** A row the local database refuses does not stop the rest. */
async function attempt<T>(diary: RunLog, step: string, item: Parameters<RunLog['failed']>[1], job: () => Promise<T>): Promise<{ value: T } | null> {
  try {
    return { value: await job() };
  } catch (err) {
    diary.failed(step, item, err);
    return null;
  }
}

/**
 * Writes the plan in this device's database. `rawApi()` on purpose: none of this is new reading, so
 * trackers must not hear about it, nor are the deletions new ones. `still` throws when it must stop: the next
 * round goes on from what is written. `got` counts it.
 */
async function applyPlan(still: () => void, plan: SyncPlan['local'], before: readonly ProgressEntry[], applied: { ledger: AppliedLedger; dirty: boolean; clockIsSlow: boolean }, got: Received, diary: RunLog): Promise<void> {
  const bridge = rawApi();
  const rows: Array<{ saved: ProgressEntry; original: ProgressEntry }> = [];
  const added: Array<{ saved: LibraryEntry; original: LibraryEntry }> = [];
  const stampBefore = new Map(before.map((p) => [progressKey(p), p.updatedAt]));
  const write = <T,>(step: string, item: Parameters<RunLog['failed']>[1], job: () => Promise<T>) => {
    still();
    return attempt(diary, step, item, job);
  };
  /** Writes many rows; those refused are noted and come back without `saved`. */
  const writeRows = async <I, T>(step: string, batch: readonly I[], describe: (row: I) => Parameters<RunLog['failed']>[1], job: (batch: readonly I[]) => Promise<Array<RowResult<T>>>): Promise<Array<{ row: I; saved?: T }>> => {
    if (!batch.length) return [];
    batch.forEach(still);
    const answers = await job(batch).catch((err: unknown) => batch.map((): RowResult<T> => ({ error: errorMessage(err) })));
    return batch.map((row, i) => {
      const { saved, error } = answers[i] ?? { error: 'Sin respuesta' };
      if (saved === undefined) diary.failed(step, describe(row), new Error(error));
      return { row, saved };
    });
  };
  try {
    for (const category of plan.createCategories) await write('category', { category: category.name }, () => bridge.createCategory(category));
    // Before adding titles: saving progress also moves the date of the ones already in the library.
    for (const batch of inBatches(plan.saveProgress)) {
      // The core keeps `updatedAt`, unless the stored row is newer. When that row is the one this
      // plan was made from (a clock that ran ahead), the merged version still has to win.
      const save = (originals: readonly SyncProgressEntry[], reset: boolean) =>
        writeRows('progress', originals, (p) => ({ ...p, title: p.mediaTitle }), (all) =>
          bridge.saveProgressRows(all.map(({ resetAt: _reset, deviceId: _device, ...entry }) => ({ ...entry, reset }))),
        );
      const refused = ({ row, saved }: { row: ProgressEntry; saved?: ProgressEntry }) => Boolean(saved && saved.updatedAt > row.updatedAt && saved.updatedAt === stampBefore.get(progressKey(row)));
      const note = (written: ReadonlyArray<{ row: ProgressEntry; saved?: ProgressEntry }>) => {
        for (const { row, saved } of written) {
          if (!saved || saved.position !== row.position || saved.completed !== row.completed) continue; // read again meanwhile
          rows.push({ saved, original: row });
          got.progress++;
        }
      };
      const first = await save(batch, false);
      // Before trying again, which may stop here.
      note(first.filter((r) => !refused(r)));
      note(await save(first.filter(refused).map((r) => r.row), true));
    }
    // Only the rows that were read: a chapter opened meanwhile stays, and goes up with the next round.
    const gone = plan.deleteProgress.flatMap((p) => {
      const stamp = stampBefore.get(progressKey(p));
      return stamp === undefined ? [] : [[p.mediaId, p.itemUrl, stamp] as const];
    });
    for (let i = 0; i < gone.length; i += DELETED_AT_ONCE) {
      await write('progress-delete', { mediaId: gone[i][0], itemUrl: gone[i][1] }, () => bridge.deleteProgressRows(gone.slice(i, i + DELETED_AT_ONCE)));
    }
    for (const batch of inBatches(plan.addToLibrary)) {
      // With the dates of the account: a title is not new because this device just got it.
      const written = await writeRows('library-add', batch, (e) => e, (all) =>
        bridge.addLibraryRows(
          all.map(({ mediaId: id, sourceId, type, url, title, thumbnailUrl, author, status, headers, category, addedAt, lastUpdatedAt }) => ({
            item: { id, sourceId, type, url, title, thumbnailUrl, author, status, headers },
            category: category || undefined,
            addedAt,
            lastUpdatedAt,
          })),
        ),
      );
      for (const { row, saved } of written) {
        if (!saved) continue;
        added.push({ saved, original: row });
        got.library++;
      }
    }
    for (const { mediaId, category } of plan.setCategory) {
      if (await write('library-category', { mediaId, category }, () => bridge.setLibraryCategory(mediaId, category))) got.moved++;
    }
    for (const mediaId of plan.removeFromLibrary) {
      if (await write('library-remove', { mediaId }, () => bridge.removeFromLibrary(mediaId))) got.removed++;
    }
  } finally {
    // Also after an interruption: rows without their original date would look like new reading.
    const { ledger, dirty, clockIsSlow } = applied;
    if (rows.length || added.length || dirty) saveAppliedLedger(recordAppliedProgress(recordAppliedLibrary(ledger, added), rows, clockIsSlow));
  }
}

/** Changes waiting to be uploaded, without those of a half that is switched off. */
const pendingOpsOf = (account: string): PendingOp[] =>
  readPendingOps(account).filter((op) => {
    const half = op.kind === 'restored' || op.kind === 'joined' ? op.half : isHistoryOp(op) ? 'history' : 'library';
    return half ? state.prefs[half] : state.prefs.library || state.prefs.history;
  });

/**
 * Titles whose progress could not be read in the last round. What a migration or a restore brought to them waits in
 * the queue: confirming it would leave those rows without protection once they can be read again.
 */
let unread: ReadonlySet<string> = new Set();
const waitsForRow = (op: PendingOp) =>
  op.kind === 'progress-carried' ? unread.has(op.mediaId) : op.kind === 'restored' && op.half === 'history' && restoredIds(op).every((id) => unread.has(id));

/** Library as it was after the last sync; null until the first one of this session. */
let lastSeen: string | null = null;
let progressDirty = false;
const fingerprint = (library: readonly LibraryEntry[]) => library.map((e) => `${e.mediaId}|${e.lastUpdatedAt}|${e.category}`).sort().join('\n');

/** Pushes and syncs never overlap. */
let queue: Promise<unknown> = Promise.resolve();
function enqueue<T>(job: () => Promise<T>): Promise<T> {
  const run = queue.then(job);
  queue = run.catch(() => undefined);
  return run;
}

type Trigger = 'manual' | 'auto';
const isOutdated = (err: unknown) => err instanceof SocialApiError && err.outdated;

/** What a round asks the sources and the repositories, which may take a while. */
interface Surroundings {
  extensions: ExtensionMeta[];
  context?: SourceContext;
  catalog?: ExternalRepoExtension[];
}

/** What a round keeps when it starts again. */
interface Known {
  surroundings?: Surroundings;
  /** Written so far, also by the attempts that gave way. */
  got: Received;
  /** Decided and asked by those attempts: with their rows already here, the next one does not find it again. */
  decided: AutoResolution[];
  asked: SyncInterventionItem[];
}
/** The questions of earlier attempts whose titles are still here, and those of the last one. */
function allAsked(earlier: readonly SyncInterventionItem[], { interventions, mergedLibrary, mergedProgress }: SyncReconcileResult): SyncInterventionItem[] {
  const library = new Set(mergedLibrary.map((e) => e.mediaId));
  const progress = new Set(mergedProgress.map(progressKey));
  // The other kinds do not depend on what is written here: the last attempt finds them again.
  const open = earlier.filter((i) => (i.kind === 'progress-conflict' ? progress.has(progressKey(i.local)) : i.kind === 'duplicate-title' && library.has(i.local.mediaId) && library.has(i.remote.mediaId)));
  return [...new Map([...open, ...interventions].map((i) => [i.id, i])).values()];
}

/**
 * A backup restored, or a title migrated, while the round was reading or writing makes it start again. The second time
 * it reads and writes in its own turn, or a mass migration would never let it end, and gives way only after a while. By
 * then it only has local things to do: it already knows its surroundings.
 */
async function wholeRound(peer: SyncPeer, trigger: Trigger) {
  const known: Known = { got: { library: 0, moved: 0, progress: 0, removed: 0 }, decided: [], asked: [] };
  for (;;) {
    const done = await syncRound(peer, trigger, known);
    if (done) return done;
  }
}

class OtherLibraryError extends Error {
  constructor() {
    super('Elige primero qué hacer con la biblioteca de este dispositivo.');
    this.name = 'OtherLibraryError';
  }
}

/** Stops before anything of one account goes to another one. An automatic sync asks once, «Sincronizar ahora» every time. */
async function mustOwnLibrary(peer: SyncPeer, trigger: Trigger): Promise<void> {
  const other = await libraryOfAnother(peer);
  mustBeSignedInAs(peer);
  if (!other) {
    if (state.otherLibrary && !settling) update({ otherLibrary: null, asking: false });
    return;
  }
  const first = !state.otherLibrary;
  if (first) log.info('sync', 'sync.other_library', 'La biblioteca de este dispositivo es de otra cuenta: no se sincroniza hasta que el usuario elija', { reason: trigger, count: other.titles });
  if (first || trigger === 'manual') {
    update({ otherLibrary: { account: peer.account, username: getSession()?.user.username ?? '', owner: other.owner.username, titles: other.titles }, asking: true });
  }
  throw new OtherLibraryError();
}

/** The answer is being applied: the question stays on screen until the library is here. */
let settling = false;
export const dismissOtherLibrary = (): void => update({ asking: false });

/**
 * The answer: `replace` leaves only what the account has, `join` puts both together in it. Then it syncs. Throws if it
 * could not get that far: then it can be asked again.
 */
export async function settleLibrary(how: 'replace' | 'join'): Promise<{ ok: boolean; text: string }> {
  log.breadcrumb('user', how === 'replace' ? 'Usar solo lo de esta cuenta' : 'Unir las dos bibliotecas');
  const peer = syncPeer();
  if (!peer || peer.account !== state.otherLibrary?.account) throw new AccountChangedError();
  settling = true;
  try {
    await enqueue(async () => {
      if (how === 'join') return joinLibrary(peer);
      // Nothing is removed until it is known that there is something to put in its place, and a way back.
      await throughCuts(() => fetchSnapshot(peer));
      await createBackup('switch');
      closeMigration(); // it would bring titles that are gone to the new library
      await clearLibraryFor(peer);
    });
    lastSeen = null;
    heldBack = null;
    clearSyncInterventions();
    const done = await runFullSync();
    update({ otherLibrary: null, asking: false });
    return done;
  } finally {
    settling = false;
  }
}

/** A round, and another one if it found something read in titles that are other ones now. */
async function syncAll(trigger: Trigger): ReturnType<typeof wholeRound> {
  const peer = syncPeer();
  if (!peer) throw new Error('Inicia sesión para sincronizar.');
  await mustOwnLibrary(peer, trigger);
  keepWithLibrary();
  await bringCategoriesBack(peer).catch((err: unknown) => void log.warn('sync', 'sync.categories_waiting', 'No se pudo recuperar el orden de las categorías: se intentará en la próxima sincronización', undefined, err));
  const first = await wholeRound(peer, trigger);
  if (!(await followMigrations({ ...first.follow, manual: trigger === 'manual', peer }))) return first;
  const second = await wholeRound(peer, trigger);
  const sum = (key: keyof Received) => first[key] + second[key];
  return { ...second, library: sum('library'), moved: sum('moved'), progress: sum('progress'), removed: sum('removed'), remembered: first.remembered && second.remembered };
}

/**
 * One round with the server, in the order of `docs/SYNC_EDGE_CASES.md` §7: read, reconcile, write
 * here, upload, confirm, ask. Any step may fail: the next round starts over with the same result.
 * Null when a backup was restored, or a title migrated, before it wrote everything: what it had read is old. It is all for `peer`: if another
 * account signs in, it stops where it is, with the queue as it was.
 */
async function syncRound(peer: SyncPeer, trigger: Trigger, known: Known): Promise<Received & { pending: number; damaged: number; remembered: boolean; follow: Omit<FollowInput, 'manual' | 'peer'> } | null> {
  const { account } = peer;
  const { library: withLibrary, history: withHistory } = state.prefs;
  const sameAccount = () => mustBeSignedInAs(peer);
  sameAccount();

  const start = () => startRunLog('sync', 'Sincronización iniciada', { reason: trigger });
  // An automatic sync without a connection is tried again every minute: only a line, not a whole run.
  let diary = trigger === 'manual' ? start() : null;
  let snapshot: Awaited<ReturnType<typeof fetchSnapshot>>;
  try {
    snapshot = await fetchSnapshot(peer);
  } catch (err) {
    if (isOutdated(err)) {
      log.warn('sync', 'sync.outdated', 'El servidor pide una versión más reciente de Kaniyomi: la sincronización queda en pausa', { step: 'download', reason: trigger, 'http.status_code': statusOf(err) });
      diary?.run.end('failed', { step: 'download' });
    } else if (diary) diary.abort('download', err);
    else {
      const level = isBackgroundCut(err) ? 'info' : !isOfflineError(err) ? 'error' : state.syncError === null ? 'warn' : 'info';
      log[level]('sync', 'sync.failed', 'La sincronización automática no pudo leer el servidor', { step: 'download', 'http.status_code': statusOf(err) }, err);
    }
    throw err;
  }
  sameAccount();
  ownLibrary(peer); // before anything is mixed
  diary ??= start();
  let step = 'read';
  const startedAt = Date.now();
  progressDirty = false;
  // What this device remembers of the sync may not fit in the storage of a huge library: then the
  // next one starts from old data, so this one did not end well.
  const forgotten = new Set<string>();
  const stopListening = onStorageFailure((key, err) => {
    if (!key.startsWith('kaniyomi:sync.') || forgotten.has(key)) return;
    forgotten.add(key);
    diary.failed(`storage-${key.slice('kaniyomi:sync.'.length)}`, {}, err);
  });
  try {
    const damaged = new Set<string>();
    const leftOut: LeftOutRow[] = [];
    const alone = known.surroundings;
    /** Reads, reconciles and writes here. Null when what it read is old. */
    const inDatabase = async () => {
      const readingSince = Date.now();
      step = 'read';
      damaged.clear();
      leftOut.length = 0;
      let historyCut = false;
      const changesBefore = changesSoFar();
      // One that is writing right now is read whole.
      if (!alone) await databaseTurn(async () => undefined);
      sameAccount();
      // Before the database: a migration writes its record after the new title, so one read here is complete.
      if (withLibrary) claimMigrations(account);
      const migrations = withLibrary ? unsentMigrations(account) : undefined;
      const [found, categories, extensions] = await Promise.all([
        collectLocalSyncData((what, err, mediaId) => {
          if (mediaId) damaged.add(mediaId);
          historyCut ||= what === 'history';
          diary.failed(`read-${what}`, { mediaId }, err);
        }),
        rawApi()
          .listCategories()
          .catch((err: unknown) => void diary.failed('read-categories', {}, err)),
        alone?.extensions ??
          api()
            .listExtensions()
            .catch((err: unknown): ExtensionMeta[] => {
              diary.failed('read-extensions', {}, err);
              return [];
            }),
      ]);
      const data = {
        ...found,
        library: cleanRows('biblioteca', found.library, cleanLibraryEntry, leftOut),
        progress: cleanRows('progreso', found.progress, cleanProgressEntry, leftOut),
      };
      // After the database: a migration queues what it is about to write before writing it.
      const ops = pendingOpsOf(account);
      if (historyCut) {
        // Only the titles of the library were read one by one.
        const here = new Set(data.library.map((l) => l.mediaId));
        for (const op of ops) {
          const ids = op.kind === 'progress-carried' ? [op.mediaId] : op.kind === 'restored' ? restoredIds(op) : [];
          for (const id of ids) if (!here.has(id)) damaged.add(id);
        }
      }
      unread = damaged;
      sameAccount();

      // A half that is switched off is left out on both sides, so nothing in it looks missing.
      const local = {
        library: withLibrary ? data.library : [],
        progress: withHistory ? data.progress : [],
        categories: withLibrary ? categories : undefined,
        tombstones: withLibrary ? readTombstones(account) : [],
      };
      const remote: RemoteSyncState = {
        library: withLibrary ? snapshot.library : [],
        progress: withHistory ? snapshot.progress : [],
        deletedMediaIds: withLibrary ? snapshot.deletedMediaIds : [],
        migrations: snapshot.migrations,
        serverTime: snapshot.serverTime,
      };
      const { skewed, offset } = createSyncClock(Date.now(), snapshot.serverTime);
      const clockIsSlow = skewed && offset > 0;
      const noted = readAppliedLedger();
      // A row that could not be read still needs its note.
      const ledger = damaged.size || historyCut ? noted : pruneAppliedLedger(noted, data, clockIsSlow);
      const marks = readMarks(account);
      const baseline = withLibrary ? readBaseline(account) : null;
      const context = alone ? alone.context : withLibrary ? ((await sourceContextFor(extensions).catch((err: unknown) => void diary.failed('source-context', {}, err))) ?? undefined) : undefined;
      const backupNames = [...local.library, ...(remote.library ?? [])].some((e) => e.sourceId.startsWith('backup:')) ? await loadBackupSourceNames() : undefined;
      step = 'reconcile';
      const reconcile = (catalog = alone?.catalog) =>
        reconcileSyncState(local, remote, {
          // Deletions depend on this date, so the library's one rules.
          lastSyncAt: withLibrary ? marks.library : marks.history,
          baseline,
          applied: ledger,
          pendingOps: ops,
          migrations,
          deviceId: getDeviceId(),
          installedExtensions: extensions,
          context: context && { ...context, catalog, backupNames },
          snoozed: readSnoozedInterventions(),
        });
      let result = reconcile();
      let catalog: ExternalRepoExtension[] | undefined;
      // The repositories are large: they are only read when a source has no obvious equivalent.
      if (!alone && result.interventions.some((i) => i.kind === 'missing-extension')) {
        catalog = await loadRepoEntries().catch((err: unknown): ExternalRepoExtension[] => {
          diary.failed('repositories', {}, err);
          return [];
        });
        if (catalog.length) result = reconcile(catalog);
        sameAccount();
      }

      logReconciled(diary, result);

      step = 'apply';
      // With the dates as they are in the database, whatever was put right.
      const apply = async (): Promise<boolean> => {
        // In its own turn it writes at least as long as it took to read, which has to be done again after giving way.
        const until = alone ? 2 * Date.now() - readingSince : 0;
        let rows = 0;
        const still = () => {
          sameAccount();
          if (isChangeWaiting() && (!alone || (rows >= LEAST_ROWS && Date.now() >= until))) throw new GivesWay();
          rows++;
        };
        try {
          await applyPlan(still, result.plan.local, found.progress, { ledger, dirty: appliedLedgerSize(ledger) < appliedLedgerSize(noted), clockIsSlow }, known.got, diary);
          return true;
        } catch (err) {
          if (!(err instanceof GivesWay)) throw err;
          known.decided.push(...result.autoResolved);
          known.asked.push(...result.interventions);
          return false;
        }
      };
      const whole = alone ? await apply() : await databaseTurn(async () => changesSoFar() === changesBefore && apply());
      if (!whole && !alone) known.surroundings = { extensions, context, catalog };
      return whole ? { data, ops, local, remote, marks, baseline, extensions, result } : null;
    };
    let written = await (alone ? databaseTurn(inDatabase) : inDatabase());
    // Behind whoever was waiting, with the same answer of the server: what it has not read here is only in this device.
    while (alone && !written) written = await databaseTurn(inDatabase);
    if (!written) {
      diary.run.end('partial', { step, received: { ...known.got }, reason: 'Se restauró un respaldo o se migró una obra mientras tanto: empieza de nuevo' });
      return null;
    }
    const { got } = known;
    const { data, ops, local, remote, marks, baseline, extensions, result } = written;
    const repos = withLibrary ? data.externalRepos : [];
    if (withLibrary) {
      const here = new Set(repos.map((r) => r.url));
      const deleted = new Set((snapshot.deletedRepoIds ?? []).map((r) => r.id));
      for (const { id, name, url, type } of snapshot.externalRepos ?? []) {
        sameAccount();
        if (!here.has(url) && !deleted.has(id)) await attempt(diary, 'repository', { itemUrl: url }, () => rawApi().addExternalRepo({ name, url, type }));
      }
    }
    // Read before uploading: what the user changes from here on belongs to the next round.
    const stored = await rawApi().getLibrary();
    sameAccount();

    const there = new Set((snapshot.externalRepos ?? []).map((r) => r.url));
    const externalRepos = repos.filter((r) => !there.has(r.url));
    const { push } = result.plan;
    step = 'upload';
    if (push.library.length || push.progress.length || push.deletedMediaIds.length || push.migrations.length || externalRepos.length) {
      const refused = await uploadPlan(peer, push, externalRepos, getDeviceId(), snapshot.migrations ? UPLOAD_LIMITS : OLD_SERVER_LIMITS).catch((err: unknown) => {
        // Too many rows for the server or the connection: how much was sent tells.
        diary.run.warn(
          'sync.upload_failed',
          'La subida no terminó',
          {
            step,
            'http.status_code': statusOf(err),
            stats: {
              library: push.library.length,
              progress: push.progress.length,
              deleted: push.deletedMediaIds.length,
              repositories: externalRepos.length,
              chars: err instanceof SocialApiError ? err.sentChars : undefined,
            },
          },
          err,
        );
        throw err;
      });
      sameAccount();
      leftOut.push(...refused);
    }

    sayLeftOut(diary, leftOut);
    step = 'confirm'; // from here on it does not wait for anything
    const left = ops.flatMap((op) => restoreLeft(op, { library: withLibrary, history: withHistory, unread: damaged }));
    queuePendingOps(left, ops.filter((op) => !waitsForRow(op)));
    if (withLibrary) {
      if (snapshot.migrations) saveSentMigrations(account, [...snapshot.migrations, ...push.migrations]);
      // Those this round took into account go on with the date agreed for them, those that came later with their own.
      const had = new Set(local.library.map((e) => e.mediaId));
      const settled = new Set(local.tombstones.flatMap((t) => (had.has(t.mediaId) ? [] : [`${t.mediaId}|${t.deletedAt}`])));
      const late = readTombstones(account).filter((t) => t.deletedAt >= startedAt && !settled.has(`${t.mediaId}|${t.deletedAt}`));
      const lateIds = new Set(late.map((t) => t.mediaId));
      saveTombstones([...result.tombstones.filter((t) => !lateIds.has(t.mediaId)), ...late], account);
      const agreed = new Map(result.mergedLibrary.map((e) => [e.mediaId, e.category]));
      const entries = buildSyncBaseline(
        stored.flatMap((e) => (agreed.has(e.mediaId) ? [{ ...e, category: agreed.get(e.mediaId) ?? e.category }] : [])),
        result.unsettledMediaIds,
        baseline,
      );
      writeStored(BASELINE_KEY, { account, entries } satisfies Baseline);
    }
    writeStored(MARKS_KEY, {
      ...read<Record<string, SyncMarks>>(MARKS_KEY),
      [account]: { ...marks, ...(withLibrary && { library: startedAt }), ...(withHistory && { history: startedAt }) },
    });
    lastSeen = fingerprint(stored);

    const decided = new Map([...result.autoResolved, ...known.decided].map((d) => [`${d.kind}|${d.mediaId ?? d.message}`, d]));
    const asked = allAsked(known.asked, result);
    addToLog([...decided.values()]);
    publish(asked);
    diary.end({
      libraryHere: local.library.length,
      libraryServer: remote.library?.length,
      progressHere: local.progress.length,
      progressServer: remote.progress?.length,
      received: { ...got },
      sent: { library: push.library.length, progress: push.progress.length, deleted: push.deletedMediaIds.length, repositories: externalRepos.length },
      waiting: asked.length,
      autoResolved: result.autoResolved.length,
      leftOut: leftOut.length,
    });
    const follow = {
      follow: result.follow,
      withProgress: new Set([...data.progress, ...result.plan.local.saveProgress].map((p) => p.mediaId)),
      extensions,
      sourceMappings: result.sourceMappings,
    };
    return { ...got, pending: asked.length, damaged: leftOut.length, remembered: !forgotten.size, follow };
  } catch (err) {
    diary.abort(step, err);
    progressDirty = true;
    throw err;
  } finally {
    stopListening();
  }
}

const count = (n: number, one: string, many: string) => `${formatCount(n)} ${n === 1 ? one : many}`;

const appliedListeners = new Set<() => void>();
/** Runs after a sync wrote in the local database. Returns the unsubscribe function. */
export function onSyncApplied(listener: () => void): () => void {
  appliedListeners.add(listener);
  return () => void appliedListeners.delete(listener);
}

/** `asked`: it did not start, because the user has something to decide first, and is already seeing it. */
export async function runFullSync(): Promise<{ ok: boolean; text: string; asked?: true }> {
  if (state.syncing) return { ok: true, text: 'Sincronización en curso' };
  log.breadcrumb('user', 'Sincronizar ahora');
  update({ syncing: true, outcome: null });
  let outcome: { ok: boolean; text: string } = { ok: true, text: 'Todo al día' };
  try {
    const got = await throughCuts(() => enqueue(() => syncAll('manual')));
    const parts = [
      got.library ? count(got.library, 'obra recibida', 'obras recibidas') : '',
      got.moved ? count(got.moved, 'cambio de categoría', 'cambios de categoría') : '',
      got.progress ? count(got.progress, 'avance recibido', 'avances recibidos') : '',
      got.removed ? count(got.removed, 'obra quitada', 'obras quitadas') : '',
      got.pending ? `${formatCount(got.pending)} por revisar` : '',
      got.damaged ? `${count(got.damaged, 'elemento dañado', 'elementos dañados')} sin sincronizar` : '',
      got.remembered ? '' : 'Sin espacio para recordar lo sincronizado: algunos cambios pueden repetirse',
    ].filter(Boolean);
    outcome = { ok: true, text: parts.length ? parts.join(' · ') : 'Todo al día' };
    retryNow();
    update({ outcome, lastSyncAt: Date.now(), syncError: null, outdated: false });
  } catch (e) {
    if (e instanceof OtherLibraryError) return { ok: false, text: e.message, asked: true };
    outcome = { ok: false, text: errorMessage(e) };
    update({ outcome, outdated: isOutdated(e) });
    if (e instanceof SocialApiError && e.unauthorized) void fetchMe().catch(() => undefined); // closes an expired session
  } finally {
    update({ syncing: false });
    // Library and history reload from here, also after a sync that stopped halfway.
    appliedListeners.forEach((l) => l());
  }
  return outcome;
}

/* ───────────── automatic sync ───────────── */

const FIRST_SYNC_MS = 5_000;
const READING_DELAY_MS = 60_000;
const LIBRARY_CHECK_MS = 60_000;
/** Without changes here, how often to look for those of other devices. */
const PULL_EVERY_MS = 15 * 60_000;

// The browser preview runs on demo data, which must never reach a real account.
const canSync = () => hasDesktopBridge() && (state.prefs.library || state.prefs.history) && getSession() !== null;

/**
 * The library here is of this account, which has never finished a sync here: the first one, or the one after a change of
 * account, was cut halfway. The user already asked for it, so it goes on by itself also with the automatic sync off.
 */
export const isArriving = (): boolean => {
  const account = currentAccount();
  return Boolean(account) && ownsLibrary(account) && !Object.keys(readMarks(account)).length;
};

const autoActive = () => canSync() && (state.prefs.auto || isArriving());

async function somethingToSync(): Promise<boolean> {
  if (lastSeen === null || progressDirty || Date.now() - state.lastSyncAt > PULL_EVERY_MS) return true;
  // Those that wait for a damaged row would start a sync every minute.
  if (pendingOpsOf(currentAccount()).some((op) => !waitsForRow(op))) return true;
  return state.prefs.library && fingerprint(await rawApi().getLibrary()) !== lastSeen;
}

/** After a failure each attempt waits twice as long as the one before, up to this. */
const MAX_RETRY_MS = 30 * 60_000;
/** With an app the server no longer accepts, only an update (or a change of mind on the server) helps. */
const OUTDATED_RETRY_MS = 60 * 60_000;
let failures = 0;
let retryAt = 0;
/** The next attempt does not wait: something that could have been the reason has changed. */
function retryNow(): void {
  failures = 0;
  retryAt = 0;
}
function postpone(outdated: boolean): void {
  if (outdated) {
    retryAt = Date.now() + OUTDATED_RETRY_MS;
    return;
  }
  // A little less than whole minutes: the check every minute must not skip one.
  retryAt = Date.now() + Math.min(LIBRARY_CHECK_MS * 2 ** failures, MAX_RETRY_MS) - 5_000;
  failures = Math.min(failures + 1, 10);
}

async function autoSync(): Promise<void> {
  // The `online` event brings it back after a cut. A clock set back must not leave it waiting for hours.
  if (!autoActive() || connection.isCut() || (Date.now() < retryAt && retryAt - Date.now() <= OUTDATED_RETRY_MS)) return;
  try {
    const got = await enqueue(async () => (autoActive() && (await somethingToSync()) ? syncAll('auto') : null));
    if (!got) return;
    retryNow();
    update({ lastSyncAt: Date.now(), syncError: null, outdated: false });
    if (got.library || got.moved || got.progress || got.removed) appliedListeners.forEach((l) => l());
  } catch (e) {
    if (isBackgroundCut(e)) return; // nothing failed: it waits for the app to be in view
    if (e instanceof AccountChangedError) return; // the new session has its own sync
    if (e instanceof OtherLibraryError) return; // it waits for the user
    postpone(isOutdated(e));
    update({ syncError: errorMessage(e), outdated: isOutdated(e) }); // everything stays pending for the next attempt
    if (e instanceof SocialApiError && e.unauthorized) void fetchMe().catch(() => undefined);
  }
}

/** Also without syncing: whoever comes back after a change of account that was cut halfway reads with its own trackers. */
function keepPersonalThings(): void {
  try {
    keepWithLibrary();
  } catch (err) {
    log.warn('sync', 'sync.personal_waiting', 'Los seguimientos y marcadores de esta cuenta esperan a que haya espacio', undefined, err);
  }
}

let started = false;

export function startAutoSync(): void {
  if (started || !hasDesktopBridge()) return;
  started = true;
  let timer = 0;
  onProgressSaved(() => {
    progressDirty = true;
    // Not postponed by later pages: a long chapter uploads while it is being read.
    timer ||= window.setTimeout(() => {
      timer = 0;
      void autoSync();
    }, READING_DELAY_MS);
  });
  // Soon after opening, once the sources have loaded: brings what other devices did meanwhile.
  window.setTimeout(() => void autoSync(), FIRST_SYNC_MS);
  // Nothing announces library edits. With no changes this only reads the local database.
  window.setInterval(() => {
    if (!document.hidden) void autoSync();
  }, LIBRARY_CHECK_MS);
  document.addEventListener('visibilitychange', () => {
    // Whoever comes back to the app expects it up to date. An outdated one only gets the same answer: once a minute.
    if (!document.hidden && (!state.outdated || Date.now() - (retryAt - OUTDATED_RETRY_MS) >= LIBRARY_CHECK_MS)) retryAt = 0;
    void autoSync();
  });
  window.addEventListener('online', () => {
    retryNow();
    void autoSync();
  });

  // What is pending belongs to the account that found it.
  let account = currentAccount();
  keepPersonalThings();
  subscribeSocial(() => {
    if (currentAccount() === account) return;
    account = currentAccount();
    keepPersonalThings();
    lastSeen = null;
    heldBack = null;
    retryNow();
    clearSyncInterventions();
    writeStored(LOG_KEY, null);
    update({ log: [], lastSyncAt: 0, outcome: null, syncError: null, outdated: false, otherLibrary: null, asking: false });
    void autoSync();
  });
}

/* ───────────── Suwayomi token ───────────── */

const suwayomiBase = (url: string) => url.trim().replace(/\/+$/, '').replace(/\/api\/graphql$/i, '').toLowerCase();

/** Token typed by the user for a self-hosted Suwayomi. Tied to its URL: it is never sent elsewhere. */
export function customSuwayomiToken(url: string | undefined | null): string {
  const saved = read<{ url: string; token: string }>(TOKEN_KEY);
  return url && saved?.token && !isSuwayomiBridgeUrl(url) && saved.url === suwayomiBase(url) ? saved.token : '';
}

/* ───────────── pieces ───────────── */

function StatusPill({ ok, children }: { ok: boolean; children: ReactNode }) {
  return (
    <span
      role="status"
      className={cn(
        'inline-flex max-w-full items-center gap-2 rounded-2xl px-3 py-1.5 text-[13px] leading-[18px]',
        ok ? 'bg-[color-mix(in_srgb,var(--color-jade)_16%,transparent)] text-jade' : 'bg-[var(--md-error-container)] text-[var(--md-on-error-container)]',
      )}
    >
      {ok && <Dot on />}
      <span className="min-w-0 break-words">{children}</span>
    </span>
  );
}

const Dot = ({ on }: { on: boolean }) => <span aria-hidden className={cn('inline-block size-2 shrink-0 rounded-full', on ? 'bg-jade' : 'bg-[var(--md-outline)]')} />;

/** Addresses and tokens: nothing here is prose. */
const CODE_INPUT = { autoComplete: 'off', autoCapitalize: 'none', autoCorrect: 'off', spellCheck: false } as const;

const validUrl = (example: string) => (v: string) => {
  try {
    return /^https?:$/.test(new URL(v.trim()).protocol) ? null : 'La dirección debe empezar por http:// o https://';
  } catch {
    return `Escribe una dirección completa, por ejemplo ${example}`;
  }
};

/** Enter confirms the dialog. The hidden button allows it with more than one field. */
function DialogForm({ onSubmit, children }: { onSubmit: () => void; children: ReactNode }) {
  return (
    <form
      noValidate
      className="flex flex-col gap-4 pt-2"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        onSubmit();
      }}
    >
      {children}
      <button type="submit" hidden />
    </form>
  );
}

/* ───────────── account ───────────── */

function LoginDialog({ ctx, onClose }: { ctx: SettingsCtx; onClose: () => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const ready = Boolean(username.trim() && password);

  const submit = async () => {
    if (!ready || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { user } = await login(username, password);
      ctx.app.toast(`Sesión iniciada como @${user.username}`, 'success');
      onClose();
    } catch (err) {
      setError(err instanceof SocialApiError && err.unauthorized ? 'Usuario o contraseña incorrectos.' : errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <M3Dialog
      open
      onClose={() => !busy && onClose()}
      title="Iniciar sesión"
      actions={[
        {
          label: 'Crear cuenta',
          disabled: busy,
          onClick: () => {
            onClose();
            ctx.app.navigate('social');
          },
        },
        { label: 'Cancelar', disabled: busy, onClick: onClose },
        { label: busy ? 'Entrando…' : 'Entrar', disabled: !ready || busy, onClick: () => void submit() },
      ]}
    >
      <DialogForm onSubmit={() => void submit()}>
        <p>Usa tu cuenta de {hostOf(getServerUrl())}. Para crear una necesitas una invitación.</p>
        <OutlinedField label="Usuario" autoFocus autoComplete="username" autoCapitalize="none" spellCheck={false} value={username} onChange={setUsername} />
        <OutlinedField label="Contraseña" type="password" autoComplete="current-password" value={password} onChange={setPassword} error={error} />
      </DialogForm>
    </M3Dialog>
  );
}

function AccountRow({ ctx }: { ctx: SettingsCtx }) {
  const { session } = useSocial();
  const [signingIn, setSigningIn] = useState(false);
  const [reach, setReach] = useState<'checking' | 'online' | 'offline'>('checking');
  const token = session?.token;

  useEffect(() => {
    if (!token) return;
    let current = true;
    setReach('checking');
    // An expired session is closed by `fetchMe` itself; any other answer means the server is there.
    fetchMe().then(
      () => current && setReach('online'),
      (e) => current && setReach(isOfflineError(e) ? 'offline' : 'online'),
    );
    return () => {
      current = false;
    };
  }, [token]);

  if (session) {
    return (
      <Row
        title={
          <span className="flex flex-wrap items-center gap-x-2">
            <span className="min-w-0 break-all">@{session.user.username}</span>
            <span aria-hidden>·</span>
            <span role="status" className="inline-flex items-center gap-2">
              {reach !== 'checking' && <Dot on={reach === 'online'} />}
              {reach === 'checking' ? 'Comprobando…' : reach === 'online' ? 'Conectado' : 'Sin conexión'}
            </span>
          </span>
        }
        subtitle="Perfil, privacidad y cerrar sesión"
        onClick={() => ctx.open('profile')}
      />
    );
  }
  return (
    <>
      <Row
        title="Sin sesión iniciada"
        subtitle="Tu biblioteca solo está en este dispositivo"
        trailing={
          <M3Button onClick={() => setSigningIn(true)}>Iniciar sesión</M3Button>
        }
      />
      {signingIn && <LoginDialog ctx={ctx} onClose={() => setSigningIn(false)} />}
    </>
  );
}

const SpinningSync = ({ size }: { size?: number | string }) => <RefreshCw size={size} className="shrink-0 animate-spin" />;

/**
 * When this account last synced on this device and whether the last attempt failed — the one
 * source for every «última vez» label (the old `syncMeta` of `socialClient` is no longer written).
 */
export function useLastSync(): { lastSyncAt: number; lastError: string | null } {
  const { syncMeta } = useSocial();
  const { outcome, lastSyncAt, syncError } = useSyncState();
  const marks = readMarks(currentAccount());
  return {
    lastSyncAt: Math.max(lastSyncAt, marks.library ?? 0, marks.history ?? 0, syncMeta.lastSyncAt ?? 0),
    lastError: syncError ?? (outcome && !outcome.ok ? outcome.text : null),
  };
}

/** Signing out lives in «Mi perfil», one row above. */
function SyncAction({ onUpdate }: { onUpdate: () => void }) {
  const { prefs, syncing, outcome, outdated, otherLibrary } = useSyncState();
  const box = useRef<HTMLDivElement>(null);
  // Ajustes stays mounted behind the other screens: only once this is on view has it been read.
  useEffect(() => {
    if (!outdated || !box.current) return;
    const seen = new IntersectionObserver((entries) => entries.some((e) => e.isIntersecting) && setToldOutdated());
    seen.observe(box.current);
    return () => seen.disconnect();
  }, [outdated]);
  const nothing = !prefs.library && !prefs.history;
  const { lastSyncAt: last } = useLastSync();
  const when = last ? `Última sincronización: ${formatRelative(last)}` : 'Todavía no has sincronizado este dispositivo';

  return (
    <div ref={box} className="flex flex-col gap-2 px-4 py-2 sm:flex-row sm:items-center sm:gap-4">
      {/* Until then a sync only gets the same answer: it is still there, for after the server changes. */}
      {outdated && (
        <M3Button onClick={onUpdate} className="w-full sm:w-auto">
          Actualizar
        </M3Button>
      )}
      <M3Button variant={outdated ? 'outlined' : 'filled'} icon={syncing ? SpinningSync : RefreshCw} disabled={nothing || syncing} aria-busy={syncing} onClick={() => void runFullSync()} className="w-full sm:w-auto">
        Sincronizar ahora
      </M3Button>
      <p role="status" className={cn('min-w-0 text-[13px] leading-[18px] break-words', outcome?.ok === false && !outdated ? 'text-[var(--md-error)]' : 'text-[var(--md-on-surface-variant)]')}>
        {syncing
          ? 'Sincronizando…'
          : nothing
            ? 'Activa abajo qué quieres sincronizar.'
            : outdated
              ? 'Actualiza Kaniyomi para seguir sincronizando. Lo que hagas mientras tanto se guarda aquí y se subirá después.'
              : otherLibrary
                ? 'En pausa: este dispositivo tiene la biblioteca de otra cuenta. Pulsa el botón para elegir qué hacer con ella.'
                : outcome
                  ? outcome.ok
                    ? `${when} · ${outcome.text}`
                    : `No se pudo sincronizar. ${outcome.text}`
                  : when}
      </p>
    </div>
  );
}

function ServerDialog({ ctx, onClose }: { ctx: SettingsCtx; onClose: () => void }) {
  const { session } = useSocial();
  const current = getServerUrl();
  const [draft, setDraft] = useState(current);
  const [busy, setBusy] = useState(false);
  const [health, setHealth] = useState<{ url: string; ok: boolean; text: string } | null>(null);
  const url = normalizeServerUrl(draft);
  // `normalizeServerUrl` adds the scheme that is missing, also in front of a wrong one.
  const error = validUrl(DEFAULT_SYNC_SERVER_URL)(draft.includes('://') ? draft : url);
  const changed = url !== current;

  const test = async () => {
    setBusy(true);
    const at = performance.now();
    const r = await checkServerHealth(url);
    const ms = Math.round(performance.now() - at);
    // Any web page answers 200: only a Kaniyomi server says what it is.
    const ours = r.ok && Boolean(r.service || r.version);
    setHealth({
      url,
      ok: ours,
      text: ours ? ['En línea', r.version && `v${r.version}`, `${ms} ms`].filter(Boolean).join(' · ') : r.ok ? 'Responde, pero no es un servidor de Kaniyomi' : (r.error ? errorMessage(r.error) : 'El servidor no responde'),
    });
    setBusy(false);
  };
  const save = () => {
    if (error || !changed) return;
    setServerUrl(url);
    ctx.app.toast(session ? 'Servidor cambiado. Inicia sesión de nuevo' : 'Servidor guardado', 'success');
    onClose();
  };

  return (
    <M3Dialog
      open
      onClose={onClose}
      title="Servidor de sincronización"
      actions={[
        ...(url !== DEFAULT_SYNC_SERVER_URL ? [{ label: 'Restablecer', onClick: () => setDraft(DEFAULT_SYNC_SERVER_URL) }] : []),
        { label: 'Cancelar', onClick: onClose },
        { label: 'Guardar', onClick: save, disabled: Boolean(error) || !changed },
      ]}
    >
      <DialogForm onSubmit={save}>
        <OutlinedField
          {...CODE_INPUT}
          label="Dirección"
          autoFocus
          inputMode="url"
          value={draft}
          placeholder={DEFAULT_SYNC_SERVER_URL}
          onChange={setDraft}
          error={error}
          support={changed && session ? `Al cambiar de servidor se cerrará la sesión de @${session.user.username}.` : undefined}
        />
        <div className="flex flex-wrap items-center gap-3">
          <M3Button variant="outlined" disabled={Boolean(error) || busy} aria-busy={busy} onClick={() => void test()}>
            {busy ? 'Probando…' : 'Probar servidor'}
          </M3Button>
          {health?.url === url && !busy && <StatusPill ok={health.ok}>{health.text}</StatusPill>}
        </div>
      </DialogForm>
    </M3Dialog>
  );
}

function ServerRow({ ctx }: { ctx: SettingsCtx }) {
  useSocial();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Row title="Servidor de sincronización" subtitle={getServerUrl()} onClick={() => setOpen(true)} />
      {open && <ServerDialog ctx={ctx} onClose={() => setOpen(false)} />}
    </>
  );
}

/** Conflicts that need an answer. Only shown while there are any. */
function PendingRow() {
  const { count: pending } = useSyncInterventions();
  if (!pending) return null;
  return <Row title={count(pending, 'cosa por revisar', 'cosas por revisar')} subtitle="Extensiones que faltan o datos que no coinciden" onClick={openSyncInterventions} />;
}

function LogRow() {
  const { log } = useSyncState();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Row
        title="Registro de sincronización"
        subtitle={log.length ? `${count(log.length, 'ajuste resuelto', 'ajustes resueltos')} sin preguntarte` : 'Aún no ha hecho falta resolver nada'}
        disabled={!log.length}
        onClick={() => setOpen(true)}
      />
      <M3Dialog open={open} onClose={() => setOpen(false)} title="Registro de sincronización" actions={[{ label: 'Cerrar', onClick: () => setOpen(false) }]}>
        <ul className="flex flex-col gap-3">
          {log.map((l, i) => (
            <li key={`${l.at}-${i}`} className="flex flex-col">
              <span className="break-words text-md-on-surface">{l.message}</span>
              <span className="text-body-small">{formatRelative(l.at)}</span>
            </li>
          ))}
        </ul>
      </M3Dialog>
    </>
  );
}

/* ───────────── Suwayomi ───────────── */

function TokenDialog({ ctx, url, onClose }: { ctx: SettingsCtx; url: string; onClose: () => void }) {
  const saved = customSuwayomiToken(url);
  const [draft, setDraft] = useState(saved);
  const token = draft.trim().replace(/^Bearer\s+/i, '');
  const store = (next: string) => {
    writeStored(TOKEN_KEY, next ? { url: suwayomiBase(url), token: next } : null);
    void ctx.save({ suwayomiToken: next }).then(() => {
      if (ctx.settings?.suwayomiEnabled) return ctx.app.refreshExtensions(true);
    });
    ctx.app.toast(next ? 'Token guardado' : 'Token eliminado', 'success');
    onClose();
  };
  const save = () => {
    if (token && token !== saved) store(token);
  };
  return (
    <M3Dialog
      open
      onClose={onClose}
      title="Token de Suwayomi"
      actions={[
        ...(saved ? [{ label: 'Eliminar', danger: true, onClick: () => store('') }] : []),
        { label: 'Cancelar', onClick: onClose },
        { label: 'Guardar', onClick: save, disabled: !token || token === saved },
      ]}
    >
      <DialogForm onSubmit={save}>
        <OutlinedField
          {...CODE_INPUT}
          label="Token (Bearer)"
          type="password"
          autoFocus
          value={draft}
          onChange={setDraft}
          support={`Solo hace falta si tu servidor lo pide. Se envía únicamente a ${hostOf(url)}.`}
        />
      </DialogForm>
    </M3Dialog>
  );
}

interface BridgeUrlProps {
  title: string;
  current: string;
  fallback: string;
  support?: string;
  onSave: (url: string) => void;
}

function BridgeUrlDialog({ title, current, fallback, support, onSave, onClose }: BridgeUrlProps & { onClose: () => void }) {
  const [draft, setDraft] = useState(current);
  const error = validUrl(fallback)(draft);
  const url = draft.trim().replace(/\/+$/, '');
  const save = () => {
    if (error || url === current) return;
    onSave(url);
    onClose();
  };
  return (
    <M3Dialog
      open
      onClose={onClose}
      title={title}
      actions={[
        ...(url !== fallback ? [{ label: 'Restablecer', onClick: () => setDraft(fallback) }] : []),
        { label: 'Cancelar', onClick: onClose },
        { label: 'Guardar', onClick: save, disabled: Boolean(error) || url === current },
      ]}
    >
      <DialogForm onSubmit={save}>
        <OutlinedField
          {...CODE_INPUT}
          label="Dirección"
          autoFocus
          inputMode="url"
          value={draft}
          placeholder={fallback}
          onChange={setDraft}
          error={error}
          support={support}
        />
      </DialogForm>
    </M3Dialog>
  );
}

function BridgeUrlRow({ disabled, ...props }: BridgeUrlProps & { disabled: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Row title={props.title} subtitle={props.current || 'Sin configurar'} disabled={disabled} onClick={() => setOpen(true)} />
      {open && <BridgeUrlDialog {...props} onClose={() => setOpen(false)} />}
    </>
  );
}

const SuwayomiUrlRow = ({ ctx }: { ctx: SettingsCtx }) => (
  <BridgeUrlRow
    title="URL del puente Suwayomi"
    current={ctx.settings?.suwayomiUrl ?? ''}
    fallback={DEFAULT_SUWAYOMI_URL}
    support={`También puedes usar tu propio servidor, por ejemplo ${LAN_SUWAYOMI_URL} en tu red local.`}
    disabled={!ctx.settings}
    onSave={(url) =>
      // With its token in the same step: the core deletes the one of the previous address.
      void ctx.save({ suwayomiUrl: url, suwayomiToken: suwayomiTokenFor(url) || customSuwayomiToken(url) }, 'URL guardada').then(() => {
        if (ctx.settings?.suwayomiEnabled) return ctx.app.refreshExtensions(true);
      })
    }
  />
);

function AuthRow({ ctx }: { ctx: SettingsCtx }) {
  const { session } = useSocial();
  const [open, setOpen] = useState<'token' | 'login' | null>(null);
  const url = ctx.settings?.suwayomiUrl ?? '';
  const title = 'Autenticación';

  if (suwayomiTokenFor(url, session)) {
    return <Row title={title} subtitle="Token de sesión automático (Bearer)" trailing={<CircleCheck size={20} aria-hidden className="shrink-0 text-jade" />} />;
  }
  if (isSuwayomiBridgeUrl(url)) {
    // The login dialog signs in to the sync server: it only helps when the bridge is that server's.
    const sameServer = suwayomiBase(url) === `${getServerUrl()}/suwayomi`.toLowerCase();
    return (
      <>
        <Row
          title={title}
          subtitle={
            sameServer ? 'Inicia sesión para usar este puente' : `Este puente pide una cuenta de ${hostOf(url)}, que no es tu servidor de sincronización`
          }
          onClick={sameServer ? () => setOpen('login') : undefined}
        />
        {open === 'login' && <LoginDialog ctx={ctx} onClose={() => setOpen(null)} />}
      </>
    );
  }
  const token = customSuwayomiToken(url);
  return (
    <>
      <Row
        title={title}
        subtitle={token ? 'Token propio (Bearer)' : 'Sin token. Toca para añadir uno'}
        disabled={!url}
        onClick={() => setOpen('token')}
      />
      {open === 'token' && <TokenDialog ctx={ctx} url={url} onClose={() => setOpen(null)} />}
    </>
  );
}

function BridgeTestRow({ name, url, token, test }: { name: string; url: string; token: string; test: (url: string, token: string) => Promise<AnimeBridgeStatus> }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ url: string; token: string; ok: boolean; text: string } | null>(null);

  const run = async () => {
    setBusy(true);
    try {
      const r = await test(url, token);
      // The core answers «Suwayomi-Server v2.4.1 (Stable)» or «kaniyomi-anime-bridge 0.1.0».
      const version = r.version?.match(/v?\d+(?:\.\d+)+\S*/)?.[0] ?? r.version;
      const text = r.ok
        ? ['Conectado', version, r.sourceCount !== undefined && count(r.sourceCount, 'fuente', 'fuentes')].filter(Boolean).join(' · ')
        : (r.error ? errorMessage(r.error) : 'El servidor no responde');
      setResult({ url, token, ok: r.ok, text });
    } catch (e) {
      setResult({ url, token, ok: false, text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  const shown = !busy && result?.url === url && result.token === token ? result : null;
  return (
    <Row
      title={`Probar conexión con ${name}`}
      subtitle={shown ? undefined : busy ? 'Conectando…' : 'Comprueba que el puente responde'}
      disabled={!url || busy}
      onClick={() => void run()}
      trailing={busy ? <Spinner /> : undefined}
    >
      {shown && (
        <span className="flex pt-1.5">
          <StatusPill ok={shown.ok}>{shown.text}</StatusPill>
        </span>
      )}
    </Row>
  );
}

function SuwayomiTestRow({ ctx }: { ctx: SettingsCtx }) {
  const { session } = useSocial();
  const url = ctx.settings?.suwayomiUrl ?? '';
  return <BridgeTestRow name="Suwayomi" url={url} token={suwayomiTokenFor(url, session) || customSuwayomiToken(url)} test={(u, t) => api().testSuwayomiConnection(u, t)} />;
}

/* ───────────── Anime Bridge ───────────── */

const AnimeBridgeUrlRow = ({ ctx }: { ctx: SettingsCtx }) => (
  <BridgeUrlRow
    title="URL de Anime Bridge"
    current={ctx.settings?.animeBridgeUrl ?? ''}
    fallback={DEFAULT_ANIME_BRIDGE_URL}
    support="Es la dirección de tu servidor de Kaniyomi terminada en /aniyomi."
    disabled={!ctx.settings}
    onSave={(animeBridgeUrl) =>
      // With its token in the same step: the session must never reach another server.
      void ctx.save({ animeBridgeUrl, animeBridgeToken: animeBridgeTokenFor(animeBridgeUrl) }, 'URL guardada').then(() => {
        if (ctx.settings?.animeBridgeEnabled) return ctx.app.refreshExtensions(true);
      })
    }
  />
);

function AnimeBridgeAuthRow({ ctx }: { ctx: SettingsCtx }) {
  const { session } = useSocial();
  const [signingIn, setSigningIn] = useState(false);
  const url = ctx.settings?.animeBridgeUrl ?? '';
  const access = animeBridgeAccess(url, session);
  if (access === 'login') {
    // The login dialog signs in to the sync server: it only helps when the bridge is that server's.
    const sameServer = hostOf(url) === hostOf(getServerUrl());
    return (
      <>
        <Row
          title="Cuenta"
          subtitle={sameServer ? 'Inicia sesión para usar Anime Bridge' : `Pide una cuenta de ${hostOf(url)}, que no es tu servidor de sincronización`}
          onClick={sameServer && !session ? () => setSigningIn(true) : undefined}
        />
        {signingIn && <LoginDialog ctx={ctx} onClose={() => setSigningIn(false)} />}
      </>
    );
  }
  return (
    <Row
      title="Cuenta"
      subtitle={
        access === 'admin'
          ? 'Puedes ver anime con sus extensiones. Solo los administradores pueden instalarlas o quitarlas'
          : animeBridgeTokenFor(url, session)
            ? 'Administrador: puedes instalar y quitar extensiones'
            : 'Este servidor no pide una cuenta'
      }
      trailing={<CircleCheck size={20} aria-hidden className="shrink-0 text-jade" />}
    />
  );
}

function AnimeBridgeTestRow({ ctx }: { ctx: SettingsCtx }) {
  const { session } = useSocial();
  const url = ctx.settings?.animeBridgeUrl ?? '';
  return <BridgeTestRow name="Anime Bridge" url={url} token={animeBridgeTokenFor(url, session)} test={(u, t) => api().testAnimeBridge(u, t)} />;
}

/* ───────────── screen ───────────── */

export const syncScreen: ScreenDef = {
  id: 'sync',
  title: 'Sincronización',
  parent: 'main',
  // `SettingsView` subscribes to both stores read here (`useSocial`, `useSyncState`).
  build: (ctx) => {
    const { settings, app } = ctx;
    const { prefs, lastSyncAt, syncError, outdated } = state;
    const signedIn = getSession() !== null;
    const autoStatus = !prefs.auto
      ? ''
      : !signedIn
        ? 'Empezará cuando inicies sesión.'
        : outdated
          ? 'En pausa hasta que actualices Kaniyomi.'
          : syncError
            ? 'No se pudo sincronizar: se volverá a intentar.'
            : lastSyncAt
              ? `Última vez: ${formatRelative(lastSyncAt)}`
              : '';
    return [
      group('Cuenta y sincronización en la nube', [
        { kind: 'custom', title: 'Cuenta de Kaniyomi', subtitle: 'Iniciar sesión, perfil, cerrar sesión', keywords: 'nube usuario conectado sincronizar comunidad', render: () => <AccountRow ctx={ctx} /> },
        signedIn
          ? { kind: 'custom', title: 'Sincronizar ahora', keywords: 'nube cuenta subir descargar dispositivos', render: () => <SyncAction onUpdate={() => void ctx.app.checkForUpdatesNow(true)} /> }
          : null,
        signedIn ? { kind: 'custom', title: 'Cosas por revisar', keywords: 'asuntos conflictos extensiones faltan', render: () => <PendingRow /> } : null,
        { kind: 'custom', title: 'Servidor de sincronización', subtitle: getServerUrl(), keywords: 'nube cuenta sincronizar url probar kaniyomi sync', render: () => <ServerRow ctx={ctx} /> },
      ]),
      group('Sincronización entre dispositivos', [
        {
          kind: 'switch',
          title: 'Sincronización automática',
          subtitle: ['Sube lo que lees o cambias y trae lo de tus otros dispositivos', autoStatus].filter(Boolean).join('\n'),
          keywords: 'nube sincronizar subir',
          checked: prefs.auto,
          disabled: !prefs.library && !prefs.history,
          onChange: (auto) => setSyncPrefs({ auto }),
        },
        {
          kind: 'switch',
          title: 'Sincronizar biblioteca y categorías',
          subtitle: 'Incluye los repositorios de extensiones',
          keywords: 'nube obras repos',
          checked: prefs.library,
          onChange: (library) => setSyncPrefs({ library }),
        },
        {
          kind: 'switch',
          title: 'Sincronizar historial y progreso',
          keywords: 'nube capítulos episodios leído visto',
          checked: prefs.history,
          onChange: (history) => setSyncPrefs({ history }),
        },
        signedIn ? { kind: 'custom', title: 'Registro de sincronización', keywords: 'conflictos historial ajustes automáticos', render: () => <LogRow /> } : null,
        {
          kind: 'info',
          text: 'Inicia sesión con la misma cuenta en tu PC (Linux o Windows) y en tu móvil Android. Si dos dispositivos no coinciden, se conserva el avance más reciente y nada terminado se pierde; solo se pregunta cuando no hay una respuesta clara.',
        },
      ]),
      group('Puente Suwayomi', [
        {
          kind: 'switch',
          title: 'Activar puente Suwayomi',
          subtitle: 'Usa extensiones de manga de Mihon desde un servidor',
          keywords: 'apk keiyoushi tachiyomi servidor',
          checked: settings?.suwayomiEnabled ?? false,
          disabled: !settings,
          onChange: (v) => void ctx.save({ suwayomiEnabled: v }).then(() => app.refreshExtensions(true)),
        },
        {
          kind: 'custom',
          title: 'URL del puente Suwayomi',
          subtitle: settings?.suwayomiUrl,
          keywords: 'servidor dirección red local',
          render: () => <SuwayomiUrlRow ctx={ctx} />,
        },
        { kind: 'custom', title: 'Autenticación', keywords: 'suwayomi token bearer sesión cuenta', render: () => <AuthRow ctx={ctx} /> },
        { kind: 'custom', title: 'Probar conexión con Suwayomi', keywords: 'servidor puente fuentes', render: () => <SuwayomiTestRow ctx={ctx} /> },
        { kind: 'info', text: 'El puente comparte las extensiones de manga entre el PC y el móvil. En Android también puedes instalar APK de anime y manga sin él.' },
      ]),
      group('Anime Bridge (extensiones de anime en servidor)', [
        {
          kind: 'switch',
          title: 'Activar Anime Bridge',
          subtitle: 'Usa extensiones de anime de Aniyomi desde un servidor',
          keywords: 'apk yuzono aniyomi servidor puente anime',
          checked: settings?.animeBridgeEnabled ?? false,
          disabled: !settings,
          onChange: (v) => void ctx.save({ animeBridgeEnabled: v }).then(() => app.refreshExtensions(true)),
        },
        {
          kind: 'custom',
          title: 'URL de Anime Bridge',
          subtitle: settings?.animeBridgeUrl,
          keywords: 'servidor dirección puente anime',
          render: () => <AnimeBridgeUrlRow ctx={ctx} />,
        },
        { kind: 'custom', title: 'Cuenta', keywords: 'anime bridge sesión administrador token', render: () => <AnimeBridgeAuthRow ctx={ctx} /> },
        { kind: 'custom', title: 'Probar conexión con Anime Bridge', keywords: 'servidor puente fuentes anime', render: () => <AnimeBridgeTestRow ctx={ctx} /> },
        { kind: 'info', text: 'Las extensiones instaladas en Anime Bridge aparecen en el PC y en el móvil de todas las cuentas del servidor. El vídeo se reproduce directamente desde cada sitio.' },
      ]),
    ];
  },
};
