import { group, numberChoice, toggle, type ScreenDef } from './model';

export const downloadsScreen: ScreenDef = {
  id: 'downloads',
  title: 'Descargas',
  parent: 'main',
  build: (ctx) => [
    { kind: 'action', title: 'Cola de descargas', subtitle: 'Ver el progreso y cancelar descargas', onClick: () => ctx.open('download-queue') },
    toggle(ctx, 'downloadWifiOnly', 'Solo con Wi-Fi'),
    toggle(ctx, 'saveAsCbz', 'Guardar como archivo CBZ'),
    group('Borrar capítulos', [toggle(ctx, 'deleteAfterRead', 'Borrar al terminar', 'Elimina el capítulo o episodio descargado al terminar de leerlo o verlo.')]),
    group('Descarga automática', [toggle(ctx, 'downloadAutoNew', 'Descargar capítulos y episodios nuevos', 'Al encontrarlos durante una actualización de la biblioteca.')]),
    group('Descargar por adelantado', [
      numberChoice(ctx, 'downloadAheadCount', 'Descargar los siguientes mientras lees o ves', [0, 2, 3, 5, 10], (n) => (n ? `Los ${n} siguientes` : 'Desactivado')),
      { kind: 'info', text: 'Solo funciona si el capítulo o episodio actual y el siguiente ya están descargados.' },
    ]),
  ],
};
