import { useEffect, useState, type ReactNode } from 'react';
import {
  ArrowRight,
  CalendarDays,
  CircleCheck,
  Download,
  ExternalLink,
  HardDrive,
  ShieldAlert,
  ShieldCheck,
  TriangleAlert,
  X,
} from 'lucide-react';
import type { UpdateInfo, UpdateInstallResult, UpdateProgressEvent } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { cn } from '@/lib/cn';
import { Button, CrabMark, IconButton, Pill } from './ui';

type Phase = 'idle' | 'working' | 'done' | 'error';

const STAGE_LABEL: Record<UpdateProgressEvent['stage'], string> = {
  downloading: 'Descargando…',
  verifying: 'Verificando firma / SHA-256…',
  installing: 'Instalando…',
  ready: 'Listo',
  error: 'Error',
};

export function formatBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return '—';
  const mb = bytes / (1024 * 1024);
  if (mb >= 1) return `${mb.toFixed(mb >= 100 ? 0 : 1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatPublished(iso?: string): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('es', { day: 'numeric', month: 'short', year: 'numeric' });
}

const openUrl = (url: string) => api().openExternalUrl(url).catch(() => window.open(url, '_blank', 'noopener'));

/** Mihon / Aniyomi-style «Nueva versión disponible» dialog (bottom sheet on mobile). */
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
  // Like Escape: a download in progress keeps the dialog, and the press goes no further.
  useBackHandler(true, BACK_PRIORITY.MODAL, () => {
    if (!busy) onClose();
    return true;
  });

  // Live progress from the Rust core (re-dispatched by the bridge as a DOM event).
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

  return (
    <div className={cn('fixed inset-0 z-[80] flex justify-center', isMobile ? 'items-end' : 'items-center p-6')}>
      <div className="absolute inset-0 animate-fade-in bg-black/75 backdrop-blur-sm" onClick={() => !busy && onClose()} />
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="k-update-title"
        className={cn(
          'relative flex w-full flex-col overflow-hidden border border-line bg-panel shadow-float',
          isMobile
            ? 'max-h-[92dvh] animate-sheet-up rounded-t-[28px] border-b-0 pb-[env(safe-area-inset-bottom)]'
            : 'max-h-[88vh] max-w-[540px] animate-fade-up rounded-2xl',
        )}
      >
        {isMobile && <span className="mx-auto mt-2.5 h-1 w-9 shrink-0 rounded-full bg-white/15" aria-hidden />}

        {/* Header */}
        <div className="relative shrink-0 overflow-hidden px-5 pt-5 pb-4 sm:px-6">
          <div className="k-seigaiha pointer-events-none absolute inset-0 opacity-60 [mask-image:linear-gradient(to_bottom,black,transparent)]" />
          <div className="pointer-events-none absolute -top-16 -right-10 size-48 rounded-full bg-crab/15 blur-3xl" />
          {!busy && (
            <IconButton icon={X} label="Cerrar" onClick={onClose} className="absolute top-3 right-3" />
          )}
          <div className="relative flex items-center gap-4">
            <div className="relative flex size-14 shrink-0 items-center justify-center rounded-2xl border border-crab/25 bg-gradient-to-br from-[#2a1a10] to-[#160f0b] shadow-[0_10px_30px_-12px_rgb(255_106_26/0.6)]">
              <div className="absolute inset-0 rounded-2xl bg-crab/10 blur-md" />
              <CrabMark className="relative size-10" />
            </div>
            <div className="flex min-w-0 flex-col gap-0.5 pr-8">
              <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.16em] text-crab/80">Actualización · 更新</span>
              <h2 id="k-update-title" className="font-display text-[20px] font-semibold leading-tight text-bone">
                Nueva versión disponible
              </h2>
              {info.releaseName && <span className="truncate text-[12.5px] text-muted">{info.releaseName}</span>}
            </div>
          </div>

          <div className="relative mt-4 flex flex-wrap items-center gap-2">
            <span className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-crab/30 bg-crab/10 px-2.5 font-mono text-[12px] font-semibold">
              <span className="text-muted">v{info.currentVersion}</span>
              <ArrowRight size={12} className="text-crab" />
              <span className="text-glow">v{info.latestVersion}</span>
            </span>
            {info.signed ? (
              <Pill tone="jade" icon={ShieldCheck}>
                Firmado
              </Pill>
            ) : null}
            {info.sha256 ? (
              <Pill tone={info.signed ? 'neutral' : 'jade'} mono icon={info.signed ? undefined : ShieldCheck}>
                SHA-256
              </Pill>
            ) : null}
            {!info.signed && !info.sha256 && (
              <Pill tone="amber" icon={ShieldAlert}>
                Sin verificación
              </Pill>
            )}
          </div>

          <div className="relative mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-faint">
            {published && (
              <span className="flex items-center gap-1.5">
                <CalendarDays size={13} /> {published}
              </span>
            )}
            {info.sizeBytes ? (
              <span className="flex items-center gap-1.5">
                <HardDrive size={13} /> {formatBytes(info.sizeBytes)}
              </span>
            ) : null}
            {info.assetName && <span className="min-w-0 max-w-full truncate font-mono text-[11px]">{info.assetName}</span>}
          </div>
        </div>

        {/* Release notes */}
        <div className="k-scroll min-h-0 flex-1 overflow-y-auto border-y border-line bg-canvas/50 px-5 py-4 sm:px-6">
          <span className="mb-2 block text-[10.5px] font-semibold uppercase tracking-[0.16em] text-faint">Notas de la versión</span>
          {info.releaseNotes?.trim() ? (
            <ReleaseNotes text={info.releaseNotes} />
          ) : (
            <p className="text-[13px] italic text-faint">Esta versión no incluye notas.</p>
          )}
        </div>

        {/* Progress / result */}
        {phase !== 'idle' && (
          <div className="shrink-0 px-5 pt-4 sm:px-6" aria-live="polite">
            {phase === 'working' && (
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between text-[12.5px]">
                  <span className="font-semibold text-bone">{STAGE_LABEL[progress?.stage ?? 'downloading']}</span>
                  <span className="font-mono text-faint tabular-nums">{percent}%</span>
                </div>
                <div className="h-2 overflow-hidden rounded-full bg-white/10">
                  <div
                    className={cn(
                      'h-full rounded-full bg-gradient-to-r from-crab to-glow transition-[width] duration-300',
                      progress?.stage !== 'downloading' && 'animate-pulse',
                    )}
                    style={{ width: `${progress?.stage === 'downloading' ? percent : 100}%` }}
                  />
                </div>
                <span className="font-mono text-[11.5px] text-faint tabular-nums">
                  {formatBytes(progress?.downloaded)} / {formatBytes(total)}
                  {progress?.message ? ` · ${progress.message}` : ''}
                </span>
              </div>
            )}
            {phase === 'done' && result && (
              <div className="flex items-start gap-3 rounded-xl border border-jade/25 bg-jade/[0.06] px-3.5 py-3">
                <CircleCheck size={18} className="mt-0.5 shrink-0 text-jade" />
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-[13px] font-semibold text-bone">{resultTitle(result)}</span>
                  <span className="text-[12.5px] leading-relaxed text-muted">{result.message}</span>
                  {result.filePath && <span className="truncate font-mono text-[11px] text-faint">{result.filePath}</span>}
                </div>
              </div>
            )}
            {phase === 'error' && (
              <div className="flex items-start gap-3 rounded-xl border border-danger/25 bg-danger/[0.06] px-3.5 py-3">
                <TriangleAlert size={18} className="mt-0.5 shrink-0 text-danger" />
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-[13px] font-semibold text-bone">No se pudo actualizar</span>
                  <span className="break-words font-mono text-[11.5px] leading-relaxed text-muted">{error}</span>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Actions */}
        <div
          className={cn(
            'flex shrink-0 gap-2 px-5 pt-4 pb-5 sm:px-6',
            isMobile ? 'flex-col' : 'flex-wrap items-center',
          )}
        >
          {isMobile ? (
            <>
              <PrimaryAction phase={phase} info={info} onInstall={install} onClose={onClose} full />
              {phase !== 'working' && phase !== 'done' && (
                <div className="grid grid-cols-2 gap-2">
                  <Button variant="secondary" size="lg" onClick={onClose}>
                    Más tarde
                  </Button>
                  <Button variant="ghost" size="lg" onClick={onSkip}>
                    Omitir versión
                  </Button>
                </div>
              )}
              <button
                type="button"
                onClick={() => openUrl(info.htmlUrl)}
                className="mx-auto mt-1 flex h-9 items-center gap-1.5 text-[12.5px] text-faint hover:text-glow"
              >
                <ExternalLink size={13} /> Ver en GitHub
              </button>
            </>
          ) : (
            <>
              <Button variant="ghost" size="sm" icon={ExternalLink} onClick={() => openUrl(info.htmlUrl)}>
                Ver en GitHub
              </Button>
              <div className="flex-1" />
              {phase !== 'working' && phase !== 'done' && (
                <>
                  <Button variant="ghost" onClick={onSkip}>
                    Omitir esta versión
                  </Button>
                  <Button variant="secondary" onClick={onClose}>
                    Más tarde
                  </Button>
                </>
              )}
              <PrimaryAction phase={phase} info={info} onInstall={install} onClose={onClose} />
            </>
          )}
        </div>
      </div>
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
  const size = full ? 'lg' : 'md';
  const cls = full ? 'w-full' : undefined;
  if (phase === 'done') {
    return (
      <Button variant="primary" size={size} className={cls} icon={CircleCheck} onClick={onClose}>
        Listo
      </Button>
    );
  }
  if (!info.assetUrl) {
    return (
      <Button variant="primary" size={size} className={cls} icon={ExternalLink} onClick={() => openUrl(info.htmlUrl)}>
        Descargar desde GitHub
      </Button>
    );
  }
  return (
    <Button variant="primary" size={size} className={cls} icon={Download} loading={phase === 'working'} onClick={onInstall}>
      {phase === 'working' ? 'Actualizando…' : phase === 'error' ? 'Reintentar' : 'Descargar e instalar'}
    </Button>
  );
}

/* ───────────── Lightweight Markdown (headings, lists, bold, code, links) ───────────── */

function inline(text: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('**')) {
      out.push(
        <strong key={k++} className="font-semibold text-bone">
          {tok.slice(2, -2)}
        </strong>,
      );
    } else if (tok.startsWith('`')) {
      out.push(
        <code key={k++} className="rounded bg-white/[0.06] px-1 font-mono text-[11.5px] text-glow">
          {tok.slice(1, -1)}
        </code>,
      );
    } else {
      const lm = tok.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      if (lm) {
        const href = lm[2];
        out.push(
          <button
            key={k++}
            type="button"
            onClick={() => /^https?:\/\//i.test(href) && openUrl(href)}
            className="font-medium text-glow underline decoration-crab/40 underline-offset-2 hover:text-crab"
          >
            {lm[1]}
          </button>,
        );
      }
    }
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function ReleaseNotes({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  let list: string[] = [];
  const flush = () => {
    if (!list.length) return;
    const items = list;
    list = [];
    blocks.push(
      <ul key={`ul-${blocks.length}`} className="flex flex-col gap-1.5">
        {items.map((li, i) => (
          <li key={i} className="flex gap-2.5 text-[13px] leading-relaxed text-muted">
            <span className="mt-[7px] size-1.5 shrink-0 rounded-full bg-crab/80" />
            <span className="min-w-0">{inline(li)}</span>
          </li>
        ))}
      </ul>,
    );
  };
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    const bullet = line.match(/^[-*+]\s+(.*)$/) ?? line.match(/^\d+[.)]\s+(.*)$/);
    if (bullet) {
      list.push(bullet[1]);
      continue;
    }
    flush();
    if (!line) continue;
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      const level = heading[1].length;
      blocks.push(
        <h4
          key={`h-${blocks.length}`}
          className={cn(
            'font-display font-semibold text-bone',
            level <= 2 ? 'mt-1 text-[14.5px]' : 'text-[13px] text-bone/90',
          )}
        >
          {inline(heading[2])}
        </h4>,
      );
      continue;
    }
    if (/^(-{3,}|\*{3,})$/.test(line)) {
      blocks.push(<hr key={`hr-${blocks.length}`} className="border-line" />);
      continue;
    }
    blocks.push(
      <p key={`p-${blocks.length}`} className="text-[13px] leading-relaxed text-muted">
        {inline(line)}
      </p>,
    );
  }
  flush();
  return <div className="flex flex-col gap-2.5">{blocks}</div>;
}
