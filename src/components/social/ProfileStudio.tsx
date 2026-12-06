import { useEffect, useMemo, useState, type ReactNode } from 'react';
import {
  BarChart3,
  Check,
  CloudUpload,
  Eye,
  ImageIcon,
  KeyRound,
  LogOut,
  Palette,
  RotateCcw,
  Save,
  Server,
  ShieldCheck,
  UserRound,
} from 'lucide-react';
import type { UserProfile } from '@shared/social-types';
import { useApp } from '@/context/AppContext';
import { errorMessage } from '@/lib/api';
import { AVATAR_PRESETS, changePassword, fetchMe, logout, syncNow, updateProfile, useSocial, type ProfilePatch } from '@/lib/socialClient';
import { formatCount, formatRelative } from '@/lib/format';
import { cn } from '@/lib/cn';
import { Button, Switch, TextInput } from '@/components/ui';
import { Avatar, BANNER_SWATCHES, CopyChip, DEFAULT_BANNER, ProfileHero, StatTile } from './SocialBits';
import { ConnectCard } from './ConnectCard';
import { useMyStats } from './useStats';

const labelCls = 'text-[12px] font-semibold uppercase tracking-[0.08em] text-muted';

interface Draft {
  displayName: string;
  bio: string;
  avatarUrl: string;
  bannerColor: string;
  shareActivity: boolean;
  shareFavorites: boolean;
  shareStats: boolean;
  shareExtensions: boolean;
}

function draftOf(u: UserProfile): Draft {
  return {
    displayName: u.displayName,
    bio: u.bio ?? '',
    avatarUrl: u.avatarUrl ?? '',
    bannerColor: u.bannerColor || DEFAULT_BANNER,
    shareActivity: u.shareActivity,
    shareFavorites: u.shareFavorites ?? true,
    shareStats: u.shareStats ?? true,
    shareExtensions: u.shareExtensions ?? true,
  };
}

/** Settings → «Mi Perfil»: live hero preview + editor + privacy + password + stats + sync. */
export function ProfileStudio() {
  const { session } = useSocial();
  if (!session) return <ConnectCard variant="settings" />;
  return <Studio user={session.user} serverUrl={session.serverUrl} />;
}

