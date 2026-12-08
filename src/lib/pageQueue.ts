/**
 * Fills the page cache while the user reads: first the pages about to be shown, then some more, one at
 * a time. How many more depends on the reading (`ReadingPace`), not on a timer. Every page goes through
 * the local proxy, which stores it on disk and applies the limits of each host.
 */

export interface PagePlan {
  /** On screen or about to be, in order. They are kept in memory, so turning the page is instant. */
  near: string[];
  /** The rest, in order. Only their disk copy matters. */
  later: string[];
  /** Pages already read that stay in memory, for turning back. */
  behind?: string[];
}

export type PageLoader<T> = (src: string) => { done: Promise<T>; cancel: () => void };

/** The proxy allows five images per host: this leaves room for covers and for the page on screen. */
const NEAR_PARALLEL = 3;
const MAX_ATTEMPTS = 3;
const RETRY_MS = 2_000;
const MAX_RETRY_MS = 30_000;

export class PageQueue<T> {
  private plan: Required<PagePlan> = { near: [], later: [], behind: [] };
  private readonly loading = new Map<string, () => void>();
  private readonly kept = new Map<string, T>();
  private readonly stored = new Set<string>();
  private readonly attempts = new Map<string, number>();
  private failuresInARow = 0;
  /** A page of `later` failed: the others wait until the user moves to another page. */
  private laterPaused = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly load: PageLoader<T>,
    private readonly onLoaded: (src: string, page: T) => void = () => undefined,
  ) {}

  update({ near, later, behind = [] }: PagePlan): void {
    if (near[0] !== this.plan.near[0]) this.laterPaused = false;
    this.plan = { near, later, behind };
    const inMemory = new Set([...near, ...behind]);
    for (const src of this.kept.keys()) if (!inMemory.has(src)) this.kept.delete(src);
    // After a jump, what was on its way must not delay the pages the user is waiting for.
    const wanted = new Set([...inMemory, ...later]);
    for (const [src, cancel] of this.loading) {
      if (wanted.has(src)) continue;
      this.loading.delete(src);
      cancel();
    }
    this.pump();
  }

  /** Cancels everything. A later `update` starts again. */
  stop(): void {
    this.update({ near: [], later: [] });
    clearTimeout(this.timer);
    this.timer = undefined;
    this.failuresInARow = 0;
  }

  private canTry(src: string): boolean {
    return !this.loading.has(src) && (this.attempts.get(src) ?? 0) < MAX_ATTEMPTS;
  }

  private pump(): void {
    if (this.timer !== undefined) return; // Pages are failing: wait.
    const { near, later } = this.plan;
    while (this.loading.size < NEAR_PARALLEL) {
      const next = near.find((src) => !this.kept.has(src) && this.canTry(src));
      if (next === undefined) break;
      this.start(next);
    }
    if (this.loading.size > 0 || this.laterPaused) return;
    const next = later.find((src) => !this.stored.has(src) && this.canTry(src));
    if (next !== undefined) this.start(next);
  }

  private start(src: string): void {
    const { done, cancel } = this.load(src);
    this.loading.set(src, cancel);
    // A cancelled load may still settle, even after the same page was asked for again.
    const finish = () => this.loading.get(src) === cancel && this.loading.delete(src);
    done.then(
      (page) => {
        if (!finish()) return;
        this.stored.add(src);
        this.attempts.delete(src);
        this.failuresInARow = 0;
        if (this.plan.near.includes(src) || this.plan.behind.includes(src)) this.kept.set(src, page);
        this.onLoaded(src, page);
        this.pump();
      },
      () => {
        if (!finish()) return;
        this.attempts.set(src, (this.attempts.get(src) ?? 0) + 1);
        if (!this.plan.near.includes(src)) {
          this.laterPaused = true;
          this.pump();
          return;
        }
        clearTimeout(this.timer);
        this.timer = setTimeout(
          () => {
            this.timer = undefined;
            this.pump();
          },
          Math.min(MAX_RETRY_MS, RETRY_MS * 2 ** this.failuresInARow++),
        );
      },
    );
  }
}

/** «Guardar mientras lees»: the whole chapter, half of it, or only the preloaded pages. */
export type ReaderBuffer = 'chapter' | 'half' | 'near';

/** The most pages to have after the one on screen, at least `near`. */
export function pagesAhead(buffer: ReaderBuffer, total: number, near: number): number {
  if (buffer === 'near') return near;
  return Math.max(near, buffer === 'half' ? Math.ceil(total / 2) : total);
}

/** Pages won with each page read, besides the one that replaces it. */
const EXTRA_PAGES = 2;
/** Pages that pass faster than this are being skimmed. */
const READING_MS = 1_000;
/** Longer moves are jumps, not reading. */
const MAX_STEP = 4;

/**
 * How far ahead it is worth loading a chapter. The margin grows with each page read, so the requests follow
 * the reader: stopping, skimming or jumping wins nothing beyond the nearest pages.
 */
export class ReadingPace {
  private chapter = -1;
  private page = 0;
  /** The last page that counted as read, and when. */
  private mark = { page: 0, at: 0 };
  private limit = 0;

  /** Returns the last page worth having. `end` is the last of the nearest ones, which never have to be won. */
  moveTo(chapter: number, page: number, end: number, now: number): number {
    const step = page - this.page;
    if (chapter !== this.chapter || Math.abs(step) > MAX_STEP || page < this.mark.page - MAX_STEP) {
      this.mark = { page, at: now };
      this.limit = end;
    } else if (step > 0 && page > this.mark.page) {
      const read = page - this.mark.page;
      if (now - this.mark.at >= read * READING_MS) {
        this.mark = { page, at: now };
        this.limit += Math.min(read, MAX_STEP) + EXTRA_PAGES;
      }
    }
    this.chapter = chapter;
    this.page = page;
    this.limit = Math.max(this.limit, end);
    return this.limit;
  }
}

/** Loads with an `<img>`, like the reader: the proxy only gives some images to image requests. */
export const loadPageImage: PageLoader<HTMLImageElement> = (src) => {
  const img = new Image();
  img.decoding = 'async';
  const done = new Promise<HTMLImageElement>((resolve, reject) => {
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('image'));
  });
  img.src = src;
  return {
    done,
    cancel: () => {
      img.onload = img.onerror = null;
      img.removeAttribute('src');
    },
  };
};
