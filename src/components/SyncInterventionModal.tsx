/**
 * Popup for the sync decisions only the user can make: a source this device lacks, a category or
 * progress changed on two devices at once, or the same title saved from two sources.
 *
 * Mount `<SyncInterventionModal />` once (App.tsx). Any screen opens it through the functions below
 * or `useSyncInterventions()`. Work keeps running, and its state is kept, while the popup is closed.
 */
import { useEffect, useId, useState, useSyncExternalStore, type ReactNode } from 'react';
import { CircleAlert, CircleCheck, Copy, FolderSync, History, LoaderCircle, Puzzle } from 'lucide-react';
import type { ApkExtensionInstallInput, ExtensionMeta } from '@shared/types';
import { api, errorMessage, rawApi, sourceContext, syncAccount } from '@/lib/api';
import { useApkInstallStage } from '@/lib/apkInstall';
import { cn } from '@/lib/cn';
import { log, type LogContext } from '@/lib/diagnostics';
import { formatCount, formatRelative, formatTime } from '@/lib/format';
import { DEFAULT_FLAGS, recordMigration } from '@/lib/migration';
import {
  SYNC_STORAGE_KEYS,
  apkInstallInput,
  categoryName,
  changeTurn,
  forgetMigration,
  parseSourceId,
  planInterventionChoice,
  queuePendingOps,
  readAppliedLedger,
  readSyncStorage,
  recordAppliedProgress,
  recordTombstone,
  saveAppliedLedger,
  snoozeIntervention,
  writeSyncStorage,
  type InterventionChoicePlan,
  type MissingExtensionIntervention,
  type SyncActionKind,
  type SyncInterventionAction,
  type SyncInterventionItem,
  type SyncProgressEntry,
} from '@/lib/syncResolver';
import { IconCheck, M3BottomSheet, M3Button, M3Dialog, M3Divider, M3ListItem, m3Ripple, type M3Icon } from './m3';

/* ───────────────────────── store ───────────────────────── */

type Job =
  | { status: 'working'; action: SyncActionKind }
  | { status: 'done'; message: string }
  | { status: 'error'; action: SyncActionKind; message: string };

interface InterventionState {
  items: SyncInterventionItem[];
  jobs: Readonly<Record<string, Job>>;
  open: boolean;
  /** Limits the popup to these ids, e.g. the source of the title on screen. */
  focus: readonly string[] | null;
}

function storedItems(): SyncInterventionItem[] {
  const raw = readSyncStorage(SYNC_STORAGE_KEYS.interventions);
  if (!Array.isArray(raw)) return [];
  return (raw as Array<Partial<SyncInterventionItem> | null>).filter(
    (i): i is SyncInterventionItem => Boolean(i && typeof i.id === 'string' && typeof i.kind === 'string' && Array.isArray(i.actions)),
  );
}

let state: InterventionState = { items: storedItems(), jobs: {}, open: false, focus: null };
const listeners = new Set<() => void>();
const getState = () => state;
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
function update(patch: Partial<InterventionState>): void {
  state = { ...state, ...patch };
  if (patch.items || patch.jobs) {
    writeSyncStorage(SYNC_STORAGE_KEYS.interventions, state.items.filter((i) => state.jobs[i.id]?.status !== 'done'));
  }
  listeners.forEach((l) => l());
}
const setJob = (id: string, job: Job) => update({ jobs: { ...state.jobs, [id]: job } });
const isPending = (i: SyncInterventionItem) => state.jobs[i.id]?.status !== 'done';

/**
 * Stores the outcome of a `reconcileSyncState`. It opens the popup when there is something new,
 * unless `open` says otherwise.
 */
