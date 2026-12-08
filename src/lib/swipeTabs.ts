import { useLayoutEffect, useRef, type CSSProperties, type RefObject, type TouchEvent as ReactTouchEvent } from 'react';

/** Movement that decides whether a touch scrolls the list or changes tab. */
const SLOP = 10;
/** Part of the width, or speed in px/ms, from which letting go changes tab. */
const COMMIT_RATIO = 0.25;
const COMMIT_SPEED = 0.4;
const MIN_FLICK = 30;
/** What opens over the tabs is inside them for React (portals) or for the DOM (`data-no-tab-swipe`). */
const IGNORED = 'dialog, [role="dialog"], [role="menu"], input, textarea, select, [data-no-tab-swipe]';

/** `null` while it is too early to tell. Vertical wins when in doubt: lists scroll far more often. */
export function swipeAxis(dx: number, dy: number): 'x' | 'y' | null {
  if (Math.hypot(dx, dy) < SLOP) return null;
  return Math.abs(dx) > Math.abs(dy) * 1.5 ? 'x' : 'y';
}

/** Tabs to move after a horizontal drag of `dx` px that lasted `ms`: the finger goes left for the next one. */
export function swipeStep(dx: number, ms: number, width: number): -1 | 0 | 1 {
  const distance = Math.abs(dx);
  const flick = distance >= MIN_FLICK && distance / Math.max(1, ms) >= COMMIT_SPEED;
  if (!flick && distance < width * COMMIT_RATIO) return 0;
  return dx < 0 ? 1 : -1;
}

function scrollsSideways(from: Element, until: Element): boolean {
  for (let el: Element | null = from; el && el !== until; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)) return true;
  }
  return false;
}

/** Spread on the panel below the tabs: a sideways swipe selects the previous or next one, as in Mihon. */
export function useSwipeTabs<T extends string, E extends HTMLElement = HTMLDivElement>({
  values,
  value,
  onChange,
  ref,
}: {
  values: readonly T[];
  value: T;
  onChange: (value: T) => void;
  ref: RefObject<E | null>;
}) {
  /** Ends the gesture under way. */
  const cancel = useRef<() => void>(() => undefined);
  const entering = useRef<-1 | 0 | 1>(0);
  const latest = useRef({ values, value, onChange });
  useLayoutEffect(() => {
    latest.current = { values, value, onChange };
  });
  useLayoutEffect(() => () => cancel.current(), []);

  // The new panel comes in from the side the finger pulled it from.
  useLayoutEffect(() => {
    const step = entering.current;
    entering.current = 0;
    if (!step || document.documentElement.classList.contains('k-reduced-motion') || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    ref.current?.animate?.([{ translate: `${step * 30}% 0`, opacity: 0.2 }, { translate: '0 0', opacity: 1 }], { duration: 220, easing: 'cubic-bezier(0.2, 0, 0, 1)' });
  }, [value, ref]);

  const onTouchStart = (e: ReactTouchEvent<E>) => {
    cancel.current();
    const target = e.target as Element;
    const panel = e.currentTarget;
    if (e.touches.length !== 1 || values.length < 2 || !panel.contains(target) || target.closest(IGNORED) || scrollsSideways(target, panel)) return;

    const { clientX: x, clientY: y, identifier } = e.touches[0];
    const start = e.timeStamp;
    let dragging = false;
    const neighbour = (step: number): T | undefined => {
      const { values: all, value: now } = latest.current;
      const index = all.indexOf(now);
      return index < 0 ? undefined : all[index + step];
    };
    const listeners = new AbortController();
    cancel.current = () => {
      listeners.abort();
      // Nothing stays behind: a `translate`, even zero, would trap the full-screen steps inside the panel.
      panel.style.translate = '';
    };

    // On the element itself: if a list that loads removes it, the rest of the touch no longer reaches the panel.
    const on = (type: 'touchmove' | 'touchend' | 'touchcancel', run: (touch: Touch, at: number) => void) =>
      target.addEventListener(
        type,
        (event) => {
          const touch = [...(event as TouchEvent).changedTouches].find((t) => t.identifier === identifier);
          if (touch) run(touch, event.timeStamp);
        },
        { signal: listeners.signal, passive: true },
      );
    on('touchmove', (touch) => {
      const dx = touch.clientX - x;
      if (!dragging) {
        const axis = swipeAxis(dx, touch.clientY - y);
        if (axis === 'y') cancel.current();
        if (axis !== 'x') return;
        dragging = true;
      }
      panel.style.translate = `${dx * (neighbour(dx < 0 ? 1 : -1) === undefined ? 0.15 : 0.6)}px 0`;
    });
    on('touchend', (touch, at) => {
      cancel.current();
      const step = dragging ? swipeStep(touch.clientX - x, at - start, panel.clientWidth) : 0;
      const next = step ? neighbour(step) : undefined;
      if (next === undefined) return;
      entering.current = step;
      latest.current.onChange(next);
    });
    on('touchcancel', () => cancel.current());
  };

  return { style: { touchAction: 'pan-y' } satisfies CSSProperties, onTouchStart };
}
