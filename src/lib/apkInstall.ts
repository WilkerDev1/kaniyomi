import { useEffect, useState } from 'react';
import type { ApkInstallProgress } from '@shared/types';

const STAGES: Array<ApkInstallProgress['stage']> = ['download', 'verify', 'load'];

/** Both amounts in the unit of the total: many extensions weigh less than 1 MB. */
function amount(received: number, total: number): string {
  const [unit, size, digits] = total >= 1e6 ? (['MB', 1e6, 1] as const) : (['kB', 1e3, 0] as const);
  const format = (bytes: number) => (bytes / size).toLocaleString('es', { minimumFractionDigits: digits, maximumFractionDigits: digits });
  return `${format(Math.min(received, total))} de ${format(total)} ${unit}`;
}

function describe({ stage, received = 0, total }: ApkInstallProgress): string {
  switch (stage) {
    case 'download':
      return total ? `Descargando ${amount(received, total)}` : 'Descargando…';
    case 'verify':
      return 'Verificando la firma…';
    case 'load':
      return 'Cargando las fuentes…';
  }
}

/** What an ongoing `installApkExtension` of `pkg` is doing, in words; null until it says so. */
export function useApkInstallStage(pkg: string | undefined, active: boolean): string | null {
  const [progress, setProgress] = useState<ApkInstallProgress | null>(null);
  useEffect(() => {
    if (!active || !pkg) return;
    const onProgress = (e: Event) => {
      const next = (e as CustomEvent<ApkInstallProgress>).detail;
      if (next?.pkg !== pkg) return;
      // The download is reported by the Rust core and the rest by the Kotlin plugin: a late event must not go back.
      setProgress((last) => (last && STAGES.indexOf(next.stage) < STAGES.indexOf(last.stage) ? last : next));
    };
    window.addEventListener('kaniyomi:apk-install-progress', onProgress);
    return () => {
      window.removeEventListener('kaniyomi:apk-install-progress', onProgress);
      setProgress(null);
    };
  }, [pkg, active]);
  return progress && describe(progress);
}
