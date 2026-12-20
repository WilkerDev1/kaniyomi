/**
 * Search for one title in the other sources (Aniyomi / Mihon `MigrateSearchScreen`).
 *
 * Opened straight from the title, the library or Explorar → Migrar. Searches the sources of the
 * languages in use (Explorar → Filtrar idiomas) — not every language of every multi-language
 * source — or only the pinned ones, and puts the best match on top.
 */
import { useEffect, useMemo, useState } from 'react';
import { Eye, Pin, RefreshCw, Sparkles } from 'lucide-react';
import type { ExtensionMeta, MediaItem } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { cn } from '@/lib/cn';
import { useBackHandler, BACK_PRIORITY } from '@/lib/backHandler';
import { usePreference } from '@/lib/preferences';
import {
  MIN_MATCH,
  SAME_TITLE,
  lastReadNumber,
  migrationPrefsStore,
  migrationPreviewStore,
  previewFromMigration,
  titleSimilarity,
  useMigrationStore,
  type MigrationOutcome,
  type MigrationSubject,
} from '@/lib/migration';
import { Cover } from '@/components/Cover';
import { Spinner } from '@/components/ui';
import { HealthPill, ListNote, M3Button, M3Chip, M3SearchBar, enabledLangsStore, isEnabled, langKey, langName, pinnedStore, useStore } from '../ExtensionsView';
import { PausedResult, useMultiSearch } from '../MigrateView';
import { MigrateDialog } from './MigrateDialog';
import { SubjectHeader, percent, useSourceLabel } from './common';

interface Scored {
  item: MediaItem;
  score: number;
}

