import { useMemo, useState } from 'react';
import type { MediaItem } from '@shared/types';
import type { ActivityEvent, DirectMediaShare, SharedExtension, SocialGroup } from '@shared/social-types';
import { useApp } from '@/context/AppContext';
import { cn } from '@/lib/cn';
import { formatClock, formatRelative } from '@/lib/format';
import { deleteDirectShare } from '@/lib/socialClient';
import { Cover } from '@/components/Cover';
import { IconCheck, IconClose, M3Button, M3IconButton, M3KaomojiEmpty, M3ListItem, M3SectionHeader, m3Ripple } from '@/components/m3';
import { InstallButton, describeExtension, useInstallSharedExtension, type ExtensionInstaller } from './ExtensionShare';
import type { ProfileTarget } from './FriendProfileModal';
import { friendStatus } from './FriendsTab';
import { Avatar, ClubMark, Group, LoadingRows, RatingTag, isLive } from './SocialBits';
import { buildFeed, friendlyError, splitMediaId, useSaveToLibrary, type Community, type FeedItem } from './useCommunity';

/** Before «Ver N más»: on a phone a second card would push the feed below the fold. */
const SHARES_SHOWN = { mobile: 1, desktop: 2 };

type OpenProfile = (target: ProfileTarget) => void;
type Saver = ReturnType<typeof useSaveToLibrary>;

/** Inicio: who is around, what they sent you, and what they have been reading. */
export function HomeTab({
  active,
  community,
  myId,
  onProfile,
  onClub,
  onAddFriend,
}: {
  active: boolean;
  community: Community;
  myId: string;
  onProfile: OpenProfile;
  onClub: (club: SocialGroup) => void;
  onAddFriend: () => void;
}) {
  const { activity, shares, extensions, friends, clubs, people } = community;
  const saver = useSaveToLibrary(active);
  const installer = useInstallSharedExtension();

  const days = useMemo(() => buildFeed(activity.data ?? [], extensions.data ?? [], myId), [activity.data, extensions.data, myId]);
  const received = useMemo(() => [...(shares.data?.incoming ?? [])].sort((a, b) => b.createdAt - a.createdAt), [shares.data]);

  const openByUsername = (username: string) => {
    const friendship = people.accepted.find((f) => f.user.username === username);
    onProfile({ username, seed: friendship?.user, friendship });
  };

  const error = friends.error ?? activity.error;
  const loaded = friends.data && activity.data && shares.data;
  if (!loaded && error) return <M3KaomojiEmpty kaomoji="(·Д·。)" message={error} action={{ label: 'Reintentar', onClick: community.reload }} />;
  if (!loaded && !shares.error) return <LoadingRows />;

  const quiet = days.length === 0 && received.length === 0;
  if (quiet && people.accepted.length === 0) {
    return (
      <M3KaomojiEmpty
        kaomoji="(·ω·)"
        message="Aquí verás lo que leen tus amigos y lo que te recomiendan."
        action={{ label: 'Añadir un amigo', onClick: onAddFriend }}
      />
    );
  }

  const avatarOf = (userId: string) => people.accepted.find((f) => f.user.id === userId)?.user.avatarUrl;

  // Each column brings its own 16px gutters, so headings line up with the bars above and the other tabs.
  return (
    <div className="mx-auto grid w-full max-w-5xl min-[840px]:grid-cols-[minmax(0,1fr)_304px] min-[840px]:pt-2 lg:grid-cols-[minmax(0,1fr)_352px]">
      <div className="flex w-full min-w-0 flex-col pb-6">
        {people.accepted.length > 0 && <FriendStrip community={community} onProfile={onProfile} />}

        {received.length > 0 && <ForYou shares={received} community={community} saver={saver} onProfile={openByUsername} />}

        {days.map(({ day, items }) => (
          <section key={day}>
            <M3SectionHeader tone="muted">{day}</M3SectionHeader>
            <ol>
              {items.map((item) => (
                <li key={item.id}>
                  <FeedRow item={item} saver={saver} installer={installer} avatarOf={avatarOf} onProfile={openByUsername} />
                </li>
              ))}
            </ol>
          </section>
        ))}

        {quiet && <M3KaomojiEmpty kaomoji="(·ω·)" message="Todo tranquilo. Cuando tus amigos lean o recomienden algo, lo verás aquí." />}
      </div>

      <aside className="hidden flex-col gap-2 pb-6 min-[840px]:flex">
        {people.accepted.length > 0 && (
          <>
            <M3SectionHeader>Amigos</M3SectionHeader>
            <Group className="mx-4">
              {people.accepted.slice(0, 6).map((f) => (
                <M3ListItem
                  key={f.friendshipId}
                  leading={<Avatar url={f.user.avatarUrl} name={f.user.displayName} live={isLive(f.user.currentlyActive)} />}
                  title={<span className="line-clamp-1">{f.user.displayName}</span>}
                  subtitle={<span className="line-clamp-1">{friendStatus(f.user)}</span>}
                  onClick={() => onProfile({ username: f.user.username, seed: f.user, friendship: f })}
                />
              ))}
            </Group>
          </>
        )}
        {(clubs.data?.length ?? 0) > 0 && (
          <>
            <M3SectionHeader>Clubes</M3SectionHeader>
            <Group className="mx-4">
              {clubs.data!.slice(0, 4).map((g) => (
                <M3ListItem key={g.id} leading={<ClubMark name={g.name} size={40} />} title={<span className="line-clamp-1">{g.name}</span>} onClick={() => onClub(g)} />
              ))}
            </Group>
          </>
        )}
      </aside>
      {installer.dialog}
    </div>
  );
}

