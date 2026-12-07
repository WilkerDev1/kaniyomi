import { useEffect, useMemo, useRef, useState } from 'react';
import {
  BookOpen,
  ChevronDown,
  Clapperboard,
  Clock,
  Copy,
  FileCode2,
  Flame,
  FolderOpen,
  GraduationCap,
  Images,
  Info,
  ListOrdered,
  Play,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import type { ExtensionMeta, ExtensionTestResult, MediaType, ScaffoldExtensionInput } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { useAsync, useStoredState } from '@/lib/hooks';
import { cn } from '@/lib/cn';
import { CodeViewer, type CodeViewerHandle } from '@/components/CodeViewer';
import { JsonTree } from '@/components/JsonTree';
import {
  Button,
  CrabMark,
  EmptyState,
  ErrorState,
  Field,
  IconButton,
  LangBadge,
  Modal,
  Pill,
  Segmented,
  Skeleton,
  Spinner,
  TextInput,
} from '@/components/ui';

type Step = ExtensionTestResult['step'];

interface RunRecord extends ExtensionTestResult {
  id: number;
  at: number;
  input?: string;
}

const STEP_META: Record<Step, { label: string; fn: (t: MediaType) => string; icon: LucideIcon; needs?: 'query' | 'media' | 'item' }> = {
  popular: { label: 'popular', fn: () => 'getPopular(page)', icon: Flame },
  latest: { label: 'latest', fn: () => 'getLatest(page)', icon: Clock },
  search: { label: 'search', fn: () => 'search(query, page)', icon: Search, needs: 'query' },
  details: { label: 'details', fn: () => 'getDetails(url)', icon: Info, needs: 'media' },
  chapters: { label: 'chapters', fn: () => 'getChaptersOrEpisodes(url)', icon: ListOrdered, needs: 'media' },
  content: { label: 'content', fn: (t) => (t === 'manga' ? 'getPageList(url)' : 'getVideoList(url)'), icon: Images, needs: 'item' },
};
const STEPS: Step[] = ['popular', 'latest', 'search', 'details', 'chapters', 'content'];

const METHOD_RE = /^\s*(?:public\s+|protected\s+|override\s+)*(?:async\s+)?(getPopular|getLatest|search|getDetails|getChaptersOrEpisodes|getPageList|getVideoList)\s*\(/;

export function ExtensionStudioView({ active }: { active: boolean }) {
  const { extensions, extensionsLoading, studioTarget, refreshExtensions, toast } = useApp();
  const [selectedId, setSelectedId] = useStoredState<string>('studio.selected', '');
  const [filter, setFilter] = useState('');
  const [scaffoldOpen, setScaffoldOpen] = useState(false);

  const native = useMemo(() => extensions.filter((e) => e.sourceOrigin !== 'suwayomi' && e.sourceOrigin !== 'aniyomi-bridge'), [extensions]);

  useEffect(() => {
    if (studioTarget) setSelectedId(studioTarget);
  }, [studioTarget, setSelectedId]);

  const selected = native.find((e) => e.id === selectedId) ?? native[0];

  const listed = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return native.filter((e) => !q || e.name.toLowerCase().includes(q) || e.id.toLowerCase().includes(q));
  }, [native, filter]);

  return (
    <div className="flex h-full">
      {/* Left: extension picker */}
      <aside className="flex w-[272px] shrink-0 flex-col border-r border-line bg-panel/40">
        <div className="flex flex-col gap-3 border-b border-line p-4">
          <div className="flex items-center gap-2">
            <GraduationCap size={17} className="text-crab" />
            <span className="font-display text-[15px] font-semibold text-bone">Taller de Extensiones</span>
          </div>
          <Button variant="primary" icon={Plus} onClick={() => setScaffoldOpen(true)} className="w-full">
            Nueva Extensión
          </Button>
          <TextInput icon={Search} value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="Filtrar…" className="h-8.5" />
        </div>
        <div className="k-scroll flex-1 overflow-y-auto p-2">
          {extensionsLoading && native.length === 0 ? (
            <div className="flex flex-col gap-2 p-2">
              {Array.from({ length: 5 }).map((_, i) => (
                <Skeleton key={i} className="h-12 rounded-lg" />
              ))}
            </div>
          ) : (
            (['manga', 'anime'] as const).map((type) => {
              const group = listed.filter((e) => e.type === type);
              if (!group.length) return null;
              return (
                <div key={type} className="mb-3">
                  <div className="flex items-center gap-1.5 px-2 pt-2 pb-1.5 text-[10.5px] font-semibold uppercase tracking-[0.14em] text-faint">
                    {type === 'manga' ? <BookOpen size={11} /> : <Clapperboard size={11} />}
                    {type === 'manga' ? 'Manga · HttpSource' : 'Anime · AnimeHttpSource'}
                  </div>
                  {group.map((e) => {
                    const sel = e.id === selected?.id;
                    return (
                      <button
                        key={e.id}
                        onClick={() => setSelectedId(e.id)}
                        className={cn(
                          'flex w-full flex-col gap-0.5 rounded-lg px-3 py-2 text-left transition-colors',
                          sel ? 'bg-card ring-1 ring-crab/30' : 'hover:bg-white/[0.03]',
                        )}
                      >
                        <span className="flex items-center gap-2">
                          <span className={cn('flex-1 truncate text-[13px]', sel ? 'font-semibold text-bone' : 'text-muted')}>{e.name}</span>
                          <LangBadge lang={e.lang} />
                        </span>
                        <span className="truncate font-mono text-[10.5px] text-faint">{e.id}</span>
                      </button>
                    );
                  })}
                </div>
              );
            })
          )}
        </div>
        <div className="m-3 rounded-xl border border-crab/20 bg-gradient-to-br from-crab/[0.08] to-transparent p-3.5">
          <div className="mb-1 flex items-center gap-2 text-[12px] font-semibold text-glow">
            <Sparkles size={13} /> Consejo
          </div>
          <p className="text-[12px] leading-relaxed text-muted">
            Edita el archivo con tu editor favorito, pulsa <span className="text-bone">Recargar</span> en Extensiones y vuelve aquí para probar
            cada paso en vivo.
          </p>
        </div>
      </aside>

      {/* Main */}
      {!selected ? (
        <div className="flex flex-1 items-center justify-center p-10">
          <EmptyState
            kanji="工"
            title="Aún no hay extensiones nativas"
            description="Crea tu primera fuente a partir de una plantilla que imita la anatomía de Mihon / Aniyomi."
            action={
              <Button variant="primary" icon={Plus} onClick={() => setScaffoldOpen(true)}>
                Nueva Extensión
              </Button>
            }
          />
        </div>
      ) : (
        <StudioWorkspace key={selected.id} ext={selected} active={active} />
      )}

      <ScaffoldModal
        open={scaffoldOpen}
        onClose={() => setScaffoldOpen(false)}
        onCreated={async (ext, filePath) => {
          await refreshExtensions(true);
          setSelectedId(ext.id);
          toast(`Extensión creada en ${filePath}`, 'success');
        }}
      />
    </div>
  );
}

