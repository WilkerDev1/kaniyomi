import { useMemo, useState } from 'react';
import {
  BookOpen,
  Clapperboard,
  CodeXml,
  Database,
  Download,
  ExternalLink,
  FolderOpen,
  Globe,
  Link2,
  Package,
  PlugZap,
  Plus,
  RefreshCw,
  Search,
  Trash2,
  Wifi,
  WifiOff,
} from 'lucide-react';
import type { ExtensionMeta, ExternalRepoConfig, ExternalRepoExtension, MediaType } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { DEFAULT_SUWAYOMI_URL, suwayomiTokenFor } from '@/lib/socialClient';
import { api, errorMessage } from '@/lib/api';
import { useAsync } from '@/lib/hooks';
import { cn } from '@/lib/cn';
import { formatCount, hostOf } from '@/lib/format';
import { HealthPill, SourceGlyph } from './BrowseView';
import {
  Button,
  EmptyState,
  ErrorState,
  Field,
  IconButton,
  LangBadge,
  Modal,
  PageHeader,
  Pill,
  Segmented,
  Skeleton,
  Spinner,
  Switch,
  TextInput,
  TypePill,
} from '@/components/ui';

type SubTab = 'native' | 'repos' | 'suwayomi';

export function ExtensionsView({ active }: { active: boolean }) {
  const [tab, setTab] = useState<SubTab>('native');
  const { isMobile } = useApp();
  return (
    <div className="k-scroll h-full overflow-y-auto">
      <div className={cn('mx-auto flex max-w-[1500px] flex-col', isMobile ? 'px-4 pt-4 pb-8 [&_[role=tablist]]:max-w-full [&_[role=tablist]]:overflow-x-auto [&_[role=tablist]]:[scrollbar-width:none]' : 'px-8 pt-8 pb-16')}>
        <PageHeader
          compact={isMobile}
          title="Hub de Extensiones"
          kanji="拡張"
          subtitle="Fuentes nativas de Kaniyomi, catálogos Mihon / Aniyomi y el puente opcional a Suwayomi-Server."
        >
          <Segmented<SubTab>
            value={tab}
            onChange={setTab}
            options={[
              { value: 'native', label: 'Nativas Kaniyomi', icon: Package },
              { value: 'repos', label: 'Repos Mihon & Aniyomi', icon: Database },
              { value: 'suwayomi', label: 'Puente Suwayomi', icon: PlugZap },
            ]}
          />
        </PageHeader>
        {tab === 'native' && <NativeTab />}
        {tab === 'repos' && <ReposTab active={active} />}
        {tab === 'suwayomi' && <SuwayomiTab />}
      </div>
    </div>
  );
}

/* ═════════════════════ Native extensions ═════════════════════ */

type LangFilter = 'all' | 'es' | 'en';

