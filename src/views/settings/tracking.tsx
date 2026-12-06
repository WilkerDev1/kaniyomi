import { Cloud } from 'lucide-react';
import { TrackerSettings } from '@/components/TrackerSettings';
import { group, type ScreenDef } from './model';

export const trackingScreen: ScreenDef = {
  id: 'tracking',
  title: 'Seguimiento',
  parent: 'main',
  build: (ctx) => [
    group('Servicios', [
      {
        kind: 'custom',
        title: 'AniList y MyAnimeList',
        subtitle: 'Sincronización automática del progreso',
        keywords: 'tracker mal token cuenta',
        render: () => (
          <div className="flex flex-col gap-4 px-4 py-2">
            <TrackerSettings />
          </div>
        ),
      },
      { kind: 'info', text: 'La sincronización es unidireccional: Kaniyomi actualiza el progreso en el servicio. Vincula cada obra con el botón «Seguimiento» de su ficha.' },
    ]),
    group('Entre tus dispositivos', [
      { kind: 'action', icon: Cloud, title: 'Cuenta y servidor de Kaniyomi Sync', subtitle: 'En Ajustes → Sincronización', onClick: () => ctx.open('sync') },
    ]),
  ],
};
