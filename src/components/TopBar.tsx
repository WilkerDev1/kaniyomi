import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, BookOpen, Clapperboard, CornerDownLeft, Keyboard, Layers, Search, X } from 'lucide-react';
import { useApp, type ModeFilter } from '@/context/AppContext';
import { useDismiss } from '@/lib/hooks';
import { cn } from '@/lib/cn';
import { NAV_ITEMS } from './NavRail';
import { CrabMark, IconButton, Kbd, Segmented } from './ui';

const SHORTCUTS: Array<{ group: string; items: Array<[string, string]> }> = [
  {
    group: 'Global',
    items: [
      ['Ctrl K', 'Buscar en la fuente activa'],
      ['Alt 1–7', 'Cambiar de sección'],
      ['Alt M', 'Alternar modo Todo / Manga / Anime'],
      ['Esc', 'Cerrar detalle o diálogo'],
    ],
  },
  {
    group: 'Lector de manga',
    items: [
      ['← →', 'Página anterior / siguiente'],
      ['Espacio', 'Avanzar'],
      ['H', 'Mostrar / ocultar HUD'],
      ['F', 'Pantalla completa'],
    ],
  },
  {
    group: 'Reproductor',
    items: [
      ['Espacio', 'Reproducir / pausar'],
      ['← →', '±10 segundos'],
      ['M', 'Silenciar'],
      ['N / P', 'Episodio siguiente / anterior'],
    ],
  },
];

