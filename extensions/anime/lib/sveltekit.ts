/**
 * SvelteKit `__data.json` reader (used by AnimeAV1 and Miruro).
 *
 * EN: Sites built with SvelteKit expose the exact data each page renders at
 *     `<page-url>/__data.json`. That is MUCH more stable than scraping HTML,
 *     but the payload is "devalue"-encoded: one flat array where objects store
 *     *indexes* into that array instead of values.
 *
 *       {"type":"data","nodes":[null,{"type":"data","data":[{"title":1},"Frieren"]}]}
 *       → node[1] = { title: "Frieren" }
 *
 *     Pages that `await` slow data stream it afterwards as extra NDJSON lines:
 *       {"type":"chunk","id":5,"data":[…]}
 *     and the main payload holds a placeholder `["Promise", <idx of 5>]`.
 *     `fetchSvelteKitData()` decodes everything and swaps each placeholder for
 *     its chunk, so callers get plain objects.
 *
 * ES: Los sitios SvelteKit exponen los datos de cada página en `__data.json`
 *     (más estable que el HTML). El formato "devalue" guarda índices en lugar
 *     de valores; aquí lo decodificamos y resolvemos los chunks diferidos.
 */
import { DEFAULT_USER_AGENT } from '../../../packages/extension-sdk/base';

type Revivers = Record<string, (value: unknown) => unknown>;

/** Decodes one devalue array (`nodes[i].data` or `chunk.data`). */
export function unflatten(values: unknown[], revivers: Revivers = {}): unknown {
  const hydrated = new Map<number, unknown>();

  const hydrate = (index: number): unknown => {
    // Special negative indexes defined by devalue.
    if (index === -1 || index === -2) return undefined;
    if (index === -3) return Number.NaN;
    if (index === -4) return Number.POSITIVE_INFINITY;
    if (index === -5) return Number.NEGATIVE_INFINITY;
    if (index === -6) return -0;
    if (hydrated.has(index)) return hydrated.get(index);

    const value = values[index];
    if (value === null || typeof value !== 'object') {
      hydrated.set(index, value);
      return value;
    }

    if (Array.isArray(value)) {
      // ["Tag", ...args] → typed value (Date, Map, Set, or a custom reviver).
      if (typeof value[0] === 'string') {
        const tag = value[0];
        const reviver = revivers[tag];
        if (reviver) {
          const result = reviver(hydrate(value[1] as number));
          hydrated.set(index, result);
          return result;
        }
        switch (tag) {
          case 'Date': {
            const d = new Date(value[1] as string);
            hydrated.set(index, d);
            return d;
          }
          case 'Set': {
            const s = new Set<unknown>();
            hydrated.set(index, s);
            for (let i = 1; i < value.length; i++) s.add(hydrate(value[i] as number));
            return s;
          }
          case 'Map': {
            const m = new Map<unknown, unknown>();
            hydrated.set(index, m);
            for (let i = 1; i < value.length; i += 2) m.set(hydrate(value[i] as number), hydrate(value[i + 1] as number));
            return m;
          }
          case 'null': {
            const o: Record<string, unknown> = Object.create(null);
            hydrated.set(index, o);
            for (let i = 1; i < value.length; i += 2) o[value[i] as string] = hydrate(value[i + 1] as number);
            return o;
          }
          default:
            hydrated.set(index, undefined);
            return undefined;
        }
      }
      const arr: unknown[] = [];
      hydrated.set(index, arr);
      for (const item of value) arr.push(hydrate(item as number));
      return arr;
    }

    const obj: Record<string, unknown> = {};
    hydrated.set(index, obj);
    for (const [key, item] of Object.entries(value as Record<string, number>)) obj[key] = hydrate(item);
    return obj;
  };

  return hydrate(0);
}

/** Marker object for a deferred value, resolved after all chunks are read. */
class Deferred {
  constructor(readonly id: number) {}
}

function resolveDeferred(value: unknown, chunks: Map<number, unknown>, seen = new Set<unknown>()): unknown {
  if (value instanceof Deferred) return resolveDeferred(chunks.get(value.id), chunks, seen);
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) value[i] = resolveDeferred(value[i], chunks, seen);
  } else if (!(value instanceof Date) && !(value instanceof Map) && !(value instanceof Set)) {
    const obj = value as Record<string, unknown>;
    for (const key of Object.keys(obj)) obj[key] = resolveDeferred(obj[key], chunks, seen);
  }
  return value;
}

export interface SvelteKitData {
  /** One entry per layout/page node (layouts first, the page last). */
  nodes: Array<Record<string, unknown> | null>;
  /** Convenience: the last non-null node (the page itself). */
  page: Record<string, unknown>;
  /** Final URL after following SvelteKit `{"type":"redirect"}` answers. */
  url: string;
}

/** `https://site/a/b?x=1` → `https://site/a/b/__data.json?x=1` */
export function dataUrlFor(pageUrl: string): string {
  const u = new URL(pageUrl);
  u.pathname = `${u.pathname.replace(/\/+$/, '')}/__data.json`;
  return u.toString();
}

/**
 * Fetches and fully decodes the `__data.json` of a SvelteKit page.
 * Follows `{"type":"redirect"}` answers (Miruro redirects `/watch/<id>/x` to the canonical slug).
 */
export async function fetchSvelteKitData(
  pageUrl: string,
  headers: Record<string, string> = {},
  timeoutMs = 20000,
  maxRedirects = 3,
): Promise<SvelteKitData> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let body: string;
  try {
    const res = await fetch(dataUrlFor(pageUrl), {
      signal: controller.signal,
      headers: { 'User-Agent': DEFAULT_USER_AGENT, Accept: 'application/json', ...headers },
    });
    body = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${dataUrlFor(pageUrl)}: ${body.slice(0, 120)}`);
  } finally {
    clearTimeout(timer);
  }

  const lines = body.split('\n').filter((l) => l.trim());
  const first = JSON.parse(lines[0]) as {
    type: string;
    location?: string;
    nodes?: Array<{ type: string; data?: unknown[] } | null>;
  };

  if (first.type === 'redirect' && first.location) {
    if (maxRedirects <= 0) throw new Error('SvelteKit: too many redirects');
    return fetchSvelteKitData(new URL(first.location, pageUrl).toString(), headers, timeoutMs, maxRedirects - 1);
  }
  if (first.type !== 'data' || !first.nodes) throw new Error(`SvelteKit: unexpected payload type "${first.type}"`);

  const revivers: Revivers = { Promise: (id) => new Deferred(id as number) };
  const nodes = first.nodes.map((n) =>
    n && n.type === 'data' && Array.isArray(n.data) ? (unflatten(n.data, revivers) as Record<string, unknown>) : null,
  );

  // Streamed chunks: {"type":"chunk","id":5,"data":[…]}
  const chunks = new Map<number, unknown>();
  for (const line of lines.slice(1)) {
    const chunk = JSON.parse(line) as { type: string; id: number; data?: unknown[]; error?: unknown };
    if (chunk.type === 'chunk' && Array.isArray(chunk.data)) chunks.set(chunk.id, unflatten(chunk.data, revivers));
  }
  for (const node of nodes) resolveDeferred(node, chunks);

  const page = [...nodes].reverse().find((n): n is Record<string, unknown> => Boolean(n)) ?? {};
  return { nodes, page, url: pageUrl };
}
