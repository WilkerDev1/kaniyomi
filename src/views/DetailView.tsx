import { useEffect, useMemo, useState } from 'react';
import {
  ArrowDownWideNarrow,
  ArrowLeft,
  ArrowUpNarrowWide,
  BookmarkCheck,
  BookmarkPlus,
  BookOpen,
  CircleCheck,
  ExternalLink,
  Play,
  Search,
  Share2,
  User,
} from 'lucide-react';
import type { ChapterOrEpisode, MediaItem, ProgressEntry } from '@shared/types';
import { useApp, type DetailTarget } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { useAsync, useStoredState } from '@/lib/hooks';
import { cn } from '@/lib/cn';
import {
  formatDate,
  formatNumber,
  formatRelative,
  formatTime,
  itemNoun,
  itemShort,
  sortItemsAsc,
  statusLabel,
  statusTone,
} from '@/lib/format';
import { Cover } from '@/components/Cover';
import { TrackerBar } from '@/components/TrackerBar';
import { RecommendModal } from '@/components/social/RecommendModal';
import { getPreferences } from '@/lib/preferences';
import {
  Button,
  EmptyState,
  ErrorState,
  IconButton,
  LangBadge,
  Pill,
  ProgressBar,
  Skeleton,
  Spinner,
  TextInput,
  TypePill,
} from '@/components/ui';

