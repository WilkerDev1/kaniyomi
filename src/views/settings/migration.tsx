/**
 * Ajustes → Explorar → Migración: the defaults of «Migrar» (one title and mass migration).
 *
 * The values live in the migration stores of `@/lib/migration`, not in `Preferences`, so every
 * row is a small component subscribed to its store: the list updates while it is open, and the
 * same rows serve the panel the migration screens open with their gear.
 */
import { useState } from 'react';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { DEFAULT_FLAGS, DEFAULT_SEARCH_PREFS, migrationFlagsStore, migrationPrefsStore, useMigrationStore, type MigrationFlags, type MigrationSearchPrefs } from '@/lib/migration';
import { ChoiceDialog, ConfirmDialog, Row, SwitchRow, TextButton } from './kit';
import { group, type CustomItem, type ScreenDef, type SettingsCtx } from './model';

/** For «Restablecer las preferencias»: these are not in `Preferences`. */
export function resetMigrationSettings(): void {
  migrationFlagsStore.set(DEFAULT_FLAGS);
  migrationPrefsStore.set(DEFAULT_SEARCH_PREFS);
}

type BoolKey<T> = { [K in keyof T]: T[K] extends boolean ? K : never }[keyof T];

function FlagSwitch({ flag, title, subtitle }: { flag: keyof MigrationFlags; title: string; subtitle?: string }) {
  const flags = useMigrationStore(migrationFlagsStore);
  return (
    <SwitchRow
      title={title}
      subtitle={subtitle}
      checked={flags[flag]}
      onChange={(v) => migrationFlagsStore.set({ ...migrationFlagsStore.get(), [flag]: v })}
    />
  );
}

function PrefSwitch({ pref, title, subtitle }: { pref: BoolKey<MigrationSearchPrefs>; title: string; subtitle?: string }) {
  const prefs = useMigrationStore(migrationPrefsStore);
  return <SwitchRow title={title} subtitle={subtitle} checked={prefs[pref]} onChange={(v) => migrationPrefsStore.set({ ...migrationPrefsStore.get(), [pref]: v })} />;
}

const SCOPES: ReadonlyArray<{ value: MigrationSearchPrefs['scope']; label: string; hint?: string }> = [
  { value: 'all', label: 'Todas las fuentes de tus idiomas', hint: 'Los idiomas de Explorar → Filtrar idiomas, más las fijadas' },
  { value: 'pinned', label: 'Solo las fuentes fijadas', hint: 'Si no hay ninguna fijada de ese tipo, se usan todas' },
];

