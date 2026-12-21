/**
 * What the page that takes the place of a dead one says and offers (`src/lib/pageRecovery.ts`), and that every
 * build has the handler without which Android would close the app instead. `npx tsx tests/page-recovery.test.mts`
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProgressEntry } from '../shared/types';

const store = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    key: (i: number) => [...store.keys()][i] ?? null,
    get length() {
      return store.size;
    },
  },
});

const { leftHalfway, noteDoing, recoveryNotice } = await import('../src/lib/pageRecovery');

const row = (type: 'manga' | 'anime') => ({ mediaId: 's::/m', type }) as ProgressEntry;

// Only what was open when it died.
assert.deepEqual(leftHalfway(), { media: undefined, sync: false });
noteDoing({ media: 's::/m', sync: false });
assert.equal(leftHalfway().media, 's::/m');
noteDoing({ sync: true });
assert.deepEqual(leftHalfway(), { media: undefined, sync: true });
noteDoing({});
assert.equal(store.size, 0, 'nothing is left behind once everything is closed');
store.set('kaniyomi:page.doing', '{broken');
assert.deepEqual(leftHalfway(), {});

// Reading comes first; the sync that repeats by itself has nothing to offer.
assert.equal(recoveryNotice({ media: 's::/m', sync: true }, row('manga'), false).action?.label, 'Seguir leyendo');
assert.equal(recoveryNotice({ media: 's::/m' }, row('anime'), false).action?.label, 'Seguir viendo');
assert.equal(recoveryNotice({ sync: true }, undefined, false).action?.does, 'sync');
assert.equal(recoveryNotice({ sync: true }, undefined, true).action, undefined);
assert.equal(recoveryNotice({ media: 's::/m' }, undefined, false).action, undefined, 'opened, but nothing was saved yet');

// wry writes the class while it compiles: in this file, not in the generated project, it survives a clean build.
const root = join(import.meta.dirname, '..');
const config = readFileSync(join(root, '.cargo/config.toml'), 'utf8');
assert.match(config, /^WRY_RUSTWEBVIEWCLIENT_CLASS_EXTENSION = """[^"]*override fun onRenderProcessGone\([^"]*installer\.PageProcess\.gone\(view, detail\)\n"""$/m);
const kotlin = readFileSync(join(root, 'src-tauri/android-plugin/android/src/main/java/com/ishiroart/kaniyomi/installer/PageProcess.kt'), 'utf8');
assert.match(kotlin, /^object PageProcess[\s\S]*fun gone\(view: WebView, detail: RenderProcessGoneDetail\): Boolean/m);

console.log('page-recovery: ok');
