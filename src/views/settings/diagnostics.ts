/** In-memory log of warnings and errors since launch, for «Compartir los registros de fallos». */
import type { AppInfo } from '@/context/AppContext';
import { getPreferences } from '@/lib/preferences';

const MAX_LINES = 500;
const lines: string[] = [];

function describe(v: unknown): string {
  if (v instanceof Error) return v.stack ?? `${v.name}: ${v.message}`;
  if (typeof v === 'string') return v;
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

/** Session tokens can travel in URLs and headers that end up in an error message. */
function redact(text: string): string {
  return text
    .replace(/(bearer\s+)[\w.~+/=-]+/gi, '$1***')
    .replace(/((?:access_|refresh_|session_)?(?:token|code|password|secret|key)["']?\s*[=:]\s*["']?)[^\s"'&,}]+/gi, '$1***');
}

function push(level: string, parts: unknown[]): void {
  lines.push(`${new Date().toISOString()} ${level} ${redact(parts.map(describe).join(' ')).slice(0, 4000)}`);
  if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
}

export function startDiagnostics(): void {
  for (const level of ['warn', 'error'] as const) {
    const original = console[level].bind(console);
    console[level] = (...args: unknown[]) => {
      push(level.toUpperCase(), args);
      original(...args);
    };
  }
  window.addEventListener('error', (e) => push('UNCAUGHT', [e.error ?? e.message]));
  window.addEventListener('unhandledrejection', (e) => push('REJECTED', [e.reason]));
}

/** Preferences are included without the lock hash or the text of the user's scripts. */
export function buildDiagnosticsReport(info: AppInfo | null, extra: Record<string, unknown>): string {
  const { appLockPin: _pin, customButtons, mpvScripts, mpvConf, inputConf, ...prefs } = getPreferences();
  const meta = {
    version: info?.version ?? 'desconocida',
    platform: info?.platform ?? 'web',
    userAgent: navigator.userAgent,
    viewport: `${window.innerWidth}x${window.innerHeight} @${window.devicePixelRatio}`,
    ...extra,
    preferences: {
      ...prefs,
      customButtons: customButtons.length,
      mpvScripts: mpvScripts.length,
      mpvConfLines: mpvConf ? mpvConf.split('\n').length : 0,
      inputConfLines: inputConf ? inputConf.split('\n').length : 0,
    },
  };
  return [
    `Kaniyomi · registro de diagnóstico · ${new Date().toISOString()}`,
    '',
    JSON.stringify(meta, null, 2),
    '',
    `── Registros desde que se abrió la app (${lines.length}) ──`,
    ...(lines.length ? lines : ['Sin avisos ni errores.']),
    '',
  ].join('\n');
}
