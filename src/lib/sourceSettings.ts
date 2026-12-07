/** Pure logic of the settings that Mihon/Aniyomi extensions declare for their sources. */
import type { SourcePreference } from '@shared/types';

const ADDRESS = String.raw`(?:(?:server|base|host|site|api)[ _-]?)?(?:url|address|host|server|domain|dirección|servidor)`;

/**
 * What extensions say when the user has not configured them, and what OkHttp and `java.net.URL` say
 * when the extension builds a request with an empty address. Extensions write in English or Spanish.
 */
const NEEDS_SETTINGS = [
  /\b(?:settings|preferences|ajustes|preferencias)\b/i,
  /\b(?:username|password|api key|contraseña)\b/i,
  /no scheme was found|no protocol:|invalid url host: ""/i,
  // The placeholder of extensions without a site of their own, such as «FoolSlide Customizable».
  /failed to connect to (?:localhost)?\/127\.0\.0\.1\b/i,
  // Only words in between, so that «Unable to resolve host "x.invalid": No address…» does not count.
  new RegExp(String.raw`\b(?:set|enter|provide|specify|configure|missing|empty|invalid|falta|introduce|configura)\b[\p{L}\s]{0,24}?\s${ADDRESS}\b`, 'iu'),
  new RegExp(String.raw`\b${ADDRESS}\b[\p{L}\s]{0,12}?\s(?:not set|unset|missing|empty|blank|required|not configured|vací[ao]|sin configurar)`, 'iu'),
];

/** Whether the way out of a source's error is its settings screen. */
export function needsSettings(message: string | null | undefined): boolean {
  return Boolean(message) && NEEDS_SETTINGS.some((pattern) => pattern.test(message!));
}

/** Second line of a row. The extension's own summary wins; a choice without one shows what is chosen. */
export function preferenceSummary(pref: SourcePreference): string | undefined {
  if (pref.type === 'unsupported') return 'Este ajuste solo se puede cambiar en Mihon o Aniyomi.';
  if (pref.summary) return pref.summary;
  if (pref.type === 'list') return pref.options.find((o) => o.value === pref.value)?.label;
  if (pref.type === 'multi') {
    const chosen = pref.options.filter((o) => pref.value.includes(o.value));
    return chosen.map((o) => o.label).join(', ') || undefined;
  }
  return undefined;
}

/** The rows to draw: without hidden ones, nor headers that would be blank or have nothing under them. */
export function visiblePreferences(prefs: readonly SourcePreference[]): SourcePreference[] {
  const shown = prefs.filter((p) => p.visible && (p.title || preferenceSummary(p)));
  return shown.filter((p, i) => p.type !== 'category' || (i + 1 < shown.length && shown[i + 1].type !== 'category'));
}
