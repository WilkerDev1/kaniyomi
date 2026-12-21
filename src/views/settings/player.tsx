/** «Ajustes del reproductor»: the eight-item list and its sub-screens. */
import { Captions, CirclePlay, CodeXml, Cpu, ListPlus, Music, Spline, SquareTerminal } from 'lucide-react';
import { api } from '@/lib/api';
import { useAsync } from '@/lib/hooks';
import { DEFAULT_INPUT_CONF, DEFAULT_MPV_CONF, PLAYER_SPEEDS, splitCodes } from '@/lib/preferences';
import { Row, Spinner } from './kit';
import { LuaList } from './LuaList';
import { choice, group, numberChoice, toggle, type ScreenDef, type SettingsCtx } from './model';

/* ───────────── live engine status ───────────── */

/** What `getPlayerCapabilities()` reports right now. */
function EngineStatus({ ctx }: { ctx: SettingsCtx }) {
  const caps = useAsync(async () => api().getPlayerCapabilities(), []);
  const forcedWeb = ctx.prefs.playerBackend === 'webview';
  if (caps.loading) return <Row title="Motor activo" subtitle="Comprobando…" trailing={<Spinner />} />;
  if (caps.error || !caps.data) {
    return <Row title="Motor activo" subtitle="No se pudo comprobar el reproductor nativo. Toca para reintentar" onClick={caps.reload} />;
  }
  const { available, backend, version } = caps.data;
  const name = backend === 'mpv' ? 'mpv nativo' : backend === 'exoplayer' ? 'ExoPlayer (Media3) nativo' : 'Reproductor integrado';
  const native = available && backend !== 'webview';
  const subtitle = native
    ? `${name}${version ? ` · ${version}` : ''}${forcedWeb ? '\nDisponible, pero has elegido el reproductor integrado' : ''}`
    : ctx.app.isMobile
      ? 'Reproductor integrado. El reproductor nativo no está disponible en este dispositivo'
      : 'Reproductor integrado. Instala mpv en tu sistema para usar el reproductor nativo';
  return (
    <Row
      title="Motor activo"
      subtitle={subtitle}
      onClick={caps.reload}
      trailing={
        <span
          className={
            native && !forcedWeb
              ? 'rounded-full bg-[var(--md-primary-container)] px-3 py-1 text-[12px] font-medium text-[var(--md-on-primary-container)]'
              : 'rounded-full border border-[var(--md-outline)] px-3 py-1 text-[12px] font-medium text-[var(--md-on-surface-variant)]'
          }
        >
          {native && !forcedWeb ? 'Nativo' : 'Integrado'}
        </span>
      }
    />
  );
}

const engineItem = (ctx: SettingsCtx) =>
  ({ kind: 'custom', title: 'Motor activo', keywords: 'mpv exoplayer media3 nativo versión estado', render: () => <EngineStatus ctx={ctx} /> }) as const;

const MPV_ONLY = 'Se aplica al reproductor nativo mpv (escritorio).';

function validateLangs(v: string): string | null {
  const bad = splitCodes(v).find((c) => !/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/.test(c));
  return bad ? `Código inválido: «${bad}»` : null;
}

/* ───────────── screens ───────────── */

export const playerScreen: ScreenDef = {
  id: 'player',
  title: 'Ajustes del reproductor',
  parent: 'main',
  build: ({ open }) => [
    { kind: 'action', icon: CirclePlay, title: 'Reproductor interno', subtitle: 'Progreso, controles, orientación', onClick: () => open('player-internal') },
    { kind: 'action', icon: Spline, title: 'Gestos', subtitle: 'Búsqueda, doble toque, controles multimedia', onClick: () => open('player-gestures') },
    { kind: 'action', icon: Cpu, title: 'Decodificador', subtitle: 'Decodificación por hardware, formato de píxel, debanding', onClick: () => open('player-decoder') },
    { kind: 'action', icon: Captions, title: 'Subtítulos', subtitle: 'Idiomas preferidos, lista blanca, lista negra', onClick: () => open('player-subtitles') },
    { kind: 'action', icon: Music, title: 'Audio', subtitle: 'Idiomas preferidos, corrección de tono, canales de audio', onClick: () => open('player-audio') },
    { kind: 'action', icon: SquareTerminal, title: 'Botones personalizados', subtitle: 'Ejecutar código Lua con botones personalizados', onClick: () => open('player-buttons') },
    { kind: 'action', icon: ListPlus, title: 'Editor de scripts', subtitle: 'Editar y crear nuevos scripts', onClick: () => open('player-scripts') },
    { kind: 'action', icon: CodeXml, title: 'Avanzado', subtitle: 'mpv.conf, input.conf', onClick: () => open('player-advanced') },
  ],
};

