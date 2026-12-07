import { useState } from 'react';
import { Github, Globe } from 'lucide-react';
import { CrabMark } from '@/components/ui';
import { getSkippedUpdateVersion } from '@/context/AppContext';
import { api } from '@/lib/api';
import { DEFAULT_SYNC_SERVER_URL } from '@/lib/socialClient';
import changelog from '../../../CHANGELOG.md?raw';
import license from '../../../LICENSE?raw';
import { BarButton, Dialog, Row, TextButton } from './kit';
import { Markdown } from './Markdown';
import { group, toggle, type ScreenDef, type SettingsCtx } from './model';

const REPO_URL = 'https://github.com/WilkerDev1/kaniyomi';
export const HELP_URL = `${REPO_URL}/tree/main/docs`;

export const openUrl = (url: string) =>
  void Promise.resolve()
    .then(() => api().openExternalUrl(url))
    .catch(() => window.open(url, '_blank', 'noopener'));

/** Released versions only: drops the file's preamble and an empty «Sin publicar». */
const RELEASES = changelog
  .split(/^(?=## )/m)
  .filter((s) => s.startsWith('## ') && s.split('\n').slice(1).some((l) => l.trim() && !/^\[[^\]]+\]: /.test(l)))
  .join('');

function Logo() {
  return (
    <div className="flex flex-col items-center border-b border-[var(--md-outline-variant)] py-10">
      <CrabMark className="size-24" alt="Kaniyomi" />
    </div>
  );
}

function WhatsNewRow() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Row title="Novedades" onClick={() => setOpen(true)} />
      {open && (
        <Dialog
          wide
          title="Novedades"
          onClose={() => setOpen(false)}
          actions={
            <>
              <TextButton onClick={() => openUrl(`${REPO_URL}/releases`)}>Ver en GitHub</TextButton>
              <TextButton onClick={() => setOpen(false)}>Cerrar</TextButton>
            </>
          }
        >
          <Markdown text={RELEASES} />
        </Dialog>
      )}
    </>
  );
}

const PRIVACY = `Kaniyomi guarda tu biblioteca, tu historial y tus preferencias en este dispositivo. No incluye publicidad, analíticas ni telemetría.

### Conexiones que hace la aplicación

- **Fuentes y extensiones.** Al explorar, leer o ver contenido, y al comprobar su estado, se conecta con los sitios de las fuentes que tienes instaladas. Cada sitio ve tu dirección IP y aplica su propia política.
- **Repositorios.** Descarga los índices de los repositorios que añades.
- **Actualizaciones.** Consulta la última versión publicada en GitHub. Puedes desactivar la comprobación automática en «Acerca de».
- **Tipografías.** La interfaz carga sus fuentes desde Google Fonts.

### Servicios opcionales

- **Kaniyomi Sync y Comunidad.** Solo si inicias sesión: tu biblioteca, progreso, repositorios y perfil se envían al servidor que hayas configurado.
- **AniList y MyAnimeList.** Solo si los conectas: reciben el progreso de las obras que vinculas. Los tokens se guardan en este dispositivo.
- **Suwayomi y Anime Bridge.** Vienen activados, pero los del servidor de Kaniyomi solo se usan cuando inicias sesión en Comunidad. Si indicas la dirección de un servidor propio, se usa directamente. Ejecutan extensiones en el servidor, que ve lo que buscas y las obras que abres con ellas. Las páginas de manga de Suwayomi pasan por el servidor; el vídeo no: llega a tu dispositivo directamente desde cada sitio. Puedes desactivarlos en Ajustes → Sincronización.

### Tus datos

- Las copias de seguridad se crean en tu dispositivo y no se suben a ningún sitio.
- Los registros de diagnóstico solo salen del dispositivo si tú exportas el archivo y lo compartes.
- El modo incógnito pausa el historial.`;

function PrivacyRow() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Row title="Política de privacidad" onClick={() => setOpen(true)} />
      {open && (
        <Dialog wide title="Política de privacidad" onClose={() => setOpen(false)} actions={<TextButton onClick={() => setOpen(false)}>Cerrar</TextButton>}>
          <Markdown text={PRIVACY} />
        </Dialog>
      )}
    </>
  );
}

function Links() {
  return (
    <div className="flex justify-center gap-2 py-4">
      <BarButton icon={Globe} label="Sitio web: kaniyomi.ishiroart.com" className="text-[var(--md-primary)]" onClick={() => openUrl(DEFAULT_SYNC_SERVER_URL)} />
      <BarButton icon={Github} label="GitHub: WilkerDev1/kaniyomi" className="text-[var(--md-primary)]" onClick={() => openUrl(REPO_URL)} />
    </div>
  );
}

function platformName(ctx: SettingsCtx): string {
  if (!ctx.app.isDesktop) return 'Vista previa web';
  const p = (ctx.app.appInfo?.platform ?? '').toLowerCase();
  if (p.includes('android')) return 'Android';
  if (p.includes('darwin') || p.includes('mac')) return 'macOS';
  if (p.includes('win')) return 'Windows';
  if (p.includes('linux')) return 'Linux';
  return p;
}