export function DetailView({ target }: { target: DetailTarget }) {
  const { closeDetail, openPlayback, extensionById, imageUrl, toast, dataVersion, bumpData, appInfo, isMobile } = useApp();
  const ext = extensionById(target.sourceId);

  const details = useAsync(() => api().getDetails(target.sourceId, target.url), [target.sourceId, target.url]);
  const chapters = useAsync(() => api().getChaptersOrEpisodes(target.sourceId, target.url), [target.sourceId, target.url]);

  const seed = target.seed ?? {};
  const media: MediaItem = useMemo(
    () => ({
      id: `${target.sourceId}::${target.url}`,
      sourceId: target.sourceId,
      type: ext?.type ?? seed.type ?? 'manga',
      url: target.url,
      title: seed.title ?? '',
      ...seed,
      ...(details.data ?? {}),
      // keep seed values when details omit them
      thumbnailUrl: details.data?.thumbnailUrl || seed.thumbnailUrl,
    }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [details.data, target.sourceId, target.url, ext?.type],
  );

  const mediaId = seed.id ?? details.data?.id ?? media.id;
  const progress = useAsync(() => api().getProgressForMedia(mediaId), [mediaId, dataVersion]);
  const [inLibrary, setInLibrary] = useState<boolean | null>(null);
  const [libBusy, setLibBusy] = useState(false);
  const [recommendOpen, setRecommendOpen] = useState(false);

  useEffect(() => {
    let alive = true;
    api()
      .isInLibrary(mediaId)
      .then((v) => alive && setInLibrary(v))
      .catch(() => alive && setInLibrary(false));
    return () => {
      alive = false;
    };
  }, [mediaId]);

  const [sortDesc, setSortDesc] = useStoredState<boolean>('detail.sortDesc', true);
  const [filter, setFilter] = useState('');

  const ascending = useMemo(() => sortItemsAsc(chapters.data ?? []), [chapters.data]);
  const progressByUrl = useMemo(() => {
    const m = new Map<string, ProgressEntry>();
    (progress.data ?? []).forEach((p) => m.set(p.itemUrl, p));
    return m;
  }, [progress.data]);

  const visible = useMemo(() => {
    const q = filter.trim().toLowerCase();
    const list = q
      ? ascending.filter((c) => c.name.toLowerCase().includes(q) || formatNumber(c.number) === q)
      : ascending;
    return sortDesc ? [...list].reverse() : list;
  }, [ascending, sortDesc, filter]);

  // Continue target
  const continueInfo = useMemo(() => {
    if (ascending.length === 0) return null;
    const latest = [...(progress.data ?? [])].sort((a, b) => b.updatedAt - a.updatedAt)[0];
    if (latest) {
      const idx = ascending.findIndex((c) => c.url === latest.itemUrl);
      if (idx >= 0) {
        if (!latest.completed) return { index: idx, position: latest.position, label: 'Continuar', entry: latest };
        if (idx < ascending.length - 1) return { index: idx + 1, position: 0, label: 'Siguiente', entry: latest };
        return { index: idx, position: 0, label: 'Volver a empezar', entry: latest };
      }
    }
    return { index: 0, position: 0, label: 'Empezar', entry: undefined };
  }, [ascending, progress.data]);

  const completedCount = useMemo(
    () => ascending.filter((c) => progressByUrl.get(c.url)?.completed).length,
    [ascending, progressByUrl],
  );
  /** Highest completed chapter/episode number — what trackers should show. */
  const maxCompleted = useMemo(
    () =>
      (progress.data ?? []).reduce(
        (acc, p) => (p.completed && Number.isFinite(p.itemNumber) ? Math.max(acc, Math.floor(p.itemNumber)) : acc),
        0,
      ),
    [progress.data],
  );
  const trackedMedia = useMemo(() => ({ ...media, id: mediaId }), [media, mediaId]);

  const toggleLibrary = async () => {
    setLibBusy(true);
    try {
      if (inLibrary) {
        await api().removeFromLibrary(mediaId);
        setInLibrary(false);
        toast(`«${media.title}» quitado de la biblioteca`);
      } else {
        const cat = getPreferences().defaultCategory;
        await api().addToLibrary({ ...media, id: mediaId }, cat === 'Por defecto' ? undefined : cat);
        setInLibrary(true);
        toast(`«${media.title}» añadido a tu biblioteca`, 'success');
      }
      bumpData();
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setLibBusy(false);
    }
  };

  const launch = (chapter: ChapterOrEpisode, position?: number) => {
    const idx = ascending.findIndex((c) => c.id === chapter.id || c.url === chapter.url);
    if (idx < 0) return;
    const p = progressByUrl.get(chapter.url);
    const start = position ?? (p && !p.completed ? p.position : 0);
    openPlayback({ ...media, id: mediaId }, ascending, idx, start);
  };

  const openInBrowser = () => {
    const base = ext?.baseUrl ?? '';
    let href = media.url;
    try {
      href = new URL(media.url, base || undefined).toString();
    } catch {
      /* keep raw */
    }
    void api().openExternalUrl(href);
  };
  const continueLabel = continueInfo
    ? `${continueInfo.label} · ${itemShort(media.type)} ${formatNumber(ascending[continueInfo.index].number)}`
    : 'Sin contenido';

  const backdrop = media.thumbnailUrl ? imageUrl(media.thumbnailUrl, media.headers, media.sourceId) : '';
  const noun = itemNoun(media.type, true);
  const loadingHeader = details.loading && !details.data && !seed.title;

  return (
    <div className="k-scroll h-full overflow-y-auto">
      {/* Hero */}
      <div className="relative overflow-hidden">
        {backdrop && (
          <div
            className="absolute inset-0 scale-125 bg-cover bg-center opacity-40 blur-3xl saturate-150"
            style={{ backgroundImage: `url("${backdrop}")` }}
          />
        )}
        <div className="absolute inset-0 bg-gradient-to-b from-canvas/40 via-canvas/75 to-canvas" />
        <div className="absolute inset-0 bg-gradient-to-r from-canvas/90 via-transparent to-transparent" />
        <div className="k-seigaiha absolute inset-x-0 bottom-0 h-40 opacity-50 [mask-image:linear-gradient(to_top,black,transparent)]" />

        <div className={cn('relative mx-auto flex max-w-[1400px] flex-col', isMobile ? 'gap-4 px-4 pt-1 pb-5' : 'gap-6 px-8 pt-6 pb-10')}>
          {isMobile ? (
            <>
              <div className="-mx-2 flex items-center gap-1">
                <IconButton icon={ArrowLeft} label="Volver" size={21} className="size-11 rounded-full!" onClick={closeDetail} />
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-faint">{ext?.name ?? target.sourceId}</span>
              </div>

              <div className="flex gap-4">
                <Cover
                  url={media.thumbnailUrl}
                  headers={media.headers}
                  sourceId={media.sourceId}
                  title={media.title || '…'}
                  eager
                  className="relative aspect-[2/3] w-[112px] shrink-0 rounded-xl border border-white/10 shadow-float"
                />
                <div className="flex min-w-0 flex-1 flex-col justify-end gap-2">
                  {loadingHeader ? (
                    <Skeleton className="h-7 w-4/5" />
                  ) : (
                    <h1 className="line-clamp-3 font-display text-[21px] leading-[1.15] font-bold tracking-tight text-bone">{media.title}</h1>
                  )}
                  {(media.author || media.artist) && (
                    <span className="flex min-w-0 items-center gap-1.5 text-[12.5px] text-muted">
                      <User size={13} className="shrink-0 text-faint" />
                      <span className="truncate">
                        {[media.author, media.artist && media.artist !== media.author ? media.artist : null].filter(Boolean).join(' · ')}
                      </span>
                    </span>
                  )}
                  <div className="flex flex-wrap items-center gap-1.5">
                    <TypePill type={media.type} />
                    {media.status && <Pill tone={statusTone(media.status)}>{statusLabel(media.status, media.type)}</Pill>}
                    {ext && <LangBadge lang={media.lang ?? ext.lang} />}
                  </div>
                  {ascending.length > 0 && (
                    <span className="text-[12px] text-faint">
                      {ascending.length} {noun.toLowerCase()}
                      {completedCount > 0 && <span className="text-jade"> · {completedCount} completados</span>}
                    </span>
                  )}
                </div>
              </div>

              {/* Mihon-style action row */}
              <div className="grid grid-cols-3 gap-1">
                <MobileAction
                  icon={inLibrary ? BookmarkCheck : BookmarkPlus}
                  label={inLibrary ? 'En biblioteca' : 'Añadir'}
                  active={Boolean(inLibrary)}
                  busy={libBusy || inLibrary === null}
                  onClick={toggleLibrary}
                />
                <MobileAction icon={Share2} label="Compartir" disabled={!media.title} onClick={() => setRecommendOpen(true)} />
                <MobileAction icon={ExternalLink} label="WebView" disabled={!appInfo} onClick={openInBrowser} />
              </div>

              {media.genres && media.genres.length > 0 && (
                <div className="k-noscroll -mx-4 flex gap-1.5 overflow-x-auto px-4">
                  {media.genres.map((g) => (
                    <span key={g} className="shrink-0 rounded-full border border-line bg-panel/70 px-3 py-1 text-xs text-muted">
                      {g}
                    </span>
                  ))}
                </div>
              )}
              {continueInfo?.entry && (
                <span className="text-xs text-faint">
                  Último: {continueInfo.entry.itemName} · {formatRelative(continueInfo.entry.updatedAt)}
                </span>
              )}
            </>
          ) : (
          <>
          <div className="flex items-center gap-2">
            <Button variant="ghost" size="sm" icon={ArrowLeft} onClick={closeDetail}>
              Volver
            </Button>
            <span className="text-faint">·</span>
            <span className="font-mono text-[11.5px] text-faint">{ext?.name ?? target.sourceId}</span>
          </div>

          <div className="flex gap-8">
            <div className="relative w-[230px] shrink-0">
              <div className="absolute -inset-3 rounded-3xl bg-crab/20 opacity-60 blur-2xl" />
              <Cover
                url={media.thumbnailUrl}
                headers={media.headers}
                sourceId={media.sourceId}
                title={media.title || '…'}
                eager
                className="relative aspect-[2/3] w-full rounded-2xl border border-white/10 shadow-float"
              />
            </div>

            <div className="flex min-w-0 flex-1 flex-col justify-end gap-4 pb-1">
              <div className="flex flex-wrap items-center gap-2">
                <TypePill type={media.type} />
                {media.status && <Pill tone={statusTone(media.status)}>{statusLabel(media.status, media.type)}</Pill>}
                {ext && <LangBadge lang={media.lang ?? ext.lang} />}
                {ext && <Pill mono>{ext.name}</Pill>}
              </div>

              {loadingHeader ? (
                <Skeleton className="h-11 w-2/3" />
              ) : (
                <h1 className="font-display text-[40px] leading-[1.05] font-bold tracking-tight text-bone [text-wrap:balance]">
                  {media.title}
                </h1>
              )}

              <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 text-sm text-muted">
                {(media.author || media.artist) && (
                  <span className="flex items-center gap-1.5">
                    <User size={14} className="text-faint" />
                    {[media.author, media.artist && media.artist !== media.author ? media.artist : null].filter(Boolean).join(' · ')}
                  </span>
                )}
                {ascending.length > 0 && (
                  <span className="flex items-center gap-1.5">
                    <BookOpen size={14} className="text-faint" />
                    {ascending.length} {noun.toLowerCase()}
                    {completedCount > 0 && <span className="text-jade">· {completedCount} completados</span>}
                  </span>
                )}
              </div>

              {media.genres && media.genres.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {media.genres.map((g) => (
                    <span key={g} className="rounded-full border border-line bg-panel/70 px-2.5 py-0.5 text-xs text-muted backdrop-blur">
                      {g}
                    </span>
                  ))}
                </div>
              )}

              <div className="mt-1 flex flex-wrap items-center gap-2.5">
                <Button
                  variant="primary"
                  size="lg"
                  icon={Play}
                  disabled={!continueInfo}
                  loading={chapters.loading && !chapters.data}
                  onClick={() => continueInfo && launch(ascending[continueInfo.index], continueInfo.position)}
                >
                  {continueLabel}
                </Button>
                <Button
                  size="lg"
                  variant={inLibrary ? 'outline' : 'secondary'}
                  icon={inLibrary ? BookmarkCheck : BookmarkPlus}
                  loading={libBusy || inLibrary === null}
                  onClick={toggleLibrary}
                >
                  {inLibrary ? 'En Biblioteca' : 'Añadir a Biblioteca'}
                </Button>
                <Button size="lg" variant="ghost" icon={Share2} disabled={!media.title} onClick={() => setRecommendOpen(true)}>
                  Compartir
                </Button>
                <IconButton
                  icon={ExternalLink}
                  label="Abrir en el navegador"
                  onClick={openInBrowser}
                  disabled={!appInfo}
                />
              </div>
              {continueInfo?.entry && (
                <span className="text-xs text-faint">
                  Último: {continueInfo.entry.itemName} · {formatRelative(continueInfo.entry.updatedAt)}
                </span>
              )}
              {media.title && (
                <div className="max-w-3xl">
                  <TrackerBar media={trackedMedia} maxCompleted={maxCompleted} />
                </div>
              )}
            </div>
          </div>
          </>
          )}

          {details.error ? (
            <div className="max-w-3xl">
              <ErrorState compact message={details.error} onRetry={details.reload} />
            </div>
          ) : (
            <Synopsis text={media.description} loading={details.loading && !details.data} />
          )}
          {isMobile && media.title && <TrackerBar media={trackedMedia} maxCompleted={maxCompleted} />}
        </div>
      </div>

      <RecommendModal open={recommendOpen} onClose={() => setRecommendOpen(false)} media={trackedMedia} />

      {/* Chapters / Episodes */}
      <div className={cn('mx-auto max-w-[1400px]', isMobile ? 'px-4 pb-28' : 'px-8 pb-16')}>
        {isMobile ? (
          <div className="sticky top-0 z-10 -mx-4 flex items-center gap-2 border-b border-line bg-canvas/95 px-4 py-2.5">
            <h2 className="font-display text-[15px] font-semibold text-bone">{noun}</h2>
            <span className="font-mono text-[11px] text-faint">{ascending.length}</span>
            <TextInput
              icon={Search}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              placeholder="Filtrar…"
              className="ml-auto h-10 min-w-0 flex-1 rounded-xl"
            />
            <IconButton
              icon={sortDesc ? ArrowDownWideNarrow : ArrowUpNarrowWide}
              label={sortDesc ? 'Orden descendente' : 'Orden ascendente'}
              className="size-10 rounded-xl border border-line bg-panel"
              onClick={() => setSortDesc(!sortDesc)}
            />
          </div>
        ) : (
        <div className="sticky top-0 z-10 -mx-8 flex flex-wrap items-center gap-3 border-b border-line bg-canvas/90 px-8 py-3 backdrop-blur-xl">
          <h2 className="font-display text-lg font-semibold text-bone">{noun}</h2>
          <span className="font-mono text-xs text-faint">{ascending.length}</span>
          <div className="flex-1" />
          <TextInput
            icon={Search}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder={`Filtrar ${noun.toLowerCase()}…`}
            className="h-8.5 w-[220px]"
          />
          <Button size="sm" icon={sortDesc ? ArrowDownWideNarrow : ArrowUpNarrowWide} onClick={() => setSortDesc(!sortDesc)}>
            {sortDesc ? 'Desc' : 'Asc'}
          </Button>
        </div>
        )}

        <div className="mt-4">
          {chapters.error ? (
            <ErrorState message={chapters.error} onRetry={chapters.reload} />
          ) : chapters.loading && !chapters.data ? (
            <div className="flex flex-col gap-2">
              {Array.from({ length: 8 }).map((_, i) => (
                <Skeleton key={i} className="h-[60px] w-full rounded-xl" />
              ))}
            </div>
          ) : ascending.length === 0 ? (
            <EmptyState compact title={`Sin ${noun.toLowerCase()}`} description="La fuente no devolvió contenido para esta obra." />
          ) : (
            <ul className={cn('flex flex-col', isMobile ? 'gap-1' : 'gap-1.5')}>
              {visible.map((c) => (
                <ChapterRow
                  key={c.id || c.url}
                  chapter={c}
                  progress={progressByUrl.get(c.url)}
                  isCurrent={continueInfo ? ascending[continueInfo.index]?.url === c.url : false}
                  type={media.type}
                  onClick={() => launch(c)}
                />
              ))}
              {visible.length === 0 && (
                <li className="py-8 text-center text-sm text-muted">Nada coincide con «{filter}».</li>
              )}
            </ul>
          )}
        </div>
      </div>

      {isMobile && continueInfo && (
        <button
          type="button"
          onClick={() => launch(ascending[continueInfo.index], continueInfo.position)}
          className="fixed right-4 bottom-[calc(env(safe-area-inset-bottom)+16px)] z-20 flex h-14 max-w-[calc(100vw-32px)] animate-fade-up items-center gap-2.5 rounded-2xl bg-crab pr-5 pl-4 text-[14.5px] font-semibold text-[#1a0d05] shadow-[0_14px_34px_-12px_rgb(255_106_26/0.8)] active:bg-crab-deep"
        >
          <Play size={19} fill="currentColor" className="shrink-0" />
          <span className="truncate">{continueLabel}</span>
        </button>
      )}
    </div>
  );
}

