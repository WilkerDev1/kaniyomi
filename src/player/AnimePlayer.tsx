import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react';
import Hls, { type ErrorData } from 'hls.js';
import {
  Captions,
  Check,
  ChevronLeft,
  CircleCheck,
  FastForward,
  Gauge,
  ListVideo,
  Maximize,
  Minimize,
  Pause,
  Play,
  Rewind,
  RotateCcw,
  Server,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import type { ProgressEntry, VideoSource } from '@shared/types';
import { useApp, type PlaybackSession } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { isTypingTarget, useDismiss, useStoredState } from '@/lib/hooks';
import { looksLikeHls } from '@/lib/proxy';
import { cn } from '@/lib/cn';
import { formatNumber, formatTime } from '@/lib/format';
import { getPreferences, PLAYER_SPEEDS, usePreferences, type Preferences } from '@/lib/preferences';
import { Button, CrabMark, IconButton, Spinner } from '@/components/ui';

const SPEEDS: readonly number[] = PLAYER_SPEEDS;
type MenuKey = 'speed' | 'subs' | 'server' | null;
/** The floating «Saltar intro» chip is offered during the first minutes of an episode. */
const INTRO_WINDOW_SECS = 240;

/** Picks the initial server honoring Ajustes → Reproductor (calidad + audio SUB/DUB). */
function pickPreferredSource(list: VideoSource[], prefs: Pick<Preferences, 'playerQuality' | 'playerAudio'>): number {
  if (list.length <= 1) return 0;
  const target = prefs.playerQuality === 'auto' ? null : parseInt(prefs.playerQuality, 10);
  const isDub = (s: VideoSource) => /\b(dub|doblad[oa]|latino|lat|castellano|cast)\b/i.test(`${s.server ?? ''} ${s.quality ?? ''}`);
  const heightOf = (s: VideoSource) => {
    const m = /(\d{3,4})\s*p/i.exec(s.quality ?? '');
    return m ? parseInt(m[1], 10) : null;
  };
  let best = 0;
  let bestScore = -Infinity;
  list.forEach((s, i) => {
    let score = 0;
    const dub = isDub(s);
    score += prefs.playerAudio === 'dub' ? (dub ? 40 : 0) : dub ? -40 : 0;
    const h = heightOf(s);
    if (target && h) score += h === target ? 30 : -Math.abs(h - target) / 40;
    else if (!target && h) score += h / 200; // auto → slight bias to higher
    score -= i * 0.01; // stable: keep source order on ties
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  });
  return best;
}

export default function AnimePlayer({ session }: { session: PlaybackSession }) {
  const { closePlayback, settings, streamUrl, toast, isMobile } = useApp();
  const { media, items } = session;
  const [prefs] = usePreferences();
  const skipSecs = prefs.playerSkipSeconds;

  const [epIdx, setEpIdx] = useState(session.index);
  const episode = items[epIdx];
  const [sources, setSources] = useState<VideoSource[]>([]);
  const [srcIdx, setSrcIdx] = useState(0);
  const source: VideoSource | undefined = sources[srcIdx];
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState<string | null>(null);
  const [listReload, setListReload] = useState(0);
  const [playError, setPlayError] = useState<string | null>(null);
  const [attachKey, setAttachKey] = useState(0);

  const [playing, setPlaying] = useState(false);
  const [buffering, setBuffering] = useState(true);
  const [time, setTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [bufferedEnd, setBufferedEnd] = useState(0);
  const [volume, setVolume] = useStoredState<number>('player.volume', 1);
  const [muted, setMuted] = useStoredState<boolean>('player.muted', false);
  // Default speed comes from Ajustes → Reproductor; changes in the menu last for this session.
  const [rate, setRate] = useState<number>(() => getPreferences().playerDefaultSpeed);
  const [subIdx, setSubIdx] = useState(-1);
  const [subUrls, setSubUrls] = useState<string[]>([]);
  const [menu, setMenu] = useState<MenuKey>(null);
  const [drawer, setDrawer] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [autoNextIn, setAutoNextIn] = useState<number | null>(null);
  const [progressMap, setProgressMap] = useState<Map<string, ProgressEntry>>(new Map());

  const rootRef = useRef<HTMLDivElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const trackRefs = useRef<Array<HTMLTrackElement | null>>([]);
  const pendingSeek = useRef<number>(session.startPosition ?? 0);
  const epRef = useRef(episode);
  const lastSave = useRef(0);
  const completedRef = useRef(false);
  const hideTimer = useRef<number | undefined>(undefined);
  const menuRef = useDismiss(menu !== null, () => setMenu(null));

  /* ───── Progress for the episode drawer ───── */
  useEffect(() => {
    api()
      .getProgressForMedia(media.id)
      .then((list) => setProgressMap(new Map(list.map((p) => [p.itemUrl, p]))))
      .catch(() => undefined);
  }, [media.id]);

  /* ───── Persist progress ───── */
  const saveNow = useCallback(() => {
    const v = videoRef.current;
    const ep = epRef.current;
    if (!v || !ep) return;
    const d = v.duration;
    if (!Number.isFinite(d) || d <= 0) return;
    const t = v.currentTime;
    const completed = completedRef.current || t / d >= 0.9;
    lastSave.current = Date.now();
    api()
      .saveProgress({
        mediaId: media.id,
        sourceId: media.sourceId,
        type: 'anime',
        mediaTitle: media.title,
        mediaUrl: media.url,
        thumbnailUrl: media.thumbnailUrl,
        headers: media.headers,
        itemUrl: ep.url,
        itemName: ep.name,
        itemNumber: ep.number,
        position: Math.floor(t),
        total: Math.floor(d),
        completed,
      })
      .then((entry) => setProgressMap((m) => new Map(m).set(entry.itemUrl, entry)))
      .catch(() => undefined);
  }, [media]);

  /* ───── Fetch video servers for the current episode ───── */
  useEffect(() => {
    if (!episode) return;
    epRef.current = episode;
    completedRef.current = false;
    let alive = true;
    setListLoading(true);
    setListError(null);
    setPlayError(null);
    setSources([]);
    setSubUrls([]);
    setAutoNextIn(null);
    setTime(0);
    setDuration(0);
    setBufferedEnd(0);
    api()
      .getAnimeVideos(media.sourceId, episode.url)
      .then((list) => {
        if (!alive) return;
        setSources(list);
        setSrcIdx(pickPreferredSource(list, getPreferences()));
        if (!list.length) setListError('La fuente no devolvió servidores de video para este episodio.');
      })
      .catch((err) => alive && setListError(errorMessage(err)))
      .finally(() => alive && setListLoading(false));
    return () => {
      alive = false;
      saveNow();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [epIdx, listReload]);

  /* ───── Attach stream (hls.js or native) ───── */
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !source) return;
    setPlayError(null);
    setBuffering(true);
    const proxied = streamUrl(source.url, source.headers);
    const hlsMode = looksLikeHls(source.url, source.isHls);
    let hls: Hls | null = null;
    let networkRetries = 0;
    let mediaRetries = 0;

    if (hlsMode && Hls.isSupported()) {
      hls = new Hls({ enableWorker: true, maxBufferLength: 45, backBufferLength: 60 });
      hls.on(Hls.Events.ERROR, (_evt, data: ErrorData) => {
        if (!data.fatal || !hls) return;
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && networkRetries < 2) {
          networkRetries++;
          hls.startLoad();
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaRetries < 2) {
          mediaRetries++;
          hls.recoverMediaError();
        } else {
          setPlayError(`HLS: ${data.details}${data.response?.code ? ` (HTTP ${data.response.code})` : ''}`);
          setBuffering(false);
        }
      });
      hls.loadSource(proxied);
      hls.attachMedia(video);
    } else {
      video.src = proxied;
      video.load();
    }
    video.play().catch(() => undefined);

    return () => {
      if (hls) hls.destroy();
      video.removeAttribute('src');
      video.load();
    };
  }, [source, streamUrl, attachKey]);

  /* ───── Subtitles → blob URLs (avoids cross-origin <track> issues) ───── */
  useEffect(() => {
    const subs = source?.subtitles ?? [];
    if (!subs.length) {
      setSubUrls([]);
      setSubIdx(-1);
      return;
    }
    let alive = true;
    const created: string[] = [];
    Promise.all(
      subs.map(async (s) => {
        const proxied = streamUrl(s.url, source?.headers);
        try {
          const res = await fetch(proxied);
          if (!res.ok) throw new Error(String(res.status));
          let text = await res.text();
          if (!text.trimStart().startsWith('WEBVTT')) text = `WEBVTT\n\n${srtToVtt(text)}`;
          const url = URL.createObjectURL(new Blob([text], { type: 'text/vtt' }));
          created.push(url);
          return url;
        } catch {
          return proxied;
        }
      }),
    ).then((urls) => {
      if (!alive) return;
      setSubUrls(urls);
      const subPref = getPreferences().playerSubtitleLang;
      if (subPref === 'off') {
        setSubIdx(-1);
        return;
      }
      const matches = (s: { lang: string; label: string }, p: string) =>
        s.lang.toLowerCase().startsWith(p) ||
        s.label.toLowerCase().includes(p === 'es' ? 'españ' : p === 'en' ? 'english' : p);
      const ordered = [subPref, ...(settings?.preferredLangs ?? ['es']).map((l) => String(l).toLowerCase())];
      let preferred = -1;
      for (const p of ordered) {
        preferred = subs.findIndex((s) => matches(s, p));
        if (preferred >= 0) break;
      }
      setSubIdx(preferred >= 0 ? preferred : 0);
    });
    return () => {
      alive = false;
      created.forEach((u) => URL.revokeObjectURL(u));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source]);

  useEffect(() => {
    trackRefs.current.forEach((el, i) => {
      if (el?.track) el.track.mode = i === subIdx ? 'showing' : 'disabled';
    });
  }, [subIdx, subUrls]);

  /* ───── Volume / speed sync ───── */
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.volume = volume;
    v.muted = muted;
  }, [volume, muted]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.playbackRate = rate;
    v.defaultPlaybackRate = rate;
  }, [rate]);

  /* ───── Navigation ───── */
  const goEpisode = useCallback(
    (delta: number) => {
      const next = epIdx + delta;
      if (next < 0 || next >= items.length) {
        toast(delta > 0 ? 'No hay más episodios disponibles' : 'Este es el primer episodio');
        return;
      }
      const p = progressMap.get(items[next].url);
      pendingSeek.current = p && !p.completed ? p.position : 0;
      setEpIdx(next);
    },
    [epIdx, items, progressMap, toast],
  );

  // Auto-next countdown
  useEffect(() => {
    if (autoNextIn === null) return;
    if (autoNextIn <= 0) {
      setAutoNextIn(null);
      goEpisode(1);
      return;
    }
    const t = window.setTimeout(() => setAutoNextIn((n) => (n === null ? null : n - 1)), 1000);
    return () => window.clearTimeout(t);
  }, [autoNextIn, goEpisode]);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) v.play().catch(() => undefined);
    else v.pause();
  }, []);

  const seekBy = useCallback((delta: number) => {
    const v = videoRef.current;
    if (!v || !Number.isFinite(v.duration)) return;
    v.currentTime = Math.max(0, Math.min(v.duration - 0.5, v.currentTime + delta));
  }, []);

  const skipIntro = useCallback(() => {
    seekBy(skipSecs);
  }, [seekBy, skipSecs]);

  const seekTo = useCallback((t: number) => {
    const v = videoRef.current;
    if (!v) return;
    v.currentTime = t;
    setTime(t);
  }, []);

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
    saveNow();
    if (document.fullscreenElement) void document.exitFullscreen();
    closePlayback();
  }, [closePlayback, saveNow]);

  const switchSource = useCallback(
    (i: number) => {
      const v = videoRef.current;
      if (v && Number.isFinite(v.currentTime) && v.currentTime > 1) pendingSeek.current = v.currentTime;
      setSrcIdx(i);
      setMenu(null);
    },
    [],
  );

  /* ───── Controls auto-hide ───── */
  const poke = useCallback(() => {
    setControlsVisible(true);
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => setControlsVisible(false), 2800);
  }, []);
  useEffect(() => () => window.clearTimeout(hideTimer.current), []);
  const showControls = controlsVisible || !playing || menu !== null || drawer || Boolean(playError) || autoNextIn !== null;

  /* ───── Touch: tap toggles controls, double-tap left / right seeks ±10s (Aniyomi) ───── */
  const lastTap = useRef<{ t: number; side: -1 | 1 } | null>(null);
  const [seekFlash, setSeekFlash] = useState<{ side: -1 | 1; nonce: number } | null>(null);
  const onVideoTap = (e: ReactMouseEvent<HTMLVideoElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    const side: -1 | 1 = x < 0.5 ? -1 : 1;
    const now = Date.now();
    const prev = lastTap.current;
    if (prev && now - prev.t < 300 && prev.side === side && (x < 0.38 || x > 0.62)) {
      seekBy(side * 10);
      setSeekFlash({ side, nonce: now });
      lastTap.current = { t: now, side };
      return;
    }
    lastTap.current = { t: now, side };
    if (controlsVisible) {
      window.clearTimeout(hideTimer.current);
      setControlsVisible(false);
      setMenu(null);
    } else {
      poke();
    }
  };
  useEffect(() => {
    if (!seekFlash) return;
    const t = window.setTimeout(() => setSeekFlash(null), 650);
    return () => window.clearTimeout(t);
  }, [seekFlash]);

  /* ───── Keyboard ───── */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isTypingTarget(e.target) || e.ctrlKey || e.metaKey || e.altKey) return;
      const v = videoRef.current;
      switch (e.key) {
        case ' ':
        case 'k':
        case 'K':
          e.preventDefault();
          togglePlay();
          break;
        case 'ArrowLeft':
          e.preventDefault();
          seekBy(-10);
          break;
        case 'ArrowRight':
          e.preventDefault();
          seekBy(10);
          break;
        case 'ArrowUp':
          e.preventDefault();
          setVolume(Math.min(1, (v?.volume ?? volume) + 0.1));
          setMuted(false);
          break;
        case 'ArrowDown':
          e.preventDefault();
          setVolume(Math.max(0, (v?.volume ?? volume) - 0.1));
          break;
        case 'f':
        case 'F':
          toggleFullscreen();
          break;
        case 'm':
        case 'M':
          setMuted(!muted);
          break;
        case 'n':
        case 'N':
          goEpisode(1);
          break;
        case 'p':
        case 'P':
          goEpisode(-1);
          break;
        case 'c':
        case 'C':
          if (subUrls.length) setSubIdx(subIdx + 1 >= subUrls.length ? -1 : subIdx + 1);
          break;
        case 's':
        case 'S':
          skipIntro();
          break;
        case 'Escape':
          if (menu) setMenu(null);
          else if (drawer) setDrawer(false);
          else if (document.fullscreenElement) void document.exitFullscreen();
          else close();
          break;
        default:
          return;
      }
      poke();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [togglePlay, seekBy, skipIntro, toggleFullscreen, goEpisode, close, poke, menu, drawer, muted, setMuted, volume, setVolume, subIdx, subUrls.length]);

  /* ───── Video element events ───── */
  const onLoadedMetadata = () => {
    const v = videoRef.current;
    if (!v) return;
    setDuration(v.duration);
    v.playbackRate = rate;
    const seek = pendingSeek.current;
    if (seek > 0 && Number.isFinite(v.duration) && seek < v.duration - 5) v.currentTime = seek;
    pendingSeek.current = 0;
  };

  const onTimeUpdate = () => {
    const v = videoRef.current;
    if (!v) return;
    setTime(v.currentTime);
    const d = v.duration;
    if (!Number.isFinite(d) || d <= 0) return;
    if (!completedRef.current && v.currentTime / d >= 0.9) {
      completedRef.current = true;
      saveNow();
    } else if (!v.paused && Date.now() - lastSave.current >= 10_000) {
      saveNow();
    }
  };

  const onProgress = () => {
    const v = videoRef.current;
    if (!v || !v.buffered.length) return;
    for (let i = v.buffered.length - 1; i >= 0; i--) {
      if (v.buffered.start(i) <= v.currentTime + 0.5) {
        setBufferedEnd(v.buffered.end(i));
        return;
      }
    }
  };

  const onEnded = () => {
    completedRef.current = true;
    saveNow();
    if (settings?.playerAutoNext && epIdx < items.length - 1) setAutoNextIn(5);
  };

  const onVideoError = () => {
    const v = videoRef.current;
    if (!v?.error || !source) return;
    if (looksLikeHls(source.url, source.isHls) && Hls.isSupported()) return; // handled by hls.js
    const codes: Record<number, string> = { 1: 'Reproducción abortada', 2: 'Error de red', 3: 'Error de decodificación', 4: 'Formato no soportado' };
    setPlayError(`${codes[v.error.code] ?? 'Error de video'}${v.error.message ? ` — ${v.error.message}` : ''}`);
    setBuffering(false);
  };

  const groupedSources = useMemo(() => {
    const groups = new Map<string, Array<{ s: VideoSource; i: number }>>();
    sources.forEach((s, i) => {
      const key = s.server || 'Servidor';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push({ s, i });
    });
    return [...groups.entries()];
  }, [sources]);

  const subs = source?.subtitles ?? [];
  const hasPrev = epIdx > 0;
  const hasNext = epIdx < items.length - 1;
  const VolumeIcon = muted || volume === 0 ? VolumeX : volume < 0.5 ? Volume1 : Volume2;

  return (
    <div
      ref={rootRef}
      onMouseMove={isMobile ? undefined : poke}
      onPointerUp={() => {
        const a = document.activeElement;
        if (a instanceof HTMLButtonElement) a.blur();
      }}
      className={cn(
        'fixed inset-0 z-50 flex animate-fade-in overflow-hidden bg-black text-bone select-none',
        `k-subs-${prefs.playerSubtitleSize}`,
      )}
      style={{ cursor: showControls ? 'default' : 'none' }}
    >
      <div className="relative flex-1">
        <video
          ref={videoRef}
          className="absolute inset-0 h-full w-full bg-black object-contain"
          playsInline
          onClick={isMobile ? onVideoTap : togglePlay}
          onDoubleClick={isMobile ? undefined : toggleFullscreen}
          onPlay={() => setPlaying(true)}
          onPause={() => {
            setPlaying(false);
            saveNow();
          }}
          onWaiting={() => setBuffering(true)}
          onPlaying={() => setBuffering(false)}
          onCanPlay={() => setBuffering(false)}
          onLoadedMetadata={onLoadedMetadata}
          onDurationChange={() => setDuration(videoRef.current?.duration ?? 0)}
          onTimeUpdate={onTimeUpdate}
          onProgress={onProgress}
          onEnded={onEnded}
          onError={onVideoError}
          onVolumeChange={() => {
            const v = videoRef.current;
            if (v) {
              if (Math.abs(v.volume - volume) > 0.001) setVolume(v.volume);
              if (v.muted !== muted) setMuted(v.muted);
            }
          }}
        >
          {subUrls.map((url, i) => (
            <track
              key={`${url}-${i}`}
              ref={(el) => {
                trackRefs.current[i] = el;
              }}
              kind="subtitles"
              src={url}
              srcLang={subs[i]?.lang}
              label={subs[i]?.label}
            />
          ))}
        </video>

        {/* Center states */}
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          {listLoading || (buffering && !playError && !listError && source) ? (
            <div className="flex flex-col items-center gap-4">
              {listLoading ? (
                <>
                  <div className="relative">
                    <div className="absolute inset-0 animate-pulse rounded-full bg-crab/30 blur-2xl" />
                    <CrabMark className="relative size-16 animate-bounce" />
                  </div>
                  <span className="text-sm text-muted">Buscando servidores…</span>
                </>
              ) : (
                <Spinner size={42} />
              )}
            </div>
          ) : isMobile && showControls && !playError && !listError && source && autoNextIn === null ? (
            <div className="pointer-events-auto flex items-center gap-8">
              <IconButton icon={SkipBack} label="Episodio anterior" tone="onMedia" size={24} className="size-14 rounded-full! bg-black/45" onClick={() => goEpisode(-1)} disabled={!hasPrev} />
              <button
                onClick={() => {
                  togglePlay();
                  poke();
                }}
                className="flex size-[72px] items-center justify-center rounded-full bg-crab/90 text-[#1a0d05] shadow-[0_0_50px_rgb(255_106_26/0.4)] active:scale-95"
                aria-label={playing ? 'Pausar' : 'Reproducir'}
              >
                {playing ? <Pause size={30} fill="currentColor" /> : <Play size={30} fill="currentColor" className="ml-1" />}
              </button>
              <IconButton icon={SkipForward} label="Episodio siguiente" tone="onMedia" size={24} className="size-14 rounded-full! bg-black/45" onClick={() => goEpisode(1)} disabled={!hasNext} />
            </div>
          ) : !playing && !playError && !listError && source && autoNextIn === null ? (
            <button
              onClick={togglePlay}
              className="pointer-events-auto flex size-20 items-center justify-center rounded-full bg-crab/90 text-[#1a0d05] shadow-[0_0_60px_rgb(255_106_26/0.45)] transition-transform hover:scale-105"
              aria-label="Reproducir"
            >
              <Play size={32} fill="currentColor" className="ml-1" />
            </button>
          ) : null}
        </div>

        {isMobile && seekFlash && (
          <div
            key={seekFlash.nonce}
            className={cn(
              'pointer-events-none absolute inset-y-0 flex w-2/5 animate-fade-in items-center justify-center bg-white/[0.06]',
              seekFlash.side < 0 ? 'left-0 rounded-r-[50%]' : 'right-0 rounded-l-[50%]',
            )}
          >
            <span className="flex items-center gap-1.5 rounded-full bg-black/60 px-3 py-1.5 font-mono text-[13px] font-semibold text-bone">
              {seekFlash.side < 0 ? <Rewind size={15} fill="currentColor" /> : <FastForward size={15} fill="currentColor" />}
              {seekFlash.side < 0 ? '−10s' : '+10s'}
            </span>
          </div>
        )}

        {(listError || playError) && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/70 backdrop-blur-sm">
            <div className={cn('flex max-w-md flex-col items-center gap-4 rounded-2xl border border-white/10 bg-panel/90 text-center', isMobile ? 'mx-4 px-5 py-6' : 'px-8 py-8')}>
              <CrabMark className="size-14 opacity-80 grayscale-[40%]" />
              <p className="font-display text-lg font-semibold">
                {listError ? 'No hay video disponible' : 'No se pudo reproducir este servidor'}
              </p>
              <p className="font-mono text-xs leading-relaxed break-words text-muted">{listError || playError}</p>
              <div className="flex flex-wrap justify-center gap-2">
                {playError && srcIdx < sources.length - 1 && (
                  <Button variant="primary" icon={Server} onClick={() => switchSource(srcIdx + 1)}>
                    Probar siguiente servidor
                  </Button>
                )}
                <Button
                  icon={RotateCcw}
                  onClick={() => {
                    if (listError) setListReload((k) => k + 1);
                    else setAttachKey((k) => k + 1);
                  }}
                >
                  Reintentar
                </Button>
                <Button variant="ghost" onClick={close}>
                  Salir
                </Button>
              </div>
            </div>
          </div>
        )}

        {source && !playError && duration > skipSecs * 2 && time > 3 && time < Math.min(INTRO_WINDOW_SECS, duration - skipSecs) && autoNextIn === null && (
          <button
            onClick={skipIntro}
            className={cn(
              isMobile ? 'right-4 bottom-[calc(env(safe-area-inset-bottom)+124px)]' : 'right-8 bottom-28',
              'absolute flex items-center gap-2 rounded-xl border border-white/15 bg-black/75 py-2.5 pr-3 pl-3.5 text-[13.5px] font-semibold text-bone shadow-float transition-all duration-300 hover:border-crab/60 hover:bg-crab hover:text-[#1a0d05]',
              showControls ? 'translate-y-0 opacity-100' : 'translate-y-1 opacity-80',
            )}
          >
            <FastForward size={16} fill="currentColor" />
            Saltar intro
            <span className="rounded-md bg-white/10 px-1.5 py-0.5 font-mono text-[11px]">+{skipSecs}s</span>
          </button>
        )}

        {autoNextIn !== null && hasNext && (
          <div
            className={cn(
              'absolute flex animate-slide-in-right flex-col gap-3 rounded-2xl border border-white/10 bg-panel/95 p-4 shadow-float backdrop-blur-xl',
              isMobile ? 'inset-x-4 bottom-[calc(env(safe-area-inset-bottom)+132px)]' : 'right-8 bottom-32 w-[320px]',
            )}
          >
            <span className="text-[11px] font-semibold uppercase tracking-[0.14em] text-crab">Siguiente episodio en {autoNextIn}s</span>
            <span className="truncate font-display text-[15px] font-semibold">{items[epIdx + 1].name}</span>
            <div className="flex gap-2">
              <Button variant="primary" size="sm" icon={SkipForward} onClick={() => setAutoNextIn(0)}>
                Reproducir ahora
              </Button>
              <Button size="sm" variant="ghost" onClick={() => setAutoNextIn(null)}>
                Cancelar
              </Button>
            </div>
          </div>
        )}

        {/* Top bar */}
        <div
          className={cn(
            'absolute inset-x-0 top-0 flex items-center bg-gradient-to-b from-black/85 via-black/50 to-transparent transition-all duration-300',
            isMobile
              ? 'gap-1.5 pt-[calc(env(safe-area-inset-top)+6px)] pr-[max(12px,env(safe-area-inset-right))] pb-10 pl-[max(4px,env(safe-area-inset-left))]'
              : 'gap-3 px-5 pt-4 pb-12',
            showControls ? 'opacity-100' : 'pointer-events-none -translate-y-3 opacity-0',
          )}
        >
          <IconButton icon={ChevronLeft} label="Volver (Esc)" tone="onMedia" size={isMobile ? 24 : 20} onClick={close} className={isMobile ? 'size-11 rounded-full!' : undefined} />
          <div className="flex min-w-0 flex-1 flex-col">
            <span className={cn('truncate font-display font-semibold', isMobile ? 'text-[15px]' : 'text-base')}>{media.title}</span>
            <span className={cn('truncate text-bone/65', isMobile ? 'text-[12px]' : 'text-[13px]')}>
              Episodio {episode ? formatNumber(episode.number) : '?'} · {episode?.name}
            </span>
          </div>
          {source && (
            <span className="shrink-0 rounded-lg border border-white/10 bg-black/40 px-2.5 py-1 font-mono text-[11px] text-bone/80 backdrop-blur-md">
              {isMobile ? source.quality : `${source.server ?? 'Servidor'} · ${source.quality} · ${looksLikeHls(source.url, source.isHls) ? 'HLS' : 'MP4'}`}
            </span>
          )}
        </div>

        {/* Bottom controls */}
        <div
          className={cn(
            'absolute inset-x-0 bottom-0 flex flex-col gap-2 bg-gradient-to-t from-black/90 via-black/60 to-transparent transition-all duration-300',
            isMobile
              ? 'pt-14 pr-[max(12px,env(safe-area-inset-right))] pb-[calc(env(safe-area-inset-bottom)+8px)] pl-[max(12px,env(safe-area-inset-left))]'
              : 'px-5 pt-16 pb-4',
            showControls ? 'opacity-100' : 'pointer-events-none translate-y-3 opacity-0',
          )}
        >
          {isMobile ? (
            <div className="flex items-center gap-2.5">
              <span className="font-mono text-[11.5px] text-bone/85 tabular-nums">{formatTime(time)}</span>
              <div className="min-w-0 flex-1">
                <SeekBar time={time} duration={duration} buffered={bufferedEnd} onSeek={seekTo} touch />
              </div>
              <span className="font-mono text-[11.5px] text-bone/50 tabular-nums">{formatTime(duration)}</span>
            </div>
          ) : (
            <SeekBar time={time} duration={duration} buffered={bufferedEnd} onSeek={seekTo} />
          )}
          <div className="flex items-center gap-1">
            {!isMobile && (
            <>
            <IconButton icon={playing ? Pause : Play} label={playing ? 'Pausar (Espacio)' : 'Reproducir (Espacio)'} tone="onMedia" size={20} onClick={togglePlay} />
            <IconButton icon={SkipBack} label="Episodio anterior (P)" tone="onMedia" onClick={() => goEpisode(-1)} disabled={!hasPrev} />
            <IconButton icon={SkipForward} label="Episodio siguiente (N)" tone="onMedia" onClick={() => goEpisode(1)} disabled={!hasNext} />
            <div className="group/vol flex items-center">
              <IconButton icon={VolumeIcon} label="Silenciar (M)" tone="onMedia" onClick={() => setMuted(!muted)} />
              <input
                type="range"
                min={0}
                max={1}
                step={0.02}
                value={muted ? 0 : volume}
                onChange={(e) => {
                  setVolume(Number(e.target.value));
                  setMuted(false);
                }}
                className="k-range w-0 opacity-0 transition-all duration-200 group-hover/vol:ml-1 group-hover/vol:w-24 group-hover/vol:opacity-100 focus:ml-1 focus:w-24 focus:opacity-100"
                style={{ '--fill': `${(muted ? 0 : volume) * 100}%` } as CSSProperties}
                aria-label="Volumen"
              />
            </div>
            <span className="ml-2 font-mono text-[12.5px] text-bone/85 tabular-nums">
              {formatTime(time)} <span className="text-bone/40">/ {formatTime(duration)}</span>
            </span>
            </>
            )}

            <button
              onClick={skipIntro}
              disabled={!source || !Number.isFinite(duration) || duration <= 0}
              title={`Saltar intro / OP: +${skipSecs}s (S)`}
              className={cn(
                'flex items-center gap-1.5 rounded-lg border border-crab/35 bg-crab/10 px-2.5 text-[12px] font-semibold text-glow transition-colors hover:border-crab/70 hover:bg-crab hover:text-[#1a0d05] disabled:opacity-35',
                isMobile ? 'h-10' : 'ml-3 h-8',
              )}
            >
              <FastForward size={14} fill="currentColor" />
              <span className="font-mono">+{skipSecs}s</span> Intro
            </button>

            <div className="flex-1" />

            <div ref={menuRef} className="relative flex items-center gap-1">
              <MenuButton
                icon={Gauge}
                label={`${rate}x`}
                title="Velocidad"
                open={menu === 'speed'}
                onClick={() => setMenu(menu === 'speed' ? null : 'speed')}
                compact={isMobile}
              />
              <MenuButton
                icon={Captions}
                label={subIdx >= 0 && subs[subIdx] ? subs[subIdx].lang.toUpperCase() : 'Off'}
                title="Subtítulos (C)"
                open={menu === 'subs'}
                disabled={!subs.length}
                onClick={() => setMenu(menu === 'subs' ? null : 'subs')}
                compact={isMobile}
              />
              <MenuButton
                icon={Server}
                label={source?.quality ?? '—'}
                title="Servidor / calidad"
                open={menu === 'server'}
                disabled={!sources.length}
                onClick={() => setMenu(menu === 'server' ? null : 'server')}
                compact={isMobile}
              />

              {menu === 'speed' && (
                <Menu title="Velocidad de reproducción">
                  {SPEEDS.map((s) => (
                    <MenuItem key={s} active={rate === s} onClick={() => { setRate(s); setMenu(null); }}>
                      {s === 1 ? 'Normal (1x)' : `${s}x`}
                    </MenuItem>
                  ))}
                </Menu>
              )}
              {menu === 'subs' && (
                <Menu title="Subtítulos">
                  <MenuItem active={subIdx === -1} onClick={() => { setSubIdx(-1); setMenu(null); }}>
                    Desactivados
                  </MenuItem>
                  {subs.map((s, i) => (
                    <MenuItem key={`${s.url}-${i}`} active={subIdx === i} onClick={() => { setSubIdx(i); setMenu(null); }} meta={s.lang.toUpperCase()}>
                      {s.label}
                    </MenuItem>
                  ))}
                </Menu>
              )}
              {menu === 'server' && (
                <Menu title="Servidor y calidad" wide>
                  {groupedSources.map(([server, list]) => (
                    <div key={server} className="flex flex-col">
                      <span className="px-3 pt-2 pb-1 text-[10px] font-semibold uppercase tracking-[0.14em] text-faint">{server}</span>
                      {list.map(({ s, i }) => (
                        <MenuItem key={`${s.url}-${i}`} active={srcIdx === i} onClick={() => switchSource(i)} meta={looksLikeHls(s.url, s.isHls) ? 'HLS' : 'MP4'}>
                          {s.quality || `Opción ${i + 1}`}
                        </MenuItem>
                      ))}
                    </div>
                  ))}
                </Menu>
              )}
            </div>

            <IconButton icon={ListVideo} label="Episodios" tone="onMedia" active={drawer} onClick={() => setDrawer(!drawer)} className={isMobile ? 'size-10' : undefined} />
            <IconButton icon={isFullscreen ? Minimize : Maximize} label="Pantalla completa (F)" tone="onMedia" onClick={toggleFullscreen} className={isMobile ? 'size-10' : undefined} />
          </div>
        </div>
      </div>

      {/* Episode drawer */}
      {drawer && (
        <aside
          className={cn(
            'flex animate-slide-in-right flex-col border-l border-white/10 bg-panel/95 backdrop-blur-xl',
            isMobile
              ? 'absolute inset-y-0 right-0 z-10 w-[86%] max-w-[360px] pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] shadow-float'
              : 'w-[340px] shrink-0',
          )}
        >
          <div className="flex items-center justify-between border-b border-line px-4 py-3.5">
            <div className="flex flex-col">
              <span className="font-display text-[15px] font-semibold">Episodios</span>
              <span className="text-xs text-faint">{items.length} disponibles</span>
            </div>
            <IconButton icon={X} label="Cerrar" onClick={() => setDrawer(false)} />
          </div>
          <EpisodeList items={items} current={epIdx} progress={progressMap} onPick={(i) => { pendingSeek.current = 0; setEpIdx(i); }} />
        </aside>
      )}
    </div>
  );
}

