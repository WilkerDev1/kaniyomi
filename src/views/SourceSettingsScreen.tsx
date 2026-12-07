/**
 * Settings that a Mihon/Aniyomi extension declares for one of its sources (`setupPreferenceScreen`).
 *
 * The extension's own code decides what each change does: it can refuse a value, or enable, rewrite
 * and hide other rows, even a while later (a login that finishes). Every answer brings all the rows.
 *
 * Covers its nearest positioned ancestor, which should be the root of the view.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import type { ExtensionMeta, SourcePreference, SourcePreferenceOption, SourcePreferenceValue } from '@shared/types';
import { useApp } from '@/context/AppContext';
import { api, errorMessage } from '@/lib/api';
import { cn } from '@/lib/cn';
import { isTypingTarget } from '@/lib/hooks';
import { preferenceSummary, visiblePreferences } from '@/lib/sourceSettings';
import { IconCheck, M3Dialog, M3KaomojiEmpty, M3ListItem, M3SectionHeader, m3Ripple } from '@/components/m3';
import { ErrorState, Spinner } from '@/components/ui';
import { langName, M3TopBar } from './ExtensionsView';
import { fieldCls, SliderRow } from './settings/kit';

/** How long after a change the extension may still be working on it, and how often to look. */
const WATCH_MS = 30_000;
const WATCH_EVERY_MS = 1_500;

type PreferenceOf<T extends SourcePreference['type']> = Extract<SourcePreference, { type: T }>;
/** Resolves to why the value was not saved, or null when it was. */
type Save = (value: SourcePreferenceValue) => Promise<string | null>;

export function SourceSettingsScreen({ source, onClose }: { source: ExtensionMeta; onClose: (changed: boolean) => void }) {
  const { refreshExtensions, toast, detail } = useApp();
  const [prefs, setPrefs] = useState<SourcePreference[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dialogId, setDialogId] = useState<string | null>(null);
  const [watch, setWatch] = useState(0);
  const rootRef = useRef<HTMLDivElement>(null);
  /** Something was sent, so the source may no longer be the one in the extension list. */
  const changed = useRef(false);
  const saving = useRef(false);
  /** Grows with every change: an answer to an earlier question is out of date. */
  const version = useRef(0);

  const load = useCallback(async () => {
    const asked = ++version.current;
    setError(null);
    try {
      const next = await api().getSourcePreferences(source.id);
      if (asked === version.current) setPrefs(next);
    } catch (err) {
      if (asked === version.current) setError(errorMessage(err));
    }
  }, [source.id]);

  useEffect(() => {
    void load();
    return () => {
      version.current++;
    };
  }, [load]);

  // A source can change its name, its site or how many it is with its settings.
  useEffect(
    () => () => {
      if (changed.current) void refreshExtensions();
    },
    [refreshExtensions],
  );

  useEffect(() => {
    if (!watch) return;
    const until = Date.now() + WATCH_MS;
    const timer = window.setInterval(() => {
      if (Date.now() > until) window.clearInterval(timer);
      else if (!saving.current && !document.hidden) {
        const asked = version.current;
        api()
          .getSourcePreferences(source.id, true)
          .then((next) => asked === version.current && setPrefs(next))
          .catch(() => {
            /* The rows on screen are still the last known ones. */
          });
      }
    }, WATCH_EVERY_MS);
    return () => window.clearInterval(timer);
  }, [watch, source.id]);

  const save = async (id: string, value: SourcePreferenceValue): Promise<string | null> => {
    if (saving.current) return 'Espera a que se guarde el cambio anterior.';
    saving.current = true;
    changed.current = true;
    const asked = ++version.current;
    try {
      const result = await api().setSourcePreference(source.id, id, value);
      if (asked === version.current) {
        setPrefs(result.preferences);
        setWatch((n) => n + 1);
      }
      return result.accepted ? null : (result.message ?? 'La extensión no aceptó este valor.');
    } catch (err) {
      return errorMessage(err);
    } finally {
      saving.current = false;
    }
  };
  /** For the rows without a dialog, where there is no other place for the reason. */
  const saveRow = async (id: string, value: SourcePreferenceValue) => {
    const problem = await save(id, value);
    if (problem) toast(problem, 'error');
  };

  const close = () => onClose(changed.current);

  // Escape walks back like the arrow. Dialogs and the detail screen take it first.
  useEffect(() => {
    if (dialogId !== null || detail) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || isTypingTarget(e.target) || !rootRef.current?.offsetParent) return;
      e.preventDefault();
      onClose(changed.current);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [dialogId, detail, onClose]);

  const rows = prefs && visiblePreferences(prefs);
  const open = rows?.find((p) => p.id === dialogId && p.enabled);
  const dialog = { onClose: () => setDialogId(null), onSave: (value: SourcePreferenceValue) => save(dialogId!, value) };

  return (
    <div ref={rootRef} className="absolute inset-0 z-[8] flex flex-col bg-(--md-surface)">
      <M3TopBar title={source.name} subtitle={`Ajustes de la fuente · ${langName(source.lang)}`} onBack={close} />
      <div className="k-scroll min-h-0 flex-1 overflow-y-auto">
        {error ? (
          <div className="p-4">
            <ErrorState message={error} onRetry={() => void load()} />
          </div>
        ) : !rows ? (
          <div className="flex justify-center py-16">
            <Spinner />
          </div>
        ) : rows.length === 0 ? (
          <M3KaomojiEmpty message="Esta fuente no tiene nada que ajustar." />
        ) : (
          <div className="mx-auto w-full max-w-[920px] pb-10">
            {rows.map((pref) => (
              <PreferenceRow key={pref.id} pref={pref} onOpen={() => setDialogId(pref.id)} onSave={(value) => void saveRow(pref.id, value)} />
            ))}
          </div>
        )}
      </div>
      {open?.type === 'text' && <TextPreferenceDialog key={open.id} pref={open} {...dialog} />}
      {open?.type === 'list' && <ListPreferenceDialog key={open.id} pref={open} {...dialog} />}
      {open?.type === 'multi' && <MultiPreferenceDialog key={open.id} pref={open} {...dialog} />}
    </div>
  );
}

