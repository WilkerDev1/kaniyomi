/**
 * Pure rules of mass migration: what a row means when some source did not answer, when the queue has
 * to wait, and what each filter shows. `tests/migration-batch.test.mts` runs them in Node.
 *
 * A source that fails has not said the title is missing. So a row without a match is «sin alternativa» only
 * when every source answered; otherwise it can be tried again, and is never hidden.
 */
import type { MediaItem } from '@shared/types';
import { classifyError, isBackgroundCut, isDeviceOffline, sourceHealth, type ErrorKind, type SourceHealth } from './sourceHealth';
import { CONFIDENT_MATCH } from './migrationMatch';
import { pickMatch } from './migrationSearch';
import { reviewReason, type MatchResult, type MigrationMode, type MigrationSubject } from './migration';

/* ═════════════════════ Sources that failed ═════════════════════ */

export interface SourceFailure {
  id: string;
  name: string;
  /** `paused` and `offline` end by themselves, so the queue waits for them. `protected` does not: only the user tries it again. */
  kind: 'paused' | 'protected' | 'offline' | 'network' | 'error';
}

/** What is asked about the sources. */
type Pauses = Pick<SourceHealth, 'cooldownForSource'> & Partial<Pick<SourceHealth, 'isProtected'>>;

export function failureOf(source: { id: string; name: string }, err: unknown, health: Pauses = sourceHealth, offline = isBackgroundCut(err) || isDeviceOffline()): SourceFailure {
  const { kind, reason } = classifyError(err);
  const pause = health.cooldownForSource(source.id);
  if ((reason ?? pause?.reason) === 'challenge' && health.isProtected?.(source.id)) return { id: source.id, name: source.name, kind: 'protected' };
  const paused = kind === 'cooldown' || Boolean(pause);
  // Offline, an error in words nobody knows is also the connection; one with an answer of the site is not.
  return { id: source.id, name: source.name, kind: paused ? 'paused' : offline && (kind === 'network' || kind === 'other') ? 'offline' : kind === 'network' ? 'network' : 'error' };
}

/**
 * Whether the connection is what failed. The device may not know (some Android WebViews always say they are online): then,
 * when not one of the sources `asked` could be reached and they are different sites.
 */
export function looksOffline(failures: readonly { id: string; kind: SourceFailure['kind'] | ErrorKind }[], asked: number, health: Pick<SourceHealth, 'hostOfSource'> = sourceHealth, offline = isDeviceOffline()): boolean {
  if (!failures.length) return false;
  if (offline) return true;
  const unreachable = failures.length === asked && failures.every((f) => f.kind === 'network' || f.kind === 'offline');
  return unreachable && new Set(failures.map((f) => health.hostOfSource(f.id))).size > 1;
}

/** The failures of a title as they are told: «Sin conexión a internet» for all, when that is it. */
export const explained = (failures: readonly SourceFailure[], asked: number, health?: Pick<SourceHealth, 'hostOfSource'>, offline?: boolean): SourceFailure[] =>
  looksOffline(failures, asked, health, offline) ? failures.map((f) => (f.kind === 'network' ? { ...f, kind: 'offline' } : f)) : [...failures];

export const endsByItself = (f: SourceFailure): boolean => f.kind === 'paused' || f.kind === 'offline';

/**
 * Whether to look for the title again later, by itself: nothing found, and a source that failed will be back.
 * If not one of the `asked` could be reached, it is the connection: the queue finds out when it is back.
 */
export const searchAgain = (match: MatchResult | null, failures: readonly SourceFailure[], asked: number): boolean =>
  !match && (failures.some(endsByItself) || (failures.length > 0 && failures.length === asked && failures.every((f) => f.kind === 'network')));

const joined = (names: readonly string[]) => (names.length > 2 ? `${names.slice(0, 2).join(', ')} y ${names.length - 2} más` : names.join(' y '));

/** «Ink Harbor está en pausa», «Ink Harbor y MultiScan no respondieron». */
export function failureText(failures: readonly SourceFailure[]): string {
  if (failures.some((f) => f.kind === 'offline')) return 'Sin conexión a internet';
  const names = joined(failures.map((f) => f.name));
  const many = failures.length > 1;
  if (failures.every((f) => f.kind === 'paused')) return `${names} ${many ? 'están' : 'está'} en pausa`;
  if (failures.every((f) => f.kind === 'protected')) return `${names} ${many ? 'están protegidas' : 'está protegida'} por su web`;
  return `${names} no ${many ? 'respondieron' : 'respondió'}`;
}

/**
 * The better of the match a row had and the one found by asking again the sources that had failed, by the
 * rules of `findMatch`: a confident title first; among those, the priority (or the most chapters).
 */
