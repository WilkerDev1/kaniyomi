import { useEffect, useState } from 'react';
import { Send, UsersRound } from 'lucide-react';
import type { MediaItem } from '@shared/types';
import type { SocialGroup } from '@shared/social-types';
import { useApp } from '@/context/AppContext';
import { errorMessage } from '@/lib/api';
import { listGroups, recommendToGroup, useSocial } from '@/lib/socialClient';
import { cn } from '@/lib/cn';
import { Cover } from '@/components/Cover';
import { Button, EmptyState, Modal, Spinner, TypePill } from '@/components/ui';
import { RatingStars } from './SocialBits';

/** Mini-modal: share the current title with one of the user's clubs. */
export function RecommendModal({ open, onClose, media }: { open: boolean; onClose: () => void; media: MediaItem }) {
  const { toast, navigate } = useApp();
  const { session } = useSocial();
  const [groups, setGroups] = useState<SocialGroup[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [groupId, setGroupId] = useState('');
  const [comment, setComment] = useState('');
  const [rating, setRating] = useState(8);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open || !session) return;
    let alive = true;
    setError(null);
    setGroups(null);
    listGroups()
      .then((g) => {
        if (!alive) return;
        setGroups(g);
        setGroupId((cur) => cur || g[0]?.id || '');
      })
      .catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
    };
  }, [open, session]);

  const submit = async () => {
    if (!groupId) return;
    setBusy(true);
    try {
      await recommendToGroup(groupId, {
        mediaType: media.type,
        sourceId: media.sourceId,
        mediaUrl: media.url,
        title: media.title,
        thumbnailUrl: media.thumbnailUrl,
        comment: comment.trim(),
        rating,
      });
      const g = groups?.find((x) => x.id === groupId);
      toast(`Recomendado en «${g?.name ?? 'el club'}»`, 'success');
      setComment('');
      onClose();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Recomendar a un grupo"
      subtitle="Comparte esta obra con tu club de lectura / anime."
      footer={
        session ? (
          <>
            <Button variant="ghost" onClick={onClose}>
              Cancelar
            </Button>
            <Button variant="primary" icon={Send} loading={busy} disabled={!groupId} onClick={submit}>
              Recomendar
            </Button>
          </>
        ) : undefined
      }
    >
      <div className="flex gap-4 rounded-xl border border-line bg-canvas/50 p-3">
        <Cover
          url={media.thumbnailUrl}
          headers={media.headers}
          sourceId={media.sourceId}
          title={media.title}
          className="aspect-[2/3] w-16 shrink-0 rounded-lg"
        />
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
          description="Inicia sesión en Comunidad para compartir recomendaciones con tus clubes."
          action={
            <Button
              variant="primary"
              icon={UsersRound}
              onClick={() => {
                onClose();
                navigate('social');
              }}
            >
              Ir a Comunidad
            </Button>
          }
        />
      ) : error ? (
        <p className="mt-4 rounded-lg border border-danger/25 bg-danger/[0.06] px-3 py-2.5 text-[13px] text-danger">{error}</p>
      ) : !groups ? (
        <div className="flex justify-center py-8">
          <Spinner />
        </div>
      ) : groups.length === 0 ? (
        <EmptyState
          compact
          className="mt-4"
          title="Aún no tienes clubes"
          description="Crea uno o únete con un código de invitación en Comunidad → Grupos."
          action={
            <Button
              onClick={() => {
                onClose();
                navigate('social');
              }}
            >
              Abrir Comunidad
            </Button>
          }
        />
      ) : (
        <div className="mt-5 flex flex-col gap-4">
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
          <div className="flex flex-col gap-1.5">
            <span className="text-[12px] font-semibold uppercase tracking-[0.08em] text-muted">Tu nota</span>
            <RatingStars value={rating} onChange={setRating} size={22} />
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-[12px] font-semibold uppercase tracking-[0.08em] text-muted">Comentario</span>
            <textarea
              value={comment}
              onChange={(e) => setComment(e.target.value)}
              rows={3}
              maxLength={500}
              placeholder="¿Por qué deberían verlo / leerlo?"
              className="k-scroll resize-none rounded-lg border border-line bg-panel px-3 py-2 text-sm text-bone placeholder:text-faint focus:border-crab/60 focus:outline-none"
            />
          </div>
        </div>
      )}
    </Modal>
  );
}
