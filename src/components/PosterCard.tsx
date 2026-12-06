import type { ReactNode } from 'react';
import { BookmarkCheck } from 'lucide-react';
import type { MediaType } from '@shared/types';
import { cn } from '@/lib/cn';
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
  onClick,
  index = 0,
}: PosterCardProps) {
  return (
    <button
      onClick={onClick}
      className="group flex w-full animate-fade-up flex-col gap-2.5 text-left focus:outline-none"
      style={{ animationDelay: `${Math.min(index, 18) * 22}ms` }}
    >
      <div
        className={cn(
          'relative aspect-[2/3] w-full overflow-hidden rounded-xl border border-line bg-card transition-all duration-300 ease-out',
          'group-hover:-translate-y-1.5 group-hover:border-crab/40 group-hover:shadow-poster group-focus-visible:-translate-y-1.5 group-focus-visible:shadow-poster',
        )}
      >
        <Cover
          url={thumbnailUrl}
          headers={headers}
          sourceId={sourceId}
          title={title}
          className="absolute inset-0"
          imgClassName="transition-transform duration-500 ease-out group-hover:scale-[1.045]"
        />
        <div className="pointer-events-none absolute inset-x-0 top-0 h-16 bg-gradient-to-b from-black/55 to-transparent" />
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-20 bg-gradient-to-t from-black/75 via-black/25 to-transparent opacity-80 transition-opacity group-hover:opacity-100" />
        <TypePill type={type} onMedia className="absolute top-2 left-2" />
        {inLibrary && (
          <span className="absolute top-2 right-2 flex size-6 items-center justify-center rounded-md bg-crab text-[#1a0d05] shadow-lg">
            <BookmarkCheck size={13} strokeWidth={2.5} />
          </span>
        )}
        {sourceLabel && (
          <span className="absolute bottom-2 left-2 max-w-[calc(100%-1rem)] truncate rounded-md border border-white/10 bg-black/55 px-1.5 py-0.5 font-mono text-[10px] text-bone/85 backdrop-blur-md">
            {sourceLabel}
          </span>
        )}
        {typeof progress === 'number' && progress > 0 && (
          <ProgressBar value={progress} className="absolute inset-x-2 bottom-1.5 h-[3px]" />
        )}
      </div>
      <div className="flex min-w-0 flex-col gap-0.5 px-0.5">
        <span className="line-clamp-2 text-[13.5px] font-semibold leading-snug text-bone transition-colors group-hover:text-glow">
          {title}
        </span>
        {subtitle && <span className="truncate text-xs text-muted">{subtitle}</span>}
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

export function PosterGrid({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn('grid grid-cols-[repeat(auto-fill,minmax(152px,1fr))] gap-x-4 gap-y-7', className)}>{children}</div>
  );
}
