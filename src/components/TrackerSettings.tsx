/** Ajustes → Seguimiento: the accounts of AniList and MyAnimeList, in the words of whoever connects them. */
import { useEffect, useId, useRef, useState, type InputHTMLAttributes, type ReactNode } from 'react';
import { ChevronDown, ChevronRight, Copy, ExternalLink } from 'lucide-react';
import type { TrackerProviderId, TrackerUser } from '../../packages/trackers';
import { useApp } from '@/context/AppContext';
import { api } from '@/lib/api';
import { cn } from '@/lib/cn';
import { formatCount } from '@/lib/format';
import { loginsMustWait } from '@/lib/syncOwner';
import {
  ANILIST_PIN_REDIRECT,
  PROVIDER_LABEL,
  anilistTokenUrl,
  connectAniList,
  disconnectTracker,
  finishMalAuth,
  refreshViewer,
  startMalAuth,
  trackerErrorMessage,
  updateTrackerConfig,
  useTrackers,
} from '@/lib/trackerStore';
import { ConfirmDialog, Dialog, Row, SwitchRow, TextButton, TextDialog, fieldCls } from '@/views/settings/kit';
import { Avatar } from './social/SocialBits';

const openUrl = (url: string) => void api().openExternalUrl(url).catch(() => window.open(url, '_blank', 'noopener'));

export const AUTO_SYNC = { title: 'Actualizar el progreso automáticamente', subtitle: 'Al terminar un capítulo o episodio' };
export const ADVANCED = { title: 'Opciones avanzadas', subtitle: 'Casi nadie las necesita' };

export function AutoSyncRow() {
  const { autoSync } = useTrackers();
  return <SwitchRow {...AUTO_SYNC} checked={autoSync} onChange={(v) => updateTrackerConfig({ autoSync: v })} />;
}

/** One service: whether it is connected, and its dialog. */
export function ServiceRow({ provider }: { provider: TrackerProviderId }) {
  const t = useTrackers();
  const [open, setOpen] = useState(false);
  const viewer = t.credentials[provider] ? t.viewers[provider] : undefined;
  const pending = provider === 'mal' && Boolean(t.malPkceVerifier);
  return (
    <>
      <Row
        title={PROVIDER_LABEL[provider]}
        subtitle={viewer ? `Conectado como ${viewer.name}` : pending ? 'Falta terminar de conectar' : 'Sin conectar'}
        onClick={() => setOpen(true)}
        trailing={<ChevronRight size={20} aria-hidden className="shrink-0 text-[var(--md-on-surface-variant)]" />}
      />
      {open &&
        (viewer ? <AccountDialog provider={provider} viewer={viewer} onClose={() => setOpen(false)} /> : <ConnectDialog provider={provider} onClose={() => setOpen(false)} />)}
    </>
  );
}

/* ───────────── connected ───────────── */

