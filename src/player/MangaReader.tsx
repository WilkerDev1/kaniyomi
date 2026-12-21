import { Fragment, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode, type TouchEvent as ReactTouchEvent } from 'react';
import {
  Bookmark,
  BookmarkCheck,
  ChevronRight,
  DownloadCloud,
  Glasses,
  Maximize,
  Minimize,
  Minus,
  Plus,
  RotateCcw,
  Settings2,
  SkipBack,
  SkipForward,
} from 'lucide-react';
import type { MangaPageImage } from '@shared/types';
import { useApp, useImmersive, type PlaybackSession } from '@/context/AppContext';
import { api, errorMessage, sourceContext } from '@/lib/api';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { toggleChapterBookmark, useBookmarks } from '@/lib/bookmarks';
import { isTypingTarget, useStoredState } from '@/lib/hooks';
import { loadPageImage, pagesAhead, PageQueue, ReadingPace } from '@/lib/pageQueue';
import { cn } from '@/lib/cn';
import { LEAVE_BUTTON, usePlayerFocus } from './playerFocus';
import { hostOf, log } from '@/lib/diagnostics';
import { formatNumber } from '@/lib/format';
import { useSystemBars } from '@/lib/systemBars';
import {
  READER_BACKGROUNDS,
  READER_BUFFERS,
  resolveReaderBackground,
  usePreferences,
  type Preferences,
  type ReaderDirectionPref,
  type ReaderModePref,
  type ReaderScale,
  type TapZones,
} from '@/lib/preferences';
import { isOfflineFileUrl } from '@/lib/proxy';
import { CrabMark, Spinner } from '@/components/ui';
import { IconArrowBack, IconCheck, M3BottomSheet, M3Button, M3IconButton, M3ListItem, M3SectionHeader } from '@/components/m3';
import { M3Chip } from '@/views/ExtensionsView';

interface Snapshot {
  page: number;
  total: number;
  chapterIdx: number;
  completed: boolean;
}

/** A loaded chapter. Several in a row make up a continuous strip. */
interface Segment {
  chapterIdx: number;
  pages: MangaPageImage[];
  loadedAt: number;
}

interface PageSize {
  width: number;
  height: number;
}

const NO_PAGES: MangaPageImage[] = [];
/** The next chapter is asked for when this many pages, or fewer, are left. */
const NEXT_CHAPTER_PAGES = 5;
/** Some sources sign their image links for a quarter of an hour. */
const PAGES_TTL_MS = 10 * 60_000;

const ZOOM_MIN = 60;
const ZOOM_MAX = 150;
/** Height / width from which a page is a strip: fitting it whole would make it unreadable. */
const STRIP_RATIO = 2.4;
const SWIPE_DISTANCE = 56;

