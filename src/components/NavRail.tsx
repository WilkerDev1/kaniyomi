import { useApp } from '@/context/AppContext';
import { cn } from '@/lib/cn';
import { applyM3Theme, useM3Theme } from '@/theme/m3Themes';
import {
  IconDarkMode,
  IconLightMode,
  M3IconButton,
  NAV_DESTINATIONS,
  NAV_RAIL_IDS,
  useNavDestinations,
  type NavControl,
  type NavDestination,
} from './m3';
import { CrabMark } from './ui';

export interface NavRailProps extends NavControl {
  /** Something covers the whole app: out of reach, also for screen readers. */
  inert?: boolean;
  /** Dot on «Más»; defaults to "an app update is available". */
  moreBadge?: boolean;
  /** Taller Dev shortcut at the bottom (desktop only). */
  showStudio?: boolean;
  /**
   * Persist the light/dark choice here. Without it the toggle only affects this session,
   * because the theme engine itself stores nothing.
   */
  onToggleColorMode?: (next: 'light' | 'dark') => void;
}

/** Mangayomi-style 80px navigation rail. */
export function NavRail({ moreBadge, showStudio = true, onToggleColorMode, inert, ...control }: NavRailProps) {
  const { updateInfo, navigate } = useApp();
  const { items, active, select } = useNavDestinations(NAV_RAIL_IDS, control);
  const { themeId, amoledBlack, isDark } = useM3Theme();
  const badge = moreBadge ?? Boolean(updateInfo?.available);
  const next = isDark ? 'light' : 'dark';

  return (
    <aside inert={inert} className="flex w-20 shrink-0 flex-col items-center bg-md-surface-container-low">
      <button
        type="button"
        onClick={() => select('manga')}
        aria-label="Kaniyomi, ir a la biblioteca"
        title="Kaniyomi"
        className="mt-3 mb-2 flex size-12 shrink-0 items-center justify-center rounded-2xl"
      >
        <CrabMark className="size-10" />
      </button>

      <nav aria-label="Navegación principal" className="k-noscroll flex min-h-0 w-full flex-1 flex-col items-center gap-1 overflow-y-auto py-1">
        {items.map((item, i) => (
          <RailItem
            key={item.id}
            item={item}
            selected={item.id === active}
            badge={item.id === 'more' && badge}
            shortcut={`Alt+${i + 1}`}
            onClick={() => select(item.id)}
          />
        ))}
      </nav>

      <div className="flex shrink-0 flex-col items-center py-2">
        {showStudio && (
          <M3IconButton
            icon={NAV_DESTINATIONS.studio.icon}
            label={NAV_DESTINATIONS.studio.label}
            aria-current={active === 'studio' ? 'page' : undefined}
            onClick={() => (control.onSelect ? control.onSelect('studio') : navigate('studio'))}
            className={cn(
              active === 'studio' && 'bg-md-secondary-container bg-clip-content p-1 text-md-on-secondary-container!',
            )}
          />
        )}
        <M3IconButton
          icon={isDark ? IconLightMode : IconDarkMode}
          label={isDark ? 'Cambiar a tema claro' : 'Cambiar a tema oscuro'}
          onClick={() => (onToggleColorMode ? onToggleColorMode(next) : applyM3Theme(themeId, next, amoledBlack))}
        />
      </div>
    </aside>
  );
}

function RailItem({
  item,
  selected,
  badge,
  shortcut,
  onClick,
}: {
  item: NavDestination;
  selected: boolean;
  badge: boolean;
  shortcut: string;
  onClick: () => void;
}) {
  const Icon = selected ? item.activeIcon : item.icon;
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={selected ? 'page' : undefined}
      aria-label={badge ? `${item.label}, actualización disponible` : undefined}
      title={`${item.label} (${shortcut})`}
      className="group flex h-14 w-full shrink-0 flex-col items-center gap-1 outline-none"
    >
      <span
        className={cn(
          'relative flex h-8 w-14 shrink-0 items-center justify-center rounded-full',
          'group-focus-visible:outline-2 group-focus-visible:-outline-offset-2 group-focus-visible:outline-md-primary',
          selected ? 'text-md-on-secondary-container' : 'text-md-on-surface-variant group-hover:text-md-on-surface',
        )}
      >
        <span
          className={cn(
            'absolute inset-0 rounded-full transition-[scale,opacity,background-color] duration-250 ease-m3-standard',
            selected
              ? 'scale-x-100 bg-md-secondary-container opacity-100'
              : 'scale-x-50 bg-md-on-surface opacity-0 group-hover:scale-x-100 group-hover:opacity-8 group-active:opacity-12',
          )}
        />
        <Icon size={24} className="relative" />
        {badge && <span className="absolute top-1 right-3 size-1.5 rounded-full bg-md-error" />}
      </span>
      <span
        className={cn(
          'max-w-full truncate px-0.5 text-label-medium tracking-[0.2px]',
          selected ? 'text-md-on-surface' : 'text-md-on-surface-variant',
        )}
      >
        {item.label}
      </span>
    </button>
  );
}
