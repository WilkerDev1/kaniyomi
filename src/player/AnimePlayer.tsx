import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import Hls, { type ErrorData } from 'hls.js';
import {
  Captions,
  CircleCheck,
  FastForward,
  Gauge,
  Glasses,
  ListVideo,
  Maximize,
  Minimize,
  MonitorPlay,
  Pause,
  Play,
  Rewind,
  RotateCcw,
  Server,
  SkipBack,
  SkipForward,
  SunMedium,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react';
import type { NativePlayerCapabilities, NativePlayRequest, NativePlayResult, ProgressEntry, VideoSource } from '@shared/types';
import { useApp, useImmersive, type PlaybackSession } from '@/context/AppContext';
import { api, errorMessage, sourceContext } from '@/lib/api';
import { hostOf, log, type LogContext } from '@/lib/diagnostics';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { isTypingTarget, useStoredState } from '@/lib/hooks';
import { looksLikeHls } from '@/lib/proxy';
import { cn } from '@/lib/cn';
import { LEAVE_BUTTON, usePlayerFocus } from './playerFocus';
import { formatNumber, formatTime } from '@/lib/format';
import { useSystemBars } from '@/lib/systemBars';
import { getPreferences, nativePlayerOptions, pickSubtitleTrack, PLAYER_SPEEDS, usePreferences, type Preferences } from '@/lib/preferences';
import { Spinner } from '@/components/ui';
import { IconArrowBack, IconCheck, IconClose, M3BottomSheet, M3Button, M3IconButton, M3ListItem, M3SectionHeader, M3Tabs } from '@/components/m3';
import { M3Chip } from '@/views/ExtensionsView';
import { withAppLockSuspended } from '@/views/settings/AppLock';
import { offersSkipIntro, useSeek } from './seeking';

type SheetTab = 'server' | 'subs' | 'speed';
/** With the controls hidden, «Saltar intro» goes away after this long. */
const INTRO_PEEK_MS = 8_000;
/** A horizontal drag across the whole screen moves this many seconds. */
const SWIPE_SEEK_SECS = 90;
const DRAG_THRESHOLD = 12;
const NO_NATIVE: NativePlayerCapabilities = { available: false, backend: 'webview' };
const NATIVE_NAMES: Record<string, string> = { mpv: 'mpv', exoplayer: 'ExoPlayer' };

/** «A qué punto marcar el episodio como visto». 100 % tolerates the last frames some players never report. */
function isWatched(position: number, total: number, percent: number): boolean {
  return total > 0 && position / total >= Math.min(percent / 100, 0.995);
}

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
  const { closePlayback, streamUrl, toast, isMobile, appInfo, bumpData } = useApp();
  const { media, items } = session;
  useSystemBars(true);
  const servedBy = session.servedBy ?? media.sourceId;
  const [prefs] = usePreferences();
  const skipSecs = prefs.playerSkipIntroSec;
  const watchedPercent = prefs.playerMarkWatchedPercent;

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
  const { isFullscreen, toggleFullscreen, exitFullscreen } = useImmersive({ keepAwake: playing, fullscreenOnOpen: false });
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
  const [sheet, setSheet] = useState<SheetTab | null>(null);
  const [drawer, setDrawer] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [autoNextIn, setAutoNextIn] = useState<number | null>(null);
  const [progressMap, setProgressMap] = useState<Map<string, ProgressEntry>>(new Map());

  const [storedBrightness, storeBrightness] = useStoredState<number>('player.brightness', 1);
  const [brightness, setBrightness] = useState(() => (getPreferences().playerRememberBrightness ? storedBrightness : 1));

  /* Native player (mpv on desktop, ExoPlayer on Android) */
  const [caps, setCaps] = useState<NativePlayerCapabilities | null>(null);
  /** Choice made while watching, or the fallback after a native failure. Wins over Ajustes. */
  const [engine, setEngine] = useState<'native' | 'webview' | null>(null);
  const wantsNative = (engine ?? (prefs.playerBackend === 'webview' ? 'webview' : 'native')) === 'native' && caps?.available !== false;
  const nativeName = NATIVE_NAMES[caps?.backend ?? ''] ?? 'el reproductor nativo';
  const nativeRun = useRef<symbol | null>(null);
  const mounted = useRef(true);

  const videoRef = useRef<HTMLVideoElement>(null);
  const frameRef = useRef<HTMLCanvasElement>(null);
  const seeker = useSeek(videoRef, frameRef);
  /** Where «Saltar intro» was used in this episode. */
  const [skippedAt, setSkippedAt] = useState<number | null>(null);
  const trackRefs = useRef<Array<HTMLTrackElement | null>>([]);
  const pendingSeek = useRef<number>(session.startPosition ?? 0);
  const epRef = useRef(episode);
  const lastSave = useRef(0);
  const completedRef = useRef(false);
  const hideTimer = useRef<number | undefined>(undefined);

  const videoFailed = (event: string, message: string, context?: LogContext, err?: unknown) =>
    log.error(
      'player',
      event,
      message,
      {
        ...sourceContext(servedBy),
        'media.id': media.id,
        'media.title': media.title,
        'item.name': episode?.name,
        'item.url': episode?.url,
        ...(source && { 'url.full': source.url, 'url.host': hostOf(source.url) }),
        ...context,
      },
      err,
    );

  /* ───── Progress for the episode drawer ───── */
  useEffect(() => {
    api()
      .getProgressForMedia(media.id)
      .then((list) => setProgressMap(new Map(list.map((p) => [p.itemUrl, p]))))
      .catch(() => undefined);
  }, [media.id]);

  /* ───── Persist progress (`api()` keeps nothing in incognito) ───── */
  const entryOf = useCallback(
    (ep: PlaybackSession['items'][number]) => ({
      mediaId: media.id,
      sourceId: media.sourceId,
      type: 'anime' as const,
      mediaTitle: media.title,
      mediaUrl: media.url,
      thumbnailUrl: media.thumbnailUrl,
      headers: media.headers,
      itemUrl: ep.url,
      itemName: ep.name,
      itemNumber: ep.number,
    }),
    [media],
  );
  const saveProgress = useCallback(
    (ep: PlaybackSession['items'][number], position: number, total: number, completed: boolean) =>
      api()
        .saveProgress({
          ...entryOf(ep),
          position: Math.floor(position),
          total: Math.floor(total),
          completed,
        })
        .then((entry) => setProgressMap((m) => new Map(m).set(entry.itemUrl, entry)))
        .catch(() => undefined),
    [entryOf],
  );

  const saveNow = useCallback(() => {
    const v = videoRef.current;
    const ep = epRef.current;
    if (!v || !ep) return;
    const d = v.duration;
    if (!Number.isFinite(d) || d <= 0) return;
    lastSave.current = Date.now();
    const at = seeker.position();
    void saveProgress(ep, at, d, completedRef.current || isWatched(at, d, getPreferences().playerMarkWatchedPercent));
  }, [saveProgress, seeker]);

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
    setSkippedAt(null);
    setTime(0);
    setDuration(0);
    setBufferedEnd(0);
    api()
      .getAnimeVideos(servedBy, episode.url)
      .then((list) => {
        if (!alive) return;
        setSources(list);
        setSrcIdx(pickPreferredSource(list, getPreferences()));
        if (!list.length) {
          setListError('La fuente no devolvió servidores de video para este episodio.');
          videoFailed('player.no_servers', 'La fuente no devolvió servidores de vídeo', { 'url.full': undefined, 'url.host': undefined });
        }
      })
      .catch((err) => alive && setListError(errorMessage(err)))
      .finally(() => alive && setListLoading(false));
    return () => {
      alive = false;
      saveNow();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [epIdx, listReload]);

  /* ───── Attach stream (hls.js or the <video> element) ───── */
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !source || wantsNative) return;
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
          seeker.hold();
          hls.recoverMediaError();
        } else {
          videoFailed('player.stream_failed', `HLS: ${data.details}`, { 'http.status_code': data.response?.code, step: data.type }, data.error);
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
      seeker.reset();
      if (hls) hls.destroy();
      video.removeAttribute('src');
      video.load();
    };
  }, [source, streamUrl, attachKey, wantsNative, seeker]);

  /* ───── Subtitles → blob URLs (avoids cross-origin <track> issues) ───── */
  useEffect(() => {
    const subs = wantsNative ? [] : (source?.subtitles ?? []);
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
        } catch (err) {
          videoFailed('player.subtitles_failed', 'No se cargaron unos subtítulos', { 'url.full': s.url, 'url.host': hostOf(s.url) }, err);
          return proxied;
        }
      }),
    ).then((urls) => {
      if (!alive) return;
      setSubUrls(urls);
      setSubIdx(pickSubtitleTrack(subs));
    });
    return () => {
      alive = false;
      created.forEach((u) => URL.revokeObjectURL(u));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, wantsNative]);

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

  /* ───── Native playback ───── */
  useEffect(() => {
    mounted.current = true;
    api()
      .getPlayerCapabilities()
      .then(setCaps, () => setCaps(NO_NATIVE));
    return () => {
      mounted.current = false;
    };
  }, []);

  const playNative = async (video: VideoSource, ep: PlaybackSession['items'][number]) => {
    const run = Symbol('native-playback');
    nativeRun.current = run;
    const startAt = pendingSeek.current;
    // Android release builds only allow cleartext to the local proxy, which also carries the headers.
    const android = appInfo?.platform?.toLowerCase() === 'android';
    const viaProxy = (url: string) => android && /^http:\/\//i.test(url);
    const nativeUrl = (url: string) => (viaProxy(url) ? streamUrl(url, video.headers) : url);
    const request: NativePlayRequest = {
      ...nativePlayerOptions(),
      url: nativeUrl(video.url),
      title: media.title,
      subtitle: ep.name,
      headers: viaProxy(video.url) ? undefined : video.headers,
      startPositionSec: startAt > 0 ? startAt : undefined,
      subtitles: video.subtitles?.map((t) => ({ ...t, url: nativeUrl(t.url) })),
      ifPageDies: getPreferences().incognitoMode ? undefined : { entry: entryOf(ep), watchedPercent: getPreferences().playerMarkWatchedPercent },
    };
    let result: NativePlayResult;
    try {
      result = await withAppLockSuspended(() => api().playNativeVideo(request));
    } catch (err) {
      result = { ok: false, positionSec: 0, durationSec: 0, completed: false, backend: '', error: errorMessage(err) };
    }
    if (nativeRun.current !== run) return; // the user moved on to the built-in player
    nativeRun.current = null;

    if (!result.ok) {
      if (!mounted.current) return;
      videoFailed('player.native_failed', 'El reproductor nativo no pudo abrir el vídeo', { op: result.backend || nativeName }, result.error);
      toast(`No se pudo usar ${nativeName}. Sigues en el reproductor integrado.`);
      pendingSeek.current = result.positionSec || startAt;
      setEngine('webview');
      return;
    }
    // The player reports 85 %; with a known length the user's own threshold decides.
    const completed = result.durationSec > 0 ? isWatched(result.positionSec, result.durationSec, getPreferences().playerMarkWatchedPercent) : result.completed;
    if (result.durationSec > 0 || completed) await saveProgress(ep, result.positionSec, result.durationSec, completed);
    if (!mounted.current) bumpData();
    else if (completed && getPreferences().playerAutoNext && epIdx < items.length - 1) goEpisode(1);
    else close();
  };

  useEffect(() => {
    // `sources` is emptied on every episode change, so this never pairs an episode with old servers.
    if (wantsNative && caps && source && episode && !nativeRun.current) void playNative(source, episode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantsNative, caps, source]);

  const switchToNative = () => {
    const v = videoRef.current;
    saveNow();
    if (v && v.currentTime > 1) pendingSeek.current = v.currentTime;
    exitFullscreen();
    setEngine('native');
  };
  const switchToBuiltIn = () => {
    nativeRun.current = null;
    setEngine('webview');
  };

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

  const seekTo = useCallback(
    (t: number) => {
      seeker.seek(t);
      setTime(t);
    },
    [seeker],
  );

  const seekBy = useCallback((delta: number) => {
    const v = videoRef.current;
    if (!v || !Number.isFinite(v.duration)) return;
    seekTo(Math.max(0, Math.min(v.duration - 0.5, seeker.position() + delta)));
  }, [seekTo, seeker]);

  const skipIntro = useCallback(() => {
    setSkippedAt(seeker.position());
    seekBy(skipSecs);
  }, [seekBy, skipSecs, seeker]);

  const close = useCallback(() => {
    saveNow();
    exitFullscreen();
    closePlayback();
  }, [closePlayback, exitFullscreen, saveNow]);
  useBackHandler(true, BACK_PRIORITY.PLAYER, () => {
    close();
    return true;
  });
  const rootRef = useRef<HTMLDivElement>(null);
  const focusProps = usePlayerFocus(rootRef, sheet !== null);
  // On desktop the list sits beside the video instead of over it.
  useBackHandler(drawer && isMobile, BACK_PRIORITY.MODAL, () => {
    setDrawer(false);
    return true;
  });

  const switchSource = useCallback(
    (i: number) => {
      const at = seeker.position();
      if (at > 1) pendingSeek.current = at;
      setSrcIdx(i);
      setSheet(null);
    },
    [seeker],
  );

  /* ───── Controls auto-hide ───── */
  const poke = useCallback(() => {
    setControlsVisible(true);
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(() => setControlsVisible(false), 2800);
  }, []);
  useEffect(() => () => window.clearTimeout(hideTimer.current), []);
  const showControls = controlsVisible || !playing || sheet !== null || drawer || Boolean(playError) || autoNextIn !== null;

  /* ───── Touch (Aniyomi): tap, double tap and drags ───── */
  const lastTap = useRef<{ t: number; side: -1 | 1 } | null>(null);
  const [seekFlash, setSeekFlash] = useState<{ side: -1 | 1; secs: number; nonce: number } | null>(null);
  const [gesture, setGesture] = useState<{ kind: 'brightness' | 'volume'; value: number } | { kind: 'seek'; from: number; to: number } | null>(null);
  const drag = useRef<{ id: number; x: number; y: number; kind: 'brightness' | 'volume' | 'seek' | null; base: number; value: number } | null>(null);
  /** The browser still sends a click after a drag; and mouse clicks must not act like taps. */
  const lastPointer = useRef<{ touch: boolean; dragged: boolean }>({ touch: isMobile, dragged: false });

  const onPointerDown = (e: ReactPointerEvent<HTMLVideoElement>) => {
    const touch = e.pointerType !== 'mouse';
    lastPointer.current = { touch, dragged: false };
    // A second finger, or a swipe that starts on the system bars, is not ours.
    const nearSystemBars = e.clientY < 32 || e.clientY > window.innerHeight - 32;
    drag.current = touch && e.isPrimary && !nearSystemBars ? { id: e.pointerId, x: e.clientX, y: e.clientY, kind: null, base: 0, value: 0 } : null;
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLVideoElement>) => {
    const d = drag.current;
    const v = videoRef.current;
    if (!d || !v || d.id !== e.pointerId) return;
    const { width, height, left } = e.currentTarget.getBoundingClientRect();
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.kind) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < DRAG_THRESHOLD) return;
      const x = (d.x - left) / width;
      if (Math.abs(dx) > Math.abs(dy)) d.kind = prefs.gestureHorizontalSeek && Number.isFinite(v.duration) ? 'seek' : null;
      else if (x < 0.4) d.kind = prefs.gestureBrightness ? 'brightness' : null;
      else if (x > 0.6) d.kind = prefs.gestureVolume ? 'volume' : null;
      lastPointer.current.dragged = true;
      if (!d.kind) {
        drag.current = null;
        return;
      }
      d.base = d.kind === 'seek' ? v.currentTime : d.kind === 'brightness' ? brightness : muted ? 0 : volume;
      e.currentTarget.setPointerCapture(e.pointerId);
    }
    if (d.kind === 'seek') {
      d.value = Math.max(0, Math.min(v.duration - 0.5, d.base + (dx / width) * SWIPE_SEEK_SECS));
      setGesture({ kind: 'seek', from: d.base, to: d.value });
      return;
    }
    // 70 % of the height covers the whole range: no need to reach both edges.
    d.value = Math.max(0, Math.min(1, d.base - dy / (height * 0.7)));
    setGesture({ kind: d.kind, value: d.value });
    if (d.kind === 'brightness') setBrightness(d.value);
    else {
      setVolume(d.value);
      setMuted(false);
    }
  };

  const endDrag = (commit: boolean) => {
    const d = drag.current;
    drag.current = null;
    if (!d?.kind) return;
    setGesture(null);
    if (d.kind === 'seek' && commit) seekTo(d.value);
    if (d.kind === 'brightness' && prefs.playerRememberBrightness) storeBrightness(d.value);
  };

  const onVideoClick = (e: ReactMouseEvent<HTMLVideoElement>) => {
    const { touch, dragged } = lastPointer.current;
    if (dragged) return;
    if (!touch) {
      togglePlay();
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    const side: -1 | 1 = x < 0.5 ? -1 : 1;
    const now = Date.now();
    const prev = lastTap.current;
    lastTap.current = { t: now, side };
    const jump = prefs.gestureDoubleTapSec;
    if (jump > 0 && prev && now - prev.t < 300 && prev.side === side && (x < 0.38 || x > 0.62)) {
      seekBy(side * jump);
      // Further taps on the same side add up, like in Aniyomi.
      setSeekFlash((f) => ({ side, secs: (f?.side === side ? f.secs : 0) + jump, nonce: now }));
      return;
    }
    if (controlsVisible) {
      window.clearTimeout(hideTimer.current);
      setControlsVisible(false);
    } else {
      poke();
    }
  };
  useEffect(() => {
    if (!seekFlash) return;
    const t = window.setTimeout(() => setSeekFlash(null), 650);
    return () => window.clearTimeout(t);
  }, [seekFlash]);

  /* ───── Media keys and headset buttons ───── */
  useEffect(() => {
    const ms = navigator.mediaSession;
    if (!ms || !prefs.gestureMediaControls || wantsNative) return;
    if (typeof MediaMetadata !== 'undefined') ms.metadata = new MediaMetadata({ title: episode?.name, artist: media.title });
    const handlers: Array<[MediaSessionAction, () => void]> = [
      ['play', () => void videoRef.current?.play().catch(() => undefined)],
      ['pause', () => videoRef.current?.pause()],
      ['previoustrack', () => goEpisode(-1)],
      ['nexttrack', () => goEpisode(1)],
    ];
    handlers.forEach(([action, run]) => ms.setActionHandler(action, run));
    return () => {
      handlers.forEach(([action]) => ms.setActionHandler(action, null));
      ms.metadata = null;
    };
  }, [prefs.gestureMediaControls, wantsNative, episode, media.title, goEpisode]);

  /* ───── Keyboard ───── */
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = isTypingTarget(e.target) && (e.target as HTMLInputElement).type !== 'range';
      if (sheet || typing || e.ctrlKey || e.metaKey || e.altKey) return;
      if (wantsNative) {
        if (e.key === 'Escape') close();
        return;
      }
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
        case 'Tab':
          // Shows the controls, which are out of reach while hidden.
          break;
        case 'Escape':
          if (drawer) setDrawer(false);
          else if (document.fullscreenElement) exitFullscreen();
          else close();
          break;
        default:
          return;
      }
      poke();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [togglePlay, seekBy, skipIntro, toggleFullscreen, exitFullscreen, goEpisode, close, poke, sheet, wantsNative, drawer, muted, setMuted, volume, setVolume, subIdx, subUrls.length]);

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
    setTime(seeker.position());
    const d = v.duration;
    if (!Number.isFinite(d) || d <= 0) return;
    if (!completedRef.current && isWatched(v.currentTime, d, watchedPercent)) {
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
    if (prefs.playerAutoNext && epIdx < items.length - 1) setAutoNextIn(5);
  };

  const onVideoError = () => {
    const v = videoRef.current;
    if (!v?.error || !source) return;
    if (looksLikeHls(source.url, source.isHls) && Hls.isSupported()) return; // handled by hls.js
    const codes: Record<number, string> = { 1: 'Reproducción abortada', 2: 'Error de red', 3: 'Error de decodificación', 4: 'Formato no soportado' };
    videoFailed('player.stream_failed', codes[v.error.code] ?? 'Error de video', { step: `code ${v.error.code}` }, v.error.message || undefined);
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

  const ready = Boolean(source) && !playError && !listError && autoNextIn === null;
  const canSkipIntro = ready && !wantsNative && offersSkipIntro(time, duration, skipSecs, skippedAt);
  const [introPeek, setIntroPeek] = useState(false);
  const inIntro = canSkipIntro && time > 3;
  useEffect(() => {
    setIntroPeek(inIntro);
    if (!inIntro) return;
    const t = window.setTimeout(() => setIntroPeek(false), INTRO_PEEK_MS);
    return () => window.clearTimeout(t);
  }, [inIntro, epIdx]);
  const overlayButton = 'k-media-bar m3-press rounded-full text-md-on-surface! before:inset-0! after:inset-0!';

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      {...focusProps}
      onMouseMove={isMobile ? undefined : poke}
      onPointerUp={() => {
        const a = document.activeElement;
        if (a instanceof HTMLButtonElement) a.blur();
      }}
      className={cn(
        'k-media k-over-video fixed inset-0 z-50 flex animate-fade-in overflow-hidden bg-black outline-none select-none',
        `k-subs-${prefs.playerSubtitleSize}`,
        prefs.subtitleBold && 'k-subs-bold',
      )}
      style={{ cursor: showControls ? 'default' : 'none' }}
    >
      <div className="relative min-w-0 flex-1">
        <video
          ref={videoRef}
          className="absolute inset-0 h-full w-full touch-none bg-black object-contain"
          playsInline
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={() => endDrag(true)}
          onPointerCancel={() => endDrag(false)}
          onClick={onVideoClick}
          onDoubleClick={() => !lastPointer.current.touch && toggleFullscreen()}
          onPlay={() => setPlaying(true)}
          onPause={() => {
            setPlaying(false);
            saveNow();
          }}
          onWaiting={() => setBuffering(true)}
          onPlaying={() => {
            setBuffering(false);
            seeker.settled();
          }}
          onSeeked={seeker.settled}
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
        {/* The last frame, while WebKitGTK has none to show. */}
        <canvas ref={frameRef} aria-hidden className="pointer-events-none absolute inset-0 h-full w-full bg-black object-contain" style={{ visibility: 'hidden' }} />

        {/* A webview cannot change the backlight: dimming is a veil over the picture, never fully black. */}
        {brightness < 1 && <div className="pointer-events-none absolute inset-0 bg-black" style={{ opacity: (1 - brightness) * 0.85 }} />}

        {/* Center states */}
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          {listLoading ? (
            <div className="flex flex-col items-center gap-4 text-body-medium">
              <Spinner size={40} />
              Buscando servidores…
            </div>
          ) : wantsNative || !ready || gesture ? null : buffering ? (
            <Spinner size={44} />
          ) : showControls && (isMobile || !playing) ? (
            <div className="pointer-events-auto flex items-center gap-8">
              {isMobile && <M3IconButton icon={SkipBack} label="Episodio anterior" className={cn(overlayButton, 'size-14')} onClick={() => goEpisode(-1)} disabled={!hasPrev} />}
              <button
                type="button"
                onClick={() => {
                  togglePlay();
                  poke();
                }}
                // Expressive: round while it offers to play, squircle while playing.
                className={cn('m3-press flex size-20 items-center justify-center bg-md-primary text-md-on-primary', playing ? 'rounded-[28px]' : 'rounded-[40px]')}
                aria-label={playing ? 'Pausar' : 'Reproducir'}
              >
                {playing ? <Pause size={34} fill="currentColor" /> : <Play size={34} fill="currentColor" className="ml-1" />}
              </button>
              {isMobile && <M3IconButton icon={SkipForward} label="Episodio siguiente" className={cn(overlayButton, 'size-14')} onClick={() => goEpisode(1)} disabled={!hasNext} />}
            </div>
          ) : null}
        </div>

        {/* Hidden controls leave the accessibility tree; a screen reader cannot tap the picture. */}
        {!showControls && (
          <button type="button" tabIndex={-1} onClick={poke} className="sr-only top-4 left-4">
            Mostrar controles
          </button>
        )}

        {gesture && <GesturePill gesture={gesture} />}

        {seekFlash && (
          <div
            className={cn(
              'pointer-events-none absolute inset-y-0 flex w-2/5 items-center justify-center bg-white/10',
              seekFlash.side < 0 ? 'left-0 rounded-r-[50%]' : 'right-0 rounded-l-[50%]',
            )}
          >
            <span key={seekFlash.nonce} className="k-media-bar m3-pop flex items-center gap-2 rounded-full px-4 py-2 text-title-medium tabular-nums">
              {seekFlash.side < 0 ? <Rewind size={18} fill="currentColor" /> : <FastForward size={18} fill="currentColor" />}
              {seekFlash.side < 0 ? '−' : '+'}
              {seekFlash.secs} s
            </span>
          </div>
        )}

        {wantsNative && source && !listError && (
          <div className="absolute inset-0 flex items-center justify-center bg-black p-4">
            <div className="flex max-w-md flex-col items-center gap-4 rounded-[28px] bg-md-surface-container px-6 py-8 text-center">
              <MonitorPlay size={40} className="text-md-primary" />
              <p className="text-title-large">{caps ? `Reproduciendo en ${nativeName}` : 'Preparando el reproductor…'}</p>
              <p className="text-body-medium text-md-on-surface-variant">
                {media.title}
                <br />
                {episode?.name}
              </p>
              <p className="text-body-small text-md-on-surface-variant">Al cerrarlo se guarda por dónde ibas{prefs.incognitoMode ? ', salvo en modo incógnito' : ''}.</p>
              <div className="flex flex-wrap justify-center gap-2">
                <M3Button variant="text" onClick={switchToBuiltIn}>
                  Usar el integrado
                </M3Button>
                <M3Button onClick={close}>Volver</M3Button>
              </div>
            </div>
          </div>
        )}

        {(listError || playError) && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/70 p-4">
            <div className="flex max-w-md flex-col items-center gap-4 rounded-[28px] bg-md-surface-container px-6 py-8 text-center">
              <p className="text-title-large">{listError ? 'No hay video disponible' : 'No se pudo reproducir este servidor'}</p>
              <p className="text-body-medium break-words text-md-on-surface-variant">{listError || playError}</p>
              <div className="flex flex-wrap justify-center gap-2">
                <M3Button variant="text" onClick={close}>
                  Salir
                </M3Button>
                <M3Button
                  variant={playError && srcIdx < sources.length - 1 ? 'outlined' : 'filled'}
                  icon={RotateCcw}
                  onClick={() => {
                    if (listError) setListReload((k) => k + 1);
                    else setAttachKey((k) => k + 1);
                  }}
                >
                  Reintentar
                </M3Button>
                {playError && srcIdx < sources.length - 1 && (
                  <M3Button icon={Server} onClick={() => switchSource(srcIdx + 1)}>
                    Probar otro servidor
                  </M3Button>
                )}
              </div>
            </div>
          </div>
        )}

        {canSkipIntro && (showControls || introPeek) && !gesture && (
          <button
            type="button"
            onClick={skipIntro}
            title="Saltar intro (S)"
            className={cn(
              'm3-press m3-pop absolute right-[max(16px,var(--safe-right))] flex h-14 items-center gap-2 rounded-2xl bg-md-primary px-5 text-label-large text-md-on-primary shadow-float',
              showControls ? 'bottom-[calc(var(--safe-bottom)+128px)]' : 'bottom-[calc(var(--safe-bottom)+32px)]',
            )}
          >
            <FastForward size={20} fill="currentColor" />+{skipSecs}s Saltar intro
          </button>
        )}

        {autoNextIn !== null && hasNext && (
          <div
            className={cn(
              'absolute bottom-[calc(var(--safe-bottom)+128px)] flex animate-slide-in-right flex-col gap-3 rounded-[28px] bg-md-surface-container p-5 shadow-float',
              isMobile ? 'inset-x-4' : 'right-6 w-[340px]',
            )}
          >
            <span className="text-label-large text-md-primary">Siguiente episodio en {autoNextIn} s</span>
            <span className="truncate text-title-medium">{items[epIdx + 1].name}</span>
            <div className="flex justify-end gap-2">
              <M3Button variant="text" onClick={() => setAutoNextIn(null)}>
                Cancelar
              </M3Button>
              <M3Button icon={SkipForward} onClick={() => setAutoNextIn(0)}>
                Reproducir
              </M3Button>
            </div>
          </div>
        )}

        {/* Top bar */}
        <header
          inert={!showControls}
          className={cn(
            'absolute inset-x-0 top-0 flex items-center bg-gradient-to-b from-black/85 via-black/50 to-transparent pt-[calc(var(--safe-top)+4px)] pr-[max(4px,var(--safe-right))] pb-10 pl-[max(4px,var(--safe-left))] transition-[translate,opacity] duration-300 ease-m3-standard',
            !showControls && '-translate-y-4 opacity-0',
          )}
        >
          <M3IconButton icon={IconArrowBack} label="Cerrar reproductor (Esc)" {...LEAVE_BUTTON} onClick={close} className="text-md-on-surface!" />
          <div className="flex min-w-0 flex-1 flex-col px-1">
            <span className="truncate text-title-medium">{media.title}</span>
            <span className="flex min-w-0 items-center gap-1.5 text-body-small text-md-on-surface-variant">
              {prefs.incognitoMode && <Glasses size={14} aria-label="Modo incógnito: no se guarda el progreso" className="shrink-0 text-md-primary" />}
              <span className="truncate">{episode?.name}</span>
            </span>
          </div>
          {caps?.available && !wantsNative && source && (
            <M3IconButton icon={MonitorPlay} label={`Abrir en ${nativeName}`} onClick={switchToNative} className="text-md-on-surface!" />
          )}
          <M3IconButton icon={ListVideo} label="Episodios" active={drawer} aria-expanded={drawer} onClick={() => setDrawer(!drawer)} className={drawer ? undefined : 'text-md-on-surface!'} />
        </header>

        {/* Bottom controls */}
        <div
          inert={!showControls || wantsNative}
          className={cn(
            'absolute inset-x-0 bottom-0 flex flex-col bg-gradient-to-t from-black/90 via-black/60 to-transparent pt-12 pr-[max(12px,var(--safe-right))] pb-[calc(var(--safe-bottom)+8px)] pl-[max(12px,var(--safe-left))] transition-[translate,opacity] duration-300 ease-m3-standard',
            (!showControls || wantsNative) && 'translate-y-4 opacity-0',
            wantsNative && 'invisible',
          )}
        >
          <div className="flex items-center gap-3 px-1 text-label-large tabular-nums">
            <span>{formatTime(time)}</span>
            <div className="min-w-0 flex-1">
              <SeekBar time={time} duration={duration} buffered={bufferedEnd} onSeek={seekTo} />
            </div>
            <span className="text-md-on-surface-variant">{formatTime(duration)}</span>
          </div>
          <div className="flex items-center">
            {!isMobile && (
              <>
                <M3IconButton icon={playing ? Pause : Play} label={playing ? 'Pausar (Espacio)' : 'Reproducir (Espacio)'} onClick={togglePlay} className="text-md-on-surface!" />
                <M3IconButton icon={SkipBack} label="Episodio anterior (P)" onClick={() => goEpisode(-1)} disabled={!hasPrev} className="text-md-on-surface!" />
                <M3IconButton icon={SkipForward} label="Episodio siguiente (N)" onClick={() => goEpisode(1)} disabled={!hasNext} className="text-md-on-surface!" />
                <M3IconButton icon={VolumeIcon} label={muted ? 'Activar sonido (M)' : 'Silenciar (M)'} onClick={() => setMuted(!muted)} className="text-md-on-surface!" />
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
                  className="k-range w-24"
                  style={{ '--fill': `${(muted ? 0 : volume) * 100}%` } as CSSProperties}
                  aria-label="Volumen"
                />
              </>
            )}
            <div className="flex-1" />
            <SheetButton icon={Server} label={source?.quality || 'Servidor'} title="Servidor y calidad" disabled={!sources.length} onClick={() => setSheet('server')} />
            <SheetButton
              icon={Captions}
              label={subIdx >= 0 && subs[subIdx] ? subs[subIdx].lang.toUpperCase() : 'No'}
              title="Subtítulos (C)"
              disabled={!subs.length}
              onClick={() => setSheet('subs')}
            />
            <SheetButton icon={Gauge} label={`${rate}x`} title="Velocidad" onClick={() => setSheet('speed')} />
            <M3IconButton icon={isFullscreen ? Minimize : Maximize} label="Pantalla completa (F)" onClick={toggleFullscreen} className="text-md-on-surface!" />
          </div>
        </div>
      </div>

      <M3BottomSheet open={sheet !== null} onClose={() => setSheet(null)} ariaLabel="Opciones de reproducción">
        <M3Tabs<SheetTab>
          ariaLabel="Opciones de reproducción"
          value={sheet ?? 'server'}
          onChange={setSheet}
          tabs={[
            { id: 'server', label: 'Servidor' },
            { id: 'subs', label: 'Subtítulos' },
            { id: 'speed', label: 'Velocidad' },
          ]}
          className="bg-transparent"
        />
        {sheet === 'server' &&
          groupedSources.map(([server, list]) => (
            <div key={server}>
              <M3SectionHeader>{server}</M3SectionHeader>
              {list.map(({ s, i }) => (
                <OptionRow key={`${s.url}-${i}`} title={s.quality || `Opción ${i + 1}`} meta={looksLikeHls(s.url, s.isHls) ? 'HLS' : 'MP4'} selected={srcIdx === i} onClick={() => switchSource(i)} />
              ))}
            </div>
          ))}
        {sheet === 'subs' && (
          <>
            <OptionRow title="Desactivados" selected={subIdx === -1} onClick={() => setSubIdx(-1)} />
            {subs.map((t, i) => (
              <OptionRow key={`${t.url}-${i}`} title={t.label} meta={t.lang.toUpperCase()} selected={subIdx === i} onClick={() => setSubIdx(i)} />
            ))}
            {!subs.length && <p className="px-4 py-3 text-body-medium text-md-on-surface-variant">Este servidor no ofrece subtítulos aparte.</p>}
          </>
        )}
        {sheet === 'speed' && (
          <div role="group" aria-label="Velocidad" className="flex flex-wrap gap-2 px-6 py-5">
            {PLAYER_SPEEDS.map((v) => (
              <M3Chip key={v} selected={rate === v} onClick={() => setRate(v)}>
                {v === 1 ? 'Normal' : `${v}x`}
              </M3Chip>
            ))}
          </div>
        )}
      </M3BottomSheet>

      {/* Episode drawer */}
      {drawer && (
        <aside
          aria-label="Episodios"
          className={cn(
            'flex animate-slide-in-right flex-col bg-md-surface-container pt-(--safe-top) pr-(--safe-right) pb-(--safe-bottom)',
            isMobile ? 'absolute inset-y-0 right-0 z-10 w-[86%] max-w-[380px] rounded-l-[28px] shadow-float' : 'w-[360px] shrink-0',
          )}
        >
          <div className="flex h-16 shrink-0 items-center justify-between pr-1 pl-5">
            <span className="text-title-large">Episodios</span>
            <M3IconButton icon={IconClose} label="Cerrar" onClick={() => setDrawer(false)} />
          </div>
          <EpisodeList
            items={items}
            current={epIdx}
            progress={progressMap}
            onPick={(i) => {
              goEpisode(i - epIdx);
              if (isMobile) setDrawer(false);
            }}
          />
        </aside>
      )}
    </div>
  );
}

