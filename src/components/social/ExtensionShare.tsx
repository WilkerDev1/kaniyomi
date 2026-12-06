import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { FileCode2, Library, Package, ShieldAlert, Trash2 } from 'lucide-react';
import type { ExternalRepoConfig, ExternalRepoExtension, MediaType } from '@shared/types';
import type { SharedExtension, SocialGroup } from '@shared/social-types';
import { useApp } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { cn } from '@/lib/cn';
import { hostOf, langLabel } from '@/lib/format';
import { useAsync } from '@/lib/hooks';
import { shareExtension, type ShareExtensionInput } from '@/lib/socialClient';
import { IconCheck, M3BottomSheet, M3Button, M3Dialog, M3IconButton, M3ListItem, M3SegmentedButton, m3Ripple } from '@/components/m3';
import { ChoiceChip, OutlinedField, OutlinedTextArea, SheetActions, WideButton } from './SocialBits';
import { friendlyError } from './useCommunity';

const KIND_ICON = { 'native-code': FileCode2, 'suwayomi-pkg': Package, 'repo-url': Library } as const;

/** «Manga en ES», «Repositorio de anime»… */
export function describeExtension(ext: Pick<SharedExtension, 'kind' | 'type' | 'lang'>): string {
  const type = ext.type === 'anime' ? 'anime' : 'manga';
  if (ext.kind === 'repo-url') return `Repositorio de ${type}`;
  const lang = langLabel(ext.lang);
  return `Fuente de ${type}${lang === 'ALL' ? ' multilingüe' : ` en ${lang}`}`;
}

/* ───────────── Install ───────────── */

function safeFileStem(extId: string): string {
  return extId.replace(/[^a-z0-9._-]+/gi, '-').replace(/^-+|-+$/g, '') || 'shared-extension';
}

/**
 * Installs an extension shared by someone else. `install` never runs anything by itself:
 * it opens `dialog` (render it!), where the user has to say they trust the sender first.
 */
export function useInstallSharedExtension() {
  const { refreshExtensions, settings, toast, extensionById } = useApp();
  const [installing, setInstalling] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<SharedExtension | null>(null);

  const isInstalled = (ext: SharedExtension) => ext.kind === 'native-code' && Boolean(extensionById(ext.extId));

  const confirmed = async (ext: SharedExtension) => {
    setReviewing(null);
    setInstalling(ext.id);
    try {
      if (ext.kind === 'native-code') {
        if (!ext.code) throw new Error('la extensión llegó sin código.');
        await api().installSharedExtension({ fileName: `${safeFileStem(ext.extId)}.ts`, code: ext.code });
        await refreshExtensions(true);
        toast(`«${ext.name}» instalada`, 'success');
      } else if (ext.kind === 'suwayomi-pkg') {
        if (!ext.pkgName) throw new Error('falta el nombre del paquete.');
        if (!settings?.suwayomiEnabled) {
          toast('Para instalar paquetes, activa Suwayomi en Ajustes → Explorar.', 'error');
          return;
        }
        const r = await api().installSuwayomiExtension(ext.pkgName);
        if (!r.ok) throw new Error(r.error ?? 'Suwayomi rechazó la instalación.');
        await refreshExtensions(true);
        toast(`«${r.name ?? ext.name}» instalada`, 'success');
      } else {
        if (!ext.repoUrl) throw new Error('falta la dirección del repositorio.');
        await api().addExternalRepo({ name: ext.name, url: ext.repoUrl, type: ext.type });
        toast(`Repositorio «${ext.name}» añadido. Lo tienes en Explorar.`, 'success');
      }
    } catch (e) {
      toast(`No se pudo instalar: ${errorMessage(e)}`, 'error');
    } finally {
      setInstalling(null);
    }
  };

  const dialog: ReactNode = reviewing && <TrustDialog key={reviewing.id} ext={reviewing} onClose={() => setReviewing(null)} onConfirm={() => void confirmed(reviewing)} />;

  return { install: setReviewing, installing, isInstalled, dialog };
}

