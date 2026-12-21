/** Editor shared by «Botones personalizados» and «Editor de scripts». */
import { useState } from 'react';
import { Download, Pencil, Plus, Trash2 } from 'lucide-react';
import { withReason } from '@/lib/plainErrors';
import { customButtonsLua } from '@/lib/preferences';
import { saveText } from '@/lib/saveFile';
import { CORE_SUPPORT } from './coreSupport';
import { BarButton, ConfirmDialog, Dialog, InfoRow, SwitchTrack, TextButton, fieldCls } from './kit';
import type { SettingsCtx } from './model';

interface Entry {
  id: string;
  name: string;
  code: string;
  enabled: boolean;
}

const COPY = {
  buttons: {
    add: 'Añadir botón',
    edit: 'Editar botón',
    remove: 'Eliminar botón',
    nameLabel: 'Título',
    namePlaceholder: 'Captura de pantalla',
    codePlaceholder: 'mp.command("screenshot")',
    empty: 'No tienes botones personalizados. Pulsa «Añadir botón» para crear uno.',
    pending:
      'Kaniyomi guarda tus botones, pero el reproductor todavía no los carga por sí solo. Exporta el archivo .lua a la carpeta «scripts» de mpv y asigna una tecla en input.conf:\nF1 script-binding kaniyomi-button-1',
  },
  scripts: {
    add: 'Añadir script',
    edit: 'Editar script',
    remove: 'Eliminar script',
    nameLabel: 'Nombre del archivo',
    namePlaceholder: 'autoskip.lua',
    codePlaceholder: 'mp.register_event("file-loaded", function()\n  mp.osd_message("Kaniyomi")\nend)',
    empty: 'No tienes scripts. Pulsa «Añadir script» para crear uno.',
    pending: 'Kaniyomi guarda tus scripts, pero el reproductor todavía no los carga por sí solo. Exporta cada archivo a la carpeta «scripts» de mpv para usarlo.',
  },
} as const;

/** Scripts become files: plain name, always `.lua`. */
const fileNameOf = (name: string) => `${name.trim().replace(/\.lua$/i, '').replace(/[^\w.-]+/g, '-').replace(/^[.-]+|-+$/g, '') || 'script'}.lua`;

