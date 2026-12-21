/** Diagnostic logs of the browser preview: same shapes as `src-tauri/src/diagnostics`, in memory. */
import type { DiagnosticsConfigPatch, DiagnosticsEntryInput, DiagnosticsExportInput, DiagnosticsStatus, KaniyomiApi } from '@shared/types';
import { fingerprint, newId, sanitizeContext } from './diagnostics';

type StoredEntry = Omit<DiagnosticsEntryInput, 'key' | 'crash'> & { fingerprint: string; origin: 'ui' | 'core'; appVersion: string; sessionId: string };

const HOUR = 3_600_000;
const MAX_ENTRIES = 5_000;

type DiagnosticsApi = Pick<KaniyomiApi, 'logDiagnostics' | 'getDiagnosticsStatus' | 'setDiagnosticsConfig' | 'exportDiagnostics' | 'shareDiagnostics' | 'clearDiagnostics'>;

export function createMockDiagnostics(appVersion: string): DiagnosticsApi {
  const sessionId = newId(12);
  const config = { enabled: true, level: 'normal' as 'normal' | 'detailed', retentionDays: 2 as 1 | 2 };
  let entries: StoredEntry[] = [];

  const store = (e: DiagnosticsEntryInput, origin: 'ui' | 'core') => {
    const { key: _key, crash: _crash, ...rest } = e;
    const context = rest.context ? sanitizeContext(rest.context) : undefined;
    entries.push({
      ...rest,
      ...(context && Object.keys(context).length ? { context } : { context: undefined }),
      fingerprint: fingerprint(e.area, e.event, e.error?.kind ?? '', e.error?.message ?? e.message, context ?? {}),
      origin,
      appVersion,
      sessionId,
    });
    if (entries.length > MAX_ENTRIES) entries = entries.slice(-MAX_ENTRIES);
  };

  // A preview that looks lived in: one sync with a dead source, and a restore with unknown ones.
  const at = Date.now() - 30 * HOUR;
  const seed: DiagnosticsEntryInput[] = [
    { ts: at, level: 'info', area: 'sync', event: 'run.start', message: 'Sincronización iniciada', runId: 'demo-sync' },
    { ts: at + 900, level: 'warn', area: 'sync', event: 'sync.intervention', message: 'Falta la extensión de una fuente sincronizada', runId: 'demo-sync', context: { 'intervention.kind': 'missing-extension', 'source.id': 'suwayomi:1234', 'extension.name': 'Ink Harbor', count: 14 } },
    { ts: at + 4_200, level: 'info', area: 'sync', event: 'run.end', message: 'Fin: partial', runId: 'demo-sync', context: { outcome: 'partial', stats: { library: 220, progress: 1800, interventions: 1, durationMs: 4200 } } },
    { ts: at + 6 * HOUR, level: 'error', area: 'source', event: 'source.details_failed', message: 'HTTP 503 Service Unavailable', context: { 'source.id': 'demo.manga.tintaroja', 'source.name': 'Tinta Roja', 'http.status_code': 503, 'url.host': 'tintaroja.example' }, error: { kind: 'http.5xx', message: 'HTTP 503 Service Unavailable' }, count: 27, lastTs: at + 6 * HOUR + 12_000 },
    { ts: at + 20 * HOUR, level: 'warn', area: 'restore', event: 'restore.unknown_source', message: 'Fuente sin extensión en Kaniyomi', context: { 'source.id': 'backup:4215511432986138970', 'source.name': 'Leitor Net', count: 63 }, error: { kind: 'source.unknown_id', message: 'Leitor Net' } },
  ];
  for (const e of seed) store(e, e.area === 'restore' ? 'core' : 'ui');

  const line = (e: StoredEntry) => JSON.stringify(e);
  const status = (): DiagnosticsStatus => ({
    ...config,
    bytes: entries.reduce((n, e) => n + line(e).length + 1, 0),
    entries: entries.length,
    files: entries.length ? 1 : 0,
    oldestTs: entries.length ? Math.min(...entries.map((e) => e.ts)) : null,
    newestTs: entries.length ? Math.max(...entries.map((e) => e.lastTs ?? e.ts)) : null,
    sessionId,
    writeError: null,
    lostEntries: 0,
  });
  const prune = () => {
    const from = Date.now() - config.retentionDays * 24 * HOUR;
    entries = entries.filter((e) => (e.lastTs ?? e.ts) >= from);
  };

  const exportDocument = (input: DiagnosticsExportInput): string => {
    const byLevel: Record<string, number> = {};
    const byArea: Record<string, number> = {};
    const events = new Map<string, { event: string; area: string; count: number }>();
    const sources = new Map<string, { sourceId: string; name: unknown; count: number }>();
    const errors = new Map<string, Record<string, unknown> & { count: number }>();
    const runs = new Map<string, Record<string, unknown>>();
    let occurrences = 0;
    for (const e of entries) {
      const n = e.count ?? 1;
      occurrences += n;
      byLevel[e.level] = (byLevel[e.level] ?? 0) + n;
      byArea[e.area] = (byArea[e.area] ?? 0) + n;
      const ev = events.get(`${e.event}|${e.area}`) ?? { event: e.event, area: e.area, count: 0 };
      ev.count += n;
      events.set(`${e.event}|${e.area}`, ev);
      if (e.level === 'error' || e.level === 'warn') {
        const id = e.context?.['source.id'];
        if (typeof id === 'string') {
          const s = sources.get(id) ?? { sourceId: id, name: e.context?.['source.name'] ?? null, count: 0 };
          s.count += n;
          sources.set(id, s);
        }
        const g = errors.get(e.fingerprint) ?? { fingerprint: e.fingerprint, count: 0, firstTs: e.ts, lastTs: e.lastTs ?? e.ts, level: e.level, area: e.area, event: e.event, kind: e.error?.kind ?? '', message: e.message, sample: e };
        g.count += n;
        g.lastTs = Math.max(g.lastTs as number, e.lastTs ?? e.ts);
        errors.set(e.fingerprint, g);
      }
      if (e.runId && e.event.startsWith('run.')) {
        const run = runs.get(e.runId) ?? { runId: e.runId, area: e.area };
        if (e.event === 'run.start') run.start = e.ts;
        if (e.event === 'run.end') Object.assign(run, { end: e.ts, outcome: e.context?.outcome ?? 'unknown', totals: e.context?.stats });
        runs.set(e.runId, run);
      }
    }
    const byCount = <T extends { count: number }>(m: Map<string, T>, top: number) => [...m.values()].sort((a, b) => b.count - a.count).slice(0, top);
    return JSON.stringify(
      {
        format: 'kaniyomi-diagnostics',
        version: 1,
        exportedAt: Date.now(),
        app: { version: appVersion, platform: 'web', os: 'web', arch: 'web', device: null, webview: input.webview ?? null, sessionId },
        log: { writeError: null, lostEntries: 0 },
        disk: null,
        player: { available: false, backend: 'webview' },
        hostCooldowns: [],
        sourceHealth: input.sourceHealth ?? [],
        sync: input.sync ?? null,
        settingsSummary: input.settingsSummary,
        extensions: input.extensions,
        library: input.library,
        summary: {
          entries: entries.length,
          occurrences,
          invalidLines: 0,
          range: { from: status().oldestTs, to: status().newestTs },
          byLevel,
          byArea,
          topEvents: byCount(events, 20),
          topFailingSources: byCount(sources, 20),
          topErrorsByFingerprint: byCount(errors, 25),
          runs: [...runs.values()],
        },
        entries,
      },
      null,
      1,
    );
  };

  return {
    async logDiagnostics(batch) {
      for (const e of batch) {
        const keep = e.crash || (config.enabled && (e.level === 'error' || e.level === 'warn' || (e.level === 'info' && (e.key || config.level === 'detailed')) || (e.level === 'debug' && config.level === 'detailed')));
        if (keep) store(e, 'ui');
      }
      prune();
    },
    async getDiagnosticsStatus() {
      prune();
      return status();
    },
    async setDiagnosticsConfig(patch: DiagnosticsConfigPatch) {
      if (patch.enabled !== undefined) config.enabled = patch.enabled;
      if (patch.level) config.level = patch.level;
      if (patch.retentionDays) config.retentionDays = patch.retentionDays === 1 ? 1 : 2;
      prune();
      return status();
    },
    async exportDiagnostics(input) {
      const text = input.format === 'ndjson' ? entries.map(line).join('\n') : exportDocument(input);
      return new TextEncoder().encode(text).buffer as ArrayBuffer;
    },
    async shareDiagnostics() {
      // The browser has no share sheet for files; the preview downloads instead.
    },
    async clearDiagnostics() {
      entries = [];
      return status();
    },
  };
}