/** «120 animes · 340 capítulos · nota media 7,8». */
function describeStats({ stats: { anime, manga } }: TrackerUser): string {
  const count = (n: number | undefined, one: string, many: string) => (n ? `${formatCount(n)} ${n === 1 ? one : many}` : '');
  const mean = anime?.meanScore || manga?.meanScore;
  return [
    count(anime?.count, 'anime', 'animes'),
    count(anime?.episodesWatched, 'episodio', 'episodios'),
    anime?.minutesWatched ? count(Math.round(anime.minutesWatched / 60), 'hora vista', 'horas vistas') : '',
    count(manga?.count, 'manga', 'mangas'),
    count(manga?.chaptersRead, 'capítulo', 'capítulos'),
    mean ? `nota media ${mean.toLocaleString('es', { maximumFractionDigits: 1 })}` : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

function AccountDialog({ provider, viewer, onClose }: { provider: TrackerProviderId; viewer: TrackerUser; onClose: () => void }) {
  const { toast } = useApp();
  const name = PROVIDER_LABEL[provider];
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);
  const stats = describeStats(viewer);
  const refresh = async () => {
    setBusy(true);
    setMessage(null);
    // Said here: the dialog covers the toasts.
    await refreshViewer(provider).then(
      () => setMessage({ text: 'Datos actualizados', error: false }),
      (e) => setMessage({ text: trackerErrorMessage(e, provider), error: true }),
    );
    setBusy(false);
  };
  if (asking)
    return (
      <ConfirmDialog
        title={`¿Desconectar ${name}?`}
        confirm="Desconectar"
        danger
        onClose={() => setAsking(false)}
        onConfirm={() => {
          onClose();
          disconnectTracker(provider);
          toast(`${name} desconectado`);
        }}
      >
        Tu progreso deja de enviarse. Las obras vinculadas se conservan por si vuelves a conectarlo.
      </ConfirmDialog>
    );
  return (
    <Dialog
      title={name}
      onClose={onClose}
      actions={
        <>
          <TextButton danger className="mr-auto" onClick={() => setAsking(true)}>
            Desconectar
          </TextButton>
          <TextButton onClick={onClose}>Cerrar</TextButton>
        </>
      }
    >
      <div className="flex items-center gap-4">
        <Avatar url={viewer.avatarUrl} name={viewer.name} size={48} />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="text-[16px] leading-6 break-words text-[var(--md-on-surface)]">{viewer.name}</span>
          {stats && <span className="text-[13px] leading-[18px]">{stats}</span>}
        </div>
      </div>
      <div className="-mx-4 flex flex-wrap gap-y-2 pt-3">
        <TextButton onClick={() => openUrl(viewer.siteUrl)}>
          <ExternalLink size={18} aria-hidden /> Ver perfil
        </TextButton>
        <TextButton busy={busy} onClick={() => void refresh()}>
          Actualizar datos
        </TextButton>
      </div>
      <p role="status" className={cn('min-h-5 text-[13px]', message?.error && 'text-[var(--md-error)]')}>
        {message?.text}
      </p>
    </Dialog>
  );
}

/* ───────────── connecting ───────────── */

function Step({ n, title, children }: { n: number; title: string; children?: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span aria-hidden className="mt-0.5 flex size-[1.85em] shrink-0 items-center justify-center self-start rounded-full bg-[var(--md-secondary-container)] text-[13px] font-medium text-[var(--md-on-secondary-container)]">
        {n}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-1.5">
        <h3 className="font-[inherit] text-[16px] leading-7 font-normal tracking-normal text-[var(--md-on-surface)]">{title}</h3>
        {children}
      </div>
    </li>
  );
}

function LinkButton({ children, ...rest }: { onClick: () => void; disabled?: boolean; 'data-autofocus'?: boolean; children: ReactNode }) {
  return (
    <TextButton className="-ml-4 self-start text-left" {...rest}>
      <ExternalLink size={18} aria-hidden className="shrink-0" /> <span className="min-w-0">{children}</span>
    </TextButton>
  );
}

const Field = (props: InputHTMLAttributes<HTMLInputElement>) => <input type="text" spellCheck={false} autoCapitalize="off" autoCorrect="off" autoComplete="off" {...props} className={cn(fieldCls, 'min-h-12')} />;

/** An address to paste in the other site, with a button that copies it. */
function CopyLine({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="flex items-center gap-1 rounded-lg bg-[color-mix(in_srgb,var(--md-on-surface)_7%,transparent)] pl-3">
      <span className="min-w-0 flex-1 py-2 text-[13px] leading-[18px] break-all text-[var(--md-on-surface)] select-text">{text}</span>
      <TextButton
        className="min-h-12"
        aria-label={copied ? 'Dirección copiada' : 'Copiar la dirección'}
        onClick={() =>
          void navigator.clipboard.writeText(text).then(
            () => setCopied(true),
            () => undefined, // it can still be selected
          )
        }
      >
        {copied ? 'Copiada' : <Copy size={18} aria-hidden />}
      </TextButton>
    </div>
  );
}

/** What each service calls its things, and where they are. */
const GUIDE = {
  anilist: {
    site: 'https://anilist.co/settings/developer',
    create: 'Pulsa «Create New Client», ponle el nombre que quieras y pega esto en «Redirect URL»:',
    redirect: ANILIST_PIN_REDIRECT,
    granted: 'Al aceptar, AniList te enseña una clave larga. Cópiala entera.',
    paste: 'Pega aquí la clave',
    wrong: 'AniList no aceptó la clave. Comprueba que la has copiado entera',
  },
  mal: {
    site: 'https://myanimelist.net/apiconfig',
    create: 'Pulsa «Create ID», elige «other» en «App Type» y pega esto en «App Redirect URL»:',
    redirect: 'http://localhost',
    granted: 'Al aceptar se abre otra página, que puede salir en blanco. Copia su dirección, la que aparece arriba en el navegador.',
    paste: 'Pega aquí esa dirección',
    wrong: 'MyAnimeList no la aceptó. Vuelve a dar permiso en el paso 3 y pega la dirección nueva entera',
  },
} as const;

function ConnectDialog({ provider, onClose }: { provider: TrackerProviderId; onClose: () => void }) {
  const { toast } = useApp();
  const t = useTrackers();
  const guide = GUIDE[provider];
  const name = PROVIDER_LABEL[provider];
  const mal = provider === 'mal';
  const [answer, setAnswer] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mustWait] = useState(loginsMustWait); // said before creating anything on their site
  const errorId = useId();
  const errorRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView({ block: 'nearest' }); // it may be under the fold of the dialog
  }, [error]);
  const clientId = mal ? t.malClientId : t.anilistClientId;
  /** MyAnimeList only takes the answer to the permission asked from here. */
  const ready = Boolean(answer.trim()) && (!mal || Boolean(t.malPkceVerifier));

  const authorize = () => {
    const wait = loginsMustWait();
    setError(wait);
    if (wait) return;
    try {
      const url = mal ? startMalAuth() : anilistTokenUrl(clientId);
      if (url) openUrl(url);
    } catch (e) {
      setError(trackerErrorMessage(e, provider));
    }
  };
  const connect = async () => {
    if (!ready || busy) return;
    const wait = loginsMustWait();
    setError(wait);
    if (wait) return;
    setBusy(true);
    try {
      const viewer = await (mal ? finishMalAuth(answer) : connectAniList(answer));
      onClose();
      toast(`${name} conectado como ${viewer.name}`, 'success');
    } catch (e) {
      setError(trackerErrorMessage(e, provider, guide.wrong));
      setBusy(false);
    }
  };

  if (mustWait)
    return (
      <Dialog title={`Conectar ${name}`} onClose={onClose} actions={<TextButton onClick={onClose}>Entendido</TextButton>}>
        <p>{mustWait}</p>
      </Dialog>
    );
  return (
    <Dialog
      title={`Conectar ${name}`}
      busy={busy}
      onClose={onClose}
      actions={
        <>
          <TextButton onClick={onClose} disabled={busy}>
            Cancelar
          </TextButton>
          <TextButton filled busy={busy} disabled={!ready} onClick={() => void connect()}>
            Conectar
          </TextButton>
        </>
      }
    >
      <ol className="flex flex-col gap-5 pb-1">
        <Step n={1} title={`Crea tu acceso en ${name}`}>
          <LinkButton data-autofocus onClick={() => openUrl(guide.site)}>Abrir {name}</LinkButton>
          <p className="text-[13px] leading-[19px]">{guide.create}</p>
          <CopyLine text={(mal && t.malRedirectUri) || guide.redirect} />
        </Step>
        <Step n={2} title="Pega el «Client ID» que te da">
          <Field
            value={clientId}
            aria-label={`«Client ID» de ${name}`}
            onChange={(e) => updateTrackerConfig(mal ? { malClientId: e.target.value.trim() } : { anilistClientId: e.target.value.trim() })}
          />
        </Step>
        <Step n={3} title="Da permiso a Kaniyomi">
          <LinkButton disabled={!clientId} onClick={authorize}>
            Dar permiso en {name}
          </LinkButton>
          <p className="text-[13px] leading-[19px]">{guide.granted}</p>
        </Step>
        <Step n={4} title={guide.paste}>
          <Field
            value={answer}
            aria-label={guide.paste}
            aria-invalid={Boolean(error)}
            aria-describedby={error ? errorId : undefined}
            onChange={(e) => setAnswer(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void connect()}
          />
          {mal && answer.trim() && !t.malPkceVerifier && <p className="text-[13px] leading-[19px]">Antes da permiso en el paso 3.</p>}
        </Step>
      </ol>
      {error && (
        <p id={errorId} ref={errorRef} role="alert" className="pt-3 text-[13px] leading-[19px] text-[var(--md-error)]">
          {error}
        </p>
      )}
    </Dialog>
  );
}

