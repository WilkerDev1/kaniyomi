import { useMemo, useState } from 'react';
import {
  BookOpen,
  Check,
  ChevronRight,
  Clapperboard,
  EyeOff,
  Heart,
  Puzzle,
  RefreshCw,
  Rss,
  Send,
  Sparkles,
  Star,
  UserPlus,
  UserRoundX,
  UsersRound,
  X,
} from 'lucide-react';
import type { ActivityEvent, FriendRecord, UserProfile } from '@shared/social-types';
import { useApp } from '@/context/AppContext';
import { errorMessage } from '@/lib/api';
import { useAsync } from '@/lib/hooks';
import { acceptFriend, listActivity, listFriends, removeFriend, sendFriendRequest } from '@/lib/socialClient';
import { dayBucket, formatClock, formatCount, formatRelative } from '@/lib/format';
import { cn } from '@/lib/cn';
import { Cover } from '@/components/Cover';
import { Button, EmptyState, ErrorState, IconButton, Pill, Skeleton, TextInput } from '@/components/ui';
import { Avatar, bannerBackground, RoleBadge } from './SocialBits';
import { FriendProfileModal } from './FriendProfileModal';
import { KIND_VERB } from './activityText';

/** `${sourceId}::${url}` → detail target. */
export function splitMediaId(mediaId?: string): { sourceId: string; url: string } | null {
  if (!mediaId) return null;
  const i = mediaId.indexOf('::');
  if (i <= 0) return null;
  return { sourceId: mediaId.slice(0, i), url: mediaId.slice(i + 2) };
}

const ACTIVE_WINDOW_MS = 30 * 60_000;

export function FriendsPanel() {
  const { toast } = useApp();
  const friends = useAsync(() => listFriends(), []);
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);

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
    <div className="flex flex-col gap-6">
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <section className="flex flex-col gap-3 rounded-2xl border border-line bg-panel p-5">
          <div className="flex items-center gap-2">
            <UserPlus size={17} className="text-crab" />
            <h3 className="font-display text-[15px] font-semibold text-bone">Añadir amigo</h3>
          </div>
          <p className="text-[12.5px] text-muted">Busca por <span className="font-mono text-bone/80">@usuario</span> o pega su código de amigo.</p>
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void add();
            }}
          >
            <TextInput value={query} onChange={(e) => setQuery(e.target.value)} placeholder="@usuario o KANI-XXXX" className="flex-1" mono />
            <Button variant="primary" icon={Send} loading={busy === 'add'} disabled={!query.trim()} type="submit">
              Enviar
            </Button>
          </form>
          {outgoing.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <span className="text-[11px] font-semibold uppercase tracking-[0.12em] text-faint">Enviadas</span>
              {outgoing.map((f) => (
                <span key={f.friendshipId} className="inline-flex items-center gap-2 rounded-full border border-line bg-canvas/60 py-0.5 pr-0.5 pl-1">
                  <Avatar url={f.user.avatarUrl} name={f.user.displayName} size={20} />
                  <span className="text-[12px] text-muted">@{f.user.username}</span>
                  <IconButton icon={X} label="Cancelar solicitud" size={12} className="size-6" onClick={() => remove(f, 'Solicitud cancelada')} />
                </span>
              ))}
            </div>
          )}
        </section>

        <section
          className={cn(
            'flex flex-col gap-2 rounded-2xl border p-5',
            incoming.length ? 'border-crab/30 bg-crab/[0.04]' : 'border-line bg-panel',
          )}
        >
          <h3 className="flex items-center gap-2 font-display text-[15px] font-semibold text-bone">
            Solicitudes pendientes {incoming.length > 0 && <Pill tone="crab">{incoming.length}</Pill>}
          </h3>
          {incoming.length === 0 ? (
            <p className="text-[12.5px] text-faint">Nada pendiente. Comparte tu código de amigo desde Ajustes → Mi Perfil.</p>
          ) : (
            incoming.map((f) => (
              <div key={f.friendshipId} className="flex items-center gap-3 rounded-xl bg-panel/80 px-3 py-2.5">
                <button type="button" onClick={() => setProfile(f.user)} className="shrink-0" title="Ver perfil">
                  <Avatar url={f.user.avatarUrl} name={f.user.displayName} size={36} />
                </button>
                <div className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate text-sm font-semibold text-bone">{f.user.displayName}</span>
                  <span className="font-mono text-[11.5px] text-faint">
                    @{f.user.username} · {formatRelative(f.createdAt)}
                  </span>
                </div>
                <Button size="sm" variant="primary" icon={Check} loading={busy === f.friendshipId} onClick={() => accept(f)}>
                  Aceptar
                </Button>
                <Button size="sm" variant="ghost" icon={X} disabled={busy === f.friendshipId} onClick={() => remove(f, 'Solicitud rechazada')}>
                  Rechazar
                </Button>
              </div>
            ))
          )}
        </section>
      </div>

      <section className="flex flex-col gap-3">
        <div className="flex items-center gap-2">
          <UsersRound size={17} className="text-crab" />
          <h3 className="font-display text-[17px] font-semibold text-bone">Amigos</h3>
          <span className="font-mono text-xs text-faint">{accepted.length}</span>
          <div className="flex-1" />
          <IconButton icon={RefreshCw} label="Actualizar" onClick={friends.reload} />
        </div>
        {friends.error ? (
          <ErrorState compact message={friends.error} onRetry={friends.reload} />
        ) : friends.loading && !friends.data ? (
          <div className="grid gap-3 md:grid-cols-2 2xl:grid-cols-3">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-[148px] rounded-2xl" />
            ))}
          </div>
        ) : accepted.length === 0 ? (
          <EmptyState compact kanji="友" title="Aún no tienes amigos aquí" description="Comparte tu código de amigo (Ajustes → Mi Perfil) o busca por @usuario." />
        ) : (
          <div className="grid gap-3 md:grid-cols-2 2xl:grid-cols-3">
            {accepted.map((f) => (
              <FriendCard
                key={f.friendshipId}
                friend={f}
                confirming={confirmRemove === f.friendshipId}
                busy={busy === f.friendshipId}
                onOpen={() => setProfile(f.user)}
                onAskRemove={() => setConfirmRemove(f.friendshipId)}
                onCancelRemove={() => setConfirmRemove(null)}
                onRemove={() => remove(f, `${f.user.displayName} eliminado`)}
              />
            ))}
          </div>
        )}
      </section>

      <FriendProfileModal username={profile?.username ?? null} seed={profile ?? undefined} onClose={() => setProfile(null)} />
    </div>
  );
}