const isStrip = (size: PageSize | undefined) => Boolean(size && size.height > size.width * STRIP_RATIO);
/** Data saver of the system or browser. */
const savesData = () => Boolean((navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData);

/** Inline style for a page image according to «Método de ampliación». */
function fitStyle(scale: ReaderScale, zoom: number, mode: ReaderModePref, strip: boolean, spreadCount = 1): CSSProperties {
  const z = zoom / 100;
  if (scale === 'original') return { width: 'auto', height: 'auto', maxWidth: 'none', zoom: z };
  if (mode === 'vertical') {
    if (scale === 'fit-height') return { height: `calc(${z} * 100dvh)`, width: 'auto', maxWidth: '100%' };
    return { width: '100%', height: 'auto' };
  }
  const vw = spreadCount === 1 ? 100 : 50;
  if (scale === 'fit-width' || (scale === 'smart' && strip)) return { width: `calc(${z} * ${vw}vw)`, height: 'auto', maxWidth: 'none' };
  return { height: `calc(${z} * 100dvh)`, maxWidth: zoom <= 100 || scale === 'smart' ? `calc(${Math.max(z, 1)} * ${vw}vw)` : 'none', width: 'auto' };
}

/* ───────────── Tap zones (same regions as Mihon / Aniyomi) ───────────── */

type TapAction = 'prev' | 'next' | 'left' | 'right' | 'menu';

/** `x` and `y` are 0–1 inside the stage. `left` / `right` depend on the reading direction. */
function tapAction(zones: TapZones, x: number, y: number, vertical: boolean): TapAction {
  const col = x < 1 / 3 ? 0 : x > 2 / 3 ? 2 : 1;
  const row = y < 1 / 3 ? 0 : y > 2 / 3 ? 2 : 1;
  const shape = zones === 'default' ? (vertical ? 'l-shaped' : 'sides') : zones;
  switch (shape) {
    case 'sides':
      return col === 0 ? 'left' : col === 2 ? 'right' : 'menu';
    case 'l-shaped':
      if (row === 0 || (row === 1 && col === 0)) return 'prev';
      return row === 2 || col === 2 ? 'next' : 'menu';
    case 'kindle':
      if (row === 0) return 'menu';
      return col === 0 ? 'prev' : 'next';
    case 'edge':
      if (col !== 1) return 'next';
      return row === 2 ? 'prev' : 'menu';
    default:
      return 'menu';
  }
}

export default function MangaReader({ session }: { session: PlaybackSession }) {
  const { closePlayback, imageUrl, toast, isMobile } = useApp();
  const { media, items } = session;
  const servedBy = session.servedBy ?? media.sourceId;
  const [prefs, setPrefs] = usePreferences();
  const scale = prefs.readerScale;
  const background = resolveReaderBackground(prefs.readerBackground);
  const onLight = isLightColor(background);

  /** The chapter on screen. On a continuous strip it changes while scrolling. */
  const [chapterIdx, setChapterIdx] = useState(session.index);
  const chapter = items[chapterIdx];
  /** What was asked for explicitly: a new object loads it and discards the rest. */
  const [opened, setOpened] = useState({ chapterIdx: session.index, start: session.startPosition ?? 0 });
  const [segments, setSegments] = useState<Segment[]>([]);
  const pages = segments.find((s) => s.chapterIdx === chapterIdx)?.pages ?? NO_PAGES;
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  /** Why the chapter after the last one loaded could not be added. */
  const [nextError, setNextError] = useState<string | null>(null);
  const [page, setPage] = useState(0);
  const [hud, setHud] = useState(() => !prefs.readerHideHudOnOpen);
  // The controls are dark over any page background.
  useSystemBars(hud || !onLight);
  const [sheet, setSheet] = useState<'settings' | 'chapters' | null>(null);
  const bookmarks = useBookmarks()[media.id];
  const bookmarked = Boolean(chapter && bookmarks?.includes(chapter.url));
  // Going fullscreen by itself is a phone gesture (hides the system bars); on desktop it is F or the button.
  const { isFullscreen, toggleFullscreen, exitFullscreen } = useImmersive({
    keepAwake: prefs.keepScreenOn,
    fullscreenOnOpen: isMobile && prefs.fullscreenReader,
  });

  // Each title remembers its own mode and direction once changed here.
  const [mode, setMode] = useStoredState<ReaderModePref>(`reader.mode.${media.id}`, prefs.readerMode);
  const [dir, setDir] = useStoredState<ReaderDirectionPref>(`reader.dir.${media.id}`, prefs.readerDirection);
  const [zoom, setZoomState] = useStoredState<number>('reader.zoom', 100);
  const setZoom = (z: number) => setZoomState(Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.round(z / 5) * 5)));

  /** Long strip where each chapter follows the previous one. */
  const continuous = mode === 'vertical' && prefs.readerContinuous;

  const stageRef = useRef<HTMLDivElement>(null);
  const pageRefs = useRef(new Map<string, HTMLDivElement>());
  const pendingScroll = useRef<number | null>(null);
  /** Of every page seen, so that the strip keeps its height when images are unloaded and loaded again. */
  const sizes = useRef(new Map<string, PageSize>());
  const snapRef = useRef<Snapshot | null>(null);

  const srcOf = useCallback((p: MangaPageImage) => imageUrl(p.imageUrl, p.headers, servedBy), [imageUrl, servedBy]);

  const toggleBookmark = () => {
    if (chapter && !toggleChapterBookmark(media.id, chapter.url)) toast('No se pudo guardar el marcador', 'error');
  };

  /* ───── Load chapters (`api()` answers with the downloaded copy when there is one) ───── */
  const requests = useRef(new Map<number, { at: number; pages: Promise<MangaPageImage[]> }>());
  const fetchPages = useCallback(
    (idx: number) => {
      const known = requests.current.get(idx);
      if (known && Date.now() - known.at < PAGES_TTL_MS) return known.pages;
      const request = {
        at: Date.now(),
        pages: api()
          .getMangaPages(servedBy, items[idx].url)
          .then((list) => [...list].sort((a, b) => a.index - b.index)),
      };
      requests.current.set(idx, request);
      request.pages.catch(() => requests.current.get(idx) === request && requests.current.delete(idx));
      return request.pages;
    },
    [items, servedBy],
  );

  const open = useCallback((idx: number, start: number) => {
    setChapterIdx(idx);
    setSegments([]);
    setLoading(true);
    setOpened({ chapterIdx: idx, start });
  }, []);

  useEffect(() => {
    if (!items[opened.chapterIdx]) return;
    let alive = true;
    setLoading(true);
    setError(null);
    setNextError(null);
    fetchPages(opened.chapterIdx)
      .then((list) => {
        if (!alive) return;
        const start = Math.max(0, Math.min(opened.start, list.length - 1));
        setSegments([{ chapterIdx: opened.chapterIdx, pages: list, loadedAt: Date.now() }]);
        setPage(start);
        pendingScroll.current = start;
      })
      .catch((err) => alive && setError(errorMessage(err)))
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
  }, [opened, items, fetchPages]);

  /* ───── Double-page spreads (cover alone, then pairs) ───── */
  const spreads = useMemo(() => {
    const out: number[][] = [];
    if (!pages.length) return out;
    out.push([0]);
    for (let i = 1; i < pages.length; i += 2) out.push(i + 1 < pages.length ? [i, i + 1] : [i]);
    return out;
  }, [pages.length]);
  const spreadIdx = Math.max(0, spreads.findIndex((s) => s.includes(page)));
  /** Last page on screen: the second one of a spread counts as read. */
  const lastVisible = mode === 'double' ? (spreads[spreadIdx]?.at(-1) ?? page) : page;

  /* ───── Next chapter, ready before this one ends ───── */
  const lastLoaded = segments.at(-1)?.chapterIdx ?? -1;
  const wantsNext =
    pages.length > 0 &&
    chapterIdx === lastLoaded &&
    lastLoaded + 1 < items.length &&
    nextError === null &&
    (continuous || mode !== 'vertical') &&
    lastVisible >= pages.length - 1 - NEXT_CHAPTER_PAGES;
  useEffect(() => {
    if (!wantsNext) return;
    const idx = lastLoaded + 1;
    let alive = true;
    fetchPages(idx)
      .then((list) => {
        if (!alive) return;
        if (!list.length) throw new Error('Este capítulo no tiene páginas.');
        setSegments((prev) => (prev.at(-1)?.chapterIdx === idx - 1 ? [...prev, { chapterIdx: idx, pages: list, loadedAt: Date.now() }] : prev));
      })
      .catch((err) => alive && setNextError(errorMessage(err)));
    return () => {
      alive = false;
    };
  }, [wantsNext, lastLoaded, fetchPages]);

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
          completed: s.completed,
        })
        .catch(() => undefined);
    },
    [items, media],
  );

  useEffect(() => {
    if (!pages.length) return;
    snapRef.current = { page, total: pages.length, chapterIdx, completed: lastVisible >= pages.length - 1 };
    const t = window.setTimeout(() => {
      if (snapRef.current) persist(snapRef.current);
      snapRef.current = null;
    }, 800);
    return () => window.clearTimeout(t);
  }, [page, pages, chapterIdx, lastVisible, persist]);

  useEffect(
    () => () => {
      if (snapRef.current) persist(snapRef.current);
      snapRef.current = null;
    },
    [chapterIdx, persist],
  );

  /* ───── Page cache: the next pages at once, the rest of the chapter as it is read ───── */
  const preloadCount = prefs.readerPreload;
  /** Pages showing an error, and how many times the queue has got each one after that. */
  const failing = useRef(new Set<string>());
  const [recoveries, setRecoveries] = useState<Record<string, number>>({});
  const [queue] = useState(
    () =>
      new PageQueue<HTMLImageElement>(loadPageImage, (src, img) => {
        sizes.current.set(src, { width: img.naturalWidth, height: img.naturalHeight });
        if (failing.current.delete(src)) setRecoveries((prev) => ({ ...prev, [src]: (prev[src] ?? 0) + 1 }));
      }),
  );
  const [pace] = useState(() => new ReadingPace());
  const pageFailed = (src: string, idx: number, index: number, url: string) => {
    failing.current.add(src);
    // The status of the answer is in the entry of the proxy (`proxy.refused`) for the same host.
    log.error('reader', 'reader.page_failed', 'Una página no se pudo mostrar', {
      ...sourceContext(servedBy),
      'media.id': media.id,
      'media.title': media.title,
      'item.name': items[idx]?.name,
      'item.url': items[idx]?.url,
      'url.full': url,
      'url.host': hostOf(url),
      step: `página ${index + 1}`,
    });
  };
  const pageLoaded = (src: string, size: PageSize) => {
    sizes.current.set(src, size);
    failing.current.delete(src);
  };
  useEffect(() => {
    const rest = pages.slice(page).map(srcOf);
    const following = segments.filter((s) => s.chapterIdx > chapterIdx).flatMap((s) => s.pages.slice(0, preloadCount).map(srcOf));
    const visible = lastVisible - page + 1;
    const near = [...rest, ...following].slice(0, visible + preloadCount);
    const onDisk = pages.length > 0 && isOfflineFileUrl(pages[0].imageUrl);
    const ahead = onDisk ? 0 : pagesAhead(savesData() ? 'near' : prefs.readerBuffer, pages.length, preloadCount);
    const limit = pages.length > 0 ? pace.moveTo(chapterIdx, page, lastVisible + preloadCount, performance.now()) : 0;
    const later = rest.slice(near.length, Math.max(0, Math.min(visible + ahead, limit - page + 1)));
    queue.update({ near, later, behind: pages.slice(Math.max(0, page - 2), page).map(srcOf) });
  }, [queue, pace, segments, pages, chapterIdx, page, lastVisible, srcOf, preloadCount, prefs.readerBuffer]);
  useEffect(() => () => queue.stop(), [queue]);

  /* ───── Vertical scroll sync ───── */
  const scrollToPage = useCallback((idx: number, i: number, smooth = true) => {
    const el = pageRefs.current.get(`${idx}:${i}`);
    const stage = stageRef.current;
    if (el && stage) stage.scrollTo({ top: el.offsetTop - 8, behavior: smooth ? 'smooth' : 'auto' });
  }, []);

  useEffect(() => {
    if (pendingScroll.current === null || !pages.length) return;
    const target = pendingScroll.current;
    pendingScroll.current = null;
    if (mode === 'vertical') requestAnimationFrame(() => scrollToPage(chapterIdx, target, false));
  }, [mode, pages, chapterIdx, scrollToPage]);

  // Another layout of the strip keeps your place.
  useEffect(() => {
    if (mode === 'vertical' && pages.length) requestAnimationFrame(() => scrollToPage(chapterIdx, page, false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, continuous]);

  // A page that was already loaded would otherwise start where the previous one was left.
  useEffect(() => {
    if (mode !== 'vertical') stageRef.current?.scrollTo({ top: 0, left: 0 });
  }, [mode, chapterIdx, page]);

  const rafRef = useRef(0);
  useEffect(() => () => cancelAnimationFrame(rafRef.current), []);
  const shown = continuous ? segments : segments.filter((s) => s.chapterIdx === chapterIdx);

  const onStageScroll = () => {
    if (mode !== 'vertical') return;
    cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      const stage = stageRef.current;
      const last = shown.at(-1);
      if (!stage || !last?.pages.length) return;
      let at = { idx: shown[0].chapterIdx, page: 0 };
      if (stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 6) {
        at = { idx: last.chapterIdx, page: last.pages.length - 1 };
      } else {
        const probe = stage.scrollTop + stage.clientHeight * 0.35;
        search: for (const s of shown) {
          for (let i = 0; i < s.pages.length; i++) {
            const el = pageRefs.current.get(`${s.chapterIdx}:${i}`);
            if (el && el.offsetTop > probe) break search;
            if (el) at = { idx: s.chapterIdx, page: i };
          }
        }
      }
      if (at.idx > chapterIdx) {
        // A fast scroll can skip the last page, but whatever was left behind has been read.
        for (const s of shown) {
          if (s.chapterIdx >= chapterIdx && s.chapterIdx < at.idx) persist({ page: s.pages.length - 1, total: s.pages.length, chapterIdx: s.chapterIdx, completed: true });
        }
        snapRef.current = null;
      }
      setChapterIdx(at.idx);
      setPage(at.page);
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
      const ready = segments.find((s) => s.chapterIdx === next);
      if (ready?.pages.length && (continuous || Date.now() - ready.loadedAt < PAGES_TTL_MS)) {
        const start = atEnd ? ready.pages.length - 1 : 0;
        pendingScroll.current = start;
        setChapterIdx(next);
        setPage(start);
      } else {
        open(next, atEnd ? Number.MAX_SAFE_INTEGER : 0);
      }
    },
    [chapterIdx, items.length, segments, continuous, open, persist, toast],
  );

  const goTo = useCallback(
    (i: number) => {
      if (!pages.length) return;
      const clamped = Math.max(0, Math.min(pages.length - 1, i));
      setPage(clamped);
      if (mode === 'vertical') scrollToPage(chapterIdx, clamped);
    },
    [pages.length, mode, chapterIdx, scrollToPage],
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

  /** One screenful in a strip, one page otherwise. Past either end it changes chapter. */
  const step = useCallback(
    (forward: boolean) => {
      const stage = stageRef.current;
      if (mode !== 'vertical' || !stage) {
        (forward ? next : prev)();
        return;
      }
      if (forward && stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 6) goChapter(1);
      else if (!forward && stage.scrollTop <= 0) goChapter(-1, true);
      else stage.scrollBy({ top: (forward ? 0.8 : -0.8) * stage.clientHeight, behavior: 'smooth' });
    },
    [mode, next, prev, goChapter],
  );

  const close = useCallback(() => {
    exitFullscreen();
    closePlayback();
  }, [closePlayback, exitFullscreen]);
  useBackHandler(true, BACK_PRIORITY.PLAYER, () => {
    close();
    return true;
  });

  const rootRef = useRef<HTMLDivElement>(null);
  const focusProps = usePlayerFocus(rootRef, sheet !== null);

  /* ───── Keyboard ───── */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (prefs.volumeKeysNav && !sheet && (e.key === 'AudioVolumeDown' || e.key === 'AudioVolumeUp')) {
        e.preventDefault();
        step(e.key === 'AudioVolumeDown');
        return;
      }
      // The page slider is an input too, but it must not swallow the reader's keys.
      const typing = isTypingTarget(e.target) && (e.target as HTMLInputElement).type !== 'range';
      if (sheet || typing || e.ctrlKey || e.metaKey || e.altKey) return;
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
          step(!e.shiftKey);
          break;
        case 'PageUp':
          e.preventDefault();
          step(false);
          break;
        case 'ArrowDown':
          // One page at a time, a long one or a zoomed one scrolls too.
          if (stage) {
            e.preventDefault();
            stage.scrollBy({ top: 140 });
          }
          break;
        case 'ArrowUp':
          if (stage) {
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
        case 'Tab':
          setHud(true);
          break;
        case 'Escape':
          if (document.fullscreenElement) exitFullscreen();
          else close();
          break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mode, dir, next, prev, step, goTo, goChapter, toggleFullscreen, exitFullscreen, close, pages.length, zoom, sheet, prefs.volumeKeysNav]);

  /* ───── Tap zones and swipes ───── */
  const rtl = mode !== 'vertical' && dir === 'rtl';

  const onStageClick = (e: ReactMouseEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button, input, a')) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    const y = (e.clientY - rect.top) / rect.height;
    // With a mouse the wheel moves a strip, so by default a click there only toggles the controls.
    const zones = prefs.tapZones === 'default' && mode === 'vertical' && !isMobile ? 'disabled' : prefs.tapZones;
    switch (tapAction(zones, x, y, mode === 'vertical')) {
      case 'left':
        return step(rtl);
      case 'right':
        return step(!rtl);
      case 'prev':
        return step(false);
      case 'next':
        return step(true);
      default:
        setHud((h) => !h);
    }
  };

  const touchStart = useRef<{ x: number; y: number; left: number } | null>(null);
  const onTouchStart = (e: ReactTouchEvent<HTMLDivElement>) => {
    const t = e.touches[0];
    touchStart.current = e.touches.length === 1 ? { x: t.clientX, y: t.clientY, left: e.currentTarget.scrollLeft } : null;
  };
  const onTouchEnd = (e: ReactTouchEvent<HTMLDivElement>) => {
    const from = touchStart.current;
    touchStart.current = null;
    if (!from || mode === 'vertical') return;
    const dx = e.changedTouches[0].clientX - from.x;
    const dy = e.changedTouches[0].clientY - from.y;
    // A zoomed page pans first; it only turns once it cannot move further.
    const panned = Math.abs(e.currentTarget.scrollLeft - from.left) > 4;
    if (panned || Math.abs(dx) < SWIPE_DISTANCE || Math.abs(dx) < Math.abs(dy) * 1.5) return;
    step(dx < 0 !== rtl);
  };

  const total = pages.length;
  const fill = total > 1 ? (lastVisible / (total - 1)) * 100 : 100;
  const hasPrevChapter = chapterIdx > 0;
  const hasNextChapter = chapterIdx < items.length - 1;
  /** Last chapter of what can be scrolled now. */
  const stripEnd = shown.at(-1)?.chapterIdx ?? chapterIdx;
  const hasNextAfterStrip = stripEnd < items.length - 1;
  const offline = pages.length > 0 && isOfflineFileUrl(pages[0].imageUrl);
  const chapterLabel = !chapter ? '' : chapter.number >= 0 ? `Cap. ${formatNumber(chapter.number)}` : chapter.name;

  const chapterButton = (delta: -1 | 1) => (
    <M3IconButton
      // Right to left, the next chapter sits on the left like the next page.
      icon={(delta > 0) !== rtl ? SkipForward : SkipBack}
      label={delta > 0 ? 'Capítulo siguiente' : 'Capítulo anterior'}
      disabled={delta > 0 ? !hasNextChapter : !hasPrevChapter}
      onClick={() => goChapter(delta)}
      className="k-media-bar m3-press size-14 rounded-full text-md-on-surface! before:inset-0! after:inset-0!"
    />
  );

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      {...focusProps}
      onPointerUp={() => {
        const a = document.activeElement;
        if (a instanceof HTMLButtonElement) a.blur();
      }}
      className="k-media fixed inset-0 z-50 flex animate-fade-in flex-col outline-none select-none"
      style={{ background }}
    >
      {/* Stage */}
      <div
        ref={stageRef}
        onScroll={onStageScroll}
        onClick={onStageClick}
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
        className={cn('k-noscroll relative flex-1 overflow-auto', mode !== 'vertical' && 'flex')}
        style={{ cursor: hud ? 'default' : 'none' }}
      >
        {loading ? (
          <div className={cn('m-auto flex flex-col items-center gap-4 py-40 text-body-medium', onLight && 'text-[#49454f]')}>
            <Spinner size={32} />
            Cargando {chapter?.name ?? 'capítulo'}…
          </div>
        ) : error ? (
          <div className={cn('m-auto flex max-w-md flex-col items-center gap-4 px-6 py-32 text-center', onLight && 'text-[#1d1b20]')}>
            <p className="text-title-large">No se pudieron cargar las páginas</p>
            <p className="text-body-medium break-words opacity-80">{error}</p>
            <M3Button icon={RotateCcw} onClick={() => open(opened.chapterIdx, opened.start)}>
              Reintentar
            </M3Button>
          </div>
        ) : total === 0 ? (
          <div className={cn('m-auto py-32 text-center text-body-large', onLight && 'text-[#1d1b20]')}>Este capítulo no tiene páginas.</div>
        ) : mode === 'vertical' ? (
          <div
            className="relative mx-auto flex w-full flex-col items-center"
            style={{ maxWidth: scale === 'fit-width' || scale === 'smart' ? `${(zoom / 100) * 820}px` : undefined }}
          >
            {shown.map((s) => (
              <Fragment key={s.chapterIdx}>
                {s.chapterIdx !== shown[0].chapterIdx && <ChapterBreak from={items[s.chapterIdx - 1].name} to={items[s.chapterIdx].name} onLight={onLight} />}
                {s.pages.map((p, i) => {
                  const src = srcOf(p);
                  const key = `${s.chapterIdx}:${i}`;
                  const size = sizes.current.get(src);
                  // Pages between this one and the one on screen, through the end of a chapter if need be.
                  const distance =
                    s.chapterIdx === chapterIdx ? Math.abs(i - page) : s.chapterIdx > chapterIdx ? pages.length - page + i : page + s.pages.length - i;
                  return (
                    <div
                      key={key}
                      ref={(el) => {
                        if (el) pageRefs.current.set(key, el);
                        return () => void pageRefs.current.delete(key);
                      }}
                      className={cn('w-full', scale === 'original' && 'flex justify-center')}
                    >
                      {Math.abs(s.chapterIdx - chapterIdx) > 1 ? (
                        // Chapters far from this one only keep their place: their images would fill the memory.
                        <div style={pageStyle(fitStyle(scale, zoom, 'vertical', isStrip(size)), size) ?? { height: '60vh' }} />
                      ) : (
                        <PageImage
                          src={src}
                          index={i}
                          size={size}
                          onSize={(loaded) => pageLoaded(src, loaded)}
                          onError={() => pageFailed(src, s.chapterIdx, i, s.pages[i].imageUrl)}
                          recoveries={recoveries[src] ?? 0}
                          eager={distance <= preloadCount}
                          className="mx-auto block"
                          styleFor={(strip) => fitStyle(scale, zoom, 'vertical', strip)}
                        />
                      )}
                    </div>
                  );
                })}
              </Fragment>
            ))}
            {continuous && lastLoaded + 1 < items.length && !nextError ? (
              <div className={cn('flex min-h-[50vh] flex-col items-center justify-center gap-4 py-16 text-body-medium', onLight && 'text-[#49454f]')}>
                <Spinner size={28} />
                Cargando {items[lastLoaded + 1].name}…
              </div>
            ) : (
              <ChapterEnd
                label={
                  !hasNextAfterStrip
                    ? 'No hay más capítulos'
                    : continuous && nextError
                      ? `No se pudo cargar ${items[stripEnd + 1].name}: ${nextError}`
                      : `Siguiente: ${items[stripEnd + 1].name}`
                }
                chapterName={items[stripEnd]?.name ?? ''}
                failed={continuous && nextError !== null}
                onNext={!hasNextAfterStrip ? undefined : continuous && nextError ? () => setNextError(null) : () => goChapter(1)}
              />
            )}
          </div>
        ) : (
          <div className={cn('m-auto flex items-center justify-center', rtl && 'flex-row-reverse')}>
            {(mode === 'single' ? [page] : (spreads[spreadIdx] ?? [])).map((i, _, spread) => {
              const src = srcOf(pages[i]);
              return (
                <PageImage
                  key={`${chapterIdx}:${i}`}
                  src={src}
                  index={i}
                  size={sizes.current.get(src)}
                  onSize={(loaded) => pageLoaded(src, loaded)}
                  onError={() => pageFailed(src, chapterIdx, i, pages[i].imageUrl)}
                  recoveries={recoveries[src] ?? 0}
                  eager
                  whole
                  className="object-contain"
                  styleFor={(strip) => fitStyle(scale, zoom, mode, strip, spread.length)}
                />
              );
            })}
          </div>
        )}
      </div>

      {/* Hidden controls leave the accessibility tree; a screen reader cannot tap the middle of the page. */}
      {!hud && (
        <button type="button" tabIndex={-1} onClick={() => setHud(true)} className="sr-only top-4 left-4">
          Mostrar controles
        </button>
      )}

      {prefs.showPageNumber && !hud && total > 0 && (
        <span className="pointer-events-none absolute inset-x-0 bottom-[calc(var(--safe-bottom)+6px)] text-center text-label-medium text-white tabular-nums [text-shadow:0_0_3px_#000,0_0_3px_#000,0_1px_2px_#000]">
          {lastVisible + 1} de {total}
        </span>
      )}

      {/* Top bar */}
      <header
        inert={!hud}
        className={cn(
          'k-media-bar absolute inset-x-0 top-0 pt-(--safe-top) pr-(--safe-right) pl-(--safe-left) transition-[translate,opacity] duration-300 ease-m3-standard',
          !hud && '-translate-y-full opacity-0',
        )}
      >
        <div className="flex h-16 items-center px-1">
          <M3IconButton icon={IconArrowBack} label="Cerrar lector (Esc)" {...LEAVE_BUTTON} onClick={close} className="text-md-on-surface!" />
          <button type="button" onClick={() => setSheet('chapters')} title="Elegir capítulo" className="flex min-w-0 flex-1 flex-col rounded-lg px-2 py-1 text-left">
            <span className="flex min-w-0 text-title-medium">
              <span className="truncate">{media.title}</span>
              {chapterLabel && <span className="shrink-0 whitespace-pre"> • {chapter.number >= 0 ? chapterLabel : `${chapterIdx + 1} de ${items.length}`}</span>}
            </span>
            <span className="flex min-w-0 items-center gap-1.5 text-body-small text-md-on-surface-variant">
              {prefs.incognitoMode && <Glasses size={14} aria-label="Modo incógnito: no se guarda el progreso" className="shrink-0 text-md-primary" />}
              {offline && <DownloadCloud size={14} aria-label="Leyendo la copia descargada" className="shrink-0 text-md-primary" />}
              <span className="truncate">{chapter?.name}</span>
            </span>
          </button>
          <M3IconButton
            icon={bookmarked ? BookmarkCheck : Bookmark}
            label={bookmarked ? 'Quitar marcador' : 'Marcar capítulo'}
            aria-pressed={bookmarked}
            active={bookmarked}
            onClick={toggleBookmark}
            className={bookmarked ? undefined : 'text-md-on-surface!'}
          />
          {!isMobile && (
            <M3IconButton icon={isFullscreen ? Minimize : Maximize} label="Pantalla completa (F)" onClick={toggleFullscreen} className="text-md-on-surface!" />
          )}
          <M3IconButton icon={Settings2} label="Ajustes del lector" onClick={() => setSheet('settings')} className="text-md-on-surface!" />
        </div>
      </header>

      {/* Floating bottom bar */}
      <div
        inert={!hud}
        className={cn(
          'pointer-events-none absolute inset-x-0 bottom-0 flex justify-center px-3 pb-[calc(var(--safe-bottom)+16px)] transition-[translate,opacity] duration-300 ease-m3-standard',
          !hud && 'translate-y-full opacity-0',
        )}
      >
        <div className={cn('flex w-full max-w-[720px] items-center gap-2', hud && 'pointer-events-auto', rtl && 'flex-row-reverse')}>
          {chapterButton(-1)}
          <div className={cn('k-media-bar flex h-14 min-w-0 flex-1 items-center gap-3 rounded-full px-5', rtl && 'flex-row-reverse')}>
            <span className="min-w-14 shrink-0 text-center text-label-large whitespace-nowrap tabular-nums">
              {total ? lastVisible + 1 : 0} de {total}
            </span>
            <input
              type="range"
              min={0}
              max={Math.max(0, total - 1)}
              value={lastVisible}
              disabled={total < 2}
              dir={rtl ? 'rtl' : 'ltr'}
              onChange={(e) => goTo(Number(e.target.value))}
              className="m3-slider flex-1"
              style={{ '--fill': `${fill}%` } as CSSProperties}
              aria-label="Página"
              aria-valuetext={`Página ${lastVisible + 1} de ${total}`}
            />
          </div>
          {chapterButton(1)}
        </div>
      </div>

      <M3BottomSheet open={sheet === 'chapters'} onClose={() => setSheet(null)} title="Capítulos">
        <ChapterList
          items={items}
          current={chapterIdx}
          onPick={(i) => {
            setSheet(null);
            if (i !== chapterIdx) goChapter(i - chapterIdx);
          }}
        />
      </M3BottomSheet>
      <M3BottomSheet open={sheet === 'settings'} onClose={() => setSheet(null)} title="Ajustes del lector">
        <ReaderSettings prefs={prefs} setPrefs={setPrefs} mode={mode} setMode={setMode} dir={dir} setDir={setDir} zoom={zoom} setZoom={setZoom} />
      </M3BottomSheet>
    </div>
  );
}

