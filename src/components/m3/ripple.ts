import type { PointerEvent } from 'react';

/** Starts the `.m3-state-layer` ripple at the touch point. Use as `onPointerDown`. */
export function m3Ripple(e: PointerEvent<HTMLElement>): void {
  const el = e.currentTarget;
  const r = el.getBoundingClientRect();
  el.style.setProperty('--m3-ripple-x', `${e.clientX - r.left}px`);
  el.style.setProperty('--m3-ripple-y', `${e.clientY - r.top}px`);
}
