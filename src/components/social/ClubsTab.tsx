import { useState } from 'react';
import { Radio } from 'lucide-react';
import type { SocialGroup, UserProfile, WatchPartyState } from '@shared/social-types';
import { useApp } from '@/context/AppContext';
import { cn } from '@/lib/cn';
import { formatTime } from '@/lib/format';
import { useAsync } from '@/lib/hooks';
import { createGroup, getGroup, joinGroup } from '@/lib/socialClient';
import { IconAdd, IconPlayArrow, M3BottomSheet, M3Button, M3ExtendedFab, M3KaomojiEmpty, M3ListItem, M3SectionHeader, M3SegmentedButton } from '@/components/m3';
import { ClubMark, LoadingRows, ON_PRIMARY_CONTAINER, OutlinedField, OutlinedTextArea, WideButton } from './SocialBits';
import { currentParty, friendlyError, useWatchParty, type Community, type WatchParty } from './useCommunity';

export const memberCount = (n: number) => `${n} ${n === 1 ? 'miembro' : 'miembros'}`;

export function ClubsTab({
  active,
  community,
  me,
  onClub,
}: {
  active: boolean;
  community: Community;
  me: UserProfile;
  onClub: (club: SocialGroup) => void;
}) {
  const { clubs } = community;
  const [adding, setAdding] = useState(false);
  const ids = (clubs.data ?? []).map((g) => g.id).join('|');
  // The club list does not say who is streaming; each club's detail does.
  const parties = useAsync(
    async () => {
      const details = await Promise.all((clubs.data ?? []).map((g) => getGroup(g.id).catch(() => null)));
      return details.flatMap((d) => {
        const party = currentParty(d?.watchParty);
        return d && party ? [{ club: d.group, party }] : [];
      });
    },
    [ids],
    active && ids.length > 0,
  );
  const watch = useWatchParty(me, () => parties.reload());

  const added = (club: SocialGroup) => {
    clubs.setData((prev) => [...(prev ?? []).filter((g) => g.id !== club.id), club]);
    setAdding(false);
    onClub(club);
  };

  return (
    <>
      {!clubs.data ? (
        clubs.error ? <M3KaomojiEmpty kaomoji="(·Д·。)" message={clubs.error} action={{ label: 'Reintentar', onClick: clubs.reload }} /> : <LoadingRows count={3} />
      ) : clubs.data.length === 0 ? (
        <M3KaomojiEmpty kaomoji="(·ω·)" message="Un club reúne recomendaciones, una clasificación y sesiones para ver anime a la vez." />
      ) : (
        <div className="m3-fab-clearance mx-auto w-full max-w-5xl pt-2">
          {(parties.data?.length ?? 0) > 0 && (
            <section className="pb-2">
              <M3SectionHeader className="pt-0!">
                En directo
              </M3SectionHeader>
              <div className="flex flex-col gap-2 px-4">
                {parties.data!.map(({ club, party }) => (
                  <PartyCard key={club.id} party={party} place={club.name} isHost={party.hostUserId === me.id} watch={watch} />
                ))}
              </div>
              <M3SectionHeader>Tus clubes</M3SectionHeader>
            </section>
          )}
          <div className="grid min-[840px]:grid-cols-2">
            {clubs.data.map((g) => (
              <M3ListItem
                key={g.id}
                leading={<ClubMark name={g.name} />}
                title={g.name}
                subtitle={memberCount(g.memberCount)}
                onClick={() => onClub(g)}
              />
            ))}
          </div>
        </div>
      )}

      {active && clubs.data && <M3ExtendedFab icon={IconAdd} label="Crear club" onClick={() => setAdding(true)} />}
      <M3BottomSheet open={adding} onClose={() => setAdding(false)} title="Nuevo club">
        <AddClubForm onAdded={added} />
      </M3BottomSheet>
    </>
  );
}

