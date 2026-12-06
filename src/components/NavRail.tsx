import { CodeXml, Compass, History, Library, Puzzle, Settings2, UsersRound, type LucideIcon } from 'lucide-react';
import { useApp, type ViewKey } from '@/context/AppContext';
import { cn } from '@/lib/cn';
import { CrabMark, Kbd } from './ui';

export const NAV_ITEMS: Array<{ key: ViewKey; label: string; kanji: string; icon: LucideIcon }> = [
  { key: 'library', label: 'Biblioteca', kanji: '書庫', icon: Library },
  { key: 'browse', label: 'Explorar', kanji: '探索', icon: Compass },
  { key: 'extensions', label: 'Extensiones', kanji: '拡張', icon: Puzzle },
  { key: 'studio', label: 'Taller Dev', kanji: '工房', icon: CodeXml },
  { key: 'history', label: 'Historial', kanji: '履歴', icon: History },
  { key: 'social', label: 'Comunidad', kanji: '仲間', icon: UsersRound },
  { key: 'settings', label: 'Ajustes', kanji: '設定', icon: Settings2 },
];

export function NavRail() {
  const { view, navigate, appInfo, isDesktop, extensions, extensionsLoading } = useApp();
  const enabled = extensions.filter((e) => e.enabled !== false);
  const mangaCount = enabled.filter((e) => e.type === 'manga').length;
  const animeCount = enabled.filter((e) => e.type === 'anime').length;
  let proxyPort = '';
  try {
    proxyPort = appInfo?.proxyBaseUrl ? new URL(appInfo.proxyBaseUrl).port : '';
  } catch {
    proxyPort = '';
  }

  return (
    <aside className="relative flex w-[236px] shrink-0 flex-col border-r border-line bg-panel">
      {/* Brand */}
      <div className="relative flex items-center gap-3 px-5 pt-5 pb-6">
        <div className="relative flex size-11 items-center justify-center rounded-xl border border-crab/25 bg-gradient-to-br from-[#2a1a10] to-[#160f0b] shadow-[0_10px_30px_-12px_rgb(255_106_26/0.6)]">
          <div className="absolute inset-0 rounded-xl bg-crab/10 blur-md" />
          <CrabMark alt="Kaniyomi" className="relative size-8" />
        </div>
        <div className="flex min-w-0 flex-col">
          <span className="font-display text-[19px] font-bold leading-tight tracking-tight text-bone">Kaniyomi</span>
          <span className="font-mono text-[10.5px] text-faint">
            蟹読み · v{appInfo?.version ?? '0.1.0'}
          </span>
        </div>
      </div>

      <div className="px-5 pb-2 text-[10.5px] font-semibold uppercase tracking-[0.16em] text-faint">Navegar</div>
      <nav className="flex flex-col gap-0.5 px-3">
        {NAV_ITEMS.map((item, i) => {
          const active = view === item.key;
          const Icon = item.icon;
          return (
            <button
              key={item.key}
              onClick={() => navigate(item.key)}
              aria-current={active ? 'page' : undefined}
              className={cn(
                'group relative flex h-10 items-center gap-3 rounded-lg px-3 text-[14px] font-medium transition-colors',
                active ? 'bg-card text-bone' : 'text-muted hover:bg-white/[0.03] hover:text-bone',
              )}
            >
              <span
                className={cn(
                  'absolute top-2 bottom-2 left-0 w-[3px] rounded-r-full bg-crab transition-all duration-200',
                  active ? 'opacity-100 shadow-[0_0_12px_rgb(255_106_26/0.8)]' : 'opacity-0',
                )}
              />
              <Icon size={17} strokeWidth={active ? 2.3 : 1.9} className={active ? 'text-crab' : 'text-faint group-hover:text-muted'} />
              <span className="flex-1 text-left">{item.label}</span>
              <span className="text-[11px] text-faint/70 transition-opacity group-hover:opacity-0">{item.kanji}</span>
              <Kbd className="absolute right-2.5 opacity-0 transition-opacity group-hover:opacity-100">Alt {i + 1}</Kbd>
            </button>
          );
        })}
      </nav>

      <div className="flex-1" />

      {/* Status */}
      <div className="m-3 flex flex-col gap-2.5 rounded-xl border border-line bg-canvas/60 p-3.5">
        <div className="flex items-center gap-2">
          <span className={cn('relative flex size-2')}>
            <span className={cn('absolute inline-flex size-full animate-ping rounded-full opacity-60', isDesktop ? 'bg-jade' : 'bg-amber')} />
            <span className={cn('relative inline-flex size-2 rounded-full', isDesktop ? 'bg-jade' : 'bg-amber')} />
          </span>
          <span className="text-[12px] font-semibold text-bone">{isDesktop ? 'Escritorio' : 'Vista previa web'}</span>
          {isDesktop && proxyPort && <span className="ml-auto font-mono text-[10.5px] text-faint">proxy :{proxyPort}</span>}
        </div>
        <div className="grid grid-cols-2 gap-2">
          <div className="rounded-lg bg-card/70 px-2.5 py-2">
            <div className="font-display text-lg font-semibold leading-none text-bone">{extensionsLoading ? '…' : mangaCount}</div>
            <div className="mt-1 text-[10.5px] text-faint">fuentes manga</div>
          </div>
          <div className="rounded-lg bg-card/70 px-2.5 py-2">
            <div className="font-display text-lg font-semibold leading-none text-bone">{extensionsLoading ? '…' : animeCount}</div>
            <div className="mt-1 text-[10.5px] text-faint">fuentes anime</div>
          </div>
        </div>
      </div>
    </aside>
  );
}
