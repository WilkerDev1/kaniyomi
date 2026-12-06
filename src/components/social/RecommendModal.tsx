import { useState } from 'react';
import type { MediaItem } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { cn } from '@/lib/cn';
import { listFriends, listGroups, postRecommendation, shareMediaToFriend, useSocial } from '@/lib/socialClient';
import { Cover } from '@/components/Cover';
import { IconCheck, M3BottomSheet, M3KaomojiEmpty, m3Ripple } from '@/components/m3';
import { Avatar, ClubMark, OutlinedTextArea, SheetActions, WideButton } from './SocialBits';
import { friendlyError, useCommunityData } from './useCommunity';

/** «Compartir» from a title's page: pick friends and clubs, add a note, send. */
export function RecommendModal({ open, onClose, media }: { open: boolean; onClose: () => void; media: MediaItem }) {
  const { navigate } = useApp();
  const { session } = useSocial();
  const goToCommunity = () => {
    onClose();
    navigate('social');
  };
  return (
    <M3BottomSheet open={open} onClose={onClose} title="Compartir">
      {session ? (
        <ShareForm media={media} onClose={onClose} onGoToCommunity={goToCommunity} />
      ) : (
        <M3KaomojiEmpty
          kaomoji="(·ω·)"
          message="Inicia sesión en Comunidad para recomendar obras a tus amigos."
          action={{ label: 'Ir a Comunidad', onClick: goToCommunity }}
        />
      )}
    </M3BottomSheet>
  );
}

interface Recipient {
  key: string;
  kind: 'friend' | 'club';
  name: string;
  avatarUrl?: string;
  send: () => Promise<unknown>;
}

