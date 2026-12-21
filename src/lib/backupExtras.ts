/**
 * What a copy of Kaniyomi has besides the library: settings of the app, settings of the sources and logins. Read from
 * this device to save them, and put in place when they are restored. Both kinds of copy use it.
 *
 * Never in here, picked or not: the session of the Kaniyomi account, the keys of the bridges, the lock of the app and
 * cookies. The core drops them again (`clean` in src-tauri/src/backup.rs).
 */
import type { AppSettings, ExtensionMeta, SourcePreference, SourcePreferenceValue } from '@shared/types';
import { rawApi } from './api';
import { log } from './diagnostics';
import { formatCount } from './format';
import { BACKEND_SETTING_KEYS, exportPreferences, importPreferences, pickBackendSettings } from './preferences';
import { loginsMustWait } from './syncOwner';
import { PROVIDER_LABEL, exportTrackerLogins, importTrackerLogins } from './trackerStore';

type Values = Record<string, SourcePreferenceValue>;
/** By source id. */
export type SourceValues = Record<string, { name: string; values: Values }>;

const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/* ───────────────────────── settings of the app ───────────────────────── */

/** Of this machine: they mean nothing in another one. */
const NON_PORTABLE: ReadonlyArray<(typeof BACKEND_SETTING_KEYS)[number]> = ['userExtensionsDir', 'proxyPort'];

/** `https://user:password@host` without the user and the password. */
function withoutAccount(value: unknown): unknown {
  if (typeof value !== 'string' || !value.includes('@') || !URL.canParse(value)) return value;
  const url = new URL(value);
  if (!url.username && !url.password) return value;
  url.username = url.password = '';
  return url.href;
}

function portable(settings: unknown): Partial<AppSettings> {
  const picked = Object.entries(pickBackendSettings(settings)).filter(([key]) => !(NON_PORTABLE as readonly string[]).includes(key));
  return Object.fromEntries(picked.map(([key, value]) => [key, withoutAccount(value)]));
}

export const appSettingsToSave = (settings: AppSettings | null) => ({ preferences: exportPreferences(), settings: settings ? portable(settings) : {} });

/** `apply`: saves the settings that the core keeps. */
export async function restoreAppSettings(saved: unknown, apply: (patch: Partial<AppSettings>) => Promise<void>): Promise<{ preferences: boolean; settings: boolean; warnings: string[] }> {
  const { preferences, settings } = isRecord(saved) ? saved : {};
  const out = { preferences: false, settings: false, warnings: [] as string[] };
  if (isRecord(preferences) && Object.keys(preferences).length) {
    const patch = { ...preferences };
    // Its category may not be here: new titles would go to one that does not exist.
    if (typeof patch.defaultCategory === 'string' && !['Por defecto', 'Default', ''].includes(patch.defaultCategory)) {
      const here = await rawApi().listCategories().catch(() => []);
      if (!here.some((c) => c.name === patch.defaultCategory)) delete patch.defaultCategory;
    }
    importPreferences(patch);
    out.preferences = true;
  }
  const patch = portable(settings);
  const here = Object.entries(patch).length ? await rawApi().getSettings().catch(() => null) : null;
  // The same address, which here has the user and the password that the copy leaves out: this one is better.
  for (const key of Object.keys(patch) as Array<keyof AppSettings>) if (here && patch[key] !== here[key] && patch[key] === withoutAccount(here[key])) delete patch[key];
  if (Object.keys(patch).length) {
    try {
      await apply(patch);
      out.settings = true;
    } catch (err) {
      log.error('restore', 'restore.settings_failed', 'Los ajustes de la copia no se pudieron aplicar', { step: 'settings' }, err);
      out.warnings.push('Los ajustes de la copia no se pudieron aplicar');
    }
  }
  return out;
}

/* ───────────────────────── settings of the sources ───────────────────────── */

const plainKey = (key: string) => key.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
/** The same words as `is_forbidden` and `is_secret` of the core. */
const FORBIDDEN = /cookie|applock|session|deviceid|synctoken/;
const SECRET = /pass|pwd|token|secret|apikey|opds|contrase[nñ]a|clave|credential/;

const VALUED = ['text', 'list', 'multi', 'switch', 'checkbox', 'slider'];
type Valued = SourcePreference & { value?: string | string[] | boolean | number };
const hasValue = (p: SourcePreference): p is Valued => VALUED.includes(p.type);

