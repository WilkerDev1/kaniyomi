import { useMemo, useState } from 'react';
import { ArrowUpRight, BookmarkCheck, BookmarkPlus, Inbox, Puzzle, RefreshCw, Send, Share2, Trash2, X } from 'lucide-react';
import type { MediaItem } from '@shared/types';
import type { DirectMediaShare, SharedExtension } from '@shared/social-types';
import { useApp } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { useAsync } from '@/lib/hooks';
import { getPreferences } from '@/lib/preferences';
import { deleteDirectShare, deleteSharedExtension, listDirectShares, listGroups, listSharedExtensions, useSocial } from '@/lib/socialClient';
import { formatRelative } from '@/lib/format';
import { cn } from '@/lib/cn';
import { Cover } from '@/components/Cover';
import { Button, EmptyState, ErrorState, IconButton, Segmented, Skeleton, TypePill } from '@/components/ui';
import { Avatar, RatingStars } from './SocialBits';
import { SharedExtensionCard, ShareExtensionModal, useInstallSharedExtension } from './ExtensionShare';
import { FriendProfileModal } from './FriendProfileModal';

type HubTab = 'media' | 'extensions';
type Direction = 'incoming' | 'outgoing';
type ExtFilter = 'all' | 'friends' | 'mine';

export function SharedHubPanel({ active }: { active: boolean }) {
  const [tab, setTab] = useState<HubTab>('media');
  const [profile, setProfile] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-5">
      <Segmented<HubTab>
        value={tab}
        onChange={setTab}
        className="self-start"
        options={[
          { value: 'media', label: 'Mangas y animes', icon: Inbox },
          { value: 'extensions', label: 'Extensiones', icon: Puzzle },
        ]}
      />
      {tab === 'media' ? <MediaShares active={active} onProfile={setProfile} /> : <ExtensionShares active={active} onProfile={setProfile} />}
      <FriendProfileModal username={profile} onClose={() => setProfile(null)} />
    </div>
  );
}

/* ───────────────────────── media ───────────────────────── */