/* ───────────────────────── Workspace ───────────────────────── */

function StudioWorkspace({ ext, active }: { ext: ExtensionMeta; active: boolean }) {
  const { toast } = useApp();
  const source = useAsync(() => api().getExtensionSourceCode(ext.id), [ext.id], active);
  const codeRef = useRef<CodeViewerHandle>(null);

  const methodLines = useMemo(() => {
    const map: Array<{ name: string; line: number }> = [];
    (source.data?.code ?? '').split('\n').forEach((l, i) => {
      const m = l.match(METHOD_RE);
      if (m) map.push({ name: m[1], line: i });
    });
    return map;
  }, [source.data?.code]);
  const marked = useMemo(() => new Set(methodLines.map((m) => m.line)), [methodLines]);

  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <CheatSheet type={ext.type} />
      <div className="flex min-h-0 flex-1">
        {/* Source code */}
        <section className="flex min-w-0 flex-1 flex-col border-r border-line">
          <div className="flex items-center gap-3 border-b border-line bg-panel/60 px-4 py-2.5">
            <FileCode2 size={15} className="shrink-0 text-crab" />
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="text-[13px] font-semibold text-bone">Código fuente</span>
              <span className="truncate font-mono text-[10.5px] text-faint" title={source.data?.filePath}>
                {source.data?.filePath ?? ext.filePath ?? '…'}
              </span>
            </div>
            <IconButton
              icon={Copy}
              label="Copiar código"
              size={15}
              className="size-8"
              disabled={!source.data}
              onClick={() => {
                void navigator.clipboard.writeText(source.data?.code ?? '').then(() => toast('Código copiado', 'success'));
              }}
            />
            <IconButton icon={FolderOpen} label="Abrir carpeta de extensiones" size={15} className="size-8" onClick={() => api().openExtensionsFolder()} />
          </div>
          {methodLines.length > 0 && (
            <div className="k-noscroll flex items-center gap-1.5 overflow-x-auto border-b border-line bg-canvas px-4 py-2">
              <span className="shrink-0 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-faint">Saltar a</span>
              {methodLines.map((m) => (
                <button
                  key={m.line}
                  onClick={() => codeRef.current?.scrollToLine(m.line)}
                  className="shrink-0 rounded-md border border-line bg-panel px-2 py-0.5 font-mono text-[11px] text-muted transition-colors hover:border-crab/40 hover:text-glow"
                >
                  {m.name}
                  <span className="ml-1 text-faint">:{m.line + 1}</span>
                </button>
              ))}
            </div>
          )}
          {source.error ? (
            <div className="p-6">
              <ErrorState message={source.error} onRetry={source.reload} compact />
            </div>
          ) : source.loading && !source.data ? (
            <div className="flex flex-col gap-2 p-5">
              {Array.from({ length: 14 }).map((_, i) => (
                <Skeleton key={i} className="h-3.5" />
              ))}
            </div>
          ) : (
            <CodeViewer ref={codeRef} code={source.data?.code ?? ''} markedLines={marked} className="min-h-0 flex-1" />
          )}
        </section>

        {/* Live tester */}
        <LiveTester ext={ext} />
      </div>
    </div>
  );
}