function ScopeChoice({ title }: { title: string }) {
  const prefs = useMigrationStore(migrationPrefsStore);
  const [open, setOpen] = useState(false);
  useBackHandler(open, BACK_PRIORITY.MODAL, () => {
    setOpen(false);
    return true;
  });
  const label = SCOPES.find((s) => s.value === prefs.scope)?.label ?? '';
  return (
    <>
      <Row title={title} subtitle={label} onClick={() => setOpen(true)} />
      {open && (
        <ChoiceDialog
          title={title}
          value={prefs.scope}
          options={SCOPES}
          onPick={(scope) => migrationPrefsStore.set({ ...migrationPrefsStore.get(), scope })}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  );
}

/** Its state and «Restablecer». The order itself is edited where it is used: at the start of a mass migration. */
function PriorityRow({ ctx, title }: { ctx: SettingsCtx; title: string }) {
  const prefs = useMigrationStore(migrationPrefsStore);
  const [confirm, setConfirm] = useState(false);
  useBackHandler(confirm, BACK_PRIORITY.MODAL, () => {
    setConfirm(false);
    return true;
  });
  const custom = prefs.order.length > 0;
  const excluded = prefs.excluded.length;
  const state = [custom ? 'Orden personalizado' : 'Orden por defecto', excluded ? `${excluded} ${excluded === 1 ? 'fuente desactivada' : 'fuentes desactivadas'}` : ''].filter(Boolean).join(' · ');
  return (
    <>
      <Row
        title={title}
        subtitle={state}
        trailing={
          (custom || excluded > 0) && (
            <TextButton className="-mr-4 min-h-12" aria-label="Restablecer la prioridad de fuentes" onClick={() => setConfirm(true)}>
              Restablecer
            </TextButton>
          )
        }
      />
      {confirm && (
        <ConfirmDialog
          title="¿Restablecer la prioridad?"
          confirm="Restablecer"
          onClose={() => setConfirm(false)}
          onConfirm={() => {
            migrationPrefsStore.set({ ...migrationPrefsStore.get(), order: [], excluded: [] });
            ctx.app.toast('Prioridad de fuentes restablecida', 'success');
          }}
        >
          Se vuelve a buscar en todas: primero las fijadas y después las de tus idiomas, en su orden.
        </ConfirmDialog>
      )}
    </>
  );
}

/** «migrar» finds them all, not only the row of Explorar that opens this screen. */
const FINDABLE = 'migración migrar';

const flag = (key: keyof MigrationFlags, title: string, subtitle?: string, keywords = ''): CustomItem => ({
  kind: 'custom',
  title,
  subtitle,
  keywords: `${FINDABLE} ${keywords}`,
  render: () => <FlagSwitch flag={key} title={title} subtitle={subtitle} />,
});

const pref = (key: BoolKey<MigrationSearchPrefs>, title: string, subtitle?: string, keywords = ''): CustomItem => ({
  kind: 'custom',
  title,
  subtitle,
  keywords: `${FINDABLE} ${keywords}`,
  render: () => <PrefSwitch pref={key} title={title} subtitle={subtitle} />,
});

export const migrationScreen: ScreenDef = {
  id: 'migration',
  title: 'Migración',
  parent: 'browse',
  build: (ctx) => [
    group('Datos que se llevan', [
      flag('progress', 'Progreso', 'Leído o visto, con la página o el minuto', 'capítulos episodios leído visto lectura visionado'),
      flag('bookmarks', 'Marcadores', undefined, 'favoritos'),
      flag('category', 'Categoría'),
      flag('trackers', 'Seguimiento', 'AniList y MyAnimeList', 'anilist mal myanimelist trackers'),
      { kind: 'info', text: 'Es lo mismo que marcas al migrar: lo que cambies allí también queda guardado aquí.' },
    ]),
    group('Título anterior', [flag('deleteDownloads', 'Borrar descargas', 'Solo al migrar, no al copiar', 'descargas eliminar')]),
    group('Migrar un título', [
      { kind: 'custom', title: 'Fuentes en las que buscar', keywords: `${FINDABLE} fijadas ancladas todas idiomas`, render: () => <ScopeChoice title="Fuentes en las que buscar" /> },
      pref('onlyHits', 'Solo fuentes con resultados', 'Oculta las que aún buscan o no encuentran nada'),
    ]),
    group('Migración masiva', [
      pref('deep', 'Búsqueda avanzada', 'Prueba variantes del título. Más lenta', 'profunda variantes'),
      pref('preferMoreChapters', 'Elegir la fuente con más capítulos', 'También episodios. Busca en todas: más lenta', 'episodios completa'),
      pref('hideUnmatched', 'Ocultar sin coincidencia', 'Quita de la lista los títulos que no se encuentren'),
      pref('onlyWithNewChapters', 'Solo con capítulos nuevos', 'Quita los que no tengan nada sin leer o ver', 'episodios novedades'),
      { kind: 'custom', title: 'Prioridad de fuentes', keywords: `${FINDABLE} orden excluidas restablecer`, render: () => <PriorityRow ctx={ctx} title="Prioridad de fuentes" /> },
      {
        kind: 'info',
        text: 'Se usa la primera fuente, por orden, que tenga el título y casi todo lo que has leído o visto. Si no hay ninguna, la que tenga más. El orden se cambia al empezar una migración masiva.',
      },
    ]),
  ],
};
