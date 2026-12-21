/**
 * Live audit of Keiyoushi (manga / Suwayomi) and Yuzono (anime / Anime Bridge) APK sources.
 *
 *   SUWAYOMI_URL=http://127.0.0.1:4567 ANIME_BRIDGE_URL=http://127.0.0.1:4568 \
 *     npx tsx scripts/audit-apk-extensions.mts
 *
 * Gentle on rate limits: one source at a time, DELAY_MS between calls.
 * Writes /tmp/kaniyomi-audit/apk-results.json (and resumes from it).
 */
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';

const SUWAYOMI = (process.env.SUWAYOMI_URL ?? 'http://127.0.0.1:4567').replace(/\/$/, '');
const ANIME = (process.env.ANIME_BRIDGE_URL ?? 'http://127.0.0.1:4568').replace(/\/$/, '');
const DELAY_MS = Number(process.env.AUDIT_DELAY_MS ?? 1600);
const OUT_DIR = process.env.AUDIT_OUT ?? '/tmp/kaniyomi-audit';
const KIND = (process.env.AUDIT_KIND ?? 'all') as 'all' | 'manga' | 'anime';
const INCLUDE_CJK = process.env.AUDIT_CJK === '1';
const TIER_ORDER = ['es', 'en', 'multi', ...(INCLUDE_CJK ? ['cjk'] : [])] as const;
type Tier = (typeof TIER_ORDER)[number] | 'other';
const RESULT_PATH = `${OUT_DIR}/apk-results.json`;
const KEI_JSON = 'https://raw.githubusercontent.com/keiyoushi/extensions/repo/index.json';
const YUZ_JSON = 'https://raw.githubusercontent.com/yuzono/anime-repo/repo/index.min.json';
const KEI_APK = 'https://raw.githubusercontent.com/keiyoushi/extensions/repo/apk';
const YUZ_APK = 'https://raw.githubusercontent.com/yuzono/anime-repo/repo/apk';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Kind = 'manga' | 'anime';
interface CatalogPkg {
  kind: Kind;
  name: string;
  pkg: string;
  lang: string;
  nsfw: boolean;
  torrent: boolean;
  apkUrl: string;
  sources: Array<{ name: string; lang: string; id: string }>;
}
interface Step {
  ok: boolean;
  detail: string;
}
interface Row {
  kind: Kind;
  pkg: string;
  name: string;
  lang: string;
  nsfw: boolean;
  sourceId: string;
  sourceName: string;
  install: Step;
  popular: Step;
  latest: Step;
  search: Step;
  details: Step;
  list: Step;
  content: Step;
  filters: Step;
  klass: 'pass' | 'kaniyomi' | 'upstream' | 'skipped';
}

function fail(detail: string): Step {
  return { ok: false, detail };
}
function pass(detail: string): Step {
  return { ok: true, detail };
}

