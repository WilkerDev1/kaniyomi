import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  BookOpen,
  Check,
  Clapperboard,
  Code2,
  Download,
  FileCode2,
  Link2,
  Package,
  Search,
  Share2,
  Trash2,
} from 'lucide-react';
import type { ExtensionMeta, ExternalRepoConfig, ExternalRepoExtension, MediaType } from '@shared/types';
import type { SharedExtension, SocialGroup } from '@shared/social-types';
import { useApp } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { shareExtension, type ShareExtensionInput } from '@/lib/socialClient';
import { formatRelative, hostOf } from '@/lib/format';
import { cn } from '@/lib/cn';
import { Button, IconButton, LangBadge, Modal, Pill, Segmented, SelectInput, Spinner, TextInput } from '@/components/ui';
import { Avatar } from './SocialBits';

/* ───────────────────────── install ───────────────────────── */

const KIND_META: Record<SharedExtension['kind'], { label: string; icon: typeof Code2; tone: 'crab' | 'jade' | 'amber' }> = {
  'native-code': { label: 'Kaniyomi .ts', icon: FileCode2, tone: 'crab' },
  'suwayomi-pkg': { label: 'Keiyoushi APK', icon: Package, tone: 'jade' },
  'repo-url': { label: 'Repositorio', icon: Link2, tone: 'amber' },
};

function safeFileStem(extId: string): string {
  return extId.replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '') || 'shared-extension';
}

/** 1-click install for any shared extension kind. */
export function useInstallSharedExtension() {
  const { refreshExtensions, settings, toast, extensionById } = useApp();
  const [installing, setInstalling] = useState<string | null>(null);

  const isInstalled = useCallback(
    (ext: SharedExtension) => (ext.kind === 'native-code' ? Boolean(extensionById(ext.extId)) : false),
    [extensionById],
  );

  const install = useCallback(
    async (ext: SharedExtension) => {
      setInstalling(ext.id);
      try {
        if (ext.kind === 'native-code') {
          if (!ext.code) throw new Error('Esta extensión no incluye código fuente.');
          await api().installSharedExtension({ fileName: `${safeFileStem(ext.extId)}.ts`, code: ext.code });
          await refreshExtensions(true);
          toast(`«${ext.name}» instalada en tu carpeta de extensiones`, 'success');
        } else if (ext.kind === 'suwayomi-pkg') {
          if (!ext.pkgName) throw new Error('Falta el nombre de paquete (pkgName).');
          if (!settings?.suwayomiEnabled) {
            toast('Activa el Puente Suwayomi en Ajustes → Explorar y Extensiones para instalar APKs.', 'error');
            return;
          }
          const r = await api().installSuwayomiExtension(ext.pkgName);
          if (!r.ok) throw new Error(r.error ?? 'Suwayomi rechazó la instalación.');
          await refreshExtensions(true);
          toast(`«${r.name ?? ext.name}» instalada en Suwayomi`, 'success');
        } else {
          if (!ext.repoUrl) throw new Error('Falta la URL del repositorio.');
          await api().addExternalRepo({ name: ext.name, url: ext.repoUrl, type: ext.type });
          toast(`Repositorio «${ext.name}» añadido · míralo en Extensiones`, 'success');
        }
      } catch (e) {
        toast(`No se pudo instalar: ${errorMessage(e)}`, 'error');
      } finally {
        setInstalling(null);
      }
    },
    [refreshExtensions, settings?.suwayomiEnabled, toast],
  );

  return { install, installing, isInstalled };
}

/* ───────────────────────── card ───────────────────────── */