export function betterMatch(old: MatchResult | null, next: MatchResult | null, order: readonly string[], preferMoreChapters: boolean): MatchResult | null {
  if (!old || !next) return old ?? next;
  const sure = (m: MatchResult) => m.score >= CONFIDENT_MATCH;
  if (sure(old) !== sure(next)) return sure(old) ? old : next;
  if (!sure(old)) return next.score > old.score ? next : old;
  if (preferMoreChapters && old.count !== next.count) return next.count > old.count ? next : old;
  const ranked = [old, next].map((match) => ({ match, score: match.score, coverage: match.coverage, rank: order.indexOf(match.source.id) }));
  return pickMatch(ranked)?.match ?? old;
}

/* ═════════════════════ Rows ═════════════════════ */

export interface BatchRow {
  subject: MigrationSubject;
  status: 'queued' | 'searching' | 'done';
  /** Source being searched, or read after a manual pick. */
  searchingIn?: string;
  match: MatchResult | null;
  /** Sources that did not answer, whether or not another one had the title. */
  failures: readonly SourceFailure[];
  /** Why the migration of this row, or reading a pick, failed. */
  error?: string;
  /** «Detener» came before its search. */
  stopped?: boolean;
  /** Picked by hand. */
  manual?: boolean;
  /** The pick is another title of the list, which may leave the library in this same run. */
  inList?: boolean;
  /** The pick has no chapters, so nothing could be carried. */
  noChapters?: boolean;
  /** Last chapter / episode read, -1 if none; undefined while loading. */
  lastRead?: number;
  /** Being migrated or copied alone («Migrar ahora», «Copiar ahora»). */
  busy?: MigrationMode | false;
  /** While `busy`: it cannot start writing yet. */
  waiting?: boolean;
  /** «Incluir»: the user wants it migrated despite what `reviewOf` says. */
  accepted?: boolean;
  /** «No migrar»: it waits in «Omitidos». */
  skipped?: boolean;
}

type State = Pick<BatchRow, 'subject' | 'status' | 'match' | 'failures' | 'error' | 'stopped' | 'accepted' | 'noChapters' | 'inList'>;

/** Whether `item` is one of the titles being migrated. */
export const isInList = (item: Pick<MediaItem, 'id' | 'sourceId' | 'url'>, subjects: Iterable<Pick<MigrationSubject, 'mediaId' | 'sourceId' | 'url'>>): boolean =>
  [...subjects].some((s) => s.mediaId === item.id || (s.sourceId === item.sourceId && s.url === item.url));

export const IN_LIST = 'También está en esta lista';

/** Why a row waits for «Incluir», or null: the rules of `reviewReason`, and a pick that is itself in the list. */
export const reviewOf = (row: Pick<BatchRow, 'subject' | 'match' | 'inList'>, carriesProgress: boolean): string | null =>
  row.match && row.inList ? IN_LIST : reviewReason(row, carriesProgress);

/** `noAnswer`: some source did not answer. `notSearched`: «Detener» came first. `noMatch`: every source said no. */
export type RowGroup = 'pending' | 'ready' | 'review' | 'noAnswer' | 'notSearched' | 'noMatch';

export function groupOf(row: State, carriesProgress: boolean): RowGroup {
  if (row.status !== 'done') return 'pending';
  if (row.match) return row.accepted || !reviewOf(row, carriesProgress) ? 'ready' : 'review';
  if (row.failures.length || row.error) return 'noAnswer';
  return row.stopped ? 'notSearched' : 'noMatch';
}

/** Whether asking again can change the row: it has no answer yet, or a source with more priority never gave one. */
export const canRetry = (row: State & Pick<BatchRow, 'manual'>): boolean =>
  row.status === 'done' && !row.manual && (row.match ? row.failures.length > 0 : Boolean(row.failures.length || row.error || row.stopped));

export function tally(rows: readonly State[], carriesProgress: boolean): Record<RowGroup, number> {
  const n: Record<RowGroup, number> = { pending: 0, ready: 0, review: 0, noAnswer: 0, notSearched: 0, noMatch: 0 };
  for (const row of rows) n[groupOf(row, carriesProgress)]++;
  return n;
}

export type RowFilter = 'all' | 'review' | 'noAnswer' | 'notSearched' | 'noMatch';

/** Rows of a filter. One under review stays there once included, so ticking it does not make it jump away. */
export function filterRows<R extends State>(rows: readonly R[], filter: RowFilter, carriesProgress: boolean): R[] {
  if (filter === 'all') return [...rows];
  if (filter === 'review') return rows.filter((r) => r.status === 'done' && reviewOf(r, carriesProgress) !== null);
  return rows.filter((r) => groupOf(r, carriesProgress) === filter);
}

