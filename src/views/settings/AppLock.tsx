/** PIN screen that covers the whole app. Mounted by `runtime.tsx` in its own React root. */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Delete, LockKeyhole } from 'lucide-react';
import { cn } from '@/lib/cn';
import { getPreferences, subscribePreferences, verifyAppLockPin } from '@/lib/preferences';
import { CrabMark } from '@/components/ui';

const MAX_TRIES = 5;
const COOLDOWN_MS = 30_000;

let locked = false;
let suspended = 0;
const listeners = new Set<() => void>();

const canLock = () => {
  const p = getPreferences();
  return p.appLockEnabled && Boolean(p.appLockPin);
};

function setLocked(next: boolean): void {
  if (locked === next) return;
  locked = next;
  listeners.forEach((l) => l());
}

export function lockApp(): void {
  if (canLock()) setLocked(true);
}

/** Runs `fn` without the app locking itself when it goes to the background (native player…). */
export async function withAppLockSuspended<T>(fn: () => Promise<T>): Promise<T> {
  suspended++;
  try {
    return await fn();
  } finally {
    // The activity on top closes slightly before the webview becomes visible again.
    window.setTimeout(() => suspended--, 1500);
  }
}

export const isAppLockSuspended = () => suspended > 0;

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function AppLock() {
  const on = useSyncExternalStore(subscribe, () => locked);
  // Turning the lock off in another window also releases this one.
  useEffect(() => subscribePreferences(() => !canLock() && setLocked(false)), []);
  return on ? <LockScreen /> : null;
}

function LockScreen() {
  const ref = useRef<HTMLDialogElement>(null);
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [checking, setChecking] = useState(false);
  const [until, setUntil] = useState(0);
  const tries = useRef(0);
  const waiting = until > 0;

  // A modal dialog makes everything else inert and sits above any dialog already open.
  useEffect(() => {
    const el = ref.current;
    if (el && !el.open) el.showModal();
    return () => el?.close();
  }, []);

  useEffect(() => {
    if (!until) return;
    const t = window.setTimeout(() => {
      setUntil(0);
      setError('');
    }, until - Date.now());
    return () => window.clearTimeout(t);
  }, [until]);

  const submit = async () => {
    if (pin.length < 4 || checking || waiting) return;
    setChecking(true);
    try {
      if (await verifyAppLockPin(pin)) return setLocked(false);
      tries.current++;
      if (tries.current >= MAX_TRIES) {
        tries.current = 0;
        setUntil(Date.now() + COOLDOWN_MS);
        setError(`Demasiados intentos. Espera ${COOLDOWN_MS / 1000} segundos.`);
      } else {
        setError('PIN incorrecto');
      }
    } catch {
      setError('No se pudo comprobar el PIN');
    } finally {
      setPin('');
      setChecking(false);
    }
  };

  const type = (d: string) => {
    if (waiting || checking) return;
    setError('');
    setPin((p) => (p.length < 8 ? p + d : p));
  };

  const key =
    'flex size-[72px] items-center justify-center rounded-full text-[26px] text-[var(--md-on-surface)] transition-colors active:bg-[var(--md-primary-container)] disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-[var(--md-primary)]';

  return (
    <dialog
      ref={ref}
      aria-label="Kaniyomi está bloqueado"
      onCancel={(e) => e.preventDefault()}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Escape') e.preventDefault();
        else if (/^\d$/.test(e.key)) type(e.key);
        else if (e.key === 'Backspace') setPin((p) => p.slice(0, -1));
        else if (e.key === 'Enter') {
          e.preventDefault();
          void submit();
        }
      }}
      className="m-0 h-dvh max-h-none w-screen max-w-none flex-col items-center justify-center gap-7 overflow-y-auto bg-[var(--md-surface)] p-6 text-[var(--md-on-surface)] open:flex"
    >
      <CrabMark alt="Kaniyomi" className="size-16" />
      <div className="flex flex-col items-center gap-1 text-center">
        <span className="flex items-center gap-2 text-[22px]">
          <LockKeyhole size={20} className="text-[var(--md-primary)]" /> Introduce tu PIN
        </span>
        <span role="alert" className="min-h-5 text-[14px] text-[var(--md-error)]">
          {error}
        </span>
      </div>
      <div className="flex h-4 gap-3" role="status" aria-label={`${pin.length} dígitos introducidos`}>
        {Array.from({ length: Math.max(4, pin.length) }, (_, i) => (
          <span key={i} className={cn('size-3.5 rounded-full border-2 border-[var(--md-primary)]', i < pin.length && 'bg-[var(--md-primary)]')} />
        ))}
      </div>
      <div className="grid grid-cols-3 gap-3">
        {['1', '2', '3', '4', '5', '6', '7', '8', '9'].map((d) => (
          <button key={d} type="button" disabled={waiting} onClick={() => type(d)} className={cn(key, 'bg-[var(--md-surface-container-high)]')}>
            {d}
          </button>
        ))}
        <button type="button" aria-label="Borrar" disabled={waiting || !pin} onClick={() => setPin((p) => p.slice(0, -1))} className={key}>
          <Delete size={24} />
        </button>
        <button type="button" disabled={waiting} onClick={() => type('0')} className={cn(key, 'bg-[var(--md-surface-container-high)]')}>
          0
        </button>
        <button type="button" disabled={waiting || checking || pin.length < 4} onClick={() => void submit()} className={cn(key, 'bg-[var(--md-primary)] text-[16px] font-medium text-[var(--md-on-primary)]')}>
          OK
        </button>
      </div>
    </dialog>
  );
}
