import { useLastSync } from '@/views/settings/sync';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CloudAlert, CloudOff, RefreshCw, UserPlus } from 'lucide-react';
import type { SocialGroup, UserProfile } from '@shared/social-types';
import { useApp } from '@/context/AppContext';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { formatRelative } from '@/lib/format';
import { isTypingTarget, useStoredState } from '@/lib/hooks';
import { fetchMe, useSocial } from '@/lib/socialClient';
import { M3Button, M3IconButton, M3Tabs, M3TopAppBar, m3Ripple } from '@/components/m3';
import { AddFriendSheet } from '@/components/social/AddFriendSheet';
import { ClubScreen } from '@/components/social/ClubScreen';
import { ClubsTab, memberCount } from '@/components/social/ClubsTab';
import { ConnectCard } from '@/components/social/ConnectCard';
import { FriendProfileModal, type ProfileTarget } from '@/components/social/FriendProfileModal';
import { FriendsTab } from '@/components/social/FriendsTab';
import { HomeTab } from '@/components/social/HomeTab';
import { ProfileStudio } from '@/components/social/ProfileStudio';
import { Avatar } from '@/components/social/SocialBits';
import { useCommunity, useFriendActions, useLibrarySync } from '@/components/social/useCommunity';

type Tab = 'home' | 'friends' | 'clubs';
type SubScreen = { kind: 'profile' } | { kind: 'club'; club: SocialGroup };

const TABS: ReadonlyArray<{ id: Tab; label: string }> = [
  { id: 'home', label: 'Inicio' },
  { id: 'friends', label: 'Amigos' },
  { id: 'clubs', label: 'Clubes' },
];

/** On wide windows the bars share the column of the content below them. */
const BAR_COLUMN = '[&>div]:mx-auto [&>div]:max-w-5xl';
const TABS_COLUMN = '[&>[role=tablist]]:mx-auto [&>[role=tablist]]:max-w-5xl';

/** Comunidad: friends' activity, friends and clubs. No chat (product decision). */
export function SocialView({ active }: { active: boolean }) {
  const { session } = useSocial();
  if (session) return <Community key={session.user.id} active={active} me={session.user} />;
  return (
    <div className="flex h-full flex-col bg-md-surface text-md-on-surface">
      <M3TopAppBar title="Comunidad" className={BAR_COLUMN} />
      <div className="k-scroll flex min-h-0 flex-1 flex-col overflow-y-auto">
        {/* Auto margins center it and, unlike justify-center, never clip the top on short screens. */}
        <div className="my-auto w-full">
          <ConnectCard />
        </div>
      </div>
    </div>
  );
}

const SpinningSync = ({ size }: { size?: number | string }) => <RefreshCw size={size} className="animate-spin [animation-duration:1.2s]" />;