export type ExtensionInstaller = ReturnType<typeof useInstallSharedExtension>;

/** Community code runs on this device, so it needs an explicit yes every time. */
function TrustDialog({ ext, onClose, onConfirm }: { ext: SharedExtension; onClose: () => void; onConfirm: () => void }) {
  const [trusted, setTrusted] = useState(false);
  const [showCode, setShowCode] = useState(false);
  const isRepo = ext.kind === 'repo-url';
  return (
    <M3Dialog
      open
      onClose={onClose}
      icon={ShieldAlert}
      title={isRepo ? '¿Añadir este repositorio?' : '¿Instalar esta extensión?'}
      actions={[
        { label: 'Cancelar', onClick: onClose },
        { label: isRepo ? 'Añadir' : 'Instalar', onClick: onConfirm, disabled: !trusted },
      ]}
    >
      <div className="flex flex-col gap-4">
        <p>
          {isRepo ? (
            <>
              <strong className="font-medium text-md-on-surface">{ext.name}</strong> añade fuentes de terceros a Explorar. Kaniyomi no las ha revisado.
            </>
          ) : (
            <>
              <strong className="font-medium text-md-on-surface">{ext.name}</strong> ejecuta código en tu dispositivo. Kaniyomi no lo ha revisado.
            </>
          )}
        </p>
        <p className="rounded-xl bg-md-on-surface/8 px-4 py-3 break-all text-md-on-surface select-text">
          {isRepo ? ext.repoUrl : ext.kind === 'suwayomi-pkg' ? ext.pkgName : `Se conecta a ${hostOf(ext.baseUrl) || 'un sitio sin indicar'}`}
        </p>
        {ext.code && (
          <div className="flex flex-col">
            <M3Button variant="text" className="-ml-3 self-start" aria-expanded={showCode} onClick={() => setShowCode((s) => !s)}>
              {showCode ? 'Ocultar código' : `Ver código (${ext.code.split('\n').length} líneas)`}
            </M3Button>
            {showCode && (
              <pre tabIndex={0} className="k-scroll max-h-48 overflow-auto rounded-xl bg-md-on-surface/8 p-3 font-mono text-[12px] leading-[18px] text-md-on-surface select-text">
                {ext.code}
              </pre>
            )}
          </div>
        )}
        <CheckRow checked={trusted} onChange={setTrusted}>
          Confío en {ext.displayName} (@{ext.username})
        </CheckRow>
      </div>
    </M3Dialog>
  );
}

function CheckRow({ checked, onChange, children }: { checked: boolean; onChange: (v: boolean) => void; children: ReactNode }) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      onPointerDown={m3Ripple}
      onClick={() => onChange(!checked)}
      className="m3-state-layer -mx-3 flex min-h-12 items-center gap-3 rounded-xl px-3 py-2 text-left text-body-large text-md-on-surface"
    >
      <span
        className={cn(
          'flex size-5 shrink-0 items-center justify-center rounded-[4px] border-2 transition-colors',
          checked ? 'border-md-primary bg-md-primary text-md-on-primary' : 'border-md-on-surface-variant',
        )}
      >
        {checked && <IconCheck size={16} />}
      </span>
      <span className="min-w-0 break-words">{children}</span>
    </button>
  );
}

/* ───────────── Pieces ───────────── */

export function ExtensionMark({ kind, size = 40 }: { kind: SharedExtension['kind']; size?: number }) {
  const Icon = KIND_ICON[kind] ?? FileCode2;
  return (
    <span className="flex shrink-0 items-center justify-center rounded-xl bg-md-tertiary-container text-md-on-tertiary-container" style={{ width: size, height: size }}>
      <Icon size={size / 2} aria-hidden="true" />
    </span>
  );
}