/* ───────────────────────── Cheat sheet ───────────────────────── */

const CHEAT_ROWS: Array<{ k: string; mihon: string; aniyomi: string; ret: string; only?: MediaType }> = [
  { k: 'getPopular(page)', mihon: 'popularMangaRequest · popularMangaParse', aniyomi: 'popularAnimeRequest · popularAnimeParse', ret: 'MediaPage' },
  { k: 'getLatest(page)', mihon: 'latestUpdatesRequest · latestUpdatesParse', aniyomi: 'latestUpdatesRequest · latestUpdatesParse', ret: 'MediaPage' },
  { k: 'search(query, page)', mihon: 'searchMangaRequest · searchMangaParse', aniyomi: 'searchAnimeRequest · searchAnimeParse', ret: 'MediaPage' },
  { k: 'getDetails(url)', mihon: 'mangaDetailsRequest · mangaDetailsParse', aniyomi: 'animeDetailsRequest · animeDetailsParse', ret: 'MediaItem' },
  { k: 'getChaptersOrEpisodes(url)', mihon: 'chapterListRequest · chapterListParse', aniyomi: 'episodeListRequest · episodeListParse', ret: 'ChapterOrEpisode[]' },
  { k: 'getPageList(url)', mihon: 'pageListParse (+ imageUrlParse)', aniyomi: '—', ret: 'MangaPageImage[]', only: 'manga' },
  { k: 'getVideoList(url)', mihon: '—', aniyomi: 'videoListParse (+ extractores)', ret: 'VideoSource[]', only: 'anime' },
];

