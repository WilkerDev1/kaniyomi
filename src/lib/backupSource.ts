/**
 * Titles of a `.tachibk` copy whose source was not on this device when it was restored. They are
 * saved with `backup:<id>`, the id of the Android source, which is the one its extension has: once
 * it is installed, they open with it. The saved id stays as it is, as with those of another device
 * (docs/SYNC_EDGE_CASES.md §3).
 */
import type { ExtensionMeta, MediaType } from '@shared/types';
import { resolveCrossDeviceSource, type MissingExtensionIntervention, type SourceContext, type SourceResolution } from './syncResolver';

/** Stands for the package while no repository says it: it is in no real one. */
const NO_PACKAGE = '-';

/** `resolveCrossDeviceSource`, which also knows where the titles of a copy belong. */
export function resolveSavedSource(
  entry: { sourceId: string; type: MediaType; title: string; url: string },
  extensions: readonly ExtensionMeta[],
  context: SourceContext,
): SourceResolution {
  const id = /^backup:(-?\d+)$/.exec(entry.sourceId)?.[1];
  if (!id) return resolveCrossDeviceSource(entry, extensions, context);
  const pkg = context.catalog?.find((e) => e?.type === entry.type && e.sources?.some((s) => String(s.id) === id))?.pkg;
  const found = resolveCrossDeviceSource({ ...entry, sourceId: `apk-${entry.type}::${pkg ?? NO_PACKAGE}::${id}` }, extensions, context);
  if (found.status !== 'missing') return found;
  const { intervention } = found;
  const actions = intervention.actions.filter((a) => pkg || a.kind === 'migrate-search').map((a, i) => ({ ...a, primary: i === 0 }));
  return {
    status: 'missing',
    intervention: { ...intervention, id: `missing:${entry.sourceId}`, sourceId: entry.sourceId, pkg, origin: 'unknown', hint: pkg ? intervention.hint : undefined, actions },
  };
}

/** What to do about a title of a copy whose source, `name`, is not here. */
export function missingAdvice({ pkg, hint }: MissingExtensionIntervention, name: string): string {
  const start = `Esta obra viene de una copia y ${name} no está instalada`;
  if (!pkg) return `${start}. Ninguno de tus repositorios tiene su extensión: añade en Extensiones el que la tenga e instálala, o cámbiala de fuente`;
  // There is something to do before installing it, such as signing in.
  if (hint) return `${start}. ${hint}`;
  return `${start}. Instala su extensión y se abrirá aquí con tu progreso, o cámbiala de fuente`;
}
