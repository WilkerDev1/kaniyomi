import { useEffect, useState } from 'react';
import { useApp } from '@/context/AppContext';
import { cn } from '@/lib/cn';
import { hashHue } from '@/lib/format';
import { initialOf } from '@/lib/text';
import { jitter, normalizeHost, sourceHealth } from '@/lib/sourceHealth';

interface CoverProps {
  url?: string;
  headers?: Record<string, string>;
  sourceId?: string;
  title: string;
  className?: string;
  imgClassName?: string;
  eager?: boolean;
}

/** How long after a failed load a cooldown of its host still explains it: the event may come later. */
const COOLDOWN_GRACE_MS = 5000;

/** Calls `retry` once, shortly after the cooldown that made the image fail ends. Nothing is sent before. */
function useRetryAfterCooldown(url: string | undefined, failed: boolean, retry: () => void) {
  useEffect(() => {
    const host = failed ? normalizeHost(url) : '';
    if (!host) return;
    const failedAt = Date.now();
    let paused = false;
    let timer: number | undefined;
    const check = () => {
      if (sourceHealth.cooldownForHost(host)) {
        paused ||= Date.now() - failedAt < COOLDOWN_GRACE_MS;
        window.clearTimeout(timer); // paused again before the retry: keep waiting
        timer = undefined;
      } else if (paused && timer === undefined) {
        timer = window.setTimeout(retry, jitter(300, 1200));
      }
    };
    check();
    // Fires on `kaniyomi:host-health` and when a cooldown expires.
    const unsubscribe = sourceHealth.subscribe(check);
    return () => {
      unsubscribe();
      window.clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, failed]);
}

/** Proxied cover image with a typographic fallback. */
export function Cover({ url, headers, sourceId, title, className, imgClassName }: CoverProps) {
  const { imageUrl, isDesktop, appInfo } = useApp();
  // On desktop, wait until proxyBaseUrl is known before firing the first <img> request
  // so covers never fail on render 1 with an unproxied direct URL.
  const proxyReady = !isDesktop || Boolean(appInfo?.proxyBaseUrl);
  const resolvedSrc = url && proxyReady ? imageUrl(url, headers, sourceId) : '';

  const [failed, setFailed] = useState(false);
  const [retried, setRetried] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [prevSrc, setPrevSrc] = useState(resolvedSrc);
  // Reset during render whenever the final proxied src changes.
  if (resolvedSrc !== prevSrc) {
    setPrevSrc(resolvedSrc);
    setFailed(false);
    setRetried(false);
    setLoaded(false);
  }
  useRetryAfterCooldown(url, failed && !retried, () => {
    setRetried(true);
    setFailed(false);
  });

  const src = !failed ? resolvedSrc : '';
  // WebKitGTK: adding `relative` next to a caller's `absolute` collapses the box to 0 height.
  const hasPosition = /\b(absolute|fixed|sticky|relative)\b/.test(className ?? '');

  return (
    <div className={cn(!hasPosition && 'relative', 'overflow-hidden bg-md-surface-container-highest', className)}>
      {(!src || !loaded) && <CoverFallback title={title} loading={Boolean(src) && !loaded} />}
      {src && (
        <img
          src={src}
          alt=""
          // `lazy` never fires inside WebKitGTK's nested scrollers.
          loading="eager"
          decoding="async"
          draggable={false}
          ref={(el) => {
            if (el?.complete && el.naturalWidth > 0 && !loaded) setLoaded(true);
          }}
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
          className={cn('absolute inset-0 h-full w-full object-cover', imgClassName)}
        />
      )}
    </div>
  );
}

/** Flat tone derived from the title, so missing covers stay recognizable; plain surface while loading. */
export function CoverFallback({ title, loading }: { title: string; loading?: boolean }) {
  if (loading) return <div className="absolute inset-0 bg-md-surface-container-highest" />;
  const hue = hashHue(title || 'kaniyomi');
  return (
    <div
      className="@container absolute inset-0 flex items-center justify-center"
      style={{ background: `hsl(${hue} 22% 26%)`, color: `hsl(${hue} 40% 78%)` }}
    >
      <span aria-hidden="true" className="text-[42cqw] leading-none font-medium opacity-70 select-none">
        {initialOf(title)}
      </span>
    </div>
  );
}
