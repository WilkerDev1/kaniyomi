import { useEffect, useState } from 'react';
import { Link2, Link2Off, RefreshCw, Search, Settings2, UploadCloud } from 'lucide-react';
import type { MediaItem } from '@shared/types';
import type { TrackerBinding, TrackerListStatus, TrackerProviderId, TrackerSearchResult } from '../../packages/trackers';
import { useApp } from '@/context/AppContext';
import {
  PROVIDER_LABEL,
  STATUS_ORDER,
  bindTracker,
  refreshBinding,
  searchTracker,
  statusLabel,
  syncMediaProgress,
  trackerErrorMessage,
  unbindTracker,
  updateBindingEntry,
  useTrackers,
} from '@/lib/trackerStore';
import { cn } from '@/lib/cn';
import { formatNumber } from '@/lib/format';
import { Button, IconButton, Modal, Pill, Segmented, SelectInput, Spinner, TextInput } from './ui';

const PROVIDERS: TrackerProviderId[] = ['anilist', 'mal'];
const PROVIDER_COLOR: Record<TrackerProviderId, string> = { anilist: '#3db4f2', mal: '#2e51a2' };

function ProviderMark({ provider, size = 22 }: { provider: TrackerProviderId; size?: number }) {
  return (
    <span
      className="inline-flex shrink-0 items-center justify-center rounded-md font-display font-bold text-white"
      style={{ width: size, height: size, background: PROVIDER_COLOR[provider], fontSize: size * 0.42 }}
    >
      {provider === 'anilist' ? 'AL' : 'MAL'}
    </span>
  );
}

/**
 * Compact "Seguimiento (AniList / MAL)" bar for the detail view.
 * `mediaId` must be the same id used for progress (`${sourceId}::${url}`).
 */
