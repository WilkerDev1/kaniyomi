/** «Datos y almacenamiento»: location, backups, storage usage and export. */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, CircleAlert, CircleCheck, Download, History, Trash2, TriangleAlert } from 'lucide-react';
import type { BackupRestoreSummary, StorageStats } from '@shared/types';
import { api, errorMessage } from '@/lib/api';
import { exportBackup, restoreBackupFile } from '@/lib/backup';
import { log } from '@/lib/diagnostics';
import { loadBackupSourceNames, useBackupSourceNames } from '@/lib/migration';
import { formatCount, formatRelative } from '@/lib/format';
import { formatBytes } from '@/views/DownloadsView';
import { BACKUPS_EVENT, createBackup, dateStamp, deleteStoredBackup, downloadBlob, downloadText, listStoredBackups, restoreTachibk, type StoredBackup } from './backups';
import { BarButton, ConfirmDialog, Dialog, Row, Segmented, Spinner, TextButton } from './kit';
import { EXPORT_CONTENTS, exportLogs } from './logExport';
import { EXPORT_COLUMNS, EXPORT_MIME, exportLibrary, type ExportColumn, type ExportFormat } from './libraryExport';
import { choice, group, toggle, type ScreenDef, type SettingsCtx } from './model';

/* ───────────── storage stats, shared by three rows ───────────── */

type StatsState = { stats: StorageStats | null; error: string | null };
let shared: StatsState = { stats: null, error: null };
let pending: Promise<void> | null = null;
const listeners = new Set<(s: StatsState) => void>();

function refreshStats(): Promise<void> {
  pending ??= Promise.resolve()
    .then(() => api().getStorageStats())
    .then(
      (stats) => ({ stats, error: null }),
      (e) => ({ stats: shared.stats, error: errorMessage(e) }),
    )
    .then((next) => {
      shared = next;
      listeners.forEach((l) => l(next));
    })
    .finally(() => (pending = null));
  return pending;
}

function useStorageStats(): StatsState {
  const [state, setState] = useState(shared);
  useEffect(() => {
    listeners.add(setState);
    void refreshStats();
    return () => void listeners.delete(setState);
  }, []);
  return state;
}

function LocationRow() {
  const { stats, error } = useStorageStats();
  return <Row title="Ubicación de almacenamiento" subtitle={stats?.dataDir || (error ? 'No disponible en este dispositivo' : 'Comprobando…')} />;
}

