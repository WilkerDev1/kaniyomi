import { UserRound } from 'lucide-react';
import { SyncServerSettings, TrackerSettings } from '@/components/TrackerSettings';
import { useSocial } from '@/lib/socialClient';
import { Row } from './kit';
import { group, type ScreenDef, type SettingsCtx } from './model';

function ProfileRow({ ctx }: { ctx: SettingsCtx }) {
  const { session } = useSocial();
  return (
    <Row
      icon={UserRound}
      title="Mi perfil"
      subtitle={session ? `${session.user.displayName} · @${session.user.username}` : 'Inicia sesión para sincronizar biblioteca y progreso'}
      onClick={() => ctx.open('profile')}
    />
  );
}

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
    group('Kaniyomi Sync', [
      { kind: 'custom', title: 'Mi perfil', subtitle: 'Cuenta, avatar, privacidad y contraseña', keywords: 'iniciar sesión cerrar comunidad', render: () => <ProfileRow ctx={ctx} /> },
      {
        kind: 'custom',
        title: 'Servidor de sincronización',
        keywords: 'kaniyomi sync url servidor',
        render: () => (
          // Its URL field and two buttons do not fit in one line on a phone.
          <div className="flex flex-col gap-4 px-4 py-2 [&_*]:min-w-0 max-md:[&>div:first-child>div:first-child]:flex-wrap max-md:[&>div:first-child>div:first-child>:first-child]:basis-full">
            <SyncServerSettings />
          </div>
        ),
      },
    ]),
  ],
};