export function publishSyncInterventions(items: readonly SyncInterventionItem[], options: { open?: boolean } = {}): void {
  const ids = new Set(items.map((i) => i.id));
  const before = new Set(state.items.filter(isPending).map((i) => i.id));
  // Sources and categories are checked again by every sync, so the new list is complete. Duplicates
  // and progress are only noticed once: they wait here until they are answered.
  const kept = state.items.filter((i) => {
    if (ids.has(i.id) || !isPending(i)) return false;
    return i.kind === 'duplicate-title' || i.kind === 'progress-conflict' || state.jobs[i.id]?.status === 'working';
  });
  const jobs = Object.fromEntries(Object.entries(state.jobs).filter(([, job]) => job.status === 'working'));
  const open = items.length > 0 && (options.open ?? items.some((i) => !before.has(i.id)));
  update({ items: [...items, ...kept], jobs, ...(open ? { open: true, focus: null } : null) });
}

/** Opens the popup for one problem, e.g. the missing source of the title on screen. */
export function requestSyncIntervention(item: SyncInterventionItem): void {
  const jobs = { ...state.jobs };
  if (jobs[item.id]?.status !== 'working') delete jobs[item.id];
  update({ items: [item, ...state.items.filter((i) => i.id !== item.id)], jobs, open: true, focus: [item.id] });
}

/** Opens the popup with everything that is pending. */
export function openSyncInterventions(): void {
  if (state.items.length) update({ open: true, focus: null });
}

export function closeSyncInterventions(): void {
  const items = state.items.filter(isPending);
  const jobs = Object.fromEntries(Object.entries(state.jobs).filter(([, job]) => job.status === 'working'));
  update({ open: false, focus: null, items, jobs });
}

/** «Omitir por ahora»: it comes back after a week if it still applies. */
export function skipSyncIntervention(id: string): void {
  snoozeIntervention(id);
  const items = state.items.filter((i) => i.id !== id);
  const visible = items.some((i) => !state.focus || state.focus.includes(i.id));
  update({ items });
  if (!visible) closeSyncInterventions();
}

/** Forgets everything, e.g. when the account changes. */
export function clearSyncInterventions(): void {
  update({ items: [], jobs: {}, open: false, focus: null });
}

export function useSyncInterventions() {
  const { items, jobs, open } = useSyncExternalStore(subscribe, getState, getState);
  const pending = items.filter((i) => jobs[i.id]?.status !== 'done');
  return {
    pending,
    count: pending.length,
    isOpen: open,
    publish: publishSyncInterventions,
    request: requestSyncIntervention,
    open: openSyncInterventions,
    close: closeSyncInterventions,
    skip: skipSyncIntervention,
  };
}

/* ───────────────────────── actions ───────────────────────── */

export interface SyncInterventionModalProps {
  /** Opens the search for an equivalent in other sources. The popup closes first. */
  onMigrate: (item: MissingExtensionIntervention, query: string) => void;
  /** Installs in the Anime Bridge and throws on failure. Without it that option is not offered. */
  onInstallAnimeBridge?: (input: ApkExtensionInstallInput) => Promise<void>;
  /** Fresh list after an install, for the app context. */
  onExtensionsChanged?: (extensions: ExtensionMeta[]) => void;
  /** Library or progress changed: reload and, if possible, sync again to upload the choice. */
  onResolved?: (item: SyncInterventionItem, action: SyncActionKind) => void;
  /** Owner of the queued changes (`<serverUrl>|<userId>`). */
  account?: string;
}

async function findApk(item: MissingExtensionIntervention, action: SyncInterventionAction): Promise<ApkExtensionInstallInput> {
  if (action.apk) return action.apk;
  const repos = (await api().listExternalRepos()).filter((r) => r.enabled && r.type === item.type);
  let failed = 0;
  for (const repo of repos) {
    const catalog = await api().fetchExternalRepoCatalog(repo.id).catch(() => {
      failed += 1;
      return [];
    });
    const ext = catalog.find((e) => e.pkg === action.pkg);
    const input = ext && apkInstallInput(ext);
    if (input) return input;
  }
  throw new Error(
    failed
      ? 'No se pudo leer alguno de tus repositorios. Comprueba la conexión e inténtalo de nuevo.'
      : `Ninguno de tus repositorios incluye ${item.extensionName}. Añade el suyo en Extensiones e inténtalo de nuevo.`,
  );
}

