/**
 * What was going on when Android ended the process of the page (`PageProcess.kt`). The page that takes
 * its place starts from scratch: this is how it offers to go on with what was cut.
 */
import type { ProgressEntry } from '@shared/types';
import { writeStored } from './storage';

const KEY = 'kaniyomi:page.doing';

export interface Doing {
  /** Title open in the reader or the player. Never in incognito. */
  media?: string;
  /** «Sincronizar ahora» was under way. */
  sync?: boolean;
}

export function noteDoing(doing: Doing): void {
  writeStored(KEY, doing.media || doing.sync ? doing : null);
}

/** What the page before this one was doing. Read it before the first `noteDoing`. */
export function leftHalfway(): Doing {
  try {
    const { media, sync } = (JSON.parse(localStorage.getItem(KEY) ?? 'null') ?? {}) as Doing;
    return { media: typeof media === 'string' ? media : undefined, sync: sync === true };
  } catch {
    return {};
  }
}

export interface RecoveryNotice {
  message: string;
  action?: { label: string; does: 'resume' | 'sync' };
}

/** `latest`: the last progress of the title that was open. `autoSync` goes on by itself. */
export function recoveryNotice(doing: Doing, latest: ProgressEntry | undefined, autoSync: boolean): RecoveryNotice {
  const reloaded = 'La pantalla se ha recargado.';
  if (latest) return { message: `${reloaded} Tu progreso está guardado`, action: { label: latest.type === 'anime' ? 'Seguir viendo' : 'Seguir leyendo', does: 'resume' } };
  if (doing.sync && !autoSync) return { message: `${reloaded} Falta terminar la sincronización`, action: { label: 'Continuar', does: 'sync' } };
  return { message: `${reloaded} Tus datos están guardados` };
}