/* ───────────── Rows ───────────── */

function PreferenceRow({ pref, onOpen, onSave }: { pref: SourcePreference; onOpen: () => void; onSave: (value: SourcePreferenceValue) => void }) {
  const summary = preferenceSummary(pref);
  // Some extensions only fill in one of the two lines.
  const row = { title: pref.title ?? summary, subtitle: pref.title ? summary : undefined, wrap: true, disabled: !pref.enabled };
  switch (pref.type) {
    case 'category':
      return <M3SectionHeader>{row.title}</M3SectionHeader>;
    case 'switch':
    case 'checkbox':
      return <M3ListItem {...row} checked={pref.value} onCheckedChange={onSave} />;
    case 'slider':
      return <SliderPreferenceRow pref={pref} onSave={onSave} />;
    case 'action':
      return <M3ListItem {...row} onClick={() => onSave(null)} />;
    case 'text':
    case 'list':
    case 'multi':
      return <M3ListItem {...row} onClick={onOpen} />;
    case 'info':
      return <M3ListItem {...row} />;
    case 'unsupported':
      return <M3ListItem {...row} disabled />;
  }
}

function SliderPreferenceRow({ pref, onSave }: { pref: PreferenceOf<'slider'>; onSave: (value: number) => void }) {
  const [draft, setDraft] = useState<number | null>(null);
  // Saved once it rests: the extension does not need every step on the way.
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const change = (value: number) => {
    setDraft(value);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => {
      onSave(value);
      setDraft(null);
    }, 300);
  };
  return (
    <fieldset disabled={!pref.enabled} className="m-0 min-w-0 border-0 p-0 disabled:opacity-38">
      <SliderRow title={pref.title ?? ''} subtitle={pref.summary} value={draft ?? pref.value} min={pref.min} max={pref.max} step={pref.step} format={String} onChange={change} />
    </fieldset>
  );
}