async function install(item: MissingExtensionIntervention, action: SyncInterventionAction, props: SyncInterventionModalProps): Promise<string> {
  if (action.kind === 'install-apk') {
    const res = await api().installApkExtension(await findApk(item, action));
    if (!res.ok || !res.sources.length) throw new Error(errorMessage(res.error || res.message || 'El APK no contiene ninguna fuente compatible.'));
  } else if (action.kind === 'install-suwayomi') {
    const res = await api().installSuwayomiExtension(action.pkg ?? '');
    if (!res.ok) throw new Error(errorMessage(res.error || `Suwayomi no pudo instalar ${item.extensionName}.`));
  } else {
    if (!props.onInstallAnimeBridge) throw new Error('Anime Bridge no está disponible: actívalo en Ajustes → Sincronización e inicia sesión como administrador.');
    await props.onInstallAnimeBridge(await findApk(item, action));
  }

  let list = await api().reloadExtensions();
  const matches = (e: ExtensionMeta) => e.id === item.sourceId || (e.type === item.type && item.numericId !== undefined && parseSourceId(e.id).numericId === item.numericId);
  const source = list.find(matches);
  // Switched off before an earlier uninstall.
  if (source?.enabled === false) list = await api().toggleExtension(source.id, true);
  props.onExtensionsChanged?.(list);
  if (source) return `${item.extensionName} ya está lista`;
  if (action.kind === 'install-apk') throw new Error(`${item.extensionName} se instaló, pero esta versión no trae la fuente que usan tus obras.`);
  return `${item.extensionName} instalada. Su fuente aparecerá en unos segundos.`;
}

/** How far a choice got, for the log: one that stops halfway leaves this device between both answers. */
interface ChoiceTrace {
  step: string;
  done?: number;
  total?: number;
}

/** Writes a conflict or duplicate choice here and queues it for the server. */
export async function applyChoice(item: Exclude<SyncInterventionItem, MissingExtensionIntervention>, choice: SyncActionKind, account: string | undefined, trace: ChoiceTrace): Promise<string> {
  if (choice === 'keep-both') return 'Se conservan las dos';
  // rawApi: none of this is new reading, so trackers must not hear about it.
  const bridge = rawApi();
  const now = Date.now();
  let progress: SyncProgressEntry[] = [];
  let targetItems: Awaited<ReturnType<typeof bridge.getChaptersOrEpisodes>> = [];
  if (item.kind === 'duplicate-title') {
    trace.step = 'read-progress';
    const [kept, dropped] = await Promise.all([bridge.getProgressForMedia(item.local.mediaId), bridge.getProgressForMedia(item.remote.mediaId)]);
    progress = [...kept, ...dropped];
    // Without the chapter list progress could not follow, so a source that fails stops the merge.
    trace.step = 'chapters';
    if (dropped.length) targetItems = await api().getChaptersOrEpisodes(item.local.sourceId, item.local.url);
  }
  trace.step = 'plan';
  const plan = planInterventionChoice(item, choice, now, { progress, targetItems });
  // Not in the middle of what a sync or a migration is writing.
  await changeTurn(async () => {
    if (syncAccount() !== account) throw new Error('La sesión cambió mientras se aplicaba. No se cambió nada.');
    await writeChoice(item, plan, account, now, trace);
  });

  if (item.kind === 'category-conflict') return `Queda en «${categoryLabel(plan.setCategory?.category ?? '')}»`;
  if (item.kind === 'progress-conflict') return 'Avance guardado';
  if (!plan.unmatched.length) return 'Obras combinadas';
  return `Obras combinadas. ${plan.unmatched.length === 1 ? '1 avance sin equivalente sigue' : `${formatCount(plan.unmatched.length)} avances sin equivalente siguen`} en el historial.`;
}

