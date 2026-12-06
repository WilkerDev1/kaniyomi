import type { ActivityEvent } from '@shared/social-types';

export const KIND_VERB: Record<ActivityEvent['kind'], string> = {
  started: 'empezó',
  completed_item: 'completó',
  added_library: 'añadió a su biblioteca',
  recommended: 'recomendó',
  joined_group: 'se unió al club',
  shared_extension: 'compartió la extensión',
  shared_media: 'compartió',
};

/** Plain-text one-liner for compact activity lists. */
export function activityLine(ev: ActivityEvent): string {
  const subject = ev.mediaTitle ? ` «${ev.mediaTitle}»` : '';
  const item = ev.itemName ? ` · ${ev.itemName}` : '';
  return `${ev.displayName} ${KIND_VERB[ev.kind] ?? ev.kind}${subject}${item}`;
}
