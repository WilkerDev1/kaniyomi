import { useEffect, useState, type ReactNode } from 'react';
import { Keyboard, Puzzle, Settings } from 'lucide-react';
import { useApp, type ModeFilter, type ViewKey } from '@/context/AppContext';
import { IconFilterList, M3Dialog, M3Menu, M3TopAppBar, NAV_RAIL_IDS, useNavDestinations } from './m3';
import { Kbd } from './ui';

const SHORTCUTS: Array<{ group: string; items: Array<[string, string]> }> = [
  {
    group: 'Global',
    items: [
      ['Ctrl K', 'Buscar en la fuente activa'],
      [`Alt 1–${NAV_RAIL_IDS.length}`, 'Cambiar de sección'],
      ['Alt M', 'Alternar Todo / Manga / Anime'],
      ['Esc', 'Cerrar detalle o diálogo'],
    ],
  },
  {
    group: 'Lector de manga',
    items: [
      ['← →', 'Página anterior / siguiente'],
      ['Espacio', 'Avanzar'],
      ['H', 'Mostrar / ocultar controles'],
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

const TITLES: Partial<Record<ViewKey, string>> = {
  browse: 'Explorar',
  extensions: 'Extensiones',
  studio: 'Taller Dev',
  history: 'Historial',
  social: 'Comunidad',
  settings: 'Ajustes',
  more: 'Más',
};
const LIBRARY_TITLE: Record<ModeFilter, string> = { all: 'Biblioteca', manga: 'Manga', anime: 'Anime' };
/** Views whose list honors the Todo / Manga / Anime filter. */
const FILTERABLE = new Set<ViewKey>(['library', 'browse', 'history', 'extensions']);
const MODES: Array<{ value: ModeFilter; label: string }> = [
  { value: 'all', label: 'Todo' },
  { value: 'manga', label: 'Manga' },
  { value: 'anime', label: 'Anime' },
];

export interface TopBarProps {
  /** Overrides the title derived from the current view. */
  title?: ReactNode;
  /** Extra `M3IconButton`s between search and the overflow menu. */
  actions?: ReactNode;
  /**
   * For views that draw their own `M3TopAppBar`. Keep `TopBar` mounted with `hidden` instead of
   * removing it: the global shortcuts stay alive, and Ctrl+K still brings up its search field.
   */
  hidden?: boolean;
}

/** App-level top bar: title, search, type filter and overflow. Also owns the global shortcuts. */
export function TopBar({ title, actions, hidden }: TopBarProps) {
  const { view, mode, setMode, searchInBrowse, detail, closeDetail, navigate, reader, player, isMobile } = useApp();
  const { select } = useNavDestinations(NAV_RAIL_IDS);
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [showKeys, setShowKeys] = useState(false);

  // Global shortcuts (disabled while immersive overlays are open)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (reader || player) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen(true);
        return;
      }
      const destination = e.altKey && /^[1-9]$/.test(e.key) ? NAV_RAIL_IDS[Number(e.key) - 1] : undefined;
      if (destination) {
        e.preventDefault();
        select(destination);
        return;
      }
      if (e.altKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        setMode(mode === 'all' ? 'manga' : mode === 'manga' ? 'anime' : 'all');
        return;
      }
      if (e.key === 'Escape' && detail && document.activeElement?.tagName !== 'INPUT') closeDetail();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const closeSearch = () => {
    setSearchOpen(false);
    setQuery('');
  };

  return (
    <>
      {(!hidden || searchOpen) && (
        <M3TopAppBar
          title={title ?? (view === 'library' ? LIBRARY_TITLE[mode] : (TITLES[view] ?? 'Kaniyomi'))}
          onBack={detail ? closeDetail : isMobile && (view === 'settings' || view === 'extensions') ? () => navigate('more') : undefined}
          search={{
            open: searchOpen,
            value: query,
            onChange: setQuery,
            onOpen: () => setSearchOpen(true),
            onClose: closeSearch,
            onSubmit: (q) => {
              if (q) searchInBrowse(q);
              closeSearch();
            },
            placeholder: 'Buscar en la fuente activa…',
          }}
          actions={
            <>
              {FILTERABLE.has(view) && !detail && (
                <M3Menu
                  icon={IconFilterList}
                  label="Filtrar por tipo"
                  active={mode !== 'all' && view !== 'library'}
                  items={MODES.map((m) => ({ id: m.value, label: m.label, checked: mode === m.value, onSelect: () => setMode(m.value) }))}
                />
              )}
              {actions}
              {!isMobile && (
                <M3Menu
                  items={[
                    { id: 'extensions', label: 'Extensiones', icon: Puzzle, onSelect: () => navigate('extensions') },
                    { id: 'settings', label: 'Ajustes', icon: Settings, onSelect: () => navigate('settings') },
                    { id: 'keys', label: 'Atajos de teclado', icon: Keyboard, onSelect: () => setShowKeys(true) },
                  ]}
                />
              )}
            </>
          }
        />
      )}
      <M3Dialog
        open={showKeys}
        onClose={() => setShowKeys(false)}
        title="Atajos de teclado"
        actions={[{ label: 'Cerrar', onClick: () => setShowKeys(false) }]}
      >
        <div className="flex flex-col gap-5">
          {SHORTCUTS.map((g) => (
            <section key={g.group} className="flex flex-col gap-2">
              <h3 className="text-title-small text-md-primary">{g.group}</h3>
              {g.items.map(([keys, what]) => (
                <div key={keys + what} className="flex items-center justify-between gap-4">
                  <span>{what}</span>
                  <Kbd className="shrink-0">{keys}</Kbd>
                </div>
              ))}
            </section>
          ))}
        </div>
      </M3Dialog>
    </>
  );
}
