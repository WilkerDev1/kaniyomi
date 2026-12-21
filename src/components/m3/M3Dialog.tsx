import { useId, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { cn } from '@/lib/cn';
import { M3Button } from './M3Button';
import type { M3Icon } from './icons';
import { useModalLayer } from './useModalLayer';

export interface M3DialogAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  danger?: boolean;
}

export interface M3DialogProps {
  open: boolean;
  onClose: () => void;
  title: ReactNode;
  /** Optional hero icon; centers the headline. */
  icon?: M3Icon;
  children?: ReactNode;
  /** Text buttons, right-aligned, confirming action last. */
  actions?: ReadonlyArray<M3DialogAction>;
  /** Full-bleed body for lists and radio groups. */
  flush?: boolean;
  className?: string;
}

/**
 * Basic dialog: 28px radius, `surface-container-high`, 280–560px wide. It stays above the on-screen
 * keyboard: when it does not fit, the body scrolls and the actions remain visible. On a phone held sideways, where a
 * long title or large text would leave no room for the body, the title scrolls with it.
 */
export function M3Dialog({ open, onClose, title, icon: Icon, children, actions, flush, className }: M3DialogProps) {
  const ref = useModalLayer(open, onClose);
  useBackHandler(open, BACK_PRIORITY.MODAL, () => {
    onClose();
    return true;
  });
  const titleId = useId();
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-[75] flex items-center justify-center px-6 pt-[calc(24px+var(--visible-top))] pb-[calc(24px+var(--visible-bottom))]">
      <div className="absolute inset-0 animate-fade-in bg-md-scrim/50" onClick={onClose} />
      <div
        ref={ref}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={cn(
          'relative flex max-h-full w-full max-w-[400px] min-w-[280px] animate-m3-dialog flex-col overflow-hidden rounded-[28px] bg-md-surface-container-high pt-6 text-md-on-surface shadow-float outline-none [@media(max-height:480px)]:pt-4',
          'k-scroll [@media(max-height:480px)]:overflow-y-auto',
          className,
        )}
      >
        {Icon && <Icon size={24} className="mb-4 shrink-0 self-center text-md-secondary" />}
        <h2 id={titleId} className={cn('shrink-0 px-6 pb-4 text-headline-small [@media(max-height:480px)]:pb-2 [@media(max-height:480px)]:text-title-large', Icon && 'text-center')}>
          {title}
        </h2>
        {children && (
          <div className={cn('k-scroll min-h-0 overflow-y-auto [@media(max-height:480px)]:shrink-0 [@media(max-height:480px)]:overflow-visible text-body-medium focus-visible:-outline-offset-2 text-md-on-surface-variant', !flush && 'px-6')}>{children}</div>
        )}
        {actions && actions.length > 0 ? (
          <div className="flex shrink-0 flex-wrap justify-end gap-2 bg-md-surface-container-high px-6 pt-6 pb-6 [@media(max-height:480px)]:sticky [@media(max-height:480px)]:bottom-0 [@media(max-height:480px)]:py-3">
            {actions.map((a) => (
              <M3Button key={a.label} variant="text" danger={a.danger} disabled={a.disabled} onClick={a.onClick}>
                {a.label}
              </M3Button>
            ))}
          </div>
        ) : (
          <div className="h-6 shrink-0" />
        )}
      </div>
    </div>,
    document.body,
  );
}