async function fetchJson(url: string): Promise<unknown> {
  const res = await fetch(url, { headers: { 'User-Agent': 'Kaniyomi-audit' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  return res.json();
}

function langOf(pkgLang: string, sources: Array<{ lang: string }>): string {
  if (pkgLang && pkgLang !== 'all') return pkgLang;
  const langs = [...new Set(sources.map((s) => s.lang).filter(Boolean))];
  return langs.length === 1 ? langs[0] : pkgLang || 'all';
}

async function loadCatalogs(): Promise<CatalogPkg[]> {
  const kei = (await fetchJson(KEI_JSON)) as {
    extensionList?: { extensions?: Array<Record<string, unknown>> };
    extensions?: Array<Record<string, unknown>>;
  };
  const keiList = kei.extensionList?.extensions ?? kei.extensions ?? [];
  const manga: CatalogPkg[] = keiList.map((e) => {
    const sources = ((e.sources as Array<Record<string, unknown>>) ?? []).map((s) => ({
      name: String(s.name ?? ''),
      lang: String(s.language ?? s.lang ?? ''),
      id: String(s.id ?? ''),
    }));
    const resources = (e.resources as Record<string, string> | undefined) ?? {};
    const apk = String(resources.apkUrl ?? e.apkUrl ?? '');
    const cw = String(e.contentWarning ?? '');
    return {
      kind: 'manga' as const,
      name: String(e.name ?? ''),
      pkg: String(e.packageName ?? e.pkg ?? ''),
      lang: langOf('', sources),
      nsfw: /NSFW/i.test(cw) || e.nsfw === true || e.nsfw === 1,
      torrent: false,
      apkUrl: apk.startsWith('http') ? apk : `${KEI_APK}/${apk}`,
      sources,
    };
  });

  const yuz = (await fetchJson(YUZ_JSON)) as Array<Record<string, unknown>>;
  const anime: CatalogPkg[] = yuz.map((e) => {
    const sources = ((e.sources as Array<Record<string, unknown>>) ?? []).map((s) => ({
      name: String(s.name ?? ''),
      lang: String(s.lang ?? ''),
      id: String(s.id ?? ''),
    }));
    return {
      kind: 'anime' as const,
      name: String(e.name ?? '').replace(/^Aniyomi:\s*/, ''),
      pkg: String(e.pkg ?? ''),
      lang: String(e.lang ?? langOf('', sources)),
      nsfw: e.nsfw === 1 || e.nsfw === true,
      torrent: e.torrent === 1 || e.torrent === true,
      apkUrl: `${YUZ_APK}/${e.apk}`,
      sources,
    };
  });
  return [...manga, ...anime];
}

function langTier(lang: string): Tier {
  const l = (lang || '').toLowerCase();
  if (l === 'es' || l.startsWith('es-') || l.startsWith('es_')) return 'es';
  if (l === 'en' || l.startsWith('en-') || l.startsWith('en_')) return 'en';
  if (l === 'all' || l === 'multi' || l === '') return 'multi';
  if (l === 'ja' || l === 'ko' || l === 'zh' || l.startsWith('zh-') || l.startsWith('zh_')) return 'cjk';
  return 'other';
}

function pkgHasTier(pkg: CatalogPkg, tier: Tier): boolean {
  const langs = pkg.sources.length ? pkg.sources.map((s) => s.lang) : [pkg.lang];
  return langs.some((l) => langTier(l) === tier);
}

function selectCatalog(catalogs: CatalogPkg[]): CatalogPkg[] {
  return catalogs.filter((p) => TIER_ORDER.some((tier) => pkgHasTier(p, tier)));
}

async function gql(query: string, variables: Record<string, unknown> = {}): Promise<any> {
  const res = await fetch(`${SUWAYOMI}/api/graphql`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query, variables }),
  });
  const json = (await res.json()) as { data?: any; errors?: Array<{ message: string }> };
  if (json.errors?.length) throw new Error(json.errors.map((e) => e.message).join('; '));
  return json.data;
}

async function ensureSuwayomiRepo(): Promise<void> {
  try {
    await gql(
      `mutation($url: String!) { addExtensionStore(input: { indexUrl: $url }) { extensionStore { name indexUrl } } }`,
      { url: 'https://raw.githubusercontent.com/keiyoushi/extensions/repo/index.pb' },
    );
  } catch (err) {
    console.error('Suwayomi store setup:', err);
  }
  await gql(`mutation { fetchExtensions(input: {}) { extensions { pkgName } } }`);
}

async function installManga(pkg: string): Promise<void> {
  await gql(
    `mutation($pkg: String!) { updateExtension(input: { id: $pkg, patch: { install: true } }) { extension { pkgName isInstalled } } }`,
    { pkg },
  );
}

async function mangaSources(): Promise<Array<{ id: string; name: string; lang: string; pkg?: string }>> {
  const data = await gql(`{ sources { nodes { id name lang extension { pkgName } } } }`);
  return (data.sources.nodes as Array<any>).map((s) => ({
    id: String(s.id),
    name: s.name,
    lang: s.lang,
    pkg: s.extension?.pkgName,
  }));
}

