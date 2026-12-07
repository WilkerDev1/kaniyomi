import { useCallback, useEffect, useMemo, useState } from 'react';
import { Crown, Radio, Shield } from 'lucide-react';
import type { GroupMember, GroupRecommendation, SharedExtension, SocialGroup, UserProfile } from '@shared/social-types';
import { useApp } from '@/context/AppContext';
import { cn } from '@/lib/cn';
import { formatRelative } from '@/lib/format';
import { deleteSharedExtension, getGroup, type GroupDetail } from '@/lib/socialClient';
import { Cover } from '@/components/Cover';
import { IconAdd, M3Button, M3KaomojiEmpty, M3ListItem, M3SectionHeader, M3SegmentedButton, m3Ripple } from '@/components/m3';
import { PartyCard } from './ClubsTab';
import { ExtensionRow, ShareExtensionModal, useInstallSharedExtension } from './ExtensionShare';
import type { ProfileTarget } from './FriendProfileModal';
import { Avatar, CopyButton, LoadingRows, RatingTag, countFmt } from './SocialBits';
import { currentParty, friendlyError, useWatchParty } from './useCommunity';

const POLL_MS = 15_000;

type Metric = 'chapters' | 'episodes' | 'hours';

const METRICS: Record<Metric, { label: string; of: (u: UserProfile) => number; unit: string }> = {
  chapters: { label: 'Capítulos', of: (u) => u.stats?.chaptersCompleted ?? 0, unit: '' },
  episodes: { label: 'Episodios', of: (u) => u.stats?.episodesCompleted ?? 0, unit: '' },
  hours: { label: 'Horas', of: (u) => Math.round((u.stats?.animeMinutesWatched ?? 0) / 60), unit: ' h' },
};

/** Body of a club: what is on, what to read next, and who reads the most. */
export function ClubScreen({ club, active, me, onProfile }: { club: SocialGroup; active: boolean; me: UserProfile; onProfile: (target: ProfileTarget) => void }) {
  const { toast } = useApp();
  const [detail, setDetail] = useState<GroupDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sharing, setSharing] = useState(false);
  const installer = useInstallSharedExtension();
  const watch = useWatchParty(me, (watchParty) => setDetail((d) => d && { ...d, watchParty }));

  const load = useCallback(async () => {
    try {
      setDetail(await getGroup(club.id));
      setError(null);
    } catch (e) {
      setError(friendlyError(e));
    }
  }, [club.id]);

  useEffect(() => {
    if (!active) return;
    void load();
    const t = window.setInterval(() => document.visibilityState === 'visible' && void load(), POLL_MS);
    return () => window.clearInterval(t);
  }, [active, load]);

  const stopSharing = async (ext: SharedExtension) => {
    try {
      await deleteSharedExtension(ext.id);
      setDetail((d) => d && { ...d, sharedExtensions: d.sharedExtensions?.filter((e) => e.id !== ext.id) });
      toast(`Ya no compartes «${ext.name}»`);
    } catch (e) {
      toast(friendlyError(e), 'error');
    }
  };

  if (!detail) {
    return error ? <M3KaomojiEmpty kaomoji="(·Д·。)" message={error} action={{ label: 'Reintentar', onClick: () => void load() }} /> : <LoadingRows />;
  }

  const party = currentParty(detail.watchParty);
  const recommendations = [...detail.recommendations].sort((a, b) => b.createdAt - a.createdAt);
  const extensions = [...(detail.sharedExtensions ?? [])].sort((a, b) => b.createdAt - a.createdAt);

  return (
    <div className="mx-auto grid w-full max-w-5xl gap-x-6 pb-8 min-[840px]:grid-cols-[minmax(0,1fr)_300px] min-[840px]:pr-4 lg:grid-cols-[minmax(0,1fr)_360px]">
      <div className="flex min-w-0 flex-col">
        <div className="flex flex-col gap-4 px-4 pt-1 pb-2">
          {detail.group.description && <p className="text-body-large break-words text-md-on-surface">{detail.group.description}</p>}
          <div className="flex flex-wrap gap-2">
            {/* A live session has the only call to action. */}
            <CopyButton value={detail.group.inviteCode} label="Copiar invitación" variant={party ? 'outlined' : 'tonal'} />
            {!party && (
              <M3Button variant="outlined" icon={Radio} disabled={watch.busy} onClick={() => void watch.start(club.id)}>
                Ver juntos
              </M3Button>
            )}
          </div>
          {party && <PartyCard party={party} isHost={party.hostUserId === me.id} watch={watch} />}
        </div>

        <section>
          <M3SectionHeader>Recomendaciones</M3SectionHeader>
          {recommendations.length === 0 ? (
            <p className="px-4 pb-2 text-body-medium text-md-on-surface-variant">Abre una obra y toca Compartir para recomendarla aquí.</p>
          ) : (
            <ul>
              {recommendations.map((r) => (
                <li key={r.id}>
                  <RecommendationRow rec={r} />
                </li>
              ))}
            </ul>
          )}
        </section>

        <section>
          <M3SectionHeader>Extensiones</M3SectionHeader>
          {extensions.map((ext) => (
            <ExtensionRow key={ext.id} ext={ext} installer={installer} mine={ext.userId === me.id} onDelete={() => void stopSharing(ext)} />
          ))}
          <M3ListItem
            leading={
              <span className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-md-outline text-md-primary">
                <IconAdd size={20} />
              </span>
            }
            title="Compartir una extensión"
            onClick={() => setSharing(true)}
          />
        </section>
      </div>

      <Ranking members={detail.members} me={me} onProfile={onProfile} />

      <ShareExtensionModal
        open={sharing}
        onClose={() => setSharing(false)}
        groups={[detail.group]}
        defaultGroupId={club.id}
        onShared={(ext) => setDetail((d) => d && (ext.groupId === club.id ? { ...d, sharedExtensions: [ext, ...(d.sharedExtensions ?? []).filter((e) => e.id !== ext.id)] } : d))}
      />
      {installer.dialog}
    </div>
  );
}