function NativeTab() {
  const { extensions, extensionsLoading, extensionsError, refreshExtensions, setExtensions, inspectExtension, toast, mode, isMobile } = useApp();
  const [lang, setLang] = useState<LangFilter>('all');
  const [query, setQuery] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return extensions.filter((e) => {
      const l = String(e.lang).toLowerCase();
      if (lang !== 'all' && !(l.startsWith(lang) || l === 'all')) return false;
      if (mode !== 'all' && e.type !== mode) return false;
      return !q || e.name.toLowerCase().includes(q) || e.id.toLowerCase().includes(q);
    });
  }, [extensions, lang, query, mode]);

  const manga = filtered.filter((e) => e.type === 'manga');
  const anime = filtered.filter((e) => e.type === 'anime');

  const toggle = async (ext: ExtensionMeta, enabled: boolean) => {
    setBusyId(ext.id);
    try {
      setExtensions(await api().toggleExtension(ext.id, enabled));
      toast(`${ext.name} ${enabled ? 'activada' : 'desactivada'}`, enabled ? 'success' : 'info');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-center gap-3">
        <Segmented<LangFilter>
          value={lang}
          onChange={setLang}
          options={[
            { value: 'all', label: 'Todas', icon: Globe },
            { value: 'es', label: 'ES' },
            { value: 'en', label: 'EN' },
          ]}
        />
        <TextInput icon={Search} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Buscar por nombre o ID…" className={isMobile ? 'h-10 min-w-0 flex-1 rounded-xl' : 'w-[280px]'} />
        {!isMobile && <div className="flex-1" />}
        {!isMobile && (
          <Button icon={FolderOpen} onClick={() => api().openExtensionsFolder().catch((e) => toast(errorMessage(e), 'error'))}>
            Abrir carpeta
          </Button>
        )}
        <Button
          variant="outline"
          icon={RefreshCw}
          loading={extensionsLoading}
          onClick={async () => {
            await refreshExtensions(true);
            toast('Extensiones recargadas', 'success');
          }}
        >
          Recargar
        </Button>
      </div>

      {extensionsError && <ErrorState message={extensionsError} onRetry={() => refreshExtensions()} />}

      {extensionsLoading && extensions.length === 0 ? (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(330px,100%),1fr))] gap-4">
          {Array.from({ length: 6 }).map((_, i) => (
            <Skeleton key={i} className="h-[168px] rounded-2xl" />
          ))}
        </div>
      ) : filtered.length === 0 && !extensionsError ? (
        <EmptyState
          compact
          title="Ninguna extensión coincide"
          description="Ajusta los filtros, o deja archivos .ts/.js en la carpeta de extensiones y pulsa «Recargar»."
        />
      ) : (
        <>
          {manga.length > 0 && <ExtensionGroup title="Manga" icon={BookOpen} list={manga} busyId={busyId} onToggle={toggle} onInspect={inspectExtension} />}
          {anime.length > 0 && <ExtensionGroup title="Anime" icon={Clapperboard} list={anime} busyId={busyId} onToggle={toggle} onInspect={inspectExtension} />}
        </>
      )}
    </div>
  );
}

