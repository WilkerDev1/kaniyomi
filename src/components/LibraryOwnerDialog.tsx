/** Asked when an account signs in on a device that holds the library of another one. Nothing is synced until it is answered. */
import { useId, useState, type ReactNode } from 'react';
import { useApp } from '@/context/AppContext';
import { errorMessage } from '@/lib/api';
import { cn } from '@/lib/cn';
import { formatCount } from '@/lib/format';
import { LinearProgress } from '@/views/migration/common';
import { dismissOtherLibrary, settleLibrary, useSyncState, type OtherLibrary } from '@/views/settings/sync';
import { M3Dialog, m3Ripple } from './m3';

type Answer = 'replace' | 'join';

/** `hidden`: never over a chapter or an episode. */
export function LibraryOwnerDialog({ hidden }: { hidden: boolean }) {
  const { otherLibrary, asking } = useSyncState();
  return otherLibrary && asking && !hidden ? <Question key={otherLibrary.account} about={otherLibrary} /> : null;
}

/** With large text the options fill the dialog, and what comes after them would not be seen. */
const bringIntoView = (el: HTMLElement | null) => el?.scrollIntoView({ block: 'center' });

function Question({ about: { username, owner, titles } }: { about: OtherLibrary }) {
  const { toast } = useApp();
  const { syncing } = useSyncState();
  // None is chosen beforehand: one of them removes things from the device.
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const me = `@${username}`;
  // An account made again keeps its name, but it is another one.
  const namesake = owner === username;
  const them = owner && !namesake ? `@${owner}` : 'la otra cuenta';

  const submit = async () => {
    if (!answer || busy) return;
    setBusy(true);
    setError(null);
    try {
      const { ok, text } = await settleLibrary(answer);
      toast(ok ? (answer === 'join' ? 'Bibliotecas unidas' : `Ya tienes aquí la biblioteca de ${me}`) : `No se pudo sincronizar: ${text}`, ok ? 'success' : 'error');
    } catch (err) {
      setError(errorMessage(err));
      setBusy(false);
    }
  };

  return (
    <M3Dialog
      open
      flush
      onClose={() => !busy && dismissOtherLibrary()}
      title="Hay otra biblioteca en este dispositivo"
      actions={[
        { label: 'Ahora no', disabled: busy, onClick: dismissOtherLibrary },
        { label: 'Continuar', disabled: !answer || busy, onClick: () => void submit() },
      ]}
    >
      <p className="px-6 break-words">
        Es de {namesake ? `otra cuenta que también se llama ${me}` : owner ? them : 'otra cuenta'}
        {titles > 0 && ` y tiene ${formatCount(titles)} ${titles === 1 ? 'título' : 'títulos'}`}. ¿Qué quieres hacer ahora que has entrado como {me}?
      </p>
      <fieldset disabled={busy} className="mt-3 flex min-w-0 flex-col px-3">
        <legend className="sr-only">Qué hacer con la biblioteca de este dispositivo</legend>
        <Option checked={answer === 'replace'} onPick={() => setAnswer('replace')} title={`Usar solo lo de ${me}`}>
          Se quitan de aquí la biblioteca y el historial de {them}, y antes se guarda una copia de seguridad en la app. Sus marcadores y su seguimiento esperan a que vuelva.
        </Option>
        <Option checked={answer === 'join'} onPick={() => setAnswer('join')} title="Unir las dos bibliotecas">
          Lo que hay aquí se añade también a la cuenta de {me}.
        </Option>
      </fieldset>
      {busy ? (
        <div ref={bringIntoView} className="flex flex-col gap-2 px-6 pt-4">
          <LinearProgress label="Cambiando de biblioteca" />
          <p role="status" className="text-body-small break-words">
            {syncing ? `Sincronizando con la cuenta de ${me}…` : 'Preparando el dispositivo…'} Con una biblioteca grande puede tardar un par de minutos.
          </p>
        </div>
      ) : (
        <p role={error ? 'alert' : undefined} className={cn('px-6 pt-3 text-body-small break-words', error && 'text-md-error')}>
          {error ? `No se pudo completar. ${error}` : 'Hasta que elijas, no se sincroniza nada.'}
        </p>
      )}
    </M3Dialog>
  );
}

function Option({ checked, onPick, title, children }: { checked: boolean; onPick: () => void; title: string; children: ReactNode }) {
  const id = useId();
  return (
    <label onPointerDown={m3Ripple} className="m3-state-layer flex min-h-14 cursor-pointer items-start gap-4 rounded-2xl px-3 py-3 has-disabled:cursor-default has-disabled:opacity-60">
      <input type="radio" name="library-owner" aria-describedby={id} aria-label={title} className="peer sr-only" checked={checked} onChange={onPick} />
      {/* As tall as the first line of the text, whatever its size. */}
      <span aria-hidden className="flex h-[1lh] shrink-0 items-center text-body-large peer-focus-visible:*:outline-2">
        <span
          className={cn(
            'flex size-5 items-center justify-center rounded-full border-2 outline-offset-2 outline-md-primary transition-colors duration-150',
            checked ? 'border-md-primary' : 'border-md-on-surface-variant',
          )}
        >
          <span className={cn('m3-spring size-2.5 rounded-full bg-md-primary transition-[scale]', checked ? 'scale-100' : 'scale-0')} />
        </span>
      </span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-body-large break-words text-md-on-surface">{title}</span>
        <span id={id} className="text-body-medium break-words">
          {children}
        </span>
      </span>
    </label>
  );
}
