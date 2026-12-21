import { useEffect, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { useApp } from '@/context/AppContext';
import {
  DEFAULT_SYNC_SERVER_URL,
  LAN_SYNC_SERVER_URL,
  PLAIN_HTTP_HINT,
  plainHttpBlocked,
  SocialApiError,
  checkServerHealth,
  login,
  normalizeServerUrl,
  register,
  setServerUrl,
  useSocial,
} from '@/lib/socialClient';
import { cn } from '@/lib/cn';
import { M3SegmentedButton, m3Ripple } from '@/components/m3';
import { CrabMark } from '@/components/ui';
import { ChoiceChip, CookieShape, OutlinedField, WideButton } from './SocialBits';
import { friendlyError } from './useCommunity';

type Mode = 'login' | 'register';
type FieldErrors = Partial<Record<'username' | 'password' | 'inviteCode' | 'form', string>>;

/** Sign in or create an account. `settings` drops the emblem: the screen already has its own title. */
export function ConnectCard({ variant = 'page' }: { variant?: 'page' | 'settings' }) {
  const { toast } = useApp();
  const { serverUrl } = useSocial();
  const [mode, setMode] = useState<Mode>('login');
  const [url, setUrl] = useState(serverUrl);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [inviteCode, setInviteCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});

  const edit = (key: keyof FieldErrors, set: (v: string) => void) => (v: string) => {
    set(v);
    setErrors((e) => ({ ...e, [key]: undefined, form: undefined }));
  };

  const validate = (): FieldErrors => ({
    ...(username.trim().replace(/^@/, '').length < 2 && { username: 'Escribe tu usuario' }),
    ...(!password && { password: 'Escribe tu contraseña' }),
    ...(mode === 'register' && password.length < 6 && { password: 'Usa al menos 6 caracteres' }),
    ...(mode === 'register' && !inviteCode.trim() && { inviteCode: 'Pídeselo a quien te invitó' }),
  });

  const submit = async () => {
    const found = validate();
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    setBusy(true);
    const target = normalizeServerUrl(url);
    try {
      setServerUrl(target);
      const s =
        mode === 'login'
          ? await login(username, password, target)
          : await register({ username, displayName: '', password, inviteCode }, target);
      toast(`Hola, ${s.user.displayName}`, 'success');
    } catch (e) {
      setErrors({
        form:
          e instanceof SocialApiError && e.offline && target !== DEFAULT_SYNC_SERVER_URL
            ? `${target} no responde. Revisa la dirección en Servidor avanzado.`
            : friendlyError(e, {
                401: 'El usuario o la contraseña no coinciden.',
                403: 'Ese código de invitación no es válido.',
                409: 'Ese usuario ya está cogido. Prueba con otro.',
              }),
      });
      setBusy(false);
    }
  };

  return (
    <div className={cn('mx-auto flex w-full max-w-[400px] flex-col', variant === 'page' ? 'px-6 py-4' : 'py-2')}>
      <header className="flex flex-col items-center pb-6 text-center">
        {variant === 'page' && (
          <span className="m3-pop relative mb-4 flex size-28 items-center justify-center">
            <CookieShape className="absolute inset-0 size-full text-md-tertiary-container" />
            <CrabMark className="relative size-18" />
          </span>
        )}
        <h2 className="text-headline-small text-balance text-md-on-surface">Lee y mira con tus amigos</h2>
        <p className="pt-2 text-body-medium text-balance text-md-on-surface-variant">
          Comparte recomendaciones, compara lecturas y ten tu biblioteca en todos tus dispositivos.
        </p>
      </header>

      <M3SegmentedButton<Mode>
        ariaLabel="Tipo de acceso"
        value={mode}
        onSelect={(m) => {
          setMode(m);
          setErrors({});
        }}
        segments={[
          { value: 'login', label: 'Iniciar sesión' },
          { value: 'register', label: 'Crear cuenta' },
        ]}
      />

      <form
        noValidate
        className="flex flex-col gap-4 pt-6"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy) void submit();
        }}
      >
        <OutlinedField
          label="Usuario"
          value={username}
          onChange={edit('username', setUsername)}
          error={errors.username}
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          enterKeyHint="next"
        />
        <OutlinedField
          label="Contraseña"
          type="password"
          value={password}
          onChange={edit('password', setPassword)}
          error={errors.password}
          support={mode === 'register' ? 'Mínimo 6 caracteres' : undefined}
          autoComplete={mode === 'login' ? 'current-password' : 'new-password'}
          enterKeyHint={mode === 'login' ? 'go' : 'next'}
        />
        {mode === 'register' && (
          <OutlinedField
            label="Código de invitación"
            value={inviteCode}
            onChange={edit('inviteCode', setInviteCode)}
            error={errors.inviteCode}
            support="Te lo da el amigo que te invitó"
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            enterKeyHint="go"
          />
        )}

        {errors.form && (
          <p role="alert" className="rounded-2xl bg-md-error-container px-4 py-3 text-body-medium text-md-on-error-container">
            {errors.form}
          </p>
        )}

        <WideButton type="submit" loading={busy} className="mt-2">
          {mode === 'login' ? 'Entrar' : 'Registrarme'}
        </WideButton>
      </form>

      <ServerDisclosure url={url} onChange={setUrl} />
    </div>
  );
}

