/**
 * Declarative settings, like Aniyomi's `SearchableSettings.getPreferences()`: every screen is a
 * pure `build(ctx)` that returns its items. The same list is rendered and searched, so a
 * preference cannot exist on screen without being findable.
 */
import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';
import type { LucideIcon } from 'lucide-react';
import type { AppSettings } from '@shared/types';
import type { useApp } from '@/context/AppContext';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import type { Preferences } from '@/lib/preferences';
import { ChoiceDialog, GroupHeader, InfoRow, Row, SliderRow, Spinner, SwitchRow, TextDialog } from './kit';

export type SettingsSection =
  | 'main'
  | 'appearance'
  | 'library'
  | 'categories'
  | 'reader'
  | 'player'
  | 'player-internal'
  | 'player-gestures'
  | 'player-decoder'
  | 'player-subtitles'
  | 'player-audio'
  | 'player-buttons'
  | 'player-scripts'
  | 'player-advanced'
  | 'downloads'
  | 'download-queue'
  | 'tracking'
  | 'sync'
  | 'profile'
  | 'browse'
  | 'migration'
  | 'data'
  | 'security'
  | 'advanced'
  | 'about'
  | 'licenses';

export interface SettingsCtx {
  prefs: Preferences;
  set: (patch: Partial<Preferences>) => void;
  /** Backend settings; null until they load. */
  settings: AppSettings | null;
  /** Saves backend settings (and their local mirror when they have one). */
  save: (patch: Partial<AppSettings>, message?: string) => Promise<void>;
  app: ReturnType<typeof useApp>;
  /** Names of the library categories, «Por defecto» first. */
  categories: string[];
  open: (section: SettingsSection) => void;
}

export type BooleanPref = { [K in keyof Preferences]: Preferences[K] extends boolean ? K : never }[keyof Preferences];

interface Base {
  title: string;
  subtitle?: string;
  icon?: LucideIcon;
  /** Extra words for the search. */
  keywords?: string;
}
export interface SwitchItem extends Base {
  kind: 'switch';
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
}
export interface ListItem extends Base {
  kind: 'list';
  value: string;
  options: ReadonlyArray<{ value: string; label: string; hint?: string }>;
  onPick: (v: string) => void;
  disabled?: boolean;
}
export interface SliderItem extends Base {
  kind: 'slider';
  value: number;
  min: number;
  max: number;
  step?: number;
  format: (v: number) => string;
  onChange: (v: number) => void;
}
export interface TextItem extends Base {
  kind: 'text';
  value: string;
  onSave: (v: string) => void;
  info?: string;
  placeholder?: string;
  multiline?: boolean;
  mono?: boolean;
  numeric?: boolean;
  resetTo?: string;
  validate?: (v: string) => string | null;
  disabled?: boolean;
}
export interface ActionItem extends Base {
  kind: 'action';
  onClick: () => void;
  busy?: boolean;
  danger?: boolean;
  disabled?: boolean;
}
export interface CustomItem extends Base {
  kind: 'custom';
  render: () => ReactNode;
}
export interface InfoItem {
  kind: 'info';
  text: ReactNode;
}
/** Decoration without a preference behind it (logo, links): rendered, never searched. */
export interface DecorItem {
  kind: 'decor';
  render: () => ReactNode;
}
export type Item = SwitchItem | ListItem | SliderItem | TextItem | ActionItem | CustomItem | InfoItem | DecorItem;
export interface Group {
  kind: 'group';
  title: string;
  items: Array<Item | null>;
}
export type Entry = Item | Group | null;

export interface ScreenDef {
  id: SettingsSection;
  title: string;
  /** Screen that «Atrás» returns to when there is no history. */
  parent: SettingsSection;
  build: (ctx: SettingsCtx) => Entry[];
}

/* ───────────── builders ───────────── */

export function toggle(ctx: SettingsCtx, key: BooleanPref, title: string, subtitle?: string, extra?: Partial<SwitchItem>): SwitchItem {
  return { kind: 'switch', title, subtitle, checked: ctx.prefs[key], onChange: (v) => ctx.set({ [key]: v }), ...extra };
}

type StringPref = { [K in keyof Preferences]: Preferences[K] extends string ? K : never }[keyof Preferences];

export function choice<K extends StringPref>(
  ctx: SettingsCtx,
  key: K,
  title: string,
  options: ReadonlyArray<{ value: Preferences[K] & string; label: string; hint?: string }>,
  extra?: Partial<ListItem>,
): ListItem {
  return { kind: 'list', title, value: ctx.prefs[key], options, onPick: (v) => ctx.set({ [key]: v } as Partial<Preferences>), ...extra };
}

type NumberPref = { [K in keyof Preferences]: Preferences[K] extends number ? K : never }[keyof Preferences];

/** A numeric preference picked from a fixed list. */
export function numberChoice(
  ctx: SettingsCtx,
  key: NumberPref,
  title: string,
  values: readonly number[],
  label: (v: number) => string,
  extra?: Partial<ListItem>,
): ListItem {
  const current = ctx.prefs[key];
  const all = values.includes(current) ? values : [...values, current].sort((a, b) => a - b);
  return {
    kind: 'list',
    title,
    value: String(current),
    options: all.map((v) => ({ value: String(v), label: label(v) })),
    onPick: (v) => ctx.set({ [key]: Number(v) } as Partial<Preferences>),
    ...extra,
  };
}

