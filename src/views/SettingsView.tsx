/**
 * Ajustes, with Aniyomi's structure: a main list, one screen per section and a search across every
 * preference. Wide windows show the list and the section side by side.
 *
 * Screens live in `./settings/*`; see `./settings/model.tsx` to add a preference.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { CircleHelp, Search, X } from 'lucide-react';
import type { AppSettings } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api } from '@/lib/api';
import { log } from '@/lib/diagnostics';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { useAsync } from '@/lib/hooks';
import { mirrorBackendSettings, usePreferences, type Preferences } from '@/lib/preferences';
import { useSocial } from '@/lib/socialClient';
import { useM3Theme } from '@/theme/m3Themes';
import { ProfileStudio } from '@/components/social/ProfileStudio';
import { CategoriesView } from './CategoriesView';
import { DownloadsView } from './DownloadsView';
import { MAIN_LIST, SCREENS, parentOf, toSection } from './settings';
import { HELP_URL, openUrl } from './settings/about';
import { AppBar, BarButton, Row } from './settings/kit';
import { Entries, searchSettings, type SearchHit, type SettingsCtx, type SettingsSection } from './settings/model';
import { playerScreens } from './settings/player';
import { startSettingsRuntime } from './settings/runtime';
import { startAutoSync, useSyncState } from './settings/sync';

export type { SettingsSection };

export interface SettingsViewProps {
  active?: boolean;
  /** Section to show first; changing it navigates. */
  initialSection?: SettingsSection;
  /** Leaves Ajustes. Without it, the phone layout returns to «Más». */
  onBack?: () => void;
}

startSettingsRuntime();
startAutoSync();

const WIDE = '(min-width: 940px)';
const subscribeWide = (cb: () => void) => {
  const mq = window.matchMedia(WIDE);
  mq.addEventListener('change', cb);
  return () => mq.removeEventListener('change', cb);
};

/** Path from the main list to a section: what «Atrás» walks. */
function trailTo(section: SettingsSection): SettingsSection[] {
  const trail: SettingsSection[] = [section];
  while (trail[0] !== 'main') trail.unshift(parentOf(trail[0]));
  return trail;
}

function useSettingsCtx(open: (s: SettingsSection) => void): SettingsCtx {
  const app = useApp();
  const { settings, updateSettings, toast, dataVersion } = app;
  const [prefs, setPrefs] = usePreferences();
  // Apariencia paints its previews light or dark: with «Sistema», that changes without any preference changing.
  useM3Theme();
  // Read by Sincronización while it builds its list.
  useSocial();
  useSyncState();

  useEffect(() => {
    if (settings) mirrorBackendSettings(settings);
  }, [settings]);

  const names = useAsync(async () => (await api().listCategories()).map((c) => c.name), [dataVersion]);
  const categories = useMemo(() => [...new Set(['Por defecto', ...(names.data ?? []), prefs.defaultCategory])], [names.data, prefs.defaultCategory]);

  const save = useCallback(
    async (patch: Partial<AppSettings>, message?: string) => {
      await updateSettings(patch);
      if (!message) return;
      // `updateSettings` reports its own failures and never throws: confirm before saying it worked.
      const stored = await api()
        .getSettings()
        .catch(() => null);
      if (stored && (Object.keys(patch) as Array<keyof AppSettings>).every((k) => JSON.stringify(stored[k]) === JSON.stringify(patch[k]))) toast(message, 'success');
    },
    [updateSettings, toast],
  );
  const set = useCallback((patch: Partial<Preferences>) => setPrefs(patch), [setPrefs]);

  return { prefs, set, settings, save, app, categories, open };
}

/* ───────────── panes ───────────── */

/** App bar + scrolling body; the bar tints once the body scrolls under it. */
function Pane({ title, onBack, actions, search, children }: { title: string; onBack?: () => void; actions?: ReactNode; search?: ReactNode; children: ReactNode }) {
  const [scrolled, setScrolled] = useState(false);
  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-[var(--md-surface)] text-[var(--md-on-surface)]">
      <AppBar title={title} onBack={onBack} actions={actions} scrolled={scrolled}>
        {search}
      </AppBar>
      <div className="k-scroll min-h-0 flex-1 overflow-y-auto overscroll-contain" onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 0)}>
        <div className="mx-auto w-full max-w-[840px] pb-10">{children}</div>
      </div>
    </div>
  );
}

