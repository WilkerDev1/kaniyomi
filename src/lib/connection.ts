/**
 * Android takes the network away from an app a few seconds after it goes to the background: every
 * request fails at once, and `navigator.onLine` does not say so. That says nothing about the sources,
 * so it counts as the device being offline until the app is in view again.
 *
 * It tells with the window's own `offline` and `online` events, so whoever already waits for the
 * connection also waits for this, and goes on by itself on return.
 */

/** Coming back takes a moment: what fails meanwhile was still the cut. */
export const SETTLE_MS = 1000;
/** Some phones leave the network on in the background: then what failed was only a site. */
export const TRY_AGAIN_MS = 60_000;

interface ConnectionOptions {
  /** Whether the system cuts the network of hidden apps. */
  cuts: boolean;
  announce: (event: 'offline' | 'online') => void;
}

export function createConnection({ cuts, announce }: ConnectionOptions) {
  let hidden = false;
  let settling = false;
  let cut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waiting: Array<() => void> = [];

  const over = () => {
    settling = false;
    if (!cut) return;
    cut = false;
    waiting.splice(0).forEach((go) => go());
    announce('online');
  };
  const again = (ms: number) => {
    clearTimeout(timer);
    timer = setTimeout(over, ms);
  };

  return {
    isCut: () => cut,
    /** Nobody answered a request. Returns whether that was the cut and not the site. */
    unanswered(): boolean {
      if (!cuts || !(hidden || settling)) return false;
      if (!cut) {
        cut = true;
        if (hidden) again(TRY_AGAIN_MS);
        announce('offline');
      }
      return true;
    },
    visibility(isHidden: boolean): void {
      if (!cuts || hidden === isHidden) return;
      hidden = isHidden;
      settling = !hidden;
      if (settling) again(SETTLE_MS);
      else if (!cut) clearTimeout(timer);
      else again(TRY_AGAIN_MS);
    },
    /** Resolves when the network is not cut. */
    whenBack: (): Promise<void> => (cut ? new Promise((resolve) => waiting.push(resolve)) : Promise.resolve()),
  };
}

const inBrowser = typeof window !== 'undefined' && typeof document !== 'undefined';

export const connection = createConnection({
  cuts: inBrowser && /android/i.test(navigator.userAgent),
  announce: (event) => void window.dispatchEvent(new Event(event)),
});

if (inBrowser) document.addEventListener('visibilitychange', () => connection.visibility(document.visibilityState === 'hidden'));