async function fetchManga(sourceId: string, type: 'POPULAR' | 'LATEST' | 'SEARCH', query?: string) {
  const data = await gql(
    `mutation($source: LongString!, $type: FetchSourceMangaType!, $page: Int!, $query: String) {
      fetchSourceManga(input: { source: $source, type: $type, page: $page, query: $query }) {
        hasNextPage
        mangas { id title }
      }
    }`,
    { source: sourceId, type, page: 1, query: query ?? null },
  );
  return data.fetchSourceManga as { mangas: Array<{ id: number; title: string }>; hasNextPage: boolean };
}

async function mangaDetails(id: number) {
  const data = await gql(
    `mutation($id: Int!) { fetchManga(input: { id: $id }) { manga { id title } } }`,
    { id },
  );
  return data.fetchManga.manga as { id: number; title: string };
}

async function mangaChapters(id: number) {
  const data = await gql(
    `mutation($id: Int!) { fetchChapters(input: { mangaId: $id }) { chapters { id name } } }`,
    { id },
  );
  return (data.fetchChapters.chapters as Array<{ id: number; name: string }>) ?? [];
}

async function mangaPages(chapterId: number) {
  const data = await gql(
    `mutation($id: Int!) { fetchChapterPages(input: { chapterId: $id }) { pages } }`,
    { id: chapterId },
  );
  return (data.fetchChapterPages.pages as string[]) ?? [];
}

async function mangaFilters(sourceId: string) {
  const data = await gql(
    `query($id: LongString!) {
      source(id: $id) {
        filters {
          __typename
          ... on HeaderFilter { name }
          ... on SeparatorFilter { name }
          ... on SelectFilter { name values }
          ... on TextFilter { name }
          ... on CheckBoxFilter { name }
          ... on TriStateFilter { name }
          ... on SortFilter { name values }
          ... on GroupFilter { name filters { __typename ... on TriStateFilter { name } ... on CheckBoxFilter { name } } }
        }
      }
    }`,
    { id: sourceId },
  );
  return (data.source.filters as unknown[]) ?? [];
}

async function animeGet(path: string) {
  const res = await fetch(`${ANIME}${path}`);
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = { error: text };
  }
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