function SearchField({ value, onChange, onClose, label }: { value: string; onChange: (v: string) => void; onClose: () => void; label: string }) {
  const ref = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={ref}
        autoFocus
        type="text"
        enterKeyHint="search"
        value={value}
        aria-label={label}
        placeholder={label}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Escape') return;
          e.stopPropagation();
          onClose();
        }}
        className="h-12 min-w-0 flex-1 bg-transparent text-[18px] text-[var(--md-on-surface)] outline-none placeholder:text-[var(--md-on-surface-variant)]"
      />
      {value && (
        <BarButton
          icon={X}
          label="Borrar la búsqueda"
          onClick={() => {
            onChange('');
            ref.current?.focus();
          }}
        />
      )}
    </>
  );
}

function Results({ hits, query, onPick }: { hits: SearchHit[]; query: string; onPick: (h: SearchHit) => void }) {
  if (!query.trim()) return <p className="px-6 py-16 text-center text-[14px] text-[var(--md-on-surface-variant)]">Escribe el nombre o la descripción de un ajuste.</p>;
  if (!hits.length) {
    return (
      <div role="status" className="flex flex-col items-center gap-4 px-6 py-16 text-center text-[var(--md-on-surface-variant)]">
        <span aria-hidden className="text-[40px] leading-none">
          (･o･;)
        </span>
        <span className="text-[14px]">No hay resultados para «{query.trim()}»</span>
      </div>
    );
  }
  return (
    <>
      {hits.map((h) => (
        <Row key={`${h.section}/${h.breadcrumb}/${h.title}`} title={h.title} subtitle={h.breadcrumb} onClick={() => onPick(h)} />
      ))}
    </>
  );
}

/* ───────────── view ───────────── */

