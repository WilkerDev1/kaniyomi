import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { MediaType, ProgressEntry } from '@shared/types';
import { AppProvider, isSubScreen, useApp, type ModeFilter, type ViewKey } from '@/context/AppContext';
import { LibraryOwnerDialog } from '@/components/LibraryOwnerDialog';
import { NavRail } from '@/components/NavRail';
import { TopBar } from '@/components/TopBar';
import { Toasts } from '@/components/Toasts';
import { PreviewBanner } from '@/components/PreviewBanner';
import { MobileNavBar } from '@/components/MobileNavBar';
import { UpdateModal } from '@/components/UpdateModal';
import { SyncInterventionModal } from '@/components/SyncInterventionModal';
import { M3Snackbar } from '@/components/m3';
import { Spinner } from '@/components/ui';
import { rawApi, syncAccount } from '@/lib/api';
import { BACK_EXIT_PROMPT_EVENT, BACK_EXIT_WINDOW_MS, BACK_PRIORITY, installGlobalBackListener, useBackHandler } from '@/lib/backHandler';
import { cn } from '@/lib/cn';
import { migrationPreviewStore, migrationRequestStore, returnToBatchRow, startMigration, subjectFromEntry, subjectFromMedia, useMigrationStore } from '@/lib/migration';
import { MigrationHost } from '@/views/migration/MigrationHost';
import { leftHalfway, noteDoing, recoveryNotice, type RecoveryNotice } from '@/lib/pageRecovery';
import { getPreferences } from '@/lib/preferences';
import { animeBridgeAccess, useSocial } from '@/lib/socialClient';
import { LibraryView } from '@/views/LibraryView';
import { UpdatesView, useScheduledLibraryRefresh } from '@/views/UpdatesView';
import { BrowseView } from '@/views/BrowseView';
import { DetailView } from '@/views/DetailView';
import { ExtensionsView, installOnAnimeBridge } from '@/views/ExtensionsView';
import { ExtensionStudioView } from '@/views/ExtensionStudioView';
import { HistoryView } from '@/views/HistoryView';
import { DownloadsView } from '@/views/DownloadsView';
import { CategoriesView } from '@/views/CategoriesView';
import { StatisticsView } from '@/views/StatisticsView';
import { SettingsView } from '@/views/SettingsView';
import { runFullSync, setToldOutdated, useSyncState } from '@/views/settings/sync';
import { SocialView } from '@/views/SocialView';
import { MoreMobileView, useMoreFlags, type MoreDestination } from '@/views/MoreMobileView';

const MangaReader = lazy(() => import('@/player/MangaReader'));
const AnimePlayer = lazy(() => import('@/player/AnimePlayer'));

/** Every other view draws its own heading (Comunidad included), so the shared bar would repeat it. */
const USES_APP_BAR: ReadonlySet<ViewKey> = new Set(['studio']);

/**
 * While something covers the screen the browser drops the focus. Once it closes, focus goes back to where it was or,
 * if that is gone or still covered, to the first button of what is on screen: «Volver» in a detail.
 */
function useFocusReturn(covered: boolean, screen: () => HTMLElement | null | undefined) {
  const now = useRef({ covered, screen });
  // Before painting: afterwards what is covered is `inert`, and has already lost it.
  useLayoutEffect(() => {
    now.current = { covered, screen };
  });
  useLayoutEffect(() => {
    if (!covered) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const lost = () => !document.activeElement || document.activeElement === document.body || Boolean(document.activeElement.closest('[inert]'));
    const giveBack = () => {
      if (now.current.covered || !lost()) return;
      if (opener !== document.body && opener?.isConnected && !opener.closest('[inert]')) opener.focus({ preventScroll: true });
      if (!lost()) return;
      const buttons = [...(now.current.screen()?.querySelectorAll<HTMLElement>('button:not(:disabled)') ?? [])];
      // A screen has its own layers, some of them covered.
      buttons.find((b) => !b.closest('[inert]') && b.getClientRects().length > 0)?.focus({ preventScroll: true });
    };
    return () => {
      window.requestAnimationFrame(giveBack);
      // The screen reads its data again when something was migrated or read, and may replace what has just taken the focus.
      for (const later of [200, 700]) window.setTimeout(giveBack, later);
    };
  }, [covered]);
}

