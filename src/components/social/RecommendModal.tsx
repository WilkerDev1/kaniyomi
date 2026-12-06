import { useEffect, useState } from 'react';
import { Send, UserRound, UsersRound, X } from 'lucide-react';
import type { MediaItem } from '@shared/types';
import type { FriendRecord, SocialGroup } from '@shared/social-types';
import { useApp } from '@/context/AppContext';
import { errorMessage } from '@/lib/api';
import { listFriends, listGroups, postRecommendation, shareMediaToFriend, useSocial } from '@/lib/socialClient';
import { cn } from '@/lib/cn';
import { Cover } from '@/components/Cover';
import { Button, EmptyState, Modal, Segmented, Spinner, TypePill } from '@/components/ui';
import { Avatar, RatingStars } from './SocialBits';

type ShareTarget = 'friend' | 'group';

const textareaCls =
  'k-scroll resize-none rounded-lg border border-line bg-panel px-3 py-2 text-sm text-bone placeholder:text-faint focus:border-crab/60 focus:outline-none';

/** «Compartir» from DetailView: send the title to a friend or recommend it to a club. */
export function RecommendModal({ open, onClose, media }: { open: boolean; onClose: () => void; media: MediaItem }) {
  const { toast, navigate } = useApp();
  const { session } = useSocial();
  const [target, setTarget] = useState<ShareTarget>('friend');
  const [friends, setFriends] = useState<FriendRecord[] | null>(null);
  const [groups, setGroups] = useState<SocialGroup[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [friendId, setFriendId] = useState('');
  const [groupId, setGroupId] = useState('');
  const [note, setNote] = useState('');
  const [rating, setRating] = useState<number | undefined>(undefined);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open || !session) return;
    let alive = true;
    setError(null);
    setFriends(null);
    setGroups(null);
    Promise.all([listFriends(), listGroups()])
      .then(([f, g]) => {
        if (!alive) return;
        const accepted = f.filter((x) => x.status === 'accepted');
        setFriends(accepted);
        setGroups(g);
        setFriendId((cur) => cur || accepted[0]?.user.id || '');
        setGroupId((cur) => cur || g[0]?.id || '');
        if (!accepted.length && g.length) setTarget('group');
      })
      .catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, [open, session]);

  const friend = friends?.find((f) => f.user.id === friendId);
  const group = groups?.find((g) => g.id === groupId);
  const canSubmit = target === 'friend' ? Boolean(friend) : Boolean(group);

  const submit = async () => {
    setBusy(true);
    try {
      if (target === 'friend' && friend) {
        await shareMediaToFriend({
          toUserId: friend.user.id,
          toUsername: friend.user.username,
          mediaType: media.type,
          sourceId: media.sourceId,
          mediaUrl: media.url,
          title: media.title,
          thumbnailUrl: media.thumbnailUrl,
          note: note.trim(),
          rating,
        });
        toast(`«${media.title}» compartido con ${friend.user.displayName}`, 'success');
      } else if (group) {
        await postRecommendation(group.id, {
          mediaType: media.type,
          sourceId: media.sourceId,
          mediaUrl: media.url,
          title: media.title,
          thumbnailUrl: media.thumbnailUrl,
          comment: note.trim(),
          rating,
        });
        toast(`Recomendado en «${group.name}»`, 'success');
      }
      setNote('');
      setRating(undefined);
      onClose();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  const goCommunity = () => {
    onClose();
    navigate('social');
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Compartir"
      subtitle="Envía esta obra a un amigo o recomiéndala en tu club."
      footer={
        session ? (
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancelar
            </Button>
            <Button variant="primary" icon={Send} loading={busy} disabled={!canSubmit} onClick={submit}>
              {target === 'friend' ? `Enviar${friend ? ` a ${friend.user.displayName}` : ''}` : 'Recomendar al club'}
            </Button>
          </>
        ) : undefined
      }
    >
      <div className="flex gap-4 rounded-xl border border-line bg-canvas/50 p-3">
        <Cover url={media.thumbnailUrl} headers={media.headers} sourceId={media.sourceId} title={media.title} className="aspect-[2/3] w-16 shrink-0 rounded-lg" />
        <div className="flex min-w-0 flex-col justify-center gap-1.5">
          <TypePill type={media.type} className="self-start" />
          <span className="line-clamp-2 font-display text-[15px] font-semibold text-bone">{media.title}</span>
        </div>
      </div>

      {!session ? (
        <EmptyState
          compact
          className="mt-4"
          title="Conéctate a Kaniyomi Sync"
          description="Inicia sesión en kaniyomi.ishiroart.com (Ajustes → Mi Perfil) para compartir con amigos y clubes."
          action={
            <Button variant="primary" icon={UsersRound} onClick={goCommunity}>
              Ir a Comunidad
            </Button>
          }
        />
      ) : error ? (
        <p className="mt-4 rounded-lg border border-danger/25 bg-danger/[0.06] px-3 py-2.5 text-[13px] text-danger">{error}</p>
      ) : !friends || !groups ? (
        <div className="flex justify-center py-8">
          <Spinner />
        </div>
      ) : (
        <div className="mt-5 flex flex-col gap-4">
          <Segmented<ShareTarget>
            value={target}
            onChange={setTarget}
            className="self-start"
            options={[
              { value: 'friend', label: 'A un amigo', icon: UserRound, count: friends.length },
              { value: 'group', label: 'A un grupo', icon: UsersRound, count: groups.length },
            ]}
          />

          {target === 'friend' ? (
            friends.length === 0 ? (
              <EmptyState compact title="Aún no tienes amigos" description="Añade amigos por @usuario o código en Comunidad → Amigos." action={<Button onClick={goCommunity}>Abrir Comunidad</Button>} />
            ) : (
              <div className="flex flex-col gap-1.5">
                <span className="text-[12px] font-semibold uppercase tracking-[0.08em] text-muted">Amigo</span>
                <div className="k-scroll flex max-h-[168px] flex-wrap gap-2 overflow-y-auto">
                  {friends.map((f) => (
                    <button
                      key={f.user.id}
                      type="button"
                      onClick={() => setFriendId(f.user.id)}
                      className={cn(
                        'flex items-center gap-2 rounded-full border py-1 pr-3 pl-1 text-[13px] transition-colors',
                        f.user.id === friendId ? 'border-crab/50 bg-crab/10 text-bone' : 'border-line bg-panel text-muted hover:text-bone',
                      )}
                    >
                      <Avatar url={f.user.avatarUrl} name={f.user.displayName} size={24} />
                      {f.user.displayName}
                      <span className="font-mono text-[10.5px] text-faint">@{f.user.username}</span>
                    </button>
                  ))}
                </div>
              </div>
            )
          ) : groups.length === 0 ? (
            <EmptyState compact title="Aún no tienes clubes" description="Crea uno o únete con un código en Comunidad → Grupos." action={<Button onClick={goCommunity}>Abrir Comunidad</Button>} />
          ) : (
            <div className="flex flex-col gap-1.5">
              <span className="text-[12px] font-semibold uppercase tracking-[0.08em] text-muted">Club</span>
              <div className="flex flex-wrap gap-2">
                {groups.map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => setGroupId(g.id)}
                    className={cn(
                      'rounded-lg border px-3 py-1.5 text-[13px] transition-colors',
                      g.id === groupId ? 'border-crab/50 bg-crab/10 text-bone' : 'border-line bg-panel text-muted hover:text-bone',
                    )}
                  >
                    {g.name}
                    <span className="ml-1.5 font-mono text-[10.5px] text-faint">{g.memberCount}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {canSubmit && (
            <>
              <div className="flex flex-col gap-1.5">
                <span className="flex items-center gap-2 text-[12px] font-semibold uppercase tracking-[0.08em] text-muted">
                  Tu nota <span className="font-sans text-[11px] font-normal tracking-normal text-faint normal-case">(opcional · 1–10)</span>
                </span>
                <div className="flex items-center gap-3">
                  <RatingStars value={rating} onChange={setRating} size={22} />
                  {rating !== undefined && (
                    <button type="button" onClick={() => setRating(undefined)} className="flex items-center gap-1 text-[11.5px] text-faint hover:text-bone">
                      <X size={12} /> Sin nota
                    </button>
                  )}
                </div>
              </div>
              <label className="flex flex-col gap-1.5">
                <span className="text-[12px] font-semibold uppercase tracking-[0.08em] text-muted">{target === 'friend' ? 'Nota para tu amigo' : 'Comentario'}</span>
                <textarea
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  rows={3}
                  maxLength={500}
                  placeholder={target === 'friend' ? '¡Tienes que leer esto, el capítulo 12 es una locura!' : '¿Por qué debería verlo / leerlo el club?'}
                  className={textareaCls}
                />
              </label>
            </>
          )}
        </div>
      )}
    </Modal>
  );
}
