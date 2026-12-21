/**
 * What a copy has and this device keeps outside the database: bookmarks and links to trackers. It
 * never replaces what is here. When not everything fits, it says how much was left out, in the
 * result and in the log.
 */
import type { TrackerBinding } from '../../packages/trackers';
import { importBookmarks } from './bookmarks';
import { log } from './diagnostics';
import { formatCount } from './format';
import { importTrackerBindings } from './trackerStore';

export interface LocalRestore {
  /** Bookmarks of the copy that are here now, whether they already were or not. */
  bookmarks: number;
  trackers: number;
  warnings: string[];
}

/** `bookmarks`: chapters by media id, the most important titles first. */
export function restoreLocal(bookmarks: ReadonlyArray<readonly [mediaId: string, urls: readonly string[]]>, tracking: readonly unknown[]): LocalRestore {
  const warnings: string[] = [];
  const say = (n: number, one: string, many: string) => (n === 1 ? one : many.replace('{n}', formatCount(n)));
  const marks = importBookmarks(bookmarks);
  if (marks.leftOut) {
    warnings.push(say(marks.leftOut, '1 marcador no cabe en este dispositivo y se quedó fuera', '{n} marcadores no caben en este dispositivo y se quedaron fuera'));
    log.warn('restore', 'restore.bookmarks_left_out', 'Marcadores de la copia que no caben en este dispositivo', {
      count: marks.leftOut,
      reason: 'no queda espacio en localStorage',
      stats: { kept: marks.kept, leftOut: marks.leftOut, titlesLeftOut: marks.titlesLeftOut.length },
      samples: marks.titlesLeftOut.slice(0, 10).map((id) => ({ 'media.id': id })),
    });
  }
  const links = importTrackerBindings(tracking as TrackerBinding[]);
  if (links.leftOut) {
    warnings.push(say(links.leftOut, '1 seguimiento no cabe en este dispositivo y se quedó fuera', '{n} seguimientos no caben en este dispositivo y se quedaron fuera'));
    log.warn('restore', 'restore.trackers_left_out', 'Seguimientos de la copia que no caben en este dispositivo', { count: links.leftOut, reason: 'no queda espacio en localStorage' });
  }
  return { bookmarks: marks.kept, trackers: links.kept, warnings };
}
