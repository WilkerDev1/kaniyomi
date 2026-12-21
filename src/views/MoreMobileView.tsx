import { useState, useSyncExternalStore, type ReactNode } from 'react';
import {
  ChartLine,
  CircleHelp,
  CloudOff,
  CodeXml,
  Download,
  Glasses,
  History,
  Info,
  MonitorCog,
  Server,
  Settings,
  Tag,
  Users,
  type LucideIcon,
} from 'lucide-react';
import type { UpdateInfo } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { cn } from '@/lib/cn';
import { getPreferences, setPreferences, subscribePreferences } from '@/lib/preferences';
import { writeRaw } from '@/lib/storage';
import { IconUpdatesOutlined } from '@/components/m3';
import { CrabMark } from '@/components/ui';
import { CategoriesView } from './CategoriesView';
import { DownloadsView, isPendingDownload, useDownloads } from './DownloadsView';
import { HistoryView } from './HistoryView';
import { StatisticsView } from './StatisticsView';

/* ───────────── «Solo descargados» / «Modo incógnito» flags ───────────── */

export interface MoreFlags {
  downloadedOnly: boolean;
  incognito: boolean;
}

/** Fired on `window` whenever either flag changes, from here or from Ajustes; `detail` is the full `MoreFlags`. */
export const MORE_FLAGS_EVENT = 'kaniyomi:more-flags-changed';
/** localStorage key of «Solo descargados» (`true` / `false`). Incognito is `incognitoMode` in the preferences store. */
export const DOWNLOADED_ONLY_KEY = 'kaniyomi:downloadedOnly';

function loadDownloadedOnly(): boolean {
  try {
    return localStorage.getItem(DOWNLOADED_ONLY_KEY) === 'true';
  } catch {
    return false;
  }
}

let flags: MoreFlags = { downloadedOnly: loadDownloadedOnly(), incognito: getPreferences().incognitoMode };

function update(patch: Partial<MoreFlags>): void {
  const next = { ...flags, ...patch };
  if (next.downloadedOnly === flags.downloadedOnly && next.incognito === flags.incognito) return;
  flags = next;
  window.dispatchEvent(new CustomEvent<MoreFlags>(MORE_FLAGS_EVENT, { detail: flags }));
}

// «Modo incógnito» also lives in Ajustes → Seguridad: both switches share one value.
subscribePreferences(() => update({ incognito: getPreferences().incognitoMode }));
window.addEventListener('storage', (e) => {
  if (e.key === DOWNLOADED_ONLY_KEY) update({ downloadedOnly: e.newValue === 'true' });
});

export function getMoreFlags(): MoreFlags {
  return flags;
}

export function setMoreFlag(flag: keyof MoreFlags, value: boolean): void {
  if (flag === 'incognito') {
    setPreferences({ incognitoMode: value });
    return;
  }
  writeRaw(DOWNLOADED_ONLY_KEY, String(value)); // if it does not fit, it stays in memory
  update({ downloadedOnly: value });
}

function subscribeFlags(listener: () => void): () => void {
  window.addEventListener(MORE_FLAGS_EVENT, listener);
  return () => window.removeEventListener(MORE_FLAGS_EVENT, listener);
}

export function useMoreFlags(): MoreFlags {
  return useSyncExternalStore(subscribeFlags, getMoreFlags);
}

/* ───────────── Screen ───────────── */

export type MoreDestination =
  | 'updates'
  | 'history'
  | 'downloads'
  | 'categories'
  | 'social'
  | 'statistics'
  | 'storage'
  | 'settings'
  | 'player-settings'
  | 'studio'
  | 'about';

export interface MoreMobileViewProps {
  active?: boolean;
  /** Receives a `MoreDestination`. Without it the screen opens its sub-screens by itself. */
  onNavigate?: (dest: string) => void;
  /** Both default to the app context. */
  onOpenUpdate?: () => void;
  updateInfo?: UpdateInfo | null;
}

const HELP_URL = 'https://github.com/WilkerDev1/kaniyomi/tree/main/docs';

const SUB_SCREENS = {
  history: HistoryView,
  downloads: DownloadsView,
  categories: CategoriesView,
  statistics: StatisticsView,
};

