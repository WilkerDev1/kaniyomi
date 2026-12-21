/** Saves a file outside the app: Android asks where with its own picker, elsewhere it is a download. */
import { api, hasDesktopBridge } from './api';

export function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => {
      const url = String(r.result);
      resolve(url.slice(url.indexOf(',') + 1));
    };
    r.onerror = () => reject(r.error ?? new Error('No se pudo leer el archivo'));
    r.readAsDataURL(blob);
  });
}

/** Android's webview ignores downloads, without an error. */
export const asksWhereToSave = (): boolean => hasDesktopBridge() && /android/i.test(navigator.userAgent);

/** False when the user closed the picker without saving. Throws when it could not be written. */
export async function saveFile(blob: Blob, fileName: string): Promise<boolean> {
  // Without a type that Android knows it would add another ending to `.tachibk` and `.lua`.
  const mime = /\.(json|csv|txt)$/i.test(fileName) ? blob.type.split(';')[0] : 'application/octet-stream';
  if (asksWhereToSave()) return api().saveFile(fileName, mime || 'application/octet-stream', await blobToBase64(blob));
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return true;
}

export const saveText = (text: string, fileName: string, type = 'text/plain'): Promise<boolean> =>
  saveFile(new Blob([text], { type: `${type};charset=utf-8` }), fileName);