async function writeChoice(item: Exclude<SyncInterventionItem, MissingExtensionIntervention>, plan: InterventionChoicePlan, account: string | undefined, now: number, trace: ChoiceTrace): Promise<void> {
  const bridge = rawApi();
  if (plan.setCategory) {
    trace.step = 'category';
    const { mediaId, category } = plan.setCategory;
    const name = categoryName(category);
    const known = await bridge.listCategories(item.type);
    if (name !== 'Default' && !known.some((c) => categoryName(c.name).toLowerCase() === name.toLowerCase())) await bridge.createCategory({ name, type: item.type });
    await bridge.setLibraryCategory(mediaId, category);
  }
  const rows: Array<{ saved: SyncProgressEntry; original: SyncProgressEntry }> = [];
  if (plan.saveProgress.length) Object.assign(trace, { step: 'progress', total: plan.saveProgress.length });
  for (const original of plan.saveProgress) {
    trace.done = rows.length;
    const { updatedAt: _stamped, resetAt: _reset, deviceId: _device, ...entry } = original;
    rows.push({ saved: await bridge.saveProgress(entry), original });
  }
  if (rows.length) saveAppliedLedger(recordAppliedProgress(readAppliedLedger(), rows));
  if (plan.removeFromLibrary.length) trace.step = 'library-remove';
  for (const mediaId of plan.removeFromLibrary) {
    // Another device may be asked the same and keep the other one: with both records, one of them stays.
    const target = item.kind === 'duplicate-title' && item.remote.mediaId === mediaId ? { ...item.local, id: item.local.mediaId } : null;
    const record = target && recordMigration(account, { subject: { mediaId }, target }, DEFAULT_FLAGS, item.kind === 'duplicate-title' ? item.remote.category : undefined);
    try {
      await bridge.removeFromLibrary(mediaId);
    } catch (err) {
      if (record) forgetMigration(record.id);
      throw err;
    }
    recordTombstone(mediaId, account, now);
  }
  queuePendingOps(plan.ops.map((op) => ({ ...op, account })));
}

/** The title and source an answer was about, never both versions of the data. */
function choiceContext(item: SyncInterventionItem, action: SyncInterventionAction, { step, done, total }: ChoiceTrace): LogContext {
  const about: LogContext =
    item.kind === 'missing-extension'
      ? { ...sourceContext(item.sourceId), 'source.name': item.extensionName, 'extension.pkg': action.pkg ?? item.pkg, count: item.mediaIds.length }
      : item.kind === 'duplicate-title'
        ? { ...sourceContext(item.local.sourceId), 'media.id': item.local.mediaId, reason: `se combinaba con ${item.remote.mediaId}` }
        : item.kind === 'progress-conflict'
          ? { 'media.id': item.mediaId, 'item.name': item.itemName, 'item.url': item.local.itemUrl }
          : { 'media.id': item.mediaId };
  return { 'intervention.kind': item.kind, op: action.kind, step, 'media.title': item.title, count: done, total, ...about };
}

async function run(item: SyncInterventionItem, action: SyncInterventionAction, props: SyncInterventionModalProps): Promise<void> {
  if (state.jobs[item.id]?.status === 'working') return;
  if (item.kind === 'missing-extension' && action.kind === 'migrate-search') {
    closeSyncInterventions();
    props.onMigrate(item, action.query ?? item.titles[0] ?? '');
    return;
  }
  setJob(item.id, { status: 'working', action: action.kind });
  log.breadcrumb('user', `Conflicto de sincronización · ${item.kind} → ${action.kind}`);
  const trace: ChoiceTrace = { step: item.kind === 'missing-extension' ? 'install' : 'start' };
  try {
    const message = item.kind === 'missing-extension' ? await install(item, action, props) : await applyChoice(item, action.kind, props.account, trace);
    setJob(item.id, { status: 'done', message });
    // Finished in the background: there is no checkmark left to show.
    if (!state.open) closeSyncInterventions();
  } catch (err) {
    log.error('sync', 'sync.choice_failed', `No se pudo aplicar la elección (${item.kind}, ${trace.step})`, choiceContext(item, action, trace), err);
    setJob(item.id, { status: 'error', action: action.kind, message: errorMessage(err) });
    return;
  }
  props.onResolved?.(item, action.kind);
}

/* ───────────────────────── view ───────────────────────── */

const WIDE = '(min-width: 640px)';
const subscribeWide = (l: () => void) => {
  const query = window.matchMedia(WIDE);
  query.addEventListener('change', l);
  return () => query.removeEventListener('change', l);
};
const isWide = () => window.matchMedia(WIDE).matches;

