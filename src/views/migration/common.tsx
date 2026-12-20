/**
 * Pieces shared by the migration screens (Explorar → Migrar, the search for one title and mass
 * migration).
 */
import { useCallback, useEffect, useState } from 'react';
import type { ExtensionMeta, MediaType } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { useBackupSourceNames, type MigrationSubject } from '@/lib/migration';
import { Cover } from '@/components/Cover';
import { knownSourceName, langName, loadRepoEntries } from '../ExtensionsView';

export interface SourceLabel {
  name: string;
  /** Language label, when known. */
  lang?: string;
  ext?: ExtensionMeta;
  /** No enabled extension here answers for it. */
  missing: boolean;
}

/**
 * Names a source id the way people know it: the installed extension, else the name a restored
 * backup gave it, else the extension catalog (pass `useCatalogNames`), else «Fuente desconocida» — never a bare
 * `backup:1203917935…`.
 */
export function useSourceLabel(catalogVersion = 0): (sourceId: string) => SourceLabel {
  const { extensions } = useApp();
  const backupNames = useBackupSourceNames();
  return useCallback(
    (sourceId: string) => {
      const ext = extensions.find((e) => e.id === sourceId);
      if (ext && ext.enabled !== false) return { name: ext.name, lang: langName(ext.lang), ext, missing: false };
      const name = ext?.name ?? backupNames[sourceId] ?? knownSourceName(sourceId) ?? readableId(sourceId);
      return { name, lang: ext ? langName(ext.lang) : undefined, ext, missing: true };
    },
    // `catalogVersion`: the catalogs `knownSourceName` reads have just loaded.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [extensions, backupNames, catalogVersion],
  );
}

/** Loads the extension catalogs once, so `knownSourceName` can name sources from other devices. */
export function useCatalogNames(type: MediaType, needed: boolean): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    if (!needed) return;
    let live = true;
    loadRepoEntries(type)
      .then(() => live && setVersion((v) => v + 1))
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [type, needed]);
  return version;
}

/** «backup:123» → «Fuente desconocida (123…)»; other ids → the id without its prefix. */
function readableId(sourceId: string): string {
  const backup = /^backup:(-?\d+)$/.exec(sourceId);
  if (backup) return `Fuente desconocida (${backup[1].slice(0, 6)}…)`;
  return sourceId.replace(/^(apk|suwayomi|aniyomi|kaniyomi):/, '');
}

/** Cover, title and «Ahora en …» of the title being migrated. */
export function SubjectHeader({ subject, sourceName, children }: { subject: MigrationSubject; sourceName: string; children?: React.ReactNode }) {
  return (
    <div className="flex items-center gap-4 px-4 py-3">
      <Cover url={subject.thumbnailUrl} headers={subject.headers} sourceId={subject.sourceId} title={subject.title} className="relative h-[72px] w-12 shrink-0 rounded" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="line-clamp-2 text-[15.5px] leading-snug text-(--md-on-surface)">{subject.title}</span>
        <span className="truncate text-[12.5px] text-(--md-on-surface-variant)">Ahora en {sourceName}</span>
        {children}
      </div>
    </div>
  );
}

/** «capítulos» / «episodios». */
export const itemsNoun = (type: MediaType, n = 2) => (type === 'anime' ? (n === 1 ? 'episodio' : 'episodios') : n === 1 ? 'capítulo' : 'capítulos');

/** Percent of title similarity, for badges. */
export const percent = (score: number) => `${Math.round(score * 100)} %`;
