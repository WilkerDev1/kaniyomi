/** «Exportar → Lista de biblioteca»: JSON, CSV or plain text. */
import type { LibraryEntry } from '@shared/types';
import { statusLabel, typeLabel } from '@/lib/format';

export type ExportFormat = 'csv' | 'json' | 'txt';
export type ExportColumn = 'type' | 'author' | 'status' | 'category' | 'source' | 'url' | 'addedAt';

/** The title is always exported. */
export const EXPORT_COLUMNS: Array<{ id: ExportColumn; label: string }> = [
  { id: 'type', label: 'Tipo' },
  { id: 'author', label: 'Autor' },
  { id: 'status', label: 'Estado' },
  { id: 'category', label: 'Categoría' },
  { id: 'source', label: 'Fuente' },
  { id: 'url', label: 'Enlace' },
  { id: 'addedAt', label: 'Fecha de alta' },
];

export const EXPORT_MIME: Record<ExportFormat, string> = { csv: 'text/csv', json: 'application/json', txt: 'text/plain' };

function cell(e: LibraryEntry, column: ExportColumn, sourceName: (id: string) => string): string {
  switch (column) {
    case 'type':
      return typeLabel(e.type);
    case 'author':
      return e.author ?? '';
    case 'status':
      return e.status ? statusLabel(e.status, e.type) : '';
    case 'category':
      return e.category;
    case 'source':
      return sourceName(e.sourceId);
    case 'url':
      return e.url;
    case 'addedAt':
      return e.addedAt ? new Date(e.addedAt < 1e12 ? e.addedAt * 1000 : e.addedAt).toISOString().slice(0, 10) : '';
  }
}

/** Quotes every cell; a leading `'` stops spreadsheets from running a title as a formula. */
const csvCell = (v: string) => `"${(/^[=+\-@\t\r]/.test(v) ? `'${v}` : v).replace(/"/g, '""')}"`;

export function exportLibrary(entries: readonly LibraryEntry[], format: ExportFormat, columns: readonly ExportColumn[], sourceName: (id: string) => string): string {
  const sorted = [...entries].sort((a, b) => a.title.localeCompare(b.title, 'es'));
  const cols = EXPORT_COLUMNS.filter((c) => columns.includes(c.id));
  if (format === 'json') {
    return `${JSON.stringify(
      sorted.map((e) => ({ title: e.title, ...Object.fromEntries(cols.map((c) => [c.id, c.id === 'type' ? e.type : cell(e, c.id, sourceName)])) })),
      null,
      2,
    )}\n`;
  }
  if (format === 'csv') {
    const rows = [['Título', ...cols.map((c) => c.label)], ...sorted.map((e) => [e.title, ...cols.map((c) => cell(e, c.id, sourceName))])];
    // The BOM makes Excel read the accents as UTF-8.
    return `﻿${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
  }
  return sorted.map((e) => [e.title, ...cols.map((c) => cell(e, c.id, sourceName)).filter(Boolean)].join(' · ')).join('\n') + (sorted.length ? '\n' : '');
}
