import { READER_BACKGROUNDS, READER_BUFFERS } from '@/lib/preferences';
import { writeRaw } from '@/lib/storage';
import { choice, group, numberChoice, toggle, type ScreenDef } from './model';

const READER_PREFIXES = ['kaniyomi:reader.mode.', 'kaniyomi:reader.dir.'];

/** Forgets the mode and direction each title remembers. */
function resetPerSeries(): number {
  const keys = Object.keys(localStorage).filter((k) => READER_PREFIXES.some((p) => k.startsWith(p)));
  keys.forEach((k) => writeRaw(k, null));
  return keys.length;
}

export const readerScreen: ScreenDef = {
  id: 'reader',
  title: 'Lector',
  parent: 'main',
  build: (ctx) => [
    choice(
      ctx,
      'readerMode',
      'Modo de lectura',
      [
        { value: 'vertical', label: 'Tira larga (webtoon)' },
        { value: 'single', label: 'Página única' },
        { value: 'double', label: 'Doble página' },
      ],
      { subtitle: 'Cada obra recuerda el suyo si lo cambias en el lector', onPick: (v) => void ctx.save({ readerMode: v as 'vertical' | 'single' | 'double' }) },
    ),
    choice(
      ctx,
      'readerDirection',
      'Sentido de lectura',
      [
        { value: 'rtl', label: 'De derecha a izquierda' },
        { value: 'ltr', label: 'De izquierda a derecha' },
      ],
      { keywords: 'rtl ltr dirección', onPick: (v) => void ctx.save({ readerDirection: v as 'rtl' | 'ltr' }) },
    ),
    group('Visualización', [
      choice(ctx, 'readerBackground', 'Color de fondo', READER_BACKGROUNDS.map(({ value, label }) => ({ value, label }))),
      choice(ctx, 'readerScale', 'Método de ampliación', [
        { value: 'fit-width', label: 'Ajustar a anchura' },
        { value: 'fit-height', label: 'Ajustar a altura' },
        { value: 'original', label: 'Tamaño original' },
        { value: 'smart', label: 'Ajuste inteligente' },
      ], { keywords: 'zoom escala imagen' }),
      toggle(ctx, 'fullscreenReader', 'Pantalla completa'),
      toggle(ctx, 'keepScreenOn', 'Mantener la pantalla encendida'),
      toggle(ctx, 'showPageNumber', 'Mostrar el número de página'),
      toggle(ctx, 'readerHideHudOnOpen', 'Ocultar los controles al abrir', 'Toca el centro o pulsa H para mostrarlos'),
    ]),
    group('Lectura', [
      toggle(ctx, 'readerContinuous', 'Capítulos continuos', 'En tira larga, el siguiente capítulo aparece al terminar el actual, sin parar'),
      numberChoice(ctx, 'readerPreload', 'Páginas precargadas', [2, 4, 6, 8], (n) => `${n} páginas`, { subtitle: 'Las que están listas al instante al pasar de página' }),
      choice(ctx, 'readerBuffer', 'Guardar mientras lees', READER_BUFFERS, { subtitle: 'Hasta dónde se adelanta la carga a medida que pasas páginas', keywords: 'caché cache cola red datos' }),
    ]),
    group('Navegación', [
      choice(ctx, 'tapZones', 'Zonas de toque', [
        { value: 'default', label: 'Predeterminado' },
        { value: 'l-shaped', label: 'En forma de L' },
        { value: 'kindle', label: 'Estilo Kindle' },
        { value: 'edge', label: 'Borde' },
        { value: 'disabled', label: 'Desactivado' },
      ]),
      toggle(ctx, 'volumeKeysNav', 'Pasar página con las teclas de volumen'),
    ]),
    group('Acciones', [
      {
        kind: 'action',
        title: 'Restablecer los ajustes del lector en cada serie',
        subtitle: 'Olvida el modo y el sentido de lectura que recuerda cada obra',
        onClick: () => {
          const n = resetPerSeries();
          ctx.app.toast(n ? 'Se han restablecido los ajustes de cada serie' : 'Ninguna serie tenía ajustes propios', 'success');
        },
      },
    ]),
  ],
};
