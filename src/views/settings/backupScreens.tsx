/** «Crear copia» and «Restaurar copia»: what goes in the file, and what comes out of it. */
import { useState, type ReactNode } from 'react';
import { CircleAlert, FileArchive, TriangleAlert } from 'lucide-react';
import type { BackupContents, BackupParts } from '@shared/types';
import { NEEDS, NO_PARTS, anyPart, normalizeParts, partsOf, rememberParts, rememberedParts, type BackupPart } from '@/lib/backupParts';
import { log } from '@/lib/diagnostics';
import { formatCount } from '@/lib/format';
import { plainSentence, withReason } from '@/lib/plainErrors';
import { isConnected } from '@/lib/trackerStore';
import { formatBytes } from '@/views/DownloadsView';
import { getPicked, setPicked, type PickedBackup } from './backupFile';
import { createBackup, type CreatedBackup } from './backups';
import { ResultDialog, refreshStats, restoreFile } from './data';
import { CheckRow, Dialog, Disclosure, FileName, GroupHeader, InfoRow, Pane, Row, Spinner, TextButton } from './kit';
import type { SettingsCtx } from './model';
import type { RestoreResult } from './restoreResult';

const LIBRARY_PARTS: readonly BackupPart[] = ['library', 'progress', 'outside', 'bookmarks', 'tracking', 'categories'];
const SETTINGS_PARTS: readonly BackupPart[] = ['settings', 'repos', 'sourceSettings', 'logins'];

const TITLE: Record<BackupPart, string> = {
  library: 'Títulos de la biblioteca',
  progress: 'Progreso e historial',
  outside: 'Obras fuera de la biblioteca',
  bookmarks: 'Marcadores',
  tracking: 'Seguimiento',
  categories: 'Categorías',
  settings: 'Ajustes de la aplicación',
  repos: 'Repositorios de extensiones',
  sourceSettings: 'Ajustes de las fuentes',
  logins: 'Inicios de sesión',
};

type Texts = Partial<Record<BackupPart, ReactNode>>;

/** The rows of both screens. `has`: those that make sense here. */
function PartRows({
  parts,
  onChange,
  has,
  details = {},
  subtitles,
}: {
  parts: BackupParts;
  onChange: (parts: BackupParts) => void;
  has: BackupParts;
  details?: Partial<Record<BackupPart, string>>;
  subtitles: Texts;
}) {
  const usable = normalizeParts(parts);
  const rows = (ids: readonly BackupPart[]) =>
    ids
      .filter((id) => has[id])
      .map((id) => (
        <CheckRow
          key={id}
          title={TITLE[id]}
          detail={details[id]}
          subtitle={subtitles[id]}
          nested={Boolean(NEEDS[id])}
          // What needs another one is off with it, and comes back as it was.
          checked={usable[id]}
          disabled={Boolean(NEEDS[id] && !usable[NEEDS[id]!])}
          onChange={(on) => onChange({ ...parts, [id]: on })}
        />
      ));
  const groups: Array<[title: string, rows: ReactNode[]]> = [
    ['Biblioteca', rows(LIBRARY_PARTS)],
    ['Ajustes', rows(SETTINGS_PARTS)],
  ];
  return groups.map(
    ([title, list]) =>
      list.length > 0 && (
        <section key={title} aria-label={title}>
          <GroupHeader>{title}</GroupHeader>
          {list}
        </section>
      ),
  );
}

/* ───────────── create ───────────── */