function CheatSheet({ type }: { type: MediaType }) {
  const [open, setOpen] = useStoredState<boolean>('studio.cheatOpen', true);
  return (
    <div className="relative border-b border-line bg-gradient-to-r from-crab/[0.07] via-panel to-panel">
      <button onClick={() => setOpen(!open)} className="flex w-full items-center gap-3 px-5 py-2.5 text-left">
        <CrabMark className="size-6" />
        <span className="font-display text-[14px] font-semibold text-bone">Anatomía Mihon / Aniyomi → Kaniyomi</span>
        <span className="hidden text-xs text-muted lg:inline">
          {type === 'manga' ? (
            <>
              <code className="font-mono text-glow">KaniyomiMangaSource</code> ≈ <code className="font-mono">HttpSource</code> /{' '}
              <code className="font-mono">ParsedHttpSource</code>
            </>
          ) : (
            <>
              <code className="font-mono text-glow">KaniyomiAnimeSource</code> ≈ <code className="font-mono">AnimeHttpSource</code>
            </>
          )}
        </span>
        <div className="flex-1" />
        <ChevronDown size={16} className={cn('text-faint transition-transform', open && 'rotate-180')} />
      </button>
      {open && (
        <div className="animate-fade-in px-5 pb-4">
          <div className="overflow-hidden rounded-xl border border-line bg-canvas/70">
            <div className="grid grid-cols-[1.3fr_1.6fr_1.6fr_1fr] gap-3 border-b border-line px-4 py-1.5 text-[10px] font-semibold uppercase tracking-[0.12em] text-faint">
              <span>Kaniyomi</span>
              <span>Mihon · HttpSource</span>
              <span>Aniyomi · AnimeHttpSource</span>
              <span>Devuelve</span>
            </div>
            {CHEAT_ROWS.map((r) => (
              <div
                key={r.k}
                className={cn(
                  'grid grid-cols-[1.3fr_1.6fr_1.6fr_1fr] gap-3 px-4 py-1 font-mono text-[11px]',
                  r.only && r.only !== type && 'opacity-35',
                )}
              >
                <span className="truncate text-glow">{r.k}</span>
                <span className={cn('truncate', type === 'manga' ? 'text-bone/85' : 'text-muted')}>{r.mihon}</span>
                <span className={cn('truncate', type === 'anime' ? 'text-bone/85' : 'text-muted')}>{r.aniyomi}</span>
                <span className="truncate text-[#8fc7c0]">{r.ret}</span>
              </div>
            ))}
          </div>
          <p className="mt-2 text-[11.5px] leading-relaxed text-muted">
            Helpers: <code className="font-mono text-bone/85">fetchHtml()</code> (cheerio ≈ Jsoup),{' '}
            <code className="font-mono text-bone/85">fetchJson()</code>, <code className="font-mono text-bone/85">resolveUrl()</code>,{' '}
            <code className="font-mono text-bone/85">makeMediaId()</code> y <code className="font-mono text-bone/85">defaultHeaders</code> ≈{' '}
            <code className="font-mono">headersBuilder()</code>. Las cabeceras que devuelvas en cada imagen o video viajan por el proxy local.
          </p>
        </div>
      )}
    </div>
  );
}

/* ───────────────────────── Live tester ───────────────────────── */

function summarize(step: Step, data: unknown, type: MediaType): string {
  if (data && typeof data === 'object' && 'items' in data && Array.isArray((data as { items: unknown[] }).items)) {
    const d = data as { items: unknown[]; hasNextPage?: boolean };
    return `${d.items.length} obras · siguiente página: ${d.hasNextPage ? 'sí' : 'no'}`;
  }
  if (Array.isArray(data)) {
    if (step === 'content') return `${data.length} ${type === 'manga' ? 'páginas' : 'servidores de video'}`;
    if (step === 'chapters') return `${data.length} ${type === 'manga' ? 'capítulos' : 'episodios'}`;
    return `${data.length} elementos`;
  }
  if (data && typeof data === 'object' && 'title' in data) return `«${String((data as { title: unknown }).title)}»`;
  return typeof data;
}

function firstUrl(data: unknown): string | undefined {
  if (data && typeof data === 'object' && 'items' in data) {
    const items = (data as { items: Array<{ url?: string }> }).items;
    return items?.[0]?.url;
  }
  if (Array.isArray(data)) return (data[0] as { url?: string } | undefined)?.url;
  return undefined;
}