function EpisodeList({
  items,
  current,
  progress,
  onPick,
}: {
  items: PlaybackSession['items'];
  current: number;
  progress: Map<string, ProgressEntry>;
  onPick: (i: number) => void;
}) {
  const currentRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    currentRef.current?.scrollIntoView({ block: 'center' });
  }, []);
  return (
    <div className="k-scroll flex-1 overflow-y-auto p-2">
      {items.map((ep, i) => {
        const p = progress.get(ep.url);
        const active = i === current;
        const ratio = p && p.total > 0 ? p.position / p.total : 0;
        return (
          <button
            key={ep.id || ep.url}
            ref={active ? currentRef : undefined}
            onClick={() => !active && onPick(i)}
            className={cn(
              'flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition-colors',
              active ? 'bg-crab/12 ring-1 ring-crab/35' : 'hover:bg-white/[0.04]',
            )}
          >
            <span className={cn('w-9 shrink-0 font-display text-base font-semibold', active ? 'text-glow' : 'text-muted')}>
              {formatNumber(ep.number)}
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <span className={cn('truncate text-[13px]', active ? 'font-semibold text-bone' : 'text-bone/85')}>{ep.name}</span>
              {p && !p.completed && ratio > 0 && (
                <div className="h-0.5 overflow-hidden rounded-full bg-white/10">
                  <div className="h-full bg-crab" style={{ width: `${ratio * 100}%` }} />
                </div>
              )}
            </div>
            {active ? (
              <span className="flex items-end gap-0.5">
                {[0, 1, 2].map((b) => (
                  <span key={b} className="w-0.5 animate-pulse rounded-full bg-crab" style={{ height: 6 + b * 3, animationDelay: `${b * 150}ms` }} />
                ))}
              </span>
            ) : p?.completed ? (
              <CircleCheck size={16} className="shrink-0 text-jade" />
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

function SeekBar({
  time,
  duration,
  buffered,
  onSeek,
  touch,
}: {
  time: number;
  duration: number;
  buffered: number;
  onSeek: (t: number) => void;
  /** Mobile: taller hit area and an always-visible thumb. */
  touch?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<number | null>(null);
  const [drag, setDrag] = useState<number | null>(null);
  const valid = Number.isFinite(duration) && duration > 0;
  const ratioAt = (clientX: number) => {
    const rect = ref.current!.getBoundingClientRect();
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };
  const shown = drag ?? (valid ? time / duration : 0);

  return (
    <div
      ref={ref}
      className={cn('group/seek relative flex cursor-pointer items-center', touch ? 'h-9 touch-none' : 'h-4')}
      onPointerDown={(e) => {
        if (!valid) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        setDrag(ratioAt(e.clientX));
      }}
      onPointerMove={(e) => {
        if (!valid) return;
        const r = ratioAt(e.clientX);
        setHover(r);
        if (drag !== null) setDrag(r);
      }}
      onPointerUp={(e) => {
        if (drag !== null && valid) onSeek(ratioAt(e.clientX) * duration);
        setDrag(null);
      }}
      onPointerLeave={() => setHover(null)}
    >
      <div className="relative h-1 w-full overflow-hidden rounded-full bg-white/15 transition-all group-hover/seek:h-1.5">
        <div className="absolute inset-y-0 left-0 bg-white/25" style={{ width: `${valid ? Math.min(1, buffered / duration) * 100 : 0}%` }} />
        <div className="absolute inset-y-0 left-0 bg-gradient-to-r from-crab to-glow" style={{ width: `${shown * 100}%` }} />
      </div>
      <div
        className={cn(
          'absolute size-3.5 -translate-x-1/2 rounded-full border-[3px] border-crab bg-bone shadow-[0_0_0_4px_rgb(255_106_26/0.25)] transition-transform group-hover/seek:scale-100',
          touch ? 'scale-100' : 'scale-0',
        )}
        style={{ left: `${shown * 100}%` }}
      />
      {hover !== null && valid && (
        <div
          className="pointer-events-none absolute bottom-5 -translate-x-1/2 rounded-md border border-white/10 bg-black/85 px-2 py-0.5 font-mono text-[11px] text-bone"
          style={{ left: `${hover * 100}%` }}
        >
          {formatTime(hover * duration)}
        </div>
      )}
    </div>
  );
}

function MenuButton({
  icon: Icon,
  label,
  title,
  open,
  disabled,
  onClick,
  compact,
}: {
  icon: typeof Gauge;
  label: string;
  title: string;
  open: boolean;
  disabled?: boolean;
  onClick: () => void;
  /** Mobile: icon only, larger hit area. */
  compact?: boolean;
}) {
  return (
    <button
      title={title}
      aria-label={title}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        'flex items-center gap-1.5 rounded-lg text-[12px] font-semibold transition-colors disabled:opacity-35',
        compact ? 'h-10 w-10 justify-center' : 'h-9 px-2.5',
        open ? 'bg-white/15 text-glow' : 'text-bone/85 hover:bg-white/10 hover:text-white',
      )}
    >
      <Icon size={compact ? 19 : 17} />
      {!compact && <span className="font-mono">{label}</span>}
    </button>
  );
}

function Menu({ title, children, wide }: { title: string; children: ReactNode; wide?: boolean }) {
  return (
    <div
      className={cn(
        'k-scroll absolute right-0 bottom-12 max-h-[50vh] animate-fade-up overflow-y-auto rounded-xl border border-white/10 bg-panel/95 p-1.5 shadow-float backdrop-blur-xl',
        wide ? 'w-[280px] max-w-[calc(100vw-24px)]' : 'w-[220px]',
      )}
    >
      <div className="px-3 pt-1.5 pb-2 text-[11px] font-semibold text-muted">{title}</div>
      {children}
    </div>
  );
}

function MenuItem({ active, onClick, children, meta }: { active: boolean; onClick: () => void; children: ReactNode; meta?: string }) {
  return (
    <button
      onClick={onClick}
      className={cn(
        'flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-[13px] transition-colors',
        active ? 'bg-crab/12 text-glow' : 'text-bone/90 hover:bg-white/[0.06]',
      )}
    >
      <span className="flex size-4 items-center justify-center">{active && <Check size={14} strokeWidth={2.6} />}</span>
      <span className="flex-1 truncate">{children}</span>
      {meta && <span className="font-mono text-[10px] text-faint">{meta}</span>}
    </button>
  );
}

/** Minimal SRT → VTT body conversion (timestamps use '.' instead of ','). */
function srtToVtt(srt: string): string {
  return srt.replace(/\r/g, '').replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
}