/* ───────────── Dialogs ───────────── */

/** Closes once the extension accepts the value; until then the dialog stays, with the reason. */
function useSave(onSave: Save, onClose: () => void) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const submit = async (value: SourcePreferenceValue) => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    const reason = await onSave(value);
    if (!mounted.current) return;
    setBusy(false);
    if (reason) setProblem(reason);
    else onClose();
  };
  return { busy, problem, setProblem, submit };
}

function DialogMessage({ children }: { children?: ReactNode }) {
  return children ? <p className="break-words whitespace-pre-line">{children}</p> : null;
}

function Problem({ children }: { children: string | null }) {
  const ref = useRef<HTMLParagraphElement>(null);
  // With the keyboard open there may be no room left for it under the field.
  useEffect(() => {
    if (children) ref.current?.scrollIntoView({ block: 'nearest' });
  }, [children]);
  return (
    children && (
      <p ref={ref} role="alert" className="text-[13px] leading-[18px] break-words text-md-error">
        {children}
      </p>
    )
  );
}

const INPUT_MODE = { text: 'text', password: 'text', url: 'url', email: 'email', number: 'numeric', decimal: 'decimal', multiline: 'text' } as const;

function TextPreferenceDialog({ pref, onClose, onSave }: { pref: PreferenceOf<'text'>; onClose: () => void; onSave: Save }) {
  const [draft, setDraft] = useState(pref.value);
  const [reveal, setReveal] = useState(false);
  const { busy, problem, setProblem, submit } = useSave(onSave, onClose);
  const title = pref.dialogTitle ?? pref.title ?? 'Editar ajuste';
  const secret = pref.input === 'password';
  // Not every extension that takes several lines says so, and an `input` would join them.
  const multiline = pref.input === 'multiline' || (pref.input === 'text' && pref.value.includes('\n'));
  const field = {
    value: draft,
    placeholder: pref.hint,
    'aria-label': title,
    'aria-invalid': Boolean(problem),
    inputMode: INPUT_MODE[pref.input],
    // `new-password`: the browser must not offer the passwords of other sites.
    autoComplete: secret ? 'new-password' : 'off',
    autoCapitalize: 'off',
    autoCorrect: 'off',
    autoFocus: true,
    spellCheck: false,
    onChange: (e: { target: { value: string } }) => {
      setDraft(e.target.value);
      setProblem(null);
    },
  } as const;
  return (
    <M3Dialog
      open
      onClose={onClose}
      title={title}
      actions={[
        ...(pref.defaultValue !== undefined && draft !== pref.defaultValue && pref.defaultValue !== ''
          ? [{ label: 'Restablecer', onClick: () => setDraft(pref.defaultValue!), disabled: busy }]
          : []),
        { label: 'Cancelar', onClick: onClose },
        { label: 'Guardar', onClick: () => void submit(draft), disabled: busy },
      ]}
    >
      <form
        className="flex flex-col gap-3 pt-1"
        onSubmit={(e) => {
          e.preventDefault();
          void submit(draft);
        }}
      >
        <DialogMessage>{pref.dialogMessage}</DialogMessage>
        {multiline ? (
          <textarea {...field} rows={6} className={cn(fieldCls, 'k-scroll resize-none')} />
        ) : (
          <input {...field} type={secret && !reveal ? 'password' : 'text'} enterKeyHint="done" className={fieldCls} />
        )}
        <Problem>{problem}</Problem>
        {secret && (
          <label className="flex min-h-12 items-center gap-3 text-md-on-surface">
            <input type="checkbox" className="peer sr-only" checked={reveal} onChange={(e) => setReveal(e.target.checked)} />
            <CheckBox checked={reveal} />
            Mostrar
          </label>
        )}
      </form>
    </M3Dialog>
  );
}