function LiveTester({ ext }: { ext: ExtensionMeta }) {
  const [query, setQuery] = useState('');
  const [mediaUrl, setMediaUrl] = useState('');
  const [itemUrl, setItemUrl] = useState('');
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [running, setRunning] = useState<Step | 'pipeline' | null>(null);
  const runId = useRef(0);

  const lastByStep = useMemo(() => {
    const m = new Map<Step, RunRecord>();
    [...runs].reverse().forEach((r) => m.set(r.step, r));
    return m;
  }, [runs]);

  const execute = async (step: Step, override?: { mediaUrl?: string; itemUrl?: string }): Promise<RunRecord> => {
    const needs = STEP_META[step].needs;
    const targetUrl = needs === 'media' ? override?.mediaUrl ?? mediaUrl : needs === 'item' ? override?.itemUrl ?? itemUrl : undefined;
    let res: ExtensionTestResult;
    const started = performance.now();
    try {
      res = await api().runExtensionTest({ sourceId: ext.id, step, query: needs === 'query' ? query : undefined, targetUrl });
    } catch (err) {
      res = { step, ok: false, durationMs: Math.round(performance.now() - started), error: errorMessage(err) };
    }
    const record: RunRecord = { ...res, id: ++runId.current, at: Date.now(), input: needs === 'query' ? query : targetUrl };
    setRuns((r) => [record, ...r].slice(0, 30));
    if (res.ok) {
      const url = firstUrl(res.data);
      if (url && (step === 'popular' || step === 'latest' || step === 'search')) setMediaUrl(url);
      if (url && step === 'chapters') setItemUrl(url);
    }
    return record;
  };

  const run = async (step: Step) => {
    setRunning(step);
    await execute(step);
    setRunning(null);
  };

  const pipeline = async () => {
    setRunning('pipeline');
    try {
      const pop = await execute('popular');
      const m = pop.ok ? firstUrl(pop.data) : undefined;
      if (!m) return;
      await execute('details', { mediaUrl: m });
      const ch = await execute('chapters', { mediaUrl: m });
      const it = ch.ok ? firstUrl(ch.data) : undefined;
      if (!it) return;
      await execute('content', { itemUrl: it });
    } finally {
      setRunning(null);
    }
  };

  const canRun = (step: Step) => {
    const needs = STEP_META[step].needs;
    if (step === 'latest' && !ext.supportsLatest) return false;
    if (needs === 'query') return query.trim().length > 0;
    if (needs === 'media') return mediaUrl.trim().length > 0;
    if (needs === 'item') return itemUrl.trim().length > 0;
    return true;
  };

  return (
    <section className="flex w-[480px] shrink-0 flex-col bg-panel/30">
      <div className="flex items-center gap-2 border-b border-line bg-panel/60 px-4 py-2.5">
        <Zap size={15} className="text-crab" />
        <span className="flex-1 text-[13px] font-semibold text-bone">Probador en vivo</span>
        <Button size="xs" variant="outline" icon={Play} loading={running === 'pipeline'} disabled={running !== null} onClick={pipeline}>
          Flujo completo
        </Button>
      </div>

      <div className="flex flex-col gap-3 border-b border-line p-4">
        <Field label="Consulta (search)">
          <TextInput
            icon={Search}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="p. ej. one piece"
            className="h-8.5"
            onKeyDown={(e) => {
              if (e.key === 'Enter' && canRun('search')) void run('search');
            }}
          />
        </Field>
        <Field label="URL de la obra (details · chapters)">
          <TextInput mono value={mediaUrl} onChange={(e) => setMediaUrl(e.target.value)} placeholder="se rellena tras popular / search" className="h-8.5" />
        </Field>
        <Field label={`URL del ${ext.type === 'manga' ? 'capítulo' : 'episodio'} (content)`}>
          <TextInput mono value={itemUrl} onChange={(e) => setItemUrl(e.target.value)} placeholder="se rellena tras chapters" className="h-8.5" />
        </Field>

        <div className="grid grid-cols-3 gap-2">
          {STEPS.map((step) => {
            const meta = STEP_META[step];
            const last = lastByStep.get(step);
            const Icon = meta.icon;
            const disabled = !canRun(step) || running !== null;
            return (
              <button
                key={step}
                disabled={disabled}
                onClick={() => run(step)}
                title={step === 'latest' && !ext.supportsLatest ? 'La extensión declara supportsLatest = false' : meta.fn(ext.type)}
                className={cn(
                  'group relative flex flex-col items-start gap-1 rounded-xl border px-3 py-2.5 text-left transition-all disabled:cursor-not-allowed disabled:opacity-40',
                  running === step ? 'border-crab/60 bg-crab/10' : 'border-line bg-card hover:border-crab/40 hover:bg-raised',
                )}
              >
                <span className="flex w-full items-center gap-1.5">
                  {running === step ? <Spinner size={13} /> : <Icon size={13} className="text-crab" />}
                  <span className="flex-1 font-mono text-[12px] font-semibold text-bone">{meta.label}</span>
                  {last && <span className={cn('size-1.5 rounded-full', last.ok ? 'bg-jade' : 'bg-danger')} />}
                </span>
                <span className="w-full truncate font-mono text-[10px] text-faint">{meta.fn(ext.type)}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="flex items-center justify-between px-4 pt-3 pb-1">
        <span className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-faint">Resultados</span>
        {runs.length > 0 && (
          <button onClick={() => setRuns([])} className="flex items-center gap-1 text-[11px] text-faint hover:text-danger">
            <Trash2 size={11} /> limpiar
          </button>
        )}
      </div>
      <div className="k-scroll flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-4 pb-4">
        {runs.length === 0 ? (
          <div className="mt-6 flex flex-col items-center gap-2 text-center">
            <CrabMark className="size-10 opacity-60" />
            <p className="max-w-[300px] text-[12.5px] leading-relaxed text-muted">
              Ejecuta <span className="font-mono text-glow">popular</span> para empezar. Cada paso rellena automáticamente la URL del
              siguiente, igual que la navegación real de la app.
            </p>
          </div>
        ) : (
          runs.map((r, i) => (
            <RunCard
              key={r.id}
              run={r}
              type={ext.type}
              defaultOpen={i === 0}
              onPickUrl={(url) => {
                if (r.step === 'chapters') setItemUrl(url);
                else setMediaUrl(url);
              }}
            />
          ))
        )}
      </div>
    </section>
  );
}

function RunCard({ run, type, defaultOpen, onPickUrl }: { run: RunRecord; type: MediaType; defaultOpen: boolean; onPickUrl: (u: string) => void }) {
  const [open, setOpen] = useState(defaultOpen);
  const { toast } = useApp();
  const speed = run.durationMs < 800 ? 'text-jade' : run.durationMs < 2500 ? 'text-amber' : 'text-danger';
  return (
    <div className={cn('animate-fade-up overflow-hidden rounded-xl border bg-card', run.ok ? 'border-line' : 'border-danger/30')}>
      <button onClick={() => setOpen(!open)} className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left hover:bg-white/[0.02]">
        <ChevronDown size={13} className={cn('shrink-0 text-faint transition-transform', !open && '-rotate-90')} />
        <span className="font-mono text-[12px] font-semibold text-bone">{run.step}</span>
        <Pill tone={run.ok ? 'jade' : 'danger'}>{run.ok ? 'PASS' : 'FAIL'}</Pill>
        <span className="min-w-0 flex-1 truncate text-[11.5px] text-muted">
          {run.ok ? summarize(run.step, run.data, type) : run.error}
        </span>
        <span className={cn('shrink-0 font-mono text-[11px] tabular-nums', speed)}>{run.durationMs} ms</span>
      </button>
      {open && (
        <div className="border-t border-line bg-[#0c0a09]">
          {run.input && (
            <div className="truncate border-b border-line/60 px-3 py-1.5 font-mono text-[10.5px] text-faint" title={run.input}>
              ← {run.input}
            </div>
          )}
          {run.ok ? (
            <div className="relative">
              <button
                onClick={() => {
                  void navigator.clipboard.writeText(JSON.stringify(run.data, null, 2)).then(() => toast('JSON copiado', 'success'));
                }}
                className="absolute top-2 right-2 z-10 flex items-center gap-1 rounded-md border border-line bg-panel px-1.5 py-0.5 text-[10px] text-muted hover:text-bone"
              >
                <Copy size={10} /> JSON
              </button>
              <div className="k-scroll max-h-[340px] overflow-auto p-3 pr-16">
                <JsonTree value={run.data} onPickUrl={onPickUrl} defaultDepth={2} />
              </div>
            </div>
          ) : (
            <pre className="k-scroll max-h-[240px] overflow-auto p-3 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-danger/90">
              {run.error}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

/* ───────────────────────── Scaffold modal ───────────────────────── */

function slug(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '')
    .slice(0, 32);
}

function ScaffoldModal({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (ext: ExtensionMeta, filePath: string) => void | Promise<void>;
}) {
  const [name, setName] = useState('');
  const [id, setId] = useState('');
  const [idTouched, setIdTouched] = useState(false);
  const [type, setType] = useState<MediaType>('manga');
  const [lang, setLang] = useState<ScaffoldExtensionInput['lang']>('es');
  const [baseUrl, setBaseUrl] = useState('https://');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const autoId = `user.${type}.${lang}.${slug(name) || 'misitio'}`;
  const finalId = idTouched ? id : autoId;
  const valid = name.trim().length > 1 && /^[a-z0-9._-]+$/.test(finalId) && /^https?:\/\/[^/\s]+\.[^\s]+/.test(baseUrl.trim());

  const submit = async () => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      const res = await api().scaffoldExtension({ name: name.trim(), id: finalId, type, lang, baseUrl: baseUrl.trim().replace(/\/+$/, '') });
      await onCreated(res.extension, res.filePath);
      setName('');
      setId('');
      setIdTouched(false);
      setBaseUrl('https://');
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Nueva Extensión"
      subtitle="Genera una plantilla TypeScript lista para editar, con la anatomía de Mihon / Aniyomi."
      width="max-w-xl"
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button variant="primary" icon={Sparkles} disabled={!valid} loading={busy} onClick={submit}>
            Crear extensión
          </Button>
        </>
      }
    >
      <form
        className="flex flex-col gap-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Field label="Nombre">
          <TextInput value={name} onChange={(e) => setName(e.target.value)} placeholder="Mi Sitio de Manga" autoFocus />
        </Field>
        <Field label="ID único" hint="Minúsculas, números, puntos y guiones. Se usa como sourceId y en mediaId.">
          <TextInput
            mono
            value={finalId}
            onChange={(e) => {
              setIdTouched(true);
              setId(e.target.value.toLowerCase());
            }}
          />
        </Field>
        <div className="grid grid-cols-2 gap-4">
          <Field label="Tipo">
            <Segmented<MediaType>
              value={type}
              onChange={setType}
              options={[
                { value: 'manga', label: 'Manga', icon: BookOpen },
                { value: 'anime', label: 'Anime', icon: Clapperboard },
              ]}
            />
          </Field>
          <Field label="Idioma">
            <Segmented<ScaffoldExtensionInput['lang']>
              value={lang}
              onChange={setLang}
              options={[
                { value: 'es', label: 'ES' },
                { value: 'en', label: 'EN' },
                { value: 'all', label: 'ALL' },
              ]}
            />
          </Field>
        </div>
        <Field label="URL base" hint="Dominio raíz del sitio, sin barra final.">
          <TextInput mono value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://ejemplo.com" />
        </Field>
        <div className="rounded-xl border border-line bg-canvas/60 p-3 font-mono text-[11.5px] leading-relaxed text-muted">
          <span className="tok-kw">export default class</span> <span className="tok-type">{slugClass(name)}</span>{' '}
          <span className="tok-kw">extends</span>{' '}
          <span className="tok-type">{type === 'manga' ? 'KaniyomiMangaSource' : 'KaniyomiAnimeSource'}</span> {'{ … }'}
        </div>
        {error && <p className="rounded-lg border border-danger/25 bg-danger/5 px-3 py-2 font-mono text-xs text-danger">{error}</p>}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

function slugClass(name: string): string {
  const s = name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .map((w) => w[0].toUpperCase() + w.slice(1))
    .join('');
  return s || 'MiExtension';
}
