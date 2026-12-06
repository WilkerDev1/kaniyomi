import type { ChapterSwipeAction } from '@/lib/preferences';
import { choice, group, toggle, type ScreenDef } from './model';

const SWIPE: Array<{ value: ChapterSwipeAction; label: string }> = [
  { value: 'none', label: 'Desactivado' },
  { value: 'bookmark', label: 'Marcar como favorito' },
  { value: 'read', label: 'Marcar como leído' },
  { value: 'download', label: 'Descargar' },
];

const columns = (n: number) => (n === 0 ? 'Automático' : String(n));

export const libraryScreen: ScreenDef = {
  id: 'library',
  title: 'Biblioteca',
  parent: 'main',
  build: (ctx) => {
    const { prefs, set, app } = ctx;
    return [
      group('Categorías', [
        { kind: 'action', title: 'Editar categorías', subtitle: 'Crea, ordena, oculta o elimina categorías de anime y manga', onClick: () => ctx.open('categories') },
        {
          kind: 'list',
          title: 'Categoría por defecto',
          subtitle: 'Se asigna al añadir una obra a la biblioteca.',
          value: prefs.defaultCategory,
          options: ctx.categories.map((c) => ({ value: c, label: c })),
          onPick: (defaultCategory) => set({ defaultCategory }),
        },
        toggle(ctx, 'showCategoryTabs', 'Mostrar pestañas de categorías'),
        toggle(ctx, 'showItemCount', 'Mostrar número de elementos', 'En el título y en cada categoría.'),
      ]),
      group('Visualización', [
        choice(ctx, 'displayMode', 'Modo de visualización', [
          { value: 'compact', label: 'Cuadrícula compacta', hint: 'El título va sobre la portada' },
          { value: 'comfortable', label: 'Cuadrícula cómoda', hint: 'El título va debajo de la portada' },
          { value: 'list', label: 'Lista' },
        ]),
        { kind: 'slider', title: 'Columnas en móvil', value: prefs.gridColumnsMobile, min: 0, max: 6, format: columns, onChange: (v) => set({ gridColumnsMobile: v }), keywords: 'cuadrícula grilla tamaño' },
        { kind: 'slider', title: 'Columnas en escritorio', value: prefs.gridColumnsDesktop, min: 0, max: 12, format: columns, onChange: (v) => set({ gridColumnsDesktop: v }), keywords: 'cuadrícula grilla tamaño' },
        toggle(ctx, 'showUnreadBadge', 'Insignia de pendientes', 'Capítulos o episodios sin leer ni ver.'),
        toggle(ctx, 'showDownloadBadge', 'Insignia de descargados'),
        choice(ctx, 'librarySort', 'Orden por defecto', [
          { value: 'recent', label: 'Actividad reciente' },
          { value: 'added', label: 'Añadidos recientemente' },
          { value: 'title', label: 'Título (A–Z)' },
        ]),
        choice(
          ctx,
          'libraryStartMode',
          'Vista inicial',
          [
            { value: 'all', label: 'Todo' },
            { value: 'anime', label: 'Anime' },
            { value: 'manga', label: 'Manga' },
          ],
          {
            onPick: (v) => {
              const mode = v as typeof prefs.libraryStartMode;
              set({ libraryStartMode: mode });
              app.setMode(mode);
            },
          },
        ),
      ]),
      group('Actualización global', [
        choice(ctx, 'globalUpdateFrequency', 'Actualizaciones automáticas', [
          { value: 'manual', label: 'No, solo manuales' },
          { value: '12h', label: 'Cada 12 horas' },
          { value: '24h', label: 'Diarias' },
          { value: '48h', label: 'Cada 2 días' },
          { value: 'weekly', label: 'Semanales' },
        ], { subtitle: 'Busca capítulos y episodios nuevos mientras la app está abierta.' }),
      ]),
      group('Deslizar capítulos', [
        choice(ctx, 'chapterSwipeRight', 'Al deslizar a la derecha', SWIPE, { keywords: 'capítulo episodio gesto' }),
        choice(ctx, 'chapterSwipeLeft', 'Al deslizar a la izquierda', SWIPE, { keywords: 'capítulo episodio gesto' }),
      ]),
    ];
  },
};