/* ───────────── Friends strip ───────────── */

function FriendStrip({ community, onProfile }: { community: Community; onProfile: OpenProfile }) {
  return (
    <ul aria-label="Amigos" className="k-noscroll flex shrink-0 gap-1 overflow-x-auto px-2 pt-3 pb-1 min-[840px]:hidden">
      {community.people.accepted.map((f) => {
        const live = isLive(f.user.currentlyActive);
        return (
          <li key={f.friendshipId} className="shrink-0">
            <button
              type="button"
              onPointerDown={m3Ripple}
              onClick={() => onProfile({ username: f.user.username, seed: f.user, friendship: f })}
              aria-label={live ? `${f.user.displayName}, en línea` : f.user.displayName}
              className="m3-state-layer flex w-19 flex-col items-center gap-2 rounded-2xl px-1 py-2"
            >
              <span className={cn('rounded-full border-2 p-0.5', live ? 'border-md-primary' : 'border-transparent')}>
                <Avatar url={f.user.avatarUrl} name={f.user.displayName} size={52} />
              </span>
              <span className={cn('w-full truncate text-center text-label-medium', live ? 'text-md-on-surface' : 'text-md-on-surface-variant')}>
                {f.user.displayName.split(/\s+/)[0]}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

/* ───────────── Sent to you ───────────── */

function ForYou({ shares, community, saver, onProfile }: { shares: DirectMediaShare[]; community: Community; saver: Saver; onProfile: (username: string) => void }) {
  const { toast, isMobile } = useApp();
  const [all, setAll] = useState(false);
  const shown = all ? shares : shares.slice(0, isMobile ? SHARES_SHOWN.mobile : SHARES_SHOWN.desktop);
  const hidden = shares.length - shown.length;

  const dismiss = async (share: DirectMediaShare) => {
    const drop = (list: DirectMediaShare[] = []) => list.filter((s) => s.id !== share.id);
    community.shares.setData((prev) => ({ incoming: drop(prev?.incoming), outgoing: prev?.outgoing ?? [] }));
    try {
      await deleteDirectShare(share.id);
    } catch (e) {
      toast(`No se pudo descartar: ${friendlyError(e)}`, 'error');
      community.shares.reload();
    }
  };

  return (
    <section>
      <M3SectionHeader
        trailing={
          hidden > 0 && (
            <M3Button variant="text" className="-mr-3" onClick={() => setAll(true)}>
              {`Ver ${hidden} más`}
            </M3Button>
          )
        }
      >
        Para ti
      </M3SectionHeader>
      <ul className="flex flex-col gap-2 px-4">
        {shown.map((s) => (
          <li key={s.id}>
            <WorkCard
              media={{ id: `${s.sourceId}::${s.mediaUrl}`, sourceId: s.sourceId, type: s.mediaType, url: s.mediaUrl, title: s.title, thumbnailUrl: s.thumbnailUrl }}
              from={{ username: s.fromUsername, displayName: s.fromDisplayName, avatarUrl: s.fromAvatarUrl }}
              when={formatRelative(s.createdAt)}
              note={s.note}
              rating={s.rating}
              saver={saver}
              onProfile={onProfile}
              onDismiss={() => void dismiss(s)}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** A title someone recommends: the only card in the feed, because it is the only thing to act on. */
export function WorkCard({
  media,
  from,
  when,
  note,
  rating,
  saver,
  onProfile,
  onDismiss,
}: {
  media: MediaItem;
  from: { username: string; displayName: string; avatarUrl?: string };
  when: string;
  note?: string;
  rating?: number;
  saver: Saver;
  onProfile: (username: string) => void;
  onDismiss?: () => void;
}) {
  const { openDetail } = useApp();
  const saved = saver.isSaved(media.id);
  const open = () => openDetail({ sourceId: media.sourceId, url: media.url, seed: media });
  return (
    <article className="flex flex-col gap-3 rounded-3xl bg-md-surface-container-low p-4">
      <div className="flex items-center gap-3">
        <AvatarButton username={from.username} displayName={from.displayName} url={from.avatarUrl} onProfile={onProfile} className="-m-2" />
        <p className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-title-small text-md-on-surface">{from.displayName}</span>
          <span className="truncate text-body-small text-md-on-surface-variant">{when}</span>
        </p>
        {onDismiss && <M3IconButton icon={IconClose} iconSize={20} label={`Descartar «${media.title}»`} onClick={onDismiss} className="-my-1 -mr-2" />}
      </div>

      <div className="flex gap-4">
        <button type="button" tabIndex={-1} aria-hidden="true" onClick={open} className="m3-press w-24 shrink-0 self-start rounded-xl">
          <Cover url={media.thumbnailUrl} headers={media.headers} sourceId={media.sourceId} title={media.title} className="aspect-[2/3] w-full rounded-xl" />
        </button>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <h3 className="line-clamp-2 text-title-medium break-words text-md-on-surface">{media.title}</h3>
          <p className="flex items-center gap-3 text-body-medium text-md-on-surface-variant">
            {media.type === 'manga' ? 'Manga' : 'Anime'}
            <RatingTag value={rating} />
          </p>
          {note && <p className="line-clamp-3 text-body-medium break-words text-md-on-surface">{note}</p>}
          <div className="mt-auto flex gap-2 pt-2">
            <M3Button variant="tonal" onClick={open} className="min-w-0 flex-1 max-sm:px-3! sm:flex-none" aria-label={`Abrir «${media.title}»`}>
              Abrir
            </M3Button>
            <M3Button
              variant="outlined"
              disabled={saved || saver.saving === media.id}
              onClick={() => void saver.save(media)}
              className="min-w-0 flex-1 max-sm:px-3! sm:flex-none"
              aria-label={saved ? `«${media.title}» ya está en tu biblioteca` : `Añadir «${media.title}» a tu biblioteca`}
            >
              {saved && <IconCheck size={18} />}
              {saved ? 'Añadido' : 'Añadir'}
            </M3Button>
          </div>
        </div>
      </div>
    </article>
  );
}

/* ───────────── Activity ───────────── */

function sentence(ev: ActivityEvent, finished: number) {
  const name = <strong className="font-medium">{ev.displayName}</strong>;
  const title = <strong className="font-medium">{ev.mediaTitle}</strong>;
  const manga = ev.mediaType !== 'anime';
  switch (ev.kind) {
    case 'completed_item':
    case 'started':
      if (finished > 1) return <>{name} {manga ? `leyó ${finished} capítulos` : `vio ${finished} episodios`} de {title}</>;
      return finished ? <>{name} {manga ? 'leyó' : 'vio'} {title}</> : <>{name} {manga ? 'empezó a leer' : 'empezó a ver'} {title}</>;
    case 'added_library':
      return <>{name} guardó {title}</>;
    case 'recommended':
      return <>{name} recomendó {title}</>;
    case 'created_group':
      if (!ev.note) return <>{name} creó un club</>;
      // Many clubs are already called «Club …».
      return <>{name} creó {/^club\b/i.test(ev.note) ? '' : 'el club '}<strong className="font-medium">{ev.note}</strong></>;
    case 'joined_group':
      return ev.note ? <>{name} se unió a <strong className="font-medium">{ev.note}</strong></> : <>{name} se unió a un club</>;
    default:
      return <>{name} compartió {title}</>;
  }
}

function FeedRow({
  item,
  saver,
  installer,
  avatarOf,
  onProfile,
}: {
  item: FeedItem;
  saver: Saver;
  installer: ExtensionInstaller;
  avatarOf: (userId: string) => string | undefined;
  onProfile: (username: string) => void;
}) {
  const { openDetail } = useApp();
  if (item.kind === 'extension') return <ExtensionPost ext={item.ext} avatarUrl={avatarOf(item.ext.userId)} installer={installer} onProfile={onProfile} />;

  const ev = item.event;
  const target = splitMediaId(ev.mediaId);
  if (ev.kind === 'recommended' && target && ev.mediaTitle) {
    return (
      <div className="px-4 py-1">
        <WorkCard
          media={{ id: ev.mediaId!, ...target, type: ev.mediaType ?? 'manga', title: ev.mediaTitle, thumbnailUrl: ev.thumbnailUrl }}
          from={ev}
          when={`Lo recomendó en un club a las ${formatClock(ev.createdAt)}`}
          note={ev.note}
          rating={ev.rating}
          saver={saver}
          onProfile={onProfile}
        />
      </div>
    );
  }

  const open = target && (() => openDetail({ ...target, seed: { title: ev.mediaTitle, thumbnailUrl: ev.thumbnailUrl, type: ev.mediaType } }));
  const body = (
    <>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="line-clamp-3 text-body-large break-words text-md-on-surface">{sentence(ev, item.finished)}</span>
        <span className="text-[13px] leading-[18px] text-md-on-surface-variant">
          {ev.itemName && item.finished <= 1 ? `${ev.itemName}, ${formatClock(ev.createdAt)}` : formatClock(ev.createdAt)}
        </span>
      </span>
      {ev.mediaTitle && <Cover url={ev.thumbnailUrl} sourceId={target?.sourceId} title={ev.mediaTitle} className="aspect-[2/3] w-10 shrink-0 rounded-md" />}
    </>
  );
  const rowCls = 'flex min-w-0 flex-1 items-center gap-4 self-stretch py-2 pr-4 pl-2 text-left';
  return (
    <div className="flex min-h-18 items-center pl-2">
      <AvatarButton username={ev.username} displayName={ev.displayName} url={ev.avatarUrl} onProfile={onProfile} />
      {open ? (
        <button type="button" onPointerDown={m3Ripple} onClick={open} className={cn('m3-state-layer focus-visible:-outline-offset-2', rowCls)}>
          {body}
        </button>
      ) : (
        <div className={rowCls}>{body}</div>
      )}
    </div>
  );
}

function AvatarButton({
  username,
  displayName,
  url,
  onProfile,
  className,
}: {
  username: string;
  displayName: string;
  url?: string;
  onProfile: (username: string) => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={`Ver el perfil de ${displayName}`}
      onPointerDown={m3Ripple}
      onClick={() => onProfile(username)}
      className={cn('m3-state-layer flex size-14 shrink-0 items-center justify-center rounded-full', className)}
    >
      <Avatar url={url} name={displayName} />
    </button>
  );
}

function ExtensionPost({ ext, avatarUrl, installer, onProfile }: { ext: SharedExtension; avatarUrl?: string; installer: ExtensionInstaller; onProfile: (username: string) => void }) {
  return (
    <div className="flex min-h-18 items-center gap-2 py-2 pr-4 pl-2">
      <span className="self-start">
        <AvatarButton username={ext.username} displayName={ext.displayName} url={avatarUrl} onProfile={onProfile} />
      </span>
      <div className="flex min-w-0 flex-1 flex-col">
        <p className="text-body-large break-words text-md-on-surface">
          <strong className="font-medium">{ext.displayName}</strong> compartió la extensión <strong className="font-medium">{ext.name}</strong>
        </p>
        <p className="line-clamp-2 text-[13px] leading-[18px] break-words text-md-on-surface-variant">{ext.description || describeExtension(ext)}</p>
      </div>
      <InstallButton ext={ext} installer={installer} />
    </div>
  );
}
