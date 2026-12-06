/**
 * Top-level destinations shared by the mobile navigation bar and the desktop rail.
 *
 * Both bars work uncontrolled through `useApp()`, or controlled with `active` + `onSelect`.
 * `NAV_TARGETS` is the only place that ties a destination to an app view.
 */
import { useApp, type ViewKey } from '@/context/AppContext';
import {
  IconAnimeFilled,
  IconAnimeOutlined,
  IconBrowseFilled,
  IconBrowseOutlined,
  IconCode,
  IconCommunityFilled,
  IconCommunityOutlined,
  IconHistory,
  IconMangaFilled,
  IconMangaOutlined,
  IconMoreHoriz,
  IconUpdatesFilled,
  IconUpdatesOutlined,
  type M3Icon,
} from './icons';

export type NavDestinationId = 'anime' | 'manga' | 'updates' | 'browse' | 'social' | 'history' | 'more' | 'studio';

export interface NavDestination {
  id: NavDestinationId;
  label: string;
  /** Outlined, shown while inactive. */
  icon: M3Icon;
  /** Filled, shown while active. */
  activeIcon: M3Icon;
}

export const NAV_DESTINATIONS: Record<NavDestinationId, NavDestination> = {
  anime: { id: 'anime', label: 'Anime', icon: IconAnimeOutlined, activeIcon: IconAnimeFilled },
  manga: { id: 'manga', label: 'Manga', icon: IconMangaOutlined, activeIcon: IconMangaFilled },
  updates: { id: 'updates', label: 'Novedades', icon: IconUpdatesOutlined, activeIcon: IconUpdatesFilled },
  browse: { id: 'browse', label: 'Explorar', icon: IconBrowseOutlined, activeIcon: IconBrowseFilled },
  social: { id: 'social', label: 'Comunidad', icon: IconCommunityOutlined, activeIcon: IconCommunityFilled },
  history: { id: 'history', label: 'Historial', icon: IconHistory, activeIcon: IconHistory },
  more: { id: 'more', label: 'Más', icon: IconMoreHoriz, activeIcon: IconMoreHoriz },
  studio: { id: 'studio', label: 'Taller Dev', icon: IconCode, activeIcon: IconCode },
};

/** Bottom bar order: five tabs, the M3 maximum. Novedades and Historial open from «Más». */
export const NAV_BAR_IDS = ['anime', 'manga', 'social', 'browse', 'more'] as const satisfies readonly NavDestinationId[];
/** Rail order; `Alt+1…7` follows it. Taller Dev sits apart, at the bottom of the rail. */
export const NAV_RAIL_IDS = [
  'manga',
  'anime',
  'updates',
  'social',
  'browse',
  'history',
  'more',
] as const satisfies readonly NavDestinationId[];

const NAV_TARGETS: Record<NavDestinationId, ViewKey> = {
  anime: 'anime',
  manga: 'manga',
  updates: 'updates',
  browse: 'browse',
  social: 'social',
  history: 'history',
  more: 'more',
  studio: 'studio',
};

export interface NavControl {
  /** Highlighted destination; derived from the current view when omitted. */
  active?: NavDestinationId | null;
  onSelect?: (id: NavDestinationId) => void;
}

/** Resolves the highlighted destination and the press handler for a bar that shows `ids`. */
export function useNavDestinations(ids: readonly NavDestinationId[], control: NavControl = {}) {
  const { view, navigate } = useApp();

  const derived = (): NavDestinationId => {
    if (view === 'studio') return 'studio';
    if (view === 'extensions') return 'browse';
    // A view with its own destination wins; everything else lives under «Más» (Aniyomi behaviour).
    return ids.find((id) => NAV_TARGETS[id] === view) ?? 'more';
  };

  const select = (id: NavDestinationId) => navigate(NAV_TARGETS[id]);

  return {
    items: ids.map((id) => NAV_DESTINATIONS[id]),
    active: control.active === undefined ? derived() : control.active,
    select: control.onSelect ?? select,
  };
}
