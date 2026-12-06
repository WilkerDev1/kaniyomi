/** The subset of Markdown the changelog and our own texts use: headings, lists, bold, code, links. */
import type { ReactNode } from 'react';

const TOKEN = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*\s][^*]*\*|\[[^\]]+\]\([^)]+\))/g;

function inline(text: string): ReactNode[] {
  return text.split(TOKEN).map((part, i) => {
    if (i % 2 === 0) return part;
    if (part.startsWith('**')) {
      return (
        <strong key={i} className="font-medium text-[var(--md-on-surface)]">
          {part.slice(2, -2)}
        </strong>
      );
    }
    if (part.startsWith('`')) {
      return (
        <code key={i} className="font-mono text-[0.92em] break-words">
          {part.slice(1, -1)}
        </code>
      );
    }
    if (part.startsWith('*')) return <em key={i}>{part.slice(1, -1)}</em>;
    return part.slice(1, part.indexOf(']('));
  });
}

export function Markdown({ text }: { text: string }) {
  const blocks: ReactNode[] = [];
  let list: string[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (list.length) {
      blocks.push(
        <ul key={blocks.length} className="flex list-disc flex-col gap-1.5 pl-5">
          {list.map((l, i) => (
            <li key={i}>{inline(l)}</li>
          ))}
        </ul>,
      );
    }
    if (paragraph.length) blocks.push(<p key={blocks.length}>{inline(paragraph.join(' '))}</p>);
    list = [];
    paragraph = [];
  };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    const heading = /^(#{2,4}) (.+)$/.exec(line);
    if (heading) {
      flush();
      const title = heading[2].replace(/^\[([^\]]+)\]/, '$1').replace(' - ', ' · ');
      blocks.push(
        heading[1].length === 2 ? (
          <h3 key={blocks.length} className="pt-3 font-[inherit] text-[18px] leading-6 font-medium tracking-normal text-[var(--md-primary)] first:pt-0">
            {title}
          </h3>
        ) : (
          <h4 key={blocks.length} className="pt-1 font-[inherit] text-[14px] font-medium tracking-normal text-[var(--md-on-surface)]">
            {title}
          </h4>
        ),
      );
    } else if (/^[-*] /.test(line)) {
      if (paragraph.length) flush();
      list.push(line.slice(2));
    } else if (!line || /^\[[^\]]+\]: /.test(line)) {
      flush();
    } else if (list.length && /^\s/.test(raw)) {
      list[list.length - 1] += ` ${line}`;
    } else {
      if (list.length) flush();
      paragraph.push(line);
    }
  }
  flush();
  return <div className="flex flex-col gap-3">{blocks}</div>;
}
