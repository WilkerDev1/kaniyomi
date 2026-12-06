import type { ReactNode } from 'react';
import { BookmarkCheck } from 'lucide-react';
import type { MediaType } from '@shared/types';
import { cn } from '@/lib/cn';
import { useApp } from '@/context/AppContext';
import { GRID_MIN_WIDTH, usePreferences } from '@/lib/preferences';
import { Cover } from './Cover';
import { ProgressBar, Skeleton, TypePill } from './ui';

export interface PosterCardProps {
  title: string;
  type: MediaType;
  thumbnailUrl?: string;
  headers?: Record<string, string>;
  sourceId?: string;
  sourceLabel?: string;
  subtitle?: ReactNode;
  inLibrary?: boolean;
  progress?: number;
  /** Unread chapters / unseen episodes badge (honors Ajustes → Apariencia). */
  unreadCount?: number;
  onClick: () => void;
  index?: number;
}

export function PosterCard({
  title,
  type,
  thumbnailUrl,
  headers,
  sourceId,
  sourceLabel,
  subtitle,
  inLibrary,
  progress,
  unreadCount,
  onClick,
}: PosterCardProps) {
  const [prefs] = usePreferences();
  const { isMobile } = useApp();
  // Mobile always uses a fixed 3-column grid → compact card typography.
  const compact = isMobile || prefs.gridDensity === 'compact';
  const badges = prefs.showCoverBadges;
  const unread = prefs.showUnreadCount && typeof unreadCount === 'number' && unreadCount > 0 ? unreadCount : 0;
  // NOTE: no backdrop-blur on repeated cards — keeps WebKitGTK scrolling at 60 FPS.
  return (
    <button
      onClick={onClick}
      className={cn('group flex w-full flex-col text-left focus:outline-none', compact ? 'gap-1.5' : 'gap-2.5')}
    >
      <div
        className={cn(
          'relative aspect-[2/3] w-full overflow-hidden border border-line bg-card transition-[transform,border-color,box-shadow] duration-300 ease-out',
          compact ? 'rounded-lg' : 'rounded-xl',
          'group-hover:-translate-y-1.5 group-hover:border-crab/40 group-hover:shadow-poster group-focus-visible:-translate-y-1.5 group-focus-visible:shadow-poster',
        )}
      >
        <Cover
          url={thumbnailUrl}
          headers={headers}
          sourceId={sourceId}
          title={title}
          className="absolute inset-0 h-full w-full"
          imgClassName="transition-transform duration-500 ease-out group-hover:scale-[1.045]"
        />
        <div className="pointer-events-none absolute inset-x-0 top-0 h-16 bg-gradient-to-b from-black/55 to-transparent" />
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-black/75 via-black/25 to-transparent opacity-80 transition-opacity group-hover:opacity-100" />
        {badges && !isMobile && <TypePill type={type} onMedia className="absolute top-2 left-2" />}
        {unread > 0 ? (
          <span
            title={`${unread} sin ${type === 'manga' ? 'leer' : 'ver'}`}
            className="absolute top-2 right-2 flex h-6 min-w-6 items-center justify-center rounded-md bg-crab px-1.5 font-mono text-[11px] font-bold text-[#1a0d05] shadow-lg"
          >
            {unread > 999 ? '999+' : unread}
          </span>
        ) : inLibrary ? (
          <span className="absolute top-2 right-2 flex size-6 items-center justify-center rounded-md bg-crab text-[#1a0d05] shadow-lg">
            <BookmarkCheck size={13} strokeWidth={2.5} />
          </span>
        ) : null}
        {badges && sourceLabel && !compact && (
          <span className="absolute bottom-2 left-2 max-w-[calc(100%-1rem)] truncate rounded-md border border-white/12 bg-[#120f0d]/85 px-1.5 py-0.5 font-mono text-[10px] text-bone/90">
            {sourceLabel}
          </span>
        )}
        {typeof progress === 'number' && progress > 0 && (
          <ProgressBar value={progress} className="absolute inset-x-2 bottom-1.5 h-[3px]" />
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-0.5 px-0.5">
        <span
          className={cn(
            'line-clamp-2 font-semibold leading-snug text-bone transition-colors group-hover:text-glow',
            isMobile ? 'text-[12px]' : compact ? 'text-[12.5px]' : prefs.gridDensity === 'wide' ? 'text-[14.5px]' : 'text-[13.5px]',
          )}
        >
          {title}
        </span>
        {subtitle && <span className={cn('truncate text-muted', isMobile ? 'text-[10.5px]' : compact ? 'text-[11px]' : 'text-xs')}>{subtitle}</span>}
      </div>
    </button>
  );
}

export function PosterSkeleton() {
  return (
    <div className="flex flex-col gap-2.5">
      <Skeleton className="aspect-[2/3] w-full rounded-xl" />
      <Skeleton className="h-3.5 w-4/5" />
      <Skeleton className="h-3 w-1/2" />
    </div>
  );
}

/** Responsive poster grid; column width follows Ajustes → Apariencia → Densidad. */
export function PosterGrid({ children, className }: { children: ReactNode; className?: string }) {
  const [prefs] = usePreferences();
  const { isMobile } = useApp();
  const min = GRID_MIN_WIDTH[prefs.gridDensity];
  if (isMobile) {
    return <div className={cn('grid grid-cols-3 gap-x-2.5 gap-y-4', className)}>{children}</div>;
  }
  return (
    <div
      className={cn(
        'grid',
        prefs.gridDensity === 'compact' ? 'gap-x-3 gap-y-5' : prefs.gridDensity === 'wide' ? 'gap-x-5 gap-y-8' : 'gap-x-4 gap-y-7',
        className,
      )}
      style={{ gridTemplateColumns: `repeat(auto-fill, minmax(${min}px, 1fr))` }}
    >
      {children}
    </div>
  );
}
