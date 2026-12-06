import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import {
  Activity,
  ArrowLeftRight,
  BookOpen,
  Clapperboard,
  Columns2,
  Compass,
  Copy,
  DatabaseBackup,
  Download,
  Eraser,
  ExternalLink,
  FolderOpen,
  Globe,
  HardDriveDownload,
  LayoutGrid,
  Library,
  Link2,
  Network,
  Palette,
  PlugZap,
  RefreshCw,
  RotateCcw,
  Rows3,
  SlidersHorizontal,
  Square,
  Upload,
  UserRound,
  type LucideIcon,
} from 'lucide-react';
import type { AppSettings, LangCode } from '@shared/types';
import { getSkippedUpdateVersion, useApp, type SettingsCategoryKey } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { cn } from '@/lib/cn';
import { useStoredState } from '@/lib/hooks';
import { formatRelative } from '@/lib/format';
import {
  PLAYER_SPEEDS,
  READER_BACKGROUNDS,
  resetPreferences,
  usePreferences,
  type GridDensity,
  type LibraryCategory,
  type LibrarySort,
  type PingInterval,
  type PlayerAudio,
  type PlayerQuality,
  type ReaderFit,
  type SubtitleLang,
  type SubtitleSize,
} from '@/lib/preferences';
import { buildBackup, downloadBackup, parseBackup, restoreBackup, type RestoreSummary } from '@/lib/backup';
import {
  DEFAULT_SUWAYOMI_URL,
  DEFAULT_SYNC_SERVER_URL,
  LAN_SUWAYOMI_URL,
  LAN_SYNC_SERVER_URL,
  isSuwayomiBridgeUrl,
  suwayomiTokenFor,
  useSocial,
} from '@/lib/socialClient';
import { Button, CrabMark, Pill, Segmented, SelectInput, Spinner, Switch, TextInput } from '@/components/ui';
import { SyncServerSettings, TrackerSettings } from '@/components/TrackerSettings';
import { Avatar } from '@/components/social/SocialBits';
import { ProfileStudio } from '@/components/social/ProfileStudio';

type CategoryKey = SettingsCategoryKey;

const CATEGORIES: Array<{ key: CategoryKey; label: string; kanji: string; icon: LucideIcon; desc: string }> = [
  { key: 'profile', label: 'Mi Perfil', kanji: '私', icon: UserRound, desc: 'Tu identidad en Kaniyomi Sync: banner, avatar, privacidad, contraseña y estadísticas.' },
  { key: 'appearance', label: 'Apariencia', kanji: '外観', icon: Palette, desc: 'Densidad de la grilla, insignias de portada y animaciones.' },
  { key: 'library', label: 'Biblioteca', kanji: '書庫', icon: Library, desc: 'Categoría por defecto, vista inicial, orden y filtro de contenido +18.' },
  { key: 'reader', label: 'Lector de manga', kanji: '読む', icon: BookOpen, desc: 'Modo, dirección, ajuste de imagen, fondo y precarga. Se aplica en vivo.' },
  { key: 'player', label: 'Reproductor de anime', kanji: '再生', icon: Clapperboard, desc: 'Calidad, audio, subtítulos, velocidad, salto de intro y auto-siguiente.' },
  { key: 'browse', label: 'Explorar y Extensiones', kanji: '探索', icon: Compass, desc: 'Idiomas, fuentes +18, ping automático, carpeta local y Puente Suwayomi.' },
  { key: 'trackers', label: 'Trackers y Sincronización', kanji: '同期', icon: Link2, desc: 'Servidor Kaniyomi Sync, AniList y MyAnimeList.' },
  { key: 'backup', label: 'Respaldo y Restauración', kanji: '保存', icon: DatabaseBackup, desc: 'Exporta o importa biblioteca, progreso, repos y preferencias.' },
  { key: 'advanced', label: 'Avanzado', kanji: '詳細', icon: SlidersHorizontal, desc: 'Proxy local, caché, actualizaciones, versión y rutas de datos.' },
];

const LANG_OPTIONS: Array<{ code: LangCode; label: string; native: string }> = [
  { code: 'es', label: 'Español', native: 'ES' },
  { code: 'en', label: 'English', native: 'EN' },
  { code: 'all', label: 'Multi-idioma', native: 'ALL' },
  { code: 'ja', label: '日本語', native: 'JA' },
];

const PRESERVED_KEYS = new Set([
  'kaniyomi:social.session',
  'kaniyomi:social.serverUrl',
  'kaniyomi:social.deviceId',
  'kaniyomi:social.syncMeta',
  'kaniyomi:prefs.v1',
  'kaniyomi:trackers.v1',
  'kaniyomi:update.skippedVersion',
  'kaniyomi:mobileRuntime.disabled',
]);

const openUrl = (url: string) => api().openExternalUrl(url).catch(() => window.open(url, '_blank', 'noopener'));

