import { useState, type ReactNode } from 'react';
import { cn } from '@/lib/cn';
import { KAOMOJIS } from '@/theme/m3Themes';
import { M3Button, type M3ButtonVariant } from './M3Button';
import type { M3Icon } from './icons';

export interface M3KaomojiEmptyProps {
  /** Caption under the face, e.g. «Sin novedades recientes». */
  message: ReactNode;
  /** A fixed face; random per mount otherwise, like Aniyomi. */
  kaomoji?: string;
  /** `variant` defaults to `tonal`. */
  action?: { label: string; onClick: () => void; icon?: M3Icon; variant?: M3ButtonVariant };
  className?: string;
}

/** Aniyomi empty screen. Fills and centers in its parent. */
export function M3KaomojiEmpty({ message, kaomoji, action, className }: M3KaomojiEmptyProps) {
  const [face] = useState(() => KAOMOJIS[Math.floor(Math.random() * KAOMOJIS.length)]);
  return (
    <div className={cn('flex h-full min-h-60 w-full flex-col items-center justify-center px-6 py-8 text-center', className)}>
      <span aria-hidden="true" dir="ltr" className="text-[48px] leading-[56px] whitespace-nowrap text-md-on-surface-variant/78 select-none">
        {kaomoji ?? face}
      </span>
      <p className="mt-3 max-w-80 text-body-medium text-balance text-md-on-surface-variant">{message}</p>
      {action && (
        <M3Button variant={action.variant ?? 'tonal'} icon={action.icon} onClick={action.onClick} className="mt-4">
          {action.label}
        </M3Button>
      )}
    </div>
  );
}
