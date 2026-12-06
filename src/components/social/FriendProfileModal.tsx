import { useEffect } from 'react';
import { BarChart3, BookOpen, Clapperboard, EyeOff, Heart, Puzzle, Rss, X } from 'lucide-react';
import type { UserProfile } from '@shared/social-types';
import { useApp } from '@/context/AppContext';
import { useAsync } from '@/lib/hooks';
import { getUserProfile, useSocial } from '@/lib/socialClient';
import { formatCount, formatRelative } from '@/lib/format';
import { Cover } from '@/components/Cover';
import { ErrorState, IconButton, Skeleton } from '@/components/ui';
import { CopyChip, ProfileHero, SectionTitle, StatCompare } from './SocialBits';
import { SharedExtensionCard, useInstallSharedExtension } from './ExtensionShare';
import { toDisplayStats, useMyStats } from './useStats';
import { activityLine } from './activityText';

/**
 * Rich friend / club member profile drawer: banner, bio, live status, stats
 * comparison, favorites (open in DetailView) and shared extensions (1-click install).
 */
export function FriendProfileModal({
  username,
  seed,
  onClose,
}: {
  username: string | null;
  seed?: UserProfile;
  onClose: () => void;
}) {
  const open = Boolean(username);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onClose]);

  if (!username) return null;
  return (
    <div className="fixed inset-0 z-[70] flex justify-end">
      <div className="absolute inset-0 animate-fade-in bg-black/70" onClick={onClose} />
      <aside
        role="dialog"
        aria-modal="true"
        aria-label={`Perfil de @${username}`}
        className="k-scroll relative flex h-full w-full max-w-[760px] animate-slide-in-right flex-col overflow-y-auto border-l border-line bg-canvas shadow-float"
      >
        <ProfileBody username={username} seed={seed} onClose={onClose} />
      </aside>
    </div>
  );
}