export function BackupCreateScreen({ ctx, onBack }: { ctx: SettingsCtx; onBack: () => void }) {
  const { app } = ctx;
  const [parts, setParts] = useState(rememberedParts);
  const [busy, setBusy] = useState(false);
  const [incomplete, setIncomplete] = useState<CreatedBackup | null>(null);
  const withSettings = app.extensions.some((e) => e.configurable);
  const has: BackupParts = {
    ...(Object.fromEntries(Object.keys(NO_PARTS).map((p) => [p, true])) as unknown as BackupParts),
    sourceSettings: withSettings,
    logins: withSettings || isConnected('anilist') || isConnected('mal'),
  };
  const choice = Object.fromEntries(Object.entries(parts).map(([p, on]) => [p, on && has[p as BackupPart]])) as unknown as BackupParts;

  const create = async () => {
    // Without a source that has settings there is nothing of that to leave out: the copy is whole.
    const picked = normalizeParts({ ...choice, sourceSettings: choice.sourceSettings || !withSettings });
    log.breadcrumb('user', `Crear copia · ${partNames(picked)}`);
    rememberParts(parts);
    setBusy(true);
    try {
      const made = await createBackup('manual', picked);
      if (made?.missing.length) return setIncomplete(made);
      if (made) app.toast(made.saved ? `Copia creada · ${made.fileName}` : 'No elegiste dónde guardar el archivo. La copia está en «Copias guardadas»', made.saved ? 'success' : 'info');
      onBack();
    } catch (e) {
      app.toast(withReason('No se pudo crear la copia', e), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Pane title="Crear copia" onBack={onBack} action={{ label: 'Crear copia', onClick: () => void create(), disabled: !anyPart(choice), busy }}>
      <PartRows
        parts={parts}
        onChange={setParts}
        has={has}
        subtitles={{
          outside: 'Las que leíste o viste sin añadirlas',
          tracking: 'Enlaces con AniList y MyAnimeList',
          logins: parts.logins ? (
            <span className="text-[var(--md-error)]">Quien tenga el archivo podrá usar esas cuentas. Guárdalo en un lugar seguro.</span>
          ) : (
            loginsHere(withSettings)
          ),
        }}
      />
      <InfoRow>Las descargas y las extensiones no van en la copia. Tu sesión de Kaniyomi y el PIN de la aplicación no se guardan nunca.</InfoRow>
      {incomplete && (
        <Dialog icon={CircleAlert} title="Copia incompleta" onClose={onBack} actions={<TextButton onClick={onBack}>Cerrar</TextButton>}>
          <p className="break-words">Se creó {incomplete.fileName}, pero no se pudo leer todo. Falta:</p>
          <ul className="list-disc py-3 pl-5 text-[var(--md-on-surface)]">
            {incomplete.missing.map((what) => (
              <li key={what}>{what}</li>
            ))}
          </ul>
          <p>Conserva tus copias anteriores y vuelve a crearla.</p>
        </Dialog>
      )}
    </Pane>
  );
}

const partNames = (parts: BackupParts) =>
  Object.entries(parts)
    .filter(([, on]) => on)
    .map(([part]) => part)
    .join(', ');

const joined = (list: readonly string[]) => (list.length > 1 ? `${list.slice(0, -1).join(', ')} y ${list.at(-1)}` : (list[0] ?? ''));

function loginsHere(withSettings: boolean): string {
  const list = joined([isConnected('anilist') && 'AniList', isConnected('mal') && 'MyAnimeList', withSettings && 'contraseñas de las fuentes'].filter((s): s is string => Boolean(s)));
  return list.charAt(0).toUpperCase() + list.slice(1);
}

/* ───────────── restore ───────────── */

const plural = (n: number, one: string, many: string) => `${formatCount(n)} ${n === 1 ? one : many}`;

function detailsOf(c: BackupContents): Partial<Record<BackupPart, string>> {
  const LOGINS: Record<string, string> = { anilist: 'AniList', mal: 'MyAnimeList', sources: 'fuentes' };
  const [chapters, episodes] = [c.manga > 0, c.anime > 0];
  const rows = chapters === episodes ? plural(c.progress, 'capítulo o episodio', 'capítulos y episodios') : chapters ? plural(c.progress, 'capítulo', 'capítulos') : plural(c.progress, 'episodio', 'episodios');
  return {
    library: joined([c.manga > 0 && plural(c.manga, 'manga', 'mangas'), c.anime > 0 && plural(c.anime, 'anime', 'animes')].filter((s): s is string => Boolean(s))),
    progress: rows,
    outside: formatCount(c.outside),
    bookmarks: formatCount(c.bookmarks),
    tracking: formatCount(c.tracking),
    categories: formatCount(c.categories),
    repos: formatCount(c.repos),
    sourceSettings: plural(c.sourceSettings, 'fuente', 'fuentes'),
    logins: joined(c.logins.map((kind) => LOGINS[kind] ?? kind)),
  };
}

/** Said at once; the rest, on request. */
const NAMES_SHOWN = 3;

function MissingCard({ names }: { names: readonly string[] }) {
  const list = (
    <ul className="flex flex-col gap-1.5 pb-1 text-[14px] leading-5 text-[var(--md-on-surface)]">
      {names.map((name) => (
        <li key={name} className="break-words">
          {name}
        </li>
      ))}
    </ul>
  );
  return (
    <section aria-label="Fuentes que faltan" className="mx-4 mt-3 flex flex-col gap-2 rounded-2xl bg-[var(--md-surface-container)] px-4 py-3 text-[13px] leading-[19px] text-[var(--md-on-surface-variant)]">
      <h2 className="font-[inherit] text-[14px] leading-5 font-medium text-[var(--md-on-surface)]">{names.length === 1 ? 'Falta 1 fuente' : `Faltan ${formatCount(names.length)} fuentes`}</h2>
      <p>Sus obras se restauran igual, y podrás abrirlas cuando instales la extensión.</p>
      {names.length <= NAMES_SHOWN ? list : <Disclosure label="Ver cuáles">{list}</Disclosure>}
    </section>
  );
}

const madeOn = (at: number) => new Date(at).toLocaleString('es', { dateStyle: 'medium', timeStyle: 'short' });

export function BackupRestoreScreen({ ctx, onBack }: { ctx: SettingsCtx; onBack: () => void }) {
  const [backup] = useState(getPicked);
  if (!backup) {
    return (
      <Pane title="Restaurar copia" onBack={onBack}>
        <InfoRow>Elige antes una copia en Datos y almacenamiento.</InfoRow>
      </Pane>
    );
  }
  return <RestoreScreen backup={backup} ctx={ctx} onBack={onBack} />;
}

function RestoreScreen({ backup, ctx, onBack }: { backup: PickedBackup; ctx: SettingsCtx; onBack: () => void }) {
  const { app } = ctx;
  const { blob, name, contents, origin, madeAt, missing } = backup;
  const [has] = useState(() => partsOf(contents));
  const [parts, setParts] = useState<BackupParts>({ ...has, logins: false });
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<RestoreResult | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const restore = async () => {
    const picked = normalizeParts(parts);
    log.breadcrumb('user', `Restaurar copia · ${partNames(picked)}`);
    setRunning(true);
    try {
      setResult(await restoreFile(blob, name, ctx, picked, backup.json));
    } catch (e) {
      setFailure(plainSentence(e, 'la copia no se pudo restaurar. Para saber por qué, exporta los registros en Ajustes → Avanzado'));
    } finally {
      setRunning(false);
      // Library, categories and history reload from here, also after a partial restore.
      app.bumpData();
      void app.refreshExtensions(false);
      void refreshStats();
    }
  };
  const close = () => {
    setPicked(null);
    onBack();
  };

  const nothing = !anyPart(has);
  const connected = isConnected('anilist') || isConnected('mal');
  return (
    <Pane title="Restaurar copia" onBack={onBack} action={{ label: 'Restaurar', onClick: () => void restore(), disabled: !anyPart(parts) || running }}>
      <Row
        icon={FileArchive}
        title={<FileName>{name}</FileName>}
        subtitle={[`Copia de ${origin}`, madeAt && madeOn(madeAt), formatBytes(blob.size)].filter(Boolean).join(' · ')}
      />
      <p className="px-4 text-[13px] leading-[19px] text-[var(--md-on-surface-variant)]">
        {nothing ? 'Esta copia no tiene nada que Kaniyomi pueda restaurar.' : 'Lo que elijas se añade a lo que ya tienes. No se borra nada de tu biblioteca.'}
      </p>
      {missing.length > 0 && parts.library && <MissingCard names={missing} />}
      <PartRows
        parts={parts}
        onChange={setParts}
        has={has}
        details={detailsOf(contents)}
        subtitles={{
          tracking: connected ? undefined : 'Conecta tu cuenta en Ajustes → Seguimiento para usarlo',
          settings: 'Sustituyen a los que tienes ahora',
          sourceSettings: 'Sustituyen a los de las fuentes que tengas instaladas',
          logins: 'Las cuentas que ya tengas conectadas no cambian',
        }}
      />
      {(contents.foreignSettings || contents.damaged > 0) && (
        <InfoRow>
          {[
            contents.damaged > 0 && `${plural(contents.damaged, 'obra del archivo está dañada y no se podrá restaurar', 'obras del archivo están dañadas y no se podrán restaurar')}.`,
            contents.foreignSettings && `Los ajustes de ${origin} no sirven en Kaniyomi.`,
          ]
            .filter(Boolean)
            .join('\n')}
        </InfoRow>
      )}
      {running && (
        <Dialog title="Restaurando copia" busy onClose={() => undefined}>
          <div className="flex items-center gap-4 pb-6">
            <Spinner size={28} /> No cierres la aplicación.
          </div>
        </Dialog>
      )}
      {result && <ResultDialog result={result} ctx={ctx} onClose={close} />}
      {failure && (
        <Dialog icon={TriangleAlert} title="No se pudo restaurar la copia" onClose={() => setFailure(null)} actions={<TextButton onClick={() => setFailure(null)}>Cerrar</TextButton>}>
          <p className="break-words text-[var(--md-on-surface)]">{failure}</p>
        </Dialog>
      )}
    </Pane>
  );
}
