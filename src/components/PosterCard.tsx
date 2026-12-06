import type { ReactNode } from 'react';
import type { MediaType } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { cn } from '@/lib/cn';
import { GRID_MIN_WIDTH, usePreferences } from '@/lib/preferences';
import { Cover } from './Cover';
import { IconAnimeFilled, IconMangaFilled, m3Ripple } from './m3';
import { Skeleton } from './ui';

export interface PosterCardProps {
  title: string;
  type: MediaType;
  thumbnailUrl?: string;
  headers?: Record<string, string>;
  sourceId?: string;
  /** Source name: part of the tooltip, not drawn on the cover. */
  sourceLabel?: string;
  /** Secondary text: part of the tooltip when it is a plain string. */
  subtitle?: ReactNode;
  /** Explorar: dims the cover and adds the bookmark badge. */
  inLibrary?: boolean;
  /** 0–1, drawn as a thin bar on the bottom edge. */
  progress?: number;
  /** Unread chapters / unseen episodes badge (honors Ajustes → Apariencia). */
  unreadCount?: number;
  /** Downloaded chapters / episodes badge. */
  downloadedCount?: number;
  selected?: boolean;
  onClick: () => void;
  index?: number;
}

const compactCount = (n: number) => (n > 9999 ? '9999+' : String(n));

/** Mihon / Aniyomi compact grid item: 2:3 cover, title over a scrim, joined badges top-left. */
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
  unreadCount = 0,
  downloadedCount = 0,
  selected,
  onClick,
}: PosterCardProps) {
  const [prefs] = usePreferences();
  const { mode, isMobile } = useApp();
  const unread = prefs.showUnreadBadge ? unreadCount : 0;
  const downloaded = prefs.showDownloadBadge ? downloadedCount : 0;
  // Only useful while manga and anime share the grid; the in-library badge already uses a similar icon.
  const showType = prefs.showCoverBadges && mode === 'all' && !inLibrary;
  const TypeIcon = type === 'manga' ? IconMangaFilled : IconAnimeFilled;
  const tooltip = [title, typeof subtitle === 'string' ? subtitle : '', sourceLabel].filter(Boolean).join('\n');
  const unreadLabel = type === 'manga' ? 'sin leer' : 'sin ver';

  // NOTE: no backdrop-blur or hover transforms on repeated cards — keeps WebKitGTK scrolling at 60 FPS.
  return (
    <button
      type="button"
      onClick={onClick}
      onPointerDown={m3Ripple}
      title={tooltip}
      aria-pressed={selected}
      className={cn(
        'm3-state-layer block aspect-[2/3] w-full overflow-hidden rounded-lg bg-md-surface-container-highest text-left text-white',
        selected && 'outline-4 outline-md-secondary',
      )}
    >
      <Cover
        url={thumbnailUrl}
        headers={headers}
        sourceId={sourceId}
        title={title}
        className={cn('absolute inset-0 h-full w-full', inLibrary && 'opacity-40', selected && 'opacity-75')}
      />
      <span className="pointer-events-none absolute inset-x-0 bottom-0 h-1/2 bg-gradient-to-t from-black/85 via-black/45 to-transparent" />

      <span className="absolute top-1 left-1 flex overflow-hidden rounded-sm text-[12px] leading-4 font-medium">
        {inLibrary && (
          <span className="flex items-center bg-md-secondary px-1 py-0.5 text-md-on-secondary">
            <IconMangaFilled size={14} />
            <span className="sr-only">En biblioteca</span>
          </span>
        )}
        {downloaded > 0 && (
          <span className="bg-md-tertiary px-1 py-px text-md-on-tertiary">
            {compactCount(downloaded)}
            <span className="sr-only"> descargados</span>
          </span>
        )}
        {unread > 0 && (
          <span className="bg-md-secondary px-1 py-px text-md-on-secondary">
            {compactCount(unread)}
            <span className="sr-only"> {unreadLabel}</span>
          </span>
        )}
      </span>
      {showType && (
        <span className="absolute top-1 right-1 rounded-sm bg-black/60 p-0.5 text-white">
          <TypeIcon size={14} />
          <span className="sr-only">{type === 'manga' ? 'Manga' : 'Anime'}</span>
        </span>
      )}

      <span
        className={cn(
          'absolute inset-x-2 bottom-2 line-clamp-2 font-medium [text-shadow:0_0_4px_rgb(0_0_0/0.9)]',
          isMobile || prefs.gridDensity === 'compact' ? 'text-[12px] leading-4' : 'text-[14px] leading-[18px]',
        )}
      >
        {title}
      </span>
      {typeof progress === 'number' && progress > 0 && (
        <span className="absolute inset-x-0 bottom-0 h-[3px] bg-white/25">
          <span className="block h-full bg-md-primary" style={{ width: `${Math.min(1, progress) * 100}%` }} />
        </span>
      )}
    </button>
  );
}

export function PosterSkeleton() {
  return <Skeleton className="aspect-[2/3] w-full rounded-lg!" />;
}

/** Responsive poster grid; honors Ajustes → Biblioteca → Columnas (0 = automatic). */
export function PosterGrid({ children, className }: { children: ReactNode; className?: string }) {
  const [prefs] = usePreferences();
  const { isMobile } = useApp();
  const columns = isMobile ? prefs.gridColumnsMobile || 3 : prefs.gridColumnsDesktop;
  return (
    <div
      className={cn('grid', isMobile ? 'gap-2' : 'gap-3', className)}
      style={{
        gridTemplateColumns: columns
          ? `repeat(${columns}, minmax(0, 1fr))`
          : `repeat(auto-fill, minmax(${GRID_MIN_WIDTH[prefs.gridDensity]}px, 1fr))`,
      }}
    >
      {children}
    </div>
  );
}
