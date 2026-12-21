/**
 * Shows the migration screens over whatever is open (library, Explorar or a title's detail).
 *
 * Opened with `startMigration` (src/lib/migration.ts). «Ver» on a result shows its detail screen;
 * meanwhile these screens stay mounted but hidden, and come back as they were when it is closed.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useApp, type DetailTarget } from '@/context/AppContext';
import { handleSystemBack } from '@/lib/backHandler';
import { cn } from '@/lib/cn';
import { isTypingTarget } from '@/lib/hooks';
import { closeMigration, migrationPreviewStore, migrationRequestStore, useMigrationStore, type MigrationOutcome, type MigrationRequest } from '@/lib/migration';
import { MigrationSearchScreen } from './SearchScreen';
import { BatchMigrationScreen } from './BatchScreen';
import { useReducedMotion } from './common';

/** How long the overlay takes to fade out once closed (the CSS transition below). */
const EXIT_MS = 180;

const keyOf = (t: { sourceId: string; url: string }) => `${t.sourceId}::${t.url}`;

export function MigrationHost() {
  const request = useMigrationStore(migrationRequestStore);
  const preview = useMigrationStore(migrationPreviewStore);
  const { detail, openDetail, closeDetail } = useApp();

  /** The detail screen that was open when the preview started; it comes back after it. */
  const underneath = useRef<DetailTarget | null>(null);
  const previewKey = useRef<string | null>(null);
  const detailRef = useRef(detail);
  detailRef.current = detail;

  useEffect(() => {
    if (!preview) {
      previewKey.current = null;
      return;
    }
    underneath.current = detailRef.current;
    previewKey.current = keyOf(preview);
    openDetail({ sourceId: preview.sourceId, url: preview.url, seed: preview.seed });
  }, [preview, openDetail]);

  /** What had the focus when the preview hid these screens; it goes back there. */
  const focused = useRef<HTMLElement | null>(null);
  const previewing = preview !== null;
  // Before painting: hidden, the browser takes the focus away.
  useLayoutEffect(() => {
    if (!previewing) return;
    focused.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    return () => {
      const back = focused.current;
      focused.current = null;
      // Once it is painted again, and only if nothing else took it (a manual search that opens).
      window.requestAnimationFrame(() => {
        if (document.activeElement === document.body) back?.focus({ preventScroll: true });
      });
    };
  }, [previewing]);

  useEffect(() => {
    const shown = previewKey.current;
    if (!shown) return;
    if (detail && keyOf(detail) === shown) return;
    // The preview was closed (or replaced): back to the migration screens.
    previewKey.current = null;
    migrationPreviewStore.set(null);
    if (!detail && underneath.current) openDetail(underneath.current);
    underneath.current = null;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail]);

  // Closing the migration while a preview is open leaves that detail screen as it is.
  useEffect(() => {
    if (!request) underneath.current = null;
  }, [request]);

  // Escape is Back here: it closes the topmost thing only (a menu, «Fuentes y prioridad», the settings). On `document`,
  // before the shortcut of `TopBar`, which would close the detail screen underneath. Dialogs take it before.
  useEffect(() => {
    if (!request || previewing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing || isTypingTarget(e.target) || document.querySelector('dialog[open]')) return;
      e.preventDefault();
      e.stopPropagation();
      handleSystemBack();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [request, previewing]);

  /*
   * Enter: slides in from the right. Exit: the last request stays on screen, inert, while it
   * fades out, so closing (or the new title opening under it) does not cut abruptly.
   */
  const reduced = useReducedMotion();
  const [displayed, setDisplayed] = useState<MigrationRequest | null>(request);
  const [entered, setEntered] = useState(false);
  if (request && request !== displayed) setDisplayed(request);
  const leaving = !request && displayed !== null;
  useEffect(() => {
    if (!leaving) return;
    const t = window.setTimeout(() => {
      setDisplayed(null);
      setEntered(false);
    }, reduced ? 0 : EXIT_MS);
    return () => window.clearTimeout(t);
  }, [leaving, reduced]);

  const migrated = (outcome: MigrationOutcome) => {
    closeMigration();
    // Like Mihon: the new title opens, replacing the old one if its screen was open.
    if (detailRef.current) closeDetail();
    openDetail({ sourceId: outcome.target.sourceId, url: outcome.target.url, seed: outcome.target });
  };

  // The section itself stays: Android's accessibility tree can be left empty when a layer that had it all is removed.
  return (
    <section
      aria-label="Migrar"
      inert={!displayed || leaving}
      onAnimationEnd={(e) => e.target === e.currentTarget && setEntered(true)}
      className={cn(
        'absolute inset-0 z-20 text-(--md-on-surface)',
        displayed ? 'bg-(--md-surface) transition-[opacity,translate] duration-[180ms] ease-m3-standard' : 'invisible',
        displayed && !entered && 'animate-slide-in-right',
        leaving && 'pointer-events-none translate-x-6 opacity-0',
        preview && 'hidden',
      )}
    >
      {!displayed ? null : displayed.kind === 'single' ? (
        <MigrationSearchScreen key={displayed.nonce} subject={displayed.subject} initialQuery={displayed.query} onClose={closeMigration} onMigrated={migrated} />
      ) : (
        <BatchMigrationScreen key={displayed.nonce} subjects={displayed.subjects} onClose={closeMigration} active={!preview && !leaving} />
      )}
    </section>
  );
}
