import { Cloud } from 'lucide-react';
import type { LangCode } from '@shared/types';
import { api, errorMessage } from '@/lib/api';
import { cn } from '@/lib/cn';
import { formatRelative } from '@/lib/format';
import { Row } from './kit';
import { group, numberChoice, toggle, type ScreenDef, type SettingsCtx } from './model';

const LANGS: Array<{ code: LangCode; label: string }> = [
  { code: 'es', label: 'Español' },
  { code: 'en', label: 'Inglés' },
  { code: 'all', label: 'Multilenguaje' },
  { code: 'ja', label: 'Japonés' },
];

function LanguageChips({ ctx }: { ctx: SettingsCtx }) {
  const langs = ctx.settings?.preferredLangs ?? [];
  const flip = (code: LangCode) => {
    const next = langs.includes(code) ? langs.filter((l) => l !== code) : [...langs, code];
    if (!next.length) ctx.app.toast('Mantén al menos un idioma preferido', 'error');
    else void ctx.save({ preferredLangs: next });
  };
  return (
    <Row title="Idiomas preferidos" subtitle="Ordenan las fuentes de Explorar. El orden en que los eliges marca la prioridad">
      <span role="group" aria-label="Idiomas preferidos" className="flex flex-wrap gap-x-2 gap-y-3 pt-2.5">
        {LANGS.map((l) => {
          const at = langs.indexOf(l.code);
          const on = at >= 0;
          return (
            <button
              key={l.code}
              type="button"
              aria-pressed={on}
              disabled={!ctx.settings}
              onClick={() => flip(l.code)}
              className={cn(
                // `after` stretches the 40px chip to a 48px touch target.
                'relative inline-flex min-h-10 items-center gap-2 rounded-lg border px-3.5 after:absolute after:-inset-x-px after:-inset-y-[5px] text-[14px] font-medium focus-visible:outline-2 focus-visible:outline-[var(--md-primary)] disabled:opacity-40',
                on
                  ? 'border-transparent bg-[var(--md-secondary-container)] text-[var(--md-on-secondary-container)]'
                  : 'border-[var(--md-outline)] text-[var(--md-on-surface-variant)] hover:bg-[var(--md-surface-container)]',
              )}
            >
              {on && <span className="tabular-nums">{at + 1}.</span>}
              {l.label}
            </button>
          );
        })}
      </span>
    </Row>
  );
}

/** Opens the folder the core loads personal extensions from (desktop only). */
export const openExtensionsFolder = (ctx: SettingsCtx) =>
  void api()
    .openExtensionsFolder()
    .catch((e) => ctx.app.toast(`No se pudo abrir la carpeta: ${errorMessage(e)}`, 'error'));

export const browseScreen: ScreenDef = {
  id: 'browse',
  title: 'Explorar',
  parent: 'main',
  build: (ctx) => {
    const { settings, app, prefs, set } = ctx;
    const lastSeen = Math.max(0, ...Object.values(app.extensionHealth).map((h) => h.checkedAt));
    return [
      group('Fuentes', [
        { kind: 'custom', title: 'Idiomas preferidos', subtitle: 'Ordenan las fuentes de Explorar', keywords: LANGS.map((l) => l.label).join(' '), render: () => <LanguageChips ctx={ctx} /> },
        {
          kind: 'slider',
          title: 'Búsqueda global: fuentes a la vez',
          subtitle: 'Más fuentes a la vez, resultados más rápidos y más carga de red',
          value: prefs.globalSearchConcurrent,
          min: 1,
          max: 15,
          format: String,
          onChange: (v) => set({ globalSearchConcurrent: v }),
        },
        {
          kind: 'action',
          title: 'Migración',
          subtitle: 'Datos que se llevan, búsqueda y prioridad de fuentes',
          keywords: 'migrar fuente cambiar copiar',
          onClick: () => ctx.open('migration'),
        },
      ]),
      group('Extensiones', [
        {
          kind: 'action',
          title: 'Repositorios de extensiones',
          subtitle: 'Añade o quita repositorios e instala sus extensiones',
          keywords: 'repo url keiyoushi',
          onClick: () => app.navigate('extensions'),
        },
        { kind: 'action', icon: Cloud, title: 'Puente Suwayomi', subtitle: `${settings?.suwayomiEnabled ? 'Activado' : 'Desactivado'} · En Ajustes → Sincronización`, keywords: 'apk servidor', onClick: () => ctx.open('sync') },
        { kind: 'action', icon: Cloud, title: 'Anime Bridge', subtitle: `${settings?.animeBridgeEnabled ? 'Activado' : 'Desactivado'} · En Ajustes → Sincronización`, keywords: 'apk servidor puente anime aniyomi', onClick: () => ctx.open('sync') },
        toggle(ctx, 'checkExtensionUpdates', 'Buscar actualizaciones de las extensiones'),
        numberChoice(ctx, 'healthProbeMinutes', 'Comprobar el estado de las fuentes', [0, 30, 60, 180], (n) => (n === 0 ? 'Solo manual (recomendado)' : n < 60 ? `Cada ${n} min` : n === 60 ? 'Cada hora' : `Cada ${n / 60} h`), {
          subtitle: 'Kaniyomi ya conoce el estado de cada fuente por tu uso normal, sin enviarle nada extra. Las comprobaciones automáticas añaden peticiones y solo se hacen con la ventana visible',
          keywords: 'ping salud pausa',
        }),
        {
          kind: 'action',
          title: 'Comprobar ahora',
          subtitle: `${lastSeen ? `Último dato: ${formatRelative(lastSeen)}` : 'Sin datos todavía'}. Omite las fuentes en pausa y las vistas hace menos de 5 min`,
          keywords: 'ping estado fuentes probar conexión',
          busy: app.pingingHealth,
          onClick: () => void app.pingAllExtensions(),
        },
        app.isMobile
          ? null
          : {
              kind: 'text',
              title: 'Carpeta de extensiones locales',
              value: settings?.userExtensionsDir ?? '',
              disabled: !settings,
              mono: true,
              info: 'Kaniyomi carga de aquí tus extensiones .ts y .js, y las que instalas desde Comunidad.',
              validate: (v) => (v.trim() ? null : 'Indica una carpeta'),
              onSave: (v) => void ctx.save({ userExtensionsDir: v.trim() }, 'Carpeta actualizada').then(() => app.refreshExtensions(true)),
            },
      ]),
      group('Contenido para mayores de 18 años (NSFW)', [
        toggle(ctx, 'showNsfw', 'Mostrar contenido +18', 'En las fuentes y extensiones, y las obras de esas fuentes en Biblioteca y Novedades', { keywords: 'nsfw +18 adultos' }),
        { kind: 'info', text: 'Esto no evita que las extensiones extraoficiales o mal clasificadas muestren contenido para mayores de 18 años.' },
      ]),
    ];
  },
};
