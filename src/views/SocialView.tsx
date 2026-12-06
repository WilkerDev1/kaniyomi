import { useEffect, useMemo, useState } from 'react';
import {
  CloudUpload,
  KeyRound,
  LogIn,
  LogOut,
  Rss,
  Save,
  Server,
  ShieldCheck,
  UserPlus,
  UserRound,
  UsersRound,
  WifiOff,
} from 'lucide-react';
import type { UserProfile, UserStats } from '@shared/social-types';
import { useApp } from '@/context/AppContext';
import { errorMessage } from '@/lib/api';
import { useAsync } from '@/lib/hooks';
import {
  AVATAR_PRESETS,
  DEFAULT_SYNC_SERVER,
  checkServerHealth,
  collectLocalSyncData,
  fetchMe,
  isOfflineError,
  login,
  logout,
  register,
  setServerUrl,
  syncNow,
  updateProfile,
  useSocial,
} from '@/lib/socialClient';
import { formatCount, formatRelative } from '@/lib/format';
import { cn } from '@/lib/cn';
import { Button, CrabMark, PageHeader, Pill, Segmented, Switch, TextInput } from '@/components/ui';
import { Avatar, CopyChip, StatTile } from '@/components/social/SocialBits';
import { ActivityFeed, FriendsPanel } from '@/components/social/FriendsPanel';
import { GroupsPanel } from '@/components/social/GroupsPanel';

type SocialTab = 'profile' | 'friends' | 'activity' | 'groups';

export function SocialView({ active }: { active: boolean }) {
  const { session } = useSocial();
  const [tab, setTab] = useState<SocialTab>('profile');
  const [offline, setOffline] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  // Refresh the cached profile when entering the view.
  useEffect(() => {
    if (!active || !session) return;
    let alive = true;
    setChecking(true);
    fetchMe()
      .then(() => alive && setOffline(null))
      .catch((e) => alive && setOffline(isOfflineError(e) ? errorMessage(e) : null))
      .finally(() => alive && setChecking(false));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, session?.token]);

  return (
    <div className="k-scroll h-full overflow-y-auto">
      <div className="mx-auto flex max-w-[1240px] flex-col px-8 pt-8 pb-16">
        <PageHeader
          title="Comunidad"
          kanji="仲間"
          subtitle="Amigos, clubes de lectura y watch parties sobre tu servidor Kaniyomi Sync."
          actions={session ? <SessionChip user={session.user} serverUrl={session.serverUrl} /> : undefined}
        >
          {session && (
            <Segmented<SocialTab>
              value={tab}
              onChange={setTab}
              className="self-start"
              options={[
                { value: 'profile', label: 'Mi Perfil', icon: UserRound },
                { value: 'friends', label: 'Amigos', icon: UserPlus },
                { value: 'activity', label: 'Actividad', icon: Rss },
                { value: 'groups', label: 'Grupos / Clubes', icon: UsersRound },
              ]}
            />
          )}
        </PageHeader>

        {!session ? (
          <ConnectCard />
        ) : (
          <>
            {offline && (
              <div className="mb-5 flex items-center gap-3 rounded-xl border border-amber/30 bg-amber/[0.06] px-4 py-3 text-[13px] text-amber">
                <WifiOff size={16} className="shrink-0" />
                <span className="flex-1">
                  Sin conexión con {session.serverUrl}. Mostrando tu perfil en caché; la biblioteca local sigue funcionando.
                </span>
                <Button size="xs" variant="ghost" loading={checking} onClick={() => fetchMe().then(() => setOffline(null)).catch(() => undefined)}>
                  Reintentar
                </Button>
              </div>
            )}
            {tab === 'profile' && <ProfilePanel user={session.user} />}
            {tab === 'friends' && <FriendsPanel />}
            {tab === 'activity' && <ActivityFeed active={active && tab === 'activity'} />}
            {tab === 'groups' && <GroupsPanel active={active && tab === 'groups'} me={session.user} />}
          </>
        )}
      </div>
    </div>
  );
}

