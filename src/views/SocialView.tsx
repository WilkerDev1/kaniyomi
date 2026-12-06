import { useEffect, useState } from 'react';
import { Inbox, LogOut, Rss, Settings2, UserPlus, UsersRound, WifiOff } from 'lucide-react';
import type { UserProfile } from '@shared/social-types';
import { cn } from '@/lib/cn';
import { useApp } from '@/context/AppContext';
import { errorMessage } from '@/lib/api';
import { useStoredState } from '@/lib/hooks';
import { fetchMe, isOfflineError, logout, useSocial } from '@/lib/socialClient';
import { Button, PageHeader, Segmented } from '@/components/ui';
import { Avatar } from '@/components/social/SocialBits';
import { ActivityFeed, FriendsPanel } from '@/components/social/FriendsPanel';
import { GroupsPanel } from '@/components/social/GroupsPanel';
import { SharedHubPanel } from '@/components/social/SharedHubPanel';
import { ConnectCard } from '@/components/social/ConnectCard';

type SocialTab = 'friends' | 'shared' | 'groups' | 'activity';
const TABS: SocialTab[] = ['friends', 'shared', 'groups', 'activity'];

/**
 * Comunidad: perfiles, favoritos, estadísticas, extensiones y obras compartidas,
 * clubes con ranking y watch party. Sin chat (decisión de producto).
 * El perfil propio se edita en Ajustes → Mi Perfil.
 */
export function SocialView({ active }: { active: boolean }) {
  const { navigate, isMobile, openSettings } = useApp();
  const { session } = useSocial();
  const [storedTab, setTab] = useStoredState<SocialTab>('social.tab', 'friends');
  const tab: SocialTab = TABS.includes(storedTab) ? storedTab : 'friends';
  const [offline, setOffline] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  // Refresh the cached profile when entering the view.
  useEffect(() => {
    if (!active || !session) return;
    let alive = true;
    setChecking(true);
    fetchMe()
      .then(() => alive && setOffline(null))
      .catch((e) => alive && setOffline(isOfflineError(e) ? errorMessage(e) : null))
      .finally(() => alive && setChecking(false));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, session?.token]);

  return (
    <div className="k-scroll h-full overflow-y-auto">
      <div className={cn('mx-auto flex max-w-[1240px] flex-col', isMobile ? 'px-4 pt-4 pb-8 [&_[role=tablist]]:max-w-full [&_[role=tablist]]:overflow-x-auto [&_[role=tablist]]:[scrollbar-width:none]' : 'px-8 pt-8 pb-16')}>
        <PageHeader
          compact={isMobile}
          title="Comunidad"
          kanji="仲間"
          subtitle="Perfiles, favoritos, estadísticas y todo lo que compartes con tus amigos y clubes."
          actions={session ? <SessionChip user={session.user} serverUrl={session.serverUrl} onEdit={() => (isMobile ? openSettings('profile') : navigate('settings'))} /> : undefined}
        >
          {session && (
            <Segmented<SocialTab>
              value={tab}
              onChange={setTab}
              className="self-start"
              options={[
                { value: 'friends', label: 'Amigos y Perfiles', icon: UserPlus },
                { value: 'shared', label: 'Compartidos', icon: Inbox },
                { value: 'groups', label: 'Grupos / Clubes', icon: UsersRound },
                { value: 'activity', label: 'Actividad', icon: Rss },
              ]}
            />
          )}
        </PageHeader>

        {!session ? (
          <ConnectCard />
        ) : (
          <>
            {offline && (
              <div className="mb-5 flex items-center gap-3 rounded-xl border border-amber/30 bg-amber/[0.06] px-4 py-3 text-[13px] text-amber">
                <WifiOff size={16} className="shrink-0" />
                <span className="flex-1">Sin conexión con {session.serverUrl}. La biblioteca local sigue funcionando.</span>
                <Button size="xs" variant="ghost" loading={checking} onClick={() => fetchMe().then(() => setOffline(null)).catch(() => undefined)}>
                  Reintentar
                </Button>
              </div>
            )}
            {tab === 'friends' && <FriendsPanel />}
            {tab === 'shared' && <SharedHubPanel active={active && tab === 'shared'} />}
            {tab === 'groups' && <GroupsPanel active={active && tab === 'groups'} me={session.user} />}
            {tab === 'activity' && <ActivityFeed active={active && tab === 'activity'} />}
          </>
        )}
      </div>
    </div>
  );
}

function SessionChip({ user, serverUrl, onEdit }: { user: UserProfile; serverUrl: string; onEdit: () => void }) {
  const { toast } = useApp();
  return (
    <div className="flex items-center gap-3 rounded-xl border border-line bg-panel py-1.5 pr-1.5 pl-2">
      <Avatar url={user.avatarUrl} name={user.displayName} size={32} />
      <div className="flex flex-col leading-tight">
        <span className="text-[13px] font-semibold text-bone">{user.displayName}</span>
        <span className="font-mono text-[10.5px] text-faint">
          @{user.username} · {serverUrl.replace(/^https?:\/\//, '')}
        </span>
      </div>
      <Button size="sm" variant="ghost" icon={Settings2} onClick={onEdit} title="Ajustes → Mi Perfil">
        Mi perfil
      </Button>
      <Button
        size="sm"
        variant="ghost"
        icon={LogOut}
        onClick={() => {
          logout();
          toast('Sesión cerrada');
        }}
      >
        Salir
      </Button>
    </div>
  );
}
