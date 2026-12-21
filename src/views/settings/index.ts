/** Every settings screen, in the order of the main list. */
import { BookOpen, Cloud, CodeXml, Compass, Download, Info, LibraryBig, MonitorPlay, Palette, RefreshCw, Server, ShieldHalf, type LucideIcon } from 'lucide-react';
import { aboutScreen, licensesScreen } from './about';
import { advancedScreen } from './advanced';
import { appearanceScreen } from './appearance';
import { browseScreen } from './browse';
import { dataScreen } from './data';
import { downloadsScreen } from './downloads';
import { libraryScreen } from './library';
import { migrationScreen } from './migration';
import type { ScreenDef, SettingsSection } from './model';
import { playerScreens } from './player';
import { readerScreen } from './reader';
import { securityScreen } from './security';
import { syncScreen } from './sync';
import { trackingScreen } from './tracking';

export const SCREENS: readonly ScreenDef[] = [
  appearanceScreen,
  libraryScreen,
  readerScreen,
  ...playerScreens,
  downloadsScreen,
  trackingScreen,
  syncScreen,
  browseScreen,
  migrationScreen,
  dataScreen,
  securityScreen,
  advancedScreen,
  aboutScreen,
  licensesScreen,
];

export const MAIN_LIST: ReadonlyArray<{ id: SettingsSection; icon: LucideIcon; title: string; subtitle?: string }> = [
  { id: 'appearance', icon: Palette, title: 'Apariencia', subtitle: 'Tema, formato de fecha y hora' },
  { id: 'library', icon: LibraryBig, title: 'Biblioteca', subtitle: 'Categorías, actualización global, deslizar capítulos' },
  { id: 'reader', icon: BookOpen, title: 'Lector', subtitle: 'Modo de lectura, pantalla, navegación' },
  { id: 'player', icon: MonitorPlay, title: 'Reproductor', subtitle: 'Reproductor interno, gestos, decodificadores, subtítulos' },
  { id: 'downloads', icon: Download, title: 'Descargas', subtitle: 'Descarga automática, descargar por adelantado' },
  { id: 'tracking', icon: RefreshCw, title: 'Seguimiento', subtitle: 'Sincronización de progreso, AniList y MyAnimeList' },
  { id: 'sync', icon: Cloud, title: 'Sincronización', subtitle: 'Servidor Kaniyomi, dispositivos y puente Suwayomi' },
  { id: 'browse', icon: Compass, title: 'Explorar', subtitle: 'Fuentes, extensiones, migración y búsqueda global' },
  { id: 'data', icon: Server, title: 'Datos y almacenamiento', subtitle: 'Copias de seguridad manuales y automáticas, almacenamiento' },
  { id: 'security', icon: ShieldHalf, title: 'Seguridad y privacidad', subtitle: 'Bloqueo de aplicación con PIN, pantalla segura, modo incógnito' },
  { id: 'advanced', icon: CodeXml, title: 'Avanzado', subtitle: 'Registros de diagnóstico, User-Agent, DoH, puerto del proxy' },
  { id: 'about', icon: Info, title: 'Acerca de' },
];

/** Where «Atrás» goes from a section opened directly. */
export function parentOf(section: SettingsSection): SettingsSection {
  if (section === 'categories') return 'library';
  if (section === 'download-queue') return 'downloads';
  if (section === 'profile') return 'sync';
  if (section === 'backup-create' || section === 'backup-restore') return 'data';
  return SCREENS.find((s) => s.id === section)?.parent ?? 'main';
}

const SECTIONS = new Set<string>(['main', 'categories', 'download-queue', 'profile', ...SCREENS.map((s) => s.id)]);

/** Accepts the category keys older screens pass to `openSettings()`. */
export function toSection(key: string | undefined): SettingsSection | null {
  if (!key) return null;
  const id = key === 'trackers' ? 'tracking' : key === 'backup' ? 'data' : key;
  return SECTIONS.has(id) ? (id as SettingsSection) : null;
}
