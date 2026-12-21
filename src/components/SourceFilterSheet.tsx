/**
 * Mihon-style FilterList editor. Spanish copy; the source owns the filter names.
 */
import { useEffect, useMemo, useState } from 'react';
import type { SourceFilter, SourceFilterList, TriStateValue } from '@shared/types';
import { M3BottomSheet } from '@/components/m3/M3BottomSheet';
import { M3Button, M3Chip } from '@/views/ExtensionsView';
import { cn } from '@/lib/cn';

function cloneList(list: SourceFilterList): SourceFilterList {
  return JSON.parse(JSON.stringify(list)) as SourceFilterList;
}

function nextTri(state: TriStateValue): TriStateValue {
  return state === 0 ? 1 : state === 1 ? 2 : 0;
}

function FilterRows({
  list,
  onChange,
}: {
  list: SourceFilterList;
  onChange: (next: SourceFilterList) => void;
}) {
  const update = (index: number, patch: (filter: SourceFilter) => SourceFilter) => {
    const next = cloneList(list);
    next[index] = patch(next[index]);
    onChange(next);
  };

  return (
    <div className="flex flex-col gap-3 px-6 pb-4">
      {list.map((filter, index) => {
        if (filter.type === 'header') {
          return (
            <p key={`${filter.type}-${index}`} className="pt-2 text-title-small text-(--md-on-surface-variant)">
              {filter.name}
            </p>
          );
        }
        if (filter.type === 'separator') {
          return <hr key={`${filter.type}-${index}`} className="border-(--md-outline-variant)" />;
        }
        if (filter.type === 'select') {
          return (
            <label key={`${filter.type}-${index}`} className="flex flex-col gap-1.5">
              <span className="text-[13px] text-(--md-on-surface-variant)">{filter.name}</span>
              <select
                value={filter.state}
                onChange={(e) => update(index, (f) => (f.type === 'select' ? { ...f, state: Number(e.target.value) } : f))}
                className="h-11 rounded-xl bg-(--md-surface-container-high) px-3 text-[15px] text-(--md-on-surface)"
              >
                {filter.values.map((value, i) => (
                  <option key={`${value}-${i}`} value={i}>
                    {value}
                  </option>
                ))}
              </select>
            </label>
          );
        }
        if (filter.type === 'text') {
          return (
            <label key={`${filter.type}-${index}`} className="flex flex-col gap-1.5">
              <span className="text-[13px] text-(--md-on-surface-variant)">{filter.name}</span>
              <input
                value={filter.state}
                onChange={(e) => update(index, (f) => (f.type === 'text' ? { ...f, state: e.target.value } : f))}
                className="h-11 rounded-xl bg-(--md-surface-container-high) px-3 text-[15px] text-(--md-on-surface) outline-none"
              />
            </label>
          );
        }
        if (filter.type === 'checkbox') {
          return (
            <label key={`${filter.type}-${index}`} className="flex items-center justify-between gap-3 py-1">
              <span className="text-[15px]">{filter.name}</span>
              <input
                type="checkbox"
                checked={filter.state}
                onChange={(e) => update(index, (f) => (f.type === 'checkbox' ? { ...f, state: e.target.checked } : f))}
              />
            </label>
          );
        }
        if (filter.type === 'tristate') {
          const label = filter.state === 1 ? 'Incluir' : filter.state === 2 ? 'Excluir' : 'Ignorar';
          return (
            <button
              key={`${filter.type}-${index}`}
              type="button"
              onClick={() => update(index, (f) => (f.type === 'tristate' ? { ...f, state: nextTri(f.state) } : f))}
              className="flex items-center justify-between gap-3 py-1 text-left"
            >
              <span className="text-[15px]">{filter.name}</span>
              <span
                className={cn(
                  'rounded-full px-2.5 py-1 text-[12px]',
                  filter.state === 1 && 'bg-(--md-primary)/14 text-(--md-primary)',
                  filter.state === 2 && 'bg-(--md-error)/12 text-(--md-error)',
                  filter.state === 0 && 'bg-(--md-surface-container-high) text-(--md-on-surface-variant)',
                )}
              >
                {label}
              </span>
            </button>
          );
        }
        if (filter.type === 'sort') {
          return (
            <div key={`${filter.type}-${index}`} className="flex flex-col gap-2">
              <span className="text-[13px] text-(--md-on-surface-variant)">{filter.name}</span>
              <div className="flex flex-wrap gap-2">
                {filter.values.map((value, i) => {
                  const selected = filter.state?.index === i;
                  return (
                    <M3Chip
                      key={`${value}-${i}`}
                      selected={selected}
                      onClick={() =>
                        update(index, (f) =>
                          f.type === 'sort'
                            ? {
                                ...f,
                                state: {
                                  index: i,
                                  ascending: selected ? !f.state?.ascending : false,
                                },
                              }
                            : f,
                        )
                      }
                    >
                      {value}
                      {selected ? (filter.state?.ascending ? ' ↑' : ' ↓') : ''}
                    </M3Chip>
                  );
                })}
              </div>
            </div>
          );
        }
        return (
          <div key={`${filter.type}-${index}`} className="flex flex-col gap-2">
            <span className="text-[13px] text-(--md-on-surface-variant)">{filter.name}</span>
            <div className="-mx-6">
              <FilterRows
                list={filter.state}
                onChange={(state) => update(index, (f) => (f.type === 'group' ? { ...f, state } : f))}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

export function SourceFilterSheet({
  open,
  filters,
  onClose,
  onApply,
}: {
  open: boolean;
  filters: SourceFilterList;
  onClose: () => void;
  onApply: (next: SourceFilterList) => void;
}) {
  const [draft, setDraft] = useState<SourceFilterList>(() => cloneList(filters));
  const empty = useMemo(() => filters.length === 0, [filters.length]);

  useEffect(() => {
    if (open) setDraft(cloneList(filters));
  }, [open, filters]);

  return (
    <M3BottomSheet open={open} onClose={onClose} title="Filtrar">
      {empty ? (
        <p className="px-6 pb-6 text-[14.5px] text-(--md-on-surface-variant)">Esta fuente no ofrece filtros.</p>
      ) : (
        <>
          <FilterRows list={draft} onChange={setDraft} />
          <div className="sticky bottom-0 flex justify-end gap-2 bg-md-surface-container-low px-6 py-3">
            <M3Button
              onClick={() => {
                const reset = cloneList(filters).map(resetFilter);
                setDraft(reset);
              }}
            >
              Restablecer
            </M3Button>
            <M3Button
              variant="filled"
              onClick={() => {
                onApply(cloneList(draft));
                onClose();
              }}
            >
              Aplicar
            </M3Button>
          </div>
        </>
      )}
    </M3BottomSheet>
  );
}

function resetFilter(filter: SourceFilter): SourceFilter {
  if (filter.type === 'select') return { ...filter, state: 0 };
  if (filter.type === 'text') return { ...filter, state: '' };
  if (filter.type === 'checkbox') return { ...filter, state: false };
  if (filter.type === 'tristate') return { ...filter, state: 0 };
  if (filter.type === 'sort') return { ...filter, state: filter.state ? { index: 0, ascending: false } : null };
  if (filter.type === 'group') return { ...filter, state: filter.state.map(resetFilter) };
  return filter;
}

export function cloneFilterList(list: SourceFilterList): SourceFilterList {
  return cloneList(list);
}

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
      if (filter.type === 'select' && filter.state !== 0) count++;
      else if (filter.type === 'text' && filter.state.trim()) count++;
      else if (filter.type === 'checkbox' && filter.state) count++;
      else if (filter.type === 'tristate' && filter.state !== 0) count++;
      else if (filter.type === 'sort' && filter.state && (filter.state.index !== 0 || filter.state.ascending)) count++;
    }
  };
  walk(list);
  return count;
}