function FriendCard({
  friend: f,
  confirming,
  busy,
  onOpen,
  onAskRemove,
  onCancelRemove,
  onRemove,
}: {
  friend: FriendRecord;
  confirming: boolean;
  busy: boolean;
  onOpen: () => void;
  onAskRemove: () => void;
  onCancelRemove: () => void;
  onRemove: () => void;
}) {
  const act = f.user.currentlyActive;
  const live = Boolean(act && Date.now() - act.updatedAt < ACTIVE_WINDOW_MS);
  const s = f.user.stats;
  return (
    <div className="group relative flex flex-col overflow-hidden rounded-2xl border border-line bg-panel transition-[border-color,transform] duration-200 hover:-translate-y-0.5 hover:border-crab/35">
      <div className="h-12" style={{ background: bannerBackground(f.user.bannerColor) }} />
      <button type="button" onClick={onOpen} className="flex flex-1 flex-col gap-2 px-4 pb-4 text-left" title={`Ver perfil de @${f.user.username}`}>
        <div className="-mt-6 flex items-end gap-3">
          <span className="rounded-full bg-panel p-0.5">
            <Avatar url={f.user.avatarUrl} name={f.user.displayName} size={48} ring={live} />
          </span>
          <div className="flex min-w-0 flex-1 flex-col pb-0.5">
            <span className="flex items-center gap-2">
              <span className="truncate font-semibold text-bone">{f.user.displayName}</span>
              {f.user.role === 'admin' && <RoleBadge role="admin" />}
            </span>
            <span className="font-mono text-[11px] text-faint">@{f.user.username}</span>
          </div>
          <ChevronRight size={16} className="mb-1 text-faint transition-transform group-hover:translate-x-0.5 group-hover:text-crab" />
        </div>
        {!f.user.shareActivity ? (
          <span className="flex items-center gap-1.5 text-xs text-faint">
            <EyeOff size={12} /> Actividad privada
          </span>
        ) : act ? (
          <span className="flex min-w-0 items-center gap-1.5 text-[12.5px] text-muted">
            {live && <span className="size-1.5 shrink-0 rounded-full bg-jade shadow-[0_0_8px_rgb(99_196_147/0.8)]" />}
            {act.type === 'manga' ? <BookOpen size={13} className="shrink-0 text-crab" /> : <Clapperboard size={13} className="shrink-0 text-crab" />}
            <span className="shrink-0">{act.type === 'manga' ? 'Leyendo' : 'Viendo'}</span>
            <span className="truncate font-medium text-bone">{act.title}</span>
            <span className="shrink-0 text-faint">· {formatRelative(act.updatedAt)}</span>
          </span>
        ) : (
          <span className="text-xs text-faint">Sin actividad reciente</span>
        )}
        {f.user.shareStats !== false && s && (
          <span className="flex gap-3 font-mono text-[10.5px] text-faint">
            <span>{formatCount(s.chaptersCompleted)} caps</span>
            <span>{formatCount(s.episodesCompleted)} eps</span>
            <span>{Math.round(s.animeMinutesWatched / 60)} h</span>
          </span>
        )}
      </button>
      <div className="absolute top-2 right-2">
        {confirming ? (
          <div className="flex items-center gap-1 rounded-lg bg-black/70 p-0.5">
            <Button size="xs" variant="danger" loading={busy} onClick={onRemove}>
              Eliminar
            </Button>
            <IconButton icon={X} label="Cancelar" size={14} className="size-7" onClick={onCancelRemove} />
          </div>
        ) : (
          <IconButton
            icon={UserRoundX}
            label="Eliminar amigo"
            size={14}
            tone="onMedia"
            className="size-7 bg-black/50 opacity-0 group-hover:opacity-100 focus:opacity-100"
            onClick={onAskRemove}
          />
        )}
      </div>
    </div>
  );
}

