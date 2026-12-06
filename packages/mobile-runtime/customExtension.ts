import * as cheerio from 'cheerio';
import * as sdk from '../extension-sdk';
import type { AnyKaniyomiSource } from '../extension-sdk';
import type { ExtensionMeta } from '../../shared/types';

const sdkModule = { ...sdk, cheerio };
const sdkImports = new Set(['@kaniyomi/extension-sdk', '@kaniyomi/sdk', 'kaniyomi:sdk']);
const sourceMethods = ['getPopular', 'getLatest', 'search', 'getDetails', 'getChaptersOrEpisodes', 'toMeta'] as const;

function requireExtensionModule(specifier: string): unknown {
  if (sdkImports.has(specifier) || /^(?:\.\.\/)+packages\/extension-sdk(?:\/index|\/base)?(?:\.ts)?$/.test(specifier)) {
    return sdkModule;
  }
  if (specifier === 'cheerio') return cheerio;
  if (specifier === '@kaniyomi/types' || /^(?:\.\.\/)+shared\/types(?:\.ts)?$/.test(specifier)) return {};
  throw new Error(`Mobile extensions cannot import "${specifier}"`);
}

function isSource(value: unknown): value is AnyKaniyomiSource {
  if (!value || typeof value !== 'object') return false;
  const source = value as Record<string, unknown>;
  const reader = source.type === 'manga' ? source.getPageList : source.getVideoList;
  return typeof source.id === 'string' &&
    (source.type === 'manga' || source.type === 'anime') &&
    typeof reader === 'function' && sourceMethods.every((name) => typeof source[name] === 'function');
}

async function findSource(value: unknown, id: string, allowFactory: boolean, depth = 0): Promise<AnyKaniyomiSource | undefined> {
  if (depth > 4) return;
  const candidate = await value;
  if (isSource(candidate)) return candidate.id === id ? candidate : undefined;
  if (Array.isArray(candidate)) {
    for (const item of candidate) {
      const source = await findSource(item, id, allowFactory, depth + 1);
      if (source) return source;
    }
  } else if (typeof candidate === 'function') {
    if (typeof candidate.prototype?.getPopular === 'function') {
      return findSource(new (candidate as new () => unknown)(), id, false, depth + 1);
    }
    if (allowFactory && candidate.length <= 1 && !/^class[\s{]/.test(Function.prototype.toString.call(candidate))) {
      return findSource(candidate(sdkModule), id, false, depth + 1);
    }
  }
}

/** Describes an extension from its text alone: nothing in the file runs. */
export function describeCustomExtension(id: string, code: string): ExtensionMeta {
  if (!/\bgetPopular\b/.test(code) || !/\b(?:getPageList|getVideoList)\b/.test(code)) {
    throw new Error(`Extension code does not export a Kaniyomi source with id "${id}"`);
  }
  const field = (name: string) =>
    new RegExp(`\\b${name}\\s*(?::\\s*\\w+\\s*)?[=:]\\s*(['"\`])(.*?)\\1`).exec(code)?.[2];
  const flag = (name: string) => new RegExp(`\\b${name}\\s*(?::\\s*\\w+\\s*)?[=:]\\s*(true|false)\\b`).exec(code)?.[1];
  return {
    id,
    name: field('name') ?? id,
    type: /\bgetVideoList\b/.test(code) ? 'anime' : 'manga',
    lang: field('lang') ?? 'all',
    version: field('version') ?? '1.0.0',
    baseUrl: field('baseUrl') ?? '',
    iconUrl: field('iconUrl'),
    description: field('description') ?? '',
    supportsLatest: flag('supportsLatest') !== 'false',
    nsfw: flag('nsfw') === 'true',
    sourceOrigin: 'native',
  };
}

/** SHA-256 of the code the user agreed to run, per extension id. */
const TRUSTED_KEY = 'kaniyomi:mobileRuntime.trusted';

function readTrusted(): Record<string, string> {
  try {
    return (JSON.parse(localStorage.getItem(TRUSTED_KEY) ?? '{}') as Record<string, string> | null) ?? {};
  } catch {
    return {};
  }
}

async function sha256(code: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** True only for the exact code the user enabled; anything that cannot be checked is untrusted. */
export async function isTrustedCode(id: string, code: string): Promise<boolean> {
  const known = readTrusted();
  if (!Object.hasOwn(known, id)) return false;
  return sha256(code).then((hash) => hash === known[id], () => false);
}

export async function rememberTrustedCode(id: string, code: string): Promise<void> {
  try {
    const hash = await sha256(code);
    localStorage.setItem(TRUSTED_KEY, JSON.stringify({ ...readTrusted(), [id]: hash }));
  } catch {
    /* storage or WebCrypto unavailable → trusted until the app restarts */
  }
}

/** Load a single-file SDK extension. It runs with the app's privileges: only for code the user trusts. */
export async function loadCustomExtension(id: string, code: string): Promise<AnyKaniyomiSource> {
  const ts = (await import('typescript')).default;
  const result = ts.transpileModule(code, {
    fileName: `${id}.ts`,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      esModuleInterop: true,
    },
    reportDiagnostics: true,
  });
  const diagnostic = result.diagnostics?.find(({ category }) => category === ts.DiagnosticCategory.Error);
  if (diagnostic) throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));

  const module: { exports: Record<string, unknown> } = { exports: {} };
  const evaluate = new Function('require', 'module', 'exports', result.outputText);
  evaluate(requireExtensionModule, module, module.exports);
  const source = await findSource(module.exports.default, id, true) ??
    await findSource(module.exports, id, false) ??
    await findSource(Object.values(module.exports), id, false);
  if (!source) throw new Error(`Extension code does not export a Kaniyomi source with id "${id}"`);
  return source;
}
