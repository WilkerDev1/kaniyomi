import type { ReactNode } from 'react';
import {
  ChevronRight,
  DatabaseBackup,
  Link2,
  Puzzle,
  RefreshCw,
  Settings2,
  UserRound,
  type LucideIcon,
} from 'lucide-react';
import { useApp } from '@/context/AppContext';
import { useSocial } from '@/lib/socialClient';
import { cn } from '@/lib/cn';
import { Avatar } from '@/components/social/SocialBits';
import { CrabMark, Pill, Spinner } from '@/components/ui';

function platformLabel(platform: string | undefined, isDesktop: boolean): string {
  if (!isDesktop) return 'Vista previa web';
  const p = (platform ?? '').toLowerCase();
  if (p.includes('android')) return 'Android';
  if (p.includes('win')) return 'Windows';
  if (p.includes('linux')) return 'Linux';
  if (p.includes('mac') || p.includes('darwin')) return 'macOS';
  return platform || '—';
}

/** Mihon / Aniyomi-style «Más» screen (mobile shell only). */
export function MoreMobileView(_props: { active: boolean }) {
  const {
    appInfo,
    isDesktop,
    navigate,
    openSettings,
    extensions,
    checkingUpdates,
    checkForUpdatesNow,
    updateInfo,
    openUpdateModal,
  } = useApp();
  const { session } = useSocial();
  const version = appInfo?.version ?? '0.1.0';
  const activeSources = extensions.filter((e) => e.enabled !== false).length;
  const updateReady = Boolean(updateInfo?.available);

  return (
    <div className="k-scroll h-full overflow-y-auto">
      {/* Hero */}
      <div className="relative overflow-hidden px-4 pt-7 pb-5">
        <div className="k-seigaiha pointer-events-none absolute inset-0 opacity-60 [mask-image:linear-gradient(to_bottom,black,transparent)]" />
        <div className="pointer-events-none absolute -top-20 left-1/2 size-64 -translate-x-1/2 rounded-full bg-crab/15 blur-3xl" />
        <div className="relative flex flex-col items-center gap-2 text-center">
          <div className="relative flex size-20 items-center justify-center rounded-[26px] border border-crab/25 bg-gradient-to-br from-[#2a1a10] to-[#160f0b] shadow-[0_14px_40px_-14px_rgb(255_106_26/0.7)]">
            <div className="absolute inset-0 rounded-[26px] bg-crab/10 blur-md" />
            <CrabMark alt="Kaniyomi" className="relative size-14" />
          </div>
          <div className="flex flex-col gap-0.5">
            <span className="font-display text-[22px] font-bold leading-tight tracking-tight text-bone">Kaniyomi</span>
            <span className="font-mono text-[11px] text-faint">
              蟹読み · v{version} · {platformLabel(appInfo?.platform, isDesktop)}
            </span>
          </div>
        </div>

        {/* Account mini-card */}
        <button
          type="button"
          onClick={() => openSettings('profile')}
          className="relative mt-5 flex w-full items-center gap-3 rounded-2xl border border-line bg-panel/80 px-3.5 py-3 text-left transition-colors active:bg-card"
        >
          {session ? (
            <Avatar url={session.user.avatarUrl} name={session.user.displayName} size={42} ring />
          ) : (
            <span className="flex size-[42px] shrink-0 items-center justify-center rounded-full border border-line bg-card">
              <UserRound size={19} className="text-muted" />
            </span>
          )}
          <div className="flex min-w-0 flex-1 flex-col leading-tight">
            <span className="truncate text-[14.5px] font-semibold text-bone">
              {session ? session.user.displayName : 'Conectar Kaniyomi Sync'}
            </span>
            <span className="truncate font-mono text-[11.5px] text-faint">
              {session ? `@${session.user.username}` : 'Sincroniza biblioteca, progreso y amigos'}
            </span>
          </div>
          {session ? (
            <ChevronRight size={18} className="shrink-0 text-faint" />
          ) : (
            <span className="shrink-0 rounded-full bg-crab px-3 py-1.5 text-[12px] font-semibold text-[#1a0d05]">Conectar</span>
          )}
        </button>
      </div>

      {/* Preference list */}
      <div className="flex flex-col pb-6">
        <SectionLabel>Cuenta y contenido</SectionLabel>
        <ListRow icon={UserRound} title="Mi Perfil" subtitle="Banner, avatar, privacidad y estadísticas" onClick={() => openSettings('profile')} />
        <ListRow
          icon={Puzzle}
          title="Extensiones y Repos"
          subtitle={`${activeSources} fuentes activas · Keiyoushi / Yuzono · Suwayomi`}
          onClick={() => navigate('extensions')}
        />
        <ListRow icon={Link2} title="Trackers (AniList / MAL)" subtitle="Sincroniza tu progreso automáticamente" onClick={() => openSettings('trackers')} />
        <ListRow icon={DatabaseBackup} title="Respaldo y Restauración" subtitle="Exporta o importa biblioteca y progreso" onClick={() => openSettings('backup')} />

        <Divider />
        <SectionLabel>Aplicación</SectionLabel>
        <ListRow icon={Settings2} title="Ajustes" subtitle="Apariencia, lector, reproductor, explorar…" onClick={() => navigate('settings')} />
        <ListRow
          icon={RefreshCw}
          title="Buscar actualizaciones"
          subtitle={
            updateReady && updateInfo
              ? `v${updateInfo.latestVersion} disponible · toca para ver`
              : `Versión actual v${version}`
          }
          onClick={() => (updateReady ? openUpdateModal() : void checkForUpdatesNow(true))}
          trailing={
            checkingUpdates ? (
              <Spinner size={18} />
            ) : updateReady ? (
              <Pill tone="crab">Nueva</Pill>
            ) : undefined
          }
          disabled={checkingUpdates}
        />

        <p className="px-6 pt-6 text-center font-mono text-[10.5px] leading-relaxed text-faint">
          Kaniyomi v{version} · Apache-2.0
          <br />
          Compatible con extensiones Mihon / Aniyomi
        </p>
      </div>
    </div>
  );
}

function SectionLabel({ children }: { children: ReactNode }) {
  return <span className="px-6 pt-3 pb-1.5 text-[12px] font-semibold tracking-wide text-crab">{children}</span>;
}

function Divider() {
  return <div className="mx-4 my-2 h-px bg-line" />;
}

function ListRow({
  icon: Icon,
  title,
  subtitle,
  onClick,
  trailing,
  disabled,
}: {
  icon: LucideIcon;
  title: string;
  subtitle?: string;
  onClick: () => void;
  trailing?: ReactNode;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'flex min-h-[64px] w-full items-center gap-5 px-6 py-2.5 text-left transition-colors active:bg-white/[0.05] disabled:cursor-wait',
      )}
    >
      <Icon size={22} strokeWidth={1.9} className="shrink-0 text-crab" />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-[15px] font-medium text-bone">{title}</span>
        {subtitle && <span className="line-clamp-2 text-[12.5px] leading-snug text-muted">{subtitle}</span>}
      </div>
      {trailing}
    </button>
  );
}