/** Someone is watching right now: the loudest surface in Comunidad. */
export function PartyCard({ party, place, isHost, watch }: { party: WatchPartyState; place?: string; isHost: boolean; watch: WatchParty }) {
  return (
    <article className="flex flex-col gap-4 rounded-[28px] bg-md-primary-container p-5 text-md-on-primary-container">
      <div className="flex flex-col gap-1">
        <p className="flex items-start gap-2 text-title-small">
          <Radio size={18} aria-hidden="true" className="mt-px shrink-0" />
          <span className="line-clamp-2 min-w-0 text-balance break-words">
            {isHost ? 'Estás viendo' : `${party.hostDisplayName} está viendo`}
            {place && ` en ${place}`}
          </span>
        </p>
        <h3 className="line-clamp-2 text-headline-small break-words">{party.mediaTitle}</h3>
        <p className="text-body-medium">
          {party.episodeName}, desde el minuto {formatTime(party.positionSecs)}
        </p>
      </div>
      <div className="flex gap-2">
        {isHost ? (
          <>
            <M3Button disabled={watch.busy} onClick={() => void watch.start(party.groupId)} className={cn('h-12 flex-1 sm:flex-none', ON_PRIMARY_CONTAINER)}>
              Actualizar
            </M3Button>
            <M3Button variant="outlined" disabled={watch.busy} onClick={() => void watch.stop(party)} className="h-12 flex-1 border-current text-md-on-primary-container! sm:flex-none">
              Terminar
            </M3Button>
          </>
        ) : (
          <M3Button icon={IconPlayArrow} disabled={watch.busy} onClick={() => void watch.join(party)} className={cn('h-12 w-full sm:w-auto', ON_PRIMARY_CONTAINER)}>
            {watch.busy ? 'Entrando…' : 'Unirse'}
          </M3Button>
        )}
      </div>
    </article>
  );
}

function AddClubForm({ onAdded }: { onAdded: (club: SocialGroup) => void }) {
  const { toast } = useApp();
  const [mode, setMode] = useState<'create' | 'join'>('create');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [code, setCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const creating = mode === 'create';

  const submit = async () => {
    if (creating ? name.trim().length < 2 : !code.trim()) {
      setError(creating ? 'Ponle un nombre al club' : 'Escribe el código del club');
      return;
    }
    setBusy(true);
    try {
      const club = creating ? await createGroup(name, description) : await joinGroup(code);
      toast(creating ? `«${club.name}» ya está en marcha` : `Ya eres parte de «${club.name}»`, 'success');
      onAdded(club);
    } catch (e) {
      setError(creating ? friendlyError(e) : friendlyError(e, { 404: 'Ningún club tiene ese código.' }));
      setBusy(false);
    }
  };

  return (
    <form
      noValidate
      className="flex flex-col gap-6 px-4 pb-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (!busy) void submit();
      }}
    >
      <M3SegmentedButton
        ariaLabel="Crear o unirse"
        value={mode}
        onSelect={(m) => {
          setMode(m);
          setError(null);
        }}
        segments={[
          { value: 'create', label: 'Crear' },
          { value: 'join', label: 'Tengo código' },
        ]}
      />
      {creating ? (
        <div className="flex flex-col gap-4">
          <OutlinedField
            label="Nombre del club"
            value={name}
            onChange={(v) => {
              setName(v);
              setError(null);
            }}
            error={error}
            maxLength={60}
            autoComplete="off"
          />
          <OutlinedTextArea label="¿De qué va? (opcional)" value={description} onChange={setDescription} maxLength={300} rows={2} />
        </div>
      ) : (
        <OutlinedField
          label="Código del club"
          value={code}
          onChange={(v) => {
            setCode(v);
            setError(null);
          }}
          error={error}
          autoComplete="off"
          autoCapitalize="characters"
          spellCheck={false}
          enterKeyHint="go"
        />
      )}
      <WideButton type="submit" loading={busy}>
        {creating ? 'Crear club' : 'Unirme'}
      </WideButton>
    </form>
  );
}
