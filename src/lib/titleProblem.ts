/**
 * Why a title could not be read from its source, for the user. The error itself is technical, often in
 * English and with a whole address in it: it goes to the log, never to the screen.
 */
import { classifyError, isDeviceOffline } from './sourceHealth';

export type TitleProblem =
  /** The site answered that it does not have the title any more. */
  | 'gone'
  | 'offline'
  /** The site did not answer. */
  | 'silent'
  /** The site answers with errors. */
  | 'failing'
  | 'refused'
  /** The site asks for a browser check. */
  | 'protected'
  | 'other';

const kindOf = (err: string): TitleProblem => {
  const { kind, httpStatus, reason } = classifyError(err);
  switch (kind) {
    case 'network':
      return 'silent';
    case 'server':
      return 'failing';
    case 'cooldown':
    case 'blocked':
      return reason === 'challenge' ? 'protected' : 'refused';
    case 'answered':
      return httpStatus === 404 || httpStatus === 410 ? 'gone' : 'other';
    default:
      return 'other';
  }
};

/** What explains the rest goes first: `errors` are those of the data and of the chapters. */
const FIRST: readonly TitleProblem[] = ['gone', 'protected', 'refused', 'failing', 'silent', 'other'];

export function titleProblem(errors: ReadonlyArray<string | null | undefined>, offline = isDeviceOffline()): TitleProblem | null {
  const found = errors.flatMap((err) => (err ? [kindOf(err)] : []));
  // Without a connection, only what a site did answer says something about it.
  if (offline && found.some((kind) => kind === 'silent' || kind === 'other')) return 'offline';
  return FIRST.find((kind) => found.includes(kind)) ?? null;
}

export interface ProblemText {
  title: string;
  text: string;
  /** Trying again will not help: the way out is another source. */
  migrate: boolean;
}

/** `noun`: «capítulos» or «episodios». `saved`: those of this device are on screen. */
export function problemText(problem: TitleProblem, { source, noun, saved }: { source: string; noun: string; saved: boolean }): ProblemText {
  const kept = saved ? `Abajo están los ${noun} que este dispositivo recuerda, con tu progreso.` : '';
  const say = (title: string, text: string, migrate = false): ProblemText => ({ title, text: [text, kept].filter(Boolean).join(' '), migrate });
  switch (problem) {
    case 'gone':
      return say(`${source} ya no tiene esta obra`, saved ? 'Migra a otra fuente para seguir.' : 'Puedes buscarla en otra fuente.', true);
    case 'offline':
      return say('Sin conexión a internet', 'Se cargará sola cuando vuelva.');
    case 'silent':
      return say(`${source} no responde`, 'Puede ser la fuente o tu conexión.');
    case 'failing':
      return say(`${source} está fallando`, 'Es un problema del sitio y suele durar poco.');
    case 'protected':
      return say(`${source} está protegida por su web`, 'Kaniyomi no se salta su verificación. Migra a otra fuente.', true);
    case 'refused':
      return say(`${source} rechazó la petición`, 'Prueba dentro de un rato.');
    default:
      return say('No se pudo cargar esta obra', `${source} dio una respuesta inesperada.`);
  }
}
