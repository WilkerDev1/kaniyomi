/** A demo source with settings for the browser preview: every type of row, and a server to configure. */
import type { ExtensionMeta, SourcePreference, SourcePreferenceChange, SourcePreferenceValue } from '@shared/types';

export const mockConfigurableSource: ExtensionMeta = {
  id: 'apk-anime::demo.anime.servidorcasero::4207',
  name: 'Servidor Casero',
  type: 'anime',
  lang: 'all',
  version: '14.3',
  baseUrl: '',
  supportsLatest: true,
  isBuiltIn: false,
  enabled: true,
  sourceOrigin: 'apk',
  apkPkg: 'demo.anime.servidorcasero',
  configurable: true,
};

const shown = { enabled: true, visible: true };
const options = (...labels: string[]) => labels.map((label) => ({ label, value: label.toLowerCase() }));
let prefs: SourcePreference[] = [
  { ...shown, id: '#0', type: 'info', title: 'Conecta tu propio servidor', summary: 'Escribe la dirección y después tu usuario y contraseña.\nLas bibliotecas aparecen al iniciar sesión.' },
  { ...shown, id: '#1', type: 'category', title: 'Servidor' },
  { ...shown, id: 'address', key: 'address', type: 'text', title: 'Dirección', summary: 'Sin configurar', dialogTitle: 'Dirección del servidor', dialogMessage: 'Con https:// y sin barra final.', value: '', defaultValue: '', input: 'url', hint: 'https://servidor.example' },
  { ...shown, id: 'username', key: 'username', type: 'text', title: 'Usuario', value: '', defaultValue: '', input: 'text' },
  { ...shown, id: 'password', key: 'password', type: 'text', title: 'Contraseña', summary: 'Sin configurar', value: '', defaultValue: '', input: 'password' },
  { ...shown, id: 'library', key: 'library', type: 'list', title: 'Biblioteca', summary: 'Inicia sesión para elegirla', enabled: false, options: [] },
  { ...shown, id: '#6', type: 'category', title: 'Reproducción' },
  { ...shown, id: 'quality', key: 'quality', type: 'list', title: 'Calidad preferida', value: '1080p', defaultValue: '1080p', options: options('1080p', '720p', '480p', '360p') },
  { ...shown, id: 'subs', key: 'subs', type: 'multi', title: 'Idiomas de subtítulos', value: ['español'], defaultValue: ['español'], options: options('Español', 'English', 'Português', 'Français', '日本語') },
  { ...shown, id: 'transcode', key: 'transcode', type: 'switch', title: 'Permitir transcodificación', summary: 'El servidor convierte los formatos que el teléfono no admite.', value: true, defaultValue: true },
  { ...shown, id: 'specials', key: 'specials', type: 'checkbox', title: 'Mostrar especiales', value: false, defaultValue: false },
  { ...shown, id: 'bitrate', key: 'bitrate', type: 'slider', title: 'Tasa máxima (Mbps)', value: 20, defaultValue: 20, min: 1, max: 60, step: 1 },
  { ...shown, id: 'regex', key: 'regex', type: 'unsupported', title: 'Editor de filtros' },
  { ...shown, id: '#13', type: 'action', title: 'Cerrar sesión' },
];

function patch(id: string, fields: object): void {
  prefs = prefs.map((p) => (p.id === id ? ({ ...p, ...fields } as SourcePreference) : p));
}
const textOf = (id: string) => prefs.find((p) => p.id === id && p.type === 'text') as Extract<SourcePreference, { type: 'text' }>;

/** Like a real server: the libraries arrive a moment after the login. */
function login(): void {
  if (!textOf('address').value || !textOf('username').value || !textOf('password').value) return;
  patch('library', { summary: 'Iniciando sesión…', enabled: false });
  setTimeout(() => patch('library', { summary: undefined, enabled: true, value: 'anime', options: options('Anime', 'Películas') }), 2_000);
}

export function assertMockConfigured(sourceId: string): void {
  if (sourceId === mockConfigurableSource.id && !textOf('address').value) {
    throw new Error('La extensión falló: Set your server address in the extension settings');
  }
}

export function getMockPreferences(sourceId: string): SourcePreference[] {
  if (sourceId !== mockConfigurableSource.id) throw new Error('La fuente no tiene ajustes');
  return structuredClone(prefs);
}

export function setMockPreference(sourceId: string, id: string, value: SourcePreferenceValue): SourcePreferenceChange {
  getMockPreferences(sourceId);
  if (id === 'address' && typeof value === 'string' && value && !URL.canParse(value)) {
    return { accepted: false, message: 'La URL no es válida', preferences: structuredClone(prefs) };
  }
  if (id === '#13') {
    patch('password', { value: '', summary: 'Sin configurar' });
    patch('library', { value: undefined, options: [], enabled: false, summary: 'Inicia sesión para elegirla' });
  } else {
    patch(id, { value });
    if (id === 'address') patch(id, { summary: value || 'Sin configurar' });
    if (id === 'username') patch(id, { summary: value || undefined });
    if (id === 'password') patch(id, { summary: value ? '••••••••' : 'Sin configurar' });
    if (id === 'address' || id === 'username' || id === 'password') login();
  }
  return { accepted: true, preferences: structuredClone(prefs) };
}