export function SettingsView(_props: { active: boolean }) {
  const { settings, isMobile, settingsIntent } = useApp();
  const [stored, setCategory] = useStoredState<CategoryKey>('settings.category', 'profile');
  const category = CATEGORIES.some((c) => c.key === stored) ? stored : 'profile';
  const meta = CATEGORIES.find((c) => c.key === category)!;
  const paneRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    paneRef.current?.scrollTo({ top: 0 });
  }, [category]);

  // Deep links from other screens (Mobile «Más», trackers bar…).
  useEffect(() => {
    if (settingsIntent) setCategory(settingsIntent.category);
  }, [settingsIntent?.nonce]); // eslint-disable-line react-hooks/exhaustive-deps

  const panes = (
    <>
      {category === 'profile' ? (
        <ProfileStudio />
      ) : !settings ? (
        <div className="flex justify-center py-20">
          <Spinner size={26} />
        </div>
      ) : (
        <>
          {category === 'appearance' && <AppearancePane />}
          {category === 'library' && <LibraryPane />}
          {category === 'reader' && <ReaderPane settings={settings} />}
          {category === 'player' && <PlayerPane settings={settings} />}
          {category === 'browse' && <BrowsePane settings={settings} />}
          {category === 'trackers' && <TrackersPane />}
          {category === 'backup' && <BackupPane />}
          {category === 'advanced' && <AdvancedPane settings={settings} />}
        </>
      )}
    </>
  );

  if (isMobile) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <SettingsPills active={category} onPick={setCategory} />
        <div ref={paneRef} className="k-scroll min-h-0 flex-1 overflow-y-auto">
          <div className="flex flex-col gap-4 px-3 pt-4 pb-10 [&_[role=tablist]]:max-w-full [&_[role=tablist]]:overflow-x-auto [&_[role=tablist]]:[scrollbar-width:none]">
            <header className="flex flex-col gap-0.5 px-1">
              <h1 className="font-display text-[20px] font-semibold leading-tight text-bone">{meta.label}</h1>
              <p className="text-[12.5px] leading-relaxed text-muted">{meta.desc}</p>
            </header>
            {panes}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0">
      <SettingsRail active={category} onPick={setCategory} />
      <div ref={paneRef} className="k-scroll min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto flex max-w-[1040px] flex-col gap-6 px-8 pt-8 pb-16">
          <header className="relative flex flex-col gap-1">
            <span className="pointer-events-none absolute -top-5 -left-1 font-display text-[60px] leading-none font-bold text-crab/[0.07]">{meta.kanji}</span>
            <h1 className="relative font-display text-[28px] font-semibold leading-tight text-bone">{meta.label}</h1>
            <p className="relative text-sm text-muted">{meta.desc}</p>
          </header>
          {panes}
        </div>
      </div>
    </div>
  );
}

/* ───────────────────────── rail ───────────────────────── */

function SettingsRail({ active, onPick }: { active: CategoryKey; onPick: (k: CategoryKey) => void }) {
  const { session } = useSocial();
  const { appInfo } = useApp();
  return (
    <aside className="k-scroll flex w-[252px] shrink-0 flex-col gap-1 overflow-y-auto border-r border-line bg-panel/50 px-3 py-6">
      <div className="flex items-baseline gap-2 px-3 pb-3">
        <span className="font-display text-[20px] font-semibold text-bone">Ajustes</span>
        <span className="font-display text-[13px] text-crab/60">設定</span>
      </div>

      <button
        type="button"
        onClick={() => onPick('profile')}
        className={cn(
          'mb-3 flex items-center gap-3 rounded-xl border px-3 py-2.5 text-left transition-colors',
          active === 'profile' ? 'border-crab/40 bg-crab/[0.08]' : 'border-line bg-canvas/50 hover:border-line-strong',
        )}
      >
        {session ? (
          <Avatar url={session.user.avatarUrl} name={session.user.displayName} size={36} ring />
        ) : (
          <span className="flex size-9 items-center justify-center rounded-full border border-line bg-card">
            <CrabMark className="size-6" />
          </span>
        )}
        <div className="flex min-w-0 flex-col leading-tight">
          <span className="truncate text-[13px] font-semibold text-bone">{session ? session.user.displayName : 'Sin sesión'}</span>
          <span className="truncate font-mono text-[10.5px] text-faint">{session ? `@${session.user.username}` : 'Conectar Kaniyomi Sync'}</span>
        </div>
      </button>

      <nav className="flex flex-col gap-0.5" aria-label="Categorías de ajustes">
        {CATEGORIES.map((c) => {
          const on = c.key === active;
          const Icon = c.icon;
          return (
            <button
              key={c.key}
              type="button"
              onClick={() => onPick(c.key)}
              aria-current={on ? 'page' : undefined}
              className={cn(
                'group relative flex items-center gap-3 rounded-lg px-3 py-2 text-left text-[13.5px] transition-colors',
                on ? 'bg-card text-bone' : 'text-muted hover:bg-white/[0.03] hover:text-bone',
              )}
            >
              {on && <span className="absolute inset-y-1.5 left-0 w-[3px] rounded-full bg-crab" />}
              <Icon size={16} className={on ? 'text-crab' : 'text-faint group-hover:text-muted'} />
              <span className="flex-1 truncate">{c.label}</span>
              <span className={cn('font-display text-[10.5px]', on ? 'text-crab/70' : 'text-faint/60')}>{c.kanji}</span>
            </button>
          );
        })}
      </nav>

      <div className="mt-auto px-3 pt-6 font-mono text-[10.5px] text-faint">Kaniyomi v{appInfo?.version ?? '0.1.0'}</div>
    </aside>
  );
}

