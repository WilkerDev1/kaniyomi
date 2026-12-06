import { CircleAlert, CircleCheck, Info, X } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { cn } from '@/lib/cn';

export function Toasts() {
  const { toasts, dismissToast, isMobile, detail } = useApp();
  return (
    <div
      className={cn(
        'pointer-events-none fixed z-[90] flex flex-col gap-2',
        isMobile
          ? cn('inset-x-3', detail ? 'bottom-[calc(env(safe-area-inset-bottom)+84px)]' : 'bottom-[calc(env(safe-area-inset-bottom)+80px)]')
          : 'right-5 bottom-5 w-[360px]',
      )}
    >
      {toasts.map((t) => {
        const Icon = t.tone === 'success' ? CircleCheck : t.tone === 'error' ? CircleAlert : Info;
        return (
          <div
            key={t.id}
            role="status"
            className={cn(
              'pointer-events-auto flex animate-slide-in-right items-start gap-3 rounded-xl border bg-panel/95 px-4 py-3 shadow-float backdrop-blur-xl',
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
