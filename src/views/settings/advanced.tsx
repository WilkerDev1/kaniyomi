import { useState } from 'react';
import { M3Dialog } from '@/components/m3/M3Dialog';
import { api, errorMessage } from '@/lib/api';
import { resetPreferences } from '@/lib/preferences';
import { sourceHealth } from '@/lib/sourceHealth';
import { dateStamp, downloadText } from './backups';
import { openExtensionsFolder } from './browse';
import { CORE_SUPPORT } from './coreSupport';
import { buildDiagnosticsReport } from './diagnostics';
import { ConfirmDialog, Row } from './kit';
import { resetMigrationSettings } from './migration';
import { choice, group, type ScreenDef, type SettingsCtx } from './model';

const PENDING = 'Se guarda, pero esta versión todavía no lo aplica a las conexiones';

async function exportLogs(ctx: SettingsCtx): Promise<void> {
  const { app } = ctx;
  const player = await Promise.resolve()
    .then(() => api().getPlayerCapabilities())
    .catch((e) => errorMessage(e));
  const text = buildDiagnosticsReport(app.appInfo, {
    player,
    extensions: app.extensions.length,
    sourcesDown: Object.entries(app.extensionHealth).filter(([, h]) => h.status === 'offline').map(([id]) => id),
    suwayomiEnabled: ctx.settings?.suwayomiEnabled,
  });
  const name = `kaniyomi_logs_${dateStamp()}.txt`;
  downloadText(text, name);
  app.toast(`Registros exportados · ${name}`, 'success');
}

/** Only what can be rebuilt: the session, trackers, preferences and flags are never touched. */
async function clearUiCache(): Promise<void> {
  sessionStorage.clear();
  if (typeof caches === 'undefined') return;
  await Promise.all((await caches.keys()).map((n) => caches.delete(n)));
}

function ResetRow({ ctx }: { ctx: SettingsCtx }) {
  const [asking, setAsking] = useState(false);
  return (
    <>
      <Row title="Restablecer las preferencias" subtitle="Vuelve a los valores de fábrica" danger onClick={() => setAsking(true)} />
      {asking && (
        <ConfirmDialog
          title="¿Restablecer las preferencias?"
          confirm="Restablecer"
          danger
          onClose={() => setAsking(false)}
          onConfirm={() => {
            resetPreferences();
            resetMigrationSettings();
            ctx.app.toast('Preferencias restablecidas', 'success');
          }}
        >
          Se perderán tus ajustes de apariencia, biblioteca, lector, reproductor, descargas, explorar y migración. Se conservan la biblioteca, el historial, las cuentas, el PIN, los scripts y los archivos de
          configuración de mpv.
        </ConfirmDialog>
      )}
    </>
  );
}

const COOLDOWN_TITLE = 'Limpiar enfriamiento de fuentes';

/** The settings screen re-renders with every health change, so the count is always current. */
function CooldownRow({ ctx }: { ctx: SettingsCtx }) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const hosts = sourceHealth.activeCooldowns().map((c) => c.host);
  const close = () => setAsking(false);
  const clear = async () => {
    close();
    setBusy(true);
    try {
      await api().clearHostCooldown(undefined, 'reset');
      const requestedAt = Date.now();
      sourceHealth.replaceCooldowns(await api().getHostCooldowns(), requestedAt);
      ctx.app.toast('Fuentes reanudadas', 'success');
    } catch (err) {
      ctx.app.toast(`No se pudo limpiar: ${errorMessage(err)}`, 'error');
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Row
        title={COOLDOWN_TITLE}
        subtitle={hosts.length === 0 ? 'Ninguna fuente en pausa' : `${hosts.length === 1 ? '1 sitio en pausa' : `${hosts.length} sitios en pausa`}: ${hosts.slice(0, 3).join(', ')}${hosts.length > 3 ? '…' : ''}`}
        disabled={hosts.length === 0 || busy}
        onClick={() => setAsking(true)}
      />
      <M3Dialog
        open={asking}
        onClose={close}
        title="¿Reanudar las fuentes en pausa?"
        actions={[
          { label: 'Cancelar', onClick: close },
          { label: 'Reanudar', onClick: () => void clear() },
        ]}
      >
        Kaniyomi dejó de enviarles peticiones porque te estaban limitando o bloqueando. Insistir antes de tiempo puede alargar el bloqueo de tu IP. Lo más seguro es esperar a que la pausa termine sola.
      </M3Dialog>
    </>
  );
}