export function TrackerBar({ media, maxCompleted }: { media: MediaItem; maxCompleted: number }) {
  const { toast, navigate } = useApp();
  const trackers = useTrackers();
  const bindings = trackers.bindings[media.id] ?? [];
  const [searchFor, setSearchFor] = useState<TrackerProviderId | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const anyLogged = PROVIDERS.some((p) => trackers.credentials[p]);

  const run = async (key: string, fn: () => Promise<unknown>, ok?: string) => {
    setBusy(key);
    try {
      await fn();
      if (ok) toast(ok, 'success');
    } catch (e) {
      toast(trackerErrorMessage(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  const syncNow = () =>
    run('sync', async () => {
      const results = await syncMediaProgress(media.id, maxCompleted, true);
      if (!results.length) {
        toast(anyLogged ? 'Nada que sincronizar.' : 'Conecta AniList o MAL en Ajustes para sincronizar.', 'info');
        return;
      }
      for (const r of results) {
        const name = PROVIDER_LABEL[r.binding.provider];
        if (r.outcome === 'updated') toast(`${name}: progreso ${r.item?.progress ?? maxCompleted}`, 'success');
        else if (r.outcome === 'skipped') toast(`${name}: ya estaba al día (${r.previousProgress ?? '—'})`, 'info');
        else toast(trackerErrorMessage(r.error ?? r.reason, r.binding.provider), 'error');
      }
    });

  return (
    <div className="flex flex-col gap-2.5 rounded-2xl border border-line bg-panel/70 p-3.5 backdrop-blur">
      <div className="flex flex-wrap items-center gap-2">
        <Link2 size={15} className="text-crab" />
        <span className="font-display text-[14px] font-semibold text-bone">Seguimiento (AniList / MAL)</span>
        {!anyLogged && (
          <button onClick={() => navigate('settings')} className="flex items-center gap-1 text-[11.5px] text-faint hover:text-glow">
            <Settings2 size={12} /> conecta tus cuentas en Ajustes para sincronizar
          </button>
        )}
        <div className="flex-1" />
        {bindings.length > 0 && maxCompleted > 0 && (
          <Button size="xs" icon={UploadCloud} loading={busy === 'sync'} onClick={syncNow}>
            Sincronizar {media.type === 'manga' ? 'cap.' : 'ep.'} {formatNumber(maxCompleted)}
          </Button>
        )}
      </div>
      <div className="grid gap-2 md:grid-cols-2">
        {PROVIDERS.map((p) => {
          const b = bindings.find((x) => x.provider === p);
          return b ? (
            <BoundRow
              key={p}
              binding={b}
              type={media.type}
              logged={Boolean(trackers.credentials[p])}
              busy={busy}
              onStatus={(status) => run(`${p}:status`, () => updateBindingEntry(media.id, p, { status }), `${PROVIDER_LABEL[p]}: ${statusLabel(status, media.type)}`)}
              onScore={(score) => run(`${p}:score`, () => updateBindingEntry(media.id, p, { score }), `${PROVIDER_LABEL[p]}: nota ${score || '—'}`)}
              onRefresh={() => run(`${p}:refresh`, () => refreshBinding(media.id, p))}
              onUnbind={() => {
                unbindTracker(media.id, p);
                toast(`Desvinculado de ${PROVIDER_LABEL[p]}`);
              }}
              onRebind={() => setSearchFor(p)}
            />
          ) : (
            <button
              key={p}
              onClick={() => setSearchFor(p)}
              className="flex items-center gap-2.5 rounded-xl border border-dashed border-line px-3 py-2.5 text-left text-[13px] text-muted transition-colors hover:border-crab/40 hover:text-bone"
            >
              <ProviderMark provider={p} />
              <span className="flex-1">Vincular con {PROVIDER_LABEL[p]}</span>
              <Search size={14} className="text-faint" />
            </button>
          );
        })}
      </div>
      <TrackerSearchModal
        open={searchFor !== null}
        initialProvider={searchFor ?? 'anilist'}
        media={media}
        onClose={() => setSearchFor(null)}
        onBound={(r) => {
          setSearchFor(null);
          toast(`Vinculado a ${PROVIDER_LABEL[r.provider]}: ${r.title}`, 'success');
        }}
      />
    </div>
  );
}

function BoundRow({
  binding,
  type,
  logged,
  busy,
  onStatus,
  onScore,
  onRefresh,
  onUnbind,
  onRebind,
}: {
  binding: TrackerBinding;
  type: MediaItem['type'];
  logged: boolean;
  busy: string | null;
  onStatus: (s: TrackerListStatus) => void;
  onScore: (s: number) => void;
  onRefresh: () => void;
  onUnbind: () => void;
  onRebind: () => void;
}) {
  const p = binding.provider;
  const progress = binding.lastProgress ?? 0;
  return (
    <div className="flex flex-col gap-2 rounded-xl border border-line bg-canvas/60 px-3 py-2.5">
      <div className="flex items-center gap-2">
        <ProviderMark provider={p} />
        <button onClick={onRebind} title="Cambiar vínculo" className="min-w-0 flex-1 truncate text-left text-[13px] font-medium text-bone hover:text-glow">
          {binding.title || `#${binding.remoteId}`}
        </button>
        <Pill mono tone={binding.status === 'COMPLETED' ? 'jade' : 'neutral'}>
          {progress} de {binding.totalCount ?? '?'}
        </Pill>
        {logged && <IconButton icon={RefreshCw} label="Actualizar desde el servicio" size={13} className={cn('size-7', busy === `${p}:refresh` && 'animate-spin')} onClick={onRefresh} />}
        <IconButton icon={Link2Off} label="Desvincular" size={13} className="size-7" onClick={onUnbind} />
      </div>
      <div className="flex items-center gap-2">
        <SelectInput
          value={binding.status ?? ''}
          onChange={(e) => e.target.value && onStatus(e.target.value as TrackerListStatus)}
          disabled={busy === `${p}:status`}
          className="h-8 flex-1 text-[12.5px]"
        >
          {!binding.status && <option value="">Estado…</option>}
          {STATUS_ORDER.map((s) => (
            <option key={s} value={s}>
              {statusLabel(s, type)}
            </option>
          ))}
        </SelectInput>
        <SelectInput
          value={String(Math.round(binding.score ?? 0))}
          onChange={(e) => onScore(Number(e.target.value))}
          disabled={busy === `${p}:score`}
          className="h-8 w-[104px] text-[12.5px]"
        >
          <option value="0">Sin nota</option>
          {Array.from({ length: 10 }).map((_, i) => (
            <option key={i + 1} value={String(i + 1)}>
              ★ {i + 1}/10
            </option>
          ))}
        </SelectInput>
      </div>
      {!logged && <span className="text-[11px] text-faint">Solo local · conecta {PROVIDER_LABEL[p]} en Ajustes para enviar cambios.</span>}
    </div>
  );
}

function TrackerSearchModal({
  open,
  initialProvider,
  media,
  onClose,
  onBound,
}: {
  open: boolean;
  initialProvider: TrackerProviderId;
  media: MediaItem;
  onClose: () => void;
  onBound: (r: TrackerSearchResult) => void;
}) {
  const [provider, setProvider] = useState<TrackerProviderId>(initialProvider);
  const [query, setQuery] = useState(media.title);
  const [results, setResults] = useState<TrackerSearchResult[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [binding, setBinding] = useState<number | null>(null);

  const search = async (prov = provider, q = query) => {
    setLoading(true);
    setError(null);
    try {
      setResults(await searchTracker(prov, q, media.type));
    } catch (e) {
      setResults(null);
      setError(trackerErrorMessage(e, prov));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) return;
    setProvider(initialProvider);
    setQuery(media.title);
    void search(initialProvider, media.title);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialProvider]);

  const pick = async (r: TrackerSearchResult) => {
    setBinding(r.remoteId);
    try {
      await bindTracker(media.id, r);
      onBound(r);
    } catch (e) {
      setError(trackerErrorMessage(e, r.provider));
    } finally {
      setBinding(null);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="Vincular seguimiento" subtitle={media.title} width="max-w-2xl">
      <div className="flex flex-col gap-4">
        <div className="flex flex-wrap items-center gap-2">
          <Segmented<TrackerProviderId>
            value={provider}
            onChange={(p) => {
              setProvider(p);
              void search(p);
            }}
            options={PROVIDERS.map((p) => ({ value: p, label: PROVIDER_LABEL[p] }))}
          />
          <form
            className="flex flex-1 gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void search();
            }}
          >
            <TextInput icon={Search} value={query} onChange={(e) => setQuery(e.target.value)} className="flex-1" placeholder="Buscar título…" />
            <Button type="submit" loading={loading}>
              Buscar
            </Button>
          </form>
        </div>
        {provider === 'anilist' && <span className="-mt-2 text-[11.5px] text-faint">La búsqueda de AniList funciona sin iniciar sesión.</span>}

        {error && <p className="rounded-lg border border-danger/25 bg-danger/[0.06] px-3 py-2.5 text-[13px] text-danger">{error}</p>}

        {loading && !results ? (
          <div className="flex justify-center py-10">
            <Spinner size={24} />
          </div>
        ) : results && results.length === 0 ? (
          <p className="py-8 text-center text-sm text-muted">Sin resultados para «{query}».</p>
        ) : results ? (
          <ul className="flex flex-col gap-1.5">
            {results.map((r) => (
              <li key={`${r.provider}-${r.remoteId}`}>
                <button
                  onClick={() => pick(r)}
                  disabled={binding !== null}
                  className="group flex w-full items-center gap-3 rounded-xl border border-transparent bg-canvas/50 p-2 text-left transition-colors hover:border-crab/40 hover:bg-card disabled:opacity-60"
                >
                  {r.coverUrl ? (
                    <img src={r.coverUrl} alt="" loading="lazy" className="aspect-[2/3] w-11 shrink-0 rounded-md object-cover" />
                  ) : (
                    <span className="aspect-[2/3] w-11 shrink-0 rounded-md bg-card" />
                  )}
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="truncate text-[13.5px] font-semibold text-bone group-hover:text-glow">{r.title}</span>
                    {r.alternativeTitles[0] && r.alternativeTitles[0] !== r.title && (
                      <span className="truncate text-[11.5px] text-faint">{r.alternativeTitles[0]}</span>
                    )}
                    <span className="flex flex-wrap gap-x-2 text-[11.5px] text-muted">
                      {r.format && <span>{r.format}</span>}
                      {r.year && <span>{r.year}</span>}
                      {r.totalCount && (
                        <span>
                          {r.totalCount} {media.type === 'manga' ? 'caps.' : 'eps.'}
                        </span>
                      )}
                      {r.score ? <span className="text-amber">★ {r.score.toFixed(1)}</span> : null}
                    </span>
                  </div>
                  {binding === r.remoteId ? <Spinner size={16} /> : <Link2 size={15} className="text-faint group-hover:text-crab" />}
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>
    </Modal>
  );
}