function Studio({ user, serverUrl }: { user: UserProfile; serverUrl: string }) {
  const { toast, dataVersion, bumpData } = useApp();
  const { syncMeta } = useSocial();
  const [draft, setDraft] = useState<Draft>(() => draftOf(user));
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const stats = useMyStats(user.stats, dataVersion);

  useEffect(() => setDraft(draftOf(user)), [user]);
  // Refresh the cached profile once when the studio opens.
  useEffect(() => {
    void fetchMe().catch(() => undefined);
  }, []);

  const base = useMemo(() => draftOf(user), [user]);
  const dirtyKeys = (Object.keys(draft) as Array<keyof Draft>).filter((k) => draft[k] !== base[k]);
  const dirty = dirtyKeys.length > 0;
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setDraft((d) => ({ ...d, [k]: v }));

  const save = async () => {
    setSaving(true);
    try {
      const patch: ProfilePatch = {};
      for (const k of dirtyKeys) (patch as Record<string, unknown>)[k] = typeof draft[k] === 'string' ? (draft[k] as string).trim() : draft[k];
      if ('displayName' in patch && !patch.displayName) patch.displayName = user.username;
      await updateProfile(patch);
      toast('Perfil actualizado', 'success');
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setSaving(false);
    }
  };

  const sync = async () => {
    setSyncing(true);
    try {
      const r = await syncNow();
      const pulled = r.pulled.library + r.pulled.progress + r.pulled.repos;
      toast(
        pulled > 0
          ? `Sincronizado · ${r.pulled.library} obras, ${r.pulled.progress} progresos y ${r.pulled.repos} repos recibidos`
          : `Sincronizado · ${r.pushed.library} obras y ${r.pushed.progress} progresos enviados`,
        'success',
      );
      bumpData();
      void fetchMe().catch(() => undefined);
    } catch (e) {
      toast(`Error de sincronización: ${errorMessage(e)}`, 'error');
    } finally {
      setSyncing(false);
    }
  };

  const customAvatar = draft.avatarUrl.startsWith('preset:') ? '' : draft.avatarUrl;

  return (
    <div className="flex flex-col gap-5">
      {/* Live preview */}
      <ProfileHero
        size="lg"
        bannerColor={draft.bannerColor}
        avatarUrl={draft.avatarUrl}
        displayName={draft.displayName || user.username}
        username={user.username}
        role={user.role}
        bio={draft.bio.trim()}
        aside={<CopyChip label="Código de amigo" value={user.friendCode} />}
      >
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-faint">
          <span>Miembro desde {formatRelative(user.createdAt)}</span>
          <span className="flex items-center gap-1.5">
            <Server size={12} /> {serverUrl.replace(/^https?:\/\//, '')}
          </span>
          <span className="flex items-center gap-1.5">
            <Eye size={12} /> {[draft.shareActivity && 'actividad', draft.shareFavorites && 'favoritos', draft.shareStats && 'estadísticas', draft.shareExtensions && 'extensiones'].filter(Boolean).join(' · ') || 'perfil privado'}
          </span>
        </div>
      </ProfileHero>

      <div className="grid gap-5 2xl:grid-cols-[minmax(0,1fr)_360px]">
        <div className="flex min-w-0 flex-col gap-5">
          {/* Identity */}
          <Panel icon={UserRound} title="Identidad">
            <div className="grid gap-3 md:grid-cols-2">
              <label className="flex flex-col gap-1.5">
                <span className={labelCls}>Nombre visible</span>
                <TextInput value={draft.displayName} onChange={(e) => set('displayName', e.target.value)} maxLength={40} />
              </label>
              <label className="flex flex-col gap-1.5">
                <span className={labelCls}>Usuario</span>
                <TextInput mono value={`@${user.username}`} disabled readOnly />
              </label>
            </div>
            <label className="flex flex-col gap-1.5">
              <span className={cn(labelCls, 'flex items-center justify-between')}>
                Bio <span className="font-mono text-[10.5px] font-normal tracking-normal text-faint">{draft.bio.length}/280</span>
              </span>
              <textarea
                value={draft.bio}
                onChange={(e) => set('bio', e.target.value)}
                rows={3}
                maxLength={280}
                placeholder="Fan del seinen, del isekai bien hecho y de los cangrejos."
                className="k-scroll resize-none rounded-lg border border-line bg-panel px-3 py-2 text-sm text-bone placeholder:text-faint focus:border-crab/60 focus:outline-none"
              />
            </label>
          </Panel>

          {/* Banner + avatar */}
          <Panel icon={Palette} title="Banner y avatar">
            <div className="flex flex-col gap-2">
              <span className={labelCls}>Color de banner</span>
              <div className="flex flex-wrap gap-2">
                {BANNER_SWATCHES.map((s) => {
                  const on = draft.bannerColor.toLowerCase() === s.value;
                  return (
                    <button
                      key={s.value}
                      type="button"
                      title={s.label}
                      aria-label={s.label}
                      aria-pressed={on}
                      onClick={() => set('bannerColor', s.value)}
                      className={cn(
                        'relative flex size-10 items-center justify-center rounded-xl border transition-transform hover:scale-105',
                        on ? 'border-bone shadow-[0_0_0_3px_rgb(255_106_26/0.25)]' : 'border-white/10',
                      )}
                      style={{ background: s.value }}
                    >
                      {on && <Check size={16} strokeWidth={3} className={s.value === '#2c2520' || s.value === '#1f3a4b' ? 'text-bone' : 'text-[#1a0d05]'} />}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="flex flex-col gap-2">
              <span className={labelCls}>Avatar</span>
              <div className="flex flex-wrap items-center gap-2.5">
                {AVATAR_PRESETS.map((p) => {
                  const value = `preset:${p.id}`;
                  const on = draft.avatarUrl === value;
                  return (
                    <button
                      key={p.id}
                      type="button"
                      title={p.id === 'crab' ? 'Kaniyomi Ramen Crab' : `Cangrejo ${p.label}`}
                      onClick={() => set('avatarUrl', value)}
                      className={cn('flex flex-col items-center gap-1 rounded-xl p-1 transition-all', on ? 'bg-crab/10 ring-2 ring-crab' : 'opacity-75 hover:opacity-100')}
                    >
                      <Avatar url={value} name={p.label} size={44} />
                      <span className="text-[10px] text-faint">{p.label}</span>
                    </button>
                  );
                })}
              </div>
              <TextInput
                icon={ImageIcon}
                mono
                value={customAvatar}
                onChange={(e) => set('avatarUrl', e.target.value)}
                placeholder="…o pega la URL de una imagen (https://…)"
              />
            </div>
          </Panel>

          {/* Privacy */}
          <Panel icon={ShieldCheck} title="Controles de privacidad">
            <PrivacyRow label="Compartir actividad" hint="Tus amigos verán qué lees / ves y aparecerás en su feed." checked={draft.shareActivity} onChange={(v) => set('shareActivity', v)} />
            <PrivacyRow label="Mostrar mi lista de favoritos" hint="Tu categoría «Favoritos» será visible en tu perfil." checked={draft.shareFavorites} onChange={(v) => set('shareFavorites', v)} />
            <PrivacyRow label="Compartir estadísticas" hint="Capítulos, episodios y horas en rankings y comparativas." checked={draft.shareStats} onChange={(v) => set('shareStats', v)} />
            <PrivacyRow label="Compartir mis extensiones" hint="Tus extensiones compartidas aparecen en tu perfil público." checked={draft.shareExtensions} onChange={(v) => set('shareExtensions', v)} />
          </Panel>
        </div>

        <div className="flex flex-col gap-5">
          <Panel icon={BarChart3} title="Estadísticas personales">
            <div className="grid grid-cols-2 gap-2.5">
              <StatTile value={formatCount(stats.manga)} label="mangas en biblioteca" />
              <StatTile value={formatCount(stats.anime)} label="animes en biblioteca" />
              <StatTile value={formatCount(stats.chapters)} label="capítulos leídos" />
              <StatTile value={formatCount(stats.episodes)} label="episodios vistos" />
            </div>
            <StatTile value={`${stats.hours} h`} label="horas de anime" accent />
          </Panel>

          <section className="relative flex flex-col gap-3 overflow-hidden rounded-2xl border border-crab/25 bg-gradient-to-br from-crab/[0.08] to-transparent p-5">
            <div className="flex items-center gap-2">
              <CloudUpload size={17} className="text-crab" />
              <h3 className="font-display text-[15px] font-semibold text-bone">Sincronización</h3>
            </div>
            <p className="text-[12.5px] text-muted">Biblioteca, progreso y repos externos se fusionan con el servidor (gana el cambio más reciente).</p>
            <Button variant="primary" icon={CloudUpload} loading={syncing} onClick={sync}>
              Sincronizar ahora
            </Button>
            <span className="text-xs text-faint">
              {syncMeta.lastSyncAt ? `Última sincronización: ${formatRelative(syncMeta.lastSyncAt)}` : 'Aún no se ha sincronizado este equipo.'}
            </span>
            {syncMeta.lastError && <span className="text-xs text-danger">Último error: {syncMeta.lastError}</span>}
          </section>

          <PasswordPanel />

          <Button
            variant="ghost"
            icon={LogOut}
            className="self-start"
            onClick={() => {
              logout();
              toast('Sesión cerrada');
            }}
          >
            Cerrar sesión en este equipo
          </Button>
        </div>
      </div>

      {/* Save bar */}
      <div
        className={cn(
          'sticky bottom-4 z-[2] flex items-center gap-3 rounded-2xl border border-crab/35 bg-[#1c1613] px-4 py-3 shadow-float transition-all duration-200',
          dirty ? 'translate-y-0 opacity-100' : 'pointer-events-none translate-y-3 opacity-0',
        )}
      >
        <span className="size-2 rounded-full bg-crab" />
        <span className="flex-1 text-[13px] text-bone">
          Cambios sin guardar <span className="text-faint">· {dirtyKeys.length} campo{dirtyKeys.length === 1 ? '' : 's'}</span>
        </span>
        <Button variant="ghost" icon={RotateCcw} onClick={() => setDraft(base)}>
          Descartar
        </Button>
        <Button variant="primary" icon={Save} loading={saving} onClick={save}>
          Guardar perfil
        </Button>
      </div>
    </div>
  );
}

function Panel({ icon: Icon, title, children }: { icon: typeof UserRound; title: string; children: ReactNode }) {
  return (
    <section className="flex flex-col gap-4 rounded-2xl border border-line bg-panel p-5">
      <h3 className="flex items-center gap-2 font-display text-[15px] font-semibold text-bone">
        <Icon size={16} className="text-crab" /> {title}
      </h3>
      {children}
    </section>
  );
}

function PrivacyRow({ label, hint, checked, onChange }: { label: string; hint: string; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-center justify-between gap-4 rounded-xl border border-line bg-canvas/40 px-4 py-3">
      <div className="flex flex-col">
        <span className="text-[13.5px] font-medium text-bone">{label}</span>
        <span className="text-xs text-faint">{hint}</span>
      </div>
      <Switch checked={checked} onChange={onChange} label={label} />
    </div>
  );
}

function PasswordPanel() {
  const { toast } = useApp();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const mismatch = confirm.length > 0 && confirm !== next;
  const tooShort = next.length > 0 && next.length < 6;
  const valid = current.length > 0 && next.length >= 6 && next === confirm && next !== current;

  const submit = async () => {
    setBusy(true);
    try {
      await changePassword(current, next);
      toast('Contraseña actualizada', 'success');
      setCurrent('');
      setNext('');
      setConfirm('');
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Panel icon={KeyRound} title="Cambiar contraseña">
      <form
        className="flex flex-col gap-2.5"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) void submit();
        }}
      >
        <TextInput type="password" value={current} onChange={(e) => setCurrent(e.target.value)} placeholder="Contraseña actual" autoComplete="current-password" />
        <TextInput type="password" value={next} onChange={(e) => setNext(e.target.value)} placeholder="Nueva contraseña (mín. 6)" autoComplete="new-password" />
        <TextInput type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder="Repite la nueva contraseña" autoComplete="new-password" />
        {(mismatch || tooShort) && <span className="text-xs text-danger">{tooShort ? 'Mínimo 6 caracteres.' : 'Las contraseñas no coinciden.'}</span>}
        <Button type="submit" icon={KeyRound} loading={busy} disabled={!valid} className="self-start">
          Actualizar contraseña
        </Button>
      </form>
    </Panel>
  );
}
