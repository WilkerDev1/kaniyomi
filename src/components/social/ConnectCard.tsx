import { useEffect, useState } from 'react';
import { ExternalLink, KeyRound, LogIn, Server, ShieldCheck, UserPlus } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import {
  DEFAULT_SYNC_SERVER_URL,
  LAN_SYNC_SERVER_URL,
  checkServerHealth,
  login,
  normalizeServerUrl,
  register,
  setServerUrl,
  useSocial,
} from '@/lib/socialClient';
import { cn } from '@/lib/cn';
import { Button, CrabMark, Segmented, TextInput } from '@/components/ui';

type HealthState = { state: 'idle' | 'checking' | 'ok' | 'down'; detail?: string };

const labelCls = 'text-[12px] font-semibold uppercase tracking-[0.08em] text-muted';

/** Login / register card for Kaniyomi Sync (production by default, LAN optional). */
export function ConnectCard({ variant = 'page' }: { variant?: 'page' | 'settings' }) {
  const { toast, isMobile } = useApp();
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
    const res = await checkServerHealth(normalizeServerUrl(target));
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
    const target = normalizeServerUrl(url);
    try {
      setServerUrl(target);
      const s =
        mode === 'login' ? await login(username, password, target) : await register({ username, displayName, password, inviteCode }, target);
      toast(`¡Bienvenido, ${s.user.displayName}!`, 'success');
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };

  const host = normalizeServerUrl(url).replace(/^https?:\/\//, '');

  const form = (
    <form
      className={cn('relative flex flex-col gap-4', isMobile ? 'px-4 py-4' : 'px-6 py-5')}
      onSubmit={(e) => {
        e.preventDefault();
        if (canSubmit) void submit();
      }}
    >
      <label className="flex flex-col gap-1.5">
        <span className={labelCls}>Servidor</span>
        <div className="flex gap-2">
          <TextInput icon={Server} mono value={url} onChange={(e) => setUrl(e.target.value)} placeholder={DEFAULT_SYNC_SERVER_URL} className="min-w-0 flex-1" />
          <Button type="button" onClick={() => probe()} loading={health.state === 'checking'}>
            Probar
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <HealthLine health={health} />
          <span className="flex-1" />
          {[DEFAULT_SYNC_SERVER_URL, LAN_SYNC_SERVER_URL].map((u) => (
            <button
              key={u}
              type="button"
              onClick={() => setUrl(u)}
              className={cn(
                'rounded-md border px-2 py-0.5 font-mono text-[10.5px] transition-colors',
                normalizeServerUrl(url) === u ? 'border-crab/45 bg-crab/10 text-glow' : 'border-line text-faint hover:text-bone',
              )}
            >
              {u === DEFAULT_SYNC_SERVER_URL ? 'Producción' : 'LAN / Tailscale'} · {u.replace(/^https?:\/\//, '')}
            </button>
          ))}
        </div>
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
          { value: 'register', label: isMobile ? 'Con invitación' : 'Registrarse con invitación', icon: KeyRound },
        ]}
      />

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1.5">
          <span className={labelCls}>Usuario</span>
          <TextInput value={username} onChange={(e) => setUsername(e.target.value)} placeholder="@cangrejo" autoComplete="username" />
        </label>
        {mode === 'register' && (
          <label className="flex flex-col gap-1.5">
            <span className={labelCls}>Nombre visible</span>
            <TextInput value={displayName} onChange={(e) => setDisplayName(e.target.value)} placeholder="Kani-chan" />
          </label>
        )}
        <label className="flex flex-col gap-1.5">
          <span className={labelCls}>Contraseña</span>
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
            <span className={labelCls}>Código de invitación</span>
            <TextInput icon={KeyRound} mono value={inviteCode} onChange={(e) => setInviteCode(e.target.value)} placeholder="Pídeselo al admin del servidor" />
          </label>
        )}
      </div>

      {error && <p className="rounded-lg border border-danger/25 bg-danger/[0.06] px-3 py-2.5 text-[13px] text-danger">{error}</p>}

      <div className="flex flex-wrap items-center gap-3">
        <Button type="submit" variant="primary" size="lg" icon={mode === 'login' ? LogIn : UserPlus} loading={busy} disabled={!canSubmit}>
          {mode === 'login' ? 'Entrar' : 'Crear cuenta'}
        </Button>
        <span className="text-xs text-faint">La sesión se guarda solo en este equipo.</span>
      </div>
    </form>
  );

  const header = (
    <div className={cn('relative flex items-center border-b border-line', isMobile ? 'gap-3 px-4 py-4' : 'gap-4 px-6 py-5')}>
      <div className="relative flex size-12 shrink-0 items-center justify-center rounded-xl border border-crab/25 bg-gradient-to-br from-[#2a1a10] to-[#160f0b]">
        <CrabMark className="relative size-8" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col">
        <h2 className={cn('font-display font-semibold text-bone', isMobile ? 'text-[17px] leading-tight' : 'text-[19px]')}>Conectar con Kaniyomi Sync</h2>
        <span className="truncate font-mono text-[12px] text-faint">{host}</span>
      </div>
      {!isMobile && (
        <Button
          size="sm"
          variant="ghost"
          icon={ExternalLink}
          onClick={() => api().openExternalUrl(DEFAULT_SYNC_SERVER_URL).catch(() => window.open(DEFAULT_SYNC_SERVER_URL, '_blank', 'noopener'))}
        >
          kaniyomi.ishiroart.com
        </Button>
      )}
    </div>
  );

  if (variant === 'settings') {
    return (
      <section className="relative overflow-hidden rounded-2xl border border-line bg-panel">
        <div className="k-seigaiha pointer-events-none absolute inset-x-0 top-0 h-32 opacity-70 [mask-image:linear-gradient(to_bottom,black,transparent)]" />
        {header}
        {form}
      </section>
    );
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_360px]">
      <section className="relative overflow-hidden rounded-2xl border border-line bg-panel">
        <div className="k-seigaiha pointer-events-none absolute inset-x-0 top-0 h-40 opacity-70 [mask-image:linear-gradient(to_bottom,black,transparent)]" />
        {header}
        {form}
      </section>

      <aside className="flex flex-col gap-3 rounded-2xl border border-line bg-panel/60 p-5 text-[13px] leading-relaxed text-muted">
        <span className="flex items-center gap-2 font-display text-[15px] font-semibold text-bone">
          <ShieldCheck size={16} className="text-jade" /> Modo local activo
        </span>
        <p>
          Tu biblioteca, historial y extensiones siguen funcionando sin cuenta. Comunidad usa el servidor{' '}
          <span className="font-mono text-glow">kaniyomi.ishiroart.com</span> (o tu propio{' '}
          <span className="font-mono">naski:8787</span> en LAN / Tailscale).
        </p>
        <ul className="flex flex-col gap-1.5 pl-1">
          <li>· Sincroniza biblioteca y progreso entre equipos.</li>
          <li>· Perfiles con favoritos y estadísticas comparadas.</li>
          <li>· Comparte mangas, animes y extensiones en 1 clic.</li>
          <li>· Clubes con ranking, recomendaciones y watch party.</li>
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
    <span className={cn('flex min-w-0 items-start gap-2 text-xs', tone)}>
      <span className={cn('mt-1 size-1.5 shrink-0 rounded-full', dot)} />
      <span className="line-clamp-2">
        {health.state === 'checking'
          ? 'Comprobando servidor…'
          : health.state === 'ok'
            ? `Servidor en línea ${health.detail ?? ''}`
            : (health.detail ?? 'Servidor inaccesible')}
      </span>
    </span>
  );
}