/** What the user changed in a source, with what is secret apart. */
export function splitPreferences(prefs: readonly SourcePreference[]): { open: Values; secret: Values } {
  const out = { open: {} as Values, secret: {} as Values };
  for (const p of prefs) {
    if (!p.key || !hasValue(p) || p.value === undefined) continue;
    if (JSON.stringify(p.value) === JSON.stringify((p as { defaultValue?: unknown }).defaultValue)) continue;
    const key = plainKey(p.key);
    if (FORBIDDEN.test(key)) continue;
    // Extensions of other people: the title may say it better than the key.
    const secret = SECRET.test(key) || SECRET.test(plainKey(p.title ?? '')) || (p.type === 'text' && p.input === 'password') || withoutAccount(p.value) !== p.value;
    out[secret ? 'secret' : 'open'][p.id] = p.value;
  }
  return out;
}

/** An extension that does not answer must not hold the copy. */
const SOURCE_TIMEOUT_MS = 8_000;
const AT_ONCE = 3;

const inTime = <T>(job: Promise<T>): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('La extensión no respondió a tiempo')), SOURCE_TIMEOUT_MS);
  });
  return Promise.race([job, late]).finally(() => clearTimeout(timer));
};

async function eachAtOnce<T>(items: readonly T[], job: (item: T) => Promise<void>): Promise<void> {
  const left = [...items];
  await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
      for (let next = left.shift(); next !== undefined; next = left.shift()) await job(next);
    }),
  );
}

async function readSourceSettings(extensions: readonly ExtensionMeta[]): Promise<{ open: SourceValues; secret: SourceValues; unread: number }> {
  const out = { open: {} as SourceValues, secret: {} as SourceValues, unread: 0 };
  await eachAtOnce(extensions.filter((e) => e.configurable), async ({ id, name }) => {
    try {
      const { open, secret } = splitPreferences(await inTime(rawApi().getSourcePreferences(id)));
      if (Object.keys(open).length) out.open[id] = { name, values: open };
      if (Object.keys(secret).length) out.secret[id] = { name, values: secret };
    } catch (err) {
      out.unread++;
      log.warn('backup', 'backup.source_settings_unread', 'Los ajustes de una fuente no van en la copia', { 'source.id': id, 'source.name': name }, err);
    }
  });
  return out;
}

/** Only in the sources that are here: `skipped` has the names of the others. */
async function writeSourceSettings(saved: unknown, extensions: readonly Pick<ExtensionMeta, 'id' | 'configurable'>[]): Promise<{ done: number; skipped: string[]; refused: string[] }> {
  const out = { done: 0, skipped: [] as string[], refused: [] as string[] };
  const here = new Set(extensions.filter((e) => e.configurable).map((e) => e.id));
  const sources = Object.entries(isRecord(saved) ? saved : {}).flatMap(([id, source]) =>
    isRecord(source) && isRecord(source.values) ? [{ id, name: typeof source.name === 'string' && source.name.trim() ? source.name : id, values: source.values }] : [],
  );
  await eachAtOnce(sources, async ({ id, name, values }) => {
    if (!here.has(id)) return void out.skipped.push(name);
    try {
      let known = await inTime(rawApi().getSourcePreferences(id));
      let refused = false;
      for (const [key, value] of Object.entries(values)) {
        const mine = known.find((p) => p.id === key);
        // Another version of the extension may not have it, or keep another kind of value there.
        if (!mine || !hasValue(mine) || !sameKind(mine, value)) continue;
        const change = await inTime(rawApi().setSourcePreference(id, key, value as SourcePreferenceValue));
        refused ||= !change.accepted;
        known = change.preferences;
      }
      if (refused) out.refused.push(name);
      out.done++;
    } catch (err) {
      out.refused.push(name);
      log.warn('restore', 'restore.source_settings_failed', 'Los ajustes de una fuente no se pudieron aplicar', { 'source.id': id, 'source.name': name }, err);
    }
  });
  return out;
}

function sameKind(p: Valued, value: unknown): boolean {
  if (p.type === 'multi') return Array.isArray(value) && value.every((v) => typeof v === 'string');
  if (p.type === 'switch' || p.type === 'checkbox') return typeof value === 'boolean';
  return p.type === 'slider' ? typeof value === 'number' : typeof value === 'string';
}

/* ───────────────────────── save ───────────────────────── */