const internal: ScreenDef = {
  id: 'player-internal',
  title: 'Reproductor interno',
  parent: 'player',
  build: (ctx) => [
    group('Motor', [
      engineItem(ctx),
      choice(ctx, 'playerBackend', 'Reproductor', [
        { value: 'auto', label: 'Automático', hint: 'Nativo si está disponible; si no, el integrado' },
        { value: 'native', label: 'Nativo', hint: 'mpv en escritorio, ExoPlayer en Android' },
        { value: 'webview', label: 'Integrado', hint: 'Dentro de la ventana de Kaniyomi' },
      ]),
    ]),
    group('Progreso', [
      numberChoice(ctx, 'playerMarkWatchedPercent', 'A qué punto marcar el episodio como visto', [100, 95, 90, 85, 80, 75, 70], (n) => `${n} %`),
      toggle(ctx, 'playerAutoNext', 'Siguiente episodio automático', 'Al terminar, empieza el siguiente tras una cuenta atrás', {
        onChange: (v) => void ctx.save({ playerAutoNext: v }),
      }),
    ]),
    group('Controles', [
      numberChoice(ctx, 'playerDefaultSpeed', 'Velocidad por defecto', PLAYER_SPEEDS, (n) => `${n}x`),
      {
        kind: 'slider',
        title: 'Duración de salto de introducción',
        value: ctx.prefs.playerSkipIntroSec,
        min: 10,
        max: 180,
        step: 5,
        format: (n) => `${n} s`,
        onChange: (v) => ctx.set({ playerSkipIntroSec: v }),
        keywords: 'opening intro op',
      },
      choice(ctx, 'playerOrientation', 'Orientación', [
        { value: 'landscape', label: 'Horizontal' },
        { value: 'sensor', label: 'Según el sensor' },
        { value: 'portrait', label: 'Vertical' },
      ]),
      toggle(ctx, 'playerRememberBrightness', 'Recordar y cambiar al último brillo utilizado'),
    ]),
    group('Fuente de vídeo', [
      choice(ctx, 'playerQuality', 'Calidad preferida', [
        { value: 'auto', label: 'Automática' },
        { value: '1080p', label: '1080p' },
        { value: '720p', label: '720p' },
        { value: '480p', label: '480p' },
      ], { subtitle: 'Elige el servidor más cercano a esta calidad' }),
      choice(ctx, 'playerAudio', 'Versión preferida', [
        { value: 'sub', label: 'Subtitulado' },
        { value: 'dub', label: 'Doblado' },
      ], { keywords: 'sub dub latino castellano' }),
    ]),
  ],
};

const gestures: ScreenDef = {
  id: 'player-gestures',
  title: 'Gestos',
  parent: 'player',
  build: (ctx) => [
    group('Controles deslizantes', [
      toggle(ctx, 'gestureBrightness', 'Brillo con gesto vertical', 'Desliza en la mitad izquierda'),
      toggle(ctx, 'gestureVolume', 'Volumen con gesto vertical', 'Desliza en la mitad derecha'),
    ]),
    group('Búsqueda', [toggle(ctx, 'gestureHorizontalSeek', 'Avanzar y retroceder con gesto horizontal')]),
    group('Pulsación doble', [
      numberChoice(ctx, 'gestureDoubleTapSec', 'Duración de salto con doble toque', [0, 3, 5, 10, 20, 30], (n) => (n ? `${n} s` : 'Desactivar')),
    ]),
    group('Controles multimedia', [
      toggle(ctx, 'gestureMediaControls', 'Responder a los controles multimedia', 'Teclas y auriculares: anterior, reproducir/pausar y siguiente'),
    ]),
  ],
};