export function SettingsView({ active = true, initialSection, onBack }: SettingsViewProps) {
  const { isMobile, navigate, settingsIntent } = useApp();
  const wideWindow = useSyncExternalStore(subscribeWide, () => window.matchMedia(WIDE).matches);
  const twoPane = wideWindow && !isMobile;

  const [stack, setStack] = useState<SettingsSection[]>(() => [initialSection ?? toSection(settingsIntent?.category) ?? 'main']);
  const [highlight, setHighlight] = useState<string | null>(null);
  const [searching, setSearching] = useState<'all' | 'player' | null>(null);
  const [query, setQuery] = useState('');

  const closeSearch = useCallback(() => {
    setSearching(null);
    setQuery('');
  }, []);
  const jump = useCallback(
    (section: SettingsSection, row: string | null = null) => {
      setStack(trailTo(section));
      setHighlight(row);
      closeSearch();
    },
    [closeSearch],
  );
  const open = useCallback(
    (section: SettingsSection) => {
      setStack((s) => [...s, section]);
      setHighlight(null);
      closeSearch();
    },
    [closeSearch],
  );

  /** Opened from another screen: «Atrás» returns there, not to the main list. */
  const enter = useCallback(
    (section: SettingsSection) => {
      setStack([section]);
      setHighlight(null);
      closeSearch();
    },
    [closeSearch],
  );

  const seen = useRef({ initialSection, nonce: settingsIntent?.nonce, active });
  useEffect(() => {
    const prev = seen.current;
    seen.current = { initialSection, nonce: settingsIntent?.nonce, active };
    const linked = settingsIntent?.nonce !== prev.nonce ? toSection(settingsIntent?.category) : null;
    if (linked) enter(linked);
    else if (initialSection !== prev.initialSection) enter(initialSection ?? 'main');
    // The view stays mounted: coming back to Ajustes starts over, as a newly pushed screen would.
    else if (active && !prev.active && (isMobile || onBack)) enter(initialSection ?? 'main');
  }, [initialSection, settingsIntent, active, isMobile, onBack, enter]);

  const ctx = useSettingsCtx(open);
  const top = stack[stack.length - 1];
  useEffect(() => {
    if (active) log.breadcrumb('navigation', `Ajustes: ${top}`, { screen: `settings/${top}` });
  }, [active, top]);
  const section = twoPane && top === 'main' ? 'appearance' : top;
  const leave = onBack ?? (isMobile ? () => navigate('more') : undefined);
  const back = () => {
    setHighlight(null);
    if (stack.length > 1) setStack(stack.slice(0, -1));
    else if (leave && !twoPane) leave();
    else setStack(trailTo(parentOf(section)));
  };

  const screens = searching === 'player' ? playerScreens : SCREENS;
  const hits = searching && query.trim() ? searchSettings(screens, ctx, query) : [];
  const searchBar = searching && (
    <SearchField value={query} onChange={setQuery} onClose={closeSearch} label={searching === 'player' ? 'Buscar en el reproductor' : 'Buscar ajustes'} />
  );
  const results = <Results hits={hits} query={query} onPick={(h) => jump(h.section, h.title)} />;

  const selected = trailTo(stack.find((s) => s !== 'main') ?? 'appearance')[1];
  const mainPane =
    searching === 'all' ? (
      <Pane title="Ajustes" onBack={closeSearch} search={searchBar}>
        {results}
      </Pane>
    ) : (
      <Pane title="Ajustes" onBack={leave} actions={<BarButton icon={Search} label="Buscar ajustes" onClick={() => setSearching('all')} />}>
        {MAIN_LIST.map(({ id, ...row }) => (
          <Row key={id} {...row} selected={twoPane && id === selected} onClick={() => (twoPane ? jump(id) : open(id))} />
        ))}
      </Pane>
    );

  // With both panes visible a first-level section has nowhere to go back to.
  const firstLevel = parentOf(section) === 'main' && (stack.length === 1 || stack[stack.length - 2] === 'main');
  const sectionBack = twoPane && firstLevel ? undefined : back;

  useBackHandler(active, BACK_PRIORITY.SUBVIEW, () => {
    if (searching) closeSearch();
    else if (section !== 'main' && sectionBack) sectionBack();
    else if (leave) leave();
    else return false;
    return true;
  });

  const renderSection = () => {
    if (section === 'categories') return <CategoriesView active={active} onBack={sectionBack} />;
    if (section === 'download-queue') return <DownloadsView active={active} onBack={sectionBack} />;
    if (section === 'profile') {
      return (
        <Pane key={section} title="Mi perfil" onBack={sectionBack}>
          <div className="flex flex-col gap-4 px-4 pt-2">
            <ProfileStudio />
          </div>
        </Pane>
      );
    }
    if (section === 'player' && searching === 'player') {
      return (
        <Pane key="player-search" title="Ajustes del reproductor" onBack={closeSearch} search={searchBar}>
          {results}
        </Pane>
      );
    }
    const screen = SCREENS.find((s) => s.id === section) ?? SCREENS[0];
    const actions =
      section === 'player' ? (
        <BarButton icon={Search} label="Buscar en el reproductor" onClick={() => setSearching('player')} />
      ) : section === 'data' ? (
        <BarButton icon={CircleHelp} label="Ayuda" onClick={() => openUrl(HELP_URL)} />
      ) : undefined;
    return (
      <Pane key={section} title={screen.title} onBack={sectionBack} actions={actions}>
        <Entries entries={screen.build(ctx)} highlight={highlight} />
      </Pane>
    );
  };

  if (twoPane) {
    return (
      <div className="flex h-full min-h-0 bg-[var(--md-surface)]">
        <div className="w-[360px] shrink-0 border-r border-[var(--md-outline-variant)]">{mainPane}</div>
        <div className="min-w-0 flex-1">{renderSection()}</div>
      </div>
    );
  }
  return <div className="h-full min-h-0">{section === 'main' ? mainPane : renderSection()}</div>;
}
