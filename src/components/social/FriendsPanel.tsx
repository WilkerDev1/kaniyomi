import { useMemo, useState } from 'react';
import { BookOpen, Check, Clapperboard, EyeOff, RefreshCw, Rss, Star, UserPlus, UserRoundX, X } from 'lucide-react';
import type { ActivityEvent, FriendRecord } from '@shared/social-types';
import { useApp } from '@/context/AppContext';
import { errorMessage } from '@/lib/api';
import { useAsync } from '@/lib/hooks';
import { acceptFriend, listActivity, listFriends, removeFriend, sendFriendRequest } from '@/lib/socialClient';
import { dayBucket, formatClock, formatRelative } from '@/lib/format';
import { cn } from '@/lib/cn';
import { Cover } from '@/components/Cover';
import { Button, EmptyState, ErrorState, IconButton, Pill, Skeleton, TextInput } from '@/components/ui';
import { Avatar } from './SocialBits';

/** `${sourceId}::${url}` → detail target. */
export function splitMediaId(mediaId?: string): { sourceId: string; url: string } | null {
  if (!mediaId) return null;
  const i = mediaId.indexOf('::');
  if (i <= 0) return null;
  return { sourceId: mediaId.slice(0, i), url: mediaId.slice(i + 2) };
}

export function FriendsPanel() {
  const { toast } = useApp();
  const friends = useAsync(() => listFriends(), []);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  const all = friends.data ?? [];
  const incoming = all.filter((f) => f.status === 'pending' && f.direction === 'incoming');
  const outgoing = all.filter((f) => f.status === 'pending' && f.direction === 'outgoing');
  const accepted = useMemo(
    () =>
      all
        .filter((f) => f.status === 'accepted')
        .sort((a, b) => (b.user.currentlyActive?.updatedAt ?? 0) - (a.user.currentlyActive?.updatedAt ?? 0)),
    [all],
  );

  const add = async () => {
    const q = query.trim();
    if (!q) return;
    setBusy('add');
    try {
      const rec = await sendFriendRequest(q);
      friends.setData((prev) => [...(prev ?? []).filter((f) => f.friendshipId !== rec.friendshipId), rec]);
      toast(rec.status === 'accepted' ? `Ahora eres amigo de ${rec.user.displayName}` : `Solicitud enviada a @${rec.user.username}`, 'success');
      setQuery('');
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  const accept = async (f: FriendRecord) => {
    setBusy(f.friendshipId);
    try {
      const rec = await acceptFriend(f.friendshipId);
      friends.setData((prev) => (prev ?? []).map((x) => (x.friendshipId === f.friendshipId ? { ...x, ...rec, status: 'accepted' } : x)));
      toast(`${f.user.displayName} ahora es tu amigo`, 'success');
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  const remove = async (f: FriendRecord, msg: string) => {
    setBusy(f.friendshipId);
    try {
      await removeFriend(f.friendshipId);
      friends.setData((prev) => (prev ?? []).filter((x) => x.friendshipId !== f.friendshipId));
      toast(msg);
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(null);
      setConfirmRemove(null);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <section className="flex flex-col gap-3 rounded-2xl border border-line bg-panel p-5">
        <div className="flex items-center gap-2">
          <UserPlus size={17} className="text-crab" />
          <h3 className="font-display text-[15px] font-semibold text-bone">Añadir amigo</h3>
        </div>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <TextInput
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="@usuario o código de amigo (KANI-XXXX)"
            className="flex-1"
            mono
          />
          <Button variant="primary" icon={UserPlus} loading={busy === 'add'} disabled={!query.trim()} type="submit">
            Enviar solicitud
          </Button>
        </form>
      </section>

      {incoming.length > 0 && (
        <section className="flex flex-col gap-2 rounded-2xl border border-crab/30 bg-crab/[0.04] p-5">
          <h3 className="flex items-center gap-2 font-display text-[15px] font-semibold text-bone">
            Solicitudes pendientes <Pill tone="crab">{incoming.length}</Pill>
          </h3>
          {incoming.map((f) => (
            <div key={f.friendshipId} className="flex items-center gap-3 rounded-xl bg-panel/70 px-3 py-2.5">
              <Avatar url={f.user.avatarUrl} name={f.user.displayName} size={36} />
              <div className="flex min-w-0 flex-1 flex-col">
                <span className="truncate text-sm font-semibold text-bone">{f.user.displayName}</span>
                <span className="font-mono text-[11.5px] text-faint">@{f.user.username} · {formatRelative(f.createdAt)}</span>
              </div>
              <Button size="sm" variant="primary" icon={Check} loading={busy === f.friendshipId} onClick={() => accept(f)}>
                Aceptar
              </Button>
              <Button size="sm" variant="ghost" icon={X} disabled={busy === f.friendshipId} onClick={() => remove(f, 'Solicitud rechazada')}>
                Rechazar
              </Button>
            </div>
          ))}
        </section>
      )}

      <section className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <h3 className="font-display text-[17px] font-semibold text-bone">Amigos</h3>
          <span className="font-mono text-xs text-faint">{accepted.length}</span>
          <div className="flex-1" />
          <IconButton icon={RefreshCw} label="Actualizar" onClick={friends.reload} />
        </div>
        {friends.error ? (
          <ErrorState compact message={friends.error} onRetry={friends.reload} />
        ) : friends.loading && !friends.data ? (
          <div className="grid gap-3 md:grid-cols-2">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-[92px] rounded-2xl" />
            ))}
          </div>
        ) : accepted.length === 0 ? (
          <EmptyState compact kanji="友" title="Aún no tienes amigos aquí" description="Comparte tu código de amigo (Mi Perfil) o busca por @usuario." />
        ) : (
          <div className="grid gap-3 md:grid-cols-2">
            {accepted.map((f) => {
              const act = f.user.currentlyActive;
              return (
                <div key={f.friendshipId} className="group flex gap-3 rounded-2xl border border-line bg-panel p-4 transition-colors hover:border-line-strong">
                  <Avatar url={f.user.avatarUrl} name={f.user.displayName} size={44} ring={Boolean(act && Date.now() - act.updatedAt < 30 * 60_000)} />
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex items-center gap-2">
                      <span className="truncate font-semibold text-bone">{f.user.displayName}</span>
                      <span className="font-mono text-[11px] text-faint">@{f.user.username}</span>
                    </div>
                    {!f.user.shareActivity ? (
                      <span className="flex items-center gap-1.5 text-xs text-faint">
                        <EyeOff size={12} /> Actividad privada
                      </span>
                    ) : act ? (
                      <span className="flex min-w-0 items-center gap-1.5 text-[12.5px] text-muted">
                        {act.type === 'manga' ? <BookOpen size={13} className="shrink-0 text-crab" /> : <Clapperboard size={13} className="shrink-0 text-crab" />}
                        <span className="shrink-0">{act.type === 'manga' ? 'Leyendo' : 'Viendo'}</span>
                        <span className="truncate font-medium text-bone">{act.title}</span>
                      </span>
                    ) : (
                      <span className="text-xs text-faint">Sin actividad reciente</span>
                    )}
                    {act && f.user.shareActivity && (
                      <span className="truncate text-[11.5px] text-faint">
                        {act.itemName} · {formatRelative(act.updatedAt)}
                      </span>
                    )}
                  </div>
                  {confirmRemove === f.friendshipId ? (
                    <div className="flex items-center gap-1">
                      <Button size="xs" variant="danger" loading={busy === f.friendshipId} onClick={() => remove(f, `${f.user.displayName} eliminado`)}>
                        Eliminar
                      </Button>
                      <IconButton icon={X} label="Cancelar" size={14} onClick={() => setConfirmRemove(null)} />
                    </div>
                  ) : (
                    <IconButton
                      icon={UserRoundX}
                      label="Eliminar amigo"
                      size={15}
                      className="opacity-0 group-hover:opacity-100"
                      onClick={() => setConfirmRemove(f.friendshipId)}
                    />
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {outgoing.length > 0 && (
        <section className="flex flex-col gap-2">
          <h3 className="text-[12px] font-semibold uppercase tracking-[0.12em] text-faint">Solicitudes enviadas</h3>
          <div className="flex flex-wrap gap-2">
            {outgoing.map((f) => (
              <span key={f.friendshipId} className="inline-flex items-center gap-2 rounded-full border border-line bg-panel py-1 pr-1 pl-1.5">
                <Avatar url={f.user.avatarUrl} name={f.user.displayName} size={22} />
                <span className="text-[12.5px] text-muted">@{f.user.username}</span>
                <IconButton icon={X} label="Cancelar solicitud" size={13} className="size-6" onClick={() => remove(f, 'Solicitud cancelada')} />
              </span>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

const KIND_VERB: Record<ActivityEvent['kind'], string> = {
  started: 'empezó',
  completed_item: 'completó',
  added_library: 'añadió a su biblioteca',
  recommended: 'recomendó',
  joined_group: 'se unió al club',
};

export function ActivityFeed({ active }: { active: boolean }) {
  const { openDetail } = useApp();
  const feed = useAsync(() => listActivity(), [], active);

  const groups = useMemo(() => {
    const sorted = [...(feed.data ?? [])].sort((a, b) => b.createdAt - a.createdAt);
    const out: Array<{ day: string; items: ActivityEvent[] }> = [];
    for (const ev of sorted) {
      const day = dayBucket(ev.createdAt);
      const last = out[out.length - 1];
      if (last && last.day === day) last.items.push(ev);
      else out.push({ day, items: [ev] });
    }
    return out;
  }, [feed.data]);

  return (
    <div className="flex flex-col gap-4">
      <div className="flex items-center gap-2">
        <Rss size={17} className="text-crab" />
        <h3 className="font-display text-[17px] font-semibold text-bone">Feed de actividad</h3>
        <div className="flex-1" />
        <IconButton icon={RefreshCw} label="Actualizar" onClick={feed.reload} />
      </div>
      {feed.error ? (
        <ErrorState compact message={feed.error} onRetry={feed.reload} />
      ) : feed.loading && !feed.data ? (
        <div className="flex flex-col gap-2">
          {Array.from({ length: 5 }).map((_, i) => (
            <Skeleton key={i} className="h-[72px] rounded-xl" />
          ))}
        </div>
      ) : groups.length === 0 ? (
        <EmptyState compact kanji="報" title="Todo tranquilo" description="Cuando tus amigos lean, vean o recomienden algo aparecerá aquí." />
      ) : (
        groups.map((g) => (
          <div key={g.day} className="flex flex-col gap-2">
            <span className="sticky top-0 z-[1] bg-canvas/90 py-1 text-[11.5px] font-semibold uppercase tracking-[0.14em] text-faint backdrop-blur">
              {g.day}
            </span>
            <ol className="relative flex flex-col gap-2 border-l border-line pl-5">
              {g.items.map((ev) => {
                const target = splitMediaId(ev.mediaId);
                return (
                  <li key={ev.id} className="relative">
                    <span className="absolute top-5 -left-[25px] size-2 rounded-full bg-crab shadow-[0_0_10px_rgb(255_106_26/0.7)]" />
                    <button
                      type="button"
                      disabled={!target}
                      onClick={() =>
                        target &&
                        openDetail({
                          ...target,
                          seed: { title: ev.mediaTitle, thumbnailUrl: ev.thumbnailUrl, type: ev.mediaType },
                        })
                      }
                      className={cn(
                        'flex w-full items-center gap-3 rounded-xl border border-transparent bg-panel px-3.5 py-3 text-left transition-colors',
                        target && 'hover:border-line-strong hover:bg-card',
                      )}
                    >
                      <Avatar url={ev.avatarUrl} name={ev.displayName} size={34} />
                      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                        <span className="text-[13.5px] leading-snug text-muted">
                          <span className="font-semibold text-bone">{ev.displayName}</span> {KIND_VERB[ev.kind]}{' '}
                          {ev.mediaTitle && <span className="font-medium text-glow">{ev.mediaTitle}</span>}
                          {ev.itemName && <span className="text-muted"> · {ev.itemName}</span>}
                        </span>
                        {ev.note && <span className="line-clamp-2 text-[12.5px] italic text-bone/70">“{ev.note}”</span>}
                        <span className="flex items-center gap-2 text-[11px] text-faint">
                          {formatClock(ev.createdAt)}
                          {ev.rating ? (
                            <span className="inline-flex items-center gap-1 text-amber">
                              <Star size={10} fill="currentColor" strokeWidth={0} /> {ev.rating}/10
                            </span>
                          ) : null}
                        </span>
                      </div>
                      {ev.thumbnailUrl && (
                        <Cover
                          url={ev.thumbnailUrl}
                          sourceId={target?.sourceId}
                          title={ev.mediaTitle ?? ''}
                          className="aspect-[2/3] w-10 shrink-0 rounded-md"
                        />
                      )}
                    </button>
                  </li>
                );
              })}
            </ol>
          </div>
        ))
      )}
    </div>
  );
}
