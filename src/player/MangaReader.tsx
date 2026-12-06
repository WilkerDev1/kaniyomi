import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react';
import {
  ArrowLeftRight,
  BookOpenText,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Maximize,
  Minimize,
  MoveHorizontal,
  MoveVertical,
  Scan,
  Minus,
  Plus,
  RotateCcw,
  Rows3,
  Square,
  X,
} from 'lucide-react';
import type { AppSettings, MangaPageImage } from '@shared/types';
import { useApp, type PlaybackSession } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { isTypingTarget, useStoredState } from '@/lib/hooks';
import { cn } from '@/lib/cn';
import { formatNumber } from '@/lib/format';
import { usePreferences, type ReaderFit } from '@/lib/preferences';
import { Button, CrabMark, IconButton, Kbd, Segmented, Spinner } from '@/components/ui';

type ReaderMode = AppSettings['readerMode'];
type ReaderDir = AppSettings['readerDirection'];

interface Snapshot {
  page: number;
  total: number;
  chapterIdx: number;
}

const ZOOM_MIN = 60;
const ZOOM_MAX = 150;

const FIT_META: Record<ReaderFit, { label: string; next: ReaderFit; icon: typeof Scan }> = {
  width: { label: 'Ajustar ancho', next: 'height', icon: MoveHorizontal },
  height: { label: 'Ajustar alto', next: 'original', icon: MoveVertical },
  original: { label: 'Tamaño original', next: 'width', icon: Scan },
};

/** Inline style for a page image according to the fit mode (live from Ajustes → Lector). */
function fitStyle(fit: ReaderFit, zoom: number, mode: ReaderMode, spreadCount = 1): CSSProperties {
  const z = zoom / 100;
  if (fit === 'original') return { width: 'auto', height: 'auto', maxWidth: 'none', zoom: z };
  if (mode === 'vertical') {
    if (fit === 'height') return { height: `calc(${z} * (100vh - 16px))`, width: 'auto', maxWidth: '100%' };
    return { width: '100%', height: 'auto' };
  }
  const vw = spreadCount === 1 ? 100 : 50;
  if (fit === 'width') return { width: `calc(${z} * (${vw}vw - ${spreadCount === 1 ? 16 : 8}px))`, height: 'auto', maxWidth: 'none' };
  return {
    height: `calc(${z} * (100vh - 16px))`,
    maxWidth: zoom <= 100 ? `calc(${vw}vw - ${spreadCount === 1 ? 16 : 8}px)` : 'none',
    width: 'auto',
  };
}

