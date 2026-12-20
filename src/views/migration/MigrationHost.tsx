/**
 * Shows the migration screens over whatever is open (library, Explorar or a title's detail).
 *
 * Opened with `startMigration` (src/lib/migration.ts). «Ver» on a result shows its detail screen;
 * meanwhile these screens stay mounted but hidden, and come back as they were when it is closed.
 */
import { useEffect, useRef } from 'react';
import { useApp, type DetailTarget } from '@/context/AppContext';
import { cn } from '@/lib/cn';
import { closeMigration, migrationPreviewStore, migrationRequestStore, useMigrationStore, type MigrationOutcome } from '@/lib/migration';
import { MigrationSearchScreen } from './SearchScreen';
import { BatchMigrationScreen } from './BatchScreen';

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

  if (!request) return null;

  const migrated = (outcome: MigrationOutcome) => {
    closeMigration();
    // Like Mihon: the new title opens, replacing the old one if its screen was open.
    if (detailRef.current) closeDetail();
    openDetail({ sourceId: outcome.target.sourceId, url: outcome.target.url, seed: outcome.target });
  };

  return (
    <section aria-label="Migrar" className={cn('absolute inset-0 z-20 bg-(--md-surface) text-(--md-on-surface)', preview && 'hidden')}>
      {request.kind === 'single' ? (
        <MigrationSearchScreen key={request.nonce} subject={request.subject} initialQuery={request.query} onClose={closeMigration} onMigrated={migrated} />
      ) : (
        <BatchMigrationScreen key={request.nonce} subjects={request.subjects} onClose={closeMigration} active={!preview} />
      )}
    </section>
  );
}