const titles = (n: number) => `${n} ${n === 1 ? 'título' : 'títulos'}`;

/** What can still be asked, once the search is over: the titles «Detener» left unsearched apart from those without an answer. */
export function pendingNotice(rows: readonly (State & Pick<BatchRow, 'manual'>)[], carriesProgress: boolean): { text: string; action: 'Buscar' | 'Reintentar'; count: number } | null {
  const again = rows.filter(canRetry);
  const unsearched = again.filter((r) => groupOf(r, carriesProgress) === 'notSearched').length;
  const unanswered = again.length - unsearched;
  if (!again.length) return null;
  const missing = unanswered ? `${unanswered === 1 ? 'A 1 título le' : `A ${unanswered} títulos les`} falta la respuesta de alguna fuente.` : '';
  const left = unsearched ? `${unanswered ? (unsearched === 1 ? 'Otro' : `Otros ${unsearched}`) : titles(unsearched)} sin buscar.` : '';
  return { text: [missing, left].filter(Boolean).join(' '), action: unanswered ? 'Reintentar' : 'Buscar', count: again.length };
}

/* ═════════════════════ End of a run ═════════════════════ */

export interface RunTotals {
  mode: MigrationMode;
  /** Titles written in the new source. */
  ok: number;
  /** Of those, the ones whose old title could not leave the library: they are not migrated. */
  kept: number;
  /** With something to tell, not counting `kept`. */
  warned: number;
  failed: number;
  /** Waiting for «Incluir». */
  review: number;
  /** Not reached: «Detener». */
  left: number;
}

const DONE: Record<MigrationMode, [one: string, many: string]> = { migrate: ['migrado', 'migrados'], copy: ['copiado', 'copiados'] };

/** «2 títulos migrados · 1 añadido sin quitar el anterior · 1 con error», each title counted as what happened to it. */
export function endSummary({ mode, ok, kept, warned, failed, review, left }: RunTotals): { title: string; text: string } {
  const moved = ok - kept;
  const word = DONE[mode];
  const parts = [
    moved ? `${titles(moved)} ${word[moved === 1 ? 0 : 1]}` : kept ? '' : `Ningún título ${word[0]}`,
    kept ? `${moved ? kept : titles(kept)} ${kept === 1 ? 'añadido' : 'añadidos'} sin quitar el anterior` : '',
    warned ? `${warned} con avisos` : '',
    failed ? `${failed} con error` : '',
    review ? `${review} por revisar` : '',
    left ? `${left} sin hacer` : '',
  ];
  return {
    title: !moved && kept ? 'Migración incompleta' : `${mode === 'copy' ? 'Copiado' : 'Migrado'} con avisos`,
    text: parts.filter(Boolean).join(' · '),
  };
}

/** From how many titles on the progress is said too, at each quarter. */
const ANNOUNCED_FROM = 20;

/** The last progress worth telling a screen reader: 25, 50 or 75 %. Null before, and for short lists. */
export function announcedQuarter(done: number, total: number): number | null {
  if (total < ANNOUNCED_FROM || done >= total) return null;
  const quarter = Math.floor((done / total) * 4);
  return quarter > 0 ? quarter * 25 : null;
}

/* ═════════════════════ Queue ═════════════════════ */

/** Why nothing is being searched. */
export interface Hold {
  /** `network`: nothing answers although the device says it is online. */
  reason: 'offline' | 'paused' | 'network';
  /** When it goes on; null while it cannot be known (offline, and the device will say when it is back). */
  until: number | null;
  /** Sources in pause. */
  names: string[];
}

/**
 * The hold of a title: every source it still has to ask is paused, or the device is offline. Nobody waits
 * for those protected by their site, whose pause would end in another one.
 */
export function holdOf(all: readonly { id: string; name: string }[], health: Pauses = sourceHealth, offline = isDeviceOffline()): Hold | null {
  if (all.length && offline) return { reason: 'offline', until: null, names: [] };
  const sources = all.filter((s) => !health.isProtected?.(s.id));
  if (!sources.length) return null;
  const pauses = sources.map((s) => ({ name: s.name, until: health.cooldownForSource(s.id)?.until }));
  if (pauses.some((p) => !p.until)) return null;
  // The first one back is enough to go on.
  return { reason: 'paused', until: Math.min(...pauses.map((p) => p.until!)), names: pauses.map((p) => p.name) };
}

/** `again`: no source could answer, search it later. `cancelled`: skipped, or picked by hand meanwhile. */
export type SearchEnd = 'answered' | 'again' | 'cancelled';