export function LuaList({ ctx, kind }: { ctx: SettingsCtx; kind: 'buttons' | 'scripts' }) {
  const { prefs, set } = ctx;
  const t = COPY[kind];
  const exportLua = (code: string, name: string) => 
    void saveText(code, name, 'text/x-lua').then(
      (saved) => saved && ctx.app.toast(`Archivo guardado · ${name}`, 'success'),
      (e) => ctx.app.toast(withReason('No se pudo guardar el archivo', e), 'error'),
    );
  const list: Entry[] =
    kind === 'buttons'
      ? prefs.customButtons.map((b) => ({ id: b.id, name: b.name, code: b.luaCode, enabled: b.enabled }))
      : prefs.mpvScripts.map((s) => ({ id: s.id, name: s.name, code: s.content, enabled: s.enabled }));
  const save = (next: Entry[]) =>
    kind === 'buttons'
      ? set({ customButtons: next.map(({ id, name, code, enabled }) => ({ id, name, luaCode: code, enabled })) })
      : set({ mpvScripts: next.map(({ id, name, code, enabled }) => ({ id, name, content: code, enabled })) });

  const [editing, setEditing] = useState<Entry | 'new' | null>(null);
  const [removing, setRemoving] = useState<Entry | null>(null);
  const lua = kind === 'buttons' ? customButtonsLua(prefs.customButtons) : '';

  return (
    <div className="flex flex-col gap-2 px-4 pt-2">
      {!list.length && <p className="py-10 text-center text-[14px] leading-5 text-[var(--md-on-surface-variant)]">{t.empty}</p>}
      {list.map((e) => (
        <div key={e.id} className="flex items-center gap-1 rounded-2xl bg-[var(--md-surface-container-low)] py-2 pr-2 pl-4">
          <div className="flex min-w-0 flex-1 flex-col">
            <span className="truncate text-[16px] leading-6 text-[var(--md-on-surface)]">{e.name}</span>
            <span className="truncate font-mono text-[12px] text-[var(--md-on-surface-variant)]">{e.code.trim().split('\n')[0] || '(vacío)'}</span>
          </div>
          {kind === 'scripts' && <BarButton icon={Download} size={20} label={`Exportar ${e.name}`} onClick={() => exportLua(e.code, e.name)} />}
          <BarButton icon={Pencil} size={20} label={`Editar ${e.name}`} onClick={() => setEditing(e)} />
          <BarButton icon={Trash2} size={20} label={`Eliminar ${e.name}`} onClick={() => setRemoving(e)} />
          <button
            type="button"
            role="switch"
            aria-checked={e.enabled}
            aria-label={`Activar ${e.name}`}
            onClick={() => save(list.map((x) => (x.id === e.id ? { ...x, enabled: !x.enabled } : x)))}
            className="flex h-12 items-center rounded-full px-1 focus-visible:outline-2 focus-visible:outline-[var(--md-primary)]"
          >
            <SwitchTrack checked={e.enabled} />
          </button>
        </div>
      ))}
      <div className="flex flex-wrap justify-end gap-2 pt-2">
        {lua && (
          <TextButton onClick={() => exportLua(lua, 'kaniyomi-buttons.lua')}>
            <Download size={18} /> Exportar .lua
          </TextButton>
        )}
        <button
          type="button"
          onClick={() => setEditing('new')}
          className="inline-flex h-14 items-center gap-3 rounded-2xl bg-[var(--md-primary-container)] px-5 text-[14px] font-medium text-[var(--md-on-primary-container)] shadow-md hover:opacity-90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--md-primary)]"
        >
          <Plus size={22} /> {t.add}
        </button>
      </div>
      <div className="-mx-4">
        <InfoRow>{CORE_SUPPORT.mpvScripts ? 'Se ejecutan en el reproductor nativo mpv (escritorio).' : t.pending}</InfoRow>
      </div>

      {editing && (
        <EditDialog
          kind={kind}
          entry={editing === 'new' ? null : editing}
          taken={list.filter((x) => editing === 'new' || x.id !== editing.id).map((x) => x.name.toLowerCase())}
          onClose={() => setEditing(null)}
          onSave={(name, code) =>
            save(editing === 'new' ? [...list, { id: crypto.randomUUID(), name, code, enabled: true }] : list.map((x) => (x.id === editing.id ? { ...x, name, code } : x)))
          }
        />
      )}
      {removing && (
        <ConfirmDialog title={t.remove} confirm="Eliminar" danger onClose={() => setRemoving(null)} onConfirm={() => save(list.filter((x) => x.id !== removing.id))}>
          ¿Quieres eliminar «{removing.name}»? Se perderá su código.
        </ConfirmDialog>
      )}
    </div>
  );
}

function EditDialog({
  kind,
  entry,
  taken,
  onSave,
  onClose,
}: {
  kind: 'buttons' | 'scripts';
  entry: Entry | null;
  taken: string[];
  onSave: (name: string, code: string) => void;
  onClose: () => void;
}) {
  const t = COPY[kind];
  const [name, setName] = useState(entry?.name ?? '');
  const [code, setCode] = useState(entry?.code ?? '');
  const finalName = !name.trim() ? '' : kind === 'scripts' ? fileNameOf(name) : name.trim();
  const duplicate = Boolean(finalName) && taken.includes(finalName.toLowerCase());
  return (
    <Dialog
      wide
      title={entry ? t.edit : t.add}
      onClose={onClose}
      actions={
        <>
          <TextButton onClick={onClose}>Cancelar</TextButton>
          <TextButton
            disabled={!finalName || duplicate || !code.trim()}
            onClick={() => {
              onSave(finalName, code);
              onClose();
            }}
          >
            Guardar
          </TextButton>
        </>
      }
    >
      <div className="flex flex-col gap-4 pt-1">
        <label className="flex flex-col gap-1.5">
          <span className="text-[12px] font-medium">{t.nameLabel}</span>
          <input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder={t.namePlaceholder} maxLength={80} className={fieldCls} />
          {duplicate && (
            <span role="alert" className="text-[13px] text-[var(--md-error)]">
              Ya existe «{finalName}».
            </span>
          )}
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="text-[12px] font-medium">Código Lua</span>
          <textarea
            rows={12}
            wrap="off"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            value={code}
            onChange={(e) => setCode(e.target.value)}
            placeholder={t.codePlaceholder}
            className={`${fieldCls} k-scroll resize-none font-mono text-[13px] leading-5`}
          />
        </label>
      </div>
    </Dialog>
  );
}
