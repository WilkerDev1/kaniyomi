import { Cloud } from 'lucide-react';
import { ADVANCED, AUTO_SYNC, AdvancedRows, AutoSyncRow, ServiceRow } from '@/components/TrackerSettings';
import { group, type ScreenDef } from './model';

export const trackingScreen: ScreenDef = {
  id: 'tracking',
  title: 'Seguimiento',
  parent: 'main',
  build: (ctx) => [
    group('Servicios', [
      { kind: 'custom', ...AUTO_SYNC, keywords: 'tracker sincronizacion automatica', render: () => <AutoSyncRow /> },
      { kind: 'custom', title: 'AniList', subtitle: 'Cuenta y conexión', keywords: 'tracker token cuenta client id', render: () => <ServiceRow provider="anilist" /> },
      { kind: 'custom', title: 'MyAnimeList', subtitle: 'Cuenta y conexión', keywords: 'tracker mal token cuenta client id', render: () => <ServiceRow provider="mal" /> },
      { kind: 'info', text: 'Kaniyomi envía tu progreso, pero no trae el que marques allí. Vincula cada obra con «Seguimiento» en su ficha.' },
      { kind: 'custom', ...ADVANCED, keywords: 'tracker mal proxy cors redirect uri oauth pkce retorno', render: () => <AdvancedRows /> },
    ]),
    group('Entre tus dispositivos', [
      { kind: 'action', icon: Cloud, title: 'Cuenta y servidor de Kaniyomi Sync', subtitle: 'En Ajustes → Sincronización', onClick: () => ctx.open('sync') },
    ]),
  ],
};
