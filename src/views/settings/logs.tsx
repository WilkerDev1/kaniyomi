/**
 * Ajustes → Avanzado → Registros de diagnóstico: on/off, detail, retention, export and delete.
 * The entries are kept by the core (`src-tauri/src/diagnostics`); this only shows what it reports.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Download, LoaderCircle, Share2 } from 'lucide-react';
import type { DiagnosticsConfigPatch, DiagnosticsStatus } from '@shared/types';
import { api } from '@/lib/api';
import { withReason } from '@/lib/plainErrors';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { log } from '@/lib/diagnostics';
import { formatCount } from '@/lib/format';
import { formatBytes } from '@/views/DownloadsView';
import { ChoiceDialog, ConfirmDialog, Row, SwitchRow, TextButton, focusBefore } from './kit';
import { EXPORT_CONTENTS, answerOr, exportLogs } from './logExport';
import { group, type Group, type SettingsCtx } from './model';

/* ───────────── state shared by the rows ───────────── */

let status: DiagnosticsStatus | null = null;
/** The core did not say how the logs are, and nothing is known from before. */
let unknown = false;
const listeners = new Set<() => void>();
const publish = (next: DiagnosticsStatus | null) => {
  unknown = !next && !status;
  if (next) {
    status = next;
    log.configure(next);
  }
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
const useStatus = () => useSyncExternalStore(subscribe, () => status);
const useUnknown = () => useSyncExternalStore(subscribe, () => unknown);

/** Never fails: a core that errs or does not answer leaves the last known status. */
async function refresh(): Promise<void> {
  await answerOr(() => log.flush(true), undefined); // so that the size counts what just happened
  publish(await answerOr<DiagnosticsStatus | null>(() => api().getDiagnosticsStatus(), null));
}

async function change(ctx: SettingsCtx, patch: DiagnosticsConfigPatch): Promise<void> {
  const before = status;
  if (before) publish({ ...before, ...patch });
  try {
    publish(await api().setDiagnosticsConfig(patch));
  } catch (e) {
    if (before) publish(before);
    ctx.app.toast(withReason('No se pudo guardar', e), 'error');
  }
}

/* ───────────── export ───────────── */

const HOUR = 3_600_000;

/** «1,2 MB · 3.450 entradas · últimas 48 h» */
export function describeLogs(s: DiagnosticsStatus, now = Date.now()): string {
  if (!s.entries) return 'Todavía no hay registros';
  const hours = Math.min(s.retentionDays * 24, Math.max(1, Math.ceil((now - (s.oldestTs ?? now)) / HOUR)));
  return [formatBytes(s.bytes), s.entries === 1 ? '1 entrada' : `${formatCount(s.entries)} entradas`, hours === 1 ? 'última hora' : `últimas ${hours} h`].join(' · ');
}

/* ───────────── rows ───────────── */

/** Whether the dialog of a row is open. Android's back button closes it. */
function useDialog() {
  const [open, setOpen] = useState(false);
  useBackHandler(open, BACK_PRIORITY.MODAL, () => {
    setOpen(false);
    return true;
  });
  return [open, setOpen] as const;
}

/** Why nothing is being saved, without the technical text of the system. */
export const writeProblem = (error: string): string =>
  /no space|disk full|not enough space|os error (?:28|112)/i.test(error) ? 'No se están guardando: no queda espacio en el dispositivo' : 'No se están guardando: no se puede escribir en su carpeta';

function EnabledRow({ ctx }: { ctx: SettingsCtx }) {
  const s = useStatus();
  const failed = useUnknown();
  const [retrying, setRetrying] = useState(false);
  useEffect(() => {
    void refresh();
  }, []);
  if (failed) {
    return (
      <Row
        title={ENABLED.title}
        subtitle="No se pudo leer el estado de los registros"
        trailing={
          <TextButton
            busy={retrying}
            onClick={() => {
              setRetrying(true);
              void refresh().finally(() => setRetrying(false));
            }}
          >
            Reintentar
          </TextButton>
        }
      />
    );
  }
  const enabled = s?.enabled ?? true;
  return (
    <SwitchRow
      title={ENABLED.title}
      // With the logs off, that they cannot be written does not matter.
      subtitle={!enabled ? 'Solo se guardan los cierres inesperados' : s?.writeError ? writeProblem(s.writeError) : ENABLED.subtitle}
      checked={enabled}
      disabled={!s}
      onChange={(v) => void change(ctx, { enabled: v })}
    />
  );
}

const LEVELS: ReadonlyArray<{ value: DiagnosticsStatus['level']; label: string; hint: string }> = [
  { value: 'normal', label: 'Normal', hint: 'Errores, avisos y resúmenes' },
  { value: 'detailed', label: 'Detallado', hint: 'También cada paso. Úsalo mientras buscas un fallo' },
];

function LevelRow({ ctx }: { ctx: SettingsCtx }) {
  const s = useStatus();
  const [open, setOpen] = useDialog();
  const current = LEVELS.find((l) => l.value === s?.level) ?? LEVELS[0];
  return (
    <>
      <Row title={LEVEL.title} subtitle={current.label} disabled={!s?.enabled} onClick={() => setOpen(true)} />
      {open && <ChoiceDialog title={LEVEL.title} value={current.value} options={LEVELS} onPick={(level) => void change(ctx, { level })} onClose={() => setOpen(false)} />}
    </>
  );
}

const DAYS: ReadonlyArray<{ value: '1' | '2'; label: string; hint?: string }> = [
  { value: '1', label: '1 día', hint: 'Al elegirlo se borran los registros más antiguos' },
  { value: '2', label: '2 días' },
];

function RetentionRow({ ctx }: { ctx: SettingsCtx }) {
  const s = useStatus();
  const [open, setOpen] = useDialog();
  const value = s?.retentionDays === 1 ? '1' : '2';
  return (
    <>
      <Row title={RETENTION.title} subtitle={DAYS.find((d) => d.value === value)?.label} disabled={!s} onClick={() => setOpen(true)} />
      {open && (
        <ChoiceDialog title={RETENTION.title} value={value} options={DAYS} onPick={(v) => void change(ctx, { retentionDays: v === '1' ? 1 : 2 })} onClose={() => setOpen(false)} />
      )}
    </>
  );
}

function ExportRow({ ctx }: { ctx: SettingsCtx }) {
  const { app } = ctx;
  const s = useStatus();
  const unknownSize = useUnknown();
  const [busy, setBusy] = useState(false);
  const android = app.appInfo?.platform?.toLowerCase() === 'android';
  const Icon = android ? Share2 : Download;

  const run = async () => {
    setBusy(true);
    try {
      const done = await exportLogs({ extensions: app.extensions, settings: ctx.settings });
      if (done) app.toast(done, 'success');
      await refresh();
    } catch (e) {
      app.toast(withReason('No se pudieron exportar', e), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Row
      title={EXPORT.title}
      subtitle={`${s ? describeLogs(s) : unknownSize ? 'Tamaño desconocido' : 'Calculando el tamaño…'}${s && !s.entries ? '' : `\n${EXPORT_CONTENTS}`}`}
      // With the status unknown the file may still come out, and that is when it is needed.
      disabled={busy || !(unknownSize || s?.entries)}
      onClick={() => void run()}
      trailing={
        <span aria-hidden className="flex size-10 shrink-0 items-center justify-center rounded-full bg-[var(--md-primary)] text-[var(--md-on-primary)]">
          {busy ? <LoaderCircle size={20} className="animate-spin" /> : <Icon size={20} strokeWidth={2} />}
        </span>
      }
    />
  );
}

function ClearRow({ ctx }: { ctx: SettingsCtx }) {
  const s = useStatus();
  const [asking, setAsking] = useDialog();
  const row = useRef<HTMLDivElement>(null);
  const clear = async () => {
    try {
      await log.flush(true);
      publish(await api().clearDiagnostics());
      ctx.app.toast('Registros borrados', 'success');
      // There is nothing left to delete, so this row is disabled now.
      focusBefore(row.current);
    } catch (e) {
      ctx.app.toast(withReason('No se pudieron borrar', e), 'error');
    }
  };
  return (
    <div ref={row}>
      <Row title={CLEAR.title} danger disabled={!s?.entries} onClick={() => setAsking(true)} />
      {asking && (
        <ConfirmDialog title="¿Borrar los registros?" confirm="Borrar" danger onClose={() => setAsking(false)} onConfirm={() => void clear()}>
          Si buscas la causa de un fallo, expórtalos antes: no se pueden recuperar.
        </ConfirmDialog>
      )}
    </div>
  );
}

/* ───────────── group ───────────── */

/** Texts of each row, also what the settings search reads. */
const ENABLED = { title: 'Guardar registros', subtitle: 'Errores y avisos de la app. No salen de este dispositivo si no los exportas', keywords: 'logs diagnostico fallos crash' };
const LEVEL = { title: 'Nivel de detalle', subtitle: 'Normal o detallado', keywords: 'logs registros debug depuracion verbose' };
const RETENTION = { title: 'Conservar', subtitle: '1 o 2 días', keywords: 'logs registros retencion dias' };
const EXPORT = { title: 'Exportar registros', subtitle: 'Archivo JSON para encontrar la causa de un fallo', keywords: 'logs diagnostico errores compartir desarrolladores crash' };
const CLEAR = { title: 'Borrar registros', keywords: 'logs eliminar limpiar diagnostico' };

export const logsGroup = (ctx: SettingsCtx): Group =>
  group('Registros de diagnóstico', [
    { kind: 'custom', ...ENABLED, render: () => <EnabledRow ctx={ctx} /> },
    { kind: 'custom', ...LEVEL, render: () => <LevelRow ctx={ctx} /> },
    { kind: 'custom', ...RETENTION, render: () => <RetentionRow ctx={ctx} /> },
    { kind: 'custom', ...EXPORT, render: () => <ExportRow ctx={ctx} /> },
    { kind: 'custom', ...CLEAR, render: () => <ClearRow ctx={ctx} /> },
  ]);