const ICONS: Record<SyncInterventionItem['kind'], M3Icon> = {
  'missing-extension': Puzzle,
  'category-conflict': FolderSync,
  'progress-conflict': History,
  'duplicate-title': Copy,
};

const WORKING: Partial<Record<SyncActionKind, string>> = {
  'install-apk': 'Descargando e instalando el APK…',
  'install-suwayomi': 'Instalando en Suwayomi…',
  'install-anime-bridge': 'Instalando en Anime Bridge…',
  merge: 'Combinando…',
};

const ORIGIN: Record<MissingExtensionIntervention['origin'], string> = {
  android: 'Viene de un dispositivo Android',
  desktop: 'Viene de un dispositivo con Anime Bridge',
  suwayomi: 'Viene de un dispositivo con Suwayomi',
  backup: 'Viene de una copia de seguridad',
  unknown: 'Viene de otro dispositivo',
};

const categoryLabel = (name: string) => (categoryName(name) === 'Default' ? 'Por defecto' : name);

function usedBy(titles: readonly string[]): string {
  if (titles.length === 1) return `«${titles[0]}» usa esta extensión`;
  return `${formatCount(titles.length)} títulos usan esta extensión: ${someOf(titles.map((t) => `«${t}»`))}`;
}

/** «A, B y 3 más». `unnamed`: how many others there are without a name to say. */
function someOf(names: readonly string[], unnamed = 0): string {
  const rest = Math.max(0, names.length - 2) + unnamed;
  return rest > 0 ? `${names.slice(0, 2).join(', ')} y ${formatCount(rest)} más` : names.join(' y ');
}

export function describe(item: SyncInterventionItem): string {
  switch (item.kind) {
    case 'missing-extension':
      if (item.sources) return `${formatCount(item.titles.length)} títulos de tu copia de seguridad las usan${item.sources.length ? `: ${someOf(item.sources, item.unnamed)}` : ''}.`;
      return `${usedBy(item.titles)}. ${ORIGIN[item.origin]}.`;
    case 'category-conflict':
      return 'La cambiaste de categoría en dos dispositivos.';
    case 'progress-conflict':
      return `${item.itemName}: hay un avance distinto en cada dispositivo.`;
    case 'duplicate-title':
      return 'La tienes guardada desde dos fuentes.';
  }
}

function progressPoint(p: SyncProgressEntry): string {
  if (p.type === 'anime') return p.total > 0 ? `${formatTime(p.position)} de ${formatTime(p.total)}` : formatTime(p.position);
  return p.total > 0 ? `Página ${p.position + 1} de ${p.total}` : `Página ${p.position + 1}`;
}

/** Readable name of a source that may not be installed here. */
function sourceName(sourceId: string): string {
  const { family, pkg, numericId } = parseSourceId(sourceId);
  if (family === 'native') return sourceId;
  if (family === 'suwayomi') return 'Suwayomi';
  return pkg?.split('.').at(-1) ?? numericId ?? sourceId;
}

/** One selectable answer to a conflict. */
interface Choice {
  action: SyncInterventionAction;
  label: string;
  value: string;
  detail?: string;
  newest?: boolean;
}

/** The two answers side by side; null when the problem is not a choice between two things. */
function choicesOf(item: SyncInterventionItem): Choice[] | null {
  if (item.kind === 'missing-extension') return null;
  const action = (kind: SyncActionKind) => item.actions.find((a) => a.kind === kind) ?? { kind, label: '' };
  if (item.kind === 'duplicate-title') {
    const [here, there] = [item.local, item.remote].map((e) => sourceName(e.sourceId));
    return [
      { action: action('merge'), label: 'Combinar', value: `Solo ${here}`, detail: 'Con el avance de ambas' },
      { action: action('keep-both'), label: 'Conservar ambas', value: `${here} y ${there}`, detail: 'Cada una con su avance' },
    ];
  }
  const [local, remote] =
    item.kind === 'category-conflict'
      ? [item.local, item.remote].map((s) => ({ value: categoryLabel(s.category), detail: undefined }))
      : [item.local, item.remote].map((s) => ({ value: progressPoint(s), detail: formatRelative(s.updatedAt) }));
  return [
    { action: action('keep-local'), label: 'Este dispositivo', ...local, newest: item.local.updatedAt > item.remote.updatedAt },
    { action: action('use-remote'), label: 'La nube', ...remote, newest: item.remote.updatedAt > item.local.updatedAt },
  ];
}

