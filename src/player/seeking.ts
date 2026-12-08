import { useCallback, useMemo, useRef, type RefObject } from 'react';

/** Openings start in the first minutes, also after a cold open. `KaniyomiPlayerActivity` uses the same numbers. */
const INTRO_WINDOW_SECS = 300;
const INTRO_WINDOW_RATIO = 0.3;

/** Whether «Saltar intro» makes sense at `time`. Once used at `skippedAt`, only going back brings it again. */
export function offersSkipIntro(time: number, duration: number, skipSecs: number, skippedAt: number | null): boolean {
  if (!Number.isFinite(duration) || duration <= skipSecs * 2) return false;
  if (time >= Math.min(INTRO_WINDOW_SECS, duration * INTRO_WINDOW_RATIO)) return false;
  return skippedAt === null || time < skippedAt - 2;
}

/** Holding an arrow key asks for dozens of jumps a second, and each one discards what was loading. */
const SEEK_GAP_MS = 250;
/** Time for the copied frame to reach the screen before the video loses its own. */
const PAINT_MS = 50;
/** Time for the new frame to reach the screen after `seeked`. */
const NEW_FRAME_MS = 100;
/** WebKitGTK paints black from the moment it seeks until the new frame. Chromium keeps the old one. */
const BLANKS_ON_SEEK = typeof navigator !== 'undefined' && /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium/.test(navigator.userAgent);

/** Jumps grouped in time, with the last frame painted over the video until the new one is ready. */
export function useSeek(videoRef: RefObject<HTMLVideoElement | null>, frameRef: RefObject<HTMLCanvasElement | null>) {
  const waiting = useRef<{ to: number; timer: number } | null>(null);
  const lastAt = useRef(0);
  const held = useRef(false);
  const releaseTimer = useRef<number | undefined>(undefined);

  /** Whether a frame has just been put over the video. */
  const hold = useCallback((): boolean => {
    window.clearTimeout(releaseTimer.current);
    const video = videoRef.current;
    const canvas = frameRef.current;
    if (!BLANKS_ON_SEEK || held.current || !video || !canvas || !video.videoWidth || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return false;
    try {
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      canvas.getContext('2d')?.drawImage(video, 0, 0);
      canvas.style.visibility = 'visible';
      held.current = true;
      return true;
    } catch {
      return false; // The frame cannot be copied: seek as usual.
    }
  }, [videoRef, frameRef]);

  const release = useCallback(() => {
    window.clearTimeout(releaseTimer.current);
    held.current = false;
    if (frameRef.current) frameRef.current.style.visibility = 'hidden';
  }, [frameRef]);

  /** For `seeked` and `playing`. */
  const settled = useCallback(() => {
    if (!held.current || waiting.current || videoRef.current?.seeking) return;
    window.clearTimeout(releaseTimer.current);
    releaseTimer.current = window.setTimeout(release, NEW_FRAME_MS);
  }, [videoRef, release]);

  const seek = useCallback(
    (to: number) => {
      if (waiting.current) {
        waiting.current.to = to;
        return;
      }
      const apply = (position: number) => {
        if (!videoRef.current) return;
        lastAt.current = performance.now();
        videoRef.current.currentTime = position;
      };
      const wait = Math.max(hold() ? PAINT_MS : 0, SEEK_GAP_MS - (performance.now() - lastAt.current));
      if (wait <= 0) {
        apply(to);
        return;
      }
      const timer = window.setTimeout(() => {
        const last = waiting.current;
        waiting.current = null;
        if (last) apply(last.to);
      }, wait);
      waiting.current = { to, timer };
    },
    [videoRef, hold],
  );

  /** Where the video is, or will be in a moment. */
  const position = useCallback(() => waiting.current?.to ?? videoRef.current?.currentTime ?? 0, [videoRef]);

  /** Another video: forgets the jump and the frame of this one. */
  const reset = useCallback(() => {
    window.clearTimeout(waiting.current?.timer);
    waiting.current = null;
    release();
  }, [release]);

  return useMemo(() => ({ seek, position, hold, settled, reset }), [seek, position, hold, settled, reset]);
}
