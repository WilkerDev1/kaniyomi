import type { ChapterOrEpisode, LangCode, MediaStatus, MediaType } from '@shared/types';

export function langLabel(lang?: LangCode): string {
  if (!lang) return '—';
  const l = String(lang).toLowerCase();
  if (l === 'all' || l === 'multi') return 'ALL';
  return l.toUpperCase();
}

export function typeLabel(type: MediaType): string {
  return type === 'manga' ? 'Manga' : 'Anime';
}

export function itemNoun(type: MediaType, plural = false): string {
  if (type === 'manga') return plural ? 'Capítulos' : 'Capítulo';
  return plural ? 'Episodios' : 'Episodio';
}

export function itemShort(type: MediaType): string {
  return type === 'manga' ? 'Cap.' : 'Ep.';
}

export function statusLabel(status: MediaStatus | undefined, type: MediaType): string {
  switch (status) {
    case 'ONGOING':
      return type === 'anime' ? 'En emisión' : 'En curso';
    case 'COMPLETED':
      return 'Finalizado';
    case 'LICENSED':
      return 'Licenciado';
    case 'HIATUS':
      return 'En pausa';
    case 'CANCELLED':
      return 'Cancelado';
    default:
      return 'Estado desconocido';
  }
}

export function statusTone(status?: MediaStatus): 'jade' | 'amber' | 'danger' | 'neutral' | 'crab' {
  switch (status) {
    case 'ONGOING':
      return 'crab';
    case 'COMPLETED':
      return 'jade';
    case 'HIATUS':
      return 'amber';
    case 'CANCELLED':
      return 'danger';
    default:
      return 'neutral';
  }
}

/**
 * Accepts seconds or milliseconds timestamps. The limit is the year 2286 in seconds and April 1970 in
 * milliseconds (September 1969 when negative), so only milliseconds in between are misread.
 */
export function normalizeTs(ts: number): number {
  return Math.abs(ts) < 1e10 ? ts * 1000 : ts;
}

const dateFmt = new Intl.DateTimeFormat('es', { day: '2-digit', month: 'short', year: 'numeric' });
const timeFmt = new Intl.DateTimeFormat('es', { hour: '2-digit', minute: '2-digit' });
const rtf = new Intl.RelativeTimeFormat('es', { numeric: 'auto' });

let preferredDate = (ts: number): string => dateFmt.format(new Date(normalizeTs(ts)));

/** `preferences.ts` gives «Formato de fecha» here (it needs `normalizeTs`, so it cannot be imported). */
export function setDateFormatter(format: (ts: number) => string): void {
  preferredDate = format;
}

/** A day with the format of Ajustes → Apariencia, never «Hoy». */
export function formatDate(ts?: number): string {
  return ts ? preferredDate(ts) : '';
}

export function formatClock(ts: number): string {
  return timeFmt.format(new Date(normalizeTs(ts)));
}

export function formatRelative(ts: number): string {
  const diff = normalizeTs(ts) - Date.now();
  const abs = Math.abs(diff);
  const min = 60_000;
  const hour = 60 * min;
  const day = 24 * hour;
  if (abs < min) return 'hace un momento';
  if (abs < hour) return rtf.format(Math.round(diff / min), 'minute');
  if (abs < day) return rtf.format(Math.round(diff / hour), 'hour');
  if (abs < 30 * day) return rtf.format(Math.round(diff / day), 'day');
  return formatDate(ts);
}

export function dayBucket(ts: number): string {
  const d = new Date(normalizeTs(ts));
  const today = new Date();
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const delta = Math.round((startOf(today) - startOf(d)) / 86_400_000);
  if (delta === 0) return 'Hoy';
  if (delta === 1) return 'Ayer';
  if (delta < 7) return new Intl.DateTimeFormat('es', { weekday: 'long' }).format(d);
  return formatDate(ts);
}

export function formatTime(totalSeconds: number): string {
  if (!Number.isFinite(totalSeconds) || totalSeconds < 0) return '0:00';
  const s = Math.floor(totalSeconds % 60);
  const m = Math.floor((totalSeconds / 60) % 60);
  const h = Math.floor(totalSeconds / 3600);
  const ss = String(s).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

export function formatNumber(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '?';
  return Number.isInteger(n) ? String(n) : n.toFixed(1).replace(/\.0$/, '');
}

export function formatCount(n: number): string {
  return new Intl.NumberFormat('es').format(n);
}

/**
 * Sort chapters/episodes ascending by number. Sources (Mihon convention) usually
 * return newest-first, so ties fall back to reversed original order.
 */
export function sortItemsAsc(items: ChapterOrEpisode[]): ChapterOrEpisode[] {
  return items
    .map((item, idx) => ({ item, idx }))
    .sort((a, b) => {
      const an = Number.isFinite(a.item.number) ? a.item.number : -1;
      const bn = Number.isFinite(b.item.number) ? b.item.number : -1;
      return an - bn || b.idx - a.idx;
    })
    .map((x) => x.item);
}

export function hashHue(input: string): number {
  let h = 0;
  for (let i = 0; i < input.length; i++) h = (h * 31 + input.charCodeAt(i)) | 0;
  return Math.abs(h) % 360;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}
