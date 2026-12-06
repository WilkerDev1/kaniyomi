import { useState } from 'react';
import { BookOpen, Clapperboard, EyeOff } from 'lucide-react';
import type { FriendRecord, UserProfile } from '@shared/social-types';
import { useApp } from '@/context/AppContext';
import { getUserProfile, useSocial } from '@/lib/socialClient';
import { formatRelative } from '@/lib/format';
import { M3BottomSheet, M3Button, M3Dialog, M3KaomojiEmpty, M3SectionHeader } from '@/components/m3';
import { ExtensionRow, useInstallSharedExtension } from './ExtensionShare';
import { Group, PosterRow, ProfileHeader, StatDuel, isLive } from './SocialBits';
import { toDisplayStats, useMyStats } from './useStats';
import { useCommunityData } from './useCommunity';

export interface ProfileTarget {
  username: string;
  /** Painted while the full profile loads. */
  seed?: UserProfile;
  /** Present for friends: allows removing them. */
  friendship?: FriendRecord;
}

/** A friend's (or club member's) profile: who they are, how you compare, what they love. */
export function FriendProfileModal({ target, onClose, onRemove }: { target: ProfileTarget | null; onClose: () => void; onRemove?: (f: FriendRecord) => void }) {
  return (
    <M3BottomSheet open={Boolean(target)} onClose={onClose} ariaLabel={target ? `Perfil de @${target.username}` : undefined}>
      {target && <ProfileBody key={target.username} target={target} onClose={onClose} onRemove={onRemove} />}
    </M3BottomSheet>
  );
}

function ProfileBody({ target, onClose, onRemove }: { target: ProfileTarget; onClose: () => void; onRemove?: (f: FriendRecord) => void }) {
  const { dataVersion } = useApp();
  const { session } = useSocial();
  const bundle = useCommunityData(() => getUserProfile(target.username), [target.username]);
  const installer = useInstallSharedExtension();
  const mine = useMyStats(session?.user.stats, dataVersion);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const profile = bundle.data?.profile ?? target.seed;
  if (!profile) {
    return bundle.error ? (
      <M3KaomojiEmpty kaomoji="(·Д·。)" message={bundle.error} action={{ label: 'Reintentar', onClick: bundle.reload }} />
    ) : (
      <div role="status" aria-label="Cargando perfil" className="flex flex-col gap-4 px-4 pb-8">
        <span className="k-skeleton h-32 rounded-[28px]" />
        <span className="k-skeleton h-7 w-1/2 rounded-full" />
        <span className="k-skeleton h-40 rounded-3xl" />
      </div>
    );
  }

  const isMe = profile.id === session?.user.id;
  const theirs = toDisplayStats(profile.stats);
  const activity = profile.currentlyActive;
  const ActivityIcon = activity?.type === 'anime' ? Clapperboard : BookOpen;
  const favorites = bundle.data?.favorites ?? [];
  const extensions = bundle.data?.sharedExtensions ?? [];
  const firstName = profile.displayName.split(/\s+/)[0];

  return (
    <div className="flex flex-col gap-2 pb-2">
      <div className="px-4">
        <ProfileHeader
          surface="bg-md-surface-container-low"
          bannerColor={profile.bannerColor}
          avatarUrl={profile.avatarUrl}
          displayName={profile.displayName}
          username={profile.username}
          badge={profile.role === 'admin' ? 'Admin' : undefined}
          bio={profile.bio}
        />
        {activity && (
          <p className="mt-4 flex items-center gap-3 rounded-2xl bg-md-surface-container-high px-4 py-3 text-body-medium text-md-on-surface">
            <ActivityIcon size={20} aria-hidden="true" className="shrink-0 text-md-primary" />
            <span className="min-w-0 flex-1">
              {isLive(activity) ? (activity.type === 'manga' ? 'Leyendo ' : 'Viendo ') : `${formatRelative(activity.updatedAt).replace(/^./, (c) => c.toUpperCase())}: `}
              <span className="font-medium">{activity.title}</span>, {activity.itemName}
            </span>
          </p>
        )}
      </div>

      {!isMe && (
        <section>
          <M3SectionHeader>Comparación de estadísticas</M3SectionHeader>
          {profile.shareStats === false ? (
            <PrivateNote>{firstName} prefiere no compartir sus números.</PrivateNote>
          ) : (
            <div className="px-4 pt-1 pb-3">
              <StatDuel
                theirName={firstName}
                rows={[
                  { label: 'Capítulos', mine: mine.chapters, theirs: theirs.chapters },
                  { label: 'Episodios', mine: mine.episodes, theirs: theirs.episodes },
                  { label: 'Horas de anime', mine: mine.hours, theirs: theirs.hours, unit: ' h' },
                  { label: 'En biblioteca', mine: mine.manga + mine.anime, theirs: theirs.manga + theirs.anime },
                ]}
              />
            </div>
          )}
        </section>
      )}

      <section>
        <M3SectionHeader>Favoritos</M3SectionHeader>
        {profile.shareFavorites === false && !isMe ? (
          <PrivateNote>Su lista de favoritos es privada.</PrivateNote>
        ) : bundle.loading && !bundle.data ? (
          <div className="flex gap-3 overflow-hidden px-4">
            {Array.from({ length: 6 }, (_, i) => (
              <span key={i} className="k-skeleton aspect-[2/3] w-26 shrink-0 rounded-lg" />
            ))}
          </div>
        ) : bundle.error ? (
          <p className="px-4 text-body-medium text-md-on-surface-variant">{bundle.error}</p>
        ) : favorites.length > 0 ? (
          <PosterRow items={favorites} onOpened={onClose} />
        ) : (
          <p className="px-4 text-body-medium text-md-on-surface-variant">{firstName} todavía no tiene favoritos.</p>
        )}
      </section>

      {extensions.length > 0 && (
        <section className="px-4">
          <M3SectionHeader className="px-0!">
            Extensiones que comparte
          </M3SectionHeader>
          <Group tone="high">
            {extensions.map((ext) => (
              <ExtensionRow key={ext.id} ext={ext} installer={installer} mine={isMe} />
            ))}
          </Group>
        </section>
      )}

      {target.friendship && onRemove && (
        <div className="flex justify-center pt-4">
          <M3Button variant="text" danger className="h-12 px-6" onClick={() => setConfirmRemove(true)}>
            Eliminar de mis amigos
          </M3Button>
        </div>
      )}

      {installer.dialog}
      <M3Dialog
        open={confirmRemove}
        onClose={() => setConfirmRemove(false)}
        title={`¿Eliminar a ${firstName}?`}
        actions={[
          { label: 'Cancelar', onClick: () => setConfirmRemove(false) },
          {
            label: 'Eliminar',
            danger: true,
            onClick: () => {
              if (target.friendship) onRemove?.(target.friendship);
              onClose();
            },
          },
        ]}
      >
        Dejaréis de ver vuestra actividad. Para volver a ser amigos tendrás que enviarle otra solicitud.
      </M3Dialog>
    </div>
  );
}

function PrivateNote({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex items-center gap-3 px-4 pb-2 text-body-medium text-md-on-surface-variant">
      <EyeOff size={20} aria-hidden="true" className="shrink-0" />
      <span>{children}</span>
    </p>
  );
}
