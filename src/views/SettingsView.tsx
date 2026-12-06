import { useEffect, useState, type ReactNode } from 'react';
import {
  ArrowLeftRight,
  BookOpen,
  Clapperboard,
  Cloud,
  Columns2,
  FolderOpen,
  Globe,
  Link2,
  Network,
  PlugZap,
  Rows3,
  Square,
  type LucideIcon,
} from 'lucide-react';
import type { AppSettings, LangCode } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { cn } from '@/lib/cn';
import { Button, CrabMark, PageHeader, Pill, Segmented, Spinner, Switch, TextInput } from '@/components/ui';
import { SyncServerSettings, TrackerSettings } from '@/components/TrackerSettings';
import { DEFAULT_SYNC_SERVER } from '@/lib/socialClient';

const LANG_OPTIONS: Array<{ code: LangCode; label: string; native: string }> = [
  { code: 'es', label: 'Español', native: 'ES' },
  { code: 'en', label: 'English', native: 'EN' },
  { code: 'all', label: 'Multi-idioma', native: 'ALL' },
  { code: 'ja', label: '日本語', native: 'JA' },
];

export function SettingsView(_props: { active: boolean }) {
  const { settings, updateSettings, appInfo, toast, isDesktop, navigate, refreshExtensions } = useApp();
  const [extDir, setExtDir] = useState('');
  const [port, setPort] = useState('');
  const [suwaUrl, setSuwaUrl] = useState('');

  useEffect(() => {
    if (!settings) return;
    setExtDir(settings.userExtensionsDir);
    setPort(String(settings.proxyPort || ''));
    setSuwaUrl(settings.suwayomiUrl);
  }, [settings]);

  if (!settings) {
    return (
      <div className="flex h-full items-center justify-center">
        <Spinner size={26} />
      </div>
    );
  }

  const save = async (patch: Partial<AppSettings>, msg = 'Ajustes guardados') => {
    await updateSettings(patch);
    toast(msg, 'success');
  };

  const toggleLang = (code: LangCode) => {
    const has = settings.preferredLangs.includes(code);
    const next = has ? settings.preferredLangs.filter((l) => l !== code) : [...settings.preferredLangs, code];
    if (next.length === 0) {
      toast('Mantén al menos un idioma preferido', 'error');
      return;
    }
    void save({ preferredLangs: next });
  };

  return (
    <div className="k-scroll h-full overflow-y-auto">
      <div className="mx-auto flex max-w-[980px] flex-col px-8 pt-8 pb-16">
        <PageHeader title="Ajustes" kanji="設定" subtitle="Personaliza cómo lees, ves y programas en Kaniyomi." />

        <div className="flex flex-col gap-5">
          <Card icon={Globe} title="Idiomas preferidos" desc="Ordena las fuentes en Explorar y elige subtítulos por defecto. El orden de selección marca la prioridad.">
            <div className="flex flex-wrap gap-2">
              {LANG_OPTIONS.map((l) => {
                const idx = settings.preferredLangs.indexOf(l.code);
                const on = idx >= 0;
                return (
                  <button
                    key={l.code}
                    onClick={() => toggleLang(l.code)}
                    className={cn(
                      'flex items-center gap-2.5 rounded-xl border px-3.5 py-2 text-[13px] transition-all',
                      on ? 'border-crab/45 bg-crab/10 text-bone' : 'border-line bg-panel text-muted hover:border-line-strong hover:text-bone',
                    )}
                  >
                    <span className={cn('font-mono text-[11px] font-semibold', on ? 'text-glow' : 'text-faint')}>{l.native}</span>
                    {l.label}
                    {on && (
                      <span className="flex size-4.5 items-center justify-center rounded-full bg-crab font-mono text-[10px] font-bold text-[#1a0d05]">
                        {idx + 1}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </Card>

          <Card icon={BookOpen} title="Lector de manga" desc="Valores por defecto para obras nuevas (cada obra recuerda su propio modo).">
            <Row label="Modo de lectura">
              <Segmented<AppSettings['readerMode']>
                value={settings.readerMode}
                onChange={(v) => save({ readerMode: v })}
                options={[
                  { value: 'vertical', label: 'Cascada (Webtoon)', icon: Rows3 },
                  { value: 'single', label: 'Página única', icon: Square },
                  { value: 'double', label: 'Doble página', icon: Columns2 },
                ]}
              />
            </Row>
            <Row label="Dirección" hint="RTL es el sentido japonés tradicional (derecha → izquierda).">
              <Segmented<AppSettings['readerDirection']>
                value={settings.readerDirection}
                onChange={(v) => save({ readerDirection: v })}
                options={[
                  { value: 'rtl', label: 'RTL 右→左', icon: ArrowLeftRight },
                  { value: 'ltr', label: 'LTR 左→右', icon: ArrowLeftRight },
                ]}
              />
            </Row>
          </Card>

          <Card icon={Clapperboard} title="Reproductor de anime">
            <Row label="Siguiente episodio automático" hint="Al terminar un episodio, empieza el siguiente tras una cuenta atrás de 5 s.">
              <Switch checked={settings.playerAutoNext} onChange={(v) => save({ playerAutoNext: v })} label="Siguiente episodio automático" />
            </Row>
          </Card>

          <Card
            icon={Link2}
            title="Trackers (AniList & MyAnimeList)"
            desc="Vincula tus obras con AniList / MAL desde su ficha y Kaniyomi actualizará el progreso por ti."
          >
            <TrackerSettings />
          </Card>

          <Card
            icon={Cloud}
            title={`Servidor Kaniyomi Sync (${DEFAULT_SYNC_SERVER})`}
            desc="Servidor multiusuario para sincronizar biblioteca y progreso, y para Comunidad (amigos, clubes, watch party)."
          >
            <SyncServerSettings />
          </Card>

          <Card icon={FolderOpen} title="Carpeta de extensiones" desc="Kaniyomi carga aquí tus extensiones .ts / .js personales al iniciar o al pulsar «Recargar».">
            <div className="flex gap-2">
              <TextInput mono value={extDir} onChange={(e) => setExtDir(e.target.value)} className="flex-1" />
              <Button
                disabled={extDir.trim() === settings.userExtensionsDir || !extDir.trim()}
                onClick={async () => {
                  await save({ userExtensionsDir: extDir.trim() }, 'Carpeta actualizada');
                  await refreshExtensions(true);
                }}
              >
                Guardar
              </Button>
              <Button icon={FolderOpen} onClick={() => api().openExtensionsFolder().catch((e) => toast(errorMessage(e), 'error'))}>
                Abrir
              </Button>
            </div>
          </Card>

          <Card
            icon={PlugZap}
            title="Puente Suwayomi"
            desc="Conecta un Suwayomi-Server local para usar extensiones APK de Mihon."
            aside={<Switch checked={settings.suwayomiEnabled} onChange={(v) => save({ suwayomiEnabled: v }).then(() => refreshExtensions(true))} label="Activar puente" />}
          >
            <div className="flex gap-2">
              <TextInput mono value={suwaUrl} onChange={(e) => setSuwaUrl(e.target.value)} className="flex-1" placeholder="http://127.0.0.1:4567" />
              <Button disabled={suwaUrl.trim() === settings.suwayomiUrl} onClick={() => save({ suwayomiUrl: suwaUrl.trim() })}>
                Guardar
              </Button>
              <Button variant="outline" onClick={() => navigate('extensions')}>
                Probar conexión
              </Button>
            </div>
          </Card>

          <Card icon={Network} title="Proxy local" desc="Servidor interno que reenvía imágenes y streams con las cabeceras de cada fuente.">
            <div className="flex flex-wrap items-center gap-3">
              <TextInput
                mono
                value={port}
                onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))}
                placeholder="0 = automático"
                className="w-40"
              />
              <Button
                disabled={port === String(settings.proxyPort || '')}
                onClick={() => save({ proxyPort: Number(port) || 0 }, 'Puerto guardado · se aplicará al reiniciar')}
              >
                Guardar
              </Button>
              {appInfo?.proxyBaseUrl && <Pill mono tone="jade">{appInfo.proxyBaseUrl}</Pill>}
              <span className="text-xs text-faint">Requiere reiniciar la app.</span>
            </div>
          </Card>

          <div className="relative mt-4 flex items-center gap-5 overflow-hidden rounded-2xl border border-line bg-panel p-6">
            <div className="k-seigaiha pointer-events-none absolute inset-0 opacity-50 [mask-image:linear-gradient(to_left,black,transparent_70%)]" />
            <CrabMark className="relative size-16 drop-shadow-[0_10px_24px_rgb(255_106_26/0.4)]" />
            <div className="relative flex flex-1 flex-col gap-1">
              <span className="font-display text-xl font-bold text-bone">
                Kaniyomi <span className="font-mono text-sm font-medium text-faint">v{appInfo?.version ?? '0.1.0'}</span>
              </span>
              <span className="text-[13px] text-muted">
                Lector de manga y reproductor de anime de escritorio, con arquitectura de extensiones compatible con Mihon / Aniyomi.
              </span>
              <span className="font-mono text-[11px] text-faint">
                {isDesktop ? `plataforma ${appInfo?.platform ?? '—'}` : 'vista previa web'} · Apache-2.0
              </span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function Card({
  icon: Icon,
  title,
  desc,
  aside,
  children,
}: {
  icon: LucideIcon;
  title: string;
  desc?: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-4 rounded-2xl border border-line bg-panel p-5">
      <div className="flex items-start gap-3.5">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-lg border border-line bg-card text-crab">
          <Icon size={17} />
        </span>
        <div className="flex flex-1 flex-col gap-0.5">
          <h3 className="font-display text-[15px] font-semibold text-bone">{title}</h3>
          {desc && <p className="text-[13px] leading-relaxed text-muted">{desc}</p>}
        </div>
        {aside}
      </div>
      <div className="flex flex-col gap-4 pl-[50px]">{children}</div>
    </section>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-col">
        <span className="text-[13.5px] font-medium text-bone">{label}</span>
        {hint && <span className="text-xs text-faint">{hint}</span>}
      </div>
      {children}
    </div>
  );
}
