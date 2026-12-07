import { useEffect, useState, type ReactNode } from 'react';
import {
  ArrowLeft,
  CircleCheck,
  Download,
  ExternalLink,
  Info,
  LoaderCircle,
  ShieldAlert,
  ShieldCheck,
  TriangleAlert,
} from 'lucide-react';
import type { UpdateInfo, UpdateInstallResult, UpdateProgressEvent } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { cn } from '@/lib/cn';
import { m3Ripple } from './m3';
import { CrabMark } from './ui';

type Phase = 'idle' | 'working' | 'done' | 'error';

const STAGE_LABEL: Record<UpdateProgressEvent['stage'], string> = {
  downloading: 'Descargando actualización…',
  verifying: 'Verificando firma y SHA-256…',
  installing: 'Preparando instalación…',
  ready: 'Actualización lista',
  error: 'Error al actualizar',
};

const sizeFmt = new Intl.NumberFormat('es', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

export function formatBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '—';
  const mb = bytes / (1024 * 1024);
  if (mb >= 100) return `${Math.round(mb)} MB`;
  if (mb >= 1) return `${sizeFmt.format(mb)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatPublished(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('es', { day: 'numeric', month: 'short', year: 'numeric' });
}

const openUrl = (url: string) => api().openExternalUrl(url).catch(() => window.open(url, '_blank', 'noopener'));

/**
 * Material 3 Expressive 12-scallop "cookie" badge inspired by Google Pixel System Update
 * and Mihon's `new_releases` emblem. Uses primary-container fill + on-primary-container glyph.
 */
function PixelUpdateEmblem({ working, done }: { working: boolean; done: boolean }) {
  return (
    <div className="relative flex size-16 shrink-0 items-center justify-center" aria-hidden="true">
      <svg
        viewBox="0 0 64 64"
        className={cn('absolute inset-0 size-full text-md-primary-container', working && 'animate-[spin_18s_linear_infinite]')}
      >
        <path
          fill="currentColor"
          d="M32 2.5c2.7 0 4.6 2.9 7.1 3.6 2.6.7 5.8-.9 8.1.5 2.4 1.3 2.5 4.8 4.4 6.7 1.9 1.9 5.4 2 6.7 4.4 1.4 2.3-.2 5.5.5 8.1.7 2.5 3.6 4.4 3.6 7.1s-2.9 4.6-3.6 7.1c-.7 2.6.9 5.8-.5 8.1-1.3 2.4-4.8 2.5-6.7 4.4-1.9 1.9-2 5.4-4.4 6.7-2.3 1.4-5.5-.2-8.1.5-2.5.7-4.4 3.6-7.1 3.6s-4.6-2.9-7.1-3.6c-2.6-.7-5.8.9-8.1-.5-2.4-1.3-2.5-4.8-4.4-6.7-1.9-1.9-5.4-2-6.7-4.4-1.4-2.3.2-5.5-.5-8.1C5.4 36.6 2.5 34.7 2.5 32s2.9-4.6 3.6-7.1c.7-2.6-.9-5.8.5-8.1 1.3-2.4 4.8-2.5 6.7-4.4 1.9-1.9 2-5.4 4.4-6.7 2.3-1.4 5.5.2 8.1-.5C27.4 5.4 29.3 2.5 32 2.5Z"
        />
      </svg>
      <span className="relative flex items-center justify-center text-md-on-primary-container">
        {done ? (
          <CircleCheck size={28} strokeWidth={2.1} />
        ) : working ? (
          <LoaderCircle size={28} strokeWidth={2.1} className="animate-spin" />
        ) : (
          <Download size={28} strokeWidth={2.1} />
        )}
      </span>
    </div>
  );
}

/**
 * Strips GitHub-web-only boilerplate from release notes so the in-app updater shows
 * real release highlights first instead of raw download tables or HTML `<details>`.
 */
export function cleanInAppReleaseNotes(raw: string): string {
  const withoutDetails = raw.replace(/<details\b[^>]*>[\s\S]*?<\/details>/gi, '');
  const lines = withoutDetails.replace(/\r/g, '').split('\n');
  const out: string[] = [];
  let skippingDownloadSection = false;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();

    if (out.length === 0 && /^#{1,2}\s+Kaniyomi\s+v?\d+\.\d+/i.test(trimmed)) {
      continue;
    }

    if (/^#{2,4}\s+.*(¿?cu[aá]l descargo|descarga directa|downloads?\b)/i.test(trimmed)) {
      skippingDownloadSection = true;
      continue;
    }
    if (skippingDownloadSection) {
      if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
        skippingDownloadSection = false;
        continue;
      }
      if (/^#{1,4}\s+/.test(trimmed)) {
        skippingDownloadSection = false;
      } else {
        continue;
      }
    }

    if (/^registro completo:\s*\[CHANGELOG\.md\]/i.test(trimmed)) {
      continue;
    }

    out.push(lines[i]);
  }

  return out.join('\n').trim();
}

/** Google Pixel & Mihon-inspired Material Design 3 Expressive update screen. */
export function UpdateModal() {
  const { updateInfo, updateModalOpen, dismissUpdateModal, skipUpdateVersion, isMobile } = useApp();
  if (!updateModalOpen || !updateInfo?.available) return null;
  return (
    <UpdateDialog
      key={updateInfo.latestVersion}
      info={updateInfo}
      isMobile={isMobile}
      onClose={dismissUpdateModal}
      onSkip={() => skipUpdateVersion(updateInfo.latestVersion)}
    />
  );
}

function UpdateDialog({
  info,
  isMobile,
  onClose,
  onSkip,
}: {
  info: UpdateInfo;
  isMobile: boolean;
  onClose: () => void;
  onSkip: () => void;
}) {
  const [phase, setPhase] = useState<Phase>('idle');
  const [progress, setProgress] = useState<UpdateProgressEvent | null>(null);
  const [result, setResult] = useState<UpdateInstallResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const busy = phase === 'working';

  useBackHandler(true, BACK_PRIORITY.MODAL, () => {
    if (!busy) onClose();
    return true;
  });

  useEffect(() => {
    const onProgress = (e: Event) => {
      const detail = (e as CustomEvent<UpdateProgressEvent>).detail;
      if (!detail) return;
      setProgress(detail);
      if (detail.stage === 'error') {
        setError(detail.message || 'La actualización falló');
        setPhase('error');
      }
    };
    window.addEventListener('kaniyomi:update-progress', onProgress);
    return () => window.removeEventListener('kaniyomi:update-progress', onProgress);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      if (!busy) onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [busy, onClose]);

  const install = async () => {
    if (!info.assetUrl) return;
    setPhase('working');
    setError(null);
    setResult(null);
    setProgress({ stage: 'downloading', downloaded: 0, total: info.sizeBytes ?? 0, percent: 0 });
    try {
      const res = await api().downloadAndInstallUpdate({
        assetUrl: info.assetUrl,
        assetName: info.assetName,
        expectedSha256: info.sha256,
        signature: info.signature,
      });
      if (!res.ok) throw new Error(res.message || 'La actualización falló');
      setResult(res);
      setPhase('done');
    } catch (err) {
      setError(errorMessage(err));
      setPhase('error');
    }
  };

  const published = formatPublished(info.publishedAt);
  const percent = Math.max(0, Math.min(100, Math.round(progress?.percent ?? 0)));
  const total = progress?.total || info.sizeBytes || 0;
  const cleanedNotes = info.releaseNotes?.trim() ? cleanInAppReleaseNotes(info.releaseNotes) : '';
  const notesToShow = cleanedNotes || info.releaseNotes?.trim() || '';

  const content = (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="k-update-title"
      className={cn(
        'relative flex w-full flex-col overflow-hidden bg-md-surface text-md-on-surface',
        isMobile
          ? 'h-full pt-(--safe-top)'
          : 'max-h-[86vh] max-w-[580px] rounded-[28px] border border-md-outline-variant/70 shadow-float',
      )}
    >
      {/* Top App Bar (Google Pixel System Update pattern) */}
      <div className={cn('flex h-14 shrink-0 items-center justify-between', isMobile ? 'px-2' : 'px-3 pt-2')}>
        <button
          type="button"
          onPointerDown={m3Ripple}
          disabled={busy}
          onClick={onClose}
          aria-label="Volver"
          className="m3-state-layer inline-flex size-12 items-center justify-center rounded-full text-md-on-surface disabled:opacity-38"
        >
          <ArrowLeft size={22} />
        </button>
        <div className="mr-3 flex items-center gap-2 rounded-full bg-md-surface-container px-2.5 py-1">
          <CrabMark className="size-4 shrink-0" />
          <span className="text-label-small text-md-on-surface-variant">Kaniyomi</span>
        </div>
      </div>

      {/* Scrollable body: Pixel expressive hero + summary card + clean release notes */}
      <div className={cn('k-scroll min-h-0 flex-1 overflow-y-auto', isMobile ? 'px-6 pt-2 pb-6' : 'px-7 pt-1 pb-6')}>
        <PixelUpdateEmblem working={phase === 'working'} done={phase === 'done'} />

        <h2
          id="k-update-title"
          className="mt-5 text-[30px] font-normal leading-[1.15] tracking-[-0.02em] text-balance text-md-on-surface sm:text-[32px]"
        >
          {phase === 'done'
            ? 'Actualización lista'
            : phase === 'working'
              ? 'Actualizando Kaniyomi'
              : 'Actualización disponible'}
        </h2>

        <p className="mt-2 text-body-large text-md-on-surface-variant">
          <span className="font-medium text-md-on-surface tabular-nums">v{info.latestVersion}</span>
          {info.currentVersion ? <span className="tabular-nums"> · instalada v{info.currentVersion}</span> : null}
          {published ? <span> · {published}</span> : null}
        </p>

        {/* Pixel-style quiet metadata strip (size + signature trust) */}
        <div className="mt-5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-2xl bg-md-surface-container-low px-4 py-3 text-body-small text-md-on-surface-variant">
          <span className="tabular-nums">
            Tamaño de la actualización:{' '}
            <strong className="font-medium text-md-on-surface">{formatBytes(info.sizeBytes)}</strong>
          </span>
          {info.signed ? (
            <span className="inline-flex items-center gap-1.5 font-medium text-md-primary">
              <ShieldCheck size={15} className="shrink-0" /> Verificada con Ed25519
            </span>
          ) : info.sha256 ? (
            <span className="inline-flex items-center gap-1.5 font-medium text-md-primary">
              <ShieldCheck size={15} className="shrink-0" /> Verificada con SHA-256
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 font-medium text-md-error">
              <ShieldAlert size={15} className="shrink-0" /> Sin firma digital
            </span>
          )}
        </div>

        {/* Live progress / outcome inline (Google Pixel shows progress right under the hero) */}
        {phase !== 'idle' && (
          <div className="mt-5" aria-live="polite">
            {phase === 'working' && (
              <div className="flex flex-col gap-2.5 rounded-2xl bg-md-surface-container px-4 py-4">
                <div className="flex items-center justify-between text-body-medium">
                  <span className="font-medium text-md-on-surface">{STAGE_LABEL[progress?.stage ?? 'downloading']}</span>
                  <span className="font-mono text-label-medium text-md-primary tabular-nums">{percent}%</span>
                </div>
                <div className="h-2 overflow-hidden rounded-full bg-md-surface-container-highest">
                  <div
                    className={cn(
                      'h-full rounded-full bg-md-primary transition-[width] duration-300',
                      progress?.stage !== 'downloading' && 'animate-pulse',
                    )}
                    style={{ width: `${progress?.stage === 'downloading' ? percent : 100}%` }}
                  />
                </div>
                <div className="flex items-center justify-between gap-2 text-body-small text-md-on-surface-variant">
                  <span className="font-mono tabular-nums">
                    {formatBytes(progress?.downloaded)} / {formatBytes(total)}
                  </span>
                  {progress?.message ? <span className="truncate">{progress.message}</span> : <span>No cierres la app</span>}
                </div>
              </div>
            )}
            {phase === 'done' && result && (
              <div className="flex items-start gap-3 rounded-2xl bg-md-secondary-container px-4 py-3.5 text-md-on-secondary-container">
                <CircleCheck size={19} className="mt-0.5 shrink-0" />
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-label-large font-medium">{resultTitle(result)}</span>
                  <span className="text-body-small opacity-90">{result.message}</span>
                  {result.filePath && <span className="truncate font-mono text-[11px] opacity-75">{result.filePath}</span>}
                </div>
              </div>
            )}
            {phase === 'error' && (
              <div className="flex items-start gap-3 rounded-2xl bg-md-error-container px-4 py-3.5 text-md-on-error-container">
                <TriangleAlert size={19} className="mt-0.5 shrink-0" />
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-label-large font-medium">No se pudo actualizar</span>
                  <span className="break-words text-body-small opacity-90">{error}</span>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Release notes */}
        <div className="mt-6">
          {notesToShow ? (
            <ReleaseNotes text={notesToShow} />
          ) : (
            <p className="text-body-medium leading-relaxed text-md-on-surface-variant">
              Esta actualización mejora la estabilidad y añade nuevas funciones a Kaniyomi.
            </p>
          )}
        </div>
      </div>

      {/* Sticky M3 action bar — Mihon / Pixel full-width pills on mobile, clean bar on desktop */}
      <div
        className={cn(
          'shrink-0 border-t border-md-outline-variant/60 bg-md-surface',
          isMobile
            ? 'flex flex-col gap-2.5 px-6 pt-4 pb-[calc(16px+var(--safe-bottom))]'
            : 'flex flex-col gap-3 px-7 pt-4 pb-5',
        )}
      >
        {isMobile ? (
          <>
            <PrimaryAction phase={phase} info={info} onInstall={install} onClose={onClose} full />
            {phase !== 'working' && phase !== 'done' && (
              <button
                type="button"
                onPointerDown={m3Ripple}
                onClick={onClose}
                className="m3-state-layer inline-flex h-12 w-full items-center justify-center rounded-full border border-md-outline text-label-large font-medium text-md-primary"
              >
                Ahora no
              </button>
            )}
            <div className="mt-0.5 flex items-center justify-center gap-4">
              {phase !== 'working' && phase !== 'done' && (
                <button
                  type="button"
                  onClick={onSkip}
                  className="inline-flex h-10 items-center px-2 text-label-medium text-md-on-surface-variant hover:text-md-on-surface"
                >
                  Omitir versión
                </button>
              )}
              <button
                type="button"
                onClick={() => openUrl(info.htmlUrl)}
                className="inline-flex h-10 items-center gap-1.5 px-2 text-label-medium text-md-on-surface-variant hover:text-md-primary"
              >
                <ExternalLink size={14} /> Ver en GitHub
              </button>
            </div>
          </>
        ) : (
          <div className="flex items-center justify-between gap-3">
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => openUrl(info.htmlUrl)}
                className="m3-state-layer inline-flex h-10 items-center gap-1.5 rounded-full px-3 text-label-medium text-md-on-surface-variant hover:text-md-primary"
              >
                <ExternalLink size={14} /> GitHub
              </button>
              {phase !== 'working' && phase !== 'done' && (
                <button
                  type="button"
                  onClick={onSkip}
                  className="m3-state-layer inline-flex h-10 items-center rounded-full px-3 text-label-medium text-md-on-surface-variant hover:text-md-on-surface"
                >
                  Omitir versión
                </button>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-2.5">
              {phase !== 'working' && phase !== 'done' && (
                <button
                  type="button"
                  onPointerDown={m3Ripple}
                  onClick={onClose}
                  className="m3-state-layer inline-flex h-10 items-center justify-center rounded-full border border-md-outline px-5 text-label-large font-medium text-md-primary"
                >
                  Ahora no
                </button>
              )}
              <PrimaryAction phase={phase} info={info} onInstall={install} onClose={onClose} />
            </div>
          </div>
        )}
      </div>
    </div>
  );

  if (isMobile) {
    return <div className="fixed inset-0 z-[80] flex flex-col bg-md-surface">{content}</div>;
  }

  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center p-6">
      <div className="absolute inset-0 animate-fade-in bg-md-scrim/60" onClick={() => !busy && onClose()} />
      {content}
    </div>
  );
}

function resultTitle(r: UpdateInstallResult): string {
  switch (r.action) {
    case 'relaunched':
      return 'Actualizado · reiniciando Kaniyomi';
    case 'installer-launched':
      return 'Instalador abierto';
    case 'android-installer':
      return 'Confirma la instalación en Android';
    default:
      return 'Descarga completada';
  }
}

function PrimaryAction({
  phase,
  info,
  onInstall,
  onClose,
  full,
}: {
  phase: Phase;
  info: UpdateInfo;
  onInstall: () => void;
  onClose: () => void;
  full?: boolean;
}) {
  const base = cn(
    'm3-state-layer inline-flex items-center justify-center gap-2 rounded-full bg-md-primary text-label-large font-medium text-md-on-primary disabled:opacity-50',
    full ? 'h-12 w-full px-6' : 'h-10 px-6',
  );

  if (phase === 'done') {
    return (
      <button type="button" onPointerDown={m3Ripple} onClick={onClose} className={base}>
        <CircleCheck size={18} className="shrink-0" />
        Listo
      </button>
    );
  }
  if (!info.assetUrl) {
    return (
      <button type="button" onPointerDown={m3Ripple} onClick={() => openUrl(info.htmlUrl)} className={base}>
        <ExternalLink size={18} className="shrink-0" />
        Descargar desde GitHub
      </button>
    );
  }
  return (
    <button type="button" onPointerDown={m3Ripple} disabled={phase === 'working'} onClick={onInstall} className={base}>
      {phase === 'working' ? (
        <LoaderCircle size={18} className="shrink-0 animate-spin" />
      ) : (
        <Download size={18} className="shrink-0" />
      )}
      {phase === 'working' ? 'Actualizando…' : phase === 'error' ? 'Reintentar' : 'Descargar e instalar'}
    </button>
  );
}

/* ───────────── M3 Release Notes Markdown Renderer ───────────── */

function stripLeadingEmoji(text: string): string {
  return text.replace(/^[\p{Extended_Pictographic}\uFE0F\u200D]+\s*/gu, '').trim();
}

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\)|\*[^*\s][^*]*\*)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('**')) {
      out.push(
        <strong key={k++} className="font-medium text-md-on-surface">
          {tok.slice(2, -2)}
        </strong>,
      );
    } else if (tok.startsWith('`')) {
      out.push(
        <code
          key={k++}
          className="rounded-md bg-md-surface-container-high px-1.5 py-0.5 font-mono text-[12px] text-md-on-surface"
        >
          {tok.slice(1, -1)}
        </code>,
      );
    } else if (tok.startsWith('[')) {
      const lm = tok.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (lm) {
        const href = lm[2];
        out.push(
          <button
            key={k++}
            type="button"
            onClick={() => /^https?:\/\//i.test(href) && openUrl(href)}
            className="font-medium text-md-primary underline decoration-md-primary/40 underline-offset-2 hover:decoration-md-primary"
          >
            {lm[1]}
          </button>,
        );
      }
    } else if (tok.startsWith('*')) {
      out.push(
        <em key={k++} className="italic text-md-on-surface">
          {tok.slice(1, -1)}
        </em>,
      );
    }
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

const CALLOUT_LABELS: Record<string, string> = {
  NOTE: 'Nota',
  IMPORTANT: 'Importante',
  WARNING: 'Aviso',
  CAUTION: 'Precaución',
  TIP: 'Consejo',
};

function parseTableRow(line: string): string[] {
  return line
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((c) => c.trim());
}

function ReleaseNotes({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  const lines = text.replace(/\r/g, '').split('\n');
  let i = 0;

  while (i < lines.length) {
    const trimmed = lines[i].trim();
    if (!trimmed) {
      i++;
      continue;
    }

    if (/^(-{3,}|\*{3,})$/.test(trimmed)) {
      blocks.push(<hr key={`hr-${blocks.length}`} className="my-2 border-md-outline-variant/60" />);
      i++;
      continue;
    }

    const heading = trimmed.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const level = heading[1].length;
      const cleanTitle = stripLeadingEmoji(heading[2]) || heading[2];
      blocks.push(
        <h3
          key={`h-${blocks.length}`}
          className={cn(
            'font-medium text-md-on-surface',
            blocks.length > 0 ? 'mt-5' : 'mt-0',
            level <= 2 ? 'text-title-medium' : 'text-[15px]',
          )}
        >
          {inline(cleanTitle)}
        </h3>,
      );
      i++;
      continue;
    }

    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      const first = quoteLines[0] ?? '';
      const alertMatch = first.match(/^\[!(NOTE|IMPORTANT|WARNING|CAUTION|TIP)\]$/i);
      const alertKey = alertMatch ? alertMatch[1].toUpperCase() : null;
      const bodyLines = alertMatch ? quoteLines.slice(1) : quoteLines;
      const isWarn = alertKey === 'WARNING' || alertKey === 'CAUTION';

      blocks.push(
        <aside
          key={`q-${blocks.length}`}
          className={cn(
            'rounded-2xl border px-4 py-3.5',
            isWarn
              ? 'border-md-error/30 bg-md-error-container/50 text-md-on-error-container'
              : 'border-md-outline-variant/70 bg-md-surface-container-low text-md-on-surface',
          )}
        >
          {alertKey && (
            <div className="mb-1.5 flex items-center gap-1.5 text-label-medium font-medium text-md-primary">
              {isWarn ? <TriangleAlert size={14} className="text-md-error" /> : <Info size={14} />}
              <span className={isWarn ? 'text-md-error' : undefined}>{CALLOUT_LABELS[alertKey] ?? alertKey}</span>
            </div>
          )}
          <div className="flex flex-col gap-1.5 text-body-medium leading-relaxed text-md-on-surface-variant">
            {bodyLines
              .filter((l) => l.trim().length > 0)
              .map((l, idx) => (
                <p key={idx}>{inline(l)}</p>
              ))}
          </div>
        </aside>,
      );
      continue;
    }

    if (trimmed.startsWith('|') && i + 1 < lines.length && /^\|?\s*:?-{2,}/.test(lines[i + 1].trim())) {
      const headers = parseTableRow(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        rows.push(parseTableRow(lines[i].trim()));
        i++;
      }
      blocks.push(
        <div key={`tbl-${blocks.length}`} className="overflow-x-auto rounded-2xl border border-md-outline-variant/70">
          <table className="w-full border-collapse text-left text-body-small">
            <thead>
              <tr className="border-b border-md-outline-variant/70 bg-md-surface-container-low text-md-on-surface">
                {headers.map((h, ci) => (
                  <th key={ci} className="px-3 py-2 font-medium">
                    {inline(h)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri} className="border-b border-md-outline-variant/40 last:border-b-0 text-md-on-surface-variant">
                  {r.map((cell, ci) => (
                    <td key={ci} className="px-3 py-2 align-top">
                      {inline(cell)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }

    if (/^([-*+]|\d+[.)])\s+/.test(trimmed)) {
      const items: string[] = [];
      while (i < lines.length) {
        const cur = lines[i].trim();
        const bullet = cur.match(/^[-*+]\s+(.*)$/) ?? cur.match(/^\d+[.)]\s+(.*)$/);
        if (!bullet) break;
        items.push(bullet[1]);
        i++;
      }
      blocks.push(
        <ul key={`ul-${blocks.length}`} className="flex flex-col gap-2">
          {items.map((li, idx) => (
            <li key={idx} className="flex gap-2.5 text-body-medium leading-[1.55] text-md-on-surface-variant">
              <span className="mt-[9px] size-1.5 shrink-0 rounded-full bg-md-primary" aria-hidden="true" />
              <span className="min-w-0">{inline(li)}</span>
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    blocks.push(
      <p key={`p-${blocks.length}`} className="text-body-medium leading-[1.55] text-md-on-surface-variant">
        {inline(trimmed)}
      </p>,
    );
    i++;
  }

  return <div className="flex flex-col gap-2.5">{blocks}</div>;
}
