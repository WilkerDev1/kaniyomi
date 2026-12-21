import { useEffect, useRef, type ReactNode } from 'react';
import { cn } from '@/lib/cn';
import { IconArrowBack, IconClose, IconSearch, type M3Icon } from './icons';
import { M3IconButton } from './M3IconButton';

export interface M3TopAppBarSearch {
  open: boolean;
  value: string;
  onChange: (value: string) => void;
  onOpen: () => void;
  onClose: () => void;
  /** Enter / the keyboard's search key. Omit it for live filtering. */
  onSubmit?: (value: string) => void;
  placeholder?: string;
}

export interface M3TopAppBarProps {
  title?: ReactNode;
  subtitle?: ReactNode;
  /** Shows the back arrow. */
  onBack?: () => void;
  /** Replaces the back arrow icon (e.g. close for a selection mode). */
  backIcon?: M3Icon;
  backLabel?: string;
  /** `M3IconButton`s, right-aligned after the search action. */
  actions?: ReactNode;
  /** Adds a search action that swaps the title for an inline field. */
  search?: M3TopAppBarSearch;
  /** Content is scrolled underneath: uses `surface-container`. */
  elevated?: boolean;
  /** No background, for a bar over artwork. */
  transparent?: boolean;
  className?: string;
}

/** 64px small top app bar that also pads for the Android status bar. */
export function M3TopAppBar({
  title,
  subtitle,
  onBack,
  backIcon = IconArrowBack,
  backLabel = 'Atrás',
  actions,
  search,
  elevated,
  transparent,
  className,
}: M3TopAppBarProps) {
  return (
    <header
      className={cn(
        'm3-safe-top relative z-20 shrink-0 text-md-on-surface transition-colors duration-200',
        !transparent && (elevated ? 'bg-md-surface-container' : 'bg-md-surface'),
        className,
      )}
    >
      {search?.open ? (
        <SearchRow search={search} />
      ) : (
        <div className="flex min-h-16 items-center gap-1 px-1 py-1">
          {onBack && <M3IconButton icon={backIcon} label={backLabel} onClick={onBack} className="text-md-on-surface" />}
          <div className={cn('flex min-w-0 flex-1 flex-col', onBack ? 'pl-1' : 'pl-3')}>
            <h1 className="line-clamp-2 text-title-large break-words">{title}</h1>
            {subtitle && <span className="truncate text-body-small text-md-on-surface-variant">{subtitle}</span>}
          </div>
          <div className="flex shrink-0 items-center">
            {search && <M3IconButton icon={IconSearch} label="Buscar" onClick={search.onOpen} />}
            {actions}
          </div>
        </div>
      )}
    </header>
  );
}

function SearchRow({ search }: { search: M3TopAppBarSearch }) {
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  return (
    <form
      role="search"
      className="flex h-16 items-center gap-1 px-1"
      onSubmit={(e) => {
        e.preventDefault();
        inputRef.current?.blur();
        search.onSubmit?.(search.value.trim());
      }}
    >
      <M3IconButton icon={IconArrowBack} label="Cerrar búsqueda" onClick={search.onClose} className="text-md-on-surface" />
      <input
        ref={inputRef}
        value={search.value}
        onChange={(e) => search.onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return;
          e.stopPropagation();
          search.onClose();
        }}
        enterKeyHint="search"
        autoComplete="off"
        spellCheck={false}
        aria-label={search.placeholder ?? 'Buscar'}
        placeholder={search.placeholder ?? 'Buscar…'}
        className="h-12 min-w-0 flex-1 bg-transparent pl-1 text-[18px] text-md-on-surface caret-md-primary outline-none placeholder:text-md-on-surface-variant"
      />
      {search.value && (
        <M3IconButton
          icon={IconClose}
          label="Limpiar"
          onClick={() => {
            search.onChange('');
            inputRef.current?.focus();
          }}
        />
      )}
    </form>
  );
}