export function InstallButton({ ext, installer }: { ext: SharedExtension; installer: ExtensionInstaller }) {
  const installed = installer.isInstalled(ext);
  const busy = installer.installing === ext.id;
  return (
    <M3Button
      variant={installed ? 'outlined' : 'tonal'}
      disabled={busy}
      onClick={() => installer.install(ext)}
      className="px-5!"
      aria-label={`${installed ? 'Reinstalar' : ext.kind === 'repo-url' ? 'Añadir' : 'Instalar'} ${ext.name}`}
    >
      {busy ? 'Instalando…' : installed ? 'Reinstalar' : ext.kind === 'repo-url' ? 'Añadir' : 'Instalar'}
    </M3Button>
  );
}

export function ExtensionRow({ ext, installer, mine, onDelete }: { ext: SharedExtension; installer?: ExtensionInstaller; mine?: boolean; onDelete?: () => void }) {
  return (
    <M3ListItem
      leading={<ExtensionMark kind={ext.kind} />}
      title={ext.name}
      subtitle={describeExtension(ext)}
      trailing={
        mine ? (
          onDelete && <M3IconButton icon={Trash2} label={`Dejar de compartir ${ext.name}`} onClick={onDelete} className="-mr-3" />
        ) : installer ? (
          <InstallButton ext={ext} installer={installer} />
        ) : undefined
      }
    />
  );
}

/* ───────────── Share one of mine ───────────── */

type ShareSource = 'native' | 'pkg' | 'repo';

interface ShareExtensionModalProps {
  open: boolean;
  onClose: () => void;
  groups?: SocialGroup[];
  defaultGroupId?: string;
  onShared?: (ext: SharedExtension) => void;
}

export function ShareExtensionModal({ open, ...props }: ShareExtensionModalProps) {
  return (
    <M3BottomSheet open={open} onClose={props.onClose} title="Compartir una extensión">
      <ShareExtensionForm {...props} />
    </M3BottomSheet>
  );
}

function ShareExtensionForm({ onClose, groups = [], defaultGroupId = '', onShared }: Omit<ShareExtensionModalProps, 'open'>) {
  const { toast } = useApp();
  const [source, setSource] = useState<ShareSource>('native');
  const [choice, setChoice] = useState<ShareExtensionInput | null>(null);
  const [description, setDescription] = useState('');
  const [groupId, setGroupId] = useState(defaultGroupId);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (!choice) return;
    setBusy(true);
    try {
      const shared = await shareExtension({ ...choice, description: description.trim() || undefined, groupId: groupId || undefined });
      const club = groups.find((g) => g.id === groupId);
      toast(`«${choice.name}» compartida con ${club ? `«${club.name}»` : 'tus amigos'}`, 'success');
      onShared?.(shared);
      onClose();
    } catch (e) {
      toast(friendlyError(e), 'error');
      setBusy(false);
    }
  };

  return (
    <div className="flex flex-col gap-5 px-6">
      <M3SegmentedButton<ShareSource>
        ariaLabel="Qué quieres compartir"
        value={source}
        onSelect={(s) => {
          setSource(s);
          setChoice(null);
        }}
        segments={[
          { value: 'native', label: 'Mías' },
          { value: 'pkg', label: 'Paquete' },
          { value: 'repo', label: 'Repo' },
        ]}
      />

      {source === 'native' && <NativePicker onPick={setChoice} />}
      {source === 'pkg' && <PackagePicker onPick={setChoice} />}
      {source === 'repo' && <RepoPicker onPick={setChoice} />}

      <OutlinedTextArea label="Descripción (opcional)" value={description} onChange={setDescription} rows={2} maxLength={400} />

      {groups.length > 0 && (
        <div className="flex flex-col gap-2">
          <span className="text-title-small text-md-on-surface-variant">Compartir con</span>
          <div className="flex flex-wrap gap-2">
            <ChoiceChip selected={!groupId} onClick={() => setGroupId('')}>
              Mis amigos
            </ChoiceChip>
            {groups.map((g) => (
              <ChoiceChip key={g.id} selected={g.id === groupId} onClick={() => setGroupId(g.id)}>
                {g.name}
              </ChoiceChip>
            ))}
          </div>
        </div>
      )}

      <SheetActions className="-mx-6 px-6">
        <WideButton loading={busy} disabled={!choice} onClick={submit}>
          {choice ? 'Compartir' : source === 'native' ? 'Elige una extensión' : source === 'pkg' ? 'Elige un paquete' : 'Elige un repositorio'}
        </WideButton>
      </SheetActions>
    </div>
  );
}