const openNativeDialogs = () => [...document.querySelectorAll<HTMLDialogElement>('dialog[open]')];

/**
 * System Back for everything the shell owns: player, detail, sub-screens and tabs. Screens and
 * overlays register their own steps on top of these. Returns whether to show the exit prompt.
 */
function useShellBack() {
  const { view, detail, reader, player, isMobile, closeDetail, closePlayback, goBack, goBackTab } = useApp();
  const [exitPrompt, setExitPrompt] = useState(false);

  useEffect(() => installGlobalBackListener(), []);
  useEffect(() => {
    if (!isMobile) return;
    const show = () => setExitPrompt(true);
    window.addEventListener(BACK_EXIT_PROMPT_EVENT, show);
    return () => window.removeEventListener(BACK_EXIT_PROMPT_EVENT, show);
  }, [isMobile]);

  // The PIN screen covers the app, so Back must not move anything underneath it.
  useBackHandler(true, BACK_PRIORITY.MODAL + 10, () => {
    if (!openNativeDialogs().some((d) => d.getAttribute('aria-label') === 'Kaniyomi está bloqueado')) return false;
    void rawApi().minimizeAndroidApp().catch(() => undefined);
    return true;
  });
  // Native dialogs without a handler of their own: the same event Escape sends them.
  useBackHandler(true, BACK_PRIORITY.MODAL - 1, () => {
    const top = openNativeDialogs().at(-1);
    top?.dispatchEvent(new Event('cancel', { cancelable: true }));
    return Boolean(top);
  });
  // Also covers the moment before the reader or player has loaded and registers its own.
  useBackHandler(Boolean(reader || player), BACK_PRIORITY.PLAYER, () => {
    closePlayback();
    return true;
  });
  useBackHandler(Boolean(detail), BACK_PRIORITY.DETAIL, () => {
    closeDetail();
    return true;
  });
  const subScreen = isSubScreen(view, isMobile);
  useBackHandler(subScreen, BACK_PRIORITY.SUBVIEW, () => {
    goBack();
    return true;
  });
  useBackHandler(!subScreen, BACK_PRIORITY.TAB, goBackTab);

  return { exitPrompt, hideExitPrompt: () => setExitPrompt(false) };
}

