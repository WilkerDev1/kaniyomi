/**
 * Writes the diagnostic log to a file. It only talks to the core, so it also works from the crash
 * screen, when the app's context is what failed.
 */
import type { AppSettings, DiagnosticsExportInput, ExtensionMeta } from '@shared/types';
import { hasDesktopBridge, rawApi } from '@/lib/api';
import { log, redactUrl } from '@/lib/diagnostics';
import { getPreferences } from '@/lib/preferences';
import { getServerUrl, getSession } from '@/lib/socialClient';
import { sourceHealth } from '@/lib/sourceHealth';
import { downloadBlob } from './backups';

/** What the file holds, said before it is exported. */
export const EXPORT_CONTENTS = 'Incluye títulos, fuentes y direcciones de servidores, sin contraseñas';

const pad = (n: number) => String(n).padStart(2, '0');
export const logsFileName = (d = new Date()): string =>
  `kaniyomi-logs-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.json`;

const ANSWER_MS = 8_000;

/** The answer of the core, or `fallback` when it fails or does not come. */
export function answerOr<T>(call: () => Promise<T>, fallback: T, ms = ANSWER_MS): Promise<T> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(fallback), ms);
    const done = (value: T) => {
      clearTimeout(timer);
      resolve(value);
    };
    // `call` may also throw at once, without a bridge.
    Promise.resolve()
      .then(call)
      .then(done, () => done(fallback));
  });
}

/** The sync settings as they are stored: this also runs from the crash screen, without the sync module. */
function syncSummary(): DiagnosticsExportInput['sync'] {
  const read = (key: string): Record<string, unknown> => {
    try {
      const value: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
      return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };
  const prefs = read('kaniyomi:sync.prefs');
  // One mark per account: only the times, never whose they are.
  const marks = Object.values(read('kaniyomi:sync.lastSync')).flatMap((m) => (m && typeof m === 'object' ? Object.values(m) : []));
  const times = marks.filter((t): t is number => typeof t === 'number');
  return { auto: prefs.auto === true, library: prefs.library !== false, history: prefs.history !== false, lastSyncAt: times.length ? Math.max(...times) : null };
}

/** State of the app that explains most failures. Nothing secret: no tokens, PIN, scripts or accounts. */
async function exportInput(known: { extensions?: readonly ExtensionMeta[]; settings?: AppSettings | null }): Promise<DiagnosticsExportInput> {
  const core = rawApi();
  const [library, categories, list, settings] = await Promise.all([
    answerOr(() => core.getLibrary(), []),
    answerOr(() => core.listCategories(), []),
    known.extensions ?? answerOr<readonly ExtensionMeta[]>(() => core.listExtensions(), []),
    known.settings ?? answerOr<AppSettings | null>(() => core.getSettings(), null),
  ]);
  const prefs = getPreferences();

  const extensions = new Map<string, DiagnosticsExportInput['extensions'][number]>();
  for (const e of list) {
    const id = e.apkPkg ?? e.id;
    const same = extensions.get(id);
    if (same) {
      same.sources = (same.sources ?? 1) + 1;
      if (same.lang !== e.lang) same.lang = 'all';
      same.enabled ||= e.enabled !== false;
      continue;
    }
    extensions.set(id, { id, name: e.name, pkg: e.apkPkg, version: e.version, lang: e.lang, type: e.type, enabled: e.enabled !== false, sources: 1, origin: e.sourceOrigin });
  }

  // Without a list of extensions every source would look unknown.
  const installed = list.length ? new Set(list.map((e) => e.id)) : null;
  const unknownSources: Record<string, number> = {};
  if (installed) for (const e of library) if (!installed.has(e.sourceId)) unknownSources[e.sourceId] = (unknownSources[e.sourceId] ?? 0) + 1;

  return {
    webview: navigator.userAgent,
    settingsSummary: {
      languages: settings?.preferredLangs,
      suwayomiEnabled: settings?.suwayomiEnabled,
      suwayomiUrl: settings?.suwayomiEnabled ? redactUrl(settings.suwayomiUrl) : undefined,
      animeBridgeEnabled: settings?.animeBridgeEnabled,
      animeBridgeUrl: settings?.animeBridgeEnabled ? redactUrl(settings.animeBridgeUrl) : undefined,
      proxyPort: settings?.proxyPort,
      syncSignedIn: getSession() !== null,
      syncServer: redactUrl(getServerUrl()),
      online: navigator.onLine,
      showNsfw: prefs.showNsfw,
      globalSearchConcurrent: prefs.globalSearchConcurrent,
      globalUpdateFrequency: prefs.globalUpdateFrequency,
      autoBackupFrequency: prefs.autoBackupFrequency,
      dohProvider: prefs.dohProvider,
      customUserAgent: prefs.customUserAgent !== '',
      incognitoMode: prefs.incognitoMode,
      readerMode: prefs.readerMode,
      readerPreload: prefs.readerPreload,
      readerBuffer: prefs.readerBuffer,
      playerBackend: prefs.playerBackend,
      decoderHwdec: prefs.decoderHwdec,
      downloadWifiOnly: prefs.downloadWifiOnly,
      saveAsCbz: prefs.saveAsCbz,
      viewport: `${window.innerWidth}x${window.innerHeight} @${window.devicePixelRatio}`,
    },
    sourceHealth: Object.values(sourceHealth.getSnapshot()),
    sync: syncSummary(),
    extensions: [...extensions.values()],
    library: {
      manga: library.filter((e) => e.type === 'manga').length,
      anime: library.filter((e) => e.type === 'anime').length,
      categories: categories.length,
      unknownSources,
    },
  };
}

/**
 * Android opens the share sheet, because its webview cannot save files; elsewhere it is a download.
 * What `known` leaves out is asked to the core. Returns the message for the user, if any.
 */
export async function exportLogs(known: { extensions?: readonly ExtensionMeta[]; settings?: AppSettings | null } = {}): Promise<string | null> {
  await answerOr(() => log.flush(true), undefined);
  const input = await exportInput(known);
  const name = logsFileName();
  if (hasDesktopBridge() && /android/i.test(navigator.userAgent)) {
    await rawApi().shareDiagnostics(input, name);
    return null;
  }
  downloadBlob(new Blob([await rawApi().exportDiagnostics(input)], { type: 'application/json' }), name);
  return `Registros exportados a Descargas · ${name}`;
}