export interface BatchQueueOptions {
  /** Titles searched at the same time. */
  concurrency: number;
  holdOf: (id: string) => Hold | null;
  run: (id: string) => Promise<SearchEnd>;
  /** The reason nothing is being searched, or null when it goes on. */
  onHold: (hold: Hold | null) => void;
  /** Titles left without searching after waiting too many times in a row for nothing. */
  onGiveUp: (ids: string[]) => void;
  now?: () => number;
}

/** Waits between tries when nothing answers and no pause says how long. */
export const NETWORK_WAITS_MS = [30_000, 60_000, 120_000];
/** Waits in a row without any answer in between, before giving up. Being offline does not count. */
export const MAX_IDLE_HOLDS = 3;
/** Titles in a row without any answer that mean the connection is the problem, not the title. */
const NETWORK_STREAK = 2;

/**
 * Searches titles a few at a time. When none can be searched it waits, says why, and goes on by itself:
 * call `wake` when a pause ends or the connection comes back (it also wakes when `until` arrives).
 */
export function createBatchQueue({ concurrency, holdOf: holdFor, run, onHold, onGiveUp, now = Date.now }: BatchQueueOptions) {
  let queue: string[] = [];
  const running = new Set<string>();
  /** Taken out while running: whatever it ends with, it does not come back. */
  const dropped = new Set<string>();
  let live = true;
  let streak = 0;
  let idleHolds = 0;
  let backoff = 0;
  let shown: Hold | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const publish = (hold: Hold | null) => {
    if (hold?.reason === shown?.reason && hold?.until === shown?.until && hold?.names.join() === shown?.names.join()) return;
    const starts = hold !== null && shown === null;
    shown = hold;
    if (starts && hold.reason !== 'offline' && ++idleHolds > MAX_IDLE_HOLDS) {
      const left = queue;
      reset();
      onHold(null);
      onGiveUp(left);
      return;
    }
    onHold(hold);
  };

  const reset = () => {
    queue = [];
    streak = idleHolds = backoff = 0;
    shown = null;
    clearTimeout(timer);
  };

  /** The hold that ends first among the queued titles. */
  const soonest = (): Hold | null => {
    let first: Hold | null = null;
    for (const id of queue) {
      const hold = holdFor(id);
      if (hold && (!first || (hold.until ?? Infinity) < (first.until ?? Infinity))) first = hold;
    }
    return first;
  };

  const start = async (id: string) => {
    running.add(id);
    const end = await run(id).catch((): SearchEnd => 'answered');
    running.delete(id);
    if (!live) return;
    if (end === 'answered') streak = idleHolds = 0;
    if (dropped.delete(id)) return pump();
    if (end === 'again' && !queue.includes(id)) {
      if (holdFor(id)) queue.unshift(id);
      else {
        // Nothing says when it is back. Last in the queue: another title may do better.
        queue.push(id);
        if (++streak >= NETWORK_STREAK) backoff = now() + NETWORK_WAITS_MS[Math.min(idleHolds, NETWORK_WAITS_MS.length - 1)];
      }
    }
    pump();
  };

  function pump(): void {
    if (!live) return;
    clearTimeout(timer);
    const waiting = backoff > now();
    // After a wait, one title is enough to know whether it is over.
    const limit = idleHolds ? 1 : concurrency;
    while (!waiting && running.size < limit) {
      const at = queue.findIndex((id) => !running.has(id) && !holdFor(id));
      if (at < 0) break;
      const [id] = queue.splice(at, 1);
      dropped.delete(id);
      void start(id);
    }
    if (running.size || !queue.length) {
      publish(null);
      return;
    }
    const own = soonest();
    const hold: Hold | null = own?.reason === 'offline' || !waiting ? own : { reason: 'network', until: backoff, names: [] };
    publish(hold);
    if (shown?.until) timer = setTimeout(pump, Math.max(50, shown.until - now() + 50));
  }

  return {
    /** Queues titles; the ones already there, or being searched, are left alone. */
    add(ids: readonly string[]): void {
      for (const id of ids) if (!queue.includes(id) && (!running.has(id) || dropped.has(id))) queue.push(id);
      // Asked for by the user: earlier failed waits do not count against it.
      streak = idleHolds = backoff = 0;
      pump();
    },
    /** Takes one out. If it is being searched, the caller aborts that search. */
    remove(id: string): void {
      queue = queue.filter((x) => x !== id);
      if (running.has(id)) dropped.add(id);
      pump();
    },
    /** Something changed: a pause ended, or the connection is back. */
    wake(online = false): void {
      if (online) backoff = 0;
      pump();
    },
    /** Empties it. The caller aborts what is being searched. Later `add`s work. */
    stop(): void {
      running.forEach((id) => dropped.add(id));
      reset();
      onHold(null);
    },
    dispose(): void {
      live = false;
      reset();
    },
  };
}

export type BatchQueue = ReturnType<typeof createBatchQueue>;