export default function MangaReader({ session }: { session: PlaybackSession }) {
  const { closePlayback, settings, imageUrl, toast, isMobile } = useApp();
  const { media, items } = session;
  const [prefs, setPrefs] = usePreferences();
  const fit = prefs.readerFit;
  const readerBg = prefs.readerBackground;
  const paperBg = readerBg.toLowerCase() === '#f5efe9';

  const [chapterIdx, setChapterIdx] = useState(session.index);
  const chapter = items[chapterIdx];
  const [pages, setPages] = useState<MangaPageImage[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [page, setPage] = useState(0);
  const [hud, setHud] = useState(() => !prefs.readerHideHudOnOpen);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const [mode, setMode] = useStoredState<ReaderMode>(`reader.mode.${media.id}`, settings?.readerMode ?? 'vertical');
  const [dir, setDir] = useStoredState<ReaderDir>(`reader.dir.${media.id}`, settings?.readerDirection ?? 'rtl');
  const [zoom, setZoomState] = useStoredState<number>('reader.zoom', 100);
  const setZoom = (z: number) => setZoomState(Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.round(z / 5) * 5)));

  const rootRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const pageRefs = useRef<Array<HTMLDivElement | null>>([]);
  const startRef = useRef<number>(session.startPosition ?? 0);
  const pendingScroll = useRef<number | null>(null);
  const preloaded = useRef<Set<string>>(new Set());
  const snapRef = useRef<Snapshot | null>(null);

  const srcOf = useCallback((p: MangaPageImage) => imageUrl(p.imageUrl, p.headers, media.sourceId), [imageUrl, media.sourceId]);

  /* ───── Load pages for current chapter ───── */
  useEffect(() => {
    if (!chapter) return;
    let alive = true;
    setLoading(true);
    setError(null);
    setPages([]);
    pageRefs.current = [];
    api()
      .getMangaPages(media.sourceId, chapter.url)
      .then((list) => {
        if (!alive) return;
        const sorted = [...list].sort((a, b) => a.index - b.index);
        setPages(sorted);
        const start = sorted.length ? Math.max(0, Math.min(startRef.current, sorted.length - 1)) : 0;
        startRef.current = 0;
        setPage(start);
        pendingScroll.current = start;
      })
      .catch((err) => alive && setError(errorMessage(err)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [chapter, media.sourceId, reloadKey]);

  /* ───── Progress persistence (debounced + flush on chapter change / close) ───── */
  const persist = useCallback(
    (s: Snapshot) => {
      const ch = items[s.chapterIdx];
      if (!ch || s.total <= 0) return;
      api()
        .saveProgress({
          mediaId: media.id,
          sourceId: media.sourceId,
          type: 'manga',
          mediaTitle: media.title,
          mediaUrl: media.url,
          thumbnailUrl: media.thumbnailUrl,
          headers: media.headers,
          itemUrl: ch.url,
          itemName: ch.name,
          itemNumber: ch.number,
          position: s.page,
          total: s.total,
          completed: s.page >= s.total - 1,
        })
        .catch(() => undefined);
    },
    [items, media],
  );

  useEffect(() => {
    if (!pages.length) return;
    snapRef.current = { page, total: pages.length, chapterIdx };
    const t = window.setTimeout(() => {
      if (snapRef.current) persist(snapRef.current);
      snapRef.current = null;
    }, 800);
    return () => window.clearTimeout(t);
  }, [page, pages, chapterIdx, persist]);

  useEffect(
    () => () => {
      if (snapRef.current) persist(snapRef.current);
      snapRef.current = null;
    },
    [chapterIdx, persist],
  );

  /* ───── Preload upcoming pages (count from Ajustes → Lector) ───── */
  const preloadCount = prefs.readerPreload;
  useEffect(() => {
    if (!pages.length) return;
    for (let i = page + 1; i <= Math.min(pages.length - 1, page + preloadCount); i++) {
      const src = srcOf(pages[i]);
      if (!preloaded.current.has(src)) {
        preloaded.current.add(src);
        const img = new Image();
        img.decoding = 'async';
        img.src = src;
      }
    }
  }, [page, pages, srcOf, preloadCount]);

  /* ───── Double-page spreads (cover alone, then pairs) ───── */
  const spreads = useMemo(() => {
    const out: number[][] = [];
    if (!pages.length) return out;
    out.push([0]);
    for (let i = 1; i < pages.length; i += 2) out.push(i + 1 < pages.length ? [i, i + 1] : [i]);
    return out;
  }, [pages.length]);
  const spreadIdx = Math.max(0, spreads.findIndex((s) => s.includes(page)));

  /* ───── Vertical scroll sync ───── */
  const scrollToPage = useCallback((i: number, smooth = true) => {
    const el = pageRefs.current[i];
    const stage = stageRef.current;
    if (el && stage) stage.scrollTo({ top: el.offsetTop - 8, behavior: smooth ? 'smooth' : 'auto' });
  }, []);

  useEffect(() => {
    if (mode !== 'vertical' || pendingScroll.current === null || !pages.length) return;
    const target = pendingScroll.current;
    pendingScroll.current = null;
    requestAnimationFrame(() => scrollToPage(target, false));
  }, [mode, pages, scrollToPage]);

  // switching into vertical mode keeps your place
  useEffect(() => {
    if (mode === 'vertical' && pages.length) requestAnimationFrame(() => scrollToPage(page, false));
    else stageRef.current?.scrollTo({ top: 0, left: 0 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode]);

  const rafRef = useRef(0);
  const onStageScroll = () => {
    if (mode !== 'vertical') return;
    cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      const stage = stageRef.current;
      if (!stage || !pages.length) return;
      if (stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 6) {
        setPage(pages.length - 1);
        return;
      }
      const probe = stage.scrollTop + stage.clientHeight * 0.35;
      let current = 0;
      for (let i = 0; i < pageRefs.current.length; i++) {
        const el = pageRefs.current[i];
        if (el && el.offsetTop <= probe) current = i;
        else if (el) break;
      }
      setPage(current);
    });
  };

  /* ───── Navigation ───── */
  const goChapter = useCallback(
    (delta: number, atEnd = false) => {
      const next = chapterIdx + delta;
      if (next < 0 || next >= items.length) {
        toast(delta > 0 ? 'Has llegado al último capítulo disponible 🦀' : 'Este es el primer capítulo', 'info');
        return;
      }
      if (snapRef.current) {
        persist(snapRef.current);
        snapRef.current = null;
      }
      startRef.current = atEnd ? Number.MAX_SAFE_INTEGER : 0;
      setChapterIdx(next);
    },
    [chapterIdx, items.length, persist, toast],
  );

  const goTo = useCallback(
    (i: number) => {
      if (!pages.length) return;
      const clamped = Math.max(0, Math.min(pages.length - 1, i));
      setPage(clamped);
      if (mode === 'vertical') scrollToPage(clamped);
    },
    [pages.length, mode, scrollToPage],
  );

  const next = useCallback(() => {
    if (!pages.length) return;
    if (mode === 'double') {
      if (spreadIdx < spreads.length - 1) setPage(spreads[spreadIdx + 1][0]);
      else goChapter(1);
    } else if (page < pages.length - 1) goTo(page + 1);
    else goChapter(1);
  }, [pages.length, mode, spreadIdx, spreads, page, goTo, goChapter]);

  const prev = useCallback(() => {
    if (!pages.length) return;
    if (mode === 'double') {
      if (spreadIdx > 0) setPage(spreads[spreadIdx - 1][0]);
      else goChapter(-1, true);
    } else if (page > 0) goTo(page - 1);
    else goChapter(-1, true);
  }, [pages.length, mode, spreadIdx, spreads, page, goTo, goChapter]);

  const toggleFullscreen = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void rootRef.current?.requestFullscreen?.();
  }, []);

  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  const close = useCallback(() => {
    if (document.fullscreenElement) void document.exitFullscreen();
    closePlayback();
  }, [closePlayback]);

  /* ───── Keyboard ───── */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
      const stage = stageRef.current;
      const rtlPaged = mode !== 'vertical' && dir === 'rtl';
      switch (e.key) {
        case 'ArrowRight':
          e.preventDefault();
          if (rtlPaged) prev();
          else next();
          break;
        case 'ArrowLeft':
          e.preventDefault();
          if (rtlPaged) next();
          else prev();
          break;
        case ' ':
        case 'PageDown':
          e.preventDefault();
          if (mode === 'vertical' && stage) {
            if (e.shiftKey) stage.scrollBy({ top: -stage.clientHeight * 0.85, behavior: 'smooth' });
            else if (stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 6) goChapter(1);
            else stage.scrollBy({ top: stage.clientHeight * 0.85, behavior: 'smooth' });
          } else if (e.shiftKey) prev();
          else next();
          break;
        case 'PageUp':
          e.preventDefault();
          if (mode === 'vertical' && stage) stage.scrollBy({ top: -stage.clientHeight * 0.85, behavior: 'smooth' });
          else prev();
          break;
        case 'ArrowDown':
          if (mode === 'vertical' && stage) {
            e.preventDefault();
            stage.scrollBy({ top: 140 });
          }
          break;
        case 'ArrowUp':
          if (mode === 'vertical' && stage) {
            e.preventDefault();
            stage.scrollBy({ top: -140 });
          }
          break;
        case 'Home':
          e.preventDefault();
          goTo(0);
          break;
        case 'End':
          e.preventDefault();
          goTo(pages.length - 1);
          break;
        case 'h':
        case 'H':
          setHud((h) => !h);
          break;
        case 'f':
        case 'F':
          toggleFullscreen();
          break;
        case '[':
          goChapter(-1);
          break;
        case ']':
          goChapter(1);
          break;
        case '+':
        case '=':
          setZoom(zoom + 10);
          break;
        case '-':
          setZoom(zoom - 10);
          break;
        case 'Escape':
          if (document.fullscreenElement) void document.exitFullscreen();
          else close();
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, dir, next, prev, goTo, goChapter, toggleFullscreen, close, pages.length, zoom]);

  /* ───── Click zones (paged) / tap toggles HUD ───── */
  const onStageClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button, input, select, a')) return;
    if (mode === 'vertical') {
      // Mobile: Mihon-style webtoon zones — top / bottom quarter scroll, center toggles the HUD.
      if (isMobile) {
        const r = e.currentTarget.getBoundingClientRect();
        const y = (e.clientY - r.top) / r.height;
        if (y < 0.25) {
          e.currentTarget.scrollBy({ top: -r.height * 0.8, behavior: 'smooth' });
          return;
        }
        if (y > 0.75) {
          e.currentTarget.scrollBy({ top: r.height * 0.8, behavior: 'smooth' });
          return;
        }
      }
      setHud((h) => !h);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    if (x < 0.3) (dir === 'rtl' ? next : prev)();
    else if (x > 0.7) (dir === 'rtl' ? prev : next)();
    else setHud((h) => !h);
  };

  const total = pages.length;
  const displayPage = mode === 'double' && spreads[spreadIdx] ? spreads[spreadIdx][spreads[spreadIdx].length - 1] : page;
  const fill = total > 1 ? (displayPage / (total - 1)) * 100 : 100;
  const hasPrevChapter = chapterIdx > 0;
  const hasNextChapter = chapterIdx < items.length - 1;

  const hudControls = (
    <>
    <Segmented<ReaderMode>
      tone="onMedia"
      size="sm"
      value={mode}
      onChange={setMode}
      options={[
        { value: 'vertical', label: 'Cascada', icon: Rows3, title: 'Webtoon / scroll continuo' },
        { value: 'single', label: 'Página única', icon: Square },
        { value: 'double', label: 'Doble página', icon: Columns2 },
      ]}
    />

    <button
      onClick={() => setDir(dir === 'rtl' ? 'ltr' : 'rtl')}
      disabled={mode === 'vertical'}
      title={mode === 'vertical' ? 'La dirección aplica a los modos paginados' : 'Cambiar dirección de lectura'}
      className="flex h-8 items-center gap-1.5 rounded-lg border border-white/10 bg-black/40 px-2.5 font-mono text-[11px] font-semibold text-bone/90 backdrop-blur-md transition-colors hover:border-crab/50 hover:text-glow disabled:opacity-35"
    >
      <ArrowLeftRight size={13} />
      {dir === 'rtl' ? 'RTL 右→左' : 'LTR 左→右'}
    </button>

    {(() => {
      const meta = FIT_META[fit];
      const FitIcon = meta.icon;
      return (
        <button
          onClick={() => setPrefs({ readerFit: meta.next })}
          title={`Ajuste de imagen: ${meta.label} (clic para cambiar)`}
          className="flex h-8 items-center gap-1.5 rounded-lg border border-white/10 bg-black/60 px-2.5 text-[11.5px] font-semibold text-bone/90 transition-colors hover:border-crab/50 hover:text-glow"
        >
          <FitIcon size={13} />
          {meta.label}
        </button>
      );
    })()}

    <div className="flex h-8 items-center gap-0.5 rounded-lg border border-white/10 bg-black/40 px-1 backdrop-blur-md">
      <IconButton icon={Minus} label="Alejar (-)" tone="onMedia" size={14} className={isMobile ? 'size-8' : 'size-6.5'} onClick={() => setZoom(zoom - 10)} disabled={zoom <= ZOOM_MIN} />
      <button
        onClick={() => setZoom(100)}
        title="Restablecer zoom"
        className="w-12 text-center font-mono text-[11.5px] text-bone/90 hover:text-glow"
      >
        {zoom}%
      </button>
      <IconButton icon={Plus} label="Acercar (+)" tone="onMedia" size={14} className={isMobile ? 'size-8' : 'size-6.5'} onClick={() => setZoom(zoom + 10)} disabled={zoom >= ZOOM_MAX} />
    </div>
    </>
  );

  return (
    <div
      ref={rootRef}
      onPointerUp={() => {
        const a = document.activeElement;
        if (a instanceof HTMLButtonElement) a.blur();
      }}
      className="fixed inset-0 z-50 flex animate-fade-in flex-col text-bone select-none"
      style={{ background: readerBg }}
    >
      {/* Stage */}
      <div
        ref={stageRef}
        onScroll={onStageScroll}
        onClick={onStageClick}
        className={cn('k-scroll relative flex-1 overflow-auto', mode !== 'vertical' && 'flex')}
        style={{ cursor: hud ? 'default' : 'none' }}
      >
        {loading ? (
          <div className="m-auto flex flex-col items-center gap-4 py-40">
            <div className="relative">
              <div className="absolute inset-0 animate-pulse rounded-full bg-crab/30 blur-2xl" />
              <CrabMark className="relative size-16 animate-bounce" />
            </div>
            <span className={cn('text-sm', paperBg ? 'text-[#5b4f47]' : 'text-muted')}>Cargando {chapter?.name ?? 'capítulo'}…</span>
          </div>
        ) : error ? (
          <div className="m-auto flex max-w-md flex-col items-center gap-4 py-32 text-center">
            <CrabMark className="size-14 opacity-70 grayscale" />
            <p className="font-display text-lg font-semibold">No se pudieron cargar las páginas</p>
            <p className="font-mono text-xs text-muted">{error}</p>
            <Button icon={RotateCcw} onClick={() => setReloadKey((k) => k + 1)}>
              Reintentar
            </Button>
          </div>
        ) : total === 0 ? (
          <div className="m-auto py-32 text-center text-muted">Este capítulo no tiene páginas.</div>
        ) : mode === 'vertical' ? (
          <div
            className="relative mx-auto flex w-full flex-col items-center"
            style={{ maxWidth: fit === 'width' ? `${(zoom / 100) * 820}px` : undefined }}
          >
            {pages.map((p, i) => (
              <div
                key={`${p.index}-${i}`}
                ref={(el) => {
                  pageRefs.current[i] = el;
                }}
                className={cn('w-full', fit === 'original' && 'flex justify-center')}
              >
                <PageImage
                  src={srcOf(p)}
                  index={i}
                  eager={i < 3 || Math.abs(i - page) <= preloadCount}
                  className="mx-auto block"
                  style={fitStyle(fit, zoom, 'vertical')}
                />
              </div>
            ))}
            <ChapterEnd
              label={hasNextChapter ? `Siguiente: ${items[chapterIdx + 1].name}` : 'No hay más capítulos'}
              chapterName={chapter?.name ?? ''}
              onNext={hasNextChapter ? () => goChapter(1) : undefined}
            />
          </div>
        ) : mode === 'single' ? (
          <div className="m-auto flex items-center justify-center p-2">
            <PageImage
              key={page}
              src={srcOf(pages[page])}
              index={page}
              eager
              className="object-contain"
              style={fitStyle(fit, zoom, 'single')}
            />
          </div>
        ) : (
          <div className={cn('m-auto flex items-center justify-center gap-0 p-2', dir === 'rtl' && 'flex-row-reverse')}>
            {(spreads[spreadIdx] ?? []).map((i) => (
              <PageImage
                key={i}
                src={srcOf(pages[i])}
                index={i}
                eager
                className="object-contain"
                style={fitStyle(fit, zoom, 'double', spreads[spreadIdx]?.length ?? 1)}
              />
            ))}
          </div>
        )}
      </div>

      {/* Top HUD */}
      <div
        className={cn(
          'pointer-events-none absolute inset-x-0 top-0 transition-all duration-300',
          hud ? 'translate-y-0 opacity-100' : '-translate-y-4 opacity-0',
        )}
      >
        <div
          className={cn(
            'flex bg-gradient-to-b to-transparent',
            isMobile ? 'from-black/95 via-black/85' : 'from-black/90 via-black/65',
            isMobile
              ? 'flex-wrap items-center gap-x-1 gap-y-2 pt-[calc(env(safe-area-inset-top)+6px)] pr-[max(8px,env(safe-area-inset-right))] pb-6 pl-[max(4px,env(safe-area-inset-left))]'
              : 'items-center gap-3 px-4 pt-3 pb-8',
            hud ? 'pointer-events-auto' : 'pointer-events-none',
          )}
        >
          <IconButton icon={X} label="Cerrar lector (Esc)" tone="onMedia" onClick={close} className={isMobile ? 'size-11 rounded-full!' : undefined} size={isMobile ? 21 : 17} />
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="truncate font-display text-[15px] font-semibold">{media.title}</span>
            <select
              value={chapterIdx}
              onChange={(e) => {
                startRef.current = 0;
                setChapterIdx(Number(e.target.value));
              }}
              className={cn('truncate bg-transparent text-muted hover:text-bone focus:outline-none', isMobile ? 'max-w-full py-1 text-[13px]' : 'max-w-[380px] text-[12.5px]')}
            >
              {items.map((c, i) => (
                <option key={c.id || c.url} value={i} className="bg-panel text-bone">
                  {c.name}
                </option>
              ))}
            </select>
          </div>

          {!isMobile && hudControls}

          <IconButton
            icon={isFullscreen ? Minimize : Maximize}
            label="Pantalla completa (F)"
            tone="onMedia"
            onClick={toggleFullscreen}
            className={isMobile ? 'size-11 rounded-full!' : undefined}
          />
          {isMobile && (
            <div className="k-noscroll flex basis-full items-center gap-2 overflow-x-auto px-2 [&>*]:shrink-0 [&_button]:whitespace-nowrap">{hudControls}</div>
          )}
        </div>
      </div>

      {/* Bottom HUD */}
      <div
        className={cn(
          'pointer-events-none absolute inset-x-0 bottom-0 transition-all duration-300',
          hud ? 'translate-y-0 opacity-100' : 'translate-y-4 opacity-0',
        )}
      >
        <div
          className={cn(
            'flex flex-col gap-2 bg-gradient-to-t from-black/90 via-black/65 to-transparent',
            isMobile ? 'px-2 pt-10 pb-[calc(env(safe-area-inset-bottom)+10px)]' : 'px-5 pt-10 pb-4',
            hud ? 'pointer-events-auto' : 'pointer-events-none',
          )}
        >
          <div className={cn('flex items-center', isMobile ? 'gap-1' : 'gap-4', dir === 'rtl' && mode !== 'vertical' && 'flex-row-reverse')}>
            {isMobile ? (
              <IconButton
                icon={dir === 'rtl' && mode !== 'vertical' ? ChevronRight : ChevronLeft}
                label="Capítulo anterior"
                tone="onMedia"
                size={22}
                className="size-11 rounded-full! bg-black/40"
                disabled={!hasPrevChapter}
                onClick={() => goChapter(-1)}
              />
            ) : (
            <Button
              size="sm"
              variant="ghost"
              icon={dir === 'rtl' && mode !== 'vertical' ? ChevronRight : ChevronLeft}
              disabled={!hasPrevChapter}
              onClick={() => goChapter(-1)}
              className="text-bone/80"
            >
              Anterior
            </Button>
            )}
            <div className={cn('flex flex-1 items-center', isMobile ? 'gap-2 rounded-full bg-black/40 px-3 py-2.5' : 'gap-3')}>
              <span className={cn('text-right font-mono text-xs text-bone/80', isMobile ? 'w-7' : 'w-10')}>{total ? displayPage + 1 : 0}</span>
              <input
                type="range"
                min={0}
                max={Math.max(0, total - 1)}
                value={displayPage}
                dir={dir === 'rtl' && mode !== 'vertical' ? 'rtl' : 'ltr'}
                onChange={(e) => goTo(Number(e.target.value))}
                className="k-range flex-1"
                style={{ '--fill': `${fill}%` } as CSSProperties}
                aria-label="Página"
              />
              <span className={cn('font-mono text-xs text-muted', isMobile ? 'w-7' : 'w-10')}>{total}</span>
            </div>
            {isMobile ? (
              <IconButton
                icon={dir === 'rtl' && mode !== 'vertical' ? ChevronLeft : ChevronRight}
                label="Capítulo siguiente"
                tone="onMedia"
                size={22}
                className="size-11 rounded-full! bg-black/40"
                disabled={!hasNextChapter}
                onClick={() => goChapter(1)}
              />
            ) : (
            <Button
              size="sm"
              variant="ghost"
              iconRight={dir === 'rtl' && mode !== 'vertical' ? ChevronLeft : ChevronRight}
              disabled={!hasNextChapter}
              onClick={() => goChapter(1)}
              className="text-bone/80"
            >
              Siguiente
            </Button>
            )}
          </div>
          <div className={cn('flex items-center text-[11px] text-faint', isMobile ? 'justify-center' : 'justify-between')}>
            <span className="flex items-center gap-1.5">
              <BookOpenText size={12} />
              Cap. {chapter ? formatNumber(chapter.number) : '?'} · {chapterIdx + 1} de {items.length}
            </span>
            <span className={cn('flex items-center gap-2', isMobile && 'hidden')}>
              <Kbd>←</Kbd>
              <Kbd>→</Kbd> páginas · <Kbd>H</Kbd> HUD · <Kbd>F</Kbd> pantalla completa · <Kbd>Esc</Kbd> salir
            </span>
          </div>
        </div>
      </div>

      {/* RTL fill direction for slider */}
      <style>{`.k-range[dir='rtl']{background:linear-gradient(to left,var(--color-crab) var(--fill,0%),rgb(255 255 255/.14) var(--fill,0%));}`}</style>
    </div>
  );
}