function MobileAction({
  icon: Icon,
  label,
  onClick,
  active,
  busy,
  disabled,
}: {
  icon: typeof Play;
  label: string;
  onClick: () => void;
  active?: boolean;
  busy?: boolean;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled || busy}
      className={cn(
        'flex min-h-[60px] flex-col items-center justify-center gap-1 rounded-xl text-[12px] font-medium transition-colors active:bg-white/[0.05] disabled:opacity-45',
        active ? 'text-glow' : 'text-muted',
      )}
    >
      {busy ? <Spinner size={20} /> : <Icon size={21} strokeWidth={active ? 2.3 : 1.9} className={active ? 'text-crab' : undefined} />}
      <span className="max-w-full truncate px-1">{label}</span>
    </button>
  );
}

function Synopsis({ text, loading }: { text?: string; loading: boolean }) {
  const [expanded, setExpanded] = useState(false);
  if (loading) {
    return (
      <div className="flex max-w-3xl flex-col gap-2">
        <Skeleton className="h-3.5 w-full" />
        <Skeleton className="h-3.5 w-11/12" />
        <Skeleton className="h-3.5 w-3/4" />
      </div>
    );
  }
  if (!text) return <p className="max-w-3xl text-sm italic text-faint">Sin sinopsis disponible.</p>;
  const long = text.length > 420;
  return (
    <div className="max-w-3xl">
      <p className={cn('whitespace-pre-line text-[14.5px] leading-relaxed text-bone/80', !expanded && long && 'line-clamp-4')}>{text}</p>
      {long && (
        <button onClick={() => setExpanded(!expanded)} className="mt-1.5 text-[13px] font-semibold text-glow hover:text-crab">
          {expanded ? 'Mostrar menos' : 'Leer sinopsis completa'}
        </button>
      )}
    </div>
  );
}