/** Aniyomi «Más» screen (mobile and desktop). */
export function MoreMobileView({ active = true, onNavigate, onOpenUpdate, updateInfo: updateInfoProp }: MoreMobileViewProps) {
  const app = useApp();
  const { downloadedOnly, incognito } = useMoreFlags();
  const [sub, setSub] = useState<keyof typeof SUB_SCREENS | null>(null);
  const downloads = useDownloads(active && !sub);
  const pending = (downloads.data ?? []).filter(isPendingDownload).length;
  const updateInfo = updateInfoProp === undefined ? app.updateInfo : updateInfoProp;
  useBackHandler(active && sub !== null && !onNavigate, BACK_PRIORITY.SUBVIEW, () => {
    setSub(null);
    return true;
  });

  const go = (dest: MoreDestination) => {
    if (onNavigate) return onNavigate(dest);
    switch (dest) {
      case 'history':
      case 'downloads':
      case 'categories':
      case 'statistics':
        return setSub(dest);
      case 'storage':
        return app.openSettings('backup');
      case 'player-settings':
        return app.openSettings('player');
      case 'about':
        return app.openSettings('advanced');
      default:
        return app.navigate(dest);
    }
  };

  const openHelp = async () => {
    try {
      await api().openExternalUrl(HELP_URL);
    } catch (err) {
      app.toast(`No se pudo abrir la ayuda: ${errorMessage(err)}`, 'error');
    }
  };

  if (sub && !onNavigate) {
    const Sub = SUB_SCREENS[sub];
    return <Sub active={active} onBack={() => setSub(null)} />;
  }

  return (
    <div className="k-scroll h-full overflow-y-auto bg-[var(--md-surface)] text-[var(--md-on-surface)]">
      <div className="mx-auto w-full max-w-[720px] pb-4">
        <div className="flex h-44 items-center justify-center">
          <CrabMark alt="Kaniyomi" className="size-20" />
        </div>
        <Divider />

        <ToggleRow
          icon={CloudOff}
          title="Solo descargados"
          subtitle="Filtra todas las entradas de tu biblioteca"
          checked={downloadedOnly}
          onChange={(v) => setMoreFlag('downloadedOnly', v)}
        />
        <ToggleRow
          icon={Glasses}
          title="Modo incógnito"
          subtitle="Pausa el historial de lectura y reproducción"
          checked={incognito}
          onChange={(v) => setMoreFlag('incognito', v)}
        />
        <Divider />

        <Row
          icon={IconUpdatesOutlined}
          label="Novedades"
          description="Últimos capítulos y episodios de tu biblioteca"
          onClick={() => go('updates')}
        />
        <Row icon={History} label="Historial" onClick={() => go('history')} />
        <Row
          icon={Download}
          label="Cola de descargas"
          onClick={() => go('downloads')}
          badge={
            pending > 0 && (
              <span
                aria-label={`${pending} pendientes`}
                className="flex h-6 min-w-6 items-center justify-center rounded-full bg-[var(--md-primary)] px-2 text-[12px] font-medium text-[var(--md-on-primary)] tabular-nums"
              >
                {pending}
              </span>
            )
          }
        />
        <Row icon={Tag} label="Categorías" onClick={() => go('categories')} />
        {/* On mobile the navigation bar already has it. */}
        {!app.isMobile && <Row icon={Users} label="Comunidad" onClick={() => go('social')} />}
        <Row icon={ChartLine} label="Estadísticas" onClick={() => go('statistics')} />
        <Row icon={Server} label="Datos y almacenamiento" onClick={() => go('storage')} />
        <Divider />

        <Row icon={Settings} label="Ajustes" onClick={() => go('settings')} />
        <Row icon={MonitorCog} label="Ajustes del reproductor" onClick={() => go('player-settings')} />
        {!app.isMobile && <Row icon={CodeXml} label="Taller Dev" onClick={() => go('studio')} />}
        <div className="flex items-center">
          <Row icon={Info} label="Acerca de" dot={Boolean(updateInfo?.available)} onClick={() => go('about')} />
          {updateInfo?.available && (
            <button
              type="button"
              onClick={onOpenUpdate ?? app.openUpdateModal}
              className="mr-2 h-10 shrink-0 rounded-full px-3 text-[14px] font-medium text-[var(--md-primary)] transition-colors hover:bg-[var(--md-primary)]/8"
            >
              Actualizar
            </button>
          )}
        </div>
        <Row icon={CircleHelp} label="Ayuda" onClick={() => void openHelp()} />
      </div>
    </div>
  );
}

function Divider() {
  return <div className="h-px bg-[var(--md-outline-variant)]" />;
}

const rowClass =
  'flex w-full min-w-0 items-center gap-7 px-4 text-left transition-colors hover:bg-[var(--md-on-surface)]/5 active:bg-[var(--md-on-surface)]/10';

function Row({
  icon: Icon,
  label,
  description,
  onClick,
  badge,
  dot,
}: {
  icon: LucideIcon | typeof IconUpdatesOutlined;
  label: string;
  description?: string;
  onClick: () => void;
  badge?: ReactNode;
  dot?: boolean;
}) {
  return (
    <button type="button" onClick={onClick} className={cn(rowClass, 'min-h-16 py-3')}>
      <span className="relative shrink-0 text-[var(--md-primary)]">
        <Icon aria-hidden size={24} strokeWidth={1.9} />
        {dot && (
          <span
            role="img"
            aria-label="Actualización disponible"
            className="absolute -top-0.5 -right-1 size-2 rounded-full bg-[var(--md-error,var(--color-danger))]"
          />
        )}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-[16px] leading-6 break-words">{label}</span>
        {description && <span className="text-[13px] leading-[18px] text-[var(--md-on-surface-variant)]">{description}</span>}
      </span>
      {badge}
    </button>
  );
}

function ToggleRow({
  icon: Icon,
  title,
  subtitle,
  checked,
  onChange,
}: {
  icon: LucideIcon;
  title: string;
  subtitle: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <button type="button" role="switch" aria-checked={checked} onClick={() => onChange(!checked)} className={cn(rowClass, 'min-h-20 py-3')}>
      <Icon aria-hidden size={24} strokeWidth={1.9} className="shrink-0 text-[var(--md-primary)]" />
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-[16px] leading-6">{title}</span>
        <span className="text-[13px] leading-[18px] text-[var(--md-on-surface-variant)]">{subtitle}</span>
      </span>
      {/* M3 switch: 52×32 track, handle grows from 16 to 24 px when on. */}
      <span
        aria-hidden
        className={cn(
          'relative h-8 w-[52px] shrink-0 rounded-full border-2 transition-colors duration-200',
          checked ? 'border-[var(--md-primary)] bg-[var(--md-primary)]' : 'border-[var(--md-outline)] bg-[var(--md-surface-container-high)]',
        )}
      >
        <span
          className={cn(
            'absolute top-1/2 -translate-y-1/2 rounded-full transition-all duration-200',
            checked ? 'left-[22px] size-6 bg-[var(--md-on-primary)]' : 'left-1.5 size-4 bg-[var(--md-outline)]',
          )}
        />
      </span>
    </button>
  );
}
