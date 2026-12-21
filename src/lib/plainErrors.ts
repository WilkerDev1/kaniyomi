/**
 * What the user reads of an error. The technical text («Database error: database is locked») is for the
 * logs, where `api()` and the callers already leave it.
 */
import { errorMessage } from './api';
import { classifyError } from './sourceHealth';

/** Titles and names are of the user, in any language: they do not say in which one the sentence is. */
const NAMES = /«[^»]*»|“[^”]*”/g;
const SPANISH = /[áéíóúñ¿¡]|\b(?:el|la|los|las|de|del|un|una|en|que|se|es|para|por|con|sin|su|sus|ya|hay)\b/i;
const TECHNICAL =
  /https?:|\bHTTP\b|\b(?:the|is|of|to|at|was|not|and|from|failed|failure|invalid|unable|cannot|could|unexpected|unknown|missing|exception|undefined|null|os error|denied|refused|timed?|timeout|database|sql\w*|disk|panicked|status|locked|code|token|json\.parse)\b|\w+Error\b|[{}<>[\]]|\w::\w|\/data\/|\b0x[\da-f]+\b/i;
/** ENOSPC, EACCES: capitals, unlike «estaban». */
const ERRNO = /\bE[A-Z]{4,}\b/;

const isPlain = (text: string): boolean => {
  const own = text.replace(NAMES, '');
  return SPANISH.test(own) && !TECHNICAL.test(own) && !ERRNO.test(own);
};

const KNOWN: ReadonlyArray<[RegExp, string]> = [
  [/no space left|(?:disk|database).{0,12}\bfull\b|ENOSPC|quota/i, 'no queda espacio en el dispositivo'],
  [/database (?:table )?is (?:locked|busy)|SQLITE_(?:BUSY|LOCKED)/i, 'Kaniyomi estaba ocupada guardando otros datos'],
  [/malformed|not a database|SQLITE_CORRUPT|disk i\/o/i, 'la base de datos de Kaniyomi está dañada o no se puede leer'],
  [/invalid backup/i, 'el archivo no es una copia válida o está dañado'],
  [/permission denied|EACCES|EPERM|read-?only|not allowed/i, 'Kaniyomi no tiene permiso para usar ese archivo o carpeta'],
  [/no such file|ENOENT|file not found/i, 'el archivo ya no existe'],
];

/** The reason of an error in plain Spanish, without its final stop, or null when it is nothing a reader would understand. */
export function plainReason(err: unknown): string | null {
  const text = errorMessage(err).replace(/\s+/g, ' ').trim();
  // The sentence, or the part of it before a technical detail: «No se pudo leer (os error 5)».
  for (let head = text; head; ) {
    if (isPlain(head)) return head.replace(/[.:\s]+$/, '');
    const shorter = head.replace(/\s*\([^()]*\)\.?$/, '');
    const colon = head.lastIndexOf(': ');
    head = shorter !== head ? shorter : colon > 0 ? head.slice(0, colon) : '';
  }
  const known = KNOWN.find(([pattern]) => pattern.test(text));
  if (known) return known[1];
  const { kind, reason } = classifyError(err);
  if (reason === 'challenge') return 'la web de la fuente pide una verificación que Kaniyomi no se salta';
  if (kind === 'network') return 'no hay conexión o el servicio no responde';
  if (kind === 'blocked' || kind === 'cooldown') return 'el sitio ha limitado las peticiones. Vuelve a intentarlo más tarde';
  if (kind === 'server') return 'el servicio no funciona en este momento';
  return null;
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** «No se pudo exportar: no queda espacio en el dispositivo», or only «No se pudo exportar». */
export function withReason(what: string, err: unknown): string {
  const reason = plainReason(err);
  return reason ? `${what}: ${reason.replace(/^(?:El|La|Los|Las|Un|Una|Este|Esta|No|Se|Ya)(?= )/, (word) => word.toLowerCase())}` : what;
}

/** An error, or a message of the core, as a sentence of its own; `fallback` when it cannot be told. */
export const plainSentence = (err: unknown, fallback: string): string => `${capital(plainReason(err) ?? fallback).replace(/\.$/, '')}.`;

/** Messages of the core as sentences: technical ones become a single `fallback`, and nothing is said twice. */
export const plainSentences = (messages: readonly string[], fallback: string): string[] => [...new Set(messages.map((m) => plainSentence(m, fallback)))];