function isLightColor(hex: string): boolean {
  const n = Number.parseInt(hex.slice(1), 16);
  return ((n >> 16) & 255) * 0.299 + ((n >> 8) & 255) * 0.587 + (n & 255) * 0.114 > 150;
}

function ChapterList({ items, current, onPick }: { items: PlaybackSession['items']; current: number; onPick: (index: number) => void }) {
  const currentRef = useRef<HTMLLIElement>(null);
  useEffect(() => currentRef.current?.scrollIntoView({ block: 'center' }), []);
  return (
    <ul>
      {items.map((c, i) => (
        <li key={c.id || c.url} ref={i === current ? currentRef : undefined} className="[contain-intrinsic-size:auto_56px] [content-visibility:auto]">
          <M3ListItem
            title={c.name}
            subtitle={c.scanlator}
            selected={i === current}
            trailing={i === current ? <IconCheck size={20} className="text-md-primary" /> : undefined}
            onClick={() => onPick(i)}
          />
        </li>
      ))}
    </ul>
  );
}

const MODE_OPTIONS: Array<{ value: ReaderModePref; label: string }> = [
  { value: 'single', label: 'Página única' },
  { value: 'vertical', label: 'Tira larga' },
  { value: 'double', label: 'Doble página' },
];
const DIR_OPTIONS: Array<{ value: ReaderDirectionPref; label: string }> = [
  { value: 'rtl', label: 'Derecha a izquierda' },
  { value: 'ltr', label: 'Izquierda a derecha' },
];
const SCALE_OPTIONS: Array<{ value: ReaderScale; label: string }> = [
  { value: 'fit-width', label: 'Anchura' },
  { value: 'fit-height', label: 'Altura' },
  { value: 'original', label: 'Original' },
  { value: 'smart', label: 'Inteligente' },
];
const TAP_OPTIONS: Array<{ value: TapZones; label: string }> = [
  { value: 'default', label: 'Predeterminado' },
  { value: 'l-shaped', label: 'En forma de L' },
  { value: 'kindle', label: 'Estilo Kindle' },
  { value: 'edge', label: 'Borde' },
  { value: 'disabled', label: 'Desactivado' },
];

