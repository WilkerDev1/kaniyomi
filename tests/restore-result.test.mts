/** The end of a restore, and errors in words anybody understands. */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { restoreOutcome, countedRows } = await import('../src/views/settings/restoreResult.ts');
const { plainReason, plainSentence, plainSentences, withReason } = await import('../src/lib/plainErrors.ts');

const result = (over: object = {}) => ({ rows: [['Mangas', '1']] as Array<[string, string]>, warnings: [] as string[], titles: 1, skippedTitles: 0, skippedItems: 0, ...over });
const zero = [['Mangas', '0'], ['Capítulos con progreso', '0']];

test('title of the end of a restore', () => {
  assert.equal(restoreOutcome(result()), 'complete');
  assert.equal(restoreOutcome(result({ skippedItems: 1 })), 'warned');
  assert.equal(restoreOutcome(result({ warnings: ['x'] })), 'warned', 'a warning alone counts, in both kinds of copy');
  assert.equal(restoreOutcome(result({ titles: 0, rows: zero, skippedTitles: 3 })), 'none');
  assert.equal(restoreOutcome(result({ titles: 0, rows: [['Categorías', '2']], skippedTitles: 3 })), 'none', 'categories are not titles');
  assert.equal(restoreOutcome(result({ titles: 0, rows: [...zero, ['Preferencias', 'No incluidas']] })), 'none', 'an empty copy');
  assert.equal(restoreOutcome(result({ titles: 0, rows: [...zero, ['Preferencias', 'Restauradas']] })), 'complete', 'a copy of preferences only');
  assert.deepEqual(countedRows({ rows: [['Mangas', '0'], ['Categorías', '2']] }), [['Categorías', '2']]);
});

test('a sentence for people is shown as it is, without its technical tail', () => {
  assert.equal(plainReason(new Error('El archivo está dañado o no es un JSON válido.')), 'El archivo está dañado o no es un JSON válido');
  assert.equal(plainReason('Error: Este archivo no parece un respaldo de Kaniyomi.'), 'Este archivo no parece un respaldo de Kaniyomi');
  assert.equal(plainReason('La base de datos de Kaniyomi no se pudo leer, así que no se restauró nada. (Database error: disk I/O error)'), 'La base de datos de Kaniyomi no se pudo leer, así que no se restauró nada');
  assert.equal(plainReason('No se pudo abrir la carpeta: os error 13: Permission denied'), 'No se pudo abrir la carpeta');
  assert.equal(plainReason('No se pudieron leer 2 fuentes de la copia'), 'No se pudieron leer 2 fuentes de la copia');
  assert.equal(plainReason('«The Name of the Wind» no está en la nueva fuente'), '«The Name of the Wind» no está en la nueva fuente');
});

test('technical English never reaches the user', () => {
  const technical = [
    'Database error: database is locked',
    'Invalid backup file: corrupt gzip data (invalid gzip header)',
    'Skipped an unreadable manga source entry: varint too long',
    'No space left on device (os error 28)',
    'Permission denied (os error 13)',
    "Cannot read properties of undefined (reading 'map')",
    'something odd happened',
    'fetch failed',
    '«La casa de papel» could not be saved: UNIQUE constraint failed: library.media_id',
  ];
  for (const text of technical) {
    const shown = plainSentence(new Error(text), 'no se pudo leer la copia');
    assert.match(shown, /^[A-ZÁÉÍÓÚ].*\.$/, text);
    assert.doesNotMatch(shown, /\b(?:os |error|invalid|database|failed|denied|undefined|skipped|odd)/i, text);
  }
  assert.equal(withReason('No se pudo exportar', new Error('No space left on device (os error 28)')), 'No se pudo exportar: no queda espacio en el dispositivo');
  assert.equal(withReason('No se pudo exportar', new Error('something odd happened')), 'No se pudo exportar');
});

test('warnings of the core: technical ones are told once', () => {
  assert.deepEqual(plainSentences(['Skipped an unreadable category entry: x', 'Skipped an unreadable source entry: y', '1 repositorio no se pudo añadir.'], 'Una parte de la copia no se pudo leer'), [
    'Una parte de la copia no se pudo leer.',
    '1 repositorio no se pudo añadir.',
  ]);
});

test('what the core already says in Spanish is not touched', () => {
  const said = [
    'Tiene datos que no son válidos',
    'La copia no guarda su dirección',
    '1 capítulo con datos dañados',
    'No se pudo leer: está dañada en la copia',
    'Las 24 obras de la copia están dañadas, así que no se restauró nada',
    'El archivo está incompleto o dañado: puede que la copia o la descarga no terminara. No se cambió nada en tu biblioteca',
    'La base de datos está ocupada. Vuelve a intentarlo dentro de un momento',
    'Este archivo no es una copia de Aniyomi, Mihon ni Tachiyomi',
    '1 obra no tenía nombre en la copia. Ahora se llama «soft-9»',
    '3 obras ya estaban en otra categoría y siguen en ella',
    '2 seguimientos son de servicios que Kaniyomi no tiene',
  ];
  for (const text of said) assert.equal(plainSentence(text, 'otra cosa'), `${text}.`);
  assert.equal(withReason('No se pudo guardar', 'La base de datos está dañada'), 'No se pudo guardar: la base de datos está dañada');
});
