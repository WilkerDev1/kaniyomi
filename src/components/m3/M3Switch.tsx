import { cn } from '@/lib/cn';

/** Switch artwork only: 52×32 track, 16px thumb off → 24px on → 28px pressed. */
export function M3SwitchVisual({ checked, disabled }: { checked: boolean; disabled?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'relative inline-block h-8 w-13 shrink-0 rounded-full border-2 transition-colors duration-200',
        checked ? 'border-md-primary bg-md-primary' : 'border-md-outline bg-md-surface-container-highest',
        disabled && 'opacity-38',
      )}
    >
      <span
        className={cn(
          // Thumb center travels 20px: (14,14) → (34,14) inside the 2px border.
          'absolute top-1/2 left-[14px] size-6 rounded-full transition-[translate,scale,background-color] duration-200 ease-m3-standard',
          checked
            ? '-translate-y-1/2 translate-x-2 scale-100 bg-md-on-primary group-active/switch:scale-[1.167]'
            : '-translate-x-1/2 -translate-y-1/2 scale-[0.667] bg-md-outline group-active/switch:scale-[1.167]',
        )}
      />
    </span>
  );
}

export interface M3SwitchProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** Accessible name. */
  label?: string;
  disabled?: boolean;
  className?: string;
}

/** Standalone switch (48px touch target). In a settings row prefer `M3ListItem checked onCheckedChange`. */
export function M3Switch({ checked, onChange, label, disabled, className }: M3SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        onChange(!checked);
      }}
      className={cn(
        'group/switch relative inline-flex shrink-0 rounded-full before:absolute before:-inset-y-2 before:inset-x-0 before:content-[""]',
        className,
      )}
    >
      <M3SwitchVisual checked={checked} disabled={disabled} />
    </button>
  );
}