export function SharedExtensionCard({
  ext,
  mine,
  installing,
  installed,
  onInstall,
  onDelete,
  onOpenProfile,
  compact,
}: {
  ext: SharedExtension;
  mine?: boolean;
  installing?: boolean;
  installed?: boolean;
  onInstall?: () => void;
  onDelete?: () => void;
  onOpenProfile?: () => void;
  compact?: boolean;
}) {
  const meta = KIND_META[ext.kind] ?? KIND_META['native-code'];
  const TypeIcon = ext.type === 'anime' ? Clapperboard : BookOpen;
  const KindIcon = meta.icon;
  return (
    <div className="group flex flex-col gap-3 rounded-2xl border border-line bg-panel p-4 transition-colors hover:border-line-strong">
      <div className="flex items-start gap-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-line bg-card text-crab">
          <KindIcon size={18} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="truncate font-display text-[14.5px] font-semibold text-bone">{ext.name}</span>
          <div className="flex flex-wrap items-center gap-1.5">
            <Pill tone={meta.tone}>{meta.label}</Pill>
            <Pill icon={TypeIcon}>{ext.type === 'anime' ? 'Anime' : 'Manga'}</Pill>
            <LangBadge lang={ext.lang} />
            {ext.version && <span className="font-mono text-[10.5px] text-faint">v{ext.version}</span>}
          </div>
        </div>
        {mine && onDelete && (
          <IconButton icon={Trash2} label="Dejar de compartir" size={15} className="opacity-0 group-hover:opacity-100 focus:opacity-100" onClick={onDelete} />
        )}
      </div>
      {!compact && ext.description && <p className="line-clamp-2 text-[12.5px] leading-snug text-muted">{ext.description}</p>}
      <span className="truncate font-mono text-[11px] text-faint">
        {ext.kind === 'suwayomi-pkg' ? ext.pkgName : ext.kind === 'repo-url' ? ext.repoUrl : ext.baseUrl ? hostOf(ext.baseUrl) : ext.extId}
      </span>
      <div className="mt-auto flex items-center gap-2">
        <button
          type="button"
          onClick={onOpenProfile}
          disabled={!onOpenProfile}
          className="flex min-w-0 flex-1 items-center gap-2 rounded-lg text-left disabled:cursor-default"
        >
          <Avatar name={ext.displayName} size={22} />
          <span className="truncate text-[11.5px] text-faint">
            {mine ? 'Compartida por ti' : ext.displayName} · {formatRelative(ext.createdAt)}
          </span>
        </button>
        {onInstall && !mine && (
          <Button
            size="sm"
            variant={installed ? 'secondary' : 'primary'}
            icon={installed ? Check : Download}
            loading={installing}
            onClick={onInstall}
            title={installed ? 'Ya instalada · pulsa para actualizar con esta versión' : undefined}
          >
            {installed ? 'Instalada' : ext.kind === 'repo-url' ? 'Añadir repo' : 'Instalar'}
          </Button>
        )}
      </div>
    </div>
  );
}

/* ───────────────────────── share modal ───────────────────────── */

type ShareSource = 'native' | 'pkg' | 'repo';

type CatalogRow = ExternalRepoExtension;