export const aboutScreen: ScreenDef = {
  id: 'about',
  title: 'Acerca de',
  parent: 'main',
  build: (ctx) => {
    const { app } = ctx;
    const version = app.appInfo?.version;
    const versionText = version ? `Kaniyomi Stable ${version}` : 'Kaniyomi';
    const platform = platformName(ctx);
    const { updateInfo } = app;
    const skipped = getSkippedUpdateVersion();
    return [
      { kind: 'decor', render: () => <Logo /> },
      {
        kind: 'action',
        title: 'Versión',
        subtitle: [versionText, platform].filter(Boolean).join(' · '),
        onClick: () =>
          void Promise.resolve()
            .then(() => navigator.clipboard.writeText([versionText, platform, navigator.userAgent].filter(Boolean).join('\n')))
            .then(
              () => app.toast('Información de la versión copiada', 'success'),
              () => app.toast('No se pudo copiar', 'error'),
            ),
      },
      {
        kind: 'action',
        title: 'Buscar actualizaciones',
        subtitle: updateInfo?.available ? `Disponible: ${updateInfo.latestVersion}` : undefined,
        busy: app.checkingUpdates,
        onClick: () => void app.checkForUpdatesNow(true),
      },
      toggle(ctx, 'autoCheckUpdates', 'Buscar actualizaciones al abrir', skipped ? `No se avisará de la versión ${skipped}` : undefined),
      { kind: 'custom', title: 'Novedades', keywords: 'cambios changelog versiones', render: () => <WhatsNewRow /> },
      { kind: 'action', title: 'Licencias de código abierto', keywords: 'apache aniyomi mihon tauri rust react media3', onClick: () => ctx.open('licenses') },
      { kind: 'custom', title: 'Política de privacidad', keywords: 'datos telemetría', render: () => <PrivacyRow /> },
      { kind: 'decor', render: () => <Links /> },
    ];
  },
};

/* ───────────── licenses ───────────── */

interface Lib {
  name: string;
  license: string;
  url: string;
  note?: string;
}

const PROJECTS: Lib[] = [
  { name: 'Aniyomi', license: 'Apache-2.0', url: 'https://github.com/aniyomiorg/aniyomi', note: 'Diseño de la interfaz, ajustes y formato de las copias de seguridad.' },
  { name: 'Mihon', license: 'Apache-2.0', url: 'https://github.com/mihonapp/mihon', note: 'Modelo de extensiones y base de Aniyomi.' },
  { name: 'Tachiyomi', license: 'Apache-2.0', url: 'https://github.com/tachiyomiorg', note: 'Proyecto original de Mihon y Aniyomi.' },
];

const LIBS: Lib[] = [
  { name: 'AndroidX Media3 (ExoPlayer)', license: 'Apache-2.0', url: 'https://github.com/androidx/media' },
  { name: 'axum', license: 'MIT', url: 'https://github.com/tokio-rs/axum' },
  { name: 'cheerio', license: 'MIT', url: 'https://github.com/cheeriojs/cheerio' },
  { name: 'hls.js', license: 'Apache-2.0', url: 'https://github.com/video-dev/hls.js' },
  { name: 'Lucide', license: 'ISC', url: 'https://github.com/lucide-icons/lucide' },
  { name: 'mpv', license: 'GPL-2.0-or-later / LGPL-2.1-or-later', url: 'https://github.com/mpv-player/mpv', note: 'Programa externo: Kaniyomi lo usa si está instalado, no lo incluye.' },
  { name: 'React', license: 'MIT', url: 'https://github.com/facebook/react' },
  { name: 'reqwest', license: 'MIT / Apache-2.0', url: 'https://github.com/seanmonstar/reqwest' },
  { name: 'rusqlite', license: 'MIT', url: 'https://github.com/rusqlite/rusqlite' },
  { name: 'Rust', license: 'MIT / Apache-2.0', url: 'https://github.com/rust-lang/rust' },
  { name: 'SQLite', license: 'Dominio público', url: 'https://sqlite.org/copyright.html' },
  { name: 'Tailwind CSS', license: 'MIT', url: 'https://github.com/tailwindlabs/tailwindcss' },
  { name: 'Tauri', license: 'MIT / Apache-2.0', url: 'https://github.com/tauri-apps/tauri' },
  { name: 'Tokio', license: 'MIT', url: 'https://github.com/tokio-rs/tokio' },
];

const libItem = (l: Lib) => ({ kind: 'action', title: l.name, subtitle: [l.license, l.note].filter(Boolean).join('\n'), onClick: () => openUrl(l.url) }) as const;

function LicenseRow() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Row title="Kaniyomi" subtitle="Apache-2.0" onClick={() => setOpen(true)} />
      {open && (
        <Dialog wide title="Licencia Apache 2.0" onClose={() => setOpen(false)} actions={<TextButton onClick={() => setOpen(false)}>Cerrar</TextButton>}>
          <pre className="font-mono text-[12px] leading-[18px] whitespace-pre-wrap">{license}</pre>
        </Dialog>
      )}
    </>
  );
}

export const licensesScreen: ScreenDef = {
  id: 'licenses',
  title: 'Licencias de código abierto',
  parent: 'about',
  build: () => [
    { kind: 'custom', title: 'Licencia de Kaniyomi', keywords: 'apache', render: () => <LicenseRow /> },
    group('Proyectos en los que se basa', PROJECTS.map(libItem)),
    group('Bibliotecas', LIBS.map(libItem)),
  ],
};