function ChapterRow({
  chapter,
  progress,
  isCurrent,
  type,
  onClick,
}: {
  chapter: ChapterOrEpisode;
  progress?: ProgressEntry;
  isCurrent: boolean;
  type: MediaItem['type'];
  onClick: () => void;
}) {
  const { isMobile } = useApp();
  const done = progress?.completed;
  const ratio = progress && progress.total > 0 ? progress.position / progress.total : 0;
  const started = progress && !done && progress.position > 0;
  return (
    <li className="[content-visibility:auto] [contain-intrinsic-size:auto_62px]">
      <button
        onClick={onClick}
        className={cn(
          'group relative flex w-full items-center overflow-hidden rounded-xl border text-left transition-all duration-150',
          isMobile ? 'min-h-[60px] gap-3 px-3 py-2.5' : 'gap-4 px-4 py-3',
          isCurrent
            ? 'border-crab/35 bg-crab/[0.06]'
            : isMobile
              ? 'border-transparent bg-panel active:bg-card'
              : 'border-transparent bg-panel hover:border-line-strong hover:bg-card',
        )}
      >
        <span
          className={cn(
            'flex shrink-0 flex-col items-center justify-center font-display leading-none',
            isMobile ? 'w-10' : 'w-14',
            done ? 'text-faint' : 'text-bone',
          )}
        >
          <span className="text-[10px] font-medium uppercase tracking-wider text-faint">{itemShort(type)}</span>
          <span className="mt-1 text-lg font-semibold">{formatNumber(chapter.number)}</span>
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className={cn('truncate text-[14px] font-medium', done ? 'text-muted' : 'text-bone group-hover:text-glow')}>
            {chapter.name}
          </span>
          <span className="flex items-center gap-2 text-xs text-faint">
            {chapter.scanlator && <span className="truncate">{chapter.scanlator}</span>}
            {chapter.scanlator && chapter.dateUpload ? <span>·</span> : null}
            {chapter.dateUpload ? <span>{formatDate(chapter.dateUpload)}</span> : null}
            {started && (
              <span className="text-glow">
                ·{' '}
                {type === 'manga'
                  ? `pág. ${progress!.position + 1}/${progress!.total}`
                  : `${formatTime(progress!.position)} / ${formatTime(progress!.total)}`}
              </span>
            )}
          </span>
          {started && <ProgressBar value={ratio} className="mt-0.5 max-w-[260px]" />}
        </div>
        {isCurrent && !done && <Pill tone="crab">Siguiente</Pill>}
        {done ? (
          <CircleCheck size={19} className="shrink-0 text-jade" />
        ) : isMobile ? null : (
          <span className="flex size-8 shrink-0 items-center justify-center rounded-full border border-line text-muted opacity-0 transition-all group-hover:border-crab/50 group-hover:bg-crab group-hover:text-[#1a0d05] group-hover:opacity-100">
            <Play size={13} fill="currentColor" />
          </span>
        )}
      </button>
    </li>
  );
}