function ProfileBody({ username, seed, onClose }: { username: string; seed?: UserProfile; onClose: () => void }) {
  const { openDetail, dataVersion } = useApp();
  const { session } = useSocial();
  const bundle = useAsync(() => getUserProfile(username), [username]);
  const { install, installing, isInstalled } = useInstallSharedExtension();
  const mine = useMyStats(session?.user.stats, dataVersion);

  const profile = bundle.data?.profile ?? seed;
  const isMe = profile?.id === session?.user.id;
  const theirs = toDisplayStats(profile?.stats);
  const act = profile?.currentlyActive;

  return (
    <>
      <div className="sticky top-0 z-[2] flex items-center justify-between gap-3 border-b border-line bg-canvas px-5 py-3">
        <span className="font-display text-[15px] font-semibold text-bone">Perfil</span>
        <IconButton icon={X} label="Cerrar (Esc)" onClick={onClose} />
      </div>

      <div className="flex flex-col gap-6 p-5">
        {!profile ? (
          bundle.error ? (
            <ErrorState message={bundle.error} onRetry={bundle.reload} />
          ) : (
            <Skeleton className="h-[260px] rounded-2xl" />
          )
        ) : (
          <ProfileHero
            size="lg"
            bannerColor={profile.bannerColor}
            avatarUrl={profile.avatarUrl}
            displayName={profile.displayName}
            username={profile.username}
            role={profile.role}
            bio={profile.bio}
            aside={<CopyChip label="Código" value={profile.friendCode} />}
          >
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[12.5px] text-muted">
              {!profile.shareActivity ? (
                <span className="flex items-center gap-1.5 text-faint">
                  <EyeOff size={13} /> Actividad privada
                </span>
              ) : act ? (
                <span className="flex min-w-0 items-center gap-2 rounded-lg border border-crab/25 bg-crab/[0.06] px-2.5 py-1.5">
                  {act.type === 'manga' ? <BookOpen size={14} className="shrink-0 text-crab" /> : <Clapperboard size={14} className="shrink-0 text-crab" />}
                  <span className="shrink-0">{act.type === 'manga' ? 'Leyendo' : 'Viendo'}</span>
                  <span className="truncate font-medium text-bone">{act.title}</span>
                  <span className="shrink-0 text-faint">· {act.itemName} · {formatRelative(act.updatedAt)}</span>
                </span>
              ) : (
                <span className="text-faint">Sin actividad reciente</span>
              )}
              <span className="text-faint">Miembro desde {formatRelative(profile.createdAt)}</span>
            </div>
          </ProfileHero>
        )}

        {/* Stats comparison */}
        <section className="flex flex-col gap-4 rounded-2xl border border-line bg-panel p-5">
          <SectionTitle icon={BarChart3} title={isMe ? 'Tus estadísticas' : 'Comparativa de estadísticas'} />
          {profile && profile.shareStats === false && !isMe ? (
            <PrivateNote text="Este usuario no comparte sus estadísticas." />
          ) : !profile ? (
            <Skeleton className="h-[180px] rounded-xl" />
          ) : (
            <StatCompare
              theirsLabel={isMe ? 'Servidor' : profile.displayName}
              rows={[
                { label: 'Mangas', mine: mine.manga, theirs: theirs.manga },
                { label: 'Animes', mine: mine.anime, theirs: theirs.anime },
                { label: 'Capítulos', mine: mine.chapters, theirs: theirs.chapters },
                { label: 'Episodios', mine: mine.episodes, theirs: theirs.episodes },
                { label: 'Horas de anime', mine: mine.hours, theirs: theirs.hours, format: (n) => `${n} h` },
              ]}
            />
          )}
        </section>

        {/* Favorites */}
        <section className="flex flex-col gap-3">
          <SectionTitle icon={Heart} title="Lista de favoritos" count={bundle.data?.favorites.length} />
          {profile && profile.shareFavorites === false && !isMe ? (
            <PrivateNote text="Su lista de favoritos es privada." />
          ) : bundle.loading && !bundle.data ? (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(108px,1fr))] gap-3">
              {Array.from({ length: 6 }).map((_, i) => (
                <Skeleton key={i} className="aspect-[2/3] rounded-lg" />
              ))}
            </div>
          ) : !bundle.data?.favorites.length ? (
            <p className="rounded-xl border border-dashed border-line px-4 py-6 text-center text-[13px] text-faint">Aún no ha marcado favoritos.</p>
          ) : (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(108px,1fr))] gap-x-3 gap-y-4">
              {bundle.data.favorites.map((f) => (
                <button
                  key={f.mediaId}
                  type="button"
                  title={`Abrir «${f.title}»`}
                  onClick={() => {
                    onClose();
                    openDetail({ sourceId: f.sourceId, url: f.url, seed: { title: f.title, thumbnailUrl: f.thumbnailUrl, headers: f.headers, type: f.type, author: f.author } });
                  }}
                  className="group flex flex-col gap-1.5 text-left"
                >
                  <div className="relative aspect-[2/3] overflow-hidden rounded-lg border border-line transition-[transform,border-color] duration-200 group-hover:-translate-y-1 group-hover:border-crab/40">
                    <Cover url={f.thumbnailUrl} headers={f.headers} sourceId={f.sourceId} title={f.title} className="absolute inset-0" />
                    <span className="absolute top-1.5 left-1.5 flex size-5 items-center justify-center rounded bg-black/70 text-bone">
                      {f.type === 'manga' ? <BookOpen size={11} /> : <Clapperboard size={11} />}
                    </span>
                  </div>
                  <span className="line-clamp-2 text-[12px] font-medium leading-snug text-bone/90 group-hover:text-glow">{f.title}</span>
                </button>
              ))}
            </div>
          )}
        </section>

        {/* Shared extensions */}
        <section className="flex flex-col gap-3">
          <SectionTitle icon={Puzzle} title={isMe ? 'Tus extensiones compartidas' : 'Sus extensiones compartidas'} count={bundle.data?.sharedExtensions.length} />
          {profile && profile.shareExtensions === false && !isMe ? (
            <PrivateNote text="No comparte sus extensiones." />
          ) : !bundle.data?.sharedExtensions.length ? (
            <p className="rounded-xl border border-dashed border-line px-4 py-6 text-center text-[13px] text-faint">
              {bundle.loading ? 'Cargando…' : 'No ha compartido extensiones todavía.'}
            </p>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              {bundle.data.sharedExtensions.map((ext) => (
                <SharedExtensionCard
                  key={ext.id}
                  ext={ext}
                  mine={isMe}
                  compact
                  installing={installing === ext.id}
                  installed={isInstalled(ext)}
                  onInstall={() => install(ext)}
                />
              ))}
            </div>
          )}
        </section>

        {/* Recent activity */}
        {bundle.data && bundle.data.recentActivity.length > 0 && (
          <section className="flex flex-col gap-3">
            <SectionTitle icon={Rss} title="Actividad reciente" />
            <ol className="flex flex-col gap-1.5">
              {bundle.data.recentActivity.slice(0, 8).map((ev) => (
                <li key={ev.id} className="flex items-center gap-3 rounded-xl bg-panel px-3.5 py-2.5 text-[13px] text-muted">
                  <span className="min-w-0 flex-1 truncate">{activityLine(ev)}</span>
                  <span className="shrink-0 text-[11px] text-faint">{formatRelative(ev.createdAt)}</span>
                </li>
              ))}
            </ol>
          </section>
        )}

        {profile && (
          <p className="text-center text-[11px] text-faint">
            {formatCount(theirs.chapters)} capítulos · {formatCount(theirs.episodes)} episodios · {theirs.hours} h de anime
          </p>
        )}
      </div>
    </>
  );
}

function PrivateNote({ text }: { text: string }) {
  return (
    <p className="flex items-center gap-2 rounded-xl border border-dashed border-line px-4 py-5 text-[13px] text-faint">
      <EyeOff size={14} /> {text}
    </p>
  );
}