/** Selected before the user touches anything. */
function suggested(item: SyncInterventionItem): SyncActionKind | undefined {
  // «Combinar» keeps the furthest point, which is always one of the two cards.
  if (item.kind === 'progress-conflict') return item.local.position >= item.remote.position ? 'keep-local' : 'use-remote';
  return item.actions.find((a) => a.primary)?.kind;
}

function Comparison({ label, choices, value, disabled, onChange }: { label: string; choices: Choice[]; value: SyncActionKind | undefined; disabled: boolean; onChange: (kind: SyncActionKind) => void }) {
  const name = useId();
  return (
    <fieldset disabled={disabled} className="grid min-w-0 grid-cols-2 gap-2">
      <legend className="sr-only">{label}</legend>
      {choices.map(({ action, label: side, value: text, detail, newest }) => {
        const on = action.kind === value;
        return (
          <label
            key={action.kind}
            onPointerDown={m3Ripple}
            className={cn(
              'm3-state-layer flex min-w-0 cursor-pointer flex-col rounded-2xl border px-3 py-2.5 transition-colors has-disabled:cursor-default has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-md-primary',
              on ? 'border-transparent bg-md-secondary-container text-md-on-secondary-container' : 'border-md-outline-variant text-md-on-surface',
            )}
          >
            <input type="radio" name={name} checked={on} onChange={() => onChange(action.kind)} className="sr-only" />
            <span className="flex min-h-5 items-start justify-between gap-2">
              <span className={cn('text-label-medium', !on && 'text-md-on-surface-variant')}>{side}</span>
              <span aria-hidden="true" className={cn('flex size-5 shrink-0 items-center justify-center rounded-full', on ? 'bg-md-on-secondary-container text-md-secondary-container' : 'border-2 border-md-outline')}>
                {on && <IconCheck size={14} />}
              </span>
            </span>
            <span className="mt-0.5 text-body-large break-words">{text}</span>
            {detail && <span className={cn('line-clamp-2 text-body-small break-words', !on && 'text-md-on-surface-variant')}>{detail}</span>}
            {newest && (
              <span className={cn('mt-1.5 self-start rounded-full px-2 py-0.5 text-label-medium', on ? 'bg-md-on-secondary-container/12' : 'bg-md-on-surface/8 text-md-on-surface-variant')}>Más reciente</span>
            )}
          </label>
        );
      })}
    </fieldset>
  );
}

