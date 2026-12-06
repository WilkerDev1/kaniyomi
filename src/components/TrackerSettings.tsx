import { useState } from 'react';
import { CloudUpload, ExternalLink, KeyRound, LogOut, PlugZap, RefreshCw, Server, UsersRound } from 'lucide-react';
import type { TrackerProviderId, TrackerUser } from '../../packages/trackers';
import { useApp } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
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
import {
  DEFAULT_SUWAYOMI_URL,
  suwayomiTokenFor,
  DEFAULT_SYNC_SERVER_URL,
  LAN_SYNC_SERVER_URL,
  checkServerHealth,
  normalizeServerUrl,
  setServerUrl,
  syncNow,
  useSocial,
} from '@/lib/socialClient';
import { formatCount, formatRelative } from '@/lib/format';
import { cn } from '@/lib/cn';
import { Button, Pill, Switch, TextInput } from './ui';
import { Avatar } from './social/SocialBits';

const openUrl = (url: string) => api().openExternalUrl(url).catch(() => window.open(url, '_blank', 'noopener'));

const textareaCls =
  'k-scroll w-full resize-none rounded-lg border border-line bg-panel px-3 py-2 font-mono text-[12.5px] text-bone placeholder:text-faint focus:border-crab/60 focus:outline-none';

function SubHead({ provider, connected }: { provider: TrackerProviderId; connected: boolean }) {
  return (
    <div className="flex items-center gap-2">
      <span
        className="inline-flex size-6 items-center justify-center rounded-md font-display text-[10px] font-bold text-white"
        style={{ background: provider === 'anilist' ? '#3db4f2' : '#2e51a2' }}
      >
        {provider === 'anilist' ? 'AL' : 'MAL'}
      </span>
      <span className="text-[14px] font-semibold text-bone">{PROVIDER_LABEL[provider]}</span>
      <Pill tone={connected ? 'jade' : 'neutral'}>{connected ? 'conectado' : 'sin conectar'}</Pill>
    </div>
  );
}

