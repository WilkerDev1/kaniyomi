import type { ReactNode } from 'react';
import { cn } from '@/lib/cn';

export interface M3SectionHeaderProps {
  children: ReactNode;
  /** `muted` is for list groups such as dates in Historial. */
  tone?: 'primary' | 'tertiary' | 'muted';
  /** Right-aligned slot. */
  trailing?: ReactNode;
  className?: string;
}

/** 14px medium group label. */
export function M3SectionHeader({ children, tone = 'primary', trailing, className }: M3SectionHeaderProps) {
  return (
    <div className={cn('flex min-h-12 items-center justify-between gap-3 px-4 pt-3 pb-1', className)}>
      <h2
        className={cn(
          'min-w-0 truncate text-title-small',
          tone === 'primary' ? 'text-md-primary' : tone === 'tertiary' ? 'text-md-tertiary' : 'text-md-on-surface-variant',
        )}
      >
        {children}
      </h2>
      {trailing}
    </div>
  );
}