export function MigrationSearchScreen({
  subject,
  initialQuery,
  onClose,
  onPick,
  onMigrated,
}: {
  subject: MigrationSubject;
  initialQuery?: string;
  onClose: () => void;
  /** Pick mode (manual override from mass migration): tapping a result calls this instead of opening the migrate dialog. */
  onPick?: (item: MediaItem, source: ExtensionMeta) => void;
  /** After «Migrar» / «Copiar» worked. */
  onMigrated?: (outcome: MigrationOutcome) => void;
}) {
  const { extensions, extensionHealth } = useApp();
  const hideNsfw = usePreference('hideNsfwSources');
  const pinned = useStore(pinnedStore);
  const enabledLangs = useStore(enabledLangsStore);
  const prefs = useMigrationStore(migrationPrefsStore);
  const preview = useMigrationStore(migrationPreviewStore);
  const label = useSourceLabel();
  const from = label(subject.sourceId);

  const start = (initialQuery ?? subject.title).trim();
  const [query, setQuery] = useState(start);
  const [submitted, setSubmitted] = useState(start);
  const [pending, setPending] = useState<{ item: MediaItem; source: ExtensionMeta } | null>(null);
  const [lastRead, setLastRead] = useState(-1);
  useEffect(() => {
    let live = true;
    void lastReadNumber(subject.mediaId).then((n) => live && setLastRead(n));
    return () => {
      live = false;
    };
  }, [subject.mediaId]);

  useBackHandler(!preview && !pending, BACK_PRIORITY.DETAIL + 7, () => {
    onClose();
    return true;
  });

  /** Sources of this type in the languages in use (or pinned), plus the current one. */
  const eligible = useMemo(
    () =>
      extensions.filter(
        (e) =>
          isEnabled(e) &&
          e.type === subject.type &&
          !(hideNsfw && e.nsfw && e.id !== subject.sourceId) &&
          (e.id === subject.sourceId || pinned.includes(e.id) || enabledLangs.includes(langKey(e.lang))),
      ),
    [extensions, subject.type, subject.sourceId, hideNsfw, pinned, enabledLangs],
  );
  const pinnedHere = eligible.some((e) => pinned.includes(e.id));
  const scope = prefs.scope === 'pinned' && pinnedHere ? 'pinned' : 'all';
  const sources = useMemo(
    () => (scope === 'pinned' ? eligible.filter((e) => pinned.includes(e.id) || e.id === subject.sourceId) : eligible),
    [eligible, scope, pinned, subject.sourceId],
  );
  const { results, retry } = useMultiSearch(sources, submitted);

  const rows = useMemo(() => {
    const scored = sources.map((source) => {
      const result = results[source.id];
      const items: Scored[] = (result?.items ?? [])
        .filter((item) => item.id !== subject.mediaId)
        .map((item) => ({ item, score: titleSimilarity(subject.title, item.title) }))
        .sort((a, b) => b.score - a.score)
        .slice(0, 12);
      const status = items.length ? 0 : !result || result.status === 'loading' ? 1 : result.status === 'done' ? 3 : 2;
      return { source, result, items, best: items[0]?.score ?? -1, status };
    });
    return scored.sort(
      (a, b) =>
        a.status - b.status ||
        b.best - a.best ||
        Number(pinned.includes(b.source.id)) - Number(pinned.includes(a.source.id)) ||
        a.source.name.localeCompare(b.source.name, 'es'),
    );
  }, [sources, results, subject.mediaId, subject.title, pinned]);

  const best = useMemo(() => {
    let top: { source: ExtensionMeta; item: MediaItem; score: number } | null = null;
    for (const r of rows) {
      const first = r.items[0];
      if (first && first.score >= MIN_MATCH && (!top || first.score > top.score)) top = { source: r.source, ...first };
    }
    return top;
  }, [rows]);

  const answered = sources.filter((s) => results[s.id] && results[s.id].status !== 'loading').length;
  const visible = prefs.onlyHits ? rows.filter((r) => r.items.length > 0 || r.status === 1) : rows;
  const setPrefs = (patch: Partial<typeof prefs>) => migrationPrefsStore.set({ ...migrationPrefsStore.get(), ...patch });

  const choose = (item: MediaItem, source: ExtensionMeta) => (onPick ? onPick(item, source) : setPending({ item, source }));
  const show = (item: MediaItem) => previewFromMigration({ sourceId: item.sourceId, url: item.url, seed: item });

  return (
    <div data-no-tab-swipe className="absolute inset-0 z-[7] flex flex-col bg-(--md-surface)">
      <M3SearchBar value={query} onChange={setQuery} onSubmit={(q) => q && setSubmitted(q)} onBack={onClose} autoFocus={false} placeholder="Buscar en tus fuentes…" />
      <div className="h-[3px] shrink-0 bg-(--md-outline-variant)/50">
        {submitted && answered < sources.length && <div className="h-full bg-(--md-primary) transition-[width] duration-300" style={{ width: `${(answered / Math.max(1, sources.length)) * 100}%` }} />}
      </div>
      <div className="k-noscroll flex shrink-0 gap-2 overflow-x-auto px-4 py-3">
        {pinnedHere && (
          <M3Chip selected={scope === 'pinned'} onClick={() => setPrefs({ scope: 'pinned' })}>
            <Pin size={14} /> Ancladas
          </M3Chip>
        )}
        <M3Chip selected={scope === 'all'} onClick={() => setPrefs({ scope: 'all' })}>
          Todas ({eligible.length})
        </M3Chip>
        <M3Chip selected={prefs.onlyHits} onClick={() => setPrefs({ onlyHits: !prefs.onlyHits })}>
          Con resultados
        </M3Chip>
      </div>

      <div className="k-scroll min-h-0 flex-1 overflow-y-auto border-t border-(--md-outline-variant) pb-10">
        <SubjectHeader subject={subject} sourceName={from.missing ? `${from.name} (no instalada)` : from.name}>
          {lastRead >= 0 && (
            <span className="text-[12.5px] text-(--md-on-surface-variant)">
              {subject.type === 'anime' ? 'Visto' : 'Leído'} hasta el {lastRead}
            </span>
          )}
        </SubjectHeader>

        {best && !onPick && (
          <section aria-label="Mejor coincidencia" className="mx-4 mb-2 rounded-2xl bg-(--md-primary)/10 p-3">
            <h3 className="flex items-center gap-1.5 pb-2 text-[13px] font-medium text-(--md-primary)">
              <Sparkles size={15} /> Mejor coincidencia
            </h3>
            <div className="flex items-center gap-3">
              <button type="button" aria-label={`Ver ${best.item.title}`} onClick={() => show(best.item)} className="relative h-[84px] w-14 shrink-0 overflow-hidden rounded-md">
                <Cover url={best.item.thumbnailUrl} headers={best.item.headers} sourceId={best.item.sourceId} title={best.item.title} className="absolute inset-0 h-full w-full" />
              </button>
              <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="line-clamp-2 text-[15px] leading-snug text-(--md-on-surface)">{best.item.title}</span>
                <span className="truncate text-[12.5px] text-(--md-on-surface-variant)">
                  {best.source.name} · {langName(best.source.lang)}
                </span>
                <span className="text-[12px] font-medium text-(--md-primary)">{best.score >= SAME_TITLE ? 'Mismo título' : `Coincidencia ${percent(best.score)}`}</span>
              </div>
              <M3Button variant="filled" label={`Migrar a ${best.item.title} en ${best.source.name}`} onClick={() => choose(best.item, best.source)}>
                {onPick ? 'Elegir' : 'Migrar'}
              </M3Button>
            </div>
          </section>
        )}

        {sources.length === 0 ? (
          <ListNote>
            No tienes fuentes de {subject.type} activas en tus idiomas. Instala una desde Explorar → Extensiones o añade idiomas en Explorar → Filtrar idiomas.
          </ListNote>
        ) : (
          visible.map(({ source, result, items }) => {
            const current = source.id === subject.sourceId;
            return (
              <section key={source.id} aria-label={source.name} className="py-1">
                <div className="flex min-h-12 items-center gap-2 px-4">
                  <h3 className="truncate text-[15px] font-medium tracking-normal text-(--md-on-surface)">{source.name}</h3>
                  <span className="shrink-0 text-[12.5px] text-(--md-on-surface-variant)">{langName(source.lang)}</span>
                  {current && <span className="shrink-0 rounded bg-(--md-secondary)/20 px-1.5 text-[11px] font-medium text-(--md-on-surface)">Actual</span>}
                  {pinned.includes(source.id) && <Pin size={13} className="shrink-0 text-(--md-on-surface-variant)" aria-label="Anclada" />}
                  <HealthPill health={extensionHealth[source.id]} />
                </div>
                {!result || result.status === 'loading' ? (
                  <div className="px-4 py-3">
                    <Spinner size={20} />
                  </div>
                ) : result.status === 'paused' ? (
                  <PausedResult source={source} retry={retry} />
                ) : result.status === 'error' ? (
                  <div className="flex items-center gap-2 px-4 pb-2 text-[13px] text-(--md-on-surface-variant)">
                    <span className="line-clamp-2 min-w-0 flex-1 break-words">{result.error}</span>
                    <M3Button icon={RefreshCw} label={`Reintentar en ${source.name}`} onClick={() => void retry(source.id)}>
                      Reintentar
                    </M3Button>
                  </div>
                ) : items.length === 0 ? (
                  <p className="px-4 pb-2 text-[13px] text-(--md-on-surface-variant)">Sin resultados</p>
                ) : (
                  <ul className="k-noscroll flex gap-3 overflow-x-auto px-4 pb-3">
                    {items.map(({ item, score }) => (
                      <li key={item.id} className="flex w-[116px] shrink-0 flex-col gap-1.5">
                        <div className="relative aspect-[2/3] w-full overflow-hidden rounded-lg">
                          <button
                            type="button"
                            aria-label={`${onPick ? 'Elegir' : 'Migrar a'} ${item.title}`}
                            onClick={() => choose(item, source)}
                            className="absolute inset-0 focus-visible:-outline-offset-2"
                          >
                            <Cover url={item.thumbnailUrl} headers={item.headers} sourceId={item.sourceId} title={item.title} className="absolute inset-0 h-full w-full" />
                          </button>
                          <button
                            type="button"
                            aria-label={`Ver ${item.title}`}
                            onClick={() => show(item)}
                            className="absolute right-1 bottom-1 flex size-8 items-center justify-center rounded-full bg-black/60 text-white"
                          >
                            <Eye size={15} />
                          </button>
                          {score >= MIN_MATCH && (
                            <span
                              className={cn(
                                'pointer-events-none absolute top-1 left-1 rounded px-1.5 py-0.5 text-[10.5px] font-medium',
                                score >= SAME_TITLE ? 'bg-(--md-primary) text-(--md-on-primary)' : 'bg-black/65 text-white',
                              )}
                            >
                              {score >= SAME_TITLE ? 'Mismo título' : percent(score)}
                            </span>
                          )}
                        </div>
                        <button type="button" onClick={() => choose(item, source)} className="line-clamp-2 min-h-[34px] text-left text-[12.5px] leading-snug text-(--md-on-surface)">
                          {item.title}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            );
          })
        )}
        {prefs.onlyHits && answered === sources.length && sources.length > 0 && visible.length === 0 && (
          <ListNote>
            Ninguna fuente tiene «{submitted}». Prueba con otro nombre (en inglés, japonés o romaji) o con menos palabras.
          </ListNote>
        )}
        {sources.length > 0 && (
          <p className="px-4 pt-4 text-[12.5px] leading-relaxed text-(--md-on-surface-variant)">
            Se buscan tus fuentes de {subject.type} en los idiomas activos ({enabledLangs.map((l) => langName(l)).join(', ')}). Toca un resultado para elegir qué datos llevar; el ojo abre la ficha.
          </p>
        )}
      </div>

      {pending && (
        <MigrateDialog
          key={pending.item.id}
          hidden={Boolean(preview)}
          subject={subject}
          item={pending.item}
          source={pending.source}
          onClose={() => setPending(null)}
          onDone={(outcome) => {
            setPending(null);
            onMigrated?.(outcome);
          }}
        />
      )}
    </div>
  );
}
