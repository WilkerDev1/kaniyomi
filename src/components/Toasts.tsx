import { useLayoutEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { CircleAlert, CircleCheck, Info, X } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { cn } from '@/lib/cn';
import { M3_MESSAGES_ID } from './m3/M3Snackbar';

/**
 * The modal `<dialog>` on screen: nothing outside it can be seen over it, pressed or read by a screen reader, so the
 * messages go inside.
 */
function useOpenDialog(changed: unknown): HTMLDialogElement | null {
  const [dialog, setDialog] = useState<HTMLDialogElement | null>(null);
  useLayoutEffect(() => {
    const find = () => setDialog([...document.querySelectorAll<HTMLDialogElement>('dialog[open]')].at(-1) ?? null);
    find();
    // `close` does not bubble, and it also comes from a dialog that is no longer in the page.
    dialog?.addEventListener('close', find);
    return () => dialog?.removeEventListener('close', find);
  }, [changed, dialog]);
  return dialog;
}

/**
 * Every message of the app, at the bottom: toasts, and under them the snackbar (`M3Snackbar` renders in the
 * `M3_MESSAGES_ID` box), so neither covers the other. `.m3-messages` in `index.css` keeps them above the navigation bar,
 * the action bar and the FAB; with a dialog open, toasts go to the top edge.
 */
export function Toasts() {
  const { toasts, dismissToast, reader, player } = useApp();
  const dialog = useOpenDialog(toasts);
  const list = (
    <div data-immersive={reader || player ? '' : undefined} className="m3-toasts pointer-events-none z-[90] flex flex-col items-center gap-2 self-stretch">
      {toasts.map((t) => {
        const Icon = t.tone === 'success' ? CircleCheck : t.tone === 'error' ? CircleAlert : Info;
        return (
          <div
            key={t.id}
            role="status"
            className={cn(
              'pointer-events-auto flex w-full max-w-[400px] animate-fade-in items-start gap-3 rounded-xl border bg-panel/95 pl-4 shadow-float backdrop-blur-xl',
              t.tone === 'error' ? 'border-danger/30' : t.tone === 'success' ? 'border-jade/25' : 'border-line',
            )}
          >
            <Icon
              size={17}
              aria-hidden
              className={cn('mt-[15px] shrink-0', t.tone === 'error' ? 'text-danger' : t.tone === 'success' ? 'text-jade' : 'text-crab')}
            />
            <p className="min-w-0 flex-1 py-3 text-[13px] leading-relaxed break-words text-bone">{t.message}</p>
            <button type="button" onClick={() => dismissToast(t.id)} className="flex size-12 shrink-0 items-center justify-center rounded-xl text-muted hover:text-bone" aria-label="Cerrar">
              <X size={16} aria-hidden />
            </button>
          </div>
        );
      })}
    </div>
  );
  return (
    <div className="m3-messages pointer-events-none fixed inset-x-3 z-[90] flex flex-col items-center gap-2">
      {dialog ? createPortal(list, dialog) : list}
      <div id={M3_MESSAGES_ID} className="flex justify-center self-stretch empty:hidden" />
    </div>
  );
}