function UsageRow() {
  const { stats, error } = useStorageStats();
  if (!stats) {
    return error ? (
      <Row title="Uso de almacenamiento" subtitle="No se pudo leer el espacio en disco. Toca para reintentar" onClick={() => void refreshStats()} />
    ) : (
      <Row title="Uso de almacenamiento" subtitle="Calculando…" trailing={<Spinner />} />
    );
  }
  const total = stats.totalBytes;
  const used = total > 0 ? Math.min(1, Math.max(0, 1 - stats.availableBytes / total)) : 0;
  const parts = [
    { label: 'Base de datos', bytes: stats.dbBytes },
    { label: 'Descargas', bytes: stats.downloadsBytes },
    { label: 'Caché', bytes: stats.cacheBytes },
  ];
  return (
    <div className="flex flex-col gap-2 px-4 py-3.5">
      <span className="text-[16px] leading-6 break-all text-[var(--md-on-surface)]">{stats.dataDir}</span>
      {total > 0 && (
        <>
          <div
            role="progressbar"
            aria-label="Espacio ocupado en el disco"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(used * 100)}
            className="flex h-3 items-stretch gap-1"
          >
            <span className="rounded-full bg-[var(--md-primary)]" style={{ width: `${used * 100}%` }} />
            <span className="relative min-w-3 flex-1 rounded-full bg-[var(--md-secondary-container)]">
              <span className="absolute top-1 right-1 size-1 rounded-full bg-[var(--md-primary)]" />
            </span>
          </div>
          <span className="text-[13px] text-[var(--md-on-surface-variant)]">
            Disponible: {formatBytes(stats.availableBytes)} / Total: {formatBytes(total)}
          </span>
        </>
      )}
      <dl className="grid grid-cols-3 gap-3 pt-2">
        {parts.map((p) => (
          <div key={p.label} className="flex min-w-0 flex-col">
            <dt className="truncate text-[12px] text-[var(--md-on-surface-variant)]">{p.label}</dt>
            <dd className="text-[16px] text-[var(--md-on-surface)] tabular-nums">{formatBytes(p.bytes)}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

function ClearCacheRow({ ctx }: { ctx: SettingsCtx }) {
  const { stats } = useStorageStats();
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      const { freedBytes } = await api().clearChapterCache();
      ctx.app.toast(freedBytes > 0 ? `Caché limpiada · ${formatBytes(freedBytes)} liberados` : 'La caché ya estaba vacía', 'success');
    } catch (e) {
      ctx.app.toast(`No se pudo limpiar la caché: ${errorMessage(e)}`, 'error');
    } finally {
      setBusy(false);
      void refreshStats();
    }
  };
  return (
    <Row
      title="Limpiar caché de capítulos"
      subtitle={stats ? `Usado: ${formatBytes(stats.cacheBytes)}` : undefined}
      disabled={busy}
      onClick={() => void run()}
      trailing={busy ? <Spinner /> : undefined}
    />
  );
}

/* ───────────── backups ───────────── */

/** What a restore left out: the same in both kinds of copy. */
type Skipped = Pick<BackupRestoreSummary, 'skippedTitles' | 'skippedItems' | 'skippedChapters' | 'skipped' | 'skippedUnlisted'>;

const skippedOf = ({ skippedTitles, skippedItems, skippedChapters, skipped, skippedUnlisted }: Skipped): Skipped => ({ skippedTitles, skippedItems, skippedChapters, skipped, skippedUnlisted });

interface RestoreResult extends Skipped {
  file: string;
  rows: Array<[label: string, value: string]>;
  warnings: string[];
  /** Something else than rows is missing, such as the whole library: `warnings` says what. */
  partial?: boolean;
  /** Entries came from another app's sources: some may need «Migrar». */
  migrate: boolean;
}

export async function restoreFile(file: Blob, name: string, ctx: SettingsCtx): Promise<RestoreResult> {
  if (/\.json$/i.test(name)) {
    const s = await restoreBackupFile(file, name, ctx.app.updateSettings);
    return {
      ...skippedOf(s),
      file: name,
      rows: [
        ['Obras nuevas', formatCount(s.library)],
        ['Progreso / Historial', formatCount(s.progress)],
        ['Marcadores', formatCount(s.bookmarks)],
        ['Seguimientos', formatCount(s.trackers)],
        ['Repositorios', formatCount(s.repos)],
        ['Preferencias', s.preferences ? 'Restauradas' : 'No incluidas'],
        ['Omitidos (ya existían)', formatCount(s.existing)],
      ],
      warnings: s.warnings,
      partial: s.warnings.length > 0,
      migrate: false,
    };
  }
  const s = await restoreTachibk(file, name, ctx.app?.extensions);
  // The backup named the sources Kaniyomi lacks: Explorar → Migrar shows those names right away.
  void loadBackupSourceNames(true);
  return {
    ...skippedOf(s),
    file: name,
    rows: [
      ['Mangas', formatCount(s.mangaCount)],
      ['Animes', formatCount(s.animeCount)],
      ['Categorías', formatCount(s.categoriesCount)],
      ['Progreso / Historial', formatCount(s.progressCount)],
      ['Marcadores', formatCount(s.bookmarks)],
      ['Seguimientos', formatCount(s.trackers)],
      ['Repositorios', formatCount(s.reposCount)],
      ['Fuentes mapeadas', formatCount(s.sourcesMapped)],
    ],
    warnings: s.warnings,
    migrate: s.mangaCount + s.animeCount > 0,
  };
}

const plural = (n: number, one: string, many: string) => `${formatCount(n)} ${n === 1 ? one : many}`;

export function SkippedNote({ result, ctx }: { result: Skipped; ctx: SettingsCtx }) {
  const { skippedTitles, skippedItems, skippedChapters, skipped, skippedUnlisted: rest } = result;
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const names = useBackupSourceNames();
  /** `backup:<id>` says nothing to a reader. */
  const sourceLabel = (source: string) => (source.startsWith('backup:') ? names[source] || 'Fuente sin instalar' : source);
  const others = skippedItems - skippedChapters;
  const items = [
    skippedChapters && plural(skippedChapters, 'capítulo o episodio', 'capítulos o episodios'),
    others && plural(others, 'dato de historial o seguimiento', 'datos de historial o seguimiento'),
  ].filter(Boolean);
  const run = async () => {
    setBusy(true);
    // Said here: the dialog covers the toasts.
    setMessage(await exportLogs({ extensions: ctx.app.extensions, settings: ctx.settings }).catch((e: unknown) => `No se pudieron exportar: ${errorMessage(e)}`));
    setBusy(false);
  };
  const exporter = (
    <>
      <TextButton busy={busy} className="-ml-4 min-h-12 self-start" onClick={() => void run()}>
        Exportar registros
      </TextButton>
      <p role="status" className="text-[13px] leading-[18px] break-words">
        {message ?? EXPORT_CONTENTS}
      </p>
    </>
  );
  return (
    <section className="mt-3 flex flex-col rounded-xl bg-[color-mix(in_srgb,var(--md-on-surface)_7%,transparent)] px-4 py-3">
      {skippedTitles > 0 && <p className="text-[var(--md-on-surface)]">{plural(skippedTitles, 'título no se pudo restaurar', 'títulos no se pudieron restaurar')}</p>}
      {skippedItems > 0 && (
        <p className={skippedTitles ? 'text-[13px]' : 'text-[var(--md-on-surface)]'}>
          {skippedTitles
            ? `Tampoco ${items.join(' ni ')} de otros`
            : `${items.join(' y ')} ${skippedItems === 1 ? 'no se pudo restaurar' : 'no se pudieron restaurar'}`}
        </p>
      )}
      <p className="pt-0.5 text-[13px]">El resto de la copia está en tu biblioteca.</p>
      {skipped.length > 0 && (
        <details className="group">
          <summary className="flex min-h-12 cursor-pointer items-center gap-1 font-medium text-[var(--md-primary)]">
            Ver cuáles <ChevronDown size={20} aria-hidden className="transition-transform group-open:rotate-180" />
          </summary>
          <ul className="flex flex-col gap-3 pb-2">
            {skipped.map((e, i) => (
              <li key={i} className="flex flex-col break-words">
                <span className="text-[var(--md-on-surface)]">{e.title}</span>
                <span className="text-[13px] leading-[18px]">{[sourceLabel(e.source), e.reason].filter(Boolean).join(' · ')}</span>
              </li>
            ))}
            {rest > 0 && <li className="text-[13px]">Y {formatCount(rest)} más</li>}
          </ul>
          {exporter}
        </details>
      )}
      {skipped.length === 0 && exporter}
    </section>
  );
}

function ResultDialog({ result, ctx, onClose }: { result: RestoreResult; ctx: SettingsCtx; onClose: () => void }) {
  const goTo = (view: 'browse' | 'library') => {
    onClose();
    ctx.app.navigate(view);
  };
  const skipped = result.skippedTitles + result.skippedItems > 0;
  const incomplete = skipped || result.partial;
  // Rows of zero only add noise, unless nothing at all came in.
  const counted = result.rows.filter(([, value]) => value !== '0');
  const rows = counted.length ? counted : result.rows;
  return (
    <Dialog
      icon={incomplete ? CircleAlert : CircleCheck}
      title={incomplete ? 'Restauración completada con avisos' : 'Restauración completada'}
      onClose={onClose}
      actions={
        <>
          <TextButton onClick={onClose}>Cerrar</TextButton>
          <TextButton filled onClick={() => goTo('library')}>Ver biblioteca</TextButton>
        </>
      }
    >
      <p className="pb-3 text-center break-all">{result.file}</p>
      <dl className="flex flex-col divide-y divide-[var(--md-outline-variant)]">
        {rows.map(([label, value]) => (
          <div key={label} className="flex items-baseline justify-between gap-4 py-2.5">
            <dt>{label}</dt>
            <dd className="text-[16px] font-medium text-[var(--md-on-surface)] tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
      {skipped && <SkippedNote result={result} ctx={ctx} />}
      {result.migrate && (
        <button
          type="button"
          onClick={() => goTo('browse')}
          className="mt-3 flex min-h-12 w-full items-center gap-3 rounded-xl bg-[var(--md-secondary-container)] px-4 py-3 text-left text-[14px] leading-[20px] text-[var(--md-on-secondary-container)] transition-opacity hover:opacity-90 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--md-primary)] active:opacity-80"
        >
          <span className="min-w-0 flex-1">
            <span className="block font-medium">¿Falta la fuente de alguna obra?</span>
            <span className="block text-[13px] leading-[19px]">Instala su extensión o cambia de fuente en Explorar</span>
          </span>
          <ChevronRight size={20} aria-hidden className="shrink-0" />
        </button>
      )}
      {result.warnings.length > 0 && (
        <details className="mt-3">
          <summary className="flex min-h-10 cursor-pointer items-center gap-2 text-[var(--md-error)]">
            <TriangleAlert size={18} /> {result.warnings.length === 1 ? '1 aviso' : `${result.warnings.length} avisos`}
          </summary>
          <ul className="flex flex-col gap-1.5 pt-1 text-[13px]">
            {result.warnings.map((w, i) => (
              <li key={i} className="break-words">
                {w}
              </li>
            ))}
          </ul>
        </details>
      )}
    </Dialog>
  );
}

function StoredCopies({ onRestore, onClose, ctx }: { onRestore: (b: StoredBackup) => void; onClose: () => void; ctx: SettingsCtx }) {
  const [copies, setCopies] = useState<StoredBackup[] | null>(null);
  const [removing, setRemoving] = useState<StoredBackup | null>(null);
  useEffect(() => {
    const load = () =>
      listStoredBackups().then(setCopies, (e) => {
        setCopies([]);
        ctx.app.toast(`No se pudieron leer las copias: ${errorMessage(e)}`, 'error');
      });
    void load();
    window.addEventListener(BACKUPS_EVENT, load);
    return () => window.removeEventListener(BACKUPS_EVENT, load);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Dialog wide title="Copias guardadas" onClose={onClose} actions={<TextButton onClick={onClose}>Cerrar</TextButton>}>
      <p className="pb-2">Se guardan dentro de la aplicación: las 4 últimas automáticas y las 2 últimas manuales. Descárgalas para conservarlas fuera de este dispositivo.</p>
      {!copies ? (
        <div className="flex justify-center py-8">
          <Spinner />
        </div>
      ) : !copies.length ? (
        <p className="py-8 text-center">Todavía no hay ninguna copia.</p>
      ) : (
        <ul className="divide-y divide-[var(--md-outline-variant)]">
          {copies.map((b) => (
            <li key={b.id} className="flex items-center py-2">
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="text-[16px] leading-6 text-[var(--md-on-surface)]">{new Date(b.createdAt).toLocaleString('es', { dateStyle: 'medium', timeStyle: 'short' })}</span>
                <span className="text-[13px]">
                  {b.kind === 'auto' ? 'Automática' : 'Manual'} · {b.entries === 1 ? '1 obra' : `${b.entries} obras`} · {formatBytes(b.size)}
                </span>
              </div>
              <BarButton icon={History} size={20} label="Restaurar esta copia" onClick={() => onRestore(b)} />
              <BarButton icon={Download} size={20} label="Descargar esta copia" onClick={() => downloadBlob(b.blob, b.fileName)} />
              <BarButton icon={Trash2} size={20} label="Eliminar esta copia" onClick={() => setRemoving(b)} />
            </li>
          ))}
        </ul>
      )}
      {removing && (
        <ConfirmDialog title="Eliminar copia" confirm="Eliminar" danger onClose={() => setRemoving(null)} onConfirm={() => void deleteStoredBackup(removing.id)}>
          Esta copia no se podrá recuperar.
        </ConfirmDialog>
      )}
    </Dialog>
  );
}

const ACCEPT = '.tachibk,.proto.gz,.bak,.gz,.json';

function BackupRows({ ctx }: { ctx: SettingsCtx }) {
  const { app } = ctx;
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<'create' | 'restore' | null>(null);
  const [candidate, setCandidate] = useState<{ blob: Blob; name: string } | null>(null);
  const [result, setResult] = useState<RestoreResult | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [browsing, setBrowsing] = useState(false);

  const create = async () => {
    log.breadcrumb('user', 'Crear copia');
    setBusy('create');
    try {
      const r = await createBackup('manual');
      if (r) app.toast(`Copia creada · ${r.fileName} (${r.mangaCount} mangas, ${r.animeCount} animes)`, 'success');
    } catch (e) {
      app.toast(`No se pudo crear la copia: ${errorMessage(e)}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const restore = async (blob: Blob, name: string) => {
    log.breadcrumb('user', `Restaurar copia · ${name}`);
    setBusy('restore');
    try {
      setResult(await restoreFile(blob, name, ctx));
    } catch (e) {
      setFailure(errorMessage(e));
    } finally {
      setBusy(null);
      // Library, categories and history reload from here, also after a partial restore.
      app.bumpData();
      void app.refreshExtensions(false);
      void refreshStats();
    }
  };

  return (
    <>
      <div className="px-4 py-2">
        <Segmented
          label="Copias de seguridad"
          options={[
            { value: 'create', label: 'Crear copia', busy: busy === 'create', disabled: busy !== null },
            { value: 'restore', label: 'Restaurar copia', busy: busy === 'restore', disabled: busy !== null },
          ]}
          onSelect={(v) => (v === 'create' ? void create() : input.current?.click())}
        />
        <input
          ref={input}
          type="file"
          hidden
          // Android only offers files whose MIME type it knows, and it does not know .tachibk.
          accept={app.isMobile ? '*/*' : ACCEPT}
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) setCandidate({ blob: f, name: f.name });
          }}
        />
      </div>
      <Row title="Copias guardadas" subtitle="Restaurar, descargar o eliminar las copias recientes" onClick={() => setBrowsing(true)} />
      {browsing && (
        <StoredCopies
          ctx={ctx}
          onClose={() => setBrowsing(false)}
          onRestore={(b) => {
            setBrowsing(false);
            setCandidate({ blob: b.blob, name: b.fileName });
          }}
        />
      )}
      {candidate && (
        <ConfirmDialog title="¿Restaurar esta copia?" confirm="Restaurar" onClose={() => setCandidate(null)} onConfirm={() => void restore(candidate.blob, candidate.name)}>
          <p className="pb-3 break-all text-[var(--md-on-surface)]">
            {candidate.name} · {formatBytes(candidate.blob.size)}
          </p>
          <p>Su contenido se añadirá a tu biblioteca; no se borra nada de lo que ya tienes. Tendrás que instalar las extensiones que falten e iniciar sesión en los servicios de seguimiento para poder usarlos.</p>
        </ConfirmDialog>
      )}
      {busy === 'restore' && (
        <Dialog title="Restaurando copia de seguridad" busy onClose={() => undefined}>
          <div className="flex items-center gap-4 pb-6">
            <Spinner size={28} /> No cierres la aplicación.
          </div>
        </Dialog>
      )}
      {result && <ResultDialog result={result} ctx={ctx} onClose={() => setResult(null)} />}
      {failure && (
        <Dialog icon={TriangleAlert} title="Ha fallado la restauración" onClose={() => setFailure(null)} actions={<TextButton onClick={() => setFailure(null)}>Cerrar</TextButton>}>
          <p className="break-words">{failure}</p>
          <p className="pt-3">Se admiten copias de Aniyomi, Mihon y Tachiyomi (.tachibk, .proto.gz) y los respaldos .json de Kaniyomi.</p>
        </Dialog>
      )}
    </>
  );
}

/* ───────────── export ───────────── */

const FORMATS: Array<{ value: ExportFormat; label: string }> = [
  { value: 'csv', label: 'CSV' },
  { value: 'json', label: 'JSON' },
  { value: 'txt', label: 'TXT' },
];

function ExportRows({ ctx }: { ctx: SettingsCtx }): ReactNode {
  const { app } = ctx;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<'list' | 'full' | null>(null);
  const [incomplete, setIncomplete] = useState<{ name: string; missing: string[] } | null>(null);
  const [format, setFormat] = useState<ExportFormat>('csv');
  const [columns, setColumns] = useState<ExportColumn[]>(['type', 'author', 'status']);

  const run = useCallback(
    async (what: 'list' | 'full') => {
      setBusy(what);
      try {
        if (what === 'full') {
          const copy = await exportBackup({ appVersion: app.appInfo?.version, platform: app.appInfo?.platform });
          if (copy.missing.length) setIncomplete(copy);
          else app.toast(`Datos exportados · ${copy.name}`, 'success');
          return;
        }
        const library = await api().getLibrary();
        if (!library.length) {
          app.toast('Tu biblioteca está vacía', 'info');
          return;
        }
        const names = new Map(app.extensions.map((e) => [e.id, e.name]));
        downloadText(exportLibrary(library, format, columns, (id) => names.get(id) ?? id), `kaniyomi_biblioteca_${dateStamp()}.${format}`, EXPORT_MIME[format]);
        app.toast(`La biblioteca se ha exportado · ${library.length === 1 ? '1 obra' : `${library.length} obras`}`, 'success');
        setOpen(false);
      } catch (e) {
        app.toast(`No se pudo exportar: ${errorMessage(e)}`, 'error');
      } finally {
        setBusy(null);
      }
    },
    [app, columns, format],
  );

  return (
    <>
      <Row title="Lista de biblioteca" subtitle="Títulos en formato CSV, JSON o TXT" onClick={() => setOpen(true)} />
      <Row
        title="Todos los datos de Kaniyomi (.json)"
        subtitle="Biblioteca, progreso, repositorios y preferencias. Se restaura desde «Restaurar copia»"
        disabled={busy !== null}
        onClick={() => void run('full')}
        trailing={busy === 'full' ? <Spinner /> : undefined}
      />
      {incomplete && (
        <Dialog icon={CircleAlert} title="Respaldo incompleto" onClose={() => setIncomplete(null)} actions={<TextButton onClick={() => setIncomplete(null)}>Cerrar</TextButton>}>
          <p className="break-words">Se exportó {incomplete.name}, pero no se pudo leer todo. Falta:</p>
          <ul className="list-disc py-3 pl-5 text-[var(--md-on-surface)]">
            {incomplete.missing.map((what) => (
              <li key={what}>{what}</li>
            ))}
          </ul>
          <p>Conserva tus copias anteriores y vuelve a exportarlo. Si se repite, exporta los registros en Ajustes → Avanzado.</p>
        </Dialog>
      )}
      {open && (
        <Dialog
          title="Lista de biblioteca"
          onClose={() => setOpen(false)}
          busy={busy !== null}
          actions={
            <>
              <TextButton onClick={() => setOpen(false)}>Cancelar</TextButton>
              <TextButton busy={busy === 'list'} onClick={() => void run('list')}>
                Exportar
              </TextButton>
            </>
          }
        >
          <Segmented label="Formato" options={FORMATS} value={format} onSelect={setFormat} />
          <fieldset className="flex flex-col pt-4">
            <legend className="pb-1">Datos que se incluyen</legend>
            <label className="flex min-h-11 items-center gap-4 text-[16px] text-[var(--md-on-surface)] opacity-60">
              <input type="checkbox" checked disabled className="size-[18px] accent-[var(--md-primary)]" /> Título
            </label>
            {EXPORT_COLUMNS.map((c) => (
              <label key={c.id} className="flex min-h-11 cursor-pointer items-center gap-4 text-[16px] text-[var(--md-on-surface)]">
                <input
                  type="checkbox"
                  checked={columns.includes(c.id)}
                  onChange={(e) => setColumns(e.target.checked ? [...columns, c.id] : columns.filter((x) => x !== c.id))}
                  className="size-[18px] accent-[var(--md-primary)]"
                />
                {c.label}
              </label>
            ))}
          </fieldset>
        </Dialog>
      )}
    </>
  );
}

/* ───────────── screen ───────────── */

export const dataScreen: ScreenDef = {
  id: 'data',
  title: 'Datos y almacenamiento',
  parent: 'main',
  build: (ctx) => {
    const { lastBackupAt } = ctx.prefs;
    return [
      { kind: 'custom', title: 'Ubicación de almacenamiento', keywords: 'carpeta ruta datos', render: () => <LocationRow /> },
      { kind: 'info', text: 'Aquí se guardan la base de datos, los capítulos y episodios descargados y la caché.' },
      group('Copias de seguridad y restauración', [
        { kind: 'custom', title: 'Crear copia / Restaurar copia', subtitle: 'Copias guardadas', keywords: 'backup respaldo tachibk aniyomi mihon tachiyomi importar', render: () => <BackupRows ctx={ctx} /> },
        choice(ctx, 'autoBackupFrequency', 'Frecuencia de copias automáticas', [
          { value: 'off', label: 'Desactivadas' },
          { value: '6h', label: 'Cada 6 horas' },
          { value: '12h', label: 'Cada 12 horas' },
          { value: '24h', label: 'Diarias' },
          { value: '48h', label: 'Cada 2 días' },
          { value: 'weekly', label: 'Semanales' },
        ], { keywords: 'respaldo backup' }),
        {
          kind: 'info',
          text: `Es una buena idea tener copias fuera de tu dispositivo. Las automáticas se hacen mientras Kaniyomi está abierto y se guardan en la propia aplicación.\n\nÚltima copia: ${
            lastBackupAt ? formatRelative(lastBackupAt) : 'nunca'
          }`,
        },
      ]),
      group('Uso de almacenamiento', [
        { kind: 'custom', title: 'Espacio disponible', subtitle: 'Base de datos, descargas y caché', keywords: 'disco memoria uso', render: () => <UsageRow /> },
        { kind: 'custom', title: 'Limpiar caché de capítulos', keywords: 'vaciar borrar', render: () => <ClearCacheRow ctx={ctx} /> },
        toggle(ctx, 'clearCacheOnLaunch', 'Limpiar caché al iniciar'),
        { kind: 'action', title: 'Descargas', subtitle: 'Ver la cola y las descargas terminadas', onClick: () => ctx.open('download-queue') },
      ]),
      group('Exportar', [{ kind: 'custom', title: 'Lista de biblioteca', subtitle: 'JSON, CSV, TXT y todos los datos', keywords: 'exportar excel', render: () => <ExportRows ctx={ctx} /> }]),
    ];
  },
};