function Community({ active, me }: { active: boolean; me: UserProfile }) {
  const { isMobile } = useApp();
  const syncMeta = useLastSync();
  const [storedTab, setTab] = useStoredState<Tab>('social.tab.v2', 'home');
  const tab = TABS.some((t) => t.id === storedTab) ? storedTab : 'home';
  const community = useCommunity(active);
  const actions = useFriendActions(community.friends);
  const { syncing, sync } = useLibrarySync(community.reload);
  const [profile, setProfile] = useState<ProfileTarget | null>(null);
  const [adding, setAdding] = useState(false);
  const [sub, setSub] = useState<SubScreen | null>(null);
  const scroller = useRef<HTMLDivElement>(null);

  // Refreshes the cached profile; an expired session logs out here.
  useEffect(() => {
    if (active) void fetchMe().catch(() => undefined);
  }, [active]);

  useEffect(() => {
    scroller.current?.scrollTo({ top: 0 });
  }, [tab]);

  const requests = community.people.incoming.length;
  const openClub = (club: SocialGroup) => setSub({ kind: 'club', club });
  // Cached content stays on screen, so say that it may be old.
  const stale = community.friends.error && community.friends.data;

  return (
    <div className="relative h-full bg-md-surface text-md-on-surface">
      <div className="flex h-full flex-col" inert={Boolean(sub)}>
        <M3TopAppBar
          title="Comunidad"
          className={BAR_COLUMN}
          actions={
            <>
              <M3IconButton icon={UserPlus} label="Añadir amigo" onClick={() => setAdding(true)} />
              <M3IconButton
                icon={syncing ? SpinningSync : syncMeta.lastError ? CloudAlert : RefreshCw}
                label={
                  syncing
                    ? 'Sincronizando…'
                    : syncMeta.lastError
                      ? 'Reintentar sincronización'
                      : `Sincronizar biblioteca${syncMeta.lastSyncAt ? ` (última vez ${formatRelative(syncMeta.lastSyncAt)})` : ''}`
                }
                aria-busy={syncing}
                className={syncMeta.lastError && !syncing ? 'text-md-error!' : undefined}
                onClick={() => void sync()}
              />
              <button
                type="button"
                aria-label="Mi perfil"
                title="Mi perfil"
                onPointerDown={m3Ripple}
                onClick={() => setSub({ kind: 'profile' })}
                className="m3-state-layer inline-flex size-12 items-center justify-center rounded-full before:inset-1 after:inset-1"
              >
                <Avatar url={me.avatarUrl} name={me.displayName} size={32} />
              </button>
            </>
          }
        />
        <M3Tabs
          ariaLabel="Secciones de Comunidad"
          scrollable={!isMobile}
          className={TABS_COLUMN}
          value={tab}
          onChange={setTab}
          tabs={TABS.map((t) => (t.id === 'friends' && requests > 0 ? { ...t, count: requests } : t))}
        />
        <div ref={scroller} role="tabpanel" aria-label={TABS.find((t) => t.id === tab)?.label} className="k-scroll flex min-h-0 flex-1 flex-col overflow-y-auto">
          {stale && (
            <div role="status" className="mx-auto flex w-full max-w-5xl items-center gap-3 px-4 py-1 text-body-medium text-md-on-surface-variant">
              <CloudOff size={20} aria-hidden="true" className="shrink-0" />
              <span className="flex-1">Sin conexión. Esto es lo último que vimos.</span>
              <M3Button variant="text" onClick={community.reload}>
                Reintentar
              </M3Button>
            </div>
          )}
          {tab === 'home' && (
            <HomeTab active={active} community={community} myId={me.id} onProfile={setProfile} onClub={openClub} onAddFriend={() => setAdding(true)} />
          )}
          {tab === 'friends' && <FriendsTab community={community} actions={actions} onProfile={setProfile} onAddFriend={() => setAdding(true)} />}
          {tab === 'clubs' && <ClubsTab active={active && !sub} community={community} me={me} onClub={openClub} />}
        </div>
      </div>

      {sub && (
        <SubScreenFrame
          active={active}
          title={sub.kind === 'profile' ? 'Mi perfil' : sub.club.name}
          subtitle={sub.kind === 'club' ? memberCount(sub.club.memberCount) : undefined}
          onBack={() => setSub(null)}
        >
          {sub.kind === 'profile' ? (
            <div className="mx-auto w-full max-w-5xl px-4 pt-1 pb-8">
              <ProfileStudio />
            </div>
          ) : (
            <ClubScreen club={sub.club} active={active} me={me} onProfile={setProfile} />
          )}
        </SubScreenFrame>
      )}

      <AddFriendSheet
        open={adding}
        onClose={() => setAdding(false)}
        friendCode={me.friendCode}
        onSent={(rec) => community.friends.setData((prev) => [...(prev ?? []).filter((f) => f.friendshipId !== rec.friendshipId), rec])}
      />
      <FriendProfileModal target={profile} onClose={() => setProfile(null)} onRemove={(f) => void actions.remove(f, `${f.user.displayName} ya no está entre tus amigos`)} />
    </div>
  );
}

/** Screen pushed over the tabs; Android back, Escape and the arrow all pop it. */
function SubScreenFrame({ active, title, subtitle, onBack, children }: { active: boolean; title: string; subtitle?: string; onBack: () => void; children: ReactNode }) {
  useBackHandler(active, BACK_PRIORITY.SUBVIEW, () => {
    onBack();
    return true;
  });
  const back = useRef(onBack);
  useEffect(() => {
    back.current = onBack;
  });
  useEffect(() => {
    if (!active) return;
    // Open sheets and dialogs take Escape first (capture phase).
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !e.defaultPrevented && !isTypingTarget(e.target)) back.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active]);

  return (
    <div className="absolute inset-0 z-20 flex animate-slide-in-right flex-col bg-md-surface">
      <M3TopAppBar title={title} subtitle={subtitle} onBack={onBack} className={BAR_COLUMN} />
      <div className="k-scroll flex min-h-0 flex-1 flex-col overflow-y-auto">{children}</div>
    </div>
  );
}