function RecommendationRow({ rec }: { rec: GroupRecommendation }) {
  const { openDetail } = useApp();
  return (
    <button
      type="button"
      onPointerDown={m3Ripple}
      onClick={() => openDetail({ sourceId: rec.sourceId, url: rec.mediaUrl, seed: { title: rec.title, thumbnailUrl: rec.thumbnailUrl, type: rec.mediaType } })}
      className="m3-state-layer flex w-full gap-4 px-4 py-2 text-left focus-visible:-outline-offset-2 min-[840px]:rounded-2xl"
    >
      <Cover url={rec.thumbnailUrl} sourceId={rec.sourceId} title={rec.title} className="aspect-[2/3] w-16 shrink-0 rounded-lg" />
      <span className="flex min-w-0 flex-1 flex-col justify-center gap-0.5">
        <span className="flex items-baseline justify-between gap-3">
          <span className="line-clamp-2 text-body-large break-words text-md-on-surface">{rec.title}</span>
          <RatingTag value={rec.rating} />
        </span>
        {rec.comment && <span className="line-clamp-2 text-body-medium break-words text-md-on-surface">{rec.comment}</span>}
        <span className="text-[13px] leading-[18px] text-md-on-surface-variant">
          {rec.displayName}, {formatRelative(rec.createdAt)}
        </span>
      </span>
    </button>
  );
}

function Ranking({ members, me, onProfile }: { members: GroupMember[]; me: UserProfile; onProfile: (target: ProfileTarget) => void }) {
  const [metric, setMetric] = useState<Metric>('chapters');
  const { of, unit } = METRICS[metric];
  const isPrivate = (m: GroupMember) => m.user.shareStats === false && m.user.id !== me.id;
  const ranked = useMemo(
    () => [...members].sort((a, b) => Number(isPrivate(a)) - Number(isPrivate(b)) || of(b.user) - of(a.user)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [members, metric, me.id],
  );
  const top = Math.max(1, ...ranked.map((m) => (isPrivate(m) ? 0 : of(m.user))));

  return (
    <section className="min-w-0 min-[840px]:mt-1 min-[840px]:self-start min-[840px]:rounded-3xl min-[840px]:bg-md-surface-container-low min-[840px]:pb-3">
      <M3SectionHeader>Quién va en cabeza</M3SectionHeader>
      <div className="px-4 pt-1 pb-2">
        <M3SegmentedButton<Metric>
          ariaLabel="Ordenar por"
          value={metric}
          onSelect={setMetric}
          className="[&_button]:px-1! [&_svg]:hidden"
          segments={(Object.keys(METRICS) as Metric[]).map((value) => ({ value, label: METRICS[value].label }))}
        />
      </div>
      <ol>
        {ranked.map((m, i) => {
          const hidden = isPrivate(m);
          const value = of(m.user);
          const RoleIcon = m.role === 'owner' ? Crown : m.role === 'mod' ? Shield : null;
          return (
            <li key={m.user.id}>
              <button
                type="button"
                onPointerDown={m3Ripple}
                onClick={() => onProfile({ username: m.user.username, seed: m.user })}
                className="m3-state-layer flex min-h-16 w-full items-center gap-3 px-4 py-2 text-left focus-visible:-outline-offset-2"
              >
                <span className="w-5 shrink-0 text-center text-title-medium text-md-on-surface-variant tabular-nums">{hidden ? '' : i + 1}</span>
                <Avatar url={m.user.avatarUrl} name={m.user.displayName} />
                <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <span className="flex items-center justify-between gap-3">
                    <span className={cn('flex min-w-0 items-center gap-1.5 text-body-large', m.user.id === me.id ? 'font-semibold text-md-on-surface' : 'text-md-on-surface')}>
                      <span className="truncate">{m.user.id === me.id ? 'Tú' : m.user.displayName}</span>
                      {RoleIcon && <RoleIcon size={14} role="img" aria-label={m.role === 'owner' ? 'Fundó el club' : 'Modera el club'} className="shrink-0 text-md-on-surface-variant" />}
                    </span>
                    <span className="shrink-0 text-body-medium text-md-on-surface-variant tabular-nums">{hidden ? 'Privado' : `${countFmt.format(value)}${unit}`}</span>
                  </span>
                  {!hidden && (
                    // The bar never shrinks to fit the gap: at 100% the rest of the track is clipped away.
                    <span aria-hidden="true" className="flex h-2 gap-1 overflow-hidden">
                      <span
                        className={cn('min-w-2 shrink-0 rounded-full transition-[width] duration-500 ease-m3-decelerate', m.user.id === me.id ? 'bg-md-primary' : 'bg-md-on-surface/30')}
                        style={{ width: `${(value / top) * 100}%` }}
                      />
                      <span className="min-w-0 flex-1 rounded-full bg-md-on-surface/12" />
                    </span>
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ol>
    </section>
  );
}
