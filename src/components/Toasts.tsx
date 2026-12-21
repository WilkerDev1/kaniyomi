import { CircleAlert, CircleCheck, Info, X } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { cn } from '@/lib/cn';
import { M3_MESSAGES_ID } from './m3/M3Snackbar';

/**
 * Every message of the app, at the bottom: toasts, and under them the snackbar (`M3Snackbar` renders in the
 * `M3_MESSAGES_ID` box), so neither covers the other. `.m3-messages` in `index.css` keeps them above the navigation bar,
 * the action bar and the FAB; with a dialog open, toasts go to the top edge.
 */
export function Toasts() {
  const { toasts, dismissToast, reader, player } = useApp();
  return (
    <div className="m3-messages pointer-events-none fixed inset-x-3 z-[90] flex flex-col items-center gap-2">
      <div data-immersive={reader || player ? '' : undefined} className="m3-toasts flex flex-col items-center gap-2 self-stretch">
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
      <div id={M3_MESSAGES_ID} className="flex justify-center self-stretch empty:hidden" />
    </div>
  );
}
