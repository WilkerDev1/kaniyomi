import { useApp } from '@/context/AppContext';
import { cn } from '@/lib/cn';
import { NAV_BAR_IDS, useNavDestinations, type NavControl } from './m3';

export interface MobileNavBarProps extends NavControl {
  /** Dot on «Más»; defaults to "an app update is available". */
  moreBadge?: boolean;
  /**
   * Out of sight and out of reach, but still in the page: Android's accessibility tree can miss a bar that
   * is removed and added again. `invisible` and not `hidden`, so its boxes stay the same.
   */
  hidden?: boolean;
}

/**
 * Bottom navigation: Anime · Manga · Comunidad · Explorar · Más.
 * 80px plus the gesture-pill inset. `.m3-nav-bar` is what sets `--m3-nav-height`,
 * so FABs and messages clear the bar exactly while it is shown.
 */
export function MobileNavBar({ moreBadge, hidden = false, ...control }: MobileNavBarProps) {
  const { updateInfo } = useApp();
  const { items, active, select } = useNavDestinations(NAV_BAR_IDS, control);
  const badge = moreBadge ?? Boolean(updateInfo?.available);

  return (
    <nav
      aria-label="Navegación principal"
      inert={hidden}
      className={cn('m3-nav-bar m3-safe-bottom shrink-0 bg-md-surface-container', hidden ? 'invisible fixed inset-x-0 bottom-0 -z-10' : 'relative z-30')}
    >
      <div className="m3-safe-x mx-auto flex h-20 max-w-[640px]">
        {items.map(({ id, label, icon: Icon, activeIcon: ActiveIcon }) => {
          const selected = id === active;
          const showBadge = id === 'more' && badge;
          return (
            <button
              key={id}
              type="button"
              onClick={() => select(id)}
              aria-current={selected ? 'page' : undefined}
              aria-label={showBadge ? `${label}, actualización disponible` : undefined}
              className="group flex min-w-0 flex-1 flex-col items-center gap-1 pt-3 pb-4 outline-none"
            >
              <span
                className={cn(
                  'relative flex h-8 w-16 items-center justify-center rounded-full',
                  'group-focus-visible:outline-2 group-focus-visible:outline-md-primary',
                  selected ? 'text-md-on-secondary-container' : 'text-md-on-surface-variant',
                )}
              >
                {/* The pill grows from the center when its tab becomes active. */}
                <span
                  className={cn(
                    'absolute inset-0 rounded-full transition-[scale,opacity,background-color] duration-250 ease-m3-standard',
                    selected
                      ? 'scale-x-100 bg-md-secondary-container opacity-100'
                      : 'scale-x-50 bg-md-on-surface-variant opacity-0 group-active:scale-x-100 group-active:opacity-12',
                  )}
                />
                {selected ? <ActiveIcon size={24} className="relative" /> : <Icon size={24} className="relative" />}
                {showBadge && <span className="absolute top-1 right-4 size-1.5 rounded-full bg-md-error" />}
              </span>
              <span className={cn('max-w-full truncate text-label-medium', selected ? 'text-md-on-surface' : 'text-md-on-surface-variant')}>
                {label}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
