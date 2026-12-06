import { Compass, Ellipsis, History, Library, UsersRound, type LucideIcon } from 'lucide-react';
import { useApp, type ViewKey } from '@/context/AppContext';
import { cn } from '@/lib/cn';

export const MOBILE_TABS: Array<{ key: ViewKey; label: string; icon: LucideIcon }> = [
  { key: 'library', label: 'Biblioteca', icon: Library },
  { key: 'social', label: 'Comunidad', icon: UsersRound },
  { key: 'history', label: 'Historial', icon: History },
  { key: 'browse', label: 'Explorar', icon: Compass },
  { key: 'more', label: 'Más', icon: Ellipsis },
];

/** Screens reached from «Más» keep that tab highlighted (Mihon behaviour). */
const MORE_CHILDREN = new Set<ViewKey>(['more', 'settings', 'extensions']);

/** Mihon / Aniyomi Material-dark bottom navigation bar (mobile shell only). */
export function MobileNavBar() {
  const { view, navigate, updateInfo } = useApp();
  const activeKey: ViewKey = MORE_CHILDREN.has(view) ? 'more' : view;
  const updateDot = Boolean(updateInfo?.available);

  return (
    <nav
      aria-label="Navegación principal"
      className="relative z-30 shrink-0 border-t border-line bg-panel/95 pb-[env(safe-area-inset-bottom)] backdrop-blur-xl"
    >
      <div className="mx-auto grid h-[68px] max-w-[560px] grid-cols-5">
        {MOBILE_TABS.map((tab) => {
          const active = tab.key === activeKey;
          const Icon = tab.icon;
          return (
            <button
              key={tab.key}
              type="button"
              onClick={() => navigate(tab.key)}
              aria-current={active ? 'page' : undefined}
              className="group flex min-w-0 flex-col items-center justify-center gap-1 focus-visible:outline-none"
            >
              <span
                className={cn(
                  'relative flex h-8 w-16 items-center justify-center rounded-full transition-colors duration-200',
                  active ? 'bg-crab/15' : 'group-active:bg-white/[0.06]',
                )}
              >
                <Icon
                  size={21}
                  strokeWidth={active ? 2.3 : 1.9}
                  className={cn('transition-colors', active ? 'text-crab' : 'text-muted')}
                />
                {tab.key === 'more' && updateDot && (
                  <span className="absolute top-1 right-4 size-2 rounded-full bg-crab ring-2 ring-panel" aria-label="Actualización disponible" />
                )}
              </span>
              <span
                className={cn(
                  'max-w-full truncate px-0.5 text-[11.5px] leading-none tracking-tight',
                  active ? 'font-semibold text-bone' : 'font-medium text-muted',
                )}
              >
                {tab.label}
              </span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