function ChipRow<T extends string>({ title, options, value, onPick }: { title: string; options: ReadonlyArray<{ value: T; label: string }>; value: T; onPick: (v: T) => void }): ReactNode {
  return (
    <div role="group" aria-label={title}>
      <p className="px-6 pt-3 pb-2 text-body-medium text-md-on-surface-variant">{title}</p>
      <div className="flex flex-wrap gap-2 px-6 pb-1">
        {options.map((o) => (
          <M3Chip key={o.value} selected={o.value === value} onClick={() => onPick(o.value)}>
            {o.label}
          </M3Chip>
        ))}
      </div>
    </div>
  );
}

/** Applies live: the page behind the sheet changes with every tap. */
function ReaderSettings({
  prefs,
  setPrefs,
  mode,
  setMode,
  dir,
  setDir,
  zoom,
  setZoom,
}: {
  prefs: Preferences;
  setPrefs: (patch: Partial<Preferences>) => void;
  mode: ReaderModePref;
  setMode: (m: ReaderModePref) => void;
  dir: ReaderDirectionPref;
  setDir: (d: ReaderDirectionPref) => void;
  zoom: number;
  setZoom: (z: number) => void;
}) {
  return (
    <>
      <M3SectionHeader>Para esta serie</M3SectionHeader>
      <ChipRow title="Modo de lectura" options={MODE_OPTIONS} value={mode} onPick={setMode} />
      {mode !== 'vertical' && <ChipRow title="Sentido de lectura" options={DIR_OPTIONS} value={dir} onPick={setDir} />}

      <M3SectionHeader>General</M3SectionHeader>
      {mode === 'vertical' && (
        <div className="px-2">
          <M3ListItem
            title="Capítulos continuos"
            subtitle="Al terminar un capítulo sigue el siguiente, sin parar"
            checked={prefs.readerContinuous}
            onCheckedChange={(readerContinuous) => setPrefs({ readerContinuous })}
          />
        </div>
      )}
      <ChipRow title="Ampliación" options={SCALE_OPTIONS} value={prefs.readerScale} onPick={(readerScale) => setPrefs({ readerScale })} />
      <div className="flex items-center px-6 pt-2">
        <span className="flex-1 text-body-large">Zoom</span>
        <M3IconButton icon={Minus} label="Alejar (-)" onClick={() => setZoom(zoom - 10)} disabled={zoom <= ZOOM_MIN} />
        <button type="button" onClick={() => setZoom(100)} title="Restablecer zoom" className="h-12 w-14 rounded-full text-label-large tabular-nums">
          {zoom} %
        </button>
        <M3IconButton icon={Plus} label="Acercar (+)" onClick={() => setZoom(zoom + 10)} disabled={zoom >= ZOOM_MAX} />
      </div>
      <ChipRow title="Color de fondo" options={READER_BACKGROUNDS} value={prefs.readerBackground} onPick={(readerBackground) => setPrefs({ readerBackground })} />
      <ChipRow title="Zonas de toque" options={TAP_OPTIONS} value={prefs.tapZones} onPick={(tapZones) => setPrefs({ tapZones })} />
      <ChipRow title="Guardar mientras lees" options={READER_BUFFERS} value={prefs.readerBuffer} onPick={(readerBuffer) => setPrefs({ readerBuffer })} />
      <div className="px-2 pt-3">
        <M3ListItem title="Mostrar el número de página" checked={prefs.showPageNumber} onCheckedChange={(showPageNumber) => setPrefs({ showPageNumber })} />
        <M3ListItem title="Pasar página con las teclas de volumen" checked={prefs.volumeKeysNav} onCheckedChange={(volumeKeysNav) => setPrefs({ volumeKeysNav })} />
        <M3ListItem title="Mantener la pantalla encendida" checked={prefs.keepScreenOn} onCheckedChange={(keepScreenOn) => setPrefs({ keepScreenOn })} />
        <M3ListItem
          title="Modo incógnito"
          subtitle="No guarda el progreso ni avisa al seguimiento"
          checked={prefs.incognitoMode}
          onCheckedChange={(incognitoMode) => setPrefs({ incognitoMode })}
        />
      </div>
    </>
  );
}

