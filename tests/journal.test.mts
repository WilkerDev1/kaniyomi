/** What was written just before the app was closed comes back, and nothing older replaces it. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { JournalEntry } from '../shared/types.ts';
import { GATHER_MS, STAMP_KEY, createJournal } from '../src/lib/journal.ts';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** `localStorage` whose last writes can be lost, as when the process is killed. */
function storage(initial: Record<string, string> = {}) {
  let live = new Map(Object.entries(initial));
  let disk = new Map(live);
  return {
    getItem: (key: string) => live.get(key) ?? null,
    setItem: (key: string, value: string) => void live.set(key, value),
    removeItem: (key: string) => void live.delete(key),
    commit: () => void (disk = new Map(live)),
    kill: () => void (live = new Map(disk)),
    keys: () => [...live.keys()],
  };
}

/** The core's table. */
function core() {
  const rows = new Map<string, JournalEntry>();
  const calls: JournalEntry[][] = [];
  return {
    calls,
    broken: false,
    async journalWrite(entries: JournalEntry[]) {
      if (this.broken) throw new Error('disk full');
      calls.push(entries);
      for (const e of entries) if (e.stamp > (rows.get(e.key)?.stamp ?? 0)) rows.set(e.key, e);
    },
    async journalRead(after: number) {
      return [...rows.values()].filter((e) => e.stamp > after).sort((a, b) => a.stamp - b.stamp);
    },
  };
}

const write = (s: ReturnType<typeof storage>, j: ReturnType<typeof createJournal>, key: string, value: string | null) => {
  if (value === null) s.removeItem(key);
  else s.setItem(key, value);
  j.note(key, value);
};

test('a change made just before the app is killed comes back', async () => {
  const [s, c] = [storage(), core()];
  const j = createJournal({ core: () => c, storage: s });
  write(s, j, 'prefs', 'old');
  write(s, j, 'session', 'token');
  await wait(GATHER_MS + 20);
  s.commit();
  write(s, j, 'prefs', 'middle');
  write(s, j, 'prefs', 'new');
  write(s, j, 'session', null);
  await wait(GATHER_MS + 20);
  s.kill();
  assert.equal(s.getItem('prefs'), 'old');

  const next = createJournal({ core: () => c, storage: s });
  assert.equal(await next.restore(), 2);
  assert.equal(s.getItem('prefs'), 'new');
  assert.equal(s.getItem('session'), null, 'a removed key stays removed');
  assert.equal(await next.restore(), 0, 'nothing else is missing');
});

test('nothing is touched when the storage kept everything', async () => {
  const [s, c] = [storage(), core()];
  const j = createJournal({ core: () => c, storage: s });
  write(s, j, 'prefs', 'a');
  await wait(GATHER_MS + 20);
  assert.equal(await createJournal({ core: () => c, storage: s }).restore(), 0);
});

test('writes of the same moment go together; the page being hidden sends them at once', async () => {
  const [s, c] = [storage(), core()];
  let hidden = false;
  const j = createJournal({ core: () => c, storage: s, hidden: () => hidden });
  for (let i = 0; i < 50; i++) write(s, j, 'prefs', String(i));
  assert.equal(c.calls.length, 0);
  await wait(GATHER_MS + 20);
  assert.deepEqual(c.calls.map((entries) => entries.map((e) => e.value)), [['49']]);
  hidden = true;
  write(s, j, 'prefs', 'hidden');
  assert.equal(c.calls.length, 2);
});

test('the stamp grows although the clock goes back', async () => {
  const [s, c] = [storage(), core()];
  let clock = 1000;
  const j = createJournal({ core: () => c, storage: s, now: () => clock });
  write(s, j, 'prefs', 'a');
  await j.flush();
  clock = 10;
  const later = createJournal({ core: () => c, storage: s, now: () => clock });
  write(s, later, 'prefs', 'b');
  await later.flush();
  assert.deepEqual((await c.journalRead(0)).map((e) => e.value), ['b']);
  assert.equal(s.getItem(STAMP_KEY), '1001');
});

test('a write the core could not keep goes again with the next one', async () => {
  const [s, c] = [storage(), core()];
  const j = createJournal({ core: () => c, storage: s });
  c.broken = true;
  write(s, j, 'bookmarks', '[1]');
  await j.flush();
  c.broken = false;
  write(s, j, 'prefs', 'x');
  await j.flush();
  assert.deepEqual((await c.journalRead(0)).map((e) => e.key), ['bookmarks', 'prefs']);
});

test('a core that does not answer, or none at all, never stops the app from starting', async () => {
  const s = storage({ prefs: 'a' });
  const silent = { journalRead: () => new Promise<JournalEntry[]>(() => {}), journalWrite: async () => undefined };
  assert.equal(await createJournal({ core: () => silent, storage: s }).restore(20), 0);
  const failing = { journalRead: async () => Promise.reject(new Error('x')), journalWrite: async () => undefined };
  assert.equal(await createJournal({ core: () => failing, storage: s }).restore(), 0);
  const none = createJournal({ core: () => null, storage: s });
  none.note('prefs', 'b');
  assert.equal(await none.restore(), 0);
  assert.deepEqual(s.keys(), ['prefs'], 'without a core there is no stamp');
});

test('the large lists that are made again are not kept', async () => {
  const [s, c] = [storage(), core()];
  const j = createJournal({ core: () => c, storage: s });
  write(s, j, 'kaniyomi:updates.known.v1', '{}');
  await j.flush();
  assert.equal(c.calls.length, 0);
});
