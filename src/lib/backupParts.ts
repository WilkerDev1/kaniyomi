/**
 * What the user picks to save in a copy, or to recover from one. Pure. The core has the same rules (`BackupParts` in
 * src-tauri/src/backup.rs) and applies them again: hiding a row is not enough.
 */
import type { BackupContents, BackupParts } from '@shared/types';
import { writeStored } from './storage';

export type BackupPart = keyof BackupParts;

export const NO_PARTS: Readonly<BackupParts> = {
  library: false,
  progress: false,
  outside: false,
  bookmarks: false,
  tracking: false,
  categories: false,
  repos: false,
  settings: false,
  sourceSettings: false,
  logins: false,
};
export const PARTS = Object.keys(NO_PARTS) as BackupPart[];
/** When nobody picks, as in the automatic copies: all but the logins. */
export const USUAL_PARTS: Readonly<BackupParts> = { ...(Object.fromEntries(PARTS.map((p) => [p, true])) as unknown as BackupParts), logins: false };

/** What each one needs to make sense. */
export const NEEDS: Partial<Record<BackupPart, BackupPart>> = { progress: 'library', bookmarks: 'library', tracking: 'library', outside: 'progress' };

/** Without those that need another one that is not picked. */
export function normalizeParts(parts: Readonly<BackupParts>): BackupParts {
  const usable = (p: BackupPart): boolean => parts[p] === true && (!NEEDS[p] || usable(NEEDS[p]!));
  return Object.fromEntries(PARTS.map((p) => [p, usable(p)])) as unknown as BackupParts;
}

export const anyPart = (parts: Readonly<BackupParts>): boolean => Object.values(normalizeParts(parts)).some(Boolean);

/** What a copy has, as parts. */
export function partsOf(c: BackupContents): BackupParts {
  return normalizeParts({
    library: c.manga + c.anime + c.outside + c.damaged > 0,
    progress: c.progress > 0,
    outside: c.outside > 0,
    bookmarks: c.bookmarks > 0,
    tracking: c.tracking > 0,
    categories: c.categories > 0,
    repos: c.repos > 0,
    settings: c.settings,
    sourceSettings: c.sourceSettings > 0,
    logins: c.logins.length > 0,
  });
}

const CHOICE_KEY = 'kaniyomi:backup.parts';

/** The choice of the last copy. The logins always start off: they have to be asked for each time. */
export function rememberedParts(): BackupParts {
  try {
    const stored = JSON.parse(localStorage.getItem(CHOICE_KEY) ?? 'null') as Partial<BackupParts> | null;
    const known = PARTS.filter((p) => typeof stored?.[p] === 'boolean').map((p) => [p, stored![p]]);
    return { ...USUAL_PARTS, ...Object.fromEntries(known), logins: false };
  } catch {
    return { ...USUAL_PARTS };
  }
}
export function rememberParts({ logins: _asked, ...parts }: Readonly<BackupParts>): void {
  writeStored(CHOICE_KEY, parts);
}
