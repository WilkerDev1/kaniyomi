/**
 * «Ajustes de migración» opened with the gear of the migration screens: the same rows as Ajustes →
 * Explorar → Migración, over the screen that opened it, so nothing in progress there is lost.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '@/context/AppContext';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { usePreferences } from '@/lib/preferences';
import { AppBar } from '../settings/kit';
import { migrationScreen } from '../settings/migration';
import { Entries, type SettingsCtx } from '../settings/model';
import { useAppear } from './common';

export function MigrationSettingsPanel({ onClose }: { onClose: () => void }) {
  const app = useApp();
  const [prefs, set] = usePreferences();
  const [scrolled, setScrolled] = useState(false);
  const appear = useAppear(0, 'animate-slide-in-right');
  const ref = useRef<HTMLDivElement>(null);

  // Focus goes to «Atrás» and, on closing, back to the gear that opened it.
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    ref.current?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
    return () => previous?.focus({ preventScroll: true });
  }, []);

  useBackHandler(true, BACK_PRIORITY.DETAIL + 9, () => {
    onClose();
    return true;
  });

  const ctx = useMemo<SettingsCtx>(
    () => ({
      prefs,
      set,
      settings: app.settings,
      save: (patch) => app.updateSettings(patch),
      app,
      categories: [],
      // Every row of this screen is local; there is nothing to open from here.
      open: () => undefined,
    }),
    [prefs, set, app],
  );

  return (
    <div
      ref={ref}
      role="dialog"
      aria-modal="true"
      aria-label="Ajustes de migración"
      data-no-tab-swipe
      className={`absolute inset-0 z-20 flex flex-col bg-(--md-surface) text-(--md-on-surface) ${appear.className}`}
      onAnimationEnd={appear.onAnimationEnd}
    >
      <AppBar title="Ajustes de migración" onBack={onClose} scrolled={scrolled} />
      <div className="k-scroll m3-safe-bottom min-h-0 flex-1 overflow-y-auto overscroll-contain" onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)}>
        <div className="mx-auto w-full max-w-[840px] pb-10">
          <Entries entries={migrationScreen.build(ctx)} />
        </div>
      </div>
    </div>
  );
}