async function animePost(path: string, body: unknown) {
  const res = await fetch(`${ANIME}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || `HTTP ${res.status}`);
  return json;
}

function classify(row: Row): Row['klass'] {
  if (row.install.ok === false) {
    if (/certificados|trusted.?signer|ECONNREFUSED|Anime Bridge unavailable|Suwayomi unavailable/i.test(row.install.detail)) {
      return 'kaniyomi';
    }
    return 'upstream';
  }
  const latestOk = row.latest.ok || /no tiene lista de recientes|does not support latest|supportsLatest/i.test(row.latest.detail);
  const steps = [row.popular, row.search, row.details, row.list, row.content];
  if (latestOk && steps.every((s) => s.ok)) return 'pass';
  const blob = [row.install, row.latest, ...steps, row.filters].map((s) => s.detail).join(' ');
  if (/NoSuchMethodError|no es compatible con el puente|ECONNREFUSED|FieldUndefined|Suwayomi unavailable|Anime Bridge unavailable|\bnot installed\b/.test(blob)
    || /\bUnknown source\b/.test(blob)) {
    return 'kaniyomi';
  }
  return 'upstream';
}

async function auditMangaSource(pkg: CatalogPkg, source: { id: string; name: string; lang: string }): Promise<Row> {
  const row: Row = {
    kind: 'manga',
    pkg: pkg.pkg,
    name: pkg.name,
    lang: source.lang || pkg.lang,
    nsfw: pkg.nsfw,
    sourceId: source.id,
    sourceName: source.name,
    install: pass('installed'),
    popular: fail('skipped'),
    latest: fail('skipped'),
    search: fail('skipped'),
    details: fail('skipped'),
    list: fail('skipped'),
    content: fail('skipped'),
    filters: fail('skipped'),
    klass: 'upstream',
  };
  const candidates: number[] = [];
  const remember = (mangas: Array<{ id: number }>) => {
    for (const m of mangas) if (!candidates.includes(m.id)) candidates.push(m.id);
  };
  try {
    const page = await fetchManga(source.id, 'POPULAR');
    if (!page.mangas.length) throw new Error('0 items');
    remember(page.mangas);
    row.popular = pass(`${page.mangas.length} items`);
  } catch (err) {
    row.popular = fail(String((err as Error).message ?? err));
  }
  await sleep(DELAY_MS);
  try {
    const page = await fetchManga(source.id, 'LATEST');
    row.latest = page.mangas.length ? pass(`${page.mangas.length} items`) : fail('0 items');
    remember(page.mangas);
  } catch (err) {
    const detail = String((err as Error).message ?? err);
    row.latest = /does not support latest|no tiene lista de recientes/i.test(detail) ? pass(detail) : fail(detail);
  }
  await sleep(DELAY_MS);
  try {
    const page = await fetchManga(source.id, 'SEARCH', 'one piece');
    row.search = page.mangas.length ? pass(`${page.mangas.length} items`) : fail('0 items');
    remember(page.mangas);
  } catch (err) {
    row.search = fail(String((err as Error).message ?? err));
  }
  await sleep(DELAY_MS);
  try {
    const filters = await mangaFilters(source.id);
    row.filters = pass(`${filters.length} filters`);
  } catch (err) {
    row.filters = fail(String((err as Error).message ?? err));
  }
  if (!candidates.length) {
    row.klass = classify(row);
    return row;
  }
  let mangaId = candidates[0];
  await sleep(DELAY_MS);
  try {
    const details = await mangaDetails(mangaId);
    row.details = details.title ? pass(details.title) : fail('empty title');
  } catch (err) {
    row.details = fail(String((err as Error).message ?? err));
  }
  await sleep(DELAY_MS);
  let chapterId = 0;
  let lastListErr = '0 items';
  for (const id of candidates.slice(0, 5)) {
    try {
      const chapters = await mangaChapters(id);
      if (!chapters.length) {
        lastListErr = '0 items';
        await sleep(DELAY_MS);
        continue;
      }
      mangaId = id;
      chapterId = chapters[chapters.length - 1].id;
      row.list = pass(`${chapters.length} items`);
      if (id !== candidates[0]) {
        try {
          const details = await mangaDetails(mangaId);
          if (details.title) row.details = pass(details.title);
        } catch {
          /* keep the first details result */
        }
      }
      break;
    } catch (err) {
      lastListErr = String((err as Error).message ?? err);
      await sleep(DELAY_MS);
    }
  }
  if (!chapterId) row.list = fail(lastListErr);
  if (chapterId) {
    await sleep(DELAY_MS);
    try {
      const pages = await mangaPages(chapterId);
      if (!pages.length) throw new Error('0 pages');
      row.content = pass(`${pages.length} pages`);
    } catch (err) {
      row.content = fail(String((err as Error).message ?? err));
    }
  }
  row.klass = classify(row);
  return row;
}

async function auditAnimeSource(pkg: CatalogPkg, sourceId: string, sourceName: string, lang: string): Promise<Row> {
  const row: Row = {
    kind: 'anime',
    pkg: pkg.pkg,
    name: pkg.name,
    lang,
    nsfw: pkg.nsfw,
    sourceId,
    sourceName,
    install: pass('installed'),
    popular: fail('skipped'),
    latest: fail('skipped'),
    search: fail('skipped'),
    details: fail('skipped'),
    list: fail('skipped'),
    content: fail('skipped'),
    filters: fail('skipped'),
    klass: 'upstream',
  };
  let mediaUrl = '';
  try {
    const page = await animeGet(`/api/sources/${encodeURIComponent(sourceId)}/popular?page=1`);
    if (!page.items?.length) throw new Error('0 items');
    mediaUrl = page.items[0].url;
    row.popular = pass(`${page.items.length} items`);
  } catch (err) {
    row.popular = fail(String((err as Error).message ?? err));
  }
  await sleep(DELAY_MS);
  try {
    const page = await animeGet(`/api/sources/${encodeURIComponent(sourceId)}/latest?page=1`);
    row.latest = page.items?.length ? pass(`${page.items.length} items`) : fail('0 items');
  } catch (err) {
    const detail = String((err as Error).message ?? err);
    row.latest = /no tiene lista de recientes/i.test(detail) ? pass(detail) : fail(detail);
  }
  await sleep(DELAY_MS);
  try {
    const page = await animeGet(`/api/sources/${encodeURIComponent(sourceId)}/search?q=${encodeURIComponent('one piece')}&page=1`);
    row.search = page.items?.length ? pass(`${page.items.length} items`) : fail('0 items');
    if (!mediaUrl && page.items?.[0]) mediaUrl = page.items[0].url;
  } catch (err) {
    row.search = fail(String((err as Error).message ?? err));
  }
  await sleep(DELAY_MS);
  try {
    const filters = await animeGet(`/api/sources/${encodeURIComponent(sourceId)}/filters`);
    row.filters = pass(`${Array.isArray(filters) ? filters.length : 0} filters`);
  } catch (err) {
    row.filters = fail(String((err as Error).message ?? err));
  }
  if (!mediaUrl) {
    row.klass = classify(row);
    return row;
  }
  await sleep(DELAY_MS);
  try {
    const details = await animePost(`/api/sources/${encodeURIComponent(sourceId)}/details`, { url: mediaUrl });
    row.details = details.title ? pass(details.title) : fail('empty title');
  } catch (err) {
    row.details = fail(String((err as Error).message ?? err));
  }
  await sleep(DELAY_MS);
  let episodeUrl = '';
  try {
    const episodes = await animePost(`/api/sources/${encodeURIComponent(sourceId)}/episodes`, { url: mediaUrl });
    if (!Array.isArray(episodes) || !episodes.length) throw new Error('0 items');
    episodeUrl = episodes[episodes.length - 1].url;
    row.list = pass(`${episodes.length} items`);
  } catch (err) {
    row.list = fail(String((err as Error).message ?? err));
  }
  if (episodeUrl) {
    await sleep(DELAY_MS);
    try {
      const videos = await animePost(`/api/sources/${encodeURIComponent(sourceId)}/videos`, { url: episodeUrl });
      if (!Array.isArray(videos) || !videos.length) throw new Error('0 videos');
      row.content = pass(`${videos.length} videos`);
    } catch (err) {
      row.content = fail(String((err as Error).message ?? err));
    }
  }
  row.klass = classify(row);
  return row;
}

function loadResults(): Row[] {
  if (!existsSync(RESULT_PATH)) return [];
  try {
    return JSON.parse(readFileSync(RESULT_PATH, 'utf8')) as Row[];
  } catch {
    return [];
  }
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  const catalogs = await loadCatalogs();
  writeFileSync(`${OUT_DIR}/apk-catalogs.json`, JSON.stringify(catalogs, null, 2));
  const selected = selectCatalog(catalogs);
  console.error(`Catalog: ${catalogs.length} pkgs, selected ${selected.length} (tiers ${TIER_ORDER.join(' → ')})`);

  const results = loadResults();
  const done = new Set(results.map((r) => `${r.kind}:${r.sourceId}`));

  let suwayomiOk = false;
  let animeOk = false;
  try {
    await gql(`{ aboutServer { name version } }`);
    suwayomiOk = true;
    await ensureSuwayomiRepo();
  } catch (err) {
    console.error('Suwayomi unavailable:', err);
  }
  try {
    await animeGet('/api/health');
    animeOk = true;
  } catch (err) {
    console.error('Anime Bridge unavailable:', err);
  }

  const mangaPkgs = selected.filter((p) => p.kind === 'manga');
  const animePkgs = selected.filter((p) => p.kind === 'anime' && !p.torrent);

  if (suwayomiOk && KIND !== 'anime') {
    for (const tier of TIER_ORDER) {
    for (const pkg of mangaPkgs.filter((p) => pkgHasTier(p, tier))) {
      const already = results.some((r) => r.pkg === pkg.pkg && r.kind === 'manga' && r.install.ok);
      if (!already) {
        try {
          await installManga(pkg.pkg);
          console.error(`installed manga ${pkg.pkg}`);
        } catch (err) {
          const row: Row = {
            kind: 'manga',
            pkg: pkg.pkg,
            name: pkg.name,
            lang: pkg.lang,
            nsfw: pkg.nsfw,
            sourceId: pkg.sources[0]?.id ?? pkg.pkg,
            sourceName: pkg.sources[0]?.name ?? pkg.name,
            install: fail(String((err as Error).message ?? err)),
            popular: fail('not installed'),
            latest: fail('not installed'),
            search: fail('not installed'),
            details: fail('not installed'),
            list: fail('not installed'),
            content: fail('not installed'),
            filters: fail('not installed'),
            klass: 'upstream',
          };
          row.klass = classify(row);
          results.push(row);
          writeFileSync(RESULT_PATH, JSON.stringify(results, null, 2));
          continue;
        }
        await sleep(800);
      }
      const live = (await mangaSources()).filter((s) => s.pkg === pkg.pkg);
      for (const source of live) {
        if (done.has(`manga:${source.id}`)) continue;
        if (langTier(source.lang) !== tier) continue;
        console.error(`audit manga ${source.name} (${source.lang})`);
        const row = await auditMangaSource(pkg, source);
        results.push(row);
        done.add(`manga:${source.id}`);
        writeFileSync(RESULT_PATH, JSON.stringify(results, null, 2));
      }
    }
    }
  }

  if (animeOk && KIND !== 'manga') {
    for (const tier of TIER_ORDER) {
    for (const pkg of animePkgs.filter((p) => pkgHasTier(p, tier))) {
      let installed: any;
      const already = results.find((r) => r.pkg === pkg.pkg && r.kind === 'anime' && r.install.ok);
      if (!already) {
        try {
          installed = await animePost('/api/extensions/install', {
            apkUrl: pkg.apkUrl,
            pkg: pkg.pkg,
            name: pkg.name,
            lang: pkg.lang,
          });
          console.error(`installed anime ${pkg.pkg}`);
        } catch (err) {
          const row: Row = {
            kind: 'anime',
            pkg: pkg.pkg,
            name: pkg.name,
            lang: pkg.lang,
            nsfw: pkg.nsfw,
            sourceId: pkg.sources[0]?.id ?? pkg.pkg,
            sourceName: pkg.sources[0]?.name ?? pkg.name,
            install: fail(String((err as Error).message ?? err)),
            popular: fail('not installed'),
            latest: fail('not installed'),
            search: fail('not installed'),
            details: fail('not installed'),
            list: fail('not installed'),
            content: fail('not installed'),
            filters: fail('not installed'),
            klass: 'upstream',
          };
          row.klass = classify(row);
          results.push(row);
          writeFileSync(RESULT_PATH, JSON.stringify(results, null, 2));
          continue;
        }
        await sleep(800);
      }
      const sources = (installed?.sources as Array<{ id: string; name: string; lang: string }>) ??
        pkg.sources.map((s) => ({ id: `aniyomi-bridge::${s.id}`, name: s.name, lang: s.lang }));
      const live = installed?.sources ? sources : ((await animeGet('/api/sources')) as Array<{ id: string; name: string; lang: string }>).filter((s) =>
        pkg.sources.some((p) => s.name === p.name && (s.lang === p.lang || !p.lang)),
      );
      for (const source of live) {
        if (done.has(`anime:${source.id}`)) continue;
        if (langTier(source.lang) !== tier) continue;
        console.error(`audit anime ${source.name} (${source.lang})`);
        const row = await auditAnimeSource(pkg, source.id, source.name, source.lang);
        results.push(row);
        done.add(`anime:${source.id}`);
        writeFileSync(RESULT_PATH, JSON.stringify(results, null, 2));
      }
    }
    }
  }

  const passN = results.filter((r) => r.klass === 'pass').length;
  console.error(`Done. ${passN}/${results.length} pass. Wrote ${RESULT_PATH}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
