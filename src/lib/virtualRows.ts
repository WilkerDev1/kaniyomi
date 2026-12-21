/**
 * Which rows of a long list have to exist. Pure: `VirtualList` measures and draws, and
 * `tests/virtual-rows.test.mts` runs this in Node.
 */

/** Where each row is, with every height known (or estimated) beforehand. */
export interface RowMap {
  count: number;
  total: number;
  topOf: (row: number) => number;
  heightOf: (row: number) => number;
  /** Row at that height, always a valid one. */
  rowAt: (y: number) => number;
}

const clamp = (n: number, max: number) => Math.min(Math.max(0, n), Math.max(0, max));

/** Every row is the same height: grids and lists of one kind of row. */
export function evenRows(count: number, height: number): RowMap {
  const h = Math.max(1, height);
  return { count, total: count * h, topOf: (row) => row * h, heightOf: () => h, rowAt: (y) => clamp(Math.floor(y / h), count - 1) };
}

/** Rows of a few kinds (day headings among titles), each kind with its own height. */
export function mixedRows(count: number, heightOf: (row: number) => number): RowMap {
  const tops = new Float64Array(count + 1);
  for (let i = 0; i < count; i++) tops[i + 1] = tops[i] + Math.max(1, heightOf(i));
  return {
    count,
    total: tops[count],
    topOf: (row) => tops[clamp(row, count)],
    heightOf: (row) => tops[row + 1] - tops[row],
    rowAt: (y) => {
      let low = 0;
      let high = count - 1;
      while (low < high) {
        const middle = (low + high + 1) >> 1;
        if (tops[middle] <= y) low = middle;
        else high = middle - 1;
      }
      return low;
    },
  };
}

export interface Range {
  first: number;
  /** Not included. */
  end: number;
}

/** What is drawn beyond the edges, in heights of the visible area: more on the side the list moves to. */
export const AHEAD = 1.75;
export const BEHIND = 0.5;

/** Rows to draw with the list at `top`, `height` tall. `direction`: 1 down, -1 up, 0 still. */
export function rangeAt(rows: RowMap, top: number, height: number, direction: -1 | 0 | 1 = 0): Range {
  if (!rows.count || height <= 0) return { first: 0, end: 0 };
  const above = height * (direction < 0 ? AHEAD : BEHIND);
  const below = height * (direction > 0 ? AHEAD : BEHIND);
  return { first: rows.rowAt(top - above), end: rows.rowAt(top + height + below) + 1 };
}

/** The rows of `range`, plus the one that holds the focus: taken out of the page, it would lose it. */
export function rowsToDraw({ first, end }: Range, pinned: number | null, count: number): number[] {
  const rows = Array.from({ length: end - first }, (_, i) => first + i);
  if (pinned === null || pinned >= count || (pinned >= first && pinned < end)) return rows;
  return pinned < first ? [pinned, ...rows] : [...rows, pinned];
}

/** Item an arrow key moves to, or null when that key does not move here. */
export function moveFocus(key: string, at: number, count: number, columns: number): number | null {
  const last = count - 1;
  const to = (n: number) => (n < 0 || n > last ? at : n);
  switch (key) {
    case 'ArrowDown':
      // From the row before the last, which may be shorter: to its last item.
      return at + columns > last && Math.floor(at / columns) < Math.floor(last / columns) ? last : to(at + columns);
    case 'ArrowUp':
      return to(at - columns);
    case 'ArrowRight':
      return columns > 1 ? to(at + 1) : null;
    case 'ArrowLeft':
      return columns > 1 ? to(at - 1) : null;
    case 'Home':
      return 0;
    case 'End':
      return last;
    default:
      return null;
  }
}

/** Columns of «Automático», by the width of the window (the breakpoints of Tailwind). */
export function autoColumns(width: number): number {
  const steps: Array<[from: number, columns: number]> = [[1536, 7], [1280, 6], [1024, 5], [768, 4], [360, 3]];
  return steps.find(([from]) => width >= from)?.[1] ?? 2;
}
