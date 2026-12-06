import { useState } from 'react';
import type { LangCode } from '@shared/types';
import { api, errorMessage } from '@/lib/api';
import { cn } from '@/lib/cn';
import { formatRelative } from '@/lib/format';
import { DEFAULT_SUWAYOMI_URL, LAN_SUWAYOMI_URL, isSuwayomiBridgeUrl, suwayomiTokenFor, useSocial } from '@/lib/socialClient';
import { Row, Spinner } from './kit';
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
    <Row title="Idiomas preferidos" subtitle="Ordenan las fuentes de Explorar. El orden en que los eliges marca la prioridad.">
      <span role="group" aria-label="Idiomas preferidos" className="flex flex-wrap gap-2 pt-2.5">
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
                'inline-flex h-10 items-center gap-2 rounded-lg border px-3.5 text-[14px] font-medium focus-visible:outline-2 focus-visible:outline-[var(--md-primary)] disabled:opacity-40',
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

function SuwayomiTest({ ctx }: { ctx: SettingsCtx }) {
  useSocial(); // the bridge token depends on the session
  const url = ctx.settings?.suwayomiUrl ?? '';
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ url: string; ok: boolean; text: string } | null>(null);
  const needsLogin = isSuwayomiBridgeUrl(url) && !suwayomiTokenFor(url);

  const run = async () => {
    setBusy(true);
    try {
      const r = await api().testSuwayomiConnection(url, suwayomiTokenFor(url));
      const text = r.ok
        ? ['Conectado', r.version, r.sourceCount !== undefined ? `${r.sourceCount} fuentes` : ''].filter(Boolean).join(' · ')
        : (r.error ?? 'El servidor no responde');
      setResult({ url, ok: r.ok, text });
    } catch (e) {
      setResult({ url, ok: false, text: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  const shown = result?.url === url ? result : null;
  return (
    <Row
      title="Probar conexión"
      subtitle={
        shown ? (
          <span role="status" className={shown.ok ? 'text-[var(--md-primary)]' : 'text-[var(--md-error)]'}>
            {shown.text}
          </span>
        ) : needsLogin ? (
          'Este servidor pide una cuenta: inicia sesión en Seguimiento → Mi perfil.'
        ) : (
          'Comprueba que el servidor responde'
        )
      }
      disabled={!url || busy}
      onClick={() => void run()}
      trailing={busy ? <Spinner /> : undefined}
    />
  );
}

/** Opens the folder the core loads personal extensions from (desktop only). */
export const openExtensionsFolder = (ctx: SettingsCtx) =>
  void api()
    .openExtensionsFolder()
    .catch((e) => ctx.app.toast(`No se pudo abrir la carpeta: ${errorMessage(e)}`, 'error'));

const validUrl = (v: string) => {
  try {
    return /^https?:$/.test(new URL(v.trim()).protocol) ? null : 'La dirección debe empezar por http:// o https://';
  } catch {
    return `Escribe una dirección completa, por ejemplo ${DEFAULT_SUWAYOMI_URL}`;
  }
};

export const browseScreen: ScreenDef = {
  id: 'browse',
  title: 'Explorar',
  parent: 'main',
  build: (ctx) => {
    const { settings, app, prefs, set } = ctx;
    const lastPing = Math.max(0, ...Object.values(app.extensionHealth).map((h) => h.checkedAt));
    return [
      group('Fuentes', [
        { kind: 'custom', title: 'Idiomas preferidos', subtitle: 'Ordenan las fuentes de Explorar', keywords: LANGS.map((l) => l.label).join(' '), render: () => <LanguageChips ctx={ctx} /> },
        {
          kind: 'slider',
          title: 'Búsqueda global: fuentes a la vez',
          subtitle: 'Más fuentes a la vez, resultados más rápidos y más carga de red.',
          value: prefs.globalSearchConcurrent,
          min: 1,
          max: 15,
          format: String,
          onChange: (v) => set({ globalSearchConcurrent: v }),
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
        toggle(ctx, 'checkExtensionUpdates', 'Buscar actualizaciones de las extensiones'),
        numberChoice(ctx, 'pingInterval', 'Comprobar el estado de las fuentes', [30, 60, 180, 0], (n) => (n === 0 ? 'Solo manual' : n === 60 ? 'Cada minuto' : n < 60 ? `Cada ${n} s` : `Cada ${n / 60} min`), {
          subtitle: 'Solo mientras la ventana está visible.',
          keywords: 'ping salud',
        }),
        {
          kind: 'action',
          title: 'Comprobar ahora',
          subtitle: lastPing ? `Última comprobación: ${formatRelative(lastPing)}` : 'Todavía no se han comprobado',
          keywords: 'ping estado fuentes',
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
      group('Puente Suwayomi', [
        {
          kind: 'switch',
          title: 'Usar un servidor Suwayomi',
          subtitle: 'Permite usar extensiones APK de Mihon y Aniyomi',
          checked: settings?.suwayomiEnabled ?? false,
          disabled: !settings,
          onChange: (v) => void ctx.save({ suwayomiEnabled: v }).then(() => app.refreshExtensions(true)),
        },
        {
          kind: 'text',
          title: 'Dirección del servidor Suwayomi',
          value: settings?.suwayomiUrl ?? '',
          disabled: !settings,
          mono: true,
          placeholder: DEFAULT_SUWAYOMI_URL,
          resetTo: DEFAULT_SUWAYOMI_URL,
          validate: validUrl,
          info: `En tu red local puedes usar ${LAN_SUWAYOMI_URL}.`,
          onSave: (v) =>
            void ctx.save({ suwayomiUrl: v.trim() }, 'Dirección guardada').then(() => {
              if (settings?.suwayomiEnabled) return app.refreshExtensions(true);
            }),
        },
        { kind: 'custom', title: 'Probar conexión', keywords: 'suwayomi servidor', render: () => <SuwayomiTest ctx={ctx} /> },
      ]),
      group('Contenido para mayores de 18 años (NSFW)', [
        toggle(ctx, 'showNsfw', 'Mostrar en la lista de fuentes y extensiones', undefined, { keywords: 'nsfw +18 adultos' }),
        { kind: 'info', text: 'Esto no evita que las extensiones extraoficiales o mal clasificadas muestren contenido para mayores de 18 años.' },
      ]),
    ];
  },
};
