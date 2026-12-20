/**
 * Ajustes → Explorar → Migración: the defaults of «Migrar» (one title and mass migration).
 *
 * The values live in the migration stores of `@/lib/migration`, not in `Preferences`, so every
 * row is a small component subscribed to its store: the list updates while it is open, and the
 * same rows serve the panel the migration screens open with their gear.
 */
import { useState } from 'react';
import { BACK_PRIORITY, useBackHandler } from '@/lib/backHandler';
import { migrationFlagsStore, migrationPrefsStore, useMigrationStore, type MigrationFlags, type MigrationSearchPrefs } from '@/lib/migration';
import { ChoiceDialog, ConfirmDialog, Row, SwitchRow } from './kit';
import { group, type CustomItem, type ScreenDef, type SettingsCtx } from './model';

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

function PriorityReset({ ctx, title }: { ctx: SettingsCtx; title: string }) {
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
        subtitle={`${state}\n${custom || excluded ? 'Toca para restablecerla.' : 'Se ordena al iniciar una migración masiva.'}`}
        disabled={!custom && !excluded}
        onClick={() => setConfirm(true)}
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
          Se vuelve a buscar en todas las fuentes de tus idiomas: primero las fijadas y después por nombre.
        </ConfirmDialog>
      )}
    </>
  );
}

const flag = (key: keyof MigrationFlags, title: string, subtitle?: string, keywords?: string): CustomItem => ({
  kind: 'custom',
  title,
  subtitle,
  keywords,
  render: () => <FlagSwitch flag={key} title={title} subtitle={subtitle} />,
});

const pref = (key: BoolKey<MigrationSearchPrefs>, title: string, subtitle?: string, keywords?: string): CustomItem => ({
  kind: 'custom',
  title,
  subtitle,
  keywords,
  render: () => <PrefSwitch pref={key} title={title} subtitle={subtitle} />,
});

export const migrationScreen: ScreenDef = {
  id: 'migration',
  title: 'Migración',
  parent: 'browse',
  build: (ctx) => [
    group('Datos a incluir', [
      flag('progress', 'Progreso', 'Leído o visto, con la página o el minuto', 'capítulos episodios leído visto lectura visionado'),
      flag('bookmarks', 'Marcadores', undefined, 'favoritos'),
      flag('category', 'Categoría'),
      flag('trackers', 'Trackers', 'AniList y MyAnimeList', 'anilist mal myanimelist seguimiento'),
      flag('deleteDownloads', 'Borrar descargas', 'De la fuente anterior, solo al migrar', 'descargas eliminar'),
      { kind: 'info', text: 'Salen marcados por defecto. Puedes cambiarlos en cada migración.' },
    ]),
    group('Búsqueda', [
      { kind: 'custom', title: 'Fuentes en las que buscar', keywords: 'fijadas ancladas todas idiomas', render: () => <ScopeChoice title="Fuentes en las que buscar" /> },
      pref('onlyHits', 'Solo fuentes con resultados', 'Oculta las que aún buscan o no encuentran nada'),
    ]),
    group('Migración masiva', [
      pref('deep', 'Búsqueda avanzada', 'Prueba variantes del título. Más lenta.', 'profunda variantes'),
      pref('preferMoreChapters', 'Preferir la fuente más completa', 'La de más capítulos o episodios. Busca en todas: más lenta.', 'capítulos episodios'),
      pref('hideUnmatched', 'Ocultar sin coincidencia', 'Quita de la lista los títulos que no se encuentren'),
      pref('onlyWithNewChapters', 'Solo con novedades', 'Quita los que no tengan capítulos o episodios sin leer o ver', 'capítulos episodios nuevos'),
      { kind: 'custom', title: 'Prioridad de fuentes', keywords: 'orden excluidas restablecer', render: () => <PriorityReset ctx={ctx} title="Prioridad de fuentes" /> },
      {
        kind: 'info',
        text: 'Se busca en las fuentes por orden y se usa la primera que tenga el título. El orden se cambia al empezar una migración masiva.',
      },
    ]),
  ],
};
