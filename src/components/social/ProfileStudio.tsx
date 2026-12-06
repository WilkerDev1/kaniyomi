import { useLastSync } from '@/views/settings/sync';
import { useEffect, useState } from 'react';
import { KeyRound, LogOut, RefreshCw, Share2, Ticket } from 'lucide-react';
import type { DirectMediaShare, SharedExtension, UserProfile } from '@shared/social-types';
import { useApp } from '@/context/AppContext';
import { api } from '@/lib/api';
import { cn } from '@/lib/cn';
import { formatRelative } from '@/lib/format';
import { useAsync } from '@/lib/hooks';
import {
  AVATAR_PRESETS,
  changePassword,
  deleteDirectShare,
  deleteSharedExtension,
  fetchMe,
  listDirectShares,
  listGroups,
  listSharedExtensions,
  logout,
  updateProfile,
  useSocial,
  type ProfilePatch,
} from '@/lib/socialClient';
import { Cover } from '@/components/Cover';
import { IconAdd, IconCheck, IconClose, M3BottomSheet, M3Button, M3Dialog, M3IconButton, M3KaomojiEmpty, M3ListItem, M3SectionHeader } from '@/components/m3';
import { ConnectCard } from './ConnectCard';
import { ExtensionRow, ShareExtensionModal } from './ExtensionShare';
import { Avatar, BANNER_SWATCHES, CodeCard, DEFAULT_BANNER, Group, LoadingRows, OutlinedField, OutlinedTextArea, PosterRow, ProfileHeader, SheetActions, WideButton } from './SocialBits';
import { fetchInviteCode } from './adminInvite';
import { friendlyError, useCommunityData, useLibrarySync } from './useCommunity';

/** «Mi perfil»: body only. Ajustes and Comunidad each put their own top app bar above it. */
export function ProfileStudio() {
  const { session } = useSocial();
  return session ? <Profile user={session.user} /> : <ConnectCard variant="settings" />;
}

type Panel = 'edit' | 'shared' | 'password' | 'invite' | 'logout';

const PRIVACY = [
  { key: 'shareActivity', title: 'Actividad', subtitle: 'Lo que lees y ves aparece en su inicio' },
  { key: 'shareFavorites', title: 'Favoritos', subtitle: 'Tu categoría Favoritos se ve en tu perfil' },
  { key: 'shareStats', title: 'Estadísticas', subtitle: 'Para comparaciones y clasificaciones de clubes' },
  { key: 'shareExtensions', title: 'Extensiones', subtitle: 'Las que compartes se ven en tu perfil' },
] as const;