/** Live value of a drag. Brightness and volume sit on the side opposite to the finger. */
function GesturePill({ gesture }: { gesture: { kind: 'brightness' | 'volume'; value: number } | { kind: 'seek'; from: number; to: number } }) {
  if (gesture.kind === 'seek') {
    const delta = Math.round(gesture.to - gesture.from);
    return (
      <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
        <span className="k-media-bar flex items-baseline gap-3 rounded-full px-6 py-3 text-title-large tabular-nums">
          {formatTime(gesture.to)}
          <span className="text-title-medium text-md-primary">
            {delta < 0 ? '−' : '+'}
            {Math.abs(delta)} s
          </span>
        </span>
      </div>
    );
  }
  const Icon = gesture.kind === 'brightness' ? SunMedium : gesture.value === 0 ? VolumeX : gesture.value < 0.5 ? Volume1 : Volume2;
  const percent = Math.round(gesture.value * 100);
  return (
    <div
      role="status"
      aria-label={`${gesture.kind === 'brightness' ? 'Brillo' : 'Volumen'} ${percent} %`}
      className={cn('pointer-events-none absolute inset-y-0 flex items-center', gesture.kind === 'brightness' ? 'right-8' : 'left-8')}
    >
      <div className="k-media-bar flex h-52 max-h-[70vh] w-14 flex-col items-center gap-3 rounded-full py-4">
        <span className="text-label-large tabular-nums">{percent}</span>
        <div className="relative w-4 flex-1 overflow-hidden rounded-full bg-md-primary/28">
          <div className="absolute inset-x-0 bottom-0 bg-md-primary" style={{ height: `${percent}%` }} />
        </div>
        <Icon size={22} />
      </div>
    </div>
  );
}