/** `style` with the place an image of this size takes before it loads. */
function pageStyle(style: CSSProperties, size: PageSize | undefined): CSSProperties | undefined {
  if (!size) return undefined;
  return { ...style, width: style.width === 'auto' && style.height === 'auto' ? size.width : style.width, aspectRatio: `${size.width} / ${size.height}` };
}

function PageImage({
  src,
  index,
  size,
  onSize,
  onError,
  recoveries,
  eager,
  whole,
  className,
  styleFor,
}: {
  src: string;
  index: number;
  /** Known when the image was loaded before: it is at hand, and needs no spinner. */
  size?: PageSize;
  onSize: (size: PageSize) => void;
  onError: () => void;
  /** Grows when a page that failed here has been loaded elsewhere: shows it without asking. */
  recoveries: number;
  eager?: boolean;
  /** Replaces the previous page at once, without a blank moment while it is decoded. */
  whole?: boolean;
  className?: string;
  /** Receives whether the loaded image is a long strip. */
  styleFor: (strip: boolean) => CSSProperties;
}) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<'loading' | 'ok' | 'error'>(size ? 'ok' : 'loading');
  const [loadedSize, setLoadedSize] = useState(size);
  const known = loadedSize ?? size;
  const style = styleFor(isStrip(known));
  const loaded = (img: HTMLImageElement) => {
    const natural = { width: img.naturalWidth, height: img.naturalHeight };
    onSize(natural);
    setLoadedSize(natural);
    setState('ok');
  };
  const url = attempt && /^https?:/.test(src) ? `${src}${src.includes('?') ? '&' : '?'}retry=${attempt}` : src;
  const load = `${url}#${recoveries}`;
  const [prevLoad, setPrevLoad] = useState(load);
  if (load !== prevLoad) {
    setPrevLoad(load);
    setState('loading');
  }

  if (state === 'error') {
    return (
      <div
        className="flex min-h-[50vh] w-full flex-col items-center justify-center gap-3 bg-md-surface-container px-6 text-center"
        style={style.height ? { height: style.height, aspectRatio: '2 / 3' } : undefined}
      >
        <span className="text-body-medium">No se pudo cargar la página {index + 1}</span>
        <M3Button icon={RotateCcw} onClick={() => setAttempt((a) => a + 1)}>
          Reintentar
        </M3Button>
      </div>
    );
  }

  return (
    <div className="relative">
      {state === 'loading' && (
        <div
          className="absolute inset-0 flex min-h-[60vh] items-center justify-center"
          style={style.height ? { height: style.height, aspectRatio: '2 / 3' } : undefined}
        >
          <Spinner size={22} />
        </div>
      )}
      <img
        src={url}
        alt={`Página ${index + 1}`}
        loading={eager ? 'eager' : 'lazy'}
        decoding={whole ? 'sync' : 'async'}
        width={known?.width}
        height={known?.height}
        draggable={false}
        ref={(el) => {
          if (el?.complete && el.naturalWidth > 0 && state === 'loading') loaded(el);
        }}
        onLoad={(e) => loaded(e.currentTarget)}
        onError={() => {
          onError();
          setState('error');
        }}
        className={cn(className, state === 'loading' && 'opacity-0', state === 'loading' && !known && 'min-h-[60vh]', 'transition-opacity duration-300')}
        style={pageStyle(style, known) ?? style}
      />
    </div>
  );
}

/** Between two chapters of a continuous strip. */
function ChapterBreak({ from, to, onLight }: { from: string; to: string; onLight: boolean }) {
  return (
    <div className={cn('flex w-full flex-col items-center gap-1 px-6 py-10 text-center', onLight && 'text-[#1d1b20]')}>
      <span className="text-body-small opacity-70">Fin de {from}</span>
      <span className="text-title-medium">{to}</span>
    </div>
  );
}

function ChapterEnd({ chapterName, label, failed, onNext }: { chapterName: string; label: string; failed?: boolean; onNext?: () => void }) {
  return (
    <div className="mx-4 mt-16 mb-32 flex max-w-md flex-col items-center gap-4 rounded-[28px] bg-md-surface-container px-8 py-8 text-center">
      <CrabMark className="size-14" />
      <p className="text-title-medium">Fin de {chapterName}</p>
      <p className="text-body-medium break-words text-md-on-surface-variant">{label}</p>
      {onNext && (
        <M3Button icon={failed ? RotateCcw : ChevronRight} onClick={onNext}>
          {failed ? 'Reintentar' : 'Siguiente capítulo'}
        </M3Button>
      )}
    </div>
  );
}