export function ShareExtensionModal({
  open,
  onClose,
  groups,
  defaultGroupId,
  onShared,
}: {
  open: boolean;
  onClose: () => void;
  groups?: SocialGroup[];
  defaultGroupId?: string;
  onShared?: (ext: SharedExtension) => void;
}) {
  const { extensions, toast } = useApp();
  const [source, setSource] = useState<ShareSource>('native');
  const [nativeId, setNativeId] = useState('');
  const [code, setCode] = useState<{ id: string; code: string; filePath: string } | null>(null);
  const [codeLoading, setCodeLoading] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [repos, setRepos] = useState<ExternalRepoConfig[] | null>(null);
  const [catalog, setCatalog] = useState<CatalogRow[] | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [pkgQuery, setPkgQuery] = useState('');
  const [pkg, setPkg] = useState<CatalogRow | null>(null);
  const [manualPkg, setManualPkg] = useState('');
  const [repoId, setRepoId] = useState('');
  const [manualRepoUrl, setManualRepoUrl] = useState('');
  const [manualRepoType, setManualRepoType] = useState<MediaType>('manga');
  const [description, setDescription] = useState('');
  const [groupId, setGroupId] = useState(defaultGroupId ?? '');
  const [busy, setBusy] = useState(false);

  const natives = useMemo(
    () => extensions.filter((e) => e.sourceOrigin !== 'suwayomi').sort((a, b) => a.name.localeCompare(b.name)),
    [extensions],
  );
  const nativeExt: ExtensionMeta | undefined = natives.find((e) => e.id === nativeId);

  useEffect(() => {
    if (!open) return;
    setGroupId(defaultGroupId ?? '');
  }, [open, defaultGroupId]);

  // Read the native extension's source code automatically when picked.
  useEffect(() => {
    if (!open || source !== 'native' || !nativeId || code?.id === nativeId) return;
    let alive = true;
    setCodeLoading(true);
    setCodeError(null);
    api()
      .getExtensionSourceCode(nativeId)
      .then((r) => alive && setCode({ id: nativeId, code: r.code, filePath: r.filePath }))
      .catch((e) => alive && setCodeError(errorMessage(e)))
      .finally(() => alive && setCodeLoading(false));
    return () => {
      alive = false;
    };
  }, [open, source, nativeId, code?.id]);

  // Repos (for both the package catalog and repo sharing), loaded lazily.
  useEffect(() => {
    if (!open || source === 'native' || repos) return;
    api()
      .listExternalRepos()
      .then(setRepos)
      .catch(() => setRepos([]));
  }, [open, source, repos]);

  useEffect(() => {
    if (!open || source !== 'pkg' || !repos || catalog || catalogLoading) return;
    setCatalogLoading(true);
    Promise.all(repos.filter((r) => r.enabled).map((r) => api().fetchExternalRepoCatalog(r.id).catch(() => [] as ExternalRepoExtension[])))
      .then((lists) => setCatalog(lists.flat()))
      .finally(() => setCatalogLoading(false));
  }, [open, source, repos, catalog, catalogLoading]);

  const filteredCatalog = useMemo(() => {
    const q = pkgQuery.trim().toLowerCase();
    const list = catalog ?? [];
    return (q ? list.filter((c) => c.name.toLowerCase().includes(q) || c.pkg.toLowerCase().includes(q)) : list).slice(0, 60);
  }, [catalog, pkgQuery]);

  const repo = repos?.find((r) => r.id === repoId);

  const payload: ShareExtensionInput | null = useMemo(() => {
    const base = { description: description.trim() || undefined, groupId: groupId || undefined };
    if (source === 'native') {
      if (!nativeExt || !code || code.id !== nativeExt.id) return null;
      return {
        ...base,
        kind: 'native-code',
        extId: nativeExt.id,
        name: nativeExt.name,
        type: nativeExt.type,
        lang: String(nativeExt.lang),
        version: nativeExt.version,
        baseUrl: nativeExt.baseUrl,
        code: code.code,
      };
    }
    if (source === 'pkg') {
      const pkgName = pkg?.pkg ?? manualPkg.trim();
      if (!pkgName) return null;
      return {
        ...base,
        kind: 'suwayomi-pkg',
        extId: pkgName,
        pkgName,
        name: pkg?.name.replace(/^(Tachiyomi|Aniyomi):\s*/i, '') ?? pkgName.split('.').pop() ?? pkgName,
        type: pkg?.type ?? 'manga',
        lang: pkg?.lang ?? 'all',
        version: pkg?.version ?? '',
        baseUrl: pkg?.sources[0]?.baseUrl ?? '',
      };
    }
    const url = repo?.url ?? manualRepoUrl.trim();
    if (!/^https?:\/\//i.test(url)) return null;
    return {
      ...base,
      kind: 'repo-url',
      extId: url,
      repoUrl: url,
      name: repo?.name ?? hostOf(url),
      type: repo?.type ?? manualRepoType,
      lang: 'all',
      version: '',
      baseUrl: url,
    };
  }, [source, nativeExt, code, pkg, manualPkg, repo, manualRepoUrl, manualRepoType, description, groupId]);

  const reset = () => {
    setNativeId('');
    setCode(null);
    setPkg(null);
    setManualPkg('');
    setRepoId('');
    setManualRepoUrl('');
    setDescription('');
  };

  const submit = async () => {
    if (!payload) return;
    setBusy(true);
    try {
      const shared = await shareExtension(payload);
      const g = groups?.find((x) => x.id === groupId);
      toast(`«${payload.name}» compartida ${g ? `en «${g.name}»` : 'con tus amigos'}`, 'success');
      onShared?.(shared);
      reset();
      onClose();
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  const lines = code?.code ? code.code.split('\n').length : 0;

  return (
    <Modal
      open={open}
      onClose={onClose}
      width="max-w-2xl"
      title="Compartir una extensión mía"
      subtitle="Tus amigos podrán instalarla con un clic."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
          <Button variant="primary" icon={Share2} loading={busy} disabled={!payload} onClick={submit}>
            Publicar
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-5">
        <Segmented<ShareSource>
          value={source}
          onChange={setSource}
          className="self-start"
          options={[
            { value: 'native', label: 'Extensión Kaniyomi', icon: FileCode2 },
            { value: 'pkg', label: 'Paquete Keiyoushi / Suwayomi', icon: Package },
            { value: 'repo', label: 'Repositorio', icon: Link2 },
          ]}
        />

        {source === 'native' && (
          <div className="flex flex-col gap-3">
            {natives.length === 0 ? (
              <p className="text-[13px] text-muted">No tienes extensiones nativas instaladas.</p>
            ) : (
              <div className="k-scroll grid max-h-[240px] grid-cols-1 gap-1.5 overflow-y-auto pr-1 sm:grid-cols-2">
                {natives.map((e) => (
                  <button
                    key={e.id}
                    type="button"
                    onClick={() => setNativeId(e.id)}
                    className={cn(
                      'flex items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors',
                      e.id === nativeId ? 'border-crab/50 bg-crab/10' : 'border-line bg-canvas/40 hover:border-line-strong',
                    )}
                  >
                    {e.type === 'anime' ? <Clapperboard size={14} className="shrink-0 text-faint" /> : <BookOpen size={14} className="shrink-0 text-faint" />}
                    <span className="min-w-0 flex-1 truncate text-[13px] text-bone">{e.name}</span>
                    <LangBadge lang={e.lang} />
                  </button>
                ))}
              </div>
            )}
            {nativeId && (
              <div className="flex items-center gap-2 rounded-lg border border-line bg-canvas/50 px-3 py-2 text-[12px]">
                <Code2 size={14} className="text-crab" />
                {codeLoading ? (
                  <span className="flex items-center gap-2 text-muted">
                    <Spinner size={13} /> Leyendo código fuente…
                  </span>
                ) : codeError ? (
                  <span className="text-danger">{codeError}</span>
                ) : code ? (
                  <span className="truncate font-mono text-muted">
                    {code.filePath.split(/[\\/]/).pop()} · {lines} líneas · {(code.code.length / 1024).toFixed(1)} KB
                  </span>
                ) : null}
              </div>
            )}
          </div>
        )}

        {source === 'pkg' && (
          <div className="flex flex-col gap-3">
            <TextInput icon={Search} value={pkgQuery} onChange={(e) => setPkgQuery(e.target.value)} placeholder="Buscar en tus repos Keiyoushi / Yuzono…" />
            <div className="k-scroll flex max-h-[220px] flex-col gap-1 overflow-y-auto pr-1">
              {catalogLoading || (!catalog && repos === null) ? (
                <div className="flex justify-center py-6">
                  <Spinner />
                </div>
              ) : filteredCatalog.length === 0 ? (
                <p className="py-3 text-[12.5px] text-faint">
                  {repos && repos.length === 0 ? 'No tienes repositorios externos. Escribe el paquete a mano abajo.' : 'Sin resultados.'}
                </p>
              ) : (
                filteredCatalog.map((c) => (
                  <button
                    key={`${c.repoId}:${c.pkg}`}
                    type="button"
                    onClick={() => {
                      setPkg(c);
                      setManualPkg('');
                    }}
                    className={cn(
                      'flex items-center gap-2.5 rounded-lg border px-3 py-2 text-left transition-colors',
                      pkg?.pkg === c.pkg ? 'border-crab/50 bg-crab/10' : 'border-transparent hover:bg-white/[0.04]',
                    )}
                  >
                    <span className="min-w-0 flex-1 truncate text-[13px] text-bone">{c.name.replace(/^(Tachiyomi|Aniyomi):\s*/i, '')}</span>
                    <span className="hidden truncate font-mono text-[10.5px] text-faint md:block">{c.pkg}</span>
                    <LangBadge lang={c.lang} />
                    {c.nsfw && <Pill tone="danger">+18</Pill>}
                  </button>
                ))
              )}
            </div>
            <TextInput
              mono
              icon={Package}
              value={pkg ? pkg.pkg : manualPkg}
              onChange={(e) => {
                setPkg(null);
                setManualPkg(e.target.value);
              }}
              placeholder="eu.kanade.tachiyomi.extension.es.ejemplo"
            />
          </div>
        )}

        {source === 'repo' && (
          <div className="flex flex-col gap-3">
            {repos && repos.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {repos.map((r) => (
                  <button
                    key={r.id}
                    type="button"
                    onClick={() => {
                      setRepoId(r.id === repoId ? '' : r.id);
                      setManualRepoUrl('');
                    }}
                    className={cn(
                      'rounded-lg border px-3 py-1.5 text-[12.5px] transition-colors',
                      r.id === repoId ? 'border-crab/50 bg-crab/10 text-bone' : 'border-line bg-panel text-muted hover:text-bone',
                    )}
                  >
                    {r.name} <span className="ml-1 font-mono text-[10px] text-faint">{r.type}</span>
                  </button>
                ))}
              </div>
            )}
            <div className="flex gap-2">
              <TextInput
                mono
                icon={Link2}
                value={repo ? repo.url : manualRepoUrl}
                onChange={(e) => {
                  setRepoId('');
                  setManualRepoUrl(e.target.value);
                }}
                placeholder="https://raw.githubusercontent.com/…/index.min.json"
                className="flex-1"
              />
              {!repo && (
                <SelectInput value={manualRepoType} onChange={(e) => setManualRepoType(e.target.value as MediaType)}>
                  <option value="manga">Manga</option>
                  <option value="anime">Anime</option>
                </SelectInput>
              )}
            </div>
          </div>
        )}

        <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_220px]">
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] font-semibold uppercase tracking-[0.08em] text-muted">Descripción</span>
            <textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={2}
              maxLength={400}
              placeholder="¿Qué fuente es y por qué mola?"
              className="k-scroll resize-none rounded-lg border border-line bg-panel px-3 py-2 text-sm text-bone placeholder:text-faint focus:border-crab/60 focus:outline-none"
            />
          </label>
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] font-semibold uppercase tracking-[0.08em] text-muted">Destino</span>
            <SelectInput value={groupId} onChange={(e) => setGroupId(e.target.value)}>
              <option value="">Todos mis amigos</option>
              {(groups ?? []).map((g) => (
                <option key={g.id} value={g.id}>
                  Club · {g.name}
                </option>
              ))}
            </SelectInput>
          </label>
        </div>
      </div>
    </Modal>
  );
}
