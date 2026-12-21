/**
 * Mihon-style FilterList helpers for TypeScript sources.
 *
 * Sources declare `getFilterList()` and receive the same list back in `search()`.
 * Callers that omit filters keep the previous `search(query, page)` behaviour.
 */
import type {
  SourceFilter,
  SourceFilterCheckBox,
  SourceFilterGroup,
  SourceFilterHeader,
  SourceFilterList,
  SourceFilterSelect,
  SourceFilterSeparator,
  SourceFilterSort,
  SourceFilterText,
  SourceFilterTriState,
  TriStateValue,
} from '../../shared/types';

export const TRI_IGNORE: TriStateValue = 0;
export const TRI_INCLUDE: TriStateValue = 1;
export const TRI_EXCLUDE: TriStateValue = 2;

export const Filter = {
  Header: (name: string): SourceFilterHeader => ({ type: 'header', name }),
  Separator: (name = ''): SourceFilterSeparator => ({ type: 'separator', name }),
  Select: (name: string, values: string[], state = 0): SourceFilterSelect => ({ type: 'select', name, values, state }),
  Text: (name: string, state = ''): SourceFilterText => ({ type: 'text', name, state }),
  CheckBox: (name: string, state = false): SourceFilterCheckBox => ({ type: 'checkbox', name, state }),
  TriState: (name: string, state: TriStateValue = TRI_IGNORE): SourceFilterTriState => ({ type: 'tristate', name, state }),
  Group: (name: string, state: SourceFilter[]): SourceFilterGroup => ({ type: 'group', name, state }),
  Sort: (name: string, values: string[], state: SourceFilterSort['state'] = null): SourceFilterSort => ({
    type: 'sort',
    name,
    values,
    state,
  }),
};

export function cloneFilterList(list: SourceFilterList | undefined | null): SourceFilterList {
  return JSON.parse(JSON.stringify(list ?? [])) as SourceFilterList;
}

/** Overlay caller state onto a fresh list from `getFilterList()`, matching by position. */
export function mergeFilterList(base: SourceFilterList, incoming?: SourceFilterList | null): SourceFilterList {
  const next = cloneFilterList(base);
  if (!incoming?.length) return next;
  const apply = (target: SourceFilter[], source: SourceFilter[]) => {
    const n = Math.min(target.length, source.length);
    for (let i = 0; i < n; i++) {
      const to = target[i];
      const from = source[i];
      if (to.type !== from.type) continue;
      if (to.type === 'group' && from.type === 'group') apply(to.state, from.state);
      else if (to.type === 'select' && from.type === 'select') to.state = from.state;
      else if (to.type === 'text' && from.type === 'text') to.state = from.state;
      else if (to.type === 'checkbox' && from.type === 'checkbox') to.state = from.state;
      else if (to.type === 'tristate' && from.type === 'tristate') to.state = from.state;
      else if (to.type === 'sort' && from.type === 'sort') to.state = from.state;
    }
  };
  apply(next, incoming);
  return next;
}

export function findFilter<T extends SourceFilter['type']>(
  list: SourceFilterList,
  type: T,
  name?: string,
): Extract<SourceFilter, { type: T }> | undefined {
  for (const filter of list) {
    if (filter.type === type && (name === undefined || filter.name === name)) {
      return filter as Extract<SourceFilter, { type: T }>;
    }
    if (filter.type === 'group') {
      const nested = findFilter(filter.state, type, name);
      if (nested) return nested;
    }
  }
  return undefined;
}

export function triStateByName(list: SourceFilterList, groupName?: string): { include: string[]; exclude: string[] } {
  const include: string[] = [];
  const exclude: string[] = [];
  const walk = (filters: SourceFilter[]) => {
    for (const filter of filters) {
      if (filter.type === 'group') {
        if (!groupName || filter.name === groupName) {
          for (const child of filter.state) {
            if (child.type !== 'tristate') continue;
            if (child.state === TRI_INCLUDE) include.push(child.name);
            if (child.state === TRI_EXCLUDE) exclude.push(child.name);
          }
        } else {
          walk(filter.state);
        }
      }
    }
  };
  walk(list);
  return { include, exclude };
}

function defaultState(filter: SourceFilter): unknown {
  if (filter.type === 'header' || filter.type === 'separator') return null;
  if (filter.type === 'select') return 0;
  if (filter.type === 'text') return '';
  if (filter.type === 'checkbox') return false;
  if (filter.type === 'tristate') return TRI_IGNORE;
  if (filter.type === 'sort') return null;
  if (filter.type === 'group') return filter.state.map(defaultState);
  return null;
}

function currentState(filter: SourceFilter): unknown {
  if (filter.type === 'header' || filter.type === 'separator') return null;
  if (filter.type === 'group') return filter.state.map(currentState);
  return filter.state;
}

/** How many filters differ from Mihon's usual defaults (ignore / first select / empty text). */
export function activeFilterCount(list: SourceFilterList | undefined | null): number {
  if (!list?.length) return 0;
  let count = 0;
  const walk = (filters: SourceFilter[]) => {
    for (const filter of filters) {
      if (filter.type === 'header' || filter.type === 'separator') continue;
      if (filter.type === 'group') {
        walk(filter.state);
        continue;
      }
      if (JSON.stringify(currentState(filter)) !== JSON.stringify(defaultState(filter))) count++;
    }
  };
  walk(list);
  return count;
}