function Profile({ user }: { user: UserProfile }) {
  const { toast, dataVersion } = useApp();
  const syncMeta = useLastSync();
  const { syncing, sync } = useLibrarySync();
  const [panel, setPanel] = useState<Panel | null>(null);
  const [pending, setPending] = useState<ProfilePatch>({});
  const library = useAsync(() => api().getLibrary(), [dataVersion]);
  const favorites = (library.data ?? []).filter((l) => /favorit/i.test(l.category));
  const close = () => setPanel(null);

  useEffect(() => {
    void fetchMe().catch(() => undefined);
  }, []);

  const setPrivacy = async (key: (typeof PRIVACY)[number]['key'], value: boolean) => {
    setPending((p) => ({ ...p, [key]: value }));
    try {
      await updateProfile({ [key]: value });
    } catch (e) {
      toast(`No se guardó el cambio: ${friendlyError(e)}`, 'error');
    } finally {
      setPending(({ [key]: _done, ...rest }) => rest);
    }
  };

  return (
    <div className="@container w-full">
      <div className="grid gap-x-6 gap-y-6 @3xl:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-6">
          <ProfileHeader
            bannerColor={user.bannerColor}
            avatarUrl={user.avatarUrl}
            displayName={user.displayName}
            username={user.username}
            badge={user.role === 'admin' ? 'Admin' : undefined}
            bio={user.bio}
            action={
              <M3Button variant="tonal" onClick={() => setPanel('edit')}>
                Editar perfil
              </M3Button>
            }
          />
          <CodeCard title="Tu código de amigo" code={user.friendCode} quiet />
          <section>
            <M3SectionHeader className="pt-0!">
              Favoritos
            </M3SectionHeader>
            {favorites.length > 0 ? (
              <div className="-mx-4 @3xl:mx-0">
                <PosterRow items={favorites} />
              </div>
            ) : (
              <p className="px-4 text-body-medium text-balance text-md-on-surface-variant">Mueve obras a la categoría Favoritos y aparecerán aquí.</p>
            )}
          </section>
        </div>

        <div className="flex min-w-0 flex-col gap-2">
          <M3SectionHeader className="pt-0!">
            Qué ven tus amigos
          </M3SectionHeader>
          <Group>
            {PRIVACY.map(({ key, title, subtitle }) => (
              <M3ListItem
                key={key}
                title={title}
                subtitle={subtitle}
                checked={pending[key] ?? user[key] ?? true}
                onCheckedChange={(v) => void setPrivacy(key, v)}
              />
            ))}
          </Group>

          <M3SectionHeader>Cuenta</M3SectionHeader>
          <Group>
            <M3ListItem icon={Share2} title="Lo que compartes" subtitle="Extensiones y recomendaciones enviadas" onClick={() => setPanel('shared')} />
            <M3ListItem
              icon={RefreshCw}
              title={syncing ? 'Sincronizando…' : 'Sincronizar biblioteca'}
              subtitle={
                syncMeta.lastError
                  ? 'La última vez no se pudo. Toca para reintentar.'
                  : syncMeta.lastSyncAt
                    ? `Última vez ${formatRelative(syncMeta.lastSyncAt)}`
                    : 'Este dispositivo aún no se ha sincronizado'
              }
              disabled={syncing}
              onClick={() => void sync()}
            />
            {user.role === 'admin' && (
              <M3ListItem icon={Ticket} title="Invitar a Kaniyomi" subtitle="Código para que alguien cree su cuenta" onClick={() => setPanel('invite')} />
            )}
            <M3ListItem icon={KeyRound} title="Cambiar contraseña" onClick={() => setPanel('password')} />
            <M3ListItem icon={LogOut} title="Cerrar sesión" onClick={() => setPanel('logout')} />
          </Group>
        </div>
      </div>

      <M3BottomSheet open={panel === 'edit'} onClose={close} title="Editar perfil">
        <EditForm user={user} onClose={close} />
      </M3BottomSheet>
      <M3BottomSheet open={panel === 'shared'} onClose={close} title="Lo que compartes">
        <SharedByMe myId={user.id} />
      </M3BottomSheet>
      <M3BottomSheet open={panel === 'invite'} onClose={close} title="Invitar a Kaniyomi">
        <InvitePanel />
      </M3BottomSheet>
      {panel === 'password' && <PasswordDialog onClose={close} />}
      <M3Dialog
        open={panel === 'logout'}
        onClose={close}
        title="¿Cerrar sesión?"
        actions={[
          { label: 'Cancelar', onClick: close },
          {
            label: 'Cerrar sesión',
            onClick: () => {
              logout();
              toast('Sesión cerrada');
            },
          },
        ]}
      >
        Tu biblioteca y tu historial se quedan en este dispositivo, pero dejarán de sincronizarse. El puente Suwayomi de Kaniyomi tampoco funcionará hasta que vuelvas a entrar.
      </M3Dialog>
    </div>
  );
}

/* ───────────── Edit ───────────── */

