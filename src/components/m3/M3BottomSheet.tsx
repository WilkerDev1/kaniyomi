import { useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { cn } from '@/lib/cn';
import { useModalLayer } from './useModalLayer';

const DISMISS_DISTANCE = 96;

export interface M3BottomSheetProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  /** Accessible name when there is no visible `title`. */
  ariaLabel?: string;
  children: ReactNode;
  className?: string;
}

/** Modal sheet: 28px top corners, drag handle (drag down to dismiss), max 640px on wide screens. */
export function M3BottomSheet({ open, ...props }: M3BottomSheetProps) {
  useBackHandler(open, BACK_PRIORITY.MODAL, () => {
    props.onClose();
    return true;
  });
  // Mounting the content per opening resets any leftover drag offset.
  return open ? createPortal(<Sheet {...props} />, document.body) : null;
}

function Sheet({ onClose, title, ariaLabel, children, className }: Omit<M3BottomSheetProps, 'open'>) {
  const ref = useModalLayer(true, onClose);
  const start = useRef<number | null>(null);
  const [offset, setOffset] = useState(0);
  const [dragging, setDragging] = useState(false);

  const end = (cancelled: boolean) => {
    if (start.current === null) return;
    start.current = null;
    setDragging(false);
    if (!cancelled && offset > DISMISS_DISTANCE) onClose();
    else setOffset(0);
  };

  return (
    <div className="fixed inset-0 z-[75] flex items-end justify-center pt-[calc(56px+var(--m3-safe-top))]">
      <div className="absolute inset-0 animate-fade-in bg-md-scrim/50" onClick={onClose} />
      {/* The outer box runs the entrance animation; the inner one owns the drag transform. */}
      <div className="relative flex max-h-full w-full max-w-[640px] animate-sheet-up flex-col">
        <div
          ref={ref}
          role="dialog"
          aria-modal="true"
          aria-label={ariaLabel ?? (typeof title === 'string' ? title : undefined)}
          tabIndex={-1}
          className={cn(
            'flex min-h-0 flex-col rounded-t-[28px] bg-md-surface-container-low text-md-on-surface shadow-float outline-none',
            !dragging && 'transition-transform duration-200 ease-m3-standard',
            className,
          )}
          style={{ transform: offset ? `translateY(${offset}px)` : undefined }}
        >
          <div
            className="shrink-0 cursor-grab touch-none active:cursor-grabbing"
            onPointerDown={(e: PointerEvent<HTMLDivElement>) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              start.current = e.clientY;
              setDragging(true);
            }}
            onPointerMove={(e) => {
              if (start.current !== null) setOffset(Math.max(0, e.clientY - start.current));
            }}
            onPointerUp={() => end(false)}
            onPointerCancel={() => end(true)}
          >
            <div className="mx-auto my-[22px] h-1 w-8 rounded-full bg-md-on-surface-variant/40" />
            {title && <h2 className="px-6 pb-4 text-title-large">{title}</h2>}
          </div>
          <div className="k-scroll min-h-0 overflow-y-auto pb-[calc(16px+var(--m3-safe-bottom))]">{children}</div>
        </div>
      </div>
    </div>
  );
}
