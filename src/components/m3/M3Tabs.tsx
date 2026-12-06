import { useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { cn } from '@/lib/cn';
import { m3Ripple } from './ripple';

export interface M3TabItem<T extends string = string> {
  id: T;
  label: string;
  /** Counter pill next to the label; 0 is shown. */
  count?: number;
  disabled?: boolean;
}

export interface M3TabsProps<T extends string> {
  tabs: ReadonlyArray<M3TabItem<T>>;
  value: T;
  onChange: (id: T) => void;
  /** Content-width tabs in a horizontal scroller (Explorar) instead of equal columns. */
  scrollable?: boolean;
  ariaLabel?: string;
  className?: string;
}

/** Primary tabs: 48px row, hairline divider, 3px sliding `primary` indicator. */
export function M3Tabs<T extends string>({ tabs, value, onChange, scrollable, ariaLabel, className }: M3TabsProps<T>) {
  const listRef = useRef<HTMLDivElement>(null);
  const [bar, setBar] = useState<{ left: number; width: number } | null>(null);
  const shape = tabs.map((t) => `${t.label}:${t.count ?? ''}`).join('|');

  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const measure = () => {
      const tab = list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      const label = tab?.firstElementChild as HTMLElement | null | undefined;
      if (!tab || !label || tab.offsetWidth === 0) return; // hidden view: measured again once visible
      // Aniyomi: fixed tabs underline the label, scrollable ones underline the whole tab.
      const left = scrollable ? tab.offsetLeft : tab.offsetLeft + label.offsetLeft;
      const width = scrollable ? tab.offsetWidth : label.offsetWidth;
      setBar((prev) => (prev?.left === left && prev.width === width ? prev : { left, width }));
      if (scrollable) list.scrollTo({ left: tab.offsetLeft - (list.clientWidth - tab.offsetWidth) / 2, behavior: 'smooth' });
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(list);
    void document.fonts?.ready.then(measure);
    return () => ro.disconnect();
  }, [value, scrollable, shape]);

  const onKeyDown = (e: KeyboardEvent) => {
    const enabled = tabs.filter((t) => !t.disabled);
    const i = enabled.findIndex((t) => t.id === value);
    const next =
      e.key === 'ArrowRight'
        ? enabled[(i + 1) % enabled.length]
        : e.key === 'ArrowLeft'
          ? enabled[(i - 1 + enabled.length) % enabled.length]
          : e.key === 'Home'
            ? enabled[0]
            : e.key === 'End'
              ? enabled[enabled.length - 1]
              : undefined;
    if (!next) return;
    e.preventDefault();
    onChange(next.id);
    listRef.current?.querySelectorAll<HTMLElement>('[role="tab"]')[tabs.indexOf(next)]?.focus({ preventScroll: true });
  };

  return (
    <div className={cn('relative shrink-0 bg-md-surface', className)}>
      <div className="absolute inset-x-0 bottom-0 h-px bg-md-outline-variant" />
      <div
        ref={listRef}
        role="tablist"
        aria-label={ariaLabel}
        onKeyDown={onKeyDown}
        className={cn('relative flex h-12', scrollable && 'k-noscroll overflow-x-auto overflow-y-hidden')}
      >
        {tabs.map((tab) => {
          const selected = tab.id === value;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              disabled={tab.disabled}
              onPointerDown={m3Ripple}
              onClick={() => onChange(tab.id)}
              className={cn(
                'm3-state-layer flex h-12 items-center justify-center px-4 text-title-small transition-colors focus-visible:-outline-offset-2 disabled:opacity-38',
                scrollable ? 'shrink-0' : 'min-w-0 flex-1',
                selected ? 'text-md-primary' : 'text-md-on-surface-variant',
              )}
            >
              <span className="flex min-w-0 items-center gap-1">
                <span className="truncate">{tab.label}</span>
                {tab.count !== undefined && (
                  <span className="shrink-0 rounded-full bg-md-on-surface/12 px-1.5 py-px text-[10px] leading-4 font-medium tracking-normal">
                    {tab.count}
                  </span>
                )}
              </span>
            </button>
          );
        })}
        {bar && (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute bottom-0 left-0 h-[3px] rounded-t-[3px] bg-md-primary transition-[transform,width] duration-250 ease-m3-standard"
            style={{ width: bar.width, transform: `translateX(${bar.left}px)` }}
          />
        )}
      </div>
    </div>
  );
}
