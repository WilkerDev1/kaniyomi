/** Where a menu opens. Pure: `tests/menu-placement.test.mts` runs it in Node. */

export interface MenuPlace {
  side: 'down' | 'up';
  /** Its top edge, in the coordinates of the button. */
  top: number;
  /** The menu scrolls inside this when its options do not fit. */
  maxHeight: number;
}

/**
 * Below the button if the whole menu fits there; if not, above; if it fits in neither, over the button, so all the options
 * are seen. Only a menu taller than `bounds` scrolls.
 */
export function placeMenu(trigger: { top: number; bottom: number }, menuHeight: number, bounds: { top: number; bottom: number }, margin = 8): MenuPlace {
  const first = bounds.top + margin;
  const last = Math.max(first, bounds.bottom - margin);
  const maxHeight = last - first;
  const height = Math.min(menuHeight, maxHeight);
  const below = last - trigger.bottom;
  const above = trigger.top - first;
  const side = height <= below || (height > above && below >= above) ? 'down' : 'up';
  const top = side === 'down' ? trigger.bottom : trigger.top - height;
  return { side, top: Math.max(first, Math.min(top, last - height)), maxHeight };
}
