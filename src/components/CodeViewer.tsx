import { forwardRef, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { tokenizeLines } from '@/lib/highlight';
import { cn } from '@/lib/cn';

export interface CodeViewerHandle {
  scrollToLine: (line: number) => void;
}

interface CodeViewerProps {
  code: string;
  /** 0-based line indexes to mark with a vermilion gutter dot. */
  markedLines?: Set<number>;
  className?: string;
}

export const CodeViewer = forwardRef<CodeViewerHandle, CodeViewerProps>(function CodeViewer({ code, markedLines, className }, ref) {
  const lines = useMemo(() => tokenizeLines(code), [code]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef<Array<HTMLDivElement | null>>([]);
  const [flash, setFlash] = useState<number | null>(null);

  useImperativeHandle(ref, () => ({
    scrollToLine(line: number) {
      const row = rowRefs.current[line];
      const box = scrollRef.current;
      if (row && box) {
        box.scrollTo({ top: row.offsetTop - 48, behavior: 'smooth' });
        setFlash(line);
        window.setTimeout(() => setFlash((f) => (f === line ? null : f)), 1400);
      }
    },
  }));

  const gutter = String(lines.length).length;

  return (
    <div ref={scrollRef} className={cn('k-scroll relative overflow-auto bg-[#0c0a09] font-mono text-[12.5px] leading-[1.7]', className)}>
      <div className="min-w-max py-3">
        {lines.map((toks, i) => (
          <div
            key={i}
            ref={(el) => {
              rowRefs.current[i] = el;
            }}
            className={cn(
              'k-code-line flex pr-6 transition-colors duration-700',
              flash === i && 'bg-crab/15',
              markedLines?.has(i) && 'bg-crab/[0.04]',
            )}
          >
            <span
              className={cn(
                'sticky left-0 z-[1] flex shrink-0 items-center justify-end gap-1.5 border-r border-line bg-[#0c0a09] pr-3 pl-3 text-right text-faint/70 select-none',
                markedLines?.has(i) && 'text-glow',
              )}
              style={{ width: `${gutter + 3.2}ch` }}
            >
              {markedLines?.has(i) && <span className="size-1.5 rounded-full bg-crab shadow-[0_0_6px_rgb(255_106_26/0.9)]" />}
              {i + 1}
            </span>
            <code className="pl-4 whitespace-pre text-bone/90">
              {toks.length === 0 ? ' ' : toks.map((t, j) => (t.kind === 'plain' ? t.text : <span key={j} className={`tok-${t.kind}`}>{t.text}</span>))}
            </code>
          </div>
        ))}
      </div>
    </div>
  );
});