function ViewerCard({ viewer, onRefresh, onDisconnect }: { viewer: TrackerUser; onRefresh: () => void; onDisconnect: () => void }) {
  const a = viewer.stats.anime;
  const m = viewer.stats.manga;
  const items: Array<[string, string]> = [];
  if (a) {
    items.push([formatCount(a.count), 'animes']);
    if (a.episodesWatched !== undefined) items.push([formatCount(a.episodesWatched), 'episodios']);
    if (a.minutesWatched !== undefined) items.push([`${Math.round(a.minutesWatched / 60)} h`, 'vistas']);
  }
  if (m) {
    items.push([formatCount(m.count), 'mangas']);
    if (m.chaptersRead !== undefined) items.push([formatCount(m.chaptersRead), 'capítulos']);
  }
  const mean = a?.meanScore || m?.meanScore;
  if (mean) items.push([mean.toFixed(1), 'nota media']);
  return (
    <div className="flex flex-col gap-3 rounded-xl border border-line bg-canvas/50 p-3.5">
      <div className="flex items-center gap-3">
        <Avatar url={viewer.avatarUrl} name={viewer.name} size={42} />
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-semibold text-bone">{viewer.name}</span>
          <button onClick={() => openUrl(viewer.siteUrl)} className="flex items-center gap-1 truncate text-left font-mono text-[11px] text-faint hover:text-glow">
            {viewer.siteUrl.replace(/^https?:\/\//, '')} <ExternalLink size={10} />
          </button>
        </div>
        <Button size="sm" variant="ghost" icon={RefreshCw} onClick={onRefresh}>
          Actualizar
        </Button>
        <Button size="sm" variant="danger" icon={LogOut} onClick={onDisconnect}>
          Desconectar
        </Button>
      </div>
      {items.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {items.map(([v, l]) => (
            <span key={l} className="rounded-lg bg-card/70 px-2.5 py-1.5 text-[11px] text-faint">
              <span className="mr-1 font-display text-[14px] font-semibold text-bone">{v}</span>
              {l}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

/** Body of the "Trackers (AniList & MyAnimeList)" settings card. */
export function TrackerSettings() {
  const { toast } = useApp();
  const t = useTrackers();
  const [alToken, setAlToken] = useState('');
  const [malCode, setMalCode] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  const run = async (key: string, fn: () => Promise<unknown>, ok?: string, provider?: TrackerProviderId) => {
    setBusy(key);
    try {
      await fn();
      if (ok) toast(ok, 'success');
    } catch (e) {
      toast(trackerErrorMessage(e, provider), 'error');
    } finally {
      setBusy(null);
    }
  };

  const alUrl = anilistTokenUrl(t.anilistClientId);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col">
          <span className="text-[13.5px] font-medium text-bone">Sincronización automática</span>
          <span className="text-xs text-faint">Al completar un capítulo o episodio se actualiza el progreso en los trackers vinculados.</span>
        </div>
        <Switch checked={t.autoSync} onChange={(v) => updateTrackerConfig({ autoSync: v })} label="Sincronización automática" />
      </div>

      {/* AniList */}
      <div className="flex flex-col gap-3 border-t border-line pt-4">
        <SubHead provider="anilist" connected={Boolean(t.credentials.anilist)} />
        {t.credentials.anilist && t.viewers.anilist ? (
          <ViewerCard
            viewer={t.viewers.anilist}
            onRefresh={() => run('al:refresh', () => refreshViewer('anilist'), 'Perfil de AniList actualizado', 'anilist')}
            onDisconnect={() => {
              disconnectTracker('anilist');
              toast('AniList desconectado');
            }}
          />
        ) : (
          <>
            <p className="text-xs leading-relaxed text-faint">
              1) Crea un cliente en{' '}
              <button className="text-glow hover:underline" onClick={() => openUrl('https://anilist.co/settings/developer')}>
                anilist.co/settings/developer
              </button>{' '}
              con redirect <span className="font-mono text-muted">{ANILIST_PIN_REDIRECT}</span>. 2) Abre el enlace PIN y autoriza. 3) Pega el token (o la URL
              completa) aquí.
            </p>
            <div className="flex gap-2">
              <TextInput
                mono
                value={t.anilistClientId}
                onChange={(e) => updateTrackerConfig({ anilistClientId: e.target.value.trim() })}
                placeholder="Client ID de AniList"
                className="w-48"
              />
              <Button icon={ExternalLink} disabled={!alUrl} onClick={() => alUrl && openUrl(alUrl)}>
                Abrir enlace PIN
              </Button>
            </div>
            <textarea
              rows={2}
              value={alToken}
              onChange={(e) => setAlToken(e.target.value)}
              placeholder="Pega tu token personal de AniList (o la URL …#access_token=…)"
              className={textareaCls}
            />
            <Button
              variant="primary"
              icon={KeyRound}
              className="self-start"
              loading={busy === 'al:connect'}
              disabled={!alToken.trim()}
              onClick={() =>
                run(
                  'al:connect',
                  async () => {
                    const v = await connectAniList(alToken);
                    setAlToken('');
                    toast(`AniList conectado como ${v.name}`, 'success');
                  },
                  undefined,
                  'anilist',
                )
              }
            >
              Verificar y conectar
            </Button>
          </>
        )}
      </div>

      {/* MyAnimeList */}
      <div className="flex flex-col gap-3 border-t border-line pt-4">
        <SubHead provider="mal" connected={Boolean(t.credentials.mal)} />
        {t.credentials.mal && t.viewers.mal ? (
          <ViewerCard
            viewer={t.viewers.mal}
            onRefresh={() => run('mal:refresh', () => refreshViewer('mal'), 'Perfil de MAL actualizado', 'mal')}
            onDisconnect={() => {
              disconnectTracker('mal');
              toast('MyAnimeList desconectado');
            }}
          />
        ) : (
          <>
            <p className="text-xs leading-relaxed text-faint">
              Registra una app en{' '}
              <button className="text-glow hover:underline" onClick={() => openUrl('https://myanimelist.net/apiconfig')}>
                myanimelist.net/apiconfig
              </button>{' '}
              (tipo «other»). Kaniyomi usa OAuth2 + PKCE: abre la autorización, acepta y pega el <span className="font-mono">code</span> (o la URL de
              retorno completa).
            </p>
            <div className="grid gap-2 sm:grid-cols-2">
              <TextInput
                mono
                value={t.malClientId}
                onChange={(e) => updateTrackerConfig({ malClientId: e.target.value.trim() })}
                placeholder="Client ID de MAL"
              />
              <TextInput
                mono
                value={t.malRedirectUri}
                onChange={(e) => updateTrackerConfig({ malRedirectUri: e.target.value.trim() })}
                placeholder="Redirect URI registrada (opcional)"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                icon={ExternalLink}
                disabled={!t.malClientId}
                onClick={() => {
                  try {
                    void openUrl(startMalAuth());
                  } catch (e) {
                    toast(errorMessage(e), 'error');
                  }
                }}
              >
                Abrir autorización MAL
              </Button>
              {t.malPkceVerifier && <Pill tone="amber">PKCE listo · esperando código</Pill>}
            </div>
            <div className="flex gap-2">
              <TextInput mono value={malCode} onChange={(e) => setMalCode(e.target.value)} placeholder="code=… o URL de retorno" className="flex-1" />
              <Button
                variant="primary"
                icon={KeyRound}
                loading={busy === 'mal:connect'}
                disabled={!malCode.trim() || !t.malPkceVerifier}
                onClick={() =>
                  run(
                    'mal:connect',
                    async () => {
                      const v = await finishMalAuth(malCode);
                      setMalCode('');
                      toast(`MyAnimeList conectado como ${v.name}`, 'success');
                    },
                    undefined,
                    'mal',
                  )
                }
              >
                Canjear código
              </Button>
            </div>
          </>
        )}
        <div className="flex flex-col gap-1.5 rounded-xl border border-amber/20 bg-amber/[0.04] p-3">
          <span className="text-[12.5px] font-medium text-amber">Proxy CORS para MAL</span>
          <span className="text-[11.5px] leading-relaxed text-faint">
            La API de MyAnimeList no admite CORS desde el navegador/renderer. Indica un prefijo de proxy al que se añade la URL codificada (p. ej.{' '}
            <span className="font-mono text-muted">{DEFAULT_SYNC_SERVER_URL}/api/proxy?url=</span> o, en LAN,{' '}
            <span className="font-mono text-muted">{LAN_SYNC_SERVER_URL}/api/proxy?url=</span>). Déjalo vacío si tu entorno ya permite peticiones directas.
            AniList no lo necesita.
          </span>
          <TextInput
            mono
            value={t.malProxyPrefix}
            onChange={(e) => updateTrackerConfig({ malProxyPrefix: e.target.value.trim() })}
            placeholder="(directo)"
          />
        </div>
      </div>
    </>
  );
}

/** Body of the "Servidor Kaniyomi Sync" settings card. */
export function SyncServerSettings() {
  const { toast, navigate, settings, updateSettings, refreshExtensions, bumpData } = useApp();
  const { session, serverUrl, syncMeta } = useSocial();
  const current = session?.serverUrl ?? serverUrl;
  const [url, setUrl] = useState(current);
  const [health, setHealth] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [suwa, setSuwa] = useState<{ ok: boolean; text: string } | null>(null);

  const test = async () => {
    setBusy('health');
    const r = await checkServerHealth(url);
    setHealth({ ok: r.ok, text: r.ok ? `En línea${r.version ? ` · v${r.version}` : ''}` : r.error ?? 'Inaccesible' });
    setBusy(null);
  };

  const save = () => {
    const willLogout = Boolean(session) && normalizeServerUrl(url) !== session?.serverUrl;
    setServerUrl(url);
    toast(willLogout ? 'Servidor cambiado · vuelve a iniciar sesión en Comunidad' : 'Servidor guardado', willLogout ? 'info' : 'success');
  };

  const sync = async () => {
    setBusy('sync');
    try {
      const r = await syncNow();
      toast(`Sincronizado · ${r.pushed.library} obras enviadas, ${r.pulled.library + r.pulled.progress} cambios recibidos`, 'success');
      bumpData();
    } catch (e) {
      toast(`Error de sincronización: ${errorMessage(e)}`, 'error');
    } finally {
      setBusy(null);
    }
  };

  const useNaskiSuwayomi = async () => {
    setBusy('suwa');
    try {
      await updateSettings({ suwayomiUrl: DEFAULT_SUWAYOMI_URL, suwayomiEnabled: true });
      const r = await api().testSuwayomiConnection(DEFAULT_SUWAYOMI_URL, suwayomiTokenFor(DEFAULT_SUWAYOMI_URL));
      setSuwa({ ok: r.ok, text: r.ok ? `Conectado${r.version ? ` · ${r.version}` : ''}${r.sourceCount !== undefined ? ` · ${r.sourceCount} fuentes` : ''}` : r.error ?? 'Sin respuesta' });
      await refreshExtensions(true);
      toast(r.ok ? 'Puente Suwayomi apuntando al servidor' : 'Guardado, pero Suwayomi no respondió', r.ok ? 'success' : 'error');
    } catch (e) {
      toast(errorMessage(e), 'error');
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <div className="flex flex-col gap-2">
        <div className="flex gap-2">
          <TextInput icon={Server} mono value={url} onChange={(e) => setUrl(e.target.value)} placeholder={DEFAULT_SYNC_SERVER_URL} className="flex-1" />
          <Button onClick={test} loading={busy === 'health'}>
            Probar
          </Button>
          <Button variant="primary" disabled={normalizeServerUrl(url) === current} onClick={save}>
            Guardar
          </Button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {health && (
            <span className={cn('flex items-center gap-2 text-xs', health.ok ? 'text-jade' : 'text-danger')}>
              <span className={cn('size-1.5 rounded-full', health.ok ? 'bg-jade' : 'bg-danger')} />
              {health.text}
            </span>
          )}
          <span className="flex-1" />
          {[
            { u: DEFAULT_SYNC_SERVER_URL, label: 'Producción' },
            { u: LAN_SYNC_SERVER_URL, label: 'LAN / Tailscale (opcional)' },
          ].map(({ u, label }) => (
            <button
              key={u}
              type="button"
              onClick={() => setUrl(u)}
              className={cn(
                'rounded-md border px-2 py-0.5 font-mono text-[10.5px] transition-colors',
                normalizeServerUrl(url) === u ? 'border-crab/45 bg-crab/10 text-glow' : 'border-line text-faint hover:text-bone',
              )}
            >
              {label} · {u.replace(/^https?:\/\//, '')}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3 rounded-xl border border-line bg-canvas/50 px-3.5 py-3">
        {session ? (
          <>
            <Avatar url={session.user.avatarUrl} name={session.user.displayName} size={32} />
            <div className="flex min-w-0 flex-1 flex-col">
              <span className="text-[13px] font-semibold text-bone">{session.user.displayName}</span>
              <span className="text-[11px] text-faint">
                {syncMeta.lastSyncAt ? `Última sincronización ${formatRelative(syncMeta.lastSyncAt)}` : 'Sin sincronizar todavía'}
              </span>
            </div>
            <Button icon={CloudUpload} loading={busy === 'sync'} onClick={sync}>
              Sincronizar ahora
            </Button>
          </>
        ) : (
          <>
            <span className="flex-1 text-[13px] text-muted">Sin sesión. Inicia sesión o regístrate con invitación en Ajustes → Mi Perfil o en Comunidad.</span>
            <Button variant="outline" icon={UsersRound} onClick={() => navigate('social')}>
              Ir a Comunidad
            </Button>
          </>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col">
          <span className="text-[13.5px] font-medium text-bone">Suwayomi del servidor</span>
          <span className="text-xs text-faint">
            Atajo para el puente APK: <span className="font-mono text-muted">{DEFAULT_SUWAYOMI_URL}</span>
            {settings?.suwayomiUrl === DEFAULT_SUWAYOMI_URL && settings.suwayomiEnabled && <span className="text-jade"> · en uso</span>}
          </span>
          {suwa && <span className={cn('text-xs', suwa.ok ? 'text-jade' : 'text-danger')}>{suwa.text}</span>}
        </div>
        <Button icon={PlugZap} loading={busy === 'suwa'} onClick={useNaskiSuwayomi}>
          Usar y probar
        </Button>
      </div>
    </>
  );
}