type Picker = { onPick: (choice: ShareExtensionInput | null) => void };

function PickList<T>({ items, keyOf, selected, onSelect, title, subtitle, empty }: {
  items: T[];
  keyOf: (item: T) => string;
  selected: string;
  onSelect: (item: T) => void;
  title: (item: T) => string;
  subtitle: (item: T) => string;
  empty: string;
}) {
  if (items.length === 0) return <p className="py-2 text-body-medium text-md-on-surface-variant">{empty}</p>;
  return (
    <div role="radiogroup" className="k-scroll -mx-2 flex max-h-60 flex-col overflow-y-auto">
      {items.map((item) => {
        const on = keyOf(item) === selected;
        return (
          <button
            key={keyOf(item)}
            type="button"
            role="radio"
            aria-checked={on}
            onPointerDown={m3Ripple}
            onClick={() => onSelect(item)}
            className={cn(
              'm3-state-layer flex min-h-14 shrink-0 items-center gap-4 rounded-2xl px-4 py-2 text-left focus-visible:-outline-offset-2',
              on ? 'bg-md-secondary-container text-md-on-secondary-container' : 'text-md-on-surface',
            )}
          >
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-body-large">{title(item)}</span>
              <span className={cn('truncate text-body-small', !on && 'text-md-on-surface-variant')}>{subtitle(item)}</span>
            </span>
            {on && <IconCheck size={20} className="shrink-0" />}
          </button>
        );
      })}
    </div>
  );
}

const LoadingList = () => (
  <div role="status" aria-label="Cargando" className="flex flex-col gap-2">
    {[0, 1, 2].map((i) => (
      <span key={i} className="k-skeleton h-12 rounded-2xl" />
    ))}
  </div>
);

