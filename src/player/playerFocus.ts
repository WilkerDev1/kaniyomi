import { useCallback, useEffect, useRef, type MouseEvent, type RefObject } from 'react';

/** The button that leaves the reader or the player. */
export const LEAVE_BUTTON = { 'data-leave': '' };

/**
 * Focus inside the reader and the player: it starts on the button that closes them, and goes back to the button that opened
 * a sheet when the sheet closes. A press takes the focus off the buttons, so the sheet cannot know by itself.
 */
export function usePlayerFocus(root: RefObject<HTMLElement | null>, sheetOpen: boolean): { onClickCapture: (e: MouseEvent<HTMLElement>) => void } {
  const pressed = useRef<HTMLElement | null>(null);

  const land = useCallback(
    (first: HTMLElement | null) => {
      const el = root.current;
      if (!el || (document.activeElement !== document.body && el.contains(document.activeElement))) return;
      // With the controls hidden no button takes it; then the reader itself, so it is not left on what it covers.
      for (const target of [first, el.querySelector<HTMLElement>('[data-leave]'), el]) {
        if (!target?.isConnected || target.closest('[inert]')) continue;
        target.focus({ preventScroll: true });
        if (document.activeElement === target) return;
      }
    },
    [root],
  );

  useEffect(() => land(null), [land]);

  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !sheetOpen) {
      wasOpen.current = false;
      const frame = window.requestAnimationFrame(() => land(pressed.current));
      return () => window.cancelAnimationFrame(frame);
    }
    wasOpen.current = sheetOpen;
  }, [sheetOpen, land]);

  return {
    onClickCapture: (e) => {
      // The sheets are React children too, but not inside this element.
      const button = e.target instanceof Element ? e.target.closest<HTMLElement>('button') : null;
      if (button && e.currentTarget.contains(button)) pressed.current = button;
    },
  };
}
