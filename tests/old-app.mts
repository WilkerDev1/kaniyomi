/**
 * Kaniyomi 0.4.2 as one more device, for `sync-server.test.mts`, which copies this file and `sync-harness.mts` next to the
 * sources of that version and runs it there in its own process, with its storage in DEVICE_STORAGE. Not a test by itself.
 *
 *   old-app.mts <file with the device, which is written back> <clock> <steps as JSON>
 */
import { readFileSync, writeFileSync } from 'node:fs';
import type { ProgressEntry } from '../shared/types.ts';
import { CHAPTERS, Device, S, Social, add, api, chaptersOf, g, item, later, rawApi, read, realFetch, runFullSync, setNow, type Any } from './sync-harness.mts';

const [file, clock, steps] = process.argv.slice(2);
setNow(Number(clock));
let requests = 0;
g.fetch = (...args: Parameters<typeof fetch>) => (requests++, realFetch(...args));

const d = new Device('0.4.2');
const saved = JSON.parse(readFileSync(file, 'utf8')) as { library: Any[]; progress: Any[]; storage: Array<[string, string]> };
d.db.library = new Map(saved.library);
d.db.progress = new Map(saved.progress);
d.storage.items = new Map(saved.storage);
d.use();

/** `applyMigration` of `MigrateView.tsx` in that version, which does not export it. */
async function migrate(from: string, to: string): Promise<void> {
  const target = item(to);
  await api().addToLibrary(target, 'Default');
  const chapters = chaptersOf(to, CHAPTERS);
  const progress = (await api().getProgressForMedia(item(from).id)).sort((a: ProgressEntry, b: ProgressEntry) => a.updatedAt - b.updatedAt);
  for (const p of progress) {
    const chapter = chapters.find((c) => c.number === p.itemNumber);
    if (!chapter) continue;
    const { id: mediaId, sourceId, type, title: mediaTitle, url: mediaUrl } = target;
    await rawApi().saveProgress({ mediaId, sourceId, type, mediaTitle, mediaUrl, itemUrl: chapter.url, itemName: chapter.name, itemNumber: chapter.number, position: p.position, total: p.total, completed: p.completed } as Any);
  }
  await api().removeFromLibrary(item(from).id);
}

const results: unknown[] = [];
for (const [what, ...args] of JSON.parse(steps) as Array<[string, ...Any[]]>) {
  later(1_000);
  if (what === 'login') await Social.login(...(args as [string, string, string]));
  else if (what === 'add') await add(d, args[0]);
  else if (what === 'read') await read(d, args[0], args[1], args[2]);
  else if (what === 'migrate') await migrate(args[0], args[1]);
  else if (what === 'remove') await api().removeFromLibrary(item(args[0]).id);
  else if (what === 'sync') {
    const before = requests;
    results.push({ ...(await runFullSync()), requests: requests - before, session: Social.getSession() !== null, queued: S.readPendingOps().length });
  }
}
writeFileSync(file, JSON.stringify({ library: [...d.db.library], progress: [...d.db.progress], storage: [...d.storage.items] }));
console.log(`RESULT ${JSON.stringify(results)}`);
process.exit(0);
