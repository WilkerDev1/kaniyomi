import { CircleAlert, CircleCheck, Info, X } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { cn } from '@/lib/cn';

export function Toasts() {
  const { toasts, dismissToast } = useApp();
  return (
    // Top center: the bottom edge belongs to the FABs, the snackbars and the navigation bar. On a
    // phone, under the 64px top bar, so «Volver» stays in reach.
    <div className="pointer-events-none fixed top-[calc(var(--safe-top)+72px)] sm:top-[calc(var(--safe-top)+12px)] left-1/2 z-[90] flex w-[min(400px,calc(100vw-24px))] -translate-x-1/2 flex-col gap-2">
      {toasts.map((t) => {
        const Icon = t.tone === 'success' ? CircleCheck : t.tone === 'error' ? CircleAlert : Info;
        return (
          <div
            key={t.id}
            role="status"
            className={cn(
              'pointer-events-auto flex animate-fade-in items-start gap-3 rounded-xl border bg-panel/95 px-4 py-3 shadow-float backdrop-blur-xl',
              t.tone === 'error' ? 'border-danger/30' : t.tone === 'success' ? 'border-jade/25' : 'border-line',
            )}
          >
            <Icon
              size={17}
              className={cn('mt-0.5 shrink-0', t.tone === 'error' ? 'text-danger' : t.tone === 'success' ? 'text-jade' : 'text-crab')}
            />
            <p className="flex-1 text-[13px] leading-relaxed text-bone">{t.message}</p>
            <button onClick={() => dismissToast(t.id)} className="text-faint hover:text-bone" aria-label="Cerrar">
              <X size={14} />
            </button>
          </div>
        );
      })}
    </div>
  );
}
