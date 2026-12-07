import type { ReactNode } from 'react';
import { cn } from '@/lib/cn';
import type { M3Icon } from './icons';
import { M3SwitchVisual } from './M3Switch';
import { m3Ripple } from './ripple';

export interface M3ListItemProps {
  title: ReactNode;
  subtitle?: ReactNode;
  /** 24px leading icon in `primary`. */
  icon?: M3Icon;
  /** Custom leading slot (cover, avatar, checkbox…). Wins over `icon`. */
  leading?: ReactNode;
  /** Right-hand slot: value text, badge, spinner… */
  trailing?: ReactNode;
  /** Set when `trailing` has its own buttons: it renders beside the row's button, not inside it. */
  trailingInteractive?: boolean;
  onClick?: () => void;
  /** Passing `checked` turns the whole row into a switch. */
  checked?: boolean;
  onCheckedChange?: (checked: boolean) => void;
  disabled?: boolean;
  selected?: boolean;
  /** Hairline under the row. */
  divider?: boolean;
  /** Lines the text up with rows that do have an icon. */
  inset?: boolean;
  /** Shows texts written by others in full, with their line breaks, instead of cutting them. */
  wrap?: boolean;
  className?: string;
}

/** Preference / navigation row: 56px with a title, 72px with a subtitle. */
export function M3ListItem({
  title,
  subtitle,
  icon: Icon,
  leading,
  trailing,
  trailingInteractive,
  onClick,
  checked,
  onCheckedChange,
  disabled,
  selected,
  divider,
  inset,
  wrap,
  className,
}: M3ListItemProps) {
  const isSwitch = checked !== undefined;
  const interactive = isSwitch || Boolean(onClick);
  const trailingOutside = Boolean(trailing) && interactive && Boolean(trailingInteractive);

  const content = (
    <>
      {leading ?? (Icon && <Icon size={24} className="shrink-0 text-md-primary" />)}
      <span className={cn('flex min-w-0 flex-1 flex-col', inset && !leading && !Icon && 'pl-10')}>
        <span className={cn('text-body-large break-words text-md-on-surface', !wrap && 'line-clamp-2')}>{title}</span>
        {subtitle && (
          <span className={cn('text-[13px] leading-[18px] break-words text-md-on-surface-variant', wrap ? 'whitespace-pre-line' : 'line-clamp-3')}>{subtitle}</span>
        )}
      </span>
      {trailing && !trailingOutside && <span className="flex shrink-0 items-center text-body-medium text-md-on-surface-variant">{trailing}</span>}
      {isSwitch && <M3SwitchVisual checked={checked} />}
    </>
  );

  const rowCls = cn(
    'group/switch flex w-full min-w-0 items-center gap-4 px-4 py-2 text-left',
    subtitle ? 'min-h-18' : 'min-h-14',
    selected && 'bg-md-secondary-container/60',
  );

  return (
    <div className={cn('relative flex w-full items-center', divider && 'border-b border-md-outline-variant', disabled && 'opacity-38', className)}>
      {interactive ? (
        <button
          type="button"
          role={isSwitch ? 'switch' : undefined}
          aria-checked={isSwitch ? checked : undefined}
          disabled={disabled}
          onPointerDown={m3Ripple}
          onClick={() => {
            if (isSwitch) onCheckedChange?.(!checked);
            else onClick?.();
          }}
          className={cn('m3-state-layer text-md-on-surface focus-visible:-outline-offset-2', rowCls)}
        >
          {content}
        </button>
      ) : (
        <div className={rowCls}>{content}</div>
      )}
      {trailingOutside && <div className="flex shrink-0 items-center pr-1">{trailing}</div>}
    </div>
  );
}

/** Full-bleed 1px divider between list groups. */
export function M3Divider({ className }: { className?: string }) {
  return <hr className={cn('m-0 h-px shrink-0 border-0 bg-md-outline-variant', className)} />;
}