function ShareForm({ media, onClose, onGoToCommunity }: { media: MediaItem; onClose: () => void; onGoToCommunity: () => void }) {
  const { toast } = useApp();
  const audience = useCommunityData(() => Promise.all([listFriends(), listGroups()]), []);
  const [picked, setPicked] = useState<ReadonlySet<string>>(() => new Set());
  const [note, setNote] = useState('');
  const [rating, setRating] = useState(0);
  const [busy, setBusy] = useState(false);

  const work = {
    mediaType: media.type,
    sourceId: media.sourceId,
    mediaUrl: media.url,
    title: media.title,
    thumbnailUrl: media.thumbnailUrl,
    rating: rating || undefined,
  };
  const [friends = [], clubs = []] = audience.data ?? [];
  const recipients: Recipient[] = [
    ...friends
      .filter((f) => f.status === 'accepted')
      .map(({ user }) => ({
        key: `friend:${user.id}`,
        kind: 'friend' as const,
        name: user.displayName,
        avatarUrl: user.avatarUrl,
        send: () => shareMediaToFriend({ ...work, toUserId: user.id, toUsername: user.username, note: note.trim() }),
      })),
    ...clubs.map((g) => ({
      key: `club:${g.id}`,
      kind: 'club' as const,
      name: g.name,
      send: () => postRecommendation(g.id, { ...work, comment: note.trim() }),
    })),
  ];
  const chosen = recipients.filter((r) => picked.has(r.key));

  const toggle = (key: string) =>
    setPicked((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  const submit = async () => {
    setBusy(true);
    const results = await Promise.allSettled(chosen.map((r) => r.send()));
    const failed = chosen.filter((_, i) => results[i].status === 'rejected');
    if (failed.length === 0) {
      toast(`«${media.title}» compartido con ${chosen.length === 1 ? chosen[0].name : `${chosen.length} destinos`}`, 'success');
      onClose();
      return;
    }
    // Keep only what is left to send, so a retry never repeats the ones that arrived.
    const reason = results.find((r) => r.status === 'rejected') as PromiseRejectedResult;
    setPicked(new Set(failed.map((r) => r.key)));
    setBusy(false);
    toast(`No llegó a ${failed.map((r) => r.name).join(', ')}: ${friendlyError(reason.reason)}`, 'error');
  };

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center gap-4 px-6">
        <Cover url={media.thumbnailUrl} headers={media.headers} sourceId={media.sourceId} title={media.title} className="aspect-[2/3] w-14 shrink-0 rounded-lg" />
        <div className="flex min-w-0 flex-col">
          <span className="line-clamp-2 text-title-medium">{media.title}</span>
          <span className="text-body-medium text-md-on-surface-variant">{media.type === 'manga' ? 'Manga' : 'Anime'}</span>
        </div>
      </div>

      {audience.error ? (
        <M3KaomojiEmpty kaomoji="(·Д·。)" message={audience.error} action={{ label: 'Reintentar', onClick: audience.reload }} />
      ) : !audience.data ? (
        <div role="status" aria-label="Cargando amigos" className="flex gap-4 overflow-hidden px-6 pb-8">
          {Array.from({ length: 6 }, (_, i) => (
            <span key={i} className="k-skeleton size-14 shrink-0 rounded-full" />
          ))}
        </div>
      ) : recipients.length === 0 ? (
        <M3KaomojiEmpty
          kaomoji="(·ω·)"
          message="Añade a un amigo o únete a un club para empezar a compartir."
          action={{ label: 'Ir a Comunidad', onClick: onGoToCommunity }}
        />
      ) : (
        <>
          <div role="group" aria-label="Enviar a" className="k-noscroll flex gap-1 overflow-x-auto px-4">
            {recipients.map((r) => {
              const on = picked.has(r.key);
              return (
                <button
                  key={r.key}
                  type="button"
                  aria-pressed={on}
                  onPointerDown={m3Ripple}
                  onClick={() => toggle(r.key)}
                  className={cn('m3-state-layer flex w-20 shrink-0 flex-col items-center gap-2 rounded-2xl px-1 py-2 transition-colors', on && 'bg-md-secondary-container')}
                >
                  <span className="relative">
                    {r.kind === 'friend' ? <Avatar url={r.avatarUrl} name={r.name} size={56} /> : <ClubMark name={r.name} size={56} />}
                    {on && (
                      <span className="m3-pop absolute -right-1 -bottom-1 flex size-6 items-center justify-center rounded-full bg-md-primary text-md-on-primary">
                        <IconCheck size={16} />
                      </span>
                    )}
                  </span>
                  <span className={cn('line-clamp-2 w-full text-center text-label-medium break-words', on ? 'text-md-on-secondary-container' : 'text-md-on-surface')}>
                    {r.name}
                  </span>
                </button>
              );
            })}
          </div>

          <div className="flex flex-col gap-5 px-6">
            <OutlinedTextArea
              label="Mensaje (opcional)"
              value={note}
              onChange={setNote}
              rows={2}
              maxLength={500}
              placeholder={media.type === 'manga' ? '¿Por qué debería leerlo?' : '¿Por qué debería verlo?'}
            />
            <label className="flex flex-col">
              <span className="flex items-baseline justify-between text-body-medium text-md-on-surface-variant">
                Tu nota
                <span className="text-title-medium text-md-on-surface tabular-nums">{rating ? `${rating} de 10` : 'Sin nota'}</span>
              </span>
              <input
                type="range"
                min={0}
                max={10}
                step={1}
                value={rating}
                aria-valuetext={rating ? `${rating} de 10` : 'Sin nota'}
                onChange={(e) => setRating(Number(e.target.value))}
                className="m3-slider w-full"
                style={{ '--fill': `${rating * 10}%`, '--md-surface-container': 'var(--md-surface-container-low)' } as React.CSSProperties}
              />
            </label>
          </div>

          <SheetActions className="px-6">
            <WideButton loading={busy} disabled={chosen.length === 0} onClick={submit}>
              <span className="truncate">
                {chosen.length === 0 ? 'Elige a quién enviarlo' : chosen.length === 1 ? `Enviar a ${chosen[0].name}` : `Enviar a ${chosen.length}`}
              </span>
            </WideButton>
          </SheetActions>
        </>
      )}
    </div>
  );
}
