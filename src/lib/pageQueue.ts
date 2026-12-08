/**
 * Fills the page cache while the user reads: first the pages about to be shown, then the rest of the
 * chapter one at a time. Every page goes through the local proxy, which stores it on disk and applies
 * the limits of each host.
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
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly load: PageLoader<T>,
    private readonly onLoaded: (src: string, page: T) => void = () => undefined,
  ) {}

  update({ near, later, behind = [] }: PagePlan): void {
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
    if (this.loading.size > 0) return;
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

/** How many pages after the one on screen are worth having, at least `near`. */
export function pagesAhead(buffer: ReaderBuffer, total: number, near: number): number {
  if (buffer === 'near') return near;
  return Math.max(near, buffer === 'half' ? Math.ceil(total / 2) : total);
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