/* ───────────────────────── activity feed ───────────────────────── */

const KIND_ICON: Partial<Record<ActivityEvent['kind'], typeof Rss>> = {
  started: BookOpen,
  completed_item: Check,
  added_library: Heart,
  recommended: Sparkles,
  joined_group: UsersRound,
  shared_extension: Puzzle,
  shared_media: Send,
};

export function ActivityFeed({ active }: { active: boolean }) {
  const { openDetail } = useApp();
  const feed = useAsync(() => listActivity(), [], active);
  const [profile, setProfile] = useState<string | null>(null);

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
        <h3 className="font-display text-[17px] font-semibold text-bone">Actividad de tus amigos</h3>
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
        <EmptyState compact kanji="報" title="Todo tranquilo" description="Cuando tus amigos lean, vean, compartan extensiones o recomienden algo aparecerá aquí." />
      ) : (
        groups.map((g) => (
          <div key={g.day} className="flex flex-col gap-2">
            <span className="sticky top-0 z-[1] bg-canvas py-1 text-[11.5px] font-semibold uppercase tracking-[0.14em] text-faint">{g.day}</span>
            <ol className="relative flex flex-col gap-2 border-l border-line pl-5">
              {g.items.map((ev) => {
                const target = ev.kind === 'shared_extension' ? null : splitMediaId(ev.mediaId);
                const KindIcon = KIND_ICON[ev.kind] ?? Rss;
                return (
                  <li key={ev.id} className="relative">
                    <span className="absolute top-4 -left-[30px] flex size-[19px] items-center justify-center rounded-full border border-crab/40 bg-canvas text-crab">
                      <KindIcon size={10} strokeWidth={2.6} />
                    </span>
                    <div className="flex items-center gap-3 rounded-xl bg-panel px-3.5 py-3 transition-colors hover:bg-card">
                      <button type="button" onClick={() => setProfile(ev.username)} title={`Ver perfil de @${ev.username}`} className="shrink-0">
                        <Avatar url={ev.avatarUrl} name={ev.displayName} size={34} />
                      </button>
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
                        className="flex min-w-0 flex-1 items-center gap-3 text-left disabled:cursor-default"
                      >
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="text-[13.5px] leading-snug text-muted">
                            <span className="font-semibold text-bone">{ev.displayName}</span> {KIND_VERB[ev.kind] ?? ev.kind}{' '}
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
                          <Cover url={ev.thumbnailUrl} sourceId={target?.sourceId} title={ev.mediaTitle ?? ''} className="aspect-[2/3] w-10 shrink-0 rounded-md" />
                        )}
                      </button>
                    </div>
                  </li>
                );
              })}
            </ol>
          </div>
        ))
      )}
      <FriendProfileModal username={profile} onClose={() => setProfile(null)} />
    </div>
  );
}
