/**
 * A list or grid that only has in the page the rows around the visible ones: with thousands of titles,
 * drawing them all froze the app for seconds.
 *
 * It lives inside a `.k-scroll` element, which may have more content above or below. Rows of the same
 * kind must have the same height; it is measured, so text size and column changes need nothing special.
 * Screen readers get the real size of the list, and the row with the focus is never taken out.
 */
import { useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react';
import { cn } from '@/lib/cn';
import { evenRows, mixedRows, moveFocus, rangeAt, rowsToDraw, type Range, type RowMap } from '@/lib/virtualRows';

interface VirtualListProps {
  count: number;
  columns?: number;
  keyOf: (index: number) => string;
  renderItem: (index: number) => ReactNode;
  /** Kind of each row, when their heights differ (one column only). */
  kindOf?: (index: number) => string;
  /** Height of a row before the first one is measured. */
  estimate?: number;
  /** The list goes back to the top when it changes. */
  resetKey?: string;
  /** What else decides the height of a row, such as the display mode. */
  layoutKey?: string;
  /** Moves the focus from item to item with the arrows, Home and End. */
  arrowKeys?: boolean;
  label?: string;
  className?: string;
}

const ROW = 'row';
const NOTHING: Range = { first: 0, end: 0 };
const TABBABLE = 'button:not(:disabled), a[href]';

export function VirtualList({ count, columns = 1, keyOf, renderItem, kindOf, estimate = 160, resetKey, layoutKey, arrowKeys, label, className }: VirtualListProps) {
  const list = useRef<HTMLDivElement>(null);
  const rowCount = Math.ceil(count / columns);
  const [heights, setHeights] = useState<Readonly<Record<string, number>>>({});
  const [range, setRange] = useState(NOTHING);
  const [pinned, setPinned] = useState<number | null>(null);
  const rows = useMemo<RowMap>(
    () => (kindOf ? mixedRows(rowCount, (row) => heights[kindOf(row)] ?? estimate) : evenRows(rowCount, heights[ROW] ?? estimate)),
    [rowCount, kindOf, heights, estimate],
  );

  /** For the scroll listener, which outlives each render. */
  const now = useRef({ rows, columns });
  const place = useRef({ top: 0, direction: 0 as -1 | 0 | 1 });
  const focusNext = useRef<number | null>(null);
  const measuredFor = useRef('');

  const scroller = () => list.current?.closest<HTMLElement>('.k-scroll') ?? null;

  const read = useRef(() => {
    const box = scroller();
    if (!box?.clientHeight || !list.current) return; // hidden: it stays as it was
    const top = box.getBoundingClientRect().top - list.current.getBoundingClientRect().top;
    const { top: before, direction } = place.current;
    place.current = { top, direction: top > before ? 1 : top < before ? -1 : direction };
    const next = rangeAt(now.current.rows, top, box.clientHeight, place.current.direction);
    setRange((old) => (old.first === next.first && old.end === next.end ? old : next));
  }).current;

  useLayoutEffect(() => {
    const box = scroller();
    if (!box) return;
    box.addEventListener('scroll', read, { passive: true });
    const observer = new ResizeObserver(read);
    observer.observe(box);
    return () => {
      box.removeEventListener('scroll', read);
      observer.disconnect();
    };
  }, [read]);

  const lastReset = useRef(resetKey);
  useLayoutEffect(() => {
    const box = scroller();
    if (!box?.clientHeight || !list.current) return;

    const old = now.current;
    now.current = { rows, columns };
    if (lastReset.current !== resetKey) {
      lastReset.current = resetKey;
      place.current = { top: 0, direction: 0 };
      box.scrollTop = 0;
    } else if (place.current.top > 0 && old.rows !== rows && (old.columns !== columns || old.rows.count === rows.count)) {
      // Another number of columns or height of the rows: what was at the top stays there.
      const { top } = place.current;
      const row = old.rows.rowAt(top);
      const inside = (top - old.rows.topOf(row)) / old.rows.heightOf(row);
      const same = Math.min(Math.floor((row * old.columns) / columns), Math.max(0, rows.count - 1));
      box.scrollTop += rows.topOf(same) + inside * rows.heightOf(same) - top;
    }

    // The tallest one drawn of each kind. It only grows until the layout changes, so it cannot flicker between two.
    const layout = `${box.clientWidth}|${columns}|${layoutKey}`;
    const known = measuredFor.current === layout ? heights : {};
    measuredFor.current = layout;
    const tallest: Record<string, number> = { ...known };
    for (const node of list.current.children) {
      const kind = (node as HTMLElement).dataset.kind ?? ROW;
      tallest[kind] = Math.max(tallest[kind] ?? 0, node.getBoundingClientRect().height);
    }
    if (Object.entries(tallest).some(([kind, height]) => height > 0 && Math.abs(height - (heights[kind] ?? 0)) > 0.25)) setHeights({ ...heights, ...tallest });

    if (focusNext.current !== null) {
      const target = list.current.querySelector<HTMLElement>(`[data-index="${focusNext.current}"]`)?.querySelector<HTMLElement>(TABBABLE);
      if (target) {
        focusNext.current = null;
        target.focus({ preventScroll: true });
      }
    }
    read();
  });

  const indexOf = (target: EventTarget): number | null => {
    const index = (target as Element).closest<HTMLElement>('[data-index]')?.dataset.index;
    return index === undefined ? null : Number(index);
  };
  const onFocus = (e: FocusEvent) => {
    const index = indexOf(e.target);
    if (index !== null) setPinned(Math.floor(index / columns));
  };
  const onBlur = (e: FocusEvent) => {
    if (focusNext.current === null && !list.current?.contains(e.relatedTarget)) setPinned(null);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const at = arrowKeys && !e.ctrlKey && !e.metaKey && !e.altKey ? indexOf(e.target) : null;
    const next = at === null ? null : moveFocus(e.key, at, count, columns);
    const box = scroller();
    if (next === null || !box) return;
    e.preventDefault();
    if (next === at) return;
    const row = Math.floor(next / columns);
    const { top } = place.current;
    const [from, to] = [rows.topOf(row), rows.topOf(row) + rows.heightOf(row)];
    if (from < top) box.scrollTop += from - top;
    else if (to > top + box.clientHeight) box.scrollTop += to - top - box.clientHeight;
    focusNext.current = next;
    setPinned(row);
    // Already in the page and pinned: no render would come to move the focus.
    setRange((r) => ({ ...r }));
  };

  // The list may have got shorter since the range was worked out.
  const end = Math.min(range.end, rowCount);
  const shown = { first: Math.min(range.first, end), end };
  const template = columns > 1 ? `repeat(${columns}, minmax(0, 1fr))` : undefined;

  return (
    <div
      ref={list}
      role="list"
      aria-label={label}
      onFocus={onFocus}
      onBlur={onBlur}
      onKeyDown={onKeyDown}
      className={cn('relative', className)}
      style={{ height: rows.total }}
    >
      {rowsToDraw(shown, pinned, rowCount).map((row) => (
        <div
          key={row}
          role="presentation"
          data-kind={kindOf?.(row)}
          className={cn('absolute inset-x-0 [contain:layout_style]', columns > 1 && 'grid')}
          style={{ top: rows.topOf(row), gridTemplateColumns: template }}
        >
          {Array.from({ length: Math.min(columns, count - row * columns) }, (_, column) => {
            const index = row * columns + column;
            return (
              <div key={keyOf(index)} role="listitem" aria-setsize={count} aria-posinset={index + 1} data-index={index} className="flex min-w-0 flex-col">
                {renderItem(index)}
              </div>
            );
          })}
        </div>
      ))}
    </div>
  );
}