const SERVERS = [
  { url: DEFAULT_SYNC_SERVER_URL, label: 'Oficial' },
  { url: LAN_SYNC_SERVER_URL, label: 'Red local' },
];

/** Closed for almost everyone: the official server is already set. */
function ServerDisclosure({ url, onChange }: { url: string; onChange: (url: string) => void }) {
  const [open, setOpen] = useState(false);
  const [health, setHealth] = useState<'checking' | 'ok' | 'down'>('checking');
  const server = normalizeServerUrl(url);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    setHealth('checking');
    const t = window.setTimeout(async () => {
      const res = await checkServerHealth(server);
      if (!alive) return;
      setHealth(res.ok ? 'ok' : 'down');
      // It answers: kept from now on, not only after signing in. Leaving the screen must not go back to the official one.
      if (res.ok) setServerUrl(server);
    }, 500);
    return () => {
      alive = false;
      window.clearTimeout(t);
    };
  }, [open, server]);

  return (
    <div className="flex flex-col pt-4">
      <button
        type="button"
        aria-expanded={open}
        onPointerDown={m3Ripple}
        onClick={() => setOpen((o) => !o)}
        className="m3-state-layer flex h-12 items-center gap-1 self-center rounded-full pr-3 pl-4 text-label-large text-md-on-surface-variant"
      >
        Servidor avanzado
        <ChevronDown size={18} aria-hidden="true" className={cn('transition-transform duration-200', open && 'rotate-180')} />
      </button>
      {!open && server !== DEFAULT_SYNC_SERVER_URL && (
        <p className="px-4 text-center text-body-small break-all text-md-on-surface-variant">Entrarás en {server.replace(/^https?:\/\//, '')}</p>
      )}
      {open && (
        <div className="flex animate-fade-up flex-col gap-3 pt-3">
          <OutlinedField
            label="Dirección del servidor"
            value={url}
            onChange={onChange}
            inputMode="url"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            placeholder={DEFAULT_SYNC_SERVER_URL}
            error={health !== 'down' ? undefined : plainHttpBlocked(server) ? PLAIN_HTTP_HINT : 'Este servidor no responde'}
            support={health === 'ok' ? 'Servidor en línea' : 'Comprobando…'}
          />
          <div className="flex gap-2">
            {SERVERS.map((s) => (
              <ChoiceChip key={s.url} selected={server === s.url} onClick={() => onChange(s.url)}>
                {s.label}
              </ChoiceChip>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