const validPort = (v: string) => {
  const n = Number(v || 0);
  return n === 0 || (n >= 1024 && n <= 65535) ? null : 'Usa un puerto entre 1024 y 65535, o 0 para automático.';
};

const validUserAgent = (v: string) => (/^[\x20-\x7e]*$/.test(v) ? null : 'Solo se admiten caracteres ASCII en una línea.');

export const advancedScreen: ScreenDef = {
  id: 'advanced',
  title: 'Avanzado',
  parent: 'main',
  build: (ctx) => {
    const { app, settings, prefs, set } = ctx;
    return [
      {
        kind: 'action',
        title: 'Exportar registros de diagnóstico',
        subtitle: 'Guarda los errores de esta sesión en un archivo para compartirlo con los desarrolladores',
        keywords: 'logs fallos crash',
        onClick: () => void exportLogs(ctx),
      },
      group('Red', [
        {
          kind: 'text',
          title: 'Identificarse como otro navegador web (User-Agent)',
          subtitle: [prefs.customUserAgent || 'Predeterminado', CORE_SUPPORT.customUserAgent ? '' : PENDING].filter(Boolean).join('\n'),
          value: prefs.customUserAgent,
          mono: true,
          resetTo: '',
          placeholder: navigator.userAgent,
          validate: validUserAgent,
          info: 'Déjalo vacío para usar el predeterminado.',
          onSave: (v) => set({ customUserAgent: v.trim() }),
        },
        choice(
          ctx,
          'dohProvider',
          'DNS sobre HTTPS (DoH)',
          [
            { value: 'none', label: 'Desactivado' },
            { value: 'cloudflare', label: 'Cloudflare' },
            { value: 'google', label: 'Google' },
            { value: 'adguard', label: 'AdGuard' },
          ],
          { subtitle: CORE_SUPPORT.dohProvider ? undefined : PENDING },
        ),
        {
          kind: 'text',
          title: 'Puerto del proxy local',
          subtitle: `${settings?.proxyPort ? settings.proxyPort : 'Automático'}${app.appInfo?.proxyBaseUrl ? `\nActivo: ${app.appInfo.proxyBaseUrl}` : ''}`,
          value: String(settings?.proxyPort ?? ''),
          numeric: true,
          disabled: !settings,
          resetTo: '0',
          validate: validPort,
          info: 'El proxy reenvía imágenes y vídeo con las cabeceras de cada fuente. 0 = automático. Se aplica al reiniciar la aplicación.',
          onSave: (v) => void ctx.save({ proxyPort: Number(v || 0) }, 'Puerto guardado. Reinicia Kaniyomi para aplicarlo'),
        },
        {
          kind: 'custom',
          title: COOLDOWN_TITLE,
          subtitle: 'Reanuda las fuentes en pausa',
          keywords: 'cooldown pausa bloqueo cloudflare 429 ip',
          render: () => <CooldownRow ctx={ctx} />,
        },
      ]),
      group('Extensiones', [
        app.isMobile
          ? null
          : { kind: 'action', title: 'Abrir la carpeta de extensiones', subtitle: settings?.userExtensionsDir ?? app.appInfo?.userExtensionsDir, onClick: () => openExtensionsFolder(ctx) },
        {
          kind: 'action',
          title: 'Recargar las extensiones',
          subtitle: 'Vuelve a leer las fuentes instaladas',
          onClick: () => void app.refreshExtensions(true),
        },
      ]),
      group('Datos', [
        {
          kind: 'action',
          title: 'Limpiar la caché de la interfaz',
          subtitle: 'Borra datos temporales. No afecta a tu sesión, biblioteca ni preferencias',
          onClick: () =>
            void clearUiCache().then(
              () => app.toast('Caché de la interfaz limpiada', 'success'),
              (e) => app.toast(errorMessage(e), 'error'),
            ),
        },
        { kind: 'custom', title: 'Restablecer las preferencias', subtitle: 'Vuelve a los valores de fábrica', render: () => <ResetRow ctx={ctx} /> },
      ]),
    ];
  },
};
