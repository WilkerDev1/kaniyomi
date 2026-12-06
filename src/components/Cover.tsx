import { useState } from 'react';
import { useApp } from '@/context/AppContext';
import { cn } from '@/lib/cn';
import { hashHue } from '@/lib/format';
import { CrabMark } from './ui';

interface CoverProps {
  url?: string;
  headers?: Record<string, string>;
  sourceId?: string;
  title: string;
  className?: string;
  imgClassName?: string;
  eager?: boolean;
}

/** Proxied cover image with a crafted typographic fallback. */
export function Cover({ url, headers, sourceId, title, className, imgClassName }: CoverProps) {
  const { imageUrl, isDesktop, appInfo } = useApp();
  // On desktop, wait until proxyBaseUrl is known before firing the first <img> request
  // so covers never fail on render 1 with an unproxied direct URL.
  const proxyReady = !isDesktop || Boolean(appInfo?.proxyBaseUrl);
  const resolvedSrc = url && proxyReady ? imageUrl(url, headers, sourceId) : '';

  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [prevSrc, setPrevSrc] = useState(resolvedSrc);
  // Reset during render whenever the final proxied src changes.
  if (resolvedSrc !== prevSrc) {
    setPrevSrc(resolvedSrc);
    setFailed(false);
    setLoaded(false);
  }

  const src = !failed ? resolvedSrc : '';
  const hasPosition = /\b(absolute|fixed|sticky|relative)\b/.test(className ?? '');

  return (
    <div className={cn(!hasPosition && 'relative', 'overflow-hidden bg-card', className)}>
      {(!src || !loaded) && <CoverFallback title={title} loading={Boolean(src) && !loaded} />}
      {src && (
        <img
          src={src}
          alt=""
          loading="eager"
          decoding="async"
          draggable={false}
          ref={(el) => {
            if (el?.complete && el.naturalWidth > 0 && !loaded) setLoaded(true);
          }}
          onLoad={() => setLoaded(true)}
          onError={() => setFailed(true)}
          className={cn(
            'absolute inset-0 h-full w-full object-cover',
            imgClassName,
          )}
        />
      )}
    </div>
  );
}

export function CoverFallback({ title, loading }: { title: string; loading?: boolean }) {
  const hue = hashHue(title || 'kaniyomi');
  const initial = (title || '?').trim().charAt(0).toUpperCase();
  return (
    <div
      className="absolute inset-0 flex flex-col justify-between p-3"
      style={{
        background: loading
          ? '#1b1613'
          : `linear-gradient(155deg, hsl(${hue} 28% 17%) 0%, #171412 62%, hsl(${(hue + 30) % 360} 30% 9%) 100%)`,
      }}
    >
      {!loading && (
        <>
          <CrabMark className="size-6 self-end opacity-35 grayscale-[30%]" />
          <span className="font-display text-5xl font-bold leading-none text-bone/[0.14]">{initial}</span>
        </>
      )}
    </div>
  );
}