const decoder: ScreenDef = {
  id: 'player-decoder',
  title: 'Decodificador',
  parent: 'player',
  build: (ctx) => [
    choice(ctx, 'decoderHwdec', 'Decodificación por hardware', [
      { value: 'auto-safe', label: 'Automática segura', hint: 'Solo decodificadores probados' },
      { value: 'auto', label: 'Automática', hint: 'Cualquier decodificador disponible' },
      { value: 'no', label: 'Desactivada', hint: 'Por software: más compatible, más consumo' },
    ], { keywords: 'hwdec gpu' }),
    choice(ctx, 'decoderPixelFormat', 'Formato de píxel', [
      { value: 'auto', label: 'Automático' },
      { value: 'yuv420p', label: 'YUV420P', hint: 'Puede arreglar pantallas negras y mejorar el rendimiento a costa de calidad' },
      { value: 'rgb888', label: 'RGB888' },
    ]),
    choice(ctx, 'decoderDebanding', 'Debanding', [
      { value: 'none', label: 'Ninguno' },
      { value: 'cpu', label: 'CPU' },
      { value: 'gpu', label: 'GPU' },
    ], { keywords: 'bandas degradado' }),
    { kind: 'info', text: MPV_ONLY },
  ],
};

const subtitles: ScreenDef = {
  id: 'player-subtitles',
  title: 'Subtítulos',
  parent: 'player',
  build: (ctx) => {
    const { prefs, set } = ctx;
    const on = prefs.playerSubtitleLang !== 'off';
    return [
      {
        kind: 'switch',
        title: 'Mostrar subtítulos al abrir',
        checked: on,
        onChange: (v) => set({ playerSubtitleLang: v ? (splitCodes(prefs.subtitlePreferredLangs)[0] ?? 'es') : 'off' }),
      },
      {
        kind: 'text',
        title: 'Idiomas preferidos',
        value: prefs.subtitlePreferredLangs,
        onSave: (v) => set({ subtitlePreferredLangs: splitCodes(v).join(',') }),
        validate: validateLangs,
        resetTo: 'es,spa,en,eng',
        mono: true,
        info: 'Idiomas de subtítulos que se seleccionan por defecto, por orden. Sirven códigos de dos o tres letras separados por comas.',
      },
      {
        kind: 'text',
        title: 'Lista blanca',
        value: prefs.subtitleWhitelist,
        onSave: (v) => set({ subtitleWhitelist: v.trim() }),
        info: 'Se usará el primer subtítulo cuyo nombre contenga una de estas palabras. Sepáralas con comas.',
      },
      {
        kind: 'text',
        title: 'Lista negra',
        value: prefs.subtitleBlacklist,
        onSave: (v) => set({ subtitleBlacklist: v.trim() }),
        info: 'Se descartan los subtítulos cuyo nombre contenga una de estas palabras. Sepáralas con comas.',
      },
      group('Tipografía', [
        { kind: 'slider', title: 'Tamaño de letra', value: prefs.subtitleFontSize, min: 20, max: 100, format: String, onChange: (v) => set({ subtitleFontSize: v }), keywords: 'fuente' },
        toggle(ctx, 'subtitleBold', 'Negrita'),
        {
          kind: 'custom',
          title: 'Vista previa de los subtítulos',
          render: () => (
            <div className="mx-4 my-2 flex aspect-video max-w-[480px] items-end justify-center overflow-hidden rounded-xl bg-black pb-[5%] [container-type:size]">
              <span
                className={on ? 'px-2 text-center text-white' : 'px-2 text-center text-white opacity-30'}
                style={{
                  // mpv sizes are relative to a 720px-high window.
                  fontSize: `${(prefs.subtitleFontSize / 720) * 100}cqh`,
                  fontWeight: prefs.subtitleBold ? 700 : 400,
                  lineHeight: 1.2,
                  textShadow: '0 0 2px #000, 0 0 2px #000, 0 1px 3px #000',
                }}
              >
                Déjame el resto a mí.
              </span>
            </div>
          ),
        },
      ]),
    ];
  },
};