function Shell() {
  const app = useApp();
  const { view, detail, reader, player, isDesktop, isMobile, navigate, goBack, openSettings, openMigration, setMode, toast, refreshExtensions, bumpData, settings } = app;
  const { downloadedOnly } = useMoreFlags();
  const { exitPrompt, hideExitPrompt } = useShellBack();
  const migrating = useMigrationStore(migrationRequestStore) !== null;
  /** The migration screens cover everything under them (unless a title is previewed over them). */
  const previewing = useMigrationStore(migrationPreviewStore) !== null;
  const migrationCovers = migrating && !previewing;
  // The screen that had the focus hides behind the preview: it goes to the first button here, «Volver».
  const detailRef = useRef<HTMLElement>(null);
  const previewShown = previewing && Boolean(detail);
  useEffect(() => {
    if (previewShown) detailRef.current?.querySelector('button')?.focus({ preventScroll: true });
  }, [previewShown, detail]);
  const viewRef = useRef<HTMLElement>(null);
  const onScreen = () => (detail ? detailRef.current : viewRef.current);
  const playing = Boolean(reader || player);
  useFocusReturn(migrating, onScreen);
  useFocusReturn(playing, onScreen);
  const { session } = useSocial(); // `syncAccount()` follows the session too
  const canUseAnimeBridge = Boolean(settings?.animeBridgeEnabled) && animeBridgeAccess(settings?.animeBridgeUrl, session) === 'ok';
  useScheduledLibraryRefresh();

  // Keep visited views mounted so Explorar / Taller keep their state between hops.
  const [visited, setVisited] = useState<Set<ViewKey>>(() => new Set([view]));
  useEffect(() => {
    setVisited((prev) => (prev.has(view) ? prev : new Set(prev).add(view)));
  }, [view]);

  const manageCategories = (type: ModeFilter) => {
    setMode(type); // Categorías opens on the tab of the current type
    navigate('categories');
  };
  /** Titles of a missing source found by sync: their own search, or Explorar → Migrar if none is saved here. */
  const migrateMissing = (item: { type: MediaType; mediaIds: string[]; titles: string[] }, query: string) => {
    void rawApi()
      .getLibrary()
      .catch(() => [])
      .then((library) => {
        const subjects = item.mediaIds.flatMap((id) => {
          const entry = library.find((e) => e.mediaId === id);
          return entry ? [subjectFromEntry(entry)] : [];
        });
        if (subjects.length) return startMigration(subjects, subjects.length === 1 ? query : undefined);
        openMigration(item.type);
        toast(`Para migrar «${query || item.titles[0] || 'el título'}», elige su fuente de origen`);
      });
  };
  const openFromMore = (dest: string) => {
    switch (dest as MoreDestination) {
      case 'storage':
        return openSettings('data');
      case 'settings':
        return openSettings('main');
      case 'player-settings':
        return openSettings('player');
      case 'about':
        return openSettings('about');
      default:
        return navigate(dest as Exclude<MoreDestination, 'storage' | 'player-settings' | 'about'>);
    }
  };

  const renderView = (key: ViewKey, active: boolean): ReactNode => {
    switch (key) {
      case 'anime':
      case 'manga':
        return (
          <LibraryView
            active={active}
            mediaType={key}
            downloadedOnly={downloadedOnly}
            onManageCategories={manageCategories}
            onMigrate={(entry) => startMigration(subjectFromEntry(entry))}
            onRestoreBackup={() => openSettings('data')}
          />
        );
      case 'updates':
        // The bottom bar has no Novedades: on mobile it is a screen with a way back.
        return <UpdatesView active={active} onBack={isMobile ? goBack : undefined} />;
      case 'browse':
        return <BrowseView key={app.browseKey} active={active} />;
      case 'more':
        return <MoreMobileView active={active} onNavigate={openFromMore} />;
      case 'social':
        return <SocialView active={active} />;
      case 'history':
        // On desktop Historial is a destination of the rail, not a screen opened from «Más».
        return <HistoryView active={active} onBack={isMobile ? goBack : undefined} />;
      case 'downloads':
        return <DownloadsView active={active} onBack={goBack} />;
      case 'categories':
        return <CategoriesView active={active} onBack={goBack} />;
      case 'statistics':
        return <StatisticsView active={active} onBack={goBack} />;
      case 'settings':
        return <SettingsView active={active} onBack={goBack} />;
      case 'extensions':
        return <ExtensionsView active={active} onBack={isMobile ? goBack : undefined} />;
      case 'studio':
        return <ExtensionStudioView active={active} />;
      default:
        return null; // `library` is resolved by `navigate`
    }
  };

  return (
    // `role="group"`: Android's accessibility tree never hears of what comes and goes right inside an element
    // that means nothing to it, as a plain layout `div`; the navigation bar stayed missing after closing a title.
    <div role="group" className={cn('flex h-full overflow-hidden bg-canvas text-bone', isMobile && 'flex-col')}>
      {!isMobile && <NavRail inert={playing} />}
      <div
        // Covered by the reader or the player: out of reach for screen readers too.
        inert={playing}
        className={cn(
          'relative flex min-w-0 flex-1 flex-col',
          isMobile && 'min-h-0 pt-(--safe-top) pr-(--safe-right) pl-(--safe-left)',
        )}
      >
        {!isDesktop && <PreviewBanner />}
        {/* Always mounted: it owns the global shortcuts. */}
        <TopBar hidden={Boolean(detail) || !USES_APP_BAR.has(view)} />
        <main className="relative min-h-0 flex-1">
          {[...visited].map((key) => {
            const active = key === view && !detail;
            return (
              <section
                key={key}
                ref={key === view ? viewRef : undefined}
                className={cn('absolute inset-0 bg-canvas', key === view ? 'block' : 'hidden')}
                // `inert`, not `aria-hidden`: a covered screen must also let go of focus (the
                // browser refuses to hide a focused element and warns).
                inert={!active || migrationCovers}
              >
                {renderView(key, active)}
              </section>
            );
          })}
          {/* Always mounted, like the navigation bar and the migration screens: only what is inside comes and goes.
              Android's accessibility tree can miss a landmark that is removed and added again. */}
          <section ref={detailRef} className={cn('absolute inset-0 z-10', detail ? 'bg-canvas' : 'invisible')} inert={!detail || migrationCovers}>
            {detail && (
              <DetailView
                key={`${detail.sourceId}::${detail.url}`}
                target={detail}
                downloadedOnly={downloadedOnly}
                // Closing it goes back to the batch, on the search of that row.
                onMigrate={(media, entry) => (returnToBatchRow() ? app.closeDetail() : startMigration(subjectFromMedia(media, entry)))}
                onManageCategories={manageCategories}
              />
            )}
          </section>
          <MigrationHost />
        </main>
      </div>
      {isMobile && <MobileNavBar hidden={Boolean(detail) || migrating || playing} />}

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
      <SyncInterventionModal
        account={syncAccount()}
        onMigrate={(item, query) => migrateMissing(item, query)}
        onInstallAnimeBridge={
          canUseAnimeBridge
            ? async (input) => {
                const res = await installOnAnimeBridge(input);
                if (!res.ok) throw new Error(res.error);
              }
            : undefined
        }
        onExtensionsChanged={() => void refreshExtensions()}
        onResolved={() => bumpData()}
      />
      <OutdatedNotice hidden={Boolean(reader || player)} onUpdate={() => void app.checkForUpdatesNow(true)} />
      <LibraryOwnerDialog hidden={Boolean(reader || player)} />
      <RecoveredNotice />
      <M3Snackbar open={exitPrompt} message="Pulsa atrás de nuevo para salir" duration={BACK_EXIT_WINDOW_MS} onClose={hideExitPrompt} />
      <Toasts />
    </div>
  );
}

