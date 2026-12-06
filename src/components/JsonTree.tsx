import { useState } from 'react';
import { ChevronRight, CornerDownLeft } from 'lucide-react';
import { cn } from '@/lib/cn';

interface JsonTreeProps {
  value: unknown;
  /** Called when the user clicks "usar" next to a `url` field. */
  onPickUrl?: (url: string) => void;
  defaultDepth?: number;
}

export function JsonTree({ value, onPickUrl, defaultDepth = 1 }: JsonTreeProps) {
  return (
    <div className="pl-4 font-mono text-[12px] leading-[1.65]">
      <JsonNode value={value} depth={0} defaultDepth={defaultDepth} onPickUrl={onPickUrl} />
    </div>
  );
}

const CHILD_LIMIT = 60;

function JsonNode({
  name,
  value,
  depth,
  defaultDepth,
  onPickUrl,
  last = true,
}: {
  name?: string | number;
  value: unknown;
  depth: number;
  defaultDepth: number;
  onPickUrl?: (url: string) => void;
  last?: boolean;
}) {
  const [open, setOpen] = useState(depth < defaultDepth);
  const [limit, setLimit] = useState(CHILD_LIMIT);
  const isArr = Array.isArray(value);
  const isObj = value !== null && typeof value === 'object';
  const comma = last ? '' : ',';

  const label =
    name !== undefined ? (
      <span className={typeof name === 'number' ? 'text-faint' : 'text-[#8fc7c0]'}>
        {typeof name === 'number' ? name : `"${name}"`}
        <span className="text-faint">: </span>
      </span>
    ) : null;

  if (!isObj) {
    const isUrlField = name === 'url' && typeof value === 'string' && value.length > 0;
    return (
      <div className="group flex items-start gap-1 pl-4">
        <span className="min-w-0 break-all">
          {label}
          <Primitive value={value} />
          <span className="text-faint">{comma}</span>
        </span>
        {isUrlField && onPickUrl && (
          <button
            onClick={() => onPickUrl(value as string)}
            className="ml-1 hidden shrink-0 items-center gap-1 rounded border border-crab/40 px-1.5 text-[10px] text-glow hover:bg-crab/15 group-hover:inline-flex"
            title="Usar esta URL en el siguiente paso"
          >
            <CornerDownLeft size={10} /> usar
          </button>
        )}
      </div>
    );
  }

  const entries: Array<[string | number, unknown]> = isArr
    ? (value as unknown[]).map((v, i) => [i, v])
    : Object.entries(value as Record<string, unknown>);
  const [openB, closeB] = isArr ? ['[', ']'] : ['{', '}'];

  if (entries.length === 0) {
    return (
      <div className="pl-4">
        {label}
        <span className="text-faint">
          {openB}
          {closeB}
          {comma}
        </span>
      </div>
    );
  }

  return (
    <div className={depth === 0 ? '' : 'pl-4'}>
      <button onClick={() => setOpen(!open)} className="-ml-4 flex items-center text-left hover:bg-white/[0.03]">
        <ChevronRight size={12} className={cn('mr-1 text-faint transition-transform', open && 'rotate-90')} />
        {label}
        <span className="text-faint">{openB}</span>
        {!open && (
          <span className="mx-1 rounded bg-white/5 px-1 text-[10.5px] text-muted">
            {isArr ? `${entries.length} elementos` : `${entries.length} claves`}
          </span>
        )}
        {!open && (
          <span className="text-faint">
            {closeB}
            {comma}
          </span>
        )}
      </button>
      {open && (
        <>
          <div className="border-l border-line/70">
            {entries.slice(0, limit).map(([k, v], i) => (
              <JsonNode
                key={String(k)}
                name={k}
                value={v}
                depth={depth + 1}
                defaultDepth={defaultDepth}
                onPickUrl={onPickUrl}
                last={i === Math.min(entries.length, limit) - 1}
              />
            ))}
            {entries.length > limit && (
              <button onClick={() => setLimit(limit + CHILD_LIMIT)} className="pl-4 text-[11px] text-glow hover:text-crab">
                … mostrar {Math.min(CHILD_LIMIT, entries.length - limit)} más de {entries.length - limit}
              </button>
            )}
          </div>
          <span className="text-faint">
            {closeB}
            {comma}
          </span>
        </>
      )}
    </div>
  );
}

function Primitive({ value }: { value: unknown }) {
  if (value === null) return <span className="text-[#c792ea]">null</span>;
  if (value === undefined) return <span className="text-faint">undefined</span>;
  if (typeof value === 'boolean') return <span className="text-[#ff8a4c]">{String(value)}</span>;
  if (typeof value === 'number') return <span className="text-amber">{value}</span>;
  const s = String(value);
  const isLink = /^(https?:)?\/\//.test(s) || s.startsWith('/');
  const shown = s.length > 240 ? `${s.slice(0, 240)}…` : s;
  return (
    <span className={isLink ? 'text-glow' : 'text-[#c9d68f]'} title={s.length > 240 ? s : undefined}>
      "{shown}"
    </span>
  );
}