function SessionChip({ user, serverUrl }: { user: UserProfile; serverUrl: string }) {
  const { toast } = useApp();
  return (
    <div className="flex items-center gap-3 rounded-xl border border-line bg-panel py-1.5 pr-1.5 pl-2">
      <Avatar url={user.avatarUrl} name={user.displayName} size={32} />
      <div className="flex flex-col leading-tight">
        <span className="text-[13px] font-semibold text-bone">{user.displayName}</span>
        <span className="font-mono text-[10.5px] text-faint">
          @{user.username} · {serverUrl.replace(/^https?:\/\//, '')}
        </span>
      </div>
      <Button
        size="sm"
        variant="ghost"
        icon={LogOut}
        onClick={() => {
          logout();
          toast('Sesión cerrada');
        }}
      >
        Salir
      </Button>
    </div>
  );
}

/* ───────────────────────── connect (logged out) ───────────────────────── */

type HealthState = { state: 'idle' | 'checking' | 'ok' | 'down'; detail?: string };

function ConnectCard() {
  const { toast } = useApp();
  const { serverUrl } = useSocial();
  const [mode, setMode] = useState<'login' | 'register'>('login');
  const [url, setUrl] = useState(serverUrl);
  const [health, setHealth] = useState<HealthState>({ state: 'idle' });
  const [username, setUsername] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [password, setPassword] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const probe = async (target = url) => {
    setHealth({ state: 'checking' });
    const res = await checkServerHealth(target);
    setHealth(res.ok ? { state: 'ok', detail: res.version ? `v${res.version}` : undefined } : { state: 'down', detail: res.error });
  };

  // Debounced auto health check when the URL changes.
  useEffect(() => {
    const t = window.setTimeout(() => void probe(url), 600);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url]);

  const canSubmit =
    username.trim().length >= 2 && password.length >= (mode === 'register' ? 6 : 1) && (mode === 'login' || inviteCode.trim().length > 0);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      setServerUrl(url);
      const s =
        mode === 'login'
          ? await login(username, password, url)
          : await register({ username, displayName, password, inviteCode }, url);
      toast(`¡Bienvenido, ${s.user.displayName}!`, 'success');
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
      <section className="relative overflow-hidden rounded-2xl border border-line bg-panel">
        <div className="k-seigaiha pointer-events-none absolute inset-x-0 top-0 h-40 opacity-70 [mask-image:linear-gradient(to_bottom,black,transparent)]" />
        <div className="relative flex items-center gap-4 border-b border-line px-6 py-5">
          <div className="relative flex size-12 items-center justify-center rounded-xl border border-crab/25 bg-gradient-to-br from-[#2a1a10] to-[#160f0b]">
            <div className="absolute inset-0 rounded-xl bg-crab/15 blur-md" />
            <CrabMark className="relative size-8" />
          </div>
          <div className="flex flex-col">
            <h2 className="font-display text-[19px] font-semibold text-bone">Conectar con Kaniyomi Sync</h2>
            <span className="font-mono text-[12px] text-faint">{url || DEFAULT_SYNC_SERVER}</span>
          </div>
        </div>

        <form
          className="relative flex flex-col gap-4 px-6 py-5"
          onSubmit={(e) => {
            e.preventDefault();
            if (canSubmit) void submit();
          }}
        >
          <label className="flex flex-col gap-1.5">
            <span className="text-[12px] font-semibold uppercase tracking-[0.08em] text-muted">Servidor</span>
            <div className="flex gap-2">
              <TextInput icon={Server} mono value={url} onChange={(e) => setUrl(e.target.value)} placeholder={DEFAULT_SYNC_SERVER} className="flex-1" />
              <Button type="button" onClick={() => probe()} loading={health.state === 'checking'}>
                Probar
              </Button>
            </div>
            <HealthLine health={health} />
          </label>

          <Segmented<'login' | 'register'>
            value={mode}
            onChange={(m) => {
              setMode(m);
              setError(null);
            }}
            className="self-start"
            options={[
              { value: 'login', label: 'Iniciar sesión', icon: LogIn },
              { value: 'register', label: 'Registrarse con invitación', icon: KeyRound },
            ]}
          />

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex flex-col gap-1.5">
              <span className="text-[12px] font-semibold uppercase tracking-[0.08em] text-muted">Usuario</span>
              <TextInput value={username} onChange={(e) => setUsername(e.target.value)} placeholder="@cangrejo" autoComplete="username" />
            </label>
            {mode === 'register' && (
              <label className="flex flex-col gap-1.5">
                <span className="text-[12px] font-semibold uppercase tracking-[0.08em] text-muted">Nombre visible</span>
                <TextInput value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="Kani-chan" />
              </label>
            )}
            <label className="flex flex-col gap-1.5">
              <span className="text-[12px] font-semibold uppercase tracking-[0.08em] text-muted">Contraseña</span>
              <TextInput
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
                placeholder={mode === 'register' ? 'mínimo 6 caracteres' : '••••••••'}
              />
            </label>
            {mode === 'register' && (
              <label className="flex flex-col gap-1.5">
                <span className="text-[12px] font-semibold uppercase tracking-[0.08em] text-muted">Código de invitación</span>
                <TextInput icon={KeyRound} mono value={inviteCode} onChange={(e) => setInviteCode(e.target.value)} placeholder="Pídeselo al admin de naski" />
              </label>
            )}
          </div>

          {error && <p className="rounded-lg border border-danger/25 bg-danger/[0.06] px-3 py-2.5 text-[13px] text-danger">{error}</p>}

          <div className="flex items-center gap-3">
            <Button type="submit" variant="primary" size="lg" icon={mode === 'login' ? LogIn : UserPlus} loading={busy} disabled={!canSubmit}>
              {mode === 'login' ? 'Entrar' : 'Crear cuenta'}
            </Button>
            <span className="text-xs text-faint">La sesión se guarda solo en este equipo.</span>
          </div>
        </form>
      </section>

      <aside className="flex flex-col gap-3 rounded-2xl border border-line bg-panel/60 p-5 text-[13px] leading-relaxed text-muted">
        <span className="flex items-center gap-2 font-display text-[15px] font-semibold text-bone">
          <ShieldCheck size={16} className="text-jade" /> Modo local activo
        </span>
        <p>
          Tu biblioteca, historial y extensiones siguen funcionando sin cuenta. Comunidad necesita el servidor{' '}
          <span className="font-mono text-glow">kaniyomi-sync</span> (por defecto en <span className="font-mono">naski:8787</span>).
        </p>
        <ul className="flex flex-col gap-1.5 pl-1">
          <li>· Sincroniza biblioteca y progreso entre equipos.</li>
          <li>· Añade amigos por @usuario o código de amigo.</li>
          <li>· Clubes con recomendaciones, chat y watch party.</li>
        </ul>
        <p className="text-xs text-faint">¿Sin invitación? El administrador del servidor puede generarla.</p>
      </aside>
    </div>
  );
}

function HealthLine({ health }: { health: HealthState }) {
  if (health.state === 'idle') return null;
  const tone = health.state === 'ok' ? 'text-jade' : health.state === 'down' ? 'text-danger' : 'text-faint';
  const dot = health.state === 'ok' ? 'bg-jade' : health.state === 'down' ? 'bg-danger' : 'bg-faint animate-pulse';
  return (
    <span className={cn('flex items-start gap-2 text-xs', tone)}>
      <span className={cn('mt-1 size-1.5 shrink-0 rounded-full', dot)} />
      {health.state === 'checking'
        ? 'Comprobando servidor…'
        : health.state === 'ok'
          ? `Servidor en línea ${health.detail ?? ''}`
          : health.detail ?? 'Servidor inaccesible'}
    </span>
  );
}

/* ───────────────────────── profile ───────────────────────── */

function useLocalStats(dep: unknown) {
  return useAsync(async (): Promise<UserStats> => {
    const { library, progress } = await collectLocalSyncData();
    const anime = progress.filter((p) => p.type === 'anime');
    const seconds = anime.reduce((acc, p) => acc + (p.completed ? p.total : p.position), 0);
    return {
      mangaInLibrary: library.filter((l) => l.type === 'manga').length,
      animeInLibrary: library.filter((l) => l.type === 'anime').length,
      chaptersCompleted: progress.filter((p) => p.type === 'manga' && p.completed).length,
      episodesCompleted: anime.filter((p) => p.completed).length,
      animeMinutesWatched: Math.round(seconds / 60),
      favoritesCount: 0,
    };
  }, [dep]);
}

function ProfilePanel({ user }: { user: UserProfile }) {
  const { toast, dataVersion, bumpData } = useApp();
  const { syncMeta } = useSocial();
  const [displayName, setDisplayName] = useState(user.displayName);
  const [bio, setBio] = useState(user.bio ?? '');
  const [avatarUrl, setAvatarUrl] = useState(user.avatarUrl ?? '');
  const [shareActivity, setShareActivity] = useState(user.shareActivity);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const local = useLocalStats(dataVersion);

  useEffect(() => {
    setDisplayName(user.displayName);
    setBio(user.bio ?? '');
    setAvatarUrl(user.avatarUrl ?? '');
    setShareActivity(user.shareActivity);
  }, [user]);

  const dirty =
    displayName !== user.displayName || bio !== (user.bio ?? '') || avatarUrl !== (user.avatarUrl ?? '') || shareActivity !== user.shareActivity;

  const stats = useMemo(() => {
    const s = user.stats;
    const l = local.data;
    const pick = (k: keyof UserStats) => Math.max(s?.[k] ?? 0, l?.[k] ?? 0);
    return {
      manga: pick('mangaInLibrary'),
      anime: pick('animeInLibrary'),
      chapters: pick('chaptersCompleted'),
      episodes: pick('episodesCompleted'),
      hours: Math.round((pick('animeMinutesWatched') / 60) * 10) / 10,
    };
  }, [user.stats, local.data]);

  const save = async () => {
    setSaving(true);
    try {
      await updateProfile({ displayName: displayName.trim() || user.username, bio: bio.trim(), avatarUrl: avatarUrl.trim(), shareActivity });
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

  return (
    <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_380px]">
      <section className="flex flex-col gap-5 rounded-2xl border border-line bg-panel p-6">
        <div className="flex flex-wrap items-center gap-5">
          <Avatar url={avatarUrl} name={displayName || user.username} size={84} ring />
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <span className="font-display text-[24px] font-semibold text-bone">{displayName || user.username}</span>
            <span className="font-mono text-[12px] text-faint">
              @{user.username} · miembro desde {formatRelative(user.createdAt)}
              {user.role === 'admin' && <Pill tone="amber" className="ml-2">admin</Pill>}
            </span>
            <CopyChip label="Código de amigo" value={user.friendCode} className="self-start" />
          </div>
        </div>

        <div className="flex flex-col gap-2">
          <span className="text-[12px] font-semibold uppercase tracking-[0.08em] text-muted">Avatar</span>
          <div className="flex flex-wrap items-center gap-2">
            {AVATAR_PRESETS.map((p) => {
              const value = `preset:${p.id}`;
              return (
                <button
                  key={p.id}
                  type="button"
                  title={`Cangrejo ${p.label}`}
                  onClick={() => setAvatarUrl(value)}
                  className={cn('rounded-full p-0.5 transition-all', avatarUrl === value ? 'ring-2 ring-crab' : 'opacity-70 hover:opacity-100')}
                >
                  <Avatar url={value} name={p.label} size={38} />
                </button>
              );
            })}
            <TextInput
              mono
              value={avatarUrl.startsWith('preset:') ? '' : avatarUrl}
              onChange={(e) => setAvatarUrl(e.target.value)}
              placeholder="…o pega una URL de imagen"
              className="min-w-[220px] flex-1"
            />
          </div>
        </div>

        <label className="flex flex-col gap-1.5">
          <span className="text-[12px] font-semibold uppercase tracking-[0.08em] text-muted">Nombre visible</span>
          <TextInput value={displayName} onChange={(e) => setDisplayName(e.target.value)} maxLength={40} />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-[12px] font-semibold uppercase tracking-[0.08em] text-muted">Bio</span>
          <textarea
            value={bio}
            onChange={(e) => setBio(e.target.value)}
            rows={3}
            maxLength={280}
            placeholder="Fan del seinen, del isekai bien hecho y de los cangrejos."
            className="k-scroll resize-none rounded-lg border border-line bg-panel px-3 py-2 text-sm text-bone placeholder:text-faint focus:border-crab/60 focus:outline-none"
          />
        </label>
        <div className="flex items-center justify-between gap-4 rounded-xl border border-line bg-canvas/40 px-4 py-3">
          <div className="flex flex-col">
            <span className="text-[13.5px] font-medium text-bone">Compartir mi actividad</span>
            <span className="text-xs text-faint">Tus amigos verán qué estás leyendo / viendo y aparecerás en su feed.</span>
          </div>
          <Switch checked={shareActivity} onChange={setShareActivity} label="Compartir actividad" />
        </div>
        <div className="flex justify-end gap-2">
          <Button
            variant="ghost"
            disabled={!dirty}
            onClick={() => {
              setDisplayName(user.displayName);
              setBio(user.bio ?? '');
              setAvatarUrl(user.avatarUrl ?? '');
              setShareActivity(user.shareActivity);
            }}
          >
            Descartar
          </Button>
          <Button variant="primary" icon={Save} loading={saving} disabled={!dirty} onClick={save}>
            Guardar perfil
          </Button>
        </div>
      </section>

      <div className="flex flex-col gap-5">
        <section className="flex flex-col gap-3 rounded-2xl border border-line bg-panel p-5">
          <h3 className="font-display text-[15px] font-semibold text-bone">Estadísticas</h3>
          <div className="grid grid-cols-2 gap-2.5">
            <StatTile value={formatCount(stats.manga)} label="mangas en biblioteca" />
            <StatTile value={formatCount(stats.anime)} label="animes en biblioteca" />
            <StatTile value={formatCount(stats.chapters)} label="capítulos leídos" />
            <StatTile value={formatCount(stats.episodes)} label="episodios vistos" />
          </div>
          <StatTile value={`${stats.hours} h`} label="horas de anime" accent />
        </section>

        <section className="relative flex flex-col gap-3 overflow-hidden rounded-2xl border border-crab/25 bg-gradient-to-br from-crab/[0.08] to-transparent p-5">
          <div className="flex items-center gap-2">
            <CloudUpload size={17} className="text-crab" />
            <h3 className="font-display text-[15px] font-semibold text-bone">Sincronización</h3>
          </div>
          <p className="text-[12.5px] text-muted">Biblioteca, progreso y repos externos se fusionan con el servidor (gana el cambio más reciente).</p>
          <Button variant="primary" icon={CloudUpload} loading={syncing} onClick={sync}>
            Sincronizar ahora con naski
          </Button>
          <span className="text-xs text-faint">
            {syncMeta.lastSyncAt ? `Última sincronización: ${formatRelative(syncMeta.lastSyncAt)}` : 'Aún no se ha sincronizado este equipo.'}
          </span>
          {syncMeta.lastError && <span className="text-xs text-danger">Último error: {syncMeta.lastError}</span>}
        </section>
      </div>
    </div>
  );
}