/** Android ended the process of the page and the app opened it again: says so, and offers to go on with what was cut. */
function RecoveredNotice() {
  const { appInfo, reader, player, resumeProgress, openSyncSettings } = useApp();
  const { syncing, prefs } = useSyncState();
  const [left] = useState(leftHalfway);
  const [notice, setNotice] = useState<(RecoveryNotice & { latest?: ProgressEntry }) | null>(null);

  const media = (reader ?? player)?.media.id;
  useEffect(() => noteDoing({ media: getPreferences().incognitoMode ? undefined : media, sync: syncing }), [media, syncing]);

  const recovered = Boolean(appInfo?.pageRecovered);
  useEffect(() => {
    if (!recovered) return;
    let alive = true;
    void (left.media ? rawApi().getProgressForMedia(left.media) : Promise.resolve([]))
      .catch((): ProgressEntry[] => [])
      .then((rows) => {
        const latest = rows.reduce<ProgressEntry | undefined>((a, b) => (a && a.updatedAt >= b.updatedAt ? a : b), undefined);
        if (alive) setNotice({ ...recoveryNotice(left, latest, prefs.auto), latest });
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recovered]);

  const goOn = () => {
    if (notice?.action?.does === 'resume' && notice.latest) void resumeProgress(notice.latest);
    else if (notice?.action?.does === 'sync') {
      openSyncSettings();
      void runFullSync();
    }
  };
  return (
    <M3Snackbar
      open={notice !== null && !media}
      message={notice?.message}
      action={notice?.action && { label: notice.action.label, onClick: goOn }}
      onClose={() => setNotice(null)}
    />
  );
}

/** The sync server asks for a newer app. Said once per run, never over a chapter, nor when Ajustes → Sincronización is already saying it. */
function OutdatedNotice({ hidden, onUpdate }: { hidden: boolean; onUpdate: () => void }) {
  const { outdated, toldOutdated } = useSyncState();
  return (
    <M3Snackbar
      open={outdated && !toldOutdated && !hidden}
      message="Actualiza Kaniyomi para seguir sincronizando"
      duration={12_000}
      action={{ label: 'Actualizar', onClick: onUpdate }}
      onClose={setToldOutdated}
    />
  );
}

export default function App() {
  return (
    <AppProvider>
      <Shell />
    </AppProvider>
  );
}