function InterventionRow({ item, job, ...props }: { item: SyncInterventionItem; job: Job | undefined } & SyncInterventionModalProps) {
  const working = job?.status === 'working';
  const apk = item.actions.find((a) => a.kind === 'install-apk');
  const stage = useApkInstallStage(apk?.apk?.pkg ?? apk?.pkg, working && job.action === 'install-apk');
  const [picked, setPicked] = useState(() => (job?.status === 'error' ? job.action : suggested(item)));
  if (job?.status === 'done') {
    return (
      <div role="status" className="animate-fade-in">
        <M3ListItem leading={<CircleCheck size={24} className="shrink-0 text-md-primary" />} title={item.title} subtitle={job.message} className="px-2" />
      </div>
    );
  }
  const actions = item.actions.filter((a) => a.kind !== 'install-anime-bridge' || props.onInstallAnimeBridge);
  const primary = actions.find((a) => a.primary) ?? actions[0];
  const choices = choicesOf(item);
  const choice = choices?.find((c) => c.action.kind === picked);
  const labelOf = (action: SyncInterventionAction, label: string) => (job?.status === 'error' && action.kind === job.action ? 'Reintentar' : label);
  const skip = (
    <M3Button variant="text" onClick={() => skipSyncIntervention(item.id)}>
      Omitir por ahora
    </M3Button>
  );
  return (
    <section aria-label={item.title} aria-busy={working}>
      <M3ListItem icon={ICONS[item.kind]} title={item.kind === 'missing-extension' ? `${item.sources ? 'Faltan' : 'Falta'} ${item.extensionName}` : item.title} subtitle={describe(item)} className="px-2" />
      <div className="flex flex-col gap-3 px-6 pb-4">
        {choices && <Comparison label={describe(item)} choices={choices} value={picked} disabled={working} onChange={setPicked} />}
        {item.kind === 'missing-extension' && item.hint && <p className="text-body-medium text-md-on-surface-variant">{item.hint}</p>}
        {job?.status === 'error' && (
          <p role="alert" className="flex items-start gap-2 rounded-xl bg-md-error-container px-3 py-2.5 text-body-medium text-md-on-error-container">
            <CircleAlert size={18} className="mt-px shrink-0" />
            <span className="min-w-0 break-words">{job.message}</span>
          </p>
        )}
        {working ? (
          <p role="status" className="flex min-h-10 items-center gap-3 text-body-medium text-md-on-surface">
            <LoaderCircle size={20} className="shrink-0 animate-spin text-md-primary" />
            {stage ?? WORKING[job.action] ?? 'Guardando…'}
          </p>
        ) : choices ? (
          <div className="flex flex-wrap justify-end gap-2">
            {skip}
            <M3Button variant="tonal" disabled={!choice} onClick={() => choice && void run(item, choice.action, props)}>
              {choice ? labelOf(choice.action, 'Aplicar') : 'Aplicar'}
            </M3Button>
          </div>
        ) : (
          <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap">
            {actions.map((action) => (
              <M3Button key={action.kind} variant={action === primary ? 'tonal' : 'outlined'} onClick={() => void run(item, action, props)}>
                {labelOf(action, action.label)}
              </M3Button>
            ))}
            {skip}
          </div>
        )}
      </div>
    </section>
  );
}

export function SyncInterventionModal(props: SyncInterventionModalProps) {
  const { items, jobs, open, focus } = useSyncExternalStore(subscribe, getState, getState);
  const wide = useSyncExternalStore(subscribeWide, isWide, () => false);
  const visible = focus ? items.filter((i) => focus.includes(i.id)) : items;
  const pending = visible.filter((i) => jobs[i.id]?.status !== 'done').length;
  const showing = open && visible.length > 0;

  // A sync that finds everything solved empties the list: do not leave the popup half open.
  useEffect(() => {
    if (open && !visible.length) closeSyncInterventions();
  }, [open, visible.length]);

  const headline = pending === 0 ? 'Todo resuelto' : pending === 1 ? '1 cosa por revisar' : `${formatCount(pending)} cosas por revisar`;
  const title = (
    <>
      {headline}
      <span className="block pt-1 text-body-medium text-md-on-surface-variant">{pending === 0 ? 'Puedes seguir donde lo dejaste.' : 'La sincronización necesita tu decisión.'}</span>
    </>
  );
  const list: ReactNode = visible.map((item, i) => (
    <div key={item.id}>
      {i > 0 && <M3Divider className="mx-6 mb-2" />}
      <InterventionRow item={item} job={jobs[item.id]} {...props} />
    </div>
  ));
  const closeLabel = pending === 0 ? 'Listo' : 'Cerrar';

  if (wide) {
    return (
      <M3Dialog open={showing} onClose={closeSyncInterventions} title={title} flush className="sm:max-w-[560px]" actions={[{ label: closeLabel, onClick: closeSyncInterventions }]}>
        {list}
      </M3Dialog>
    );
  }
  return (
    <M3BottomSheet open={showing} onClose={closeSyncInterventions} title={title} ariaLabel={headline}>
      {list}
      <div className="flex justify-end px-6 pt-2">
        <M3Button variant="text" onClick={closeSyncInterventions}>
          {closeLabel}
        </M3Button>
      </div>
    </M3BottomSheet>
  );
}