function EditForm({ user, onClose }: { user: UserProfile; onClose: () => void }) {
  const { toast } = useApp();
  const [name, setName] = useState(user.displayName);
  const [bio, setBio] = useState(user.bio ?? '');
  const [avatarUrl, setAvatarUrl] = useState(user.avatarUrl ?? '');
  const [bannerColor, setBannerColor] = useState((user.bannerColor || DEFAULT_BANNER).toLowerCase());
  const [busy, setBusy] = useState(false);
  const photo = avatarUrl.startsWith('preset:') ? '' : avatarUrl;
  const badPhoto = photo.length > 0 && !/^https?:\/\//i.test(photo);

  const save = async () => {
    setBusy(true);
    try {
      await updateProfile({ displayName: name.trim() || user.username, bio: bio.trim(), avatarUrl: avatarUrl.trim(), bannerColor });
      toast('Perfil guardado', 'success');
      onClose();
    } catch (e) {
      toast(friendlyError(e), 'error');
      setBusy(false);
    }
  };

  return (
    <form
      noValidate
      className="flex flex-col gap-6 px-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy && !badPhoto) void save();
      }}
    >
      <ProfileHeader surface="bg-md-surface-container-low" bannerColor={bannerColor} avatarUrl={avatarUrl} displayName={name} username={user.username} />

      <fieldset className="flex flex-col gap-2">
        <legend className="pb-2 text-title-small text-md-on-surface-variant">Avatar</legend>
        <div className="flex max-w-[400px] justify-between">
          {AVATAR_PRESETS.map((p) => {
            const value = `preset:${p.id}`;
            const on = avatarUrl === value;
            return (
              <button
                key={p.id}
                type="button"
                aria-label={`Cangrejo ${p.label}`}
                aria-pressed={on}
                onClick={() => setAvatarUrl(value)}
                className={cn('m3-press rounded-full p-1 outline-offset-0', on ? 'ring-3 ring-md-primary' : 'ring-0')}
              >
                <Avatar url={value} name={p.label} size={44} />
              </button>
            );
          })}
        </div>
        <OutlinedField
          label="O la dirección de una foto"
          className="pt-3"
          value={photo}
          onChange={setAvatarUrl}
          error={badPhoto ? 'Tiene que empezar por https://' : undefined}
          inputMode="url"
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="https://"
        />
      </fieldset>

      <fieldset>
        <legend className="pb-2 text-title-small text-md-on-surface-variant">Color</legend>
        <div className="grid max-w-[416px] grid-cols-8">
          {BANNER_SWATCHES.map((s) => {
            const on = bannerColor === s.value;
            return (
              <button
                key={s.value}
                type="button"
                aria-label={s.label}
                title={s.label}
                aria-pressed={on}
                onClick={() => setBannerColor(s.value)}
                className="m3-press flex h-12 items-center justify-center rounded-full"
              >
                <span
                  className={cn('flex aspect-square w-[calc(100%-6px)] max-w-10 items-center justify-center border border-md-outline-variant transition-[border-radius] duration-300', on ? 'rounded-[14px]' : 'rounded-full')}
                  style={{ backgroundColor: s.value }}
                >
                  {on && (
                    <span className="m3-pop flex size-6 items-center justify-center rounded-full bg-md-surface text-md-on-surface">
                      <IconCheck size={16} />
                    </span>
                  )}
                </span>
              </button>
            );
          })}
        </div>
      </fieldset>

      <OutlinedField label="Nombre" value={name} onChange={setName} maxLength={40} autoComplete="nickname" />
      <OutlinedTextArea label="Sobre ti" value={bio} onChange={setBio} maxLength={280} support={`${bio.length} de 280`} />

      <SheetActions className="-mx-4 px-4">
        <WideButton type="submit" loading={busy} disabled={badPhoto}>
          Guardar
        </WideButton>
      </SheetActions>
    </form>
  );
}

/* ───────────── Lo que compartes ───────────── */

