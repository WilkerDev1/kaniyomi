/** What the user reads when a sync cannot reach the server, or when extensions are missing. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Module from 'node:module';
import { classifyError as codeOf } from '../src/lib/diagnostics.ts';
import { DEFAULT_SYNC_SERVER_URL, LAN_SYNC_SERVER_URL, PLAIN_HTTP_NAMES, noAnswer, plainHttpBlocked } from '../src/lib/socialClient.ts';
import { classifyError } from '../src/lib/sourceHealth.ts';
import { reconcileSyncState, type MissingExtensionIntervention } from '../src/lib/syncResolver.ts';

// The screens import pictures, which only Vite understands.
(Module as unknown as { _extensions: Record<string, (m: { exports: unknown }, file: string) => void> })._extensions['.svg'] = (m, path) => {
  m.exports = path;
};
const { describe } = await import('../src/components/SyncInterventionModal.tsx');

test('nobody answers: the network, a slow server and an address are told apart, in plain words', () => {
  const said = {
    'network.offline': noAnswer(DEFAULT_SYNC_SERVER_URL, false, true),
    'network.timeout': noAnswer(DEFAULT_SYNC_SERVER_URL, true, false),
    'network.connection': noAnswer(DEFAULT_SYNC_SERVER_URL, false, false),
  };
  for (const [code, text] of Object.entries(said)) {
    assert.doesNotMatch(text, /https?:|kaniyomi-sync|URL|naski/);
    // The log and the rest of the app tell them by their words.
    assert.equal(codeOf(text), code);
    assert.equal(classifyError(text).kind, 'network');
  }
  assert.equal(new Set(Object.values(said)).size, 3);
  // Whoever chose the address is told to look at it; without a network there is no reason to.
  assert.match(noAnswer('http://10.0.2.2:18787', false, false), /^No se pudo conectar con 10\.0\.2\.2:18787\. Revisa que la dirección/);
  assert.equal(noAnswer('http://10.0.2.2:18787', false, true), said['network.offline']);
});

test('the plain addresses the Android app allows are those of its network rules', () => {
  const xml = readFileSync(new URL('../src-tauri/android-plugin/android/src/main/res/xml/kaniyomi_network_security.xml', import.meta.url), 'utf8');
  assert.deepEqual([...xml.matchAll(/<domain [^>]*>([^<]+)</g)].map((m) => m[1]), PLAIN_HTTP_NAMES);
  for (const url of [LAN_SYNC_SERVER_URL, 'http://casa.local:8787', 'https://192.168.1.5', DEFAULT_SYNC_SERVER_URL]) assert.equal(plainHttpBlocked(url, true), false, url);
  for (const url of ['http://192.168.1.5:8787', 'http://example.com', 'http://notlocal']) assert.equal(plainHttpBlocked(url, true), true, url);
  assert.equal(plainHttpBlocked('http://192.168.1.5:8787', false), false, 'a computer allows it');
});

/** The notice for `names` sources of a backup; an empty name is one that the backup did not give. */
function notice(names: string[]): MissingExtensionIntervention {
  const library = names.map((_, i) => ({
    mediaId: `backup:${i}::/m`, sourceId: `backup:${i}`, type: 'manga' as const, url: '/m', title: `T${i}`, category: 'Default', addedAt: 1, lastUpdatedAt: 1,
  }));
  const backupNames = Object.fromEntries(names.flatMap((name, i) => (name ? [[`backup:${i}`, name]] : [])));
  const { interventions } = reconcileSyncState({ library, progress: [] }, { library: [], progress: [] }, {
    lastSyncAt: 0, installedExtensions: [{ id: 'mangadex-es' }] as never, context: { isAndroid: true, suwayomiEnabled: false, backupNames } as never,
  });
  return interventions.find((i): i is MissingExtensionIntervention => i.kind === 'missing-extension')!;
}

test('missing extensions: the names and «más» add up to the number, also with sources that have no name', () => {
  const seven = notice(['MangaOni', 'Olympus', 'A', 'B', 'C', 'D', '']);
  assert.equal(seven.extensionName, '7 extensiones');
  assert.match(describe(seven), /: MangaOni, Olympus y 5 más\.$/);
  assert.match(describe(notice(['MangaOni', ''])), /: MangaOni y 1 más\.$/);
  assert.match(describe(notice(['MangaOni', 'Olympus'])), /: MangaOni y Olympus\.$/);
  assert.match(describe(notice(['', ''])), /las usan\.$/);
});