export const group = (title: string, items: Array<Item | null>): Group => ({ kind: 'group', title, items });

/* ───────────── renderer ───────────── */

function ItemView({ item }: { item: Item }) {
  const [open, setOpen] = useState(false);
  useBackHandler(open, BACK_PRIORITY.MODAL, () => {
    setOpen(false);
    return true;
  });
  switch (item.kind) {
    case 'info':
      return <InfoRow>{item.text}</InfoRow>;
    case 'custom':
    case 'decor':
      return <>{item.render()}</>;
    case 'switch':
      return <SwitchRow {...item} />;
    case 'slider':
      return <SliderRow {...item} />;
    case 'action':
      return (
        <Row
          title={item.title}
          subtitle={item.subtitle}
          icon={item.icon}
          danger={item.danger}
          disabled={item.disabled || item.busy}
          onClick={item.onClick}
          trailing={item.busy ? <Spinner /> : undefined}
        />
      );
    case 'list': {
      const label = item.options.find((o) => o.value === item.value)?.label ?? item.value;
      return (
        <>
          <Row
            title={item.title}
            subtitle={item.subtitle ? `${label}\n${item.subtitle}` : label}
            icon={item.icon}
            disabled={item.disabled}
            onClick={() => setOpen(true)}
          />
          {open && <ChoiceDialog title={item.title} value={item.value} options={item.options} onPick={item.onPick} onClose={() => setOpen(false)} />}
        </>
      );
    }
    case 'text':
      return (
        <>
          <Row title={item.title} subtitle={item.subtitle ?? (item.value || 'Sin definir')} icon={item.icon} disabled={item.disabled} onClick={() => setOpen(true)} />
          {open && <TextDialog {...item} onClose={() => setOpen(false)} />}
        </>
      );
  }
}

/** Scrolls to the row picked in the search and flashes it, as Aniyomi does. */
function Highlightable({ active, children }: { active: boolean; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!active || !el) return;
    el.scrollIntoView({ block: 'center' });
    const glow = 'color-mix(in srgb, var(--md-primary) 18%, transparent)';
    const anim = el.animate([{ background: 'transparent' }, { background: glow }, { background: 'transparent' }], { duration: 700, iterations: 3, delay: 200 });
    return () => anim.cancel();
  }, [active]);
  return <div ref={ref}>{children}</div>;
}

export function Entries({ entries, highlight }: { entries: Entry[]; highlight?: string | null }) {
  const row = (item: Item | null, key: string) => {
    if (!item) return null;
    if (item.kind === 'info' || item.kind === 'decor') return <ItemView key={key} item={item} />;
    return (
      <Highlightable key={key} active={highlight === item.title}>
        <ItemView item={item} />
      </Highlightable>
    );
  };
  // Keys use the title so a row that appears or disappears does not reset its neighbours.
  const keyOf = (item: Item | null, i: number) => (item && item.kind !== 'info' && item.kind !== 'decor' ? item.title : `static-${i}`);
  return (
    <>
      {entries.map((e, i) =>
        e?.kind === 'group' ? (
          <section key={`group-${e.title}`}>
            <GroupHeader>{e.title}</GroupHeader>
            {e.items.map((item, j) => (
              <Fragment key={keyOf(item, j)}>{row(item, keyOf(item, j))}</Fragment>
            ))}
          </section>
        ) : (
          row(e, keyOf(e, i))
        ),
      )}
    </>
  );
}

/* ───────────── search ───────────── */

export interface SearchHit {
  section: SettingsSection;
  title: string;
  breadcrumb: string;
}

const fold = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();

/** Every word must appear in the title, the description, the current value or the keywords. */
export function searchSettings(screens: readonly ScreenDef[], ctx: SettingsCtx, query: string): SearchHit[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const titleOf = (id: SettingsSection) => screens.find((s) => s.id === id)?.title;
  const hits: Array<SearchHit & { rank: number }> = [];
  for (const screen of screens) {
    const trail = [screen.parent !== 'main' ? titleOf(screen.parent) : undefined, screen.title].filter((t): t is string => Boolean(t));
    const visit = (item: Item | null, section?: string) => {
      if (!item || item.kind === 'info' || item.kind === 'decor') return;
      const title = fold(item.title);
      const value = item.kind === 'list' ? (item.options.find((o) => o.value === item.value)?.label ?? '') : '';
      const info = item.kind === 'text' ? (item.info ?? '') : '';
      const haystack = fold([item.title, item.subtitle, item.keywords, value, info].filter(Boolean).join(' '));
      if (!words.every((w) => haystack.includes(w))) return;
      const rank = title.startsWith(words[0]) ? 0 : words.every((w) => title.includes(w)) ? 1 : 2;
      hits.push({ section: screen.id, title: item.title, breadcrumb: [...trail, section].filter(Boolean).join(' > '), rank });
    };
    for (const e of screen.build(ctx)) {
      if (e?.kind === 'group') e.items.forEach((item) => visit(item, e.title));
      else visit(e);
    }
  }
  return hits.sort((a, b) => a.rank - b.rank);
}