function SharedByMe({ myId }: { myId: string }) {
  const { toast } = useApp();
  const data = useCommunityData(async () => {
    const [shares, extensions, clubs] = await Promise.all([listDirectShares(), listSharedExtensions(), listGroups()]);
    return { sent: shares.outgoing, extensions: extensions.filter((e) => e.userId === myId), clubs };
  }, [myId]);
  const [adding, setAdding] = useState(false);

  const removeExtension = async (ext: SharedExtension) => {
    try {
      await deleteSharedExtension(ext.id);
      data.setData((d) => ({ ...d!, extensions: d!.extensions.filter((e) => e.id !== ext.id) }));
      toast(`Ya no compartes «${ext.name}»`);
    } catch (e) {
      toast(friendlyError(e), 'error');
    }
  };
  const removeShare = async (share: DirectMediaShare) => {
    try {
      await deleteDirectShare(share.id);
      data.setData((d) => ({ ...d!, sent: d!.sent.filter((s) => s.id !== share.id) }));
      toast('Recomendación retirada');
    } catch (e) {
      toast(friendlyError(e), 'error');
    }
  };

  if (data.error) return <M3KaomojiEmpty kaomoji="(·Д·。)" message={data.error} action={{ label: 'Reintentar', onClick: data.reload }} />;
  if (!data.data) return <LoadingRows count={3} />;
  const { sent, extensions, clubs } = data.data;

  return (
    <div className="flex flex-col gap-2 px-4">
      <M3SectionHeader className="px-0! pt-0!">
        Extensiones
      </M3SectionHeader>
      <Group tone="high">
        {extensions.map((ext) => (
          <ExtensionRow key={ext.id} ext={ext} mine onDelete={() => void removeExtension(ext)} />
        ))}
        <M3ListItem icon={IconAdd} title="Compartir una extensión" onClick={() => setAdding(true)} />
      </Group>
      {sent.length > 0 && (
        <>
          <M3SectionHeader className="px-0!">
            Recomendaciones enviadas
          </M3SectionHeader>
          <Group tone="high">
            {sent.map((s) => (
              <M3ListItem
                key={s.id}
                leading={<Cover url={s.thumbnailUrl} sourceId={s.sourceId} title={s.title} className="aspect-[2/3] w-10 shrink-0 rounded-md" />}
                title={s.title}
                subtitle={`Para @${s.toUsername}, ${formatRelative(s.createdAt)}`}
                trailing={<M3IconButton icon={IconClose} label={`Retirar «${s.title}»`} onClick={() => void removeShare(s)} className="-mr-3" />}
              />
            ))}
          </Group>
        </>
      )}
      <ShareExtensionModal
        open={adding}
        onClose={() => setAdding(false)}
        groups={clubs}
        onShared={(ext) => data.setData((d) => ({ ...d!, extensions: [ext, ...d!.extensions.filter((e) => e.id !== ext.id)] }))}
      />
    </div>
  );
}

/* ───────────── Account ───────────── */

function InvitePanel() {
  const code = useCommunityData(fetchInviteCode, []);
  if (code.error) return <M3KaomojiEmpty kaomoji="(·Д·。)" message={code.error} action={{ label: 'Reintentar', onClick: code.reload }} />;
  return (
    <div className="flex flex-col gap-4 px-4 pb-2">
      {code.data ? <CodeCard title="Código de invitación" code={code.data} /> : <span className="k-skeleton h-26 rounded-3xl" />}
      <p className="px-2 text-body-medium text-md-on-surface-variant">
        Quien lo tenga puede crear una cuenta en este servidor. Compártelo solo con gente que conozcas.
      </p>
    </div>
  );
}

function PasswordDialog({ onClose }: { onClose: () => void }) {
  const { toast } = useApp();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const tooShort = next.length > 0 && next.length < 6;
  const valid = current.length > 0 && next.length >= 6;

  const submit = async () => {
    if (!valid || busy) return;
    setBusy(true);
    try {
      await changePassword(current, next);
      toast('Contraseña cambiada', 'success');
      onClose();
    } catch (e) {
      setError(friendlyError(e, { 403: 'Esa no es tu contraseña actual.' }));
      setBusy(false);
    }
  };

  return (
    <M3Dialog
      open
      onClose={onClose}
      title="Cambiar contraseña"
      actions={[
        { label: 'Cancelar', onClick: onClose },
        { label: 'Cambiar', onClick: () => void submit(), disabled: !valid || busy },
      ]}
    >
      <form
        noValidate
        className="flex flex-col gap-4 pt-2"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <OutlinedField
          label="Contraseña actual"
          type="password"
          autoComplete="current-password"
          value={current}
          error={error}
          onChange={(v) => {
            setCurrent(v);
            setError(null);
          }}
        />
        <OutlinedField
          label="Contraseña nueva"
          type="password"
          autoComplete="new-password"
          value={next}
          onChange={setNext}
          error={tooShort ? 'Usa al menos 6 caracteres' : undefined}
          support="Mínimo 6 caracteres"
        />
        {/* Enter submits: implicit submission needs a submit button once there are two fields. */}
        <button type="submit" hidden />
      </form>
    </M3Dialog>
  );
}
