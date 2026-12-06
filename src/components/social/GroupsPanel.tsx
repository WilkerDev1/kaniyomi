import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Crown,
  KeyRound,
  MessagesSquare,
  Pause,
  Play,
  Plus,
  Radio,
  RefreshCw,
  Send,
  Shield,
  Sparkles,
  UsersRound,
} from 'lucide-react';
import type { MediaItem, ProgressEntry } from '@shared/types';
import type { GroupRecommendation, SocialGroup, UserProfile, WatchPartyState } from '@shared/social-types';
import { useApp } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { useAsync } from '@/lib/hooks';
import {
  broadcastWatchParty,
  createGroup,
  getGroup,
  joinGroup,
  listGroups,
  sendGroupMessage,
  type GroupDetail,
} from '@/lib/socialClient';
import { formatClock, formatRelative, formatTime, sortItemsAsc } from '@/lib/format';
import { cn } from '@/lib/cn';
import { Cover } from '@/components/Cover';
import { Button, EmptyState, ErrorState, IconButton, Modal, Pill, Skeleton, Spinner, TextInput, TypePill } from '@/components/ui';
import { Avatar, CopyChip, RatingStars } from './SocialBits';

const POLL_MS = 4000;
const PARTY_STALE_MS = 6 * 3600_000;

export function GroupsPanel({ active, me }: { active: boolean; me: UserProfile }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const groups = useAsync(() => listGroups(), []);

  if (openId) {
    return (
      <GroupDetailView
        groupId={openId}
        active={active}
        me={me}
        onBack={() => {
          setOpenId(null);
          groups.reload();
        }}
      />
    );
  }
  return (
    <GroupList
      groups={groups.data}
      loading={groups.loading}
      error={groups.error}
      reload={groups.reload}
      onOpen={setOpenId}
      onAdded={(g) => {
        groups.setData((prev) => [...(prev ?? []).filter((x) => x.id !== g.id), g]);
        setOpenId(g.id);
      }}
    />
  );
}

/* ───────────────────────── list ───────────────────────── */

function GroupList({
  groups,
  loading,
  error,
  reload,
  onOpen,
  onAdded,
}: {
  groups?: SocialGroup[];
  loading: boolean;
  error: string | null;
  reload: () => void;
  onOpen: (id: string) => void;
  onAdded: (g: SocialGroup) => void;
}) {
  const { toast } = useApp();
  const [createOpen, setCreateOpen] = useState(false);
  const [name, setName] = useState('');
  const [desc, setDesc] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState<'create' | 'join' | null>(null);

  const create = async () => {
    setBusy('create');
    try {
      const g = await createGroup(name, desc);
      toast(`Club «${g.name}» creado`, 'success');
      setCreateOpen(false);
      setName('');
      setDesc('');
      onAdded(g);
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  const join = async () => {
    setBusy('join');
    try {
      const g = await joinGroup(code);
      toast(`Te uniste a «${g.name}»`, 'success');
      setCode('');
      onAdded(g);
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="primary" icon={Plus} onClick={() => setCreateOpen(true)}>
          Crear club
        </Button>
        <form
          className="flex flex-1 gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void join();
          }}
        >
          <TextInput
            icon={KeyRound}
            mono
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder="Código de invitación"
            className="max-w-[280px] flex-1"
          />
          <Button type="submit" loading={busy === 'join'} disabled={!code.trim()}>
            Unirse
          </Button>
        </form>
        <IconButton icon={RefreshCw} label="Actualizar" onClick={reload} />
      </div>

      {error ? (
        <ErrorState compact message={error} onRetry={reload} />
      ) : loading && !groups ? (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 3 }).map((_, i) => (
            <Skeleton key={i} className="h-[132px] rounded-2xl" />
          ))}
        </div>
      ) : !groups?.length ? (
        <EmptyState
          kanji="会"
          title="Sin clubes todavía"
          description="Crea un club para tu grupo de amigos: recomendaciones, chat rápido y watch parties."
          action={
            <Button variant="primary" icon={Plus} onClick={() => setCreateOpen(true)}>
              Crear mi primer club
            </Button>
          }
        />
      ) : (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {groups.map((g) => (
            <button
              key={g.id}
              onClick={() => onOpen(g.id)}
              className="group relative flex flex-col gap-2 overflow-hidden rounded-2xl border border-line bg-panel p-5 text-left transition-all hover:-translate-y-0.5 hover:border-crab/40"
            >
              <div className="k-seigaiha pointer-events-none absolute inset-0 opacity-0 transition-opacity group-hover:opacity-60 [mask-image:linear-gradient(to_left,black,transparent_70%)]" />
              <div className="relative flex items-center gap-2">
                <span className="flex size-9 items-center justify-center rounded-lg border border-crab/25 bg-crab/10 font-display text-base font-bold text-glow">
                  {g.name.slice(0, 1).toUpperCase()}
                </span>
                <span className="min-w-0 flex-1 truncate font-display text-[16px] font-semibold text-bone">{g.name}</span>
                {g.myRole === 'owner' && <Crown size={14} className="text-amber" />}
              </div>
              <p className="relative line-clamp-2 min-h-[2.5em] text-[13px] text-muted">{g.description || 'Sin descripción.'}</p>
              <div className="relative flex items-center gap-2 text-[11.5px] text-faint">
                <UsersRound size={12} /> {g.memberCount} miembros · desde {formatRelative(g.createdAt)}
              </div>
            </button>
          ))}
        </div>
      )}

      <Modal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        title="Crear club"
        subtitle="Invita a tus amigos con el código que se generará."
        footer={
          <>
            <Button variant="ghost" onClick={() => setCreateOpen(false)}>
              Cancelar
            </Button>
            <Button variant="primary" icon={Sparkles} loading={busy === 'create'} disabled={name.trim().length < 2} onClick={create}>
              Crear
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4">
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] font-semibold uppercase tracking-[0.08em] text-muted">Nombre</span>
            <TextInput value={name} onChange={(e) => setName(e.target.value)} placeholder="Club del Seinen de los viernes" maxLength={60} autoFocus />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] font-semibold uppercase tracking-[0.08em] text-muted">Descripción</span>
            <textarea
              value={desc}
              onChange={(e) => setDesc(e.target.value)}
              rows={3}
              maxLength={300}
              placeholder="¿De qué va el club?"
              className="k-scroll resize-none rounded-lg border border-line bg-panel px-3 py-2 text-sm text-bone placeholder:text-faint focus:border-crab/60 focus:outline-none"
            />
          </label>
        </div>
      </Modal>
    </div>
  );
}

