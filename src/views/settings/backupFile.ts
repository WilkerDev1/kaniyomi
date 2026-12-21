/** A copy that was picked to restore: read once, without writing anything, and what the screen says of it. */
import type { AppSettings, BackupContents, ExtensionMeta } from '@shared/types';
import { api } from '@/lib/api';
import { jsonContents, parseBackup } from '@/lib/backup';
import { resolveSavedSource } from '@/lib/backupSource';
import { loadBackupSourceNames } from '@/lib/migration';
import { blobToBase64 } from '@/lib/saveFile';
import { installedSources } from './backups';

export interface PickedBackup {
  /** Its bytes, already in memory: the file may be gone when the user decides. */
  blob: Blob;
  name: string;
  json: boolean;
  contents: BackupContents;
  /** App that made it, as the user knows it. */
  origin: string;
  /** Epoch milliseconds, when something says it. */
  madeAt: number | null;
  /** Sources of its titles that are not here, by name. */
  missing: string[];
}

export interface Device {
  extensions: readonly ExtensionMeta[];
  settings: Pick<AppSettings, 'suwayomiEnabled' | 'animeBridgeEnabled'> | null;
}

const NOTHING_CHANGED = 'No se cambió nada en tu biblioteca';

export async function readBackup(file: Blob, name: string, device: Device, storedAt?: number): Promise<PickedBackup> {
  const blob = new Blob([
    await file.arrayBuffer().catch((err: unknown) => {
      throw new Error(`No se pudo leer el archivo. Vuelve a elegirlo. ${NOTHING_CHANGED}`, { cause: err });
    }),
  ]);
  if (!blob.size) throw new Error(`El archivo está vacío. ${NOTHING_CHANGED}`);
  const json = isJson(name) || (await blob.slice(0, 200).text()).includes('"kaniyomi-backup"');
  const contents = json
    ? jsonContents(parseBackup(await blob.text()))
    : await api().inspectBackup({ dataBase64: await blobToBase64(blob), fileName: name, installedSources: installedSources(device.extensions) });
  // An earlier copy may have named a source that this one does not.
  const names = await loadBackupSourceNames().catch(() => ({}));
  return { blob, name, json, contents, origin: originOf(contents.format, name), madeAt: contents.createdAt ?? storedAt ?? dateInName(name), missing: missingSources(contents, device, names) };
}

const isJson = (name: string) => /\.json$/i.test(name);

/** The package that the other apps put before the date in the name of the file. */
const APPS: ReadonlyArray<[prefix: RegExp, app: string]> = [
  [/^xyz\.jmir\.tachiyomi/i, 'Aniyomi'],
  [/^app\.anikku/i, 'Anikku'],
  [/^app\.mihon/i, 'Mihon'],
  [/^app\.komikku/i, 'Komikku'],
  [/^eu\.kanade\.tachiyomi/i, 'Tachiyomi'],
];

export function originOf(format: BackupContents['format'], name: string): string {
  if (format === 'kaniyomi') return 'Kaniyomi';
  return APPS.find(([prefix]) => prefix.test(name))?.[1] ?? (format === 'aniyomi' ? 'Aniyomi o Anikku' : 'Mihon o Tachiyomi');
}

/** «app.mihon_2026-12-01_20-15.tachibk»: the other apps say the date nowhere else. */
export function dateInName(name: string): number | null {
  const found = /(\d{4})-(\d{2})-(\d{2})(?:_(\d{2})-(\d{2}))?/.exec(name);
  if (!found) return null;
  const [year, month, day, hour = 12, minute = 0] = found.slice(1).map((n) => (n === undefined ? undefined : Number(n)));
  const date = new Date(year!, month! - 1, day, hour, minute);
  return date.getMonth() === month! - 1 && date.getTime() <= Date.now() + 86_400_000 ? date.getTime() : null;
}

/** «-», a number or nothing: the other apps write that when they did not know the name either. */
const readable = (name: string) => /\p{L}/u.test(name);

/** By name, the ones with most titles first. Those without one go together at the end. */
export function missingSources({ sources }: Pick<BackupContents, 'sources'>, { extensions, settings }: Device, known: Readonly<Record<string, string>> = {}): string[] {
  const context = { isAndroid: false, suwayomiEnabled: Boolean(settings?.suwayomiEnabled), animeBridgeEnabled: Boolean(settings?.animeBridgeEnabled) };
  const names = new Set<string>();
  let nameless = 0;
  for (const { sourceId, type, name } of [...sources].sort((a, b) => b.titles - a.titles)) {
    const found = resolveSavedSource({ sourceId, type, title: '', url: '' }, extensions, context);
    if (found.status !== 'missing') continue;
    const own = readable(name) ? name : (known[sourceId] ?? (sourceId.startsWith('backup:') ? '' : found.intervention.extensionName));
    if (own) names.add(own);
    else nameless++;
  }
  return [...names, ...(nameless ? [nameless === 1 ? 'Una fuente que la copia no nombra' : `${nameless} fuentes que la copia no nombra`] : [])];
}

/* ───────────── between the screens ───────────── */

let picked: PickedBackup | null = null;
export const setPicked = (backup: PickedBackup | null): void => void (picked = backup);
export const getPicked = (): PickedBackup | null => picked;
