import { useState } from 'react';
import { ExternalLink, KeyRound, LogOut, RefreshCw } from 'lucide-react';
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
import { DEFAULT_SYNC_SERVER_URL, LAN_SYNC_SERVER_URL } from '@/lib/socialClient';
import { formatCount } from '@/lib/format';
import { Button, Pill, Switch, TextInput } from './ui';
import { Avatar } from './social/SocialBits';

const openUrl = (url: string) => api().openExternalUrl(url).catch(() => window.open(url, '_blank', 'noopener'));

const textareaCls =
  'k-scroll w-full resize-none rounded-lg border border-line bg-panel px-3 py-2 font-mono text-[12.5px] text-bone placeholder:text-faint focus:border-crab/60 focus:outline-none';

function SubHead({ provider, connected }: { provider: TrackerProviderId; connected: boolean }) {
  return (
    <div className="flex items-center gap-2">
      <span
        className="inline-flex size-6 items-center justify-center rounded-md font-display text-[10px] font-bold text-[#FFFFFF]"
        style={{ background: provider === 'anilist' ? '#0277BD' : '#2e51a2' }}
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
      <div className="flex flex-wrap items-center gap-3">
        <Avatar url={viewer.avatarUrl} name={viewer.name} size={42} />
        <div className="flex min-w-0 flex-1 basis-40 flex-col">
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
      <div className="flex items-center justify-between gap-4">
        <div className="flex min-w-0 flex-1 flex-col">
          <span className="text-[13.5px] font-medium text-bone">Sincronización automática</span>
          <span className="text-xs text-faint">Al completar un capítulo o episodio se actualiza el progreso en los servicios de seguimiento vinculados.</span>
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
            <div className="flex flex-wrap gap-2">
              <TextInput
                mono
                value={t.anilistClientId}
                onChange={(e) => updateTrackerConfig({ anilistClientId: e.target.value.trim() })}
                placeholder="Client ID de AniList"
                className="min-w-0 flex-1 basis-48 sm:max-w-72"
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
            <div className="flex flex-wrap gap-2">
              <TextInput mono value={malCode} onChange={(e) => setMalCode(e.target.value)} placeholder="code=… o URL de retorno" className="min-w-0 flex-1 basis-48" />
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