/** Installed Kaniyomi extensions: their source code travels with the share. */
function NativePicker({ onPick }: Picker) {
  const { extensions } = useApp();
  const [id, setId] = useState('');
  const [error, setError] = useState<string | null>(null);
  const natives = useMemo(
    () => extensions.filter((e) => (e.sourceOrigin ?? 'native') === 'native').sort((a, b) => a.name.localeCompare(b.name)),
    [extensions],
  );
  const ext = natives.find((e) => e.id === id);

  useEffect(() => {
    if (!ext) return;
    let alive = true;
    onPick(null);
    setError(null);
    api()
      .getExtensionSourceCode(ext.id)
      .then(({ code }) => {
        if (!alive) return;
        onPick({ kind: 'native-code', extId: ext.id, name: ext.name, type: ext.type, lang: String(ext.lang), version: ext.version, baseUrl: ext.baseUrl, code });
      })
      .catch((e) => alive && setError(errorMessage(e)));
    return () => {
      alive = false;
    };
    // `onPick` is a state setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ext?.id]);

  return (
    <>
      <PickList
        items={natives}
        keyOf={(e) => e.id}
        selected={id}
        onSelect={(e) => setId(e.id)}
        title={(e) => e.name}
        subtitle={(e) => describeExtension({ kind: 'native-code', type: e.type, lang: String(e.lang) })}
        empty="No tienes extensiones de Kaniyomi instaladas."
      />
      {error && <p className="text-body-medium text-md-error">No se pudo leer su código: {error}</p>}
    </>
  );
}

const cleanName = (name: string) => name.replace(/^(Tachiyomi|Aniyomi):\s*/i, '');

/** Packages from the repos the user already follows. */
function PackagePicker({ onPick }: Picker) {
  const [query, setQuery] = useState('');
  const [pkg, setPkg] = useState('');
  const catalog = useAsync(async () => {
    const repos = await api().listExternalRepos();
    const lists = await Promise.all(repos.filter((r) => r.enabled).map((r) => api().fetchExternalRepoCatalog(r.id).catch(() => [] as ExternalRepoExtension[])));
    return lists.flat();
  }, []);

  const found = useMemo(() => {
    const q = query.trim().toLowerCase();
    const seen = new Set<string>();
    return (catalog.data ?? [])
      .filter((c) => (!q || c.name.toLowerCase().includes(q) || c.pkg.toLowerCase().includes(q)) && !seen.has(c.pkg) && seen.add(c.pkg))
      .slice(0, 60);
  }, [catalog.data, query]);

  return (
    <div className="flex flex-col gap-3">
      <OutlinedField label="Buscar en tus repositorios" value={query} onChange={setQuery} autoComplete="off" spellCheck={false} enterKeyHint="search" />
      {catalog.loading && !catalog.data ? (
        <LoadingList />
      ) : (
        <PickList
          items={found}
          keyOf={(c) => c.pkg}
          selected={pkg}
          onSelect={(c) => {
            setPkg(c.pkg);
            onPick({
              kind: 'suwayomi-pkg',
              extId: c.pkg,
              pkgName: c.pkg,
              name: cleanName(c.name),
              type: c.type,
              lang: String(c.lang),
              version: c.version,
              baseUrl: c.sources[0]?.baseUrl ?? '',
            });
          }}
          title={(c) => cleanName(c.name)}
          subtitle={(c) => `${describeExtension({ kind: 'suwayomi-pkg', type: c.type, lang: String(c.lang) })}${c.nsfw ? ', +18' : ''}`}
          empty={catalog.data?.length ? 'Ningún paquete coincide.' : 'Añade antes un repositorio en Explorar.'}
        />
      )}
    </div>
  );
}

function RepoPicker({ onPick }: Picker) {
  const repos = useAsync(() => api().listExternalRepos(), []);
  const [url, setUrl] = useState('');
  const [type, setType] = useState<MediaType>('manga');
  const saved = repos.data?.find((r) => r.url === url);

  const pick = (nextUrl: string, nextType: MediaType, repo?: ExternalRepoConfig) => {
    setUrl(nextUrl);
    setType(nextType);
    const clean = nextUrl.trim();
    onPick(
      /^https?:\/\/\S+\.\S+/i.test(clean)
        ? { kind: 'repo-url', extId: clean, repoUrl: clean, name: repo?.name ?? hostOf(clean), type: nextType, lang: 'all', version: '', baseUrl: clean }
        : null,
    );
  };

  return (
    <div className="flex flex-col gap-3">
      {repos.loading && !repos.data ? (
        <LoadingList />
      ) : (
        (repos.data?.length ?? 0) > 0 && (
          <PickList
            items={repos.data ?? []}
            keyOf={(r) => r.url}
            selected={url}
            onSelect={(r) => pick(r.url, r.type, r)}
            title={(r) => r.name}
            subtitle={(r) => describeExtension({ kind: 'repo-url', type: r.type, lang: 'all' })}
            empty=""
          />
        )
      )}
      <OutlinedField
        label="Dirección del repositorio"
        value={url}
        onChange={(v) => pick(v, type)}
        inputMode="url"
        autoComplete="off"
        autoCapitalize="none"
        spellCheck={false}
        placeholder="https://…/index.min.json"
      />
      {!saved && url && (
        <div className="flex gap-2">
          <ChoiceChip selected={type === 'manga'} onClick={() => pick(url, 'manga')}>
            Manga
          </ChoiceChip>
          <ChoiceChip selected={type === 'anime'} onClick={() => pick(url, 'anime')}>
            Anime
          </ChoiceChip>
        </div>
      )}
    </div>
  );
}