/* ───────────────────────── detail ───────────────────────── */

function GroupDetailView({ groupId, active, me, onBack }: { groupId: string; active: boolean; me: UserProfile; onBack: () => void }) {
  const { toast, openDetail, openPlayback, player } = useApp();
  const [detail, setDetail] = useState<GroupDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [partyBusy, setPartyBusy] = useState(false);
  const chatRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);

  const load = useCallback(async () => {
    try {
      const d = await getGroup(groupId);
      setDetail(d);
      setError(null);
    } catch (e) {
      setError(errorMessage(e));
    }
  }, [groupId]);

  // Initial load + auto-poll while visible.
  useEffect(() => {
    void load();
  }, [load]);
  useEffect(() => {
    if (!active) return;
    const t = window.setInterval(() => {
      if (document.visibilityState === 'visible') void load();
    }, POLL_MS);
    return () => window.clearInterval(t);
  }, [active, load]);

  const messages = useMemo(() => [...(detail?.messages ?? [])].sort((a, b) => a.createdAt - b.createdAt), [detail?.messages]);
  useEffect(() => {
    const el = chatRef.current;
    if (el && stickToBottom.current) el.scrollTop = el.scrollHeight;
  }, [messages.length]);

  const send = async () => {
    const body = draft.trim();
    if (!body) return;
    setSending(true);
    try {
      const msg = await sendGroupMessage(groupId, body);
      setDetail((d) => (d ? { ...d, messages: [...d.messages.filter((m) => m.id !== msg.id), msg] } : d));
      setDraft('');
      stickToBottom.current = true;
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setSending(false);
    }
  };

  /* ── watch party ── */
  const party = detail?.watchParty && Date.now() - detail.watchParty.updatedAt < PARTY_STALE_MS ? detail.watchParty : null;
  const iAmHost = party?.hostUserId === me.id;

  const broadcast = async (stop = false) => {
    setPartyBusy(true);
    try {
      let next: WatchPartyState;
      if (stop && party) {
        next = { ...party, isPlaying: false, updatedAt: Date.now() };
      } else {
        if (player) {
          const ep = player.items[player.index];
          const saved = (await api().getProgressForMedia(player.media.id)).find((p) => p.itemUrl === ep.url);
          next = {
            groupId,
            hostUserId: me.id,
            hostDisplayName: me.displayName,
            sourceId: player.media.sourceId,
            mediaUrl: player.media.url,
            mediaTitle: player.media.title,
            episodeUrl: ep.url,
            episodeName: ep.name,
            positionSecs: saved?.position ?? 0,
            isPlaying: true,
            updatedAt: Date.now(),
          };
        } else {
          const entry: ProgressEntry | undefined = (await api().getHistory(50)).find((h) => h.type === 'anime');
          if (!entry) {
            toast('No hay ningún episodio reciente. Empieza a ver un anime y vuelve a intentarlo.', 'error');
            return;
          }
          next = {
            groupId,
            hostUserId: me.id,
            hostDisplayName: me.displayName,
            sourceId: entry.sourceId,
            mediaUrl: entry.mediaUrl,
            mediaTitle: entry.mediaTitle,
            episodeUrl: entry.itemUrl,
            episodeName: entry.itemName,
            positionSecs: entry.completed ? 0 : entry.position,
            isPlaying: true,
            updatedAt: Date.now(),
          };
        }
      }
      const saved = await broadcastWatchParty(groupId, next);
      setDetail((d) => (d ? { ...d, watchParty: saved ?? next } : d));
      toast(stop ? 'Watch party detenida' : `Transmitiendo «${next.mediaTitle}» · ${next.episodeName}`, 'success');
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setPartyBusy(false);
    }
  };

  const joinParty = async (p: WatchPartyState) => {
    setPartyBusy(true);
    try {
      const media: MediaItem = {
        id: `${p.sourceId}::${p.mediaUrl}`,
        sourceId: p.sourceId,
        type: 'anime',
        url: p.mediaUrl,
        title: p.mediaTitle,
      };
      const items = sortItemsAsc(await api().getChaptersOrEpisodes(p.sourceId, p.mediaUrl));
      const idx = items.findIndex((i) => i.url === p.episodeUrl);
      if (idx < 0) {
        openDetail({ sourceId: p.sourceId, url: p.mediaUrl, seed: media });
        toast('No encontré el episodio exacto; abro la ficha del anime.', 'info');
        return;
      }
      const drift = p.isPlaying ? Math.max(0, (Date.now() - p.updatedAt) / 1000) : 0;
      openPlayback(media, items, idx, Math.floor(p.positionSecs + drift));
    } catch (e) {
      toast(`No se pudo unir: ${errorMessage(e)}`, 'error');
    } finally {
      setPartyBusy(false);
    }
  };

  if (!detail) {
    return (
      <div className="flex flex-col gap-4">
        <Button variant="ghost" size="sm" icon={ArrowLeft} onClick={onBack} className="self-start">
          Clubes
        </Button>
        {error ? <ErrorState message={error} onRetry={load} /> : <div className="flex justify-center py-16"><Spinner size={26} /></div>}
      </div>
    );
  }

  const { group, members, recommendations } = detail;
  const recs = [...recommendations].sort((a, b) => b.createdAt - a.createdAt);

  return (
    <div className="flex flex-col gap-5">
      {/* Header */}
      <div className="relative overflow-hidden rounded-2xl border border-line bg-panel p-5">
        <div className="k-seigaiha pointer-events-none absolute inset-0 opacity-60 [mask-image:linear-gradient(to_left,black,transparent_60%)]" />
        <div className="relative flex flex-wrap items-start gap-4">
          <IconButton icon={ArrowLeft} label="Volver a clubes" onClick={onBack} />
          <div className="flex min-w-0 flex-1 flex-col gap-1">
            <div className="flex items-center gap-2">
              <h2 className="truncate font-display text-[22px] font-semibold text-bone">{group.name}</h2>
              <Pill tone={group.myRole === 'owner' ? 'amber' : 'neutral'}>{roleLabel(group.myRole)}</Pill>
            </div>
            <p className="text-[13px] text-muted">{group.description || 'Sin descripción.'}</p>
          </div>
          <div className="flex items-center gap-2">
            <CopyChip label="Invitación" value={group.inviteCode} />
            {error && <Pill tone="danger">sin conexión</Pill>}
          </div>
        </div>
      </div>

      {/* Watch party banner */}
      <div
        className={cn(
          'relative flex flex-wrap items-center gap-4 overflow-hidden rounded-2xl border p-4',
          party?.isPlaying ? 'border-crab/40 bg-gradient-to-r from-crab/[0.14] via-crab/[0.05] to-transparent' : 'border-line bg-panel',
        )}
      >
        <span
          className={cn(
            'relative flex size-10 items-center justify-center rounded-full',
            party?.isPlaying ? 'bg-crab text-[#1a0d05]' : 'bg-card text-faint',
          )}
        >
          {party?.isPlaying && <span className="absolute inset-0 animate-ping rounded-full bg-crab/40" />}
          <Radio size={18} className="relative" />
        </span>
        <div className="flex min-w-0 flex-1 flex-col">
          {party ? (
            <>
              <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-glow">
                Watch Party · {party.isPlaying ? 'en directo' : 'en pausa'}
              </span>
              <span className="truncate font-display text-[15px] font-semibold text-bone">
                {party.mediaTitle} <span className="text-muted">· {party.episodeName}</span>
              </span>
              <span className="text-xs text-faint">
                {iAmHost ? 'Tú eres el anfitrión' : `Anfitrión: ${party.hostDisplayName}`} · {formatTime(party.positionSecs)} ·{' '}
                {formatRelative(party.updatedAt)}
              </span>
            </>
          ) : (
            <>
              <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-faint">Watch Party</span>
              <span className="text-[13.5px] text-muted">Nadie está transmitiendo. Comparte el episodio que estás viendo para verlo juntos.</span>
            </>
          )}
        </div>
        {party && !iAmHost && (
          <Button variant="primary" icon={Play} loading={partyBusy} onClick={() => joinParty(party)}>
            Unirse
          </Button>
        )}
        {party && iAmHost && party.isPlaying && (
          <Button icon={Pause} loading={partyBusy} onClick={() => broadcast(true)}>
            Detener
          </Button>
        )}
        <Button variant={party?.isPlaying && !iAmHost ? 'secondary' : 'outline'} icon={Radio} loading={partyBusy} onClick={() => broadcast(false)}>
          {iAmHost ? 'Actualizar episodio' : 'Transmitir mi episodio'}
        </Button>
      </div>

      <div className="grid gap-5 xl:grid-cols-[minmax(0,1fr)_380px]">
        {/* Recommendations */}
        <section className="flex min-w-0 flex-col gap-3">
          <div className="flex items-center gap-2">
            <Sparkles size={17} className="text-crab" />
            <h3 className="font-display text-[17px] font-semibold text-bone">Recomendaciones del club</h3>
            <span className="font-mono text-xs text-faint">{recs.length}</span>
          </div>
          {recs.length === 0 ? (
            <EmptyState
              compact
              kanji="推"
              title="Sin recomendaciones"
              description="Abre la ficha de cualquier manga o anime y pulsa «Recomendar a un grupo»."
            />
          ) : (
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 2xl:grid-cols-3">
              {recs.map((r) => (
                <RecommendationCard key={r.id} rec={r} onOpen={() => openDetail({ sourceId: r.sourceId, url: r.mediaUrl, seed: { title: r.title, thumbnailUrl: r.thumbnailUrl, type: r.mediaType } })} />
              ))}
            </div>
          )}
        </section>

        <div className="flex flex-col gap-5">
          {/* Chat */}
          <section className="flex h-[440px] flex-col overflow-hidden rounded-2xl border border-line bg-panel">
            <div className="flex items-center gap-2 border-b border-line px-4 py-3">
              <MessagesSquare size={16} className="text-crab" />
              <h3 className="font-display text-[14.5px] font-semibold text-bone">Chat rápido del club</h3>
              <span className="ml-auto flex items-center gap-1.5 text-[10.5px] text-faint">
                <span className={cn('size-1.5 rounded-full', error ? 'bg-danger' : 'bg-jade')} />
                {error ? 'reconectando…' : 'en vivo'}
              </span>
            </div>
            <div
              ref={chatRef}
              onScroll={(e) => {
                const el = e.currentTarget;
                stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
              }}
              className="k-scroll flex flex-1 flex-col gap-2.5 overflow-y-auto px-4 py-3"
            >
              {messages.length === 0 ? (
                <p className="m-auto text-center text-[13px] text-faint">Rompe el hielo: ¿qué estáis leyendo?</p>
              ) : (
                messages.map((m, i) => {
                  const mine = m.userId === me.id;
                  const grouped = i > 0 && messages[i - 1].userId === m.userId && m.createdAt - messages[i - 1].createdAt < 5 * 60_000;
                  return (
                    <div key={m.id} className={cn('flex gap-2', mine && 'flex-row-reverse', grouped && '-mt-1.5')}>
                      {!mine && (grouped ? <span className="w-7 shrink-0" /> : <Avatar url={m.avatarUrl} name={m.displayName} size={28} />)}
                      <div className={cn('flex max-w-[78%] flex-col', mine ? 'items-end' : 'items-start')}>
                        {!grouped && !mine && <span className="mb-0.5 text-[11px] font-semibold text-muted">{m.displayName}</span>}
                        <span
                          className={cn(
                            'rounded-2xl px-3 py-1.5 text-[13.5px] leading-snug break-words whitespace-pre-wrap',
                            mine ? 'rounded-br-md bg-crab/90 text-[#1a0d05]' : 'rounded-bl-md bg-card text-bone',
                          )}
                          title={formatClock(m.createdAt)}
                        >
                          {m.body}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
            <form
              className="flex gap-2 border-t border-line p-3"
              onSubmit={(e) => {
                e.preventDefault();
                void send();
              }}
            >
              <TextInput value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Escribe un mensaje…" maxLength={1000} className="flex-1" />
              <Button type="submit" variant="primary" icon={Send} loading={sending} disabled={!draft.trim()} aria-label="Enviar" />
            </form>
          </section>

          {/* Members */}
          <section className="flex flex-col gap-2 rounded-2xl border border-line bg-panel p-4">
            <h3 className="flex items-center gap-2 font-display text-[14.5px] font-semibold text-bone">
              <UsersRound size={16} className="text-crab" /> Miembros <span className="font-mono text-xs text-faint">{members.length}</span>
            </h3>
            <ul className="flex flex-col gap-1">
              {members.map((m) => (
                <li key={m.user.id} className="flex items-center gap-2.5 rounded-lg px-1.5 py-1.5">
                  <Avatar url={m.user.avatarUrl} name={m.user.displayName} size={30} />
                  <div className="flex min-w-0 flex-1 flex-col">
                    <span className="truncate text-[13px] font-medium text-bone">
                      {m.user.displayName} {m.user.id === me.id && <span className="text-faint">(tú)</span>}
                    </span>
                    <span className="truncate text-[11px] text-faint">
                      {m.user.shareActivity && m.user.currentlyActive ? `${m.user.currentlyActive.title} · ${m.user.currentlyActive.itemName}` : `@${m.user.username}`}
                    </span>
                  </div>
                  {m.role === 'owner' ? <Crown size={13} className="text-amber" /> : m.role === 'mod' ? <Shield size={13} className="text-jade" /> : null}
                </li>
              ))}
            </ul>
          </section>
        </div>
      </div>
    </div>
  );
}

function roleLabel(role: SocialGroup['myRole']): string {
  return role === 'owner' ? 'Fundador' : role === 'mod' ? 'Moderador' : 'Miembro';
}

function RecommendationCard({ rec, onOpen }: { rec: GroupRecommendation; onOpen: () => void }) {
  return (
    <button
      onClick={onOpen}
      className="group flex gap-3 rounded-2xl border border-line bg-panel p-3 text-left transition-all hover:-translate-y-0.5 hover:border-crab/40 hover:bg-card"
    >
      <Cover
        url={rec.thumbnailUrl}
        sourceId={rec.sourceId}
        title={rec.title}
        className="aspect-[2/3] w-[74px] shrink-0 rounded-lg shadow-poster transition-transform group-hover:scale-[1.02]"
      />
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <TypePill type={rec.mediaType} className="self-start" />
        <span className="line-clamp-2 font-display text-[14px] font-semibold leading-snug text-bone group-hover:text-glow">{rec.title}</span>
        {rec.rating ? <RatingStars value={rec.rating} size={13} /> : null}
        {rec.comment && <p className="line-clamp-3 text-[12.5px] italic leading-snug text-muted">“{rec.comment}”</p>}
        <span className="mt-auto text-[11px] text-faint">
          {rec.displayName} · {formatRelative(rec.createdAt)}
        </span>
      </div>
    </button>
  );
}