/* ───────────── advanced ───────────── */

const isAddress = (v: string) => (!v.trim() || /^[a-z][\w+.-]*:\/\/\S+$/i.test(v.trim()) ? null : 'Escribe la dirección entera, con http:// o https://');

/** Closed: what the app needs only in a browser, or for whoever registered another address. */
export function AdvancedRows() {
  const t = useTrackers();
  const [editing, setEditing] = useState<'redirect' | 'proxy' | null>(null);
  return (
    <details className="group">
      <summary className="flex min-h-14 cursor-pointer list-none items-center gap-4 px-4 py-3.5 transition-colors hover:bg-[color-mix(in_srgb,var(--md-on-surface)_6%,transparent)] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[var(--md-primary)] [&::-webkit-details-marker]:hidden">
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-[16px] leading-6 text-[var(--md-on-surface)]">{ADVANCED.title}</span>
          <span className="text-[13px] leading-[18px] text-[var(--md-on-surface-variant)]">{ADVANCED.subtitle}</span>
        </span>
        <ChevronDown size={20} aria-hidden className="shrink-0 text-[var(--md-on-surface-variant)] transition-transform group-open:rotate-180" />
      </summary>
      <Row title="Dirección de retorno de MyAnimeList" subtitle={t.malRedirectUri || 'La que hayas puesto en MyAnimeList'} onClick={() => setEditing('redirect')} />
      <Row title="Proxy propio para MyAnimeList" subtitle={t.malProxyPrefix || 'No se usa'} onClick={() => setEditing('proxy')} />
      {editing === 'redirect' && (
        <TextDialog
          title="Dirección de retorno de MyAnimeList"
          info="Solo hace falta si pusiste varias en «App Redirect URL»: escribe la que quieres usar."
          value={t.malRedirectUri}
          placeholder="http://localhost"
          validate={isAddress}
          onSave={(v) => updateTrackerConfig({ malRedirectUri: v.trim() })}
          onClose={() => setEditing(null)}
        />
      )}
      {editing === 'proxy' && (
        <TextDialog
          title="Proxy propio para MyAnimeList"
          info="Solo se usa al abrir Kaniyomi en un navegador; la app no lo necesita. La dirección de cada petición se añade al final de la que escribas."
          value={t.malProxyPrefix}
          placeholder="https://ejemplo.com/proxy?url="
          validate={isAddress}
          onSave={(v) => updateTrackerConfig({ malProxyPrefix: v.trim() })}
          onClose={() => setEditing(null)}
        />
      )}
    </details>
  );
}
