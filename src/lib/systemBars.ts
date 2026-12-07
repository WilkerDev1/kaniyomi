/**
 * Android draws the page behind the status and navigation bars, and colors their icons from the
 * system's dark mode. This makes them follow what Kaniyomi paints there: the active theme, or the
 * reader and the player while they are open.
 */
import { useEffect } from 'react';
import { getActiveM3Theme, subscribeM3Theme } from '@/theme/m3Themes';

const screens: Array<{ dark: boolean }> = [];
let sent: boolean | null = null;

function sync(): void {
  const dark = screens.at(-1)?.dark ?? getActiveM3Theme().isDark;
  if (dark === sent || !/android/i.test(navigator.userAgent)) return;
  sent = dark;
  window.kaniyomi?.setSystemBars?.(dark).catch((e: unknown) => {
    sent = null;
    console.warn('[theme] system bars not updated:', e);
  });
}

export function startSystemBars(): void {
  subscribeM3Theme(sync);
  sync();
}

/** For a full-screen surface that does not follow the theme. `dark`: what it paints under the bars. */
export function useSystemBars(dark: boolean): void {
  useEffect(() => {
    const entry = { dark };
    screens.push(entry);
    // Deferred: a change of `dark` runs the cleanup first, and must not flash the theme's color.
    queueMicrotask(sync);
    return () => {
      screens.splice(screens.indexOf(entry), 1);
      queueMicrotask(sync);
    };
  }, [dark]);
}
