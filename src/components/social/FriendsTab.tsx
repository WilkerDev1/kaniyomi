import type { FriendRecord, UserProfile } from '@shared/social-types';
import { formatCount } from '@/lib/format';
import { M3Button, M3KaomojiEmpty, M3ListItem, M3SectionHeader } from '@/components/m3';
import type { ProfileTarget } from './FriendProfileModal';
import { Avatar, LoadingRows, isLive } from './SocialBits';
import type { Community, useFriendActions } from './useCommunity';

const plural = (n: number, one: string, many: string) => `${formatCount(n)} ${n === 1 ? one : many}`;

/** Second line for a friend: what they are on right now, or else their library. The @handle lives in their profile. */
export function friendStatus(user: UserProfile): string {
  const activity = user.currentlyActive;
  // The server keeps the last title forever; only a recent one is «now».
  if (activity && isLive(activity)) return `${activity.type === 'manga' ? 'Leyendo' : 'Viendo'} ${activity.title}`;
  if (user.shareStats === false) return 'Estadísticas privadas';
  return `${plural(user.stats.mangaInLibrary, 'manga', 'mangas')} · ${plural(user.stats.animeInLibrary, 'anime', 'animes')}`;
}

export function FriendsTab({
  community,
  actions,
  onProfile,
  onAddFriend,
}: {
  community: Community;
  actions: ReturnType<typeof useFriendActions>;
  onProfile: (target: ProfileTarget) => void;
  onAddFriend: () => void;
}) {
  const { friends, people } = community;
  if (!friends.data) {
    return friends.error ? <M3KaomojiEmpty kaomoji="(·Д·。)" message={friends.error} action={{ label: 'Reintentar', onClick: friends.reload }} /> : <LoadingRows />;
  }
  const { accepted, incoming, outgoing } = people;
  if (friends.data.length === 0) {
    return <M3KaomojiEmpty kaomoji="(·ω·)" message="Leer en compañía mola más. Pásale tu código a alguien." action={{ label: 'Añadir un amigo', onClick: onAddFriend }} />;
  }
  const openProfile = (f: FriendRecord) => onProfile({ username: f.user.username, seed: f.user, friendship: f.status === 'accepted' ? f : undefined });
  const grouped = incoming.length > 0 || outgoing.length > 0;

  return (
    <div className="mx-auto w-full max-w-5xl pb-6">
      {incoming.length > 0 && (
        <section>
          <M3SectionHeader>{incoming.length === 1 ? 'Quiere ser tu amigo' : 'Quieren ser tus amigos'}</M3SectionHeader>
          <ul className="grid gap-2 px-4 min-[840px]:grid-cols-2">
            {incoming.map((f) => {
              const busy = actions.busy === f.friendshipId;
              return (
                <li key={f.friendshipId} className="flex flex-col gap-3 rounded-3xl bg-md-surface-container-low p-4 sm:flex-row sm:items-center">
                  <div className="flex min-w-0 flex-1 items-center gap-4">
                    <Avatar url={f.user.avatarUrl} name={f.user.displayName} size={48} />
                    <p className="flex min-w-0 flex-col">
                      <span className="truncate text-title-medium text-md-on-surface">{f.user.displayName}</span>
                      <span className="truncate text-body-medium text-md-on-surface-variant">@{f.user.username}</span>
                    </p>
                  </div>
                  <div className="flex gap-2">
                    <M3Button variant="text" disabled={busy} onClick={() => void actions.remove(f, 'Solicitud ignorada')} className="order-2 flex-1 sm:order-1 sm:flex-none" aria-label={`Ignorar a ${f.user.displayName}`}>
                      Ignorar
                    </M3Button>
                    <M3Button variant="tonal" disabled={busy} onClick={() => void actions.accept(f)} className="order-1 flex-1 sm:order-2 sm:flex-none" aria-label={`Aceptar a ${f.user.displayName}`}>
                      Aceptar
                    </M3Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {accepted.length > 0 && (
        <section className={grouped ? undefined : 'pt-2'}>
          {grouped && <M3SectionHeader>Tus amigos</M3SectionHeader>}
          <div className="grid min-[840px]:grid-cols-2">
            {accepted.map((f) => (
              <M3ListItem
                key={f.friendshipId}
                leading={<Avatar url={f.user.avatarUrl} name={f.user.displayName} size={48} live={isLive(f.user.currentlyActive)} />}
                title={f.user.displayName}
                subtitle={friendStatus(f.user)}
                onClick={() => openProfile(f)}
              />
            ))}
          </div>
        </section>
      )}

      {outgoing.length > 0 && (
        <section>
          <M3SectionHeader>Esperando respuesta</M3SectionHeader>
          <div className="grid min-[840px]:grid-cols-2">
            {outgoing.map((f) => (
              <M3ListItem
                key={f.friendshipId}
                leading={<Avatar url={f.user.avatarUrl} name={f.user.displayName} size={48} />}
                title={f.user.displayName}
                subtitle={`@${f.user.username}`}
                trailing={
                  <M3Button
                    variant="text"
                    disabled={actions.busy === f.friendshipId}
                    onClick={() => void actions.remove(f, 'Solicitud cancelada')}
                    className="-mr-3"
                    aria-label={`Cancelar la solicitud a ${f.user.displayName}`}
                  >
                    Cancelar
                  </M3Button>
                }
              />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