export interface ExtrasToSave {
  settings?: unknown;
  sourceSettings?: SourceValues;
  logins?: Record<string, unknown>;
  sourceNames: Record<string, string>;
  /** What could not be read, in the words of the user. */
  missing: string[];
}

export async function readExtras(parts: { settings: boolean; sourceSettings: boolean; logins: boolean }): Promise<ExtrasToSave> {
  const bridge = rawApi();
  const missing: string[] = [];
  const extensions = await Promise.resolve()
    .then(() => bridge.listExtensions())
    .catch((err: unknown): ExtensionMeta[] => {
      if (parts.sourceSettings || parts.logins) missing.push('Los ajustes de las fuentes');
      log.warn('backup', 'backup.extensions_unread', 'No se pudo leer qué extensiones hay para la copia', undefined, err);
      return [];
    });
  const out: ExtrasToSave = { sourceNames: Object.fromEntries(extensions.map((e) => [e.id, e.name])), missing };
  if (parts.settings) {
    const settings = await Promise.resolve()
      .then(() => bridge.getSettings())
      .catch((err: unknown) => {
        log.warn('backup', 'backup.settings_unread', 'Una parte de los ajustes no va en la copia', undefined, err);
        missing.push('Una parte de los ajustes de la app');
        return null;
      });
    out.settings = appSettingsToSave(settings);
  }
  if (!parts.sourceSettings && !parts.logins) return out;
  const { open, secret, unread } = await readSourceSettings(extensions);
  if (unread) missing.push(unread === 1 ? 'Los ajustes de 1 fuente' : `Los ajustes de ${formatCount(unread)} fuentes`);
  if (parts.sourceSettings && Object.keys(open).length) out.sourceSettings = open;
  if (parts.logins) out.logins = { ...exportTrackerLogins(), ...(Object.keys(secret).length && { sources: secret }) };
  return out;
}

/* ───────────────────────── restore ───────────────────────── */

export interface ExtrasRestored {
  settings: boolean;
  sourceSettings: number;
  /** Accounts connected and sources with their password again. */
  logins: number;
  warnings: string[];
}

const listed = (names: readonly string[]) => {
  const said = names.slice(0, 5).map((n) => `«${n}»`);
  if (names.length > said.length) return `${said.join(', ')} y ${formatCount(names.length - said.length)} más`;
  return said.length > 1 ? `${said.slice(0, -1).join(', ')} y ${said.at(-1)}` : (said[0] ?? '');
};

/** What the copy has and the user picked: the rest is not even passed here. */
export async function restoreExtras(
  { settings, sourceSettings, logins }: { settings?: unknown; sourceSettings?: unknown; logins?: unknown },
  apply: (patch: Partial<AppSettings>) => Promise<void>,
  extensions: readonly Pick<ExtensionMeta, 'id' | 'configurable'>[],
): Promise<ExtrasRestored> {
  const out: ExtrasRestored = { settings: false, sourceSettings: 0, logins: 0, warnings: [] };
  if (settings !== undefined) {
    const done = await restoreAppSettings(settings, apply);
    out.settings = done.preferences || done.settings;
    out.warnings.push(...done.warnings);
  }
  const skipped = new Set<string>();
  const refused = new Set<string>();
  const put = async (values: unknown) => {
    const done = await writeSourceSettings(values, extensions);
    done.skipped.forEach((name) => skipped.add(name));
    done.refused.forEach((name) => refused.add(name));
    return done.done;
  };
  if (sourceSettings !== undefined) out.sourceSettings = await put(sourceSettings);
  const wait = isRecord(logins) ? loginsMustWait() : null;
  if (wait) out.warnings.push(`Los inicios de sesión no se restauraron. ${wait}`);
  else if (isRecord(logins)) {
    const accounts = importTrackerLogins(logins);
    out.logins = accounts.added.length + (await put(logins.sources));
    for (const p of accounts.kept) out.warnings.push(`Aquí ya había una cuenta de ${PROVIDER_LABEL[p]} conectada y sigue siendo esa`);
  }
  if (skipped.size) out.warnings.push(`Faltan los ajustes de ${listed([...skipped])}: instala ${skipped.size === 1 ? 'su extensión' : 'sus extensiones'} y vuelve a restaurar esta copia`);
  if (refused.size) out.warnings.push(`Algunos ajustes de ${listed([...refused])} no se pudieron aplicar. Revísalos en Extensiones`);
  return out;
}
