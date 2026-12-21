import { useEffect, useRef, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '@/lib/cn';

export interface M3SnackbarProps {
  open: boolean;
  message: ReactNode;
  onClose: () => void;
  action?: { label: string; onClick: () => void };
  /** Auto-dismiss in ms; 0 keeps it until closed. */
  duration?: number;
  className?: string;
}

/** The box at the bottom of the app where snackbars go (see `Toasts`). */
export const M3_MESSAGES_ID = 'm3-messages';

/** `inverse-surface` bar, 12px above whatever is at the bottom: the navigation bar, an action bar or the gesture pill. */
export function M3Snackbar({ open, message, onClose, action, duration = 4000, className }: M3SnackbarProps) {
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  useEffect(() => {
    if (!open || duration <= 0) return;
    const t = window.setTimeout(() => close.current(), duration);
    return () => window.clearTimeout(t);
  }, [open, duration, message]);

  if (!open) return null;
  const host = document.getElementById(M3_MESSAGES_ID);
  return createPortal(
    <div className={host ? 'contents' : 'm3-messages pointer-events-none fixed inset-x-3 z-[90] flex justify-center'}>
      <div
        role="status"
        className={cn(
          'pointer-events-auto flex min-h-12 w-full max-w-[600px] animate-fade-up items-center gap-2 rounded-sm bg-md-inverse-surface pl-4 text-body-medium text-md-inverse-on-surface shadow-float',
          action ? 'pr-2' : 'pr-4',
          className,
        )}
      >
        <span className="min-w-0 flex-1 py-3.5">{message}</span>
        {action && (
          <button
            type="button"
            onClick={() => {
              action.onClick();
              onClose();
            }}
            className="m3-state-layer h-10 shrink-0 rounded-full px-3 text-label-large text-md-inverse-primary"
          >
            {action.label}
          </button>
        )}
      </div>
    </div>,
    host ?? document.body,
  );
}