const audio: ScreenDef = {
  id: 'player-audio',
  title: 'Audio',
  parent: 'player',
  build: (ctx) => [
    {
      kind: 'text',
      title: 'Idiomas preferidos',
      value: ctx.prefs.audioPreferredLangs,
      onSave: (v) => ctx.set({ audioPreferredLangs: splitCodes(v).join(',') }),
      validate: validateLangs,
      resetTo: 'ja,jpn,es,spa,en,eng',
      mono: true,
      info: 'Idiomas de audio que se seleccionan por defecto, por orden. Sirven códigos de dos o tres letras separados por comas.',
    },
    toggle(ctx, 'audioPitchCorrection', 'Activar la corrección del tono de audio', 'Evita que el audio suene agudo a velocidades altas y grave a velocidades bajas'),
    choice(ctx, 'audioChannels', 'Canales de audio', [
      { value: 'auto', label: 'Automático' },
      { value: 'mono', label: 'Mono' },
      { value: 'stereo', label: 'Estéreo' },
      { value: '5.1', label: '5.1' },
    ], { subtitle: MPV_ONLY.replace(/\.$/, '') }),
  ],
};

const buttons: ScreenDef = {
  id: 'player-buttons',
  title: 'Botones personalizados',
  parent: 'player',
  build: (ctx) => [{ kind: 'custom', title: 'Editar botones personalizados', keywords: 'lua mpv añadir botón', render: () => <LuaList ctx={ctx} kind="buttons" /> }],
};

const scripts: ScreenDef = {
  id: 'player-scripts',
  title: 'Editor de scripts',
  parent: 'player',
  build: (ctx) => [{ kind: 'custom', title: 'Scripts de mpv', keywords: 'lua editor añadir script', render: () => <LuaList ctx={ctx} kind="scripts" /> }],
};

const preview = (text: string) => {
  const lines = text.split('\n').filter((l) => l.trim());
  return lines.length ? `${lines.slice(0, 2).join('\n')}${lines.length > 2 ? `\n… ${lines.length} líneas` : ''}` : undefined;
};

const advanced: ScreenDef = {
  id: 'player-advanced',
  title: 'Avanzado',
  parent: 'player',
  build: (ctx) => [
    {
      kind: 'text',
      title: 'mpv.conf',
      subtitle: preview(ctx.prefs.mpvConf) ?? 'Edita el archivo de configuración de mpv para más ajustes de reproducción',
      value: ctx.prefs.mpvConf,
      onSave: (mpvConf) => ctx.set({ mpvConf }),
      multiline: true,
      resetTo: DEFAULT_MPV_CONF,
      placeholder: '# Una opción por línea\nprofile=gpu-hq\nsub-color="#FFFFFF"',
      info: 'Tus líneas tienen prioridad sobre las que genera Kaniyomi con los ajustes de decodificador, subtítulos y audio.',
      keywords: 'configuración',
    },
    {
      kind: 'text',
      title: 'input.conf',
      subtitle: preview(ctx.prefs.inputConf) ?? 'Edita la asignación de teclas de mpv',
      value: ctx.prefs.inputConf,
      onSave: (inputConf) => ctx.set({ inputConf }),
      multiline: true,
      resetTo: DEFAULT_INPUT_CONF,
      placeholder: '# TECLA comando\nCtrl+RIGHT seek 85\nb cycle deband',
      keywords: 'teclado atajos teclas',
    },
    { kind: 'info', text: MPV_ONLY },
    engineItem(ctx),
  ],
};

export const playerScreens: ScreenDef[] = [playerScreen, internal, gestures, decoder, subtitles, audio, buttons, scripts, advanced];