function OptionRow({ title, meta, selected, onClick }: { title: string; meta?: string; selected: boolean; onClick: () => void }) {
  return (
    <M3ListItem
      title={title}
      selected={selected}
      onClick={onClick}
      trailing={
        <span className="flex items-center gap-3">
          {meta}
          <span className="flex size-5">{selected && <IconCheck size={20} className="text-md-primary" />}</span>
        </span>
      }
    />
  );
}

function SheetButton({ icon: Icon, label, title, disabled, onClick }: { icon: typeof Gauge; label: string; title: string; disabled?: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      title={title}
      aria-label={`${title}: ${label}`}
      aria-haspopup="dialog"
      disabled={disabled}
      onClick={onClick}
      className="m3-state-layer flex h-12 min-w-0 items-center gap-1.5 rounded-full px-3 text-label-large disabled:opacity-38"
    >
      <Icon size={20} className="shrink-0" />
      <span className="max-w-24 truncate">{label}</span>
    </button>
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
              'flex min-h-14 w-full items-center gap-3 rounded-2xl px-3 py-2 text-left transition-colors',
              active ? 'bg-md-primary text-md-on-primary' : 'hover:bg-white/5',
            )}
          >
            <span className={cn('w-9 shrink-0 text-title-medium tabular-nums', !active && 'text-md-on-surface-variant')}>
              {ep.number >= 0 ? formatNumber(ep.number) : i + 1}
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="truncate text-body-medium">{ep.name}</span>
              {p && !p.completed && ratio > 0 && (
                <span className="h-1 overflow-hidden rounded-full bg-current/20">
                  <span className="block h-full rounded-full bg-current" style={{ width: `${ratio * 100}%` }} />
                </span>
              )}
            </span>
            {p?.completed && <CircleCheck size={18} aria-label="Visto" className="shrink-0" />}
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
}: {
  time: number;
  duration: number;
  buffered: number;
  onSeek: (t: number) => void;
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
      // The arrow keys already seek from anywhere in the player.
      role="slider"
      tabIndex={0}
      aria-label="Posición"
      aria-valuemin={0}
      aria-valuemax={valid ? Math.round(duration) : 0}
      aria-valuenow={valid ? Math.round(shown * duration) : 0}
      aria-valuetext={valid ? `${formatTime(shown * duration)} de ${formatTime(duration)}` : 'Sin cargar'}
      aria-disabled={!valid}
      className="relative flex h-10 cursor-pointer touch-none items-center"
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
        if (e.pointerType !== 'mouse') setHover(null);
      }}
      onPointerCancel={() => {
        setDrag(null);
        setHover(null);
      }}
      onPointerLeave={() => setHover(null)}
    >
      <div className="relative h-2 w-full overflow-hidden rounded-full bg-white/20">
        <div className="absolute inset-y-0 left-0 bg-white/25" style={{ width: `${valid ? Math.min(1, buffered / duration) * 100 : 0}%` }} />
        <div className="absolute inset-y-0 left-0 bg-md-primary" style={{ width: `${shown * 100}%` }} />
      </div>
      <div
        className={cn('m3-spring absolute w-1 -translate-x-1/2 rounded-full bg-md-primary shadow-[0_0_0_3px_rgb(0_0_0/0.55)] transition-[height]', drag !== null ? 'h-5' : 'h-7')}
        style={{ left: `${shown * 100}%` }}
      />
      {hover !== null && valid && (
        <div
          className="k-media-bar pointer-events-none absolute bottom-10 -translate-x-1/2 rounded-full px-3 py-1 text-label-large tabular-nums"
          style={{ left: `${hover * 100}%` }}
        >
          {formatTime(hover * duration)}
        </div>
      )}
    </div>
  );
}

/** Minimal SRT → VTT body conversion (timestamps use '.' instead of ','). */
function srtToVtt(srt: string): string {
  return srt.replace(/\r/g, '').replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
}
