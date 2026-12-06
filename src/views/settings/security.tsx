import { useState, type FormEvent } from 'react';
import { PIN_PATTERN, setAppLockPin, setPreferences, verifyAppLockPin } from '@/lib/preferences';
import { errorMessage } from '@/lib/api';
import { lockApp } from './AppLock';
import { Dialog, Row, SwitchRow, TextButton, fieldCls } from './kit';
import { group, toggle, type ScreenDef, type SettingsCtx } from './model';

type Flow = 'create' | 'change' | 'disable';

const TITLES: Record<Flow, string> = { create: 'Crear PIN', change: 'Cambiar PIN', disable: 'Desactivar el bloqueo' };

function PinDialog({ flow, ctx, onClose }: { flow: Flow; ctx: SettingsCtx; onClose: () => void }) {
  const [current, setCurrent] = useState('');
  const [pin, setPin] = useState('');
  const [repeat, setRepeat] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const asksCurrent = flow !== 'create';
  const asksNew = flow !== 'disable';
  const ready = (!asksCurrent || PIN_PATTERN.test(current)) && (!asksNew || (PIN_PATTERN.test(pin) && repeat.length >= pin.length));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!ready || busy) return;
    setError(null);
    if (asksNew && pin !== repeat) return setError('Los PIN no coinciden.');
    setBusy(true);
    try {
      if (asksCurrent && !(await verifyAppLockPin(current))) {
        setCurrent('');
        setError('El PIN actual no es correcto.');
        return;
      }
      if (flow === 'disable') setPreferences({ appLockEnabled: false, appLockPin: '' });
      else await setAppLockPin(pin);
      ctx.app.toast(flow === 'disable' ? 'Bloqueo desactivado' : flow === 'create' ? 'Bloqueo activado' : 'PIN cambiado', 'success');
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const field = (label: string, value: string, set: (v: string) => void, autoFocus = false) => (
    <label className="flex flex-col gap-1.5">
      <span className="text-[12px] font-medium">{label}</span>
      <input
        type="password"
        inputMode="numeric"
        autoComplete="off"
        autoFocus={autoFocus}
        maxLength={8}
        value={value}
        onChange={(e) => {
          set(e.target.value.replace(/\D/g, ''));
          setError(null);
        }}
        className={`${fieldCls} tracking-[0.3em]`}
      />
    </label>
  );

  return (
    <Dialog
      title={TITLES[flow]}
      onClose={onClose}
      busy={busy}
      actions={
        <>
          <TextButton onClick={onClose}>Cancelar</TextButton>
          <TextButton type="submit" form="pin-form" busy={busy} disabled={!ready}>
            {flow === 'disable' ? 'Desactivar' : 'Guardar'}
          </TextButton>
        </>
      }
    >
      <form id="pin-form" onSubmit={(e) => void submit(e)} className="flex flex-col gap-4 pt-1">
        {asksCurrent && field('PIN actual', current, setCurrent, true)}
        {asksNew && field('PIN nuevo (4 a 8 dígitos)', pin, setPin, !asksCurrent)}
        {asksNew && field('Repite el PIN nuevo', repeat, setRepeat)}
        {error && (
          <p role="alert" className="text-[13px] text-[var(--md-error)]">
            {error}
          </p>
        )}
        {asksNew && <p className="text-[13px] leading-[19px]">El PIN no se puede recuperar. Si lo olvidas, tendrás que borrar los datos de la aplicación para entrar.</p>}
        {/* Enter submits even though the visible button lives outside the form. */}
        <button type="submit" hidden />
      </form>
    </Dialog>
  );
}

function LockRows({ ctx }: { ctx: SettingsCtx }) {
  const [flow, setFlow] = useState<Flow | null>(null);
  const on = ctx.prefs.appLockEnabled;
  return (
    <>
      <SwitchRow
        title="Bloqueo de la aplicación con PIN"
        subtitle="Pide el PIN al abrir Kaniyomi y al volver tras 30 segundos en segundo plano"
        checked={on}
        onChange={(v) => setFlow(v ? 'create' : 'disable')}
      />
      <Row title="Cambiar PIN" disabled={!on} onClick={() => setFlow('change')} />
      <Row title="Bloquear ahora" disabled={!on} onClick={lockApp} />
      {flow && <PinDialog flow={flow} ctx={ctx} onClose={() => setFlow(null)} />}
    </>
  );
}

export const securityScreen: ScreenDef = {
  id: 'security',
  title: 'Seguridad y privacidad',
  parent: 'main',
  build: (ctx) => [
    group('Seguridad', [
      { kind: 'custom', title: 'Bloqueo de la aplicación con PIN', subtitle: 'Cambiar PIN, bloquear ahora', keywords: 'contraseña código desbloqueo', render: () => <LockRows ctx={ctx} /> },
      toggle(ctx, 'secureScreen', 'Pantalla segura', 'Oculta el contenido de la ventana cuando cambias de aplicación. No bloquea las capturas de pantalla.'),
      { kind: 'info', text: 'El bloqueo evita miradas ajenas, pero no cifra tus datos: quien pueda abrir los archivos de tu usuario podrá leerlos.' },
    ]),
    group('Privacidad', [toggle(ctx, 'incognitoMode', 'Modo incógnito', 'Pausa el historial')]),
  ],
};