function MediaShares({ active, onProfile }: { active: boolean; onProfile: (u: string) => void }) {
  const { toast, openDetail, bumpData, dataVersion } = useApp();
  const [dir, setDir] = useState<Direction>('incoming');
  const shares = useAsync(() => listDirectShares(), [], active);
  const library = useAsync(() => api().getLibrary(), [dataVersion], active);
  const inLibrary = useMemo(() => new Set((library.data ?? []).map((l) => l.mediaId)), [library.data]);
  const [busy, setBusy] = useState<string | null>(null);

  const list = useMemo(
    () => [...(shares.data?.[dir] ?? [])].sort((a, b) => b.createdAt - a.createdAt),
    [shares.data, dir],
  );

  const mediaOf = (s: DirectMediaShare): MediaItem => ({
    id: `${s.sourceId}::${s.mediaUrl}`,
    sourceId: s.sourceId,
    type: s.mediaType,
    url: s.mediaUrl,
    title: s.title,
    thumbnailUrl: s.thumbnailUrl,
  });

  const addToLibrary = async (s: DirectMediaShare) => {
    setBusy(`lib:${s.id}`);
    try {
      const cat = getPreferences().defaultCategory;
      await api().addToLibrary(mediaOf(s), cat === 'Por defecto' ? undefined : cat);
      toast(`«${s.title}» añadido a tu biblioteca`, 'success');
      bumpData();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  const remove = async (s: DirectMediaShare) => {
    setBusy(`del:${s.id}`);
    try {
      await deleteDirectShare(s.id);
      shares.setData((prev) => ({
        incoming: (prev?.incoming ?? []).filter((x) => x.id !== s.id),
        outgoing: (prev?.outgoing ?? []).filter((x) => x.id !== s.id),
      }));
      toast(dir === 'incoming' ? 'Recomendación descartada' : 'Recomendación retirada');
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <Segmented<Direction>
          size="sm"
          value={dir}
          onChange={setDir}
          options={[
            { value: 'incoming', label: 'Recibidos', icon: Inbox, count: shares.data?.incoming.length },
            { value: 'outgoing', label: 'Enviados', icon: Send, count: shares.data?.outgoing.length },
          ]}
        />
        <span className="text-[12px] text-faint">Comparte desde la ficha de cualquier obra con el botón «Compartir».</span>
        <div className="flex-1" />
        <IconButton icon={RefreshCw} label="Actualizar" onClick={shares.reload} />
      </div>

      {shares.error ? (
        <ErrorState compact message={shares.error} onRetry={shares.reload} />
      ) : shares.loading && !shares.data ? (
        <div className="grid gap-3 lg:grid-cols-2">
          {Array.from({ length: 4 }).map((_, i) => (
            <Skeleton key={i} className="h-[168px] rounded-2xl" />
          ))}
        </div>
      ) : list.length === 0 ? (
        <EmptyState
          compact
          kanji={dir === 'incoming' ? '受' : '送'}
          title={dir === 'incoming' ? 'Nadie te ha compartido nada aún' : 'Todavía no has compartido obras'}
          description={
            dir === 'incoming'
              ? 'Cuando un amigo te recomiende un manga o anime aparecerá aquí, listo para abrir o guardar.'
              : 'Abre cualquier obra y pulsa «Compartir» → «A un amigo».'
          }
        />
      ) : (
        <div className="grid gap-3 lg:grid-cols-2">
          {list.map((s) => {
            const saved = inLibrary.has(`${s.sourceId}::${s.mediaUrl}`);
            const open = () =>
              openDetail({ sourceId: s.sourceId, url: s.mediaUrl, seed: { title: s.title, thumbnailUrl: s.thumbnailUrl, type: s.mediaType } });
            return (
              <article key={s.id} className="group flex gap-4 rounded-2xl border border-line bg-panel p-3.5 transition-colors hover:border-line-strong">
                <button type="button" onClick={open} className="shrink-0" title="Abrir obra">
                  <Cover
                    url={s.thumbnailUrl}
                    sourceId={s.sourceId}
                    title={s.title}
                    className="aspect-[2/3] w-[96px] rounded-lg border border-line transition-transform duration-200 group-hover:-translate-y-0.5"
                  />
                </button>
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <div className="flex items-start gap-2">
                    <TypePill type={s.mediaType} />
                    <div className="flex-1" />
                    <IconButton
                      icon={dir === 'incoming' ? X : Trash2}
                      label={dir === 'incoming' ? 'Descartar' : 'Retirar'}
                      size={14}
                      className="size-7 opacity-0 group-hover:opacity-100 focus:opacity-100"
                      disabled={busy === `del:${s.id}`}
                      onClick={() => remove(s)}
                    />
                  </div>
                  <button type="button" onClick={open} className="text-left">
                    <span className="line-clamp-2 font-display text-[15px] font-semibold leading-snug text-bone hover:text-glow">{s.title}</span>
                  </button>
                  {s.rating ? <RatingStars value={s.rating} size={13} /> : null}
                  {s.note && <p className="line-clamp-2 text-[12.5px] italic leading-snug text-muted">“{s.note}”</p>}
                  <button
                    type="button"
                    onClick={() => onProfile(dir === 'incoming' ? s.fromUsername : s.toUsername)}
                    className="flex items-center gap-2 self-start rounded-full border border-line bg-canvas/50 py-0.5 pr-2.5 pl-0.5 text-[11.5px] text-muted hover:border-line-strong"
                  >
                    {dir === 'incoming' ? (
                      <>
                        <Avatar url={s.fromAvatarUrl} name={s.fromDisplayName} size={20} />
                        de <span className="font-semibold text-bone">{s.fromDisplayName}</span>
                      </>
                    ) : (
                      <>
                        <Avatar name={s.toUsername} size={20} />
                        para <span className="font-semibold text-bone">@{s.toUsername}</span>
                      </>
                    )}
                    <span className="text-faint">· {formatRelative(s.createdAt)}</span>
                  </button>
                  <div className="mt-auto flex flex-wrap gap-2 pt-1">
                    <Button size="sm" variant="primary" icon={ArrowUpRight} onClick={open}>
                      Abrir obra
                    </Button>
                    <Button
                      size="sm"
                      variant={saved ? 'outline' : 'secondary'}
                      icon={saved ? BookmarkCheck : BookmarkPlus}
                      disabled={saved}
                      loading={busy === `lib:${s.id}`}
                      onClick={() => addToLibrary(s)}
                    >
                      {saved ? 'En Biblioteca' : 'Añadir a Biblioteca'}
                    </Button>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ───────────────────────── extensions ───────────────────────── */

function ExtensionShares({ active, onProfile }: { active: boolean; onProfile: (u: string) => void }) {
  const { toast } = useApp();
  const { session } = useSocial();
  const exts = useAsync(() => listSharedExtensions(), [], active);
  const groups = useAsync(() => listGroups(), [], active);
  const [filter, setFilter] = useState<ExtFilter>('all');
  const [shareOpen, setShareOpen] = useState(false);
  const { install, installing, isInstalled } = useInstallSharedExtension();
  const me = session?.user.id;

  const list = useMemo(() => {
    const all = [...(exts.data ?? [])].sort((a, b) => b.createdAt - a.createdAt);
    if (filter === 'mine') return all.filter((e) => e.userId === me);
    if (filter === 'friends') return all.filter((e) => e.userId !== me);
    return all;
  }, [exts.data, filter, me]);

  const remove = async (ext: SharedExtension) => {
    try {
      await deleteSharedExtension(ext.id);
      exts.setData((prev) => (prev ?? []).filter((e) => e.id !== ext.id));
      toast(`«${ext.name}» ya no se comparte`);
    } catch (e) {
      toast(errorMessage(e), 'error');
    }
  };

  const mineCount = (exts.data ?? []).filter((e) => e.userId === me).length;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-3">
        <Segmented<ExtFilter>
          size="sm"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: 'Todas', count: exts.data?.length },
            { value: 'friends', label: 'De amigos', count: (exts.data?.length ?? 0) - mineCount },
            { value: 'mine', label: 'Mías', count: mineCount },
          ]}
        />
        <div className="flex-1" />
        <IconButton icon={RefreshCw} label="Actualizar" onClick={exts.reload} />
        <Button variant="primary" icon={Share2} onClick={() => setShareOpen(true)}>
          Compartir una extensión mía
        </Button>
      </div>

      {exts.error ? (
        <ErrorState compact message={exts.error} onRetry={exts.reload} />
      ) : exts.loading && !exts.data ? (
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-[176px] rounded-2xl" />
          ))}
        </div>
      ) : list.length === 0 ? (
        <EmptyState
          compact
          kanji="拡"
          title={filter === 'mine' ? 'No has compartido extensiones' : 'Sin extensiones compartidas'}
          description="Comparte tus extensiones Kaniyomi (.ts), paquetes Keiyoushi o repos para que tus amigos las instalen con un clic."
          action={
            <Button variant="primary" icon={Share2} onClick={() => setShareOpen(true)}>
              Compartir una extensión
            </Button>
          }
        />
      ) : (
        <div className={cn('grid gap-3 md:grid-cols-2 xl:grid-cols-3')}>
          {list.map((ext) => (
            <SharedExtensionCard
              key={ext.id}
              ext={ext}
              mine={ext.userId === me}
              installing={installing === ext.id}
              installed={isInstalled(ext)}
              onInstall={() => install(ext)}
              onDelete={() => remove(ext)}
              onOpenProfile={ext.userId === me ? undefined : () => onProfile(ext.username)}
            />
          ))}
        </div>
      )}

      <ShareExtensionModal
        open={shareOpen}
        onClose={() => setShareOpen(false)}
        groups={groups.data}
        onShared={(ext) => exts.setData((prev) => [ext, ...(prev ?? []).filter((e) => e.id !== ext.id)])}
      />
    </div>
  );
}
