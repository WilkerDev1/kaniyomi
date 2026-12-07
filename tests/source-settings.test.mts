import test from 'node:test';
import assert from 'node:assert/strict';
import type { SourcePreference } from '../shared/types.ts';
import { needsSettings, preferenceSummary, visiblePreferences } from '../src/lib/sourceSettings.ts';

test('errors of a source that is not configured lead to its settings', () => {
  for (const message of [
    'La extensión falló: Set your server address in the extension settings',
    'La extensión falló: Set your server address, username and password in the extension settings',
    'La extensión falló: Jellyfin login failed, check your username and password',
    'La extensión falló: Please login in extension settings',
    'La extensión falló: Select library in extension settings',
    "La extensión falló: Expected URL scheme 'http' or 'https' but no scheme was found for /Items",
    'La extensión falló: no protocol: /api/v1/series',
    'La extensión falló: Invalid URL host: ""',
    'No se pudo conectar con el sitio: Failed to connect to /127.0.0.1:443',
    'La extensión falló: Base URL is not set',
    'La extensión falló: baseUrl is empty',
    'La extensión falló: Missing host',
    'Falta la dirección del servidor',
    'Kaniyomi no se conecta a direcciones http://, que viajan sin cifrar. Si es tu propio servidor, pon su dirección https:// en los ajustes de la fuente',
  ]) {
    assert.ok(needsSettings(message), message);
  }
});

test('other errors do not', () => {
  for (const message of [
    '',
    null,
    'El sitio respondió con un error HTTP 500',
    'El sitio bloqueó la petición (HTTP 403), posiblemente por Cloudflare',
    'El sitio tardó demasiado en responder',
    'No se pudo encontrar el sitio. Revisa tu conexión (Unable to resolve host "jelly.invalid": No address associated with hostname)',
    'No se pudo conectar con el sitio: Failed to connect to server.example/10.0.0.1:443',
    'La extensión falló: Index 0 out of bounds for length 0',
    'La extensión falló: Internal server error, missing title',
  ]) {
    assert.ok(!needsSettings(message), String(message));
  }
});

const base = { enabled: true, visible: true };
const options = [
  { value: 'es', label: 'Español' },
  { value: 'en', label: 'English' },
];

test('a choice without a summary shows what is chosen', () => {
  const list: SourcePreference = { ...base, id: 'l', type: 'list', title: 'Idioma', value: 'en', options };
  assert.equal(preferenceSummary(list), 'English');
  assert.equal(preferenceSummary({ ...list, summary: 'Del audio' }), 'Del audio');
  assert.equal(preferenceSummary({ ...list, value: undefined }), undefined);
  assert.equal(preferenceSummary({ ...base, id: 'm', type: 'multi', title: 'Idiomas', value: ['en', 'es', 'gone'], options }), 'Español, English');
  // It may be a password.
  assert.equal(preferenceSummary({ ...base, id: 't', type: 'text', title: 'Clave', value: 'secret', input: 'text' }), undefined);
});

test('hidden rows and empty groups are not drawn', () => {
  const row = (id: string, type: 'category' | 'info', extra = {}): SourcePreference => ({ ...base, id, type, title: id, ...extra });
  const rows = visiblePreferences([
    row('empty', 'category'),
    row('account', 'category'),
    row('hidden', 'info', { visible: false }),
    row('login', 'info'),
    row('untitled', 'category', { title: undefined }),
    row('more', 'info'),
    row('last', 'category'),
  ]);
  assert.deepEqual(rows.map((r) => r.id), ['account', 'login', 'more']);
});
