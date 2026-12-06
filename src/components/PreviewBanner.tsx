import { useState } from 'react';
import { MonitorPlay, X } from 'lucide-react';
import { useApp } from '@/context/AppContext';

/** Shown when `window.kaniyomi` is missing (plain-browser Vite preview). */
export function PreviewBanner() {
  const [hidden, setHidden] = useState(false);
  const { isMobile } = useApp();
  if (hidden) return null;
  if (isMobile) {
    return (
      <div className="relative flex shrink-0 items-center gap-2.5 border-b border-amber/20 bg-amber/[0.07] px-4 text-[11.5px]">
        <MonitorPlay size={13} className="shrink-0 text-amber" />
        <p className="min-w-0 flex-1 truncate text-muted">
          <span className="font-semibold text-bone">Vista previa web</span> · datos de demostración
        </p>
        <button onClick={() => setHidden(true)} className="-mr-3 flex size-11 shrink-0 items-center justify-center rounded-full text-faint sm:size-8" aria-label="Ocultar aviso">
          <X size={14} />
        </button>
      </div>
    );
  }
  return (
    <div className="relative flex shrink-0 items-center gap-3 border-b border-amber/20 bg-gradient-to-r from-amber/[0.09] via-amber/[0.04] to-transparent px-6 py-2 text-[12.5px]">
      <MonitorPlay size={15} className="shrink-0 text-amber" />
      <p className="flex-1 text-muted">
        <span className="font-semibold text-bone">Vista previa web.</span> El puente de escritorio{' '}
        <code className="rounded bg-white/5 px-1 font-mono text-[11.5px] text-glow">window.kaniyomi</code> no está disponible: se
        usan datos de demostración en memoria. Ejecuta <code className="rounded bg-white/5 px-1 font-mono text-[11.5px] text-glow">npm run dev</code>{' '}
        para la app completa con extensiones reales.
      </p>
      <button onClick={() => setHidden(true)} className="-my-1 -mr-2 flex size-11 shrink-0 items-center justify-center rounded-full text-faint hover:text-bone sm:size-8" aria-label="Ocultar aviso">
        <X size={14} />
      </button>
    </div>
  );
}
