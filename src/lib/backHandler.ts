/**
 * Back navigation for the whole app: Android button / gesture, WebView history and mouse back buttons.
 *
 * Whatever is open registers a handler; one Back press closes exactly one thing, topmost first.
 * At the root, the first press asks for confirmation and a second one within 2 s leaves the app.
 */
import { useLayoutEffect, useMemo, useRef } from 'react';

export const BACK_PRIORITY = { MODAL: 100, PLAYER: 90, DETAIL: 80, SUBVIEW: 70, TAB: 50, ROOT: 0 } as const;

/** Returns `true` when it consumed the press, `false` to let the next handler try. */
export type BackHandler = () => boolean;
export type BackResult = 'handled' | 'confirm-exit' | 'exit';

/** Fired on `window` after the first Back press at the root: show «Pulsa atrás de nuevo para salir». */
export const BACK_EXIT_PROMPT_EVENT = 'kaniyomi:back-exit-prompt';
/** Dispatched on `window` by the Android shell when it cannot call `__kaniyomiHandleBack`. */
export const ANDROID_BACK_EVENT = 'kaniyomi:android-back';
/** How long the second press at the root counts as a confirmation; also how long to show the prompt. */
export const BACK_EXIT_WINDOW_MS = 2000;

declare global {
  interface Window {
    /** Called by the Android shell (`OnBackPressedCallback`). Present while the global listener is installed. */
    __kaniyomiHandleBack?: () => BackResult;
  }
}

/* ───────────── Handler stack ───────────── */

interface Entry {
  priority: number;
  /** Larger = opened later = runs first within its priority. */
  order: number;
  handler: BackHandler;
}

const entries = new Set<Entry>();
let sequence = 0;

function add(entry: Entry): () => void {
  entries.add(entry);
  return () => {
    entries.delete(entry);
  };
}

/** Higher priority runs first; within one priority, the last registered. Returns the unregister function. */
export function registerBackHandler(priority: number, handler: BackHandler): () => void {
  return add({ priority, order: ++sequence, handler });
}

/** Registers `handler` while `enabled`. It always calls the latest closure, so it needs no memoizing. */
export function useBackHandler(enabled: boolean, priority: number, handler: BackHandler): void {
  const latest = useRef(handler);
  useLayoutEffect(() => {
    latest.current = handler;
  });

  // Effects run child-first but rendering is parent-first, so the turn is taken while rendering:
  // a sub-screen enabled in the same commit as its parent still closes before it.
  const order = useMemo(() => (enabled ? ++sequence : 0), [enabled]);
  useLayoutEffect(() => {
    if (!enabled) return;
    return add({ priority, order, handler: () => latest.current() });
  }, [enabled, priority, order]);
}

/* ───────────── Dispatch ───────────── */

let exitPromptAt: number | null = null;

async function minimizeApp(): Promise<void> {
  try {
    await window.kaniyomi?.minimizeAndroidApp?.();
  } catch (err) {
    console.error('[back] could not minimize the app', err);
  }
}

/** Runs one Back press through the stack. */
export function handleSystemBack(): BackResult {
  const ordered = [...entries].sort((a, b) => b.priority - a.priority || b.order - a.order);
  for (const entry of ordered) {
    // An earlier handler that fell through may have unregistered this one.
    if (!entries.has(entry)) continue;
    try {
      if (entry.handler()) {
        exitPromptAt = null;
        return 'handled';
      }
    } catch (err) {
      // A broken screen must not leave the user without a Back button.
      console.error('[back] handler failed', err);
    }
  }

  const now = performance.now();
  if (exitPromptAt !== null && now - exitPromptAt <= BACK_EXIT_WINDOW_MS) {
    exitPromptAt = null;
    void minimizeApp();
    return 'exit';
  }
  exitPromptAt = now;
  window.dispatchEvent(new CustomEvent(BACK_EXIT_PROMPT_EVENT));
  return 'confirm-exit';
}

/* ───────────── System entry points ───────────── */

type Channel = 'native' | 'event' | 'history';

/** Some Android versions report one press both as a key (WebView history) and to the activity callback. */
const DUPLICATE_MS = 250;
let last: { channel: Channel; at: number; result: BackResult } | null = null;

/** The same press arriving through a second channel is not a second press. */
function receive(channel: Channel): BackResult {
  const at = performance.now();
  if (last && last.channel !== channel && at - last.at < DUPLICATE_MS) return last.result;
  const result = handleSystemBack();
  last = { channel, at, result };
  return result;
}

const isGuard = (state: unknown): boolean => Boolean((state as { kaniyomiGuard?: boolean } | null)?.kaniyomiGuard);

/** Keeps one spare history entry above the page, so going back pops it instead of leaving the app. */
function armGuard(): void {
  if (!isGuard(history.state)) history.pushState({ kaniyomiGuard: true }, '');
}

/** Routes every system Back through `handleSystemBack`. Install once, from the app shell; returns the uninstaller. */
export function installGlobalBackListener(): () => void {
  const onNative = () => receive('native');
  const onEvent = () => void receive('event');
  const onPopState = (e: PopStateEvent) => {
    // Landing on the guard means «forward», not «back».
    if (isGuard(e.state)) return;
    // Re-armed even after `exit`: Android only minimizes the app, and it comes back on this same page.
    armGuard();
    receive('history');
  };

  window.__kaniyomiHandleBack = onNative;
  window.addEventListener(ANDROID_BACK_EVENT, onEvent);
  window.addEventListener('popstate', onPopState);
  armGuard();

  return () => {
    if (window.__kaniyomiHandleBack === onNative) delete window.__kaniyomiHandleBack;
    window.removeEventListener(ANDROID_BACK_EVENT, onEvent);
    window.removeEventListener('popstate', onPopState);
  };
}