function ExtensionGroup({
  title,
  icon: Icon,
  list,
  busyId,
  onToggle,
  onInspect,
}: {
  title: string;
  icon: typeof BookOpen;
  list: ExtensionMeta[];
  busyId: string | null;
  onToggle: (e: ExtensionMeta, v: boolean) => void;
  onInspect: (id: string) => void;
}) {
  const { extensionHealth, isMobile } = useApp();
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <Icon size={16} className="text-crab" />
        <h2 className="font-display text-base font-semibold text-bone">{title}</h2>
        <span className="font-mono text-xs text-faint">{list.length}</span>
      </div>
      <div className="grid grid-cols-[repeat(auto-fill,minmax(min(330px,100%),1fr))] gap-4">
        {list.map((ext) => {
          const enabled = ext.enabled !== false;
          const health = extensionHealth[ext.id];
          return (
            <article
              key={ext.id}
              className={cn(
                'group flex flex-col gap-4 rounded-2xl border bg-panel p-4 transition-colors duration-200',
                enabled ? 'border-line hover:border-line-strong' : 'border-line/60 opacity-60 hover:opacity-90',
              )}
            >
              <div className="flex items-start gap-3">
                <SourceGlyph ext={ext} active={enabled} large />
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate font-display text-[15px] font-semibold text-bone">{ext.name}</span>
                    {ext.nsfw && <Pill tone="danger">+18</Pill>}
                  </div>
                  <span className="truncate font-mono text-[11px] text-faint">{ext.id}</span>
                </div>
                <Switch checked={enabled} disabled={busyId === ext.id} onChange={(v) => onToggle(ext, v)} label={`Activar ${ext.name}`} />
              </div>
              {ext.description && <p className="line-clamp-2 text-[13px] leading-relaxed text-muted">{ext.description}</p>}
              <div className="mt-auto flex flex-wrap items-center gap-1.5">
                <TypePill type={ext.type} />
                <LangBadge lang={ext.lang} />
                <Pill mono>v{ext.version}</Pill>
                {ext.supportsLatest && <Pill>Recientes</Pill>}
                {ext.isBuiltIn ? <Pill tone="crab">Integrada</Pill> : ext.sourceOrigin === 'suwayomi' ? <Pill tone="amber">Suwayomi</Pill> : <Pill tone="jade">Usuario</Pill>}
                <HealthPill health={health} />
              </div>
              <div className="flex items-center gap-2 border-t border-line pt-3">
                <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-faint">{hostOf(ext.baseUrl)}</span>
                <IconButton icon={ExternalLink} label="Abrir sitio" size={15} className="size-8" onClick={() => api().openExternalUrl(ext.baseUrl)} />
                {ext.sourceOrigin !== 'suwayomi' && !isMobile && (
                  <Button size="xs" variant="outline" icon={CodeXml} onClick={() => onInspect(ext.id)}>
                    Inspeccionar código
                  </Button>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </section>
  );
}

/* ═════════════════════ Mihon / Aniyomi repos ═════════════════════ */

function ReposTab({ active }: { active: boolean }) {
  const { toast, isMobile } = useApp();
  const repos = useAsync(() => api().listExternalRepos(), [], active);
  const [selected, setSelected] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);

  const selectedRepo = repos.data?.find((r) => r.id === selected) ?? null;

  const remove = async (repo: ExternalRepoConfig) => {
    if (!window.confirm(`¿Quitar el repositorio «${repo.name}»?`)) return;
    setRemoving(repo.id);
    try {
      await api().removeExternalRepo(repo.id);
      repos.setData((list) => (list ?? []).filter((r) => r.id !== repo.id));
      if (selected === repo.id) setSelected(null);
      toast('Repositorio eliminado');
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setRemoving(null);
    }
  };

  return (
    <div className="flex flex-col gap-6">
      <div className="relative overflow-hidden rounded-2xl border border-line bg-panel p-5">
        <div className="k-seigaiha pointer-events-none absolute inset-y-0 right-0 w-1/2 opacity-60 [mask-image:linear-gradient(to_left,black,transparent)]" />
        <div className="relative flex flex-wrap items-center gap-4">
          <div className="flex max-w-3xl flex-1 flex-col gap-1">
            <h3 className="font-display text-[15px] font-semibold text-bone">Catálogos del ecosistema Mihon & Aniyomi</h3>
            <p className="text-[13px] leading-relaxed text-muted">
              Lee índices <code className="font-mono text-glow">index.pb</code> (Mihon / Keiyoushi) y{' '}
              <code className="font-mono text-glow">index.min.json</code> (Aniyomi / Yuzono). Son APK de Android: {isMobile ? 'ejecútalos' : 'úsalos como referencia para portar fuentes en el Taller Dev o ejecútalos'} vía el
              Puente Suwayomi.
            </p>
          </div>
          <Button variant="primary" icon={Plus} onClick={() => setAddOpen(true)}>
            Añadir repositorio
          </Button>
        </div>
      </div>

      {repos.error ? (
        <ErrorState message={repos.error} onRetry={repos.reload} />
      ) : repos.loading && !repos.data ? (
        <div className="grid grid-cols-2 gap-4">
          <Skeleton className="h-[120px] rounded-2xl" />
          <Skeleton className="h-[120px] rounded-2xl" />
        </div>
      ) : (repos.data ?? []).length === 0 ? (
        <EmptyState
          compact
          title="Sin repositorios"
          description="Añade la URL de un índice de Mihon (.pb) o Aniyomi (.json) para explorar su catálogo."
          action={
            <Button variant="primary" icon={Plus} onClick={() => setAddOpen(true)}>
              Añadir repositorio
            </Button>
          }
        />
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(360px,100%),1fr))] gap-4">
          {(repos.data ?? []).map((repo) => {
            const sel = repo.id === selected;
            return (
              <article
                key={repo.id}
                className={cn(
                  'flex flex-col gap-3 rounded-2xl border bg-panel p-4 transition-all',
                  sel ? 'border-crab/45 shadow-[0_0_0_1px_rgb(255_106_26/0.25),0_20px_40px_-24px_rgb(255_106_26/0.5)]' : 'border-line hover:border-line-strong',
                )}
              >
                <div className="flex items-start gap-3">
                  <span
                    className={cn(
                      'flex size-10 shrink-0 items-center justify-center rounded-xl border',
                      repo.type === 'manga' ? 'border-crab/30 bg-crab/10 text-crab' : 'border-line-strong bg-card text-glow',
                    )}
                  >
                    {repo.type === 'manga' ? <BookOpen size={18} /> : <Clapperboard size={18} />}
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="truncate font-display text-[15px] font-semibold text-bone">{repo.name}</span>
                    <span className="truncate font-mono text-[11px] text-faint" title={repo.url}>
                      {repo.url}
                    </span>
                  </div>
                  <IconButton icon={Trash2} label="Quitar repositorio" size={15} className="size-8 hover:text-danger" disabled={removing === repo.id} onClick={() => remove(repo)} />
                </div>
                <div className="flex items-center gap-1.5">
                  <TypePill type={repo.type} />
                  <Pill mono tone={repo.format === 'pb' ? 'crab' : 'amber'}>
                    {repo.format === 'pb' ? 'index.pb' : 'index.min.json'}
                  </Pill>
                  <Pill>{repo.type === 'manga' ? 'Mihon' : 'Aniyomi'}</Pill>
                  <div className="flex-1" />
                  <Button size="sm" variant={sel ? 'primary' : 'outline'} icon={Search} onClick={() => setSelected(sel ? null : repo.id)}>
                    {sel ? 'Explorando' : 'Explorar catálogo'}
                  </Button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {selectedRepo && <RepoCatalog key={selectedRepo.id} repo={selectedRepo} />}

      <AddRepoModal
        open={addOpen}
        onClose={() => setAddOpen(false)}
        onAdded={(repo) => {
          repos.setData((list) => [...(list ?? []), repo]);
          setSelected(repo.id);
        }}
      />
    </div>
  );
}

function AddRepoModal({ open, onClose, onAdded }: { open: boolean; onClose: () => void; onAdded: (r: ExternalRepoConfig) => void }) {
  const { toast } = useApp();
  const [name, setName] = useState('');
  const [url, setUrl] = useState('');
  const [type, setType] = useState<MediaType>('manga');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const valid = name.trim() && /^https?:\/\/.+/.test(url.trim());

  const submit = async () => {
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      const repo = await api().addExternalRepo({ name: name.trim(), url: url.trim(), type });
      toast(`Repositorio «${repo.name}» añadido`, 'success');
      onAdded(repo);
      setName('');
      setUrl('');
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
      title="Añadir repositorio"
      subtitle="Índices compatibles con Mihon (index.pb) o Aniyomi (index.min.json)."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button variant="primary" icon={Plus} disabled={!valid} loading={busy} onClick={submit}>
            Añadir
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
          <TextInput value={name} onChange={(e) => setName(e.target.value)} placeholder="Mi repo favorito" autoFocus />
        </Field>
        <Field label="URL del índice" hint="Ej.: https://raw.githubusercontent.com/<usuario>/<repo>/repo/index.min.json">
          <TextInput icon={Link2} mono value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…/index.min.json" />
        </Field>
        <Field label="Tipo de contenido">
          <Segmented<MediaType>
            value={type}
            onChange={setType}
            options={[
              { value: 'manga', label: 'Manga · Mihon', icon: BookOpen },
              { value: 'anime', label: 'Anime · Aniyomi', icon: Clapperboard },
            ]}
          />
        </Field>
        {error && <p className="rounded-lg border border-danger/25 bg-danger/5 px-3 py-2 font-mono text-xs text-danger">{error}</p>}
        <button type="submit" hidden />
      </form>
    </Modal>
  );
}

type CatalogLang = 'any' | 'es' | 'en' | 'all';
const PAGE = 120;

function RepoCatalog({ repo }: { repo: ExternalRepoConfig }) {
  const { isMobile } = useApp();
  const catalog = useAsync(() => api().fetchExternalRepoCatalog(repo.id), [repo.id]);
  const [query, setQuery] = useState('');
  const [lang, setLang] = useState<CatalogLang>('any');
  const [hideNsfw, setHideNsfw] = useState(true);
  const [limit, setLimit] = useState(PAGE);
  const [expanded, setExpanded] = useState<string | null>(null);

  const all = catalog.data ?? [];
  const counts = useMemo(() => {
    const c = { any: all.length, es: 0, en: 0, all: 0 };
    all.forEach((e) => {
      const l = e.lang.toLowerCase();
      if (l.startsWith('es')) c.es++;
      else if (l.startsWith('en')) c.en++;
      else if (l === 'all' || l === 'multi') c.all++;
    });
    return c;
  }, [all]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return all.filter((e) => {
      const l = e.lang.toLowerCase();
      if (lang === 'es' && !l.startsWith('es')) return false;
      if (lang === 'en' && !l.startsWith('en')) return false;
      if (lang === 'all' && !(l === 'all' || l === 'multi')) return false;
      if (hideNsfw && e.nsfw) return false;
      return !q || e.name.toLowerCase().includes(q) || e.pkg.toLowerCase().includes(q) || e.sources.some((s) => s.baseUrl.toLowerCase().includes(q));
    });
  }, [all, query, lang, hideNsfw]);

  return (
    <section className="flex animate-fade-up flex-col overflow-hidden rounded-2xl border border-line bg-panel">
      <div className="flex flex-wrap items-center gap-3 border-b border-line px-5 py-4">
        <div className="flex flex-col">
          <h3 className="font-display text-base font-semibold text-bone">Catálogo · {repo.name}</h3>
          <span className="text-xs text-muted">
            {catalog.loading ? 'Descargando índice…' : `${formatCount(all.length)} extensiones · mostrando ${formatCount(Math.min(limit, filtered.length))} de ${formatCount(filtered.length)}`}
          </span>
        </div>
        <div className="flex-1" />
        <Segmented<CatalogLang>
          size="sm"
          value={lang}
          onChange={(v) => {
            setLang(v);
            setLimit(PAGE);
          }}
          options={[
            { value: 'any', label: 'Todos', count: counts.any },
            { value: 'es', label: 'es', count: counts.es },
            { value: 'en', label: 'en', count: counts.en },
            { value: 'all', label: 'all', count: counts.all },
          ]}
        />
        <label className="flex items-center gap-2 text-xs text-muted">
          <Switch checked={hideNsfw} onChange={setHideNsfw} label="Ocultar NSFW" />
          Ocultar +18
        </label>
        <TextInput
          icon={Search}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value);
            setLimit(PAGE);
          }}
          placeholder="Nombre, paquete o dominio…"
          className="h-8.5 w-[260px] max-w-full"
        />
        <IconButton icon={RefreshCw} label="Volver a descargar" onClick={catalog.reload} disabled={catalog.loading} />
      </div>

      {catalog.error ? (
        <div className="p-6">
          <ErrorState message={catalog.error} onRetry={catalog.reload} compact />
        </div>
      ) : catalog.loading && !catalog.data ? (
        <div className="flex flex-col items-center gap-3 py-16">
          <Spinner size={26} />
          <span className="text-sm text-muted">Leyendo {repo.format === 'pb' ? 'protobuf index.pb' : 'index.min.json'}…</span>
        </div>
      ) : filtered.length === 0 ? (
        <div className="p-6">
          <EmptyState compact title="Sin resultados" description="Prueba con otro idioma o término de búsqueda." />
        </div>
      ) : (
        <>
          <div className={cn(isMobile && 'hidden', 'grid grid-cols-[minmax(0,2.2fr)_minmax(0,2fr)_80px_90px_150px] gap-4 border-b border-line bg-canvas/40 px-5 py-2 text-[10.5px] font-semibold uppercase tracking-[0.12em] text-faint')}>
            <span>Extensión</span>
            <span>Paquete</span>
            <span>Idioma</span>
            <span>Versión</span>
            <span className="text-right">Acciones</span>
          </div>
          <ul className="divide-y divide-line">
            {filtered.slice(0, limit).map((ext) => (
              <CatalogRow
                key={`${ext.pkg}-${ext.lang}`}
                ext={ext}
                expanded={expanded === ext.pkg}
                onToggle={() => setExpanded(expanded === ext.pkg ? null : ext.pkg)}
              />
            ))}
          </ul>
          {filtered.length > limit && (
            <div className="flex justify-center border-t border-line p-4">
              <Button onClick={() => setLimit(limit + PAGE)}>Mostrar {Math.min(PAGE, filtered.length - limit)} más</Button>
            </div>
          )}
        </>
      )}
    </section>
  );
}

function CatalogRow({ ext, expanded, onToggle }: { ext: ExternalRepoExtension; expanded: boolean; onToggle: () => void }) {
  const { imageUrl, settings, refreshExtensions, toast, isMobile } = useApp();
  const [iconFailed, setIconFailed] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [installed, setInstalled] = useState(false);

  const onInstallSuwayomi = async () => {
    setInstalling(true);
    toast(`Instalando ${ext.name} en Suwayomi…`, 'info');
    try {
      const res = await api().installSuwayomiExtension(ext.pkg);
      if (res.ok) {
        setInstalled(true);
        await refreshExtensions(true);
        toast(`¡${res.name || ext.name} instalada! Ya aparece en Explorar.`, 'success');
      } else {
        toast(res.error || 'No se pudo instalar la extensión en Suwayomi.', 'error');
      }
    } catch (err) {
      toast(`Error al instalar: ${errorMessage(err)}`, 'error');
    } finally {
      setInstalling(false);
    }
  };

  const onDownloadApk = async () => {
    if (!ext.apkUrl) {
      toast('Este repositorio no incluye enlace directo al APK.', 'error');
      return;
    }
    toast(
      ext.type === 'anime'
        ? `Abriendo descarga de ${ext.apk} (APK para Kaniyomi Android)…`
        : `Abriendo descarga de ${ext.apk}…`,
      'info',
    );
    try {
      await api().openExternalUrl(ext.apkUrl);
    } catch (err) {
      toast(`No se pudo abrir la descarga: ${errorMessage(err)}`, 'error');
    }
  };

  return (
    <li className="[content-visibility:auto] [contain-intrinsic-size:auto_58px]">
      <div
        className={cn(
          'grid items-center transition-colors hover:bg-white/[0.02]',
          isMobile ? 'grid-cols-[minmax(0,1fr)_auto] gap-3 px-3.5 py-3' : 'grid-cols-[minmax(0,2.1fr)_minmax(0,1.9fr)_72px_84px_185px] gap-4 px-5 py-2.5',
        )}
      >
        <button onClick={onToggle} className="flex min-w-0 items-center gap-3 text-left">
          {ext.iconUrl && !iconFailed ? (
            <img src={imageUrl(ext.iconUrl)} alt="" loading="eager" onError={() => setIconFailed(true)} className="size-8 shrink-0 rounded-lg border border-line bg-card object-cover" />
          ) : (
            <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-line bg-card font-display text-[11px] font-bold text-muted">
              {ext.name.slice(0, 2).toUpperCase()}
            </span>
          )}
          <span className="flex min-w-0 flex-col">
            <span className="flex items-center gap-1.5">
              <span className="truncate text-[13.5px] font-semibold text-bone">{ext.name}</span>
              {ext.nsfw && <Pill tone="danger">+18</Pill>}
            </span>
            <span className="text-[11px] text-faint">
              {isMobile ? `${ext.lang} · v${ext.version} · ` : ''}
              {ext.sources.length} {ext.sources.length === 1 ? 'fuente' : 'fuentes'} · {expanded ? 'ocultar' : 'ver URLs'}
            </span>
          </span>
        </button>
        {!isMobile && (
          <>
            <span className="truncate font-mono text-[11px] text-muted" title={ext.pkg}>
              {ext.pkg}
            </span>
            <span>
              <LangBadge lang={ext.lang} />
            </span>
            <span className="font-mono text-[11.5px] text-muted">v{ext.version}</span>
          </>
        )}
        <span className="flex justify-end gap-1.5">
          {ext.type === 'manga' && (
            <Button
              size="xs"
              variant={installed ? 'secondary' : 'primary'}
              loading={installing}
              disabled={installed}
              onClick={onInstallSuwayomi}
              title={settings?.suwayomiEnabled ? 'Instalar directamente en Suwayomi (naski)' : 'Requiere activar el Puente Suwayomi'}
            >
              {installed ? 'Instalada' : 'Instalar'}
            </Button>
          )}
          <Button size="xs" variant="outline" icon={Download} onClick={onDownloadApk} title={ext.apk}>
            APK
          </Button>
        </span>
      </div>
      {expanded && (
        <div className={cn('flex flex-col gap-1.5 bg-canvas/50 pt-1 pb-3', isMobile ? 'px-3.5' : 'px-5 pl-16')}>
          {ext.sources.map((s) => (
            <div key={s.id} className="flex items-center gap-3 text-[12px]">
              <LangBadge lang={s.lang} />
              <span className={cn('truncate text-bone/90', isMobile ? 'w-24 shrink-0' : 'w-48')}>{s.name}</span>
              <button onClick={() => api().openExternalUrl(s.baseUrl)} className="flex items-center gap-1 truncate font-mono text-[11.5px] text-glow hover:text-crab">
                {s.baseUrl} <ExternalLink size={11} />
              </button>
              {!isMobile && <span className="ml-auto font-mono text-[10.5px] text-faint">id {s.id}</span>}
            </div>
          ))}
        </div>
      )}
    </li>
  );
}

/* ═════════════════════ Suwayomi bridge ═════════════════════ */

function SuwayomiTab() {
  const { settings, updateSettings, refreshExtensions, toast } = useApp();
  const [url, setUrl] = useState(settings?.suwayomiUrl || DEFAULT_SUWAYOMI_URL);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<Awaited<ReturnType<ReturnType<typeof api>['testSuwayomiConnection']>> | null>(null);
  const enabled = settings?.suwayomiEnabled ?? true;
  const dirty = url.trim() !== (settings?.suwayomiUrl ?? '');

  const test = async () => {
    setTesting(true);
    setResult(null);
    try {
      setResult(await api().testSuwayomiConnection(url.trim(), suwayomiTokenFor(url)));
    } catch (err) {
      setResult({ ok: false, error: errorMessage(err) });
    } finally {
      setTesting(false);
    }
  };

  const save = async (patch: { suwayomiUrl?: string; suwayomiEnabled?: boolean }) => {
    await updateSettings(patch);
    await refreshExtensions(true);
    toast('Puente Suwayomi actualizado', 'success');
  };

  return (
    <div className="grid grid-cols-1 gap-6 xl:grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)]">
      <section className="flex flex-col gap-5 rounded-2xl border border-line bg-panel p-6">
        <div className="flex items-start gap-4">
          <span className="flex size-11 items-center justify-center rounded-xl border border-crab/30 bg-crab/10 text-crab">
            <PlugZap size={20} />
          </span>
          <div className="flex flex-1 flex-col gap-1">
            <h3 className="font-display text-lg font-semibold text-bone">Puente Suwayomi-Server</h3>
            <p className="text-[13px] leading-relaxed text-muted">
              Opcional. Suwayomi ejecuta extensiones APK reales de Mihon sobre la JVM. Al activarlo, sus fuentes aparecen junto a las nativas
              en Explorar (marcadas como <Pill tone="amber">Suwayomi</Pill>).
            </p>
          </div>
          <Switch checked={enabled} onChange={(v) => save({ suwayomiEnabled: v, suwayomiUrl: url.trim() })} label="Activar puente" />
        </div>

        <Field
          label="URL del servidor"
          hint="El puente de tu servidor Kaniyomi (…/suwayomi) exige haber iniciado sesión; un Suwayomi local escucha en el puerto 4567."
        >
          <div className="flex gap-2">
            <TextInput icon={Link2} mono value={url} onChange={(e) => setUrl(e.target.value)} className="flex-1" placeholder={DEFAULT_SUWAYOMI_URL} />
            <Button disabled={!dirty} onClick={() => save({ suwayomiUrl: url.trim() })}>
              Guardar
            </Button>
          </div>
        </Field>

        <div className="flex items-center gap-3">
          <Button variant="primary" icon={Wifi} loading={testing} onClick={test}>
            Probar conexión
          </Button>
          <span className="text-xs text-faint">Consulta la versión y el número de fuentes instaladas.</span>
        </div>

        {result && (
          <div
            className={cn(
              'flex animate-fade-up items-start gap-3 rounded-xl border p-4',
              result.ok ? 'border-jade/30 bg-jade/[0.06]' : 'border-danger/30 bg-danger/[0.05]',
            )}
          >
            {result.ok ? <Wifi size={18} className="mt-0.5 text-jade" /> : <WifiOff size={18} className="mt-0.5 text-danger" />}
            <div className="flex flex-col gap-1">
              <span className="font-display text-sm font-semibold text-bone">{result.ok ? 'Conectado' : 'Sin conexión'}</span>
              {result.ok ? (
                <span className="font-mono text-xs text-muted">
                  Suwayomi {result.version ?? '¿?'} · {result.sourceCount ?? 0} fuentes disponibles
                </span>
              ) : (
                <span className="font-mono text-xs break-words text-muted">{result.error}</span>
              )}
            </div>
          </div>
        )}
      </section>

      <section className="flex flex-col gap-4 rounded-2xl border border-line bg-panel/60 p-6">
        <h3 className="font-display text-[15px] font-semibold text-bone">Cómo ponerlo en marcha</h3>
        <ol className="flex flex-col gap-3 text-[13px] leading-relaxed text-muted">
          {[
            <>Descarga Suwayomi-Server desde su repositorio oficial y ejecútalo (requiere Java 21+ o el paquete con JRE incluido).</>,
            <>
              Usa el puente oficial de Kaniyomi (<code className="font-mono text-glow">https://kaniyomi.ishiroart.com/suwayomi</code>) con tu sesión,
              o instala extensiones desde la WebUI de tu propio servidor Suwayomi (puerto 4567).
            </>,
            <>Vuelve aquí, pulsa «Probar conexión» y activa el puente.</>,
            <>Las fuentes de Suwayomi aparecerán en Explorar; el progreso y la biblioteca siguen siendo locales en Kaniyomi.</>,
          ].map((step, i) => (
            <li key={i} className="flex gap-3">
              <span className="flex size-6 shrink-0 items-center justify-center rounded-full border border-crab/30 bg-crab/10 font-mono text-[11px] font-semibold text-glow">
                {i + 1}
              </span>
              <span>{step}</span>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}