function PageImage({
  src,
  index,
  eager,
  className,
  style,
}: {
  src: string;
  index: number;
  eager?: boolean;
  className?: string;
  style?: CSSProperties;
}) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<'loading' | 'ok' | 'error'>('loading');
  const url = attempt && /^https?:/.test(src) ? `${src}${src.includes('?') ? '&' : '?'}retry=${attempt}` : src;
  const [prevUrl, setPrevUrl] = useState(url);
  if (url !== prevUrl) {
    setPrevUrl(url);
    setState('loading');
  }

  if (state === 'error') {
    return (
      <div
        className="flex min-h-[50vh] w-full flex-col items-center justify-center gap-3 border-y border-white/5 bg-white/[0.02] text-center"
        style={style?.height ? { height: style.height, aspectRatio: '2 / 3' } : undefined}
      >
        <span className="font-mono text-xs text-muted">Página {index + 1} no se pudo cargar</span>
        <Button
          size="xs"
          icon={RotateCcw}
          onClick={(e) => {
            e.stopPropagation();
            setAttempt((a) => a + 1);
          }}
        >
          Reintentar
        </Button>
      </div>
    );
  }

  return (
    <div className="relative">
      {state === 'loading' && (
        <div
          className="absolute inset-0 flex min-h-[60vh] items-center justify-center"
          style={style?.height ? { height: style.height, aspectRatio: '2 / 3' } : undefined}
        >
          <Spinner size={22} />
        </div>
      )}
      <img
        src={url}
        alt={`Página ${index + 1}`}
        loading={eager ? 'eager' : 'lazy'}
        decoding="async"
        draggable={false}
        ref={(el) => {
          if (el?.complete && el.naturalWidth > 0 && state === 'loading') setState('ok');
        }}
        onLoad={() => setState('ok')}
        onError={() => setState('error')}
        className={cn(className, state === 'loading' && 'min-h-[60vh] opacity-0', 'transition-opacity duration-300')}
        style={style}
      />
    </div>
  );
}

function ChapterEnd({ chapterName, label, onNext }: { chapterName: string; label: string; onNext?: () => void }) {
  return (
    <div className="my-16 flex w-full max-w-md flex-col items-center gap-4 rounded-2xl border border-white/10 bg-white/[0.03] px-8 py-10 text-center">
      <CrabMark className="size-14" />
      <div className="flex flex-col gap-1">
        <span className="text-xs uppercase tracking-[0.16em] text-faint">Fin de</span>
        <span className="font-display text-lg font-semibold text-bone">{chapterName}</span>
      </div>
      <span className="text-sm text-muted">{label}</span>
      {onNext && (
        <Button variant="primary" iconRight={ChevronRight} onClick={onNext}>
          Siguiente capítulo
        </Button>
      )}
    </div>
  );
}
