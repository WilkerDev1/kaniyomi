import { CircleCheck } from 'lucide-react';
import { cn } from '@/lib/cn';
import { formatPreferredDate, isDarkTheme, type DateFormat, type ThemeMode, type ThemePalette } from '@/lib/preferences';
import { getM3Scheme } from '@/theme/m3Themes';
import { Segmented } from './kit';
import { choice, group, toggle, type ScreenDef, type SettingsCtx } from './model';

const THEMES: Array<{ id: ThemePalette; label: string }> = [
  { id: 'kaniyomi', label: 'Kaniyomi Naranja' },
  { id: 'tachiyomi', label: 'Tachiyomi' },
  { id: 'strawberry', label: 'Strawberry' },
  { id: 'midnight', label: 'Midnight Dusk' },
  { id: 'greenapple', label: 'Green Apple' },
  { id: 'lavender', label: 'Lavender' },
  { id: 'nord', label: 'Nord' },
  { id: 'teal', label: 'Teal' },
  { id: 'monochrome', label: 'Monocromo' },
];

const MODES: Array<{ value: ThemeMode; label: string }> = [
  { value: 'system', label: 'Sistema' },
  { value: 'light', label: 'Claro' },
  { value: 'dark', label: 'Oscuro' },
];

/** Aniyomi's `AppThemePreviewItem`: a miniature of the app painted with that theme's own scheme. */
function ThemeCard({ id, label, selected, dark, amoled, onPick }: { id: ThemePalette; label: string; selected: boolean; dark: boolean; amoled: boolean; onPick: () => void }) {
  const s = getM3Scheme(id, dark, amoled);
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onPick}
      className="flex w-[114px] shrink-0 snap-start flex-col gap-2 rounded-[17px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--md-primary)]"
    >
      <span
        className="flex aspect-[9/16] w-full flex-col overflow-hidden rounded-[17px] border-4"
        style={{ background: s.background, borderColor: selected ? s.primary : s.outlineVariant }}
      >
        <span className="flex h-10 items-center justify-between p-2">
          <span className="h-5 w-[62%] rounded-md" style={{ background: s.onSurface }} />
          {selected && <CircleCheck size={20} style={{ color: s.primary }} />}
        </span>
        <span className="mt-0.5 ml-2 flex aspect-[2/3] w-1/2 items-start rounded-md p-1" style={{ background: s.outlineVariant }}>
          <span className="flex h-4 w-6 overflow-hidden rounded-[5px]">
            <span className="h-full w-3" style={{ background: s.tertiary }} />
            <span className="h-full w-3" style={{ background: s.secondary }} />
          </span>
        </span>
        <span className="mt-auto flex h-8 items-center gap-2 px-2" style={{ background: s.surfaceContainer }}>
          <span className="size-[17px] shrink-0 rounded-full" style={{ background: s.primary }} />
          <span className="h-[17px] flex-1 rounded-md opacity-60" style={{ background: s.onSurface }} />
        </span>
      </span>
      <span className={cn('min-h-9 w-full text-center text-[14px] leading-[18px]', selected ? 'text-[var(--md-on-surface)]' : 'text-[var(--md-on-surface-variant)]')}>
        {label}
      </span>
    </button>
  );
}

function ThemePicker({ ctx }: { ctx: SettingsCtx }) {
  const { prefs, set } = ctx;
  const dark = isDarkTheme(prefs);
  return (
    <div role="radiogroup" aria-label="Tema de la aplicación" className="k-scroll flex snap-x gap-2 overflow-x-auto scroll-px-4 px-4 pt-2 pb-3">
      {THEMES.map((t) => (
        <ThemeCard key={t.id} {...t} dark={dark} amoled={prefs.amoledBlack} selected={prefs.themePalette === t.id} onPick={() => set({ themePalette: t.id })} />
      ))}
    </div>
  );
}

export const appearanceScreen: ScreenDef = {
  id: 'appearance',
  title: 'Apariencia',
  parent: 'main',
  build: (ctx) => {
    const { prefs, set } = ctx;
    const today = Date.now();
    const sample = (dateFormat: DateFormat) => formatPreferredDate(today, { dateFormat, relativeTimestamps: false });
    return [
      group('Tema', [
        {
          kind: 'custom',
          title: 'Modo del tema',
          keywords: 'sistema claro oscuro noche día',
          render: () => (
            <div className="px-4 py-2">
              <Segmented label="Modo del tema" options={MODES} value={prefs.themeMode} onSelect={(themeMode) => set({ themeMode })} />
            </div>
          ),
        },
        {
          kind: 'custom',
          title: 'Tema de la aplicación',
          keywords: `color paleta ${THEMES.map((t) => t.label).join(' ')}`,
          render: () => <ThemePicker ctx={ctx} />,
        },
        toggle(ctx, 'amoledBlack', 'Modo oscuro puro (AMOLED)', isDarkTheme(prefs) ? undefined : 'Se aplica cuando el tema es oscuro.', { keywords: 'negro puro' }),
      ]),
      group('Visualización', [
        choice(ctx, 'dateFormat', 'Formato de fecha', [
          { value: 'relative', label: `Predeterminado (${sample('relative')})` },
          { value: 'dd/MM/yy', label: `dd/MM/yy (${sample('dd/MM/yy')})` },
          { value: 'MM/dd/yy', label: `MM/dd/yy (${sample('MM/dd/yy')})` },
          { value: 'yyyy-MM-dd', label: `yyyy-MM-dd (${sample('yyyy-MM-dd')})` },
        ]),
        toggle(ctx, 'relativeTimestamps', 'Marcas de tiempo relativas', `«Hoy» en vez de «${sample(prefs.dateFormat)}»`),
        toggle(ctx, 'showCoverBadges', 'Insignias de tipo y fuente en las portadas'),
        toggle(ctx, 'reducedMotion', 'Reducir animaciones', 'Desactiva las transiciones de la interfaz.'),
      ]),
    ];
  },
};
