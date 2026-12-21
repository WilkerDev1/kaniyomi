/** «Historial» and «Estadísticas» ask for each type apart: 600 recent manga never hide the anime. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { KaniyomiApi, MediaType, ProgressEntry } from '../shared/types.ts';
import { HISTORY_LIMIT, recentHistory } from '../src/lib/history.ts';

const entry = (type: MediaType, i: number): ProgressEntry => ({
  mediaId: `s::/${type}/${i}`, sourceId: 's', type, mediaTitle: 'T', mediaUrl: `/${type}/${i}`, itemUrl: `/${i}`, itemName: 'x', itemNumber: 1, position: 0, total: 0, completed: true, updatedAt: i,
});
const rows = [...Array.from({ length: 600 }, (_, i) => entry('manga', 1000 - i)), entry('anime', 2), entry('anime', 1)];
/** What the core does, as `a_long_history_of_one_type_never_hides_the_other` proves in `db.rs`. */
const getHistory = async (limit = 50, type?: MediaType) => rows.filter((r) => !type || r.type === type).slice(0, limit);
Object.assign(globalThis, { window: { kaniyomi: { getHistory } as unknown as KaniyomiApi } });

test('each type has its own limit', async () => {
  assert.equal((await getHistory(HISTORY_LIMIT)).filter((r) => r.type === 'anime').length, 0, 'together, the recent manga take every place');
  const { anime, manga } = await recentHistory();
  assert.equal(anime.map((r) => r.itemUrl).join(' '), '/2 /1');
  assert.equal(manga.length, HISTORY_LIMIT);
  assert.ok(manga.every((r) => r.type === 'manga'));
});