export function TopBar() {
  const { view, mode, setMode, searchInBrowse, detail, closeDetail, navigate, reader, player, isMobile } = useApp();
  const [query, setQuery] = useState('');
  const [showKeys, setShowKeys] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const keysRef = useDismiss(showKeys, () => setShowKeys(false));

  // Global shortcuts (disabled while immersive overlays are open)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (reader || player) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        inputRef.current?.focus();
        inputRef.current?.select();
        return;
      }
      if (e.altKey && /^[1-7]$/.test(e.key)) {
        e.preventDefault();
        navigate(NAV_ITEMS[Number(e.key) - 1].key);
        return;
      }
      if (e.altKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        setMode(mode === 'all' ? 'manga' : mode === 'manga' ? 'anime' : 'all');
        return;
      }
      if (e.key === 'Escape' && detail && document.activeElement?.tagName !== 'INPUT') {
        closeDetail();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [reader, player, navigate, mode, setMode, detail, closeDetail]);

  const current = NAV_ITEMS.find((n) => n.key === view);

  if (isMobile) {
    return (
      <MobileTopBar
        title={current?.label ?? 'Kaniyomi'}
        mode={mode}
        setMode={setMode}
        onSearch={(q) => searchInBrowse(q)}
      />
    );
  }

  return (
    <div className="relative z-20 flex h-15 shrink-0 items-center gap-4 border-b border-line bg-canvas/85 px-6 backdrop-blur-xl">
      <div className="hidden min-w-[120px] items-center gap-2 xl:flex">
        <span className="font-display text-[15px] font-semibold text-bone">{current?.label}</span>
        {detail && <span className="text-sm text-faint">/ Detalle</span>}
      </div>

      <form
        className="flex-1"
        onSubmit={(e) => {
          e.preventDefault();
          const q = query.trim();
          if (q) searchInBrowse(q);
          inputRef.current?.blur();
        }}
      >
        <label className="group flex h-9.5 max-w-[520px] items-center gap-2.5 rounded-xl border border-line bg-panel px-3.5 transition-colors focus-within:border-crab/55 focus-within:bg-card hover:border-line-strong">
          <Search size={15} className="text-faint group-focus-within:text-crab" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                setQuery('');
                inputRef.current?.blur();
              }
            }}
            placeholder="Buscar manga o anime en la fuente activa…"
            className="min-w-0 flex-1 bg-transparent text-sm text-bone placeholder:text-faint focus:outline-none"
          />
          {query ? (
            <span className="flex items-center gap-1 text-[11px] text-faint">
              <CornerDownLeft size={12} /> buscar
            </span>
          ) : (
            <Kbd>Ctrl K</Kbd>
          )}
        </label>
      </form>

      <div className="flex items-center gap-2.5">
        <span className="hidden text-[11px] font-semibold uppercase tracking-[0.14em] text-faint lg:inline">Modo</span>
        <Segmented<ModeFilter>
          value={mode}
          onChange={setMode}
          options={[
            { value: 'all', label: 'Todo', icon: Layers },
            { value: 'manga', label: 'Manga', icon: BookOpen },
            { value: 'anime', label: 'Anime', icon: Clapperboard },
          ]}
        />
      </div>

      <div ref={keysRef} className="relative">
        <button
          onClick={() => setShowKeys((s) => !s)}
          className={cn(
            'flex size-9.5 items-center justify-center rounded-xl border transition-colors',
            showKeys ? 'border-crab/50 bg-crab/10 text-glow' : 'border-line bg-panel text-muted hover:text-bone',
          )}
          title="Atajos de teclado"
          aria-label="Atajos de teclado"
        >
          <Keyboard size={16} />
        </button>
        {showKeys && (
          <div className="absolute top-12 right-0 w-[340px] animate-fade-up rounded-2xl border border-line bg-panel p-4 shadow-float">
            <div className="mb-3 flex items-center justify-between">
              <span className="font-display text-sm font-semibold text-bone">Atajos de teclado</span>
              <span className="text-[11px] text-faint">ショートカット</span>
            </div>
            <div className="flex flex-col gap-4">
              {SHORTCUTS.map((g) => (
                <div key={g.group} className="flex flex-col gap-1.5">
                  <span className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-crab/80">{g.group}</span>
                  {g.items.map(([k, d]) => (
                    <div key={k + d} className="flex items-center justify-between gap-3 text-[13px]">
                      <span className="text-muted">{d}</span>
                      <Kbd>{k}</Kbd>
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** Compact Mihon / Aniyomi top app bar: section title, type filter and an expanding search field. */
function MobileTopBar({
  title,
  mode,
  setMode,
  onSearch,
}: {
  title: string;
  mode: ModeFilter;
  setMode: (m: ModeFilter) => void;
  onSearch: (query: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  if (open) {
    return (
      <form
        className="relative z-20 flex h-14 shrink-0 items-center gap-1 border-b border-line bg-canvas/95 px-1.5 backdrop-blur-xl"
        onSubmit={(e) => {
          e.preventDefault();
          const q = query.trim();
          if (q) onSearch(q);
          inputRef.current?.blur();
          setOpen(false);
        }}
      >
        <IconButton icon={ArrowLeft} label="Cerrar búsqueda" size={20} className="size-11 rounded-full!" type="button" onClick={() => setOpen(false)} />
        <input
          ref={inputRef}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') setOpen(false);
          }}
          enterKeyHint="search"
          placeholder="Buscar en la fuente activa…"
          className="h-11 min-w-0 flex-1 bg-transparent px-1 text-[15px] text-bone placeholder:text-faint focus:outline-none"
        />
        {query && (
          <IconButton icon={X} label="Limpiar" size={18} className="size-11 rounded-full!" type="button" onClick={() => setQuery('')} />
        )}
      </form>
    );
  }

  return (
    <div className="relative z-20 flex h-14 shrink-0 items-center gap-2 border-b border-line bg-canvas/95 pr-1.5 pl-4 backdrop-blur-xl">
      <CrabMark className="size-7 shrink-0" />
      <span className="min-w-0 flex-1 truncate font-display text-[18px] font-semibold text-bone">{title}</span>
      <div role="tablist" aria-label="Tipo de contenido" className="flex shrink-0 items-center gap-0.5 rounded-full border border-line bg-panel p-0.5">
        {(
          [
            { value: 'all', label: 'Todo', icon: Layers },
            { value: 'manga', label: 'Manga', icon: BookOpen },
            { value: 'anime', label: 'Anime', icon: Clapperboard },
          ] as const
        ).map((opt) => {
          const on = mode === opt.value;
          const Icon = opt.icon;
          return (
            <button
              key={opt.value}
              type="button"
              role="tab"
              aria-selected={on}
              aria-label={opt.label}
              title={opt.label}
              onClick={() => setMode(opt.value)}
              className={cn(
                'flex h-9 w-10 items-center justify-center rounded-full transition-colors',
                on ? 'bg-crab/15 text-crab' : 'text-muted active:bg-white/[0.06]',
              )}
            >
              <Icon size={17} strokeWidth={on ? 2.3 : 1.9} />
            </button>
          );
        })}
      </div>
      <IconButton icon={Search} label="Buscar" size={20} className="size-11 rounded-full!" onClick={() => setOpen(true)} />
    </div>
  );
}