function ListPreferenceDialog({ pref, onClose, onSave }: { pref: PreferenceOf<'list'>; onClose: () => void; onSave: Save }) {
  const { busy, problem, submit } = useSave(onSave, onClose);
  const title = pref.dialogTitle ?? pref.title ?? 'Elegir';
  return (
    <M3Dialog open flush onClose={onClose} title={title} actions={[{ label: 'Cancelar', onClick: onClose }]}>
      <OptionNotes message={pref.dialogMessage} problem={problem} empty={pref.options.length === 0} />
      <div role="radiogroup" aria-label={title}>
        {pref.options.map((o) => {
          const on = o.value === pref.value;
          return (
            <OptionRow key={o.value} option={o} role="radio" checked={on} disabled={busy} autoFocus={on} onClick={() => (on ? onClose() : void submit(o.value))}>
              <span aria-hidden className={cn('flex size-5 shrink-0 items-center justify-center rounded-full border-2', on ? 'border-md-primary' : 'border-md-on-surface-variant')}>
                {on && <span className="size-2.5 rounded-full bg-md-primary" />}
              </span>
            </OptionRow>
          );
        })}
      </div>
    </M3Dialog>
  );
}

function MultiPreferenceDialog({ pref, onClose, onSave }: { pref: PreferenceOf<'multi'>; onClose: () => void; onSave: Save }) {
  const [draft, setDraft] = useState(pref.value);
  const { busy, problem, submit } = useSave(onSave, onClose);
  const title = pref.dialogTitle ?? pref.title ?? 'Elegir';
  return (
    <M3Dialog
      open
      flush
      onClose={onClose}
      title={title}
      actions={[
        { label: 'Cancelar', onClick: onClose },
        { label: 'Guardar', onClick: () => void submit(draft), disabled: busy },
      ]}
    >
      <OptionNotes message={pref.dialogMessage} problem={problem} empty={pref.options.length === 0} />
      <div role="group" aria-label={title}>
        {pref.options.map((o) => {
          const on = draft.includes(o.value);
          return (
            <OptionRow key={o.value} option={o} role="checkbox" checked={on} disabled={busy} onClick={() => setDraft(on ? draft.filter((v) => v !== o.value) : [...draft, o.value])}>
              <CheckBox checked={on} />
            </OptionRow>
          );
        })}
      </div>
    </M3Dialog>
  );
}

function OptionNotes({ message, problem, empty }: { message?: string; problem: string | null; empty: boolean }) {
  if (!message && !problem && !empty) return null;
  return (
    <div className="flex flex-col gap-2 px-6 pb-3">
      <DialogMessage>{message}</DialogMessage>
      {empty && <p>La extensión todavía no ofrece ninguna opción.</p>}
      <Problem>{problem}</Problem>
    </div>
  );
}

function OptionRow({
  option,
  role,
  checked,
  disabled,
  autoFocus,
  onClick,
  children,
}: {
  option: SourcePreferenceOption;
  role: 'radio' | 'checkbox';
  checked: boolean;
  disabled: boolean;
  autoFocus?: boolean;
  onClick: () => void;
  /** The radio or checkbox mark. */
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role={role}
      aria-checked={checked}
      disabled={disabled}
      autoFocus={autoFocus}
      onPointerDown={m3Ripple}
      onClick={onClick}
      className="m3-state-layer flex min-h-12 w-full items-center gap-4 px-6 py-2 text-left text-body-large text-md-on-surface focus-visible:-outline-offset-2"
    >
      {children}
      <span className="min-w-0 flex-1 break-words">{option.label}</span>
    </button>
  );
}

function CheckBox({ checked }: { checked: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        'flex size-[18px] shrink-0 items-center justify-center rounded-[2px] border-2 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-md-primary',
        checked ? 'border-md-primary bg-md-primary text-md-on-primary' : 'border-md-on-surface-variant',
      )}
    >
      {checked && <IconCheck size={16} />}
    </span>
  );
}
