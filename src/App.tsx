import { lazy, Suspense, useEffect, useState, type ComponentType } from 'react';
import { AppProvider, useApp, type ViewKey } from '@/context/AppContext';
import { NavRail } from '@/components/NavRail';
import { TopBar } from '@/components/TopBar';
import { Toasts } from '@/components/Toasts';
import { PreviewBanner } from '@/components/PreviewBanner';
import { MobileNavBar } from '@/components/MobileNavBar';
import { UpdateModal } from '@/components/UpdateModal';
import { Spinner } from '@/components/ui';
import { cn } from '@/lib/cn';
import { LibraryView } from '@/views/LibraryView';
import { BrowseView } from '@/views/BrowseView';
import { DetailView } from '@/views/DetailView';
import { ExtensionsView } from '@/views/ExtensionsView';
import { ExtensionStudioView } from '@/views/ExtensionStudioView';
import { HistoryView } from '@/views/HistoryView';
import { SettingsView } from '@/views/SettingsView';
import { SocialView } from '@/views/SocialView';
import { MoreMobileView } from '@/views/MoreMobileView';

const MangaReader = lazy(() => import('@/player/MangaReader'));
const AnimePlayer = lazy(() => import('@/player/AnimePlayer'));

const VIEWS: Record<ViewKey, ComponentType<{ active: boolean }>> = {
  library: LibraryView,
  browse: BrowseView,
  extensions: ExtensionsView,
  studio: ExtensionStudioView,
  history: HistoryView,
  social: SocialView,
  settings: SettingsView,
  more: MoreMobileView,
};

function Shell() {
  const { view, detail, reader, player, isDesktop, isMobile } = useApp();
  // Keep visited views mounted so Explorar / Taller keep their state between hops.
  const [visited, setVisited] = useState<Set<ViewKey>>(() => new Set([view]));
  useEffect(() => {
    setVisited((prev) => (prev.has(view) ? prev : new Set(prev).add(view)));
  }, [view]);

  return (
    <div className={cn('flex h-full overflow-hidden bg-canvas text-bone', isMobile && 'flex-col')}>
      {!isMobile && <NavRail />}
      <div
        className={cn(
          'relative flex min-w-0 flex-1 flex-col',
          isMobile && 'min-h-0 pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pl-[env(safe-area-inset-left)]',
        )}
      >
        {!isDesktop && <PreviewBanner />}
        {/* Mobile: «Más» and the detail screen carry their own headers (Mihon-style). */}
        {!(isMobile && (view === 'more' || detail)) && <TopBar />}
        <main className="relative min-h-0 flex-1">
          {[...visited].map((key) => {
            const View = VIEWS[key];
            const active = key === view && !detail;
            return (
              <section
                key={key}
                className={cn('absolute inset-0 bg-canvas', key === view ? 'block' : 'hidden')}
                aria-hidden={!active}
              >
                <View active={active} />
              </section>
            );
          })}
          {detail && (
            <section className="absolute inset-0 z-10 bg-canvas">
              <DetailView key={`${detail.sourceId}::${detail.url}`} target={detail} />
            </section>
          )}
        </main>
      </div>
      {isMobile && !detail && <MobileNavBar />}

      <Suspense
        fallback={
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/90">
            <Spinner size={28} />
          </div>
        }
      >
        {reader && <MangaReader key={reader.nonce} session={reader} />}
        {player && <AnimePlayer key={player.nonce} session={player} />}
      </Suspense>
      <UpdateModal />
      <Toasts />
    </div>
  );
}

export default function App() {
  return (
    <AppProvider>
      <Shell />
    </AppProvider>
  );
}