/** Mobile: horizontal scrollable category pills (replaces the 2-column rail). */
function SettingsPills({ active, onPick }: { active: CategoryKey; onPick: (k: CategoryKey) => void }) {
  const refs = useRef<Partial<Record<CategoryKey, HTMLButtonElement | null>>>({});
  useEffect(() => {
    refs.current[active]?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [active]);
  return (
    <nav
      aria-label="Categorías de ajustes"
      className="k-noscroll flex shrink-0 gap-2 overflow-x-auto border-b border-line bg-canvas/95 px-3 py-2.5"
    >
      {CATEGORIES.map((c) => {
        const on = c.key === active;
        const Icon = c.icon;
        return (
          <button
            key={c.key}
            ref={(el) => {
              refs.current[c.key] = el;
            }}
            type="button"
            onClick={() => onPick(c.key)}
            aria-current={on ? 'page' : undefined}
            className={cn(
              'flex h-9 shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-[13px] font-medium whitespace-nowrap transition-colors',
              on ? 'border-crab/45 bg-crab/15 text-bone' : 'border-line bg-panel text-muted active:bg-card',
            )}
          >
            <Icon size={15} className={on ? 'text-crab' : 'text-faint'} />
            {c.label}
          </button>
        );
      })}
    </nav>
  );
}

/* ───────────────────────── building blocks ───────────────────────── */

function Group({ title, desc, icon: Icon, aside, children }: { title: string; desc?: string; icon?: LucideIcon; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="flex flex-col rounded-2xl border border-line bg-panel">
      <div className="flex items-start gap-3 border-b border-line px-5 py-4">
        {Icon && (
          <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-line bg-card text-crab">
            <Icon size={15} />
          </span>
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <h3 className="font-display text-[15px] font-semibold text-bone">{title}</h3>
          {desc && <p className="text-[12.5px] leading-relaxed text-muted">{desc}</p>}
        </div>
        {aside}
      </div>
      <div className="flex flex-col divide-y divide-line">{children}</div>
    </section>
  );
}

function Row({ label, hint, children, stack }: { label: string; hint?: ReactNode; children: ReactNode; stack?: boolean }) {
  return (
    <div className={cn('flex gap-4 px-5 py-3.5', stack ? 'flex-col' : 'flex-wrap items-center justify-between')}>
      <div className="flex min-w-[200px] flex-1 flex-col gap-0.5">
        <span className="text-[13.5px] font-medium text-bone">{label}</span>
        {hint && <span className="text-xs leading-relaxed text-faint">{hint}</span>}
      </div>
      {children}
    </div>
  );
}

function Body({ children }: { children: ReactNode }) {
  return <div className="flex flex-col gap-3 px-5 py-4">{children}</div>;
}

function useSaveBackend() {
  const { updateSettings, toast } = useApp();
  return async (patch: Partial<AppSettings>, msg = 'Ajustes guardados') => {
    await updateSettings(patch);
    toast(msg, 'success');
  };
}

/* ───────────────────────── Apariencia ───────────────────────── */

function AppearancePane() {
  const [p, set] = usePreferences();
  const cols = p.gridDensity === 'compact' ? 7 : p.gridDensity === 'wide' ? 4 : 5;
  return (
    <>
      <Group icon={LayoutGrid} title="Grilla de portadas" desc="Se aplica a Biblioteca, Explorar y cualquier cuadrícula de portadas.">
        <Row label="Densidad de la grilla" hint="Compacta muestra más obras por fila; amplia prioriza portadas grandes.">
          <Segmented<GridDensity>
            value={p.gridDensity}
            onChange={(v) => set({ gridDensity: v })}
            options={[
              { value: 'compact', label: 'Compacta' },
              { value: 'normal', label: 'Normal' },
              { value: 'wide', label: 'Amplia' },
            ]}
          />
        </Row>
        <div className="px-5 py-4">
          <div className="grid gap-2 rounded-xl border border-line bg-canvas/60 p-3" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
            {Array.from({ length: cols }).map((_, i) => (
              <div key={i} className="flex flex-col gap-1.5">
                <div className="relative aspect-[2/3] rounded-md border border-line bg-gradient-to-br from-card to-raised">
                  {p.showCoverBadges && <span className="absolute top-1 left-1 h-2 w-5 rounded-sm bg-white/15" />}
                  {p.showUnreadCount && i % 2 === 0 && <span className="absolute top-1 right-1 h-2.5 w-3 rounded-sm bg-crab" />}
                </div>
                <span className="h-1.5 w-4/5 rounded-full bg-white/10" />
              </div>
            ))}
          </div>
        </div>
        <Row label="Insignias de idioma / tipo en portadas" hint="Muestra «Manga / Anime» y la fuente sobre cada portada.">
          <Switch checked={p.showCoverBadges} onChange={(v) => set({ showCoverBadges: v })} label="Insignias en portadas" />
        </Row>
        <Row label="Conteo de capítulos sin leer" hint="Insignia naranja con los capítulos / episodios pendientes.">
          <Switch checked={p.showUnreadCount} onChange={(v) => set({ showUnreadCount: v })} label="Conteo sin leer" />
        </Row>
      </Group>
      <Group icon={Activity} title="Movimiento">
        <Row label="Animaciones reducidas" hint="Desactiva transiciones y animaciones (útil en equipos modestos o por accesibilidad).">
          <Switch checked={p.reducedMotion} onChange={(v) => set({ reducedMotion: v })} label="Animaciones reducidas" />
        </Row>
      </Group>
    </>
  );
}

/* ───────────────────────── Biblioteca ───────────────────────── */

function LibraryPane() {
  const [p, set] = usePreferences();
  const { setMode } = useApp();
  return (
    <Group icon={Library} title="Biblioteca">
      <Row label="Categoría por defecto" hint="Categoría asignada al pulsar «Añadir a Biblioteca».">
        <Segmented<LibraryCategory>
          value={p.defaultCategory}
          onChange={(v) => set({ defaultCategory: v })}
          options={(['Por defecto', 'Favoritos', 'Leyendo', 'Pendientes'] as const).map((c) => ({ value: c, label: c }))}
        />
      </Row>
      <Row label="Vista inicial" hint="Filtro de tipo con el que se abre Kaniyomi.">
        <Segmented<'all' | 'manga' | 'anime'>
          value={p.libraryStartMode}
          onChange={(v) => {
            set({ libraryStartMode: v });
            setMode(v);
          }}
          options={[
            { value: 'all', label: 'Todo' },
            { value: 'manga', label: 'Manga', icon: BookOpen },
            { value: 'anime', label: 'Anime', icon: Clapperboard },
          ]}
        />
      </Row>
      <Row label="Orden por defecto">
        <SelectInput value={p.librarySort} onChange={(e) => set({ librarySort: e.target.value as LibrarySort })}>
          <option value="recent">Actividad reciente</option>
          <option value="added">Añadidos recientemente</option>
          <option value="title">Título (A–Z)</option>
        </SelectInput>
      </Row>
      <Row label="Mostrar contenido +18 (NSFW)" hint="Si está apagado, la biblioteca oculta las obras de fuentes marcadas como +18.">
        <Switch checked={p.showNsfw} onChange={(v) => set({ showNsfw: v })} label="Mostrar contenido +18" />
      </Row>
    </Group>
  );
}

/* ───────────────────────── Lector ───────────────────────── */

function ReaderPane({ settings }: { settings: AppSettings }) {
  const [p, set] = usePreferences();
  const save = useSaveBackend();
  const paper = p.readerBackground === '#f5efe9';
  return (
    <>
      <Group icon={BookOpen} title="Lectura" desc="Valores por defecto para obras nuevas (cada obra recuerda su propio modo y dirección).">
        <Row label="Modo de lectura">
          <Segmented<AppSettings['readerMode']>
            value={settings.readerMode}
            onChange={(v) => save({ readerMode: v })}
            options={[
              { value: 'vertical', label: 'Cascada Webtoon', icon: Rows3 },
              { value: 'single', label: 'Página única', icon: Square },
              { value: 'double', label: 'Doble página', icon: Columns2 },
            ]}
          />
        </Row>
        <Row label="Dirección" hint="RTL es el sentido japonés tradicional (derecha → izquierda).">
          <Segmented<AppSettings['readerDirection']>
            value={settings.readerDirection}
            onChange={(v) => save({ readerDirection: v })}
            options={[
              { value: 'ltr', label: 'LTR 左→右', icon: ArrowLeftRight },
              { value: 'rtl', label: 'RTL 右→左', icon: ArrowLeftRight },
            ]}
          />
        </Row>
        <Row label="Mantener la barra oculta al abrir" hint="El lector arranca a pantalla limpia; pulsa H o toca el centro para mostrarla.">
          <Switch checked={p.readerHideHudOnOpen} onChange={(v) => set({ readerHideHudOnOpen: v })} label="Barra oculta al abrir" />
        </Row>
      </Group>

      <Group icon={Palette} title="Imagen y fondo" desc="Cambios en vivo: si el lector está abierto, se actualiza al instante.">
        <Row label="Ajuste de imagen">
          <Segmented<ReaderFit>
            value={p.readerFit}
            onChange={(v) => set({ readerFit: v })}
            options={[
              { value: 'width', label: 'Ajustar ancho' },
              { value: 'height', label: 'Ajustar alto' },
              { value: 'original', label: 'Tamaño original' },
            ]}
          />
        </Row>
        <Row label="Color de fondo del lector">
          <div className="flex flex-wrap gap-2">
            {READER_BACKGROUNDS.map((b) => {
              const on = p.readerBackground === b.value;
              return (
                <button
                  key={b.value}
                  type="button"
                  onClick={() => set({ readerBackground: b.value })}
                  className={cn(
                    'flex items-center gap-2 rounded-lg border py-1.5 pr-3 pl-1.5 text-[12.5px] transition-colors',
                    on ? 'border-crab/50 bg-crab/10 text-bone' : 'border-line bg-canvas/50 text-muted hover:text-bone',
                  )}
                >
                  <span className="size-6 rounded-md border border-white/15" style={{ background: b.value }} />
                  {b.label}
                  <span className="font-mono text-[10px] text-faint">{b.value}</span>
                </button>
              );
            })}
          </div>
        </Row>
        <div className="px-5 py-4">
          <div className="flex h-40 items-center justify-center gap-1 rounded-xl border border-line" style={{ background: p.readerBackground }}>
            {[0, 1].map((i) => (
              <div
                key={i}
                className={cn('rounded-sm border', paper ? 'border-black/10 bg-white' : 'border-white/10 bg-[#e9e2da]')}
                style={
                  p.readerFit === 'height'
                    ? { height: '88%', aspectRatio: '2 / 3' }
                    : p.readerFit === 'width'
                      ? { width: '34%', aspectRatio: '2 / 3', maxHeight: '100%' }
                      : { width: 64, height: 96 }
                }
              />
            ))}
          </div>
        </div>
        <Row label="Páginas precargadas" hint="Más páginas = lectura más fluida, más consumo de red.">
          <Segmented<'2' | '4' | '6' | '8'>
            value={String(p.readerPreload) as '2' | '4' | '6' | '8'}
            onChange={(v) => set({ readerPreload: Number(v) as 2 | 4 | 6 | 8 })}
            options={(['2', '4', '6', '8'] as const).map((n) => ({ value: n, label: n }))}
          />
        </Row>
      </Group>
    </>
  );
}

/* ───────────────────────── Reproductor ───────────────────────── */

const SUB_PREVIEW_SIZE: Record<SubtitleSize, string> = { small: 'text-[13px]', normal: 'text-[16px]', large: 'text-[21px]' };

function PlayerPane({ settings }: { settings: AppSettings }) {
  const [p, set] = usePreferences();
  const save = useSaveBackend();
  return (
    <>
      <Group icon={Clapperboard} title="Fuente de video">
        <Row label="Calidad preferida" hint="Se elige el servidor más cercano a esta calidad al abrir un episodio.">
          <Segmented<PlayerQuality>
            value={p.playerQuality}
            onChange={(v) => set({ playerQuality: v })}
            options={(['auto', '1080p', '720p', '480p'] as const).map((q) => ({ value: q, label: q === 'auto' ? 'Auto' : q }))}
          />
        </Row>
        <Row label="Audio preferido" hint="DUB prioriza servidores doblados / latino / castellano.">
          <Segmented<PlayerAudio>
            value={p.playerAudio}
            onChange={(v) => set({ playerAudio: v })}
            options={[
              { value: 'sub', label: 'SUB' },
              { value: 'dub', label: 'DUB' },
            ]}
          />
        </Row>
      </Group>

      <Group icon={Globe} title="Subtítulos">
        <Row label="Subtítulos por defecto">
          <Segmented<SubtitleLang>
            value={p.playerSubtitleLang}
            onChange={(v) => set({ playerSubtitleLang: v })}
            options={[
              { value: 'es', label: 'Español' },
              { value: 'en', label: 'English' },
              { value: 'off', label: 'Apagados' },
            ]}
          />
        </Row>
        <Row label="Tamaño de subtítulos">
          <Segmented<SubtitleSize>
            value={p.playerSubtitleSize}
            onChange={(v) => set({ playerSubtitleSize: v })}
            options={[
              { value: 'small', label: 'Pequeño' },
              { value: 'normal', label: 'Normal' },
              { value: 'large', label: 'Grande' },
            ]}
          />
        </Row>
        <div className="px-5 py-4">
          <div className="relative flex h-28 items-end justify-center overflow-hidden rounded-xl border border-line bg-gradient-to-br from-[#1f2a33] via-[#141414] to-[#2a1a10] pb-4">
            <span className={cn('rounded bg-[#0a0908]/75 px-2 py-0.5 text-bone', SUB_PREVIEW_SIZE[p.playerSubtitleSize], p.playerSubtitleLang === 'off' && 'opacity-30')}>
              {p.playerSubtitleLang === 'en' ? 'Leave the rest to me.' : p.playerSubtitleLang === 'off' ? '(subtítulos apagados)' : 'Déjame el resto a mí.'}
            </span>
          </div>
        </div>
      </Group>

      <Group icon={SlidersHorizontal} title="Reproducción">
        <Row label="Velocidad por defecto">
          <Segmented<string>
            value={String(p.playerDefaultSpeed)}
            onChange={(v) => set({ playerDefaultSpeed: Number(v) })}
            options={PLAYER_SPEEDS.map((s) => ({ value: String(s), label: `${s}x` }))}
          />
        </Row>
        <Row label="Botón «Saltar Intro / OP»" hint="Segundos que avanza el botón +Intro del reproductor (atajo S).">
          <div className="flex items-center gap-3">
            <input
              type="range"
              min={60}
              max={120}
              step={5}
              value={p.playerSkipSeconds}
              onChange={(e) => set({ playerSkipSeconds: Number(e.target.value) })}
              className="k-range w-48"
              style={{ '--fill': `${((p.playerSkipSeconds - 60) / 60) * 100}%` } as CSSProperties}
              aria-label="Duración del salto de intro"
            />
            <span className="w-12 rounded-md border border-crab/35 bg-crab/10 py-0.5 text-center font-mono text-[12px] font-semibold text-glow">
              {p.playerSkipSeconds}s
            </span>
          </div>
        </Row>
        <Row label="Siguiente episodio automático" hint="Al terminar un episodio, empieza el siguiente tras una cuenta atrás de 5 s.">
          <Switch checked={settings.playerAutoNext} onChange={(v) => save({ playerAutoNext: v })} label="Siguiente episodio automático" />
        </Row>
      </Group>
    </>
  );
}

/* ───────────────────────── Explorar y extensiones ───────────────────────── */

function BrowsePane({ settings }: { settings: AppSettings }) {
  const { toast, refreshExtensions, pingAllExtensions, pingingHealth, extensionHealth } = useApp();
  const [p, set] = usePreferences();
  const save = useSaveBackend();
  const [extDir, setExtDir] = useState(settings.userExtensionsDir);
  const [suwaUrl, setSuwaUrl] = useState(settings.suwayomiUrl);
  const [suwaTest, setSuwaTest] = useState<{ ok: boolean; text: string } | null>(null);
  const [testing, setTesting] = useState(false);

  useEffect(() => {
    setExtDir(settings.userExtensionsDir);
    setSuwaUrl(settings.suwayomiUrl);
  }, [settings.userExtensionsDir, settings.suwayomiUrl]);

  const toggleLang = (code: LangCode) => {
    const has = settings.preferredLangs.includes(code);
    const next = has ? settings.preferredLangs.filter((l) => l !== code) : [...settings.preferredLangs, code];
    if (next.length === 0) {
      toast('Mantén al menos un idioma preferido', 'error');
      return;
    }
    void save({ preferredLangs: next });
  };

  const testSuwa = async () => {
    setTesting(true);
    try {
      const r = await api().testSuwayomiConnection(suwaUrl.trim(), suwayomiTokenFor(suwaUrl));
      setSuwaTest({
        ok: r.ok,
        text: r.ok
          ? `Conectado${r.version ? ` · ${r.version}` : ''}${r.sourceCount !== undefined ? ` · ${r.sourceCount} fuentes` : ''}`
          : (r.error ?? 'Sin respuesta'),
      });
    } catch (e) {
      setSuwaTest({ ok: false, text: errorMessage(e) });
    } finally {
      setTesting(false);
    }
  };

  const lastPing = Math.max(0, ...Object.values(extensionHealth).map((h) => h.checkedAt));

  return (
    <>
      <Group icon={Globe} title="Idiomas preferidos" desc="Ordenan las fuentes en Explorar. El orden de selección marca la prioridad.">
        <Body>
          <div className="flex flex-wrap gap-2">
            {LANG_OPTIONS.map((l) => {
              const idx = settings.preferredLangs.indexOf(l.code);
              const on = idx >= 0;
              return (
                <button
                  key={l.code}
                  onClick={() => toggleLang(l.code)}
                  className={cn(
                    'flex items-center gap-2.5 rounded-xl border px-3.5 py-2 text-[13px] transition-colors',
                    on ? 'border-crab/45 bg-crab/10 text-bone' : 'border-line bg-canvas/50 text-muted hover:border-line-strong hover:text-bone',
                  )}
                >
                  <span className={cn('font-mono text-[11px] font-semibold', on ? 'text-glow' : 'text-faint')}>{l.native}</span>
                  {l.label}
                  {on && (
                    <span className="flex size-4.5 items-center justify-center rounded-full bg-crab font-mono text-[10px] font-bold text-[#1a0d05]">{idx + 1}</span>
                  )}
                </button>
              );
            })}
          </div>
        </Body>
        <Row label="Ocultar fuentes +18" hint="Las extensiones marcadas como NSFW no aparecen en Explorar.">
          <Switch checked={p.hideNsfwSources} onChange={(v) => set({ hideNsfwSources: v })} label="Ocultar fuentes +18" />
        </Row>
      </Group>

      <Group icon={Activity} title="Salud de extensiones">
        <Row
          label="Intervalo de ping automático"
          hint={lastPing ? `Último ping ${formatRelative(lastPing)} · solo mientras la ventana está visible.` : 'Solo mientras la ventana está visible.'}
        >
          <div className="flex items-center gap-2">
            <Segmented<string>
              value={String(p.pingInterval)}
              onChange={(v) => set({ pingInterval: Number(v) as PingInterval })}
              options={[
                { value: '30', label: '30 s' },
                { value: '60', label: '60 s' },
                { value: '180', label: '3 min' },
                { value: '0', label: 'Solo manual' },
              ]}
            />
            <Button size="sm" icon={Activity} loading={pingingHealth} onClick={() => pingAllExtensions()}>
              Ping ahora
            </Button>
          </div>
        </Row>
      </Group>

      <Group icon={FolderOpen} title="Carpeta de extensiones locales" desc="Kaniyomi carga aquí tus extensiones .ts / .js personales (y las que instalas desde Comunidad).">
        <Body>
          <div className="flex gap-2">
            <TextInput mono value={extDir} onChange={(e) => setExtDir(e.target.value)} className="flex-1" />
            <Button
              disabled={extDir.trim() === settings.userExtensionsDir || !extDir.trim()}
              onClick={async () => {
                await save({ userExtensionsDir: extDir.trim() }, 'Carpeta actualizada');
                await refreshExtensions(true);
              }}
            >
              Guardar
            </Button>
            <Button icon={FolderOpen} onClick={() => api().openExtensionsFolder().catch((e) => toast(errorMessage(e), 'error'))}>
              Abrir
            </Button>
          </div>
        </Body>
      </Group>

      <Group
        icon={PlugZap}
        title="Puente Suwayomi"
        desc="Conecta un Suwayomi-Server para usar extensiones APK de Mihon / Keiyoushi."
        aside={
          <Switch
            checked={settings.suwayomiEnabled}
            onChange={(v) => save({ suwayomiEnabled: v }).then(() => refreshExtensions(true))}
            label="Activar puente"
          />
        }
      >
        <Body>
          <div className="flex gap-2">
            <TextInput mono value={suwaUrl} onChange={(e) => setSuwaUrl(e.target.value)} className="flex-1" placeholder={DEFAULT_SUWAYOMI_URL} />
            <Button disabled={suwaUrl.trim() === settings.suwayomiUrl} onClick={() => save({ suwayomiUrl: suwaUrl.trim() })}>
              Guardar
            </Button>
            <Button variant="outline" loading={testing} onClick={testSuwa}>
              Probar conexión
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            {suwaTest && (
              <span className={cn('flex items-center gap-2 text-xs', suwaTest.ok ? 'text-jade' : 'text-danger')}>
                <span className={cn('size-1.5 rounded-full', suwaTest.ok ? 'bg-jade' : 'bg-danger')} />
                {suwaTest.text}
              </span>
            )}
            <span className="flex-1" />
            {[
              { label: 'Producción', url: DEFAULT_SUWAYOMI_URL },
              { label: 'LAN', url: LAN_SUWAYOMI_URL },
            ].map((s) => (
              <button
                key={s.url}
                type="button"
                onClick={() => setSuwaUrl(s.url)}
                className="rounded-md border border-line px-2 py-0.5 font-mono text-[10.5px] text-faint transition-colors hover:text-bone"
              >
                {s.label} · {s.url.replace(/^https?:\/\//, '')}
              </button>
            ))}
          </div>
          {isSuwayomiBridgeUrl(suwaUrl) && !suwayomiTokenFor(suwaUrl) && (
            <p className="text-xs text-amber">
              Esta URL es el puente protegido de un servidor Kaniyomi: inicia sesión en Ajustes → Mi Perfil con una cuenta de ese
              servidor para que responda.
            </p>
          )}
        </Body>
      </Group>
    </>
  );
}

/* ───────────────────────── Trackers ───────────────────────── */

function TrackersPane() {
  return (
    <>
      <Group
        icon={Network}
        title="Servidor Kaniyomi Sync"
        desc={`Producción: ${DEFAULT_SYNC_SERVER_URL} · opcional en LAN / Tailscale: ${LAN_SYNC_SERVER_URL}. Sincroniza biblioteca y progreso, y habilita Comunidad.`}
      >
        <Body>
          <SyncServerSettings />
        </Body>
      </Group>
      <Group icon={Link2} title="AniList & MyAnimeList" desc="Vincula tus obras desde su ficha y Kaniyomi actualizará el progreso por ti.">
        <Body>
          <TrackerSettings />
        </Body>
      </Group>
    </>
  );
}

/* ───────────────────────── Respaldo ───────────────────────── */

function BackupPane() {
  const { appInfo, toast, updateSettings, bumpData, refreshExtensions } = useApp();
  const [exporting, setExporting] = useState(false);
  const [lastJson, setLastJson] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState<(RestoreSummary & { file: string }) | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const doExport = async () => {
    setExporting(true);
    try {
      const backup = await buildBackup({ appVersion: appInfo?.version, platform: appInfo?.platform });
      setLastJson(JSON.stringify(backup, null, 2));
      const name = downloadBackup(backup);
      toast(`Respaldo exportado · ${name} (${backup.library.length} obras, ${backup.progress.length} progresos)`, 'success');
    } catch (e) {
      toast(`No se pudo exportar: ${errorMessage(e)}`, 'error');
    } finally {
      setExporting(false);
    }
  };

  const doImport = async (file: File) => {
    setImporting(true);
    try {
      const backup = parseBackup(await file.text());
      const summary = await restoreBackup(backup, updateSettings);
      setResult({ ...summary, file: file.name });
      bumpData();
      if (summary.repos) void refreshExtensions(false);
      toast(
        `Restaurado · ${summary.library} obras, ${summary.progress} progresos, ${summary.repos} repos${summary.preferences ? ' y preferencias' : ''}`,
        'success',
      );
    } catch (e) {
      toast(`No se pudo importar: ${errorMessage(e)}`, 'error');
    } finally {
      setImporting(false);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  return (
    <div className="grid gap-5 lg:grid-cols-2">
      <section className="flex flex-col gap-4 rounded-2xl border border-line bg-panel p-5">
        <span className="flex size-10 items-center justify-center rounded-xl border border-crab/30 bg-crab/10 text-crab">
          <HardDriveDownload size={19} />
        </span>
        <div className="flex flex-col gap-1">
          <h3 className="font-display text-[16px] font-semibold text-bone">Exportar respaldo completo (.json)</h3>
          <p className="text-[12.5px] leading-relaxed text-muted">
            Biblioteca, historial y progreso de cada capítulo / episodio, repositorios externos, preferencias locales y ajustes del lector y reproductor.
          </p>
        </div>
        <div className="mt-auto flex flex-wrap gap-2">
          <Button variant="primary" icon={Download} loading={exporting} onClick={doExport}>
            Exportar respaldo
          </Button>
          {lastJson && (
            <Button
              icon={Copy}
              onClick={() =>
                navigator.clipboard
                  ?.writeText(lastJson)
                  .then(() => toast('JSON del respaldo copiado al portapapeles', 'success'))
                  .catch(() => toast('No se pudo copiar', 'error'))
              }
            >
              Copiar JSON
            </Button>
          )}
        </div>
        <span className="font-mono text-[11px] text-faint">kaniyomi-backup-AAAA-MM-DD.json</span>
      </section>

      <section className="flex flex-col gap-4 rounded-2xl border border-line bg-panel p-5">
        <span className="flex size-10 items-center justify-center rounded-xl border border-jade/30 bg-jade/10 text-jade">
          <Upload size={19} />
        </span>
        <div className="flex flex-col gap-1">
          <h3 className="font-display text-[16px] font-semibold text-bone">Importar respaldo (.json)</h3>
          <p className="text-[12.5px] leading-relaxed text-muted">
            Fusiona sin borrar: añade obras que faltan, conserva el progreso más reciente, agrega repos nuevos y restaura tus preferencias. La carpeta de extensiones y el
            puerto del proxy no se tocan.
          </p>
        </div>
        <input
          ref={fileRef}
          type="file"
          accept=".json,application/json"
          className="hidden"
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) void doImport(f);
          }}
        />
        <Button className="mt-auto self-start" icon={Upload} loading={importing} onClick={() => fileRef.current?.click()}>
          Elegir archivo…
        </Button>
        {result && (
          <div className="flex flex-col gap-1 rounded-xl border border-jade/25 bg-jade/[0.05] px-3.5 py-3 text-[12.5px] text-bone/90">
            <span className="font-semibold text-jade">Restaurado desde {result.file}</span>
            <span>
              {result.library} obras nuevas · {result.progress} progresos · {result.repos} repos · {result.skipped} ya existían
            </span>
            <span className="text-faint">
              Preferencias: {result.preferences ? 'sí' : 'no'} · Ajustes del lector / reproductor: {result.settings ? 'sí' : 'no'}
            </span>
          </div>
        )}
      </section>
    </div>
  );
}

/* ───────────────────────── Avanzado ───────────────────────── */

function platformName(platform: string | undefined, isDesktop: boolean): string {
  if (!isDesktop) return 'Vista previa web';
  const p = (platform ?? '').toLowerCase();
  if (p.includes('android')) return 'Android';
  if (p.includes('win')) return 'Windows';
  if (p.includes('linux')) return 'Linux';
  if (p.includes('mac') || p.includes('darwin')) return 'macOS';
  return platform || '—';
}

/** Built-in Mihon / Aniyomi-style updater card. */
function UpdatesGroup() {
  const { appInfo, isDesktop, isMobile, checkingUpdates, checkForUpdatesNow, updateInfo, openUpdateModal } = useApp();
  const [p, set] = usePreferences();
  const skipped = getSkippedUpdateVersion();
  const available = Boolean(updateInfo?.available);
  const badges = (
    <div className={cn('flex shrink-0 flex-wrap items-center gap-1.5', !isMobile && 'justify-end')}>
      <Pill mono tone="crab">
        v{appInfo?.version ?? '0.1.0'}
      </Pill>
      <Pill>{platformName(appInfo?.platform, isDesktop)}</Pill>
    </div>
  );
  return (
    <Group
      icon={RefreshCw}
      title="Actualizaciones"
      desc="Descarga e instala nuevas versiones firmadas desde GitHub Releases (Linux, Windows y Android)."
      aside={isMobile ? undefined : badges}
    >
      {isMobile && <div className="px-5 py-3">{badges}</div>}
      <Row
        label="Buscar actualizaciones"
        hint={
          available && updateInfo
            ? `Disponible: v${updateInfo.latestVersion}${updateInfo.releaseName ? ` · ${updateInfo.releaseName}` : ''}`
            : updateInfo && !updateInfo.error
              ? `Última comprobación: estás al día (v${updateInfo.currentVersion}).`
              : 'Consulta la última versión publicada.'
        }
      >
        <div className="flex flex-wrap items-center gap-2">
          {available && (
            <Button variant="outline" onClick={openUpdateModal}>
              Ver v{updateInfo?.latestVersion}
            </Button>
          )}
          <Button variant="primary" icon={RefreshCw} loading={checkingUpdates} onClick={() => void checkForUpdatesNow(true)}>
            Buscar actualizaciones
          </Button>
        </div>
      </Row>
      <Row
        label="Buscar actualizaciones automáticamente al abrir"
        hint={skipped ? `Se omite la v${skipped} en los avisos automáticos.` : 'Comprobación silenciosa unos segundos después de iniciar.'}
      >
        <Switch checked={p.autoCheckUpdates} onChange={(v) => set({ autoCheckUpdates: v })} label="Buscar actualizaciones automáticamente" />
      </Row>
    </Group>
  );
}

function AdvancedPane({ settings }: { settings: AppSettings }) {
  const { appInfo, isDesktop, toast } = useApp();
  const save = useSaveBackend();
  const [port, setPort] = useState(String(settings.proxyPort || ''));
  const [clearing, setClearing] = useState(false);

  useEffect(() => setPort(String(settings.proxyPort || '')), [settings.proxyPort]);

  const dataDir = appInfo?.userExtensionsDir?.replace(/[\\/]+extensions[\\/]*$/, '') ?? '';

  const clearCache = async () => {
    setClearing(true);
    let removed = 0;
    try {
      const keys: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith('kaniyomi:') && !PRESERVED_KEYS.has(k)) keys.push(k);
      }
      keys.forEach((k) => localStorage.removeItem(k));
      removed += keys.length;
      try {
        sessionStorage.clear();
      } catch {
        /* ignore */
      }
      if (typeof caches !== 'undefined') {
        const names = await caches.keys();
        await Promise.all(names.map((n) => caches.delete(n)));
        removed += names.length;
      }
      toast(`Caché local limpiada · ${removed} entradas (tu sesión, trackers y preferencias se conservan)`, 'success');
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setClearing(false);
    }
  };

  return (
    <>
      <Group icon={Network} title="Proxy local" desc="Servidor interno que reenvía imágenes y streams con las cabeceras de cada fuente.">
        <Row label="Puerto del proxy" hint="0 = automático. Requiere reiniciar la app.">
          <div className="flex items-center gap-2">
            <TextInput mono value={port} onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} placeholder="47821" className="w-32" />
            <Button disabled={port === String(settings.proxyPort || '')} onClick={() => save({ proxyPort: Number(port) || 0 }, 'Puerto guardado · se aplicará al reiniciar')}>
              Guardar
            </Button>
          </div>
        </Row>
        {appInfo?.proxyBaseUrl && (
          <Row label="Proxy activo">
            <Pill mono tone="jade">
              {appInfo.proxyBaseUrl}
            </Pill>
          </Row>
        )}
      </Group>

      <Group icon={Eraser} title="Mantenimiento">
        <Row label="Limpiar caché local" hint="Borra estados guardados de la interfaz (modos por obra, fuentes recordadas, cachés web). No cierra tu sesión.">
          <Button icon={Eraser} loading={clearing} onClick={clearCache}>
            Limpiar caché
          </Button>
        </Row>
        <Row label="Restablecer preferencias" hint="Vuelve a los valores por defecto de apariencia, lector, reproductor y explorar.">
          <Button
            variant="danger"
            icon={RotateCcw}
            onClick={() => {
              resetPreferences();
              toast('Preferencias restablecidas', 'success');
            }}
          >
            Restablecer
          </Button>
        </Row>
      </Group>

      <UpdatesGroup />

      <Group icon={SlidersHorizontal} title="Acerca de">
        <Row label="Versión">
          <span className="font-mono text-[12.5px] text-bone">v{appInfo?.version ?? '0.1.0'}</span>
        </Row>
        <Row label="Plataforma">
          <span className="font-mono text-[12.5px] text-bone">{isDesktop ? (appInfo?.platform ?? '—') : 'vista previa web'}</span>
        </Row>
        <Row label="Ruta de datos">
          <span className="max-w-[460px] truncate font-mono text-[12px] text-muted" title={dataDir}>
            {dataDir || '—'}
          </span>
        </Row>
        <Row label="Extensiones">
          <span className="max-w-[460px] truncate font-mono text-[12px] text-muted" title={appInfo?.userExtensionsDir}>
            {appInfo?.userExtensionsDir ?? '—'}
          </span>
        </Row>
        <div className="relative flex flex-wrap items-center gap-5 overflow-hidden px-5 py-5">
          <div className="k-seigaiha pointer-events-none absolute inset-0 opacity-50 [mask-image:linear-gradient(to_left,black,transparent_70%)]" />
          <CrabMark className="relative size-14 drop-shadow-[0_10px_24px_rgb(255_106_26/0.4)]" />
          <div className="relative flex flex-1 flex-col gap-1">
            <span className="font-display text-lg font-bold text-bone">Kaniyomi</span>
            <span className="text-[12.5px] text-muted">Lector de manga y reproductor de anime de escritorio, compatible con extensiones Mihon / Aniyomi. Apache-2.0.</span>
          </div>
          <Button className="relative" variant="outline" icon={ExternalLink} onClick={() => openUrl(DEFAULT_SYNC_SERVER_URL)}>
            kaniyomi.ishiroart.com
          </Button>
        </div>
      </Group>
    </>
  );
}
