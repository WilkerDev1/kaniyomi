/**
 * Ajustes → Avanzado → Registros de diagnóstico: on/off, detail, retention, export and delete.
 * The entries are kept by the core (`src-tauri/src/diagnostics`); this only shows what it reports.
 */
import { useEffect, useState, useSyncExternalStore } from 'react';
import { Download, LoaderCircle, Share2 } from 'lucide-react';
import type { DiagnosticsConfigPatch, DiagnosticsExportInput, DiagnosticsStatus } from '@shared/types';
import { api, errorMessage } from '@/lib/api';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { log, redactUrl } from '@/lib/diagnostics';
import { formatCount } from '@/lib/format';
import { getServerUrl, getSession } from '@/lib/socialClient';
import { formatBytes } from '@/views/DownloadsView';
import { downloadBlob } from './backups';
import { ChoiceDialog, ConfirmDialog, Row, SwitchRow } from './kit';
import { group, type Group, type SettingsCtx } from './model';

/* ───────────── state shared by the rows ───────────── */

let status: DiagnosticsStatus | null = null;
const listeners = new Set<() => void>();
const publish = (next: DiagnosticsStatus) => {
  status = next;
  log.configure(next);
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => void listeners.delete(l);
};
const useStatus = () => useSyncExternalStore(subscribe, () => status);

async function refresh(): Promise<void> {
  await log.flush(true); // so that the size counts what just happened
  publish(await api().getDiagnosticsStatus());
}

async function change(ctx: SettingsCtx, patch: DiagnosticsConfigPatch): Promise<void> {
  const before = status;
  if (before) publish({ ...before, ...patch });
  try {
    publish(await api().setDiagnosticsConfig(patch));
  } catch (e) {
    if (before) publish(before);
    ctx.app.toast(`No se pudo guardar: ${errorMessage(e)}`, 'error');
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

const pad = (n: number) => String(n).padStart(2, '0');
export const logsFileName = (d = new Date()): string =>
  `kaniyomi-logs-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.json`;

/** State of the app that explains most failures. Nothing secret: no tokens, PIN, scripts or accounts. */
async function exportInput(ctx: SettingsCtx): Promise<DiagnosticsExportInput> {
  const { app, prefs, settings } = ctx;
  const [library, categories] = await Promise.all([api().getLibrary().catch(() => []), api().listCategories().catch(() => [])]);

  const extensions = new Map<string, DiagnosticsExportInput['extensions'][number]>();
  for (const e of app.extensions) {
    const id = e.apkPkg ?? e.id;
    const known = extensions.get(id);
    if (known) {
      known.sources = (known.sources ?? 1) + 1;
      if (known.lang !== e.lang) known.lang = 'all';
      known.enabled ||= e.enabled !== false;
      continue;
    }
    extensions.set(id, { id, name: e.name, pkg: e.apkPkg, version: e.version, lang: e.lang, type: e.type, enabled: e.enabled !== false, sources: 1, origin: e.sourceOrigin });
  }

  const installed = new Set(app.extensions.map((e) => e.id));
  const unknownSources: Record<string, number> = {};
  for (const e of library) if (!installed.has(e.sourceId)) unknownSources[e.sourceId] = (unknownSources[e.sourceId] ?? 0) + 1;

  return {
    webview: navigator.userAgent,
    settingsSummary: {
      languages: settings?.preferredLangs,
      suwayomiEnabled: settings?.suwayomiEnabled,
      suwayomiUrl: settings?.suwayomiEnabled ? redactUrl(settings.suwayomiUrl) : undefined,
      animeBridgeEnabled: settings?.animeBridgeEnabled,
      animeBridgeUrl: settings?.animeBridgeEnabled ? redactUrl(settings.animeBridgeUrl) : undefined,
      proxyPort: settings?.proxyPort,
      syncSignedIn: getSession() !== null,
      syncServer: redactUrl(getServerUrl()),
      online: navigator.onLine,
      showNsfw: prefs.showNsfw,
      globalSearchConcurrent: prefs.globalSearchConcurrent,
      globalUpdateFrequency: prefs.globalUpdateFrequency,
      autoBackupFrequency: prefs.autoBackupFrequency,
      dohProvider: prefs.dohProvider,
      customUserAgent: prefs.customUserAgent !== '',
      incognitoMode: prefs.incognitoMode,
      readerMode: prefs.readerMode,
      readerPreload: prefs.readerPreload,
      readerBuffer: prefs.readerBuffer,
      playerBackend: prefs.playerBackend,
      decoderHwdec: prefs.decoderHwdec,
      downloadWifiOnly: prefs.downloadWifiOnly,
      saveAsCbz: prefs.saveAsCbz,
    },
    extensions: [...extensions.values()],
    library: {
      manga: library.filter((e) => e.type === 'manga').length,
      anime: library.filter((e) => e.type === 'anime').length,
      categories: categories.length,
      unknownSources,
    },
  };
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

function EnabledRow({ ctx }: { ctx: SettingsCtx }) {
  const s = useStatus();
  useEffect(() => {
    void refresh().catch(() => undefined);
  }, []);
  const enabled = s?.enabled ?? true;
  return (
    <SwitchRow
      title={ENABLED.title}
      subtitle={enabled ? ENABLED.subtitle : 'Solo se guardan los cierres inesperados'}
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

const DAYS = [
  { value: '1', label: '1 día' },
  { value: '2', label: '2 días' },
] as const;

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
  const [busy, setBusy] = useState(false);
  const android = app.appInfo?.platform?.toLowerCase() === 'android';
  const Icon = android ? Share2 : Download;

  const run = async () => {
    setBusy(true);
    try {
      await log.flush(true);
      const input = await exportInput(ctx);
      const name = logsFileName();
      if (android) {
        // Its webview ignores downloads: the share sheet saves the file or sends it.
        await api().shareDiagnostics(input, name);
      } else {
        downloadBlob(new Blob([await api().exportDiagnostics(input)], { type: 'application/json' }), name);
        app.toast(`Registros exportados a Descargas · ${name}`, 'success');
      }
      await refresh();
    } catch (e) {
      app.toast(`No se pudieron exportar: ${errorMessage(e)}`, 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Row
      title={EXPORT.title}
      subtitle={s ? describeLogs(s) : 'Calculando el tamaño…'}
      disabled={busy || !s?.entries}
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
  const clear = async () => {
    try {
      await log.flush(true);
      publish(await api().clearDiagnostics());
      ctx.app.toast('Registros borrados', 'success');
    } catch (e) {
      ctx.app.toast(`No se pudieron borrar: ${errorMessage(e)}`, 'error');
    }
  };
  return (
    <>
      <Row title={CLEAR.title} danger disabled={!s?.entries} onClick={() => setAsking(true)} />
      {asking && (
        <ConfirmDialog title="¿Borrar los registros?" confirm="Borrar" danger onClose={() => setAsking(false)} onConfirm={() => void clear()}>
          Si buscas la causa de un fallo, expórtalos antes: no se pueden recuperar.
        </ConfirmDialog>
      )}
    </>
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
