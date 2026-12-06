#!/usr/bin/env node
/**
 * Bundles `runtime/ext-host.ts` (+ built-in extensions, SDK and cheerio) into a single
 * self-contained ESM file `runtime/dist/ext-host.mjs` that runs on plain `node` (or `bun`)
 * without `node_modules` — used by packaged Tauri builds (see tauri.conf.json resources).
 *
 *   node runtime/build-ext-host.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const outfile = path.join(here, 'dist', 'ext-host.mjs');

/** Built-in registries may not exist yet in a partial checkout: substitute an empty module. */
const optionalBuiltIns = {
  name: 'optional-builtins',
  setup(b) {
    b.onResolve({ filter: /extensions\/(manga|anime)\/index\.ts$/ }, (args) => {
      const full = path.resolve(args.resolveDir, args.path);
      if (fs.existsSync(full)) return { path: full };
      console.warn(`[build-ext-host] ${path.relative(root, full)} not found — bundling an empty registry`);
      return { path: full, namespace: 'empty-registry' };
    });
    b.onLoad({ filter: /.*/, namespace: 'empty-registry' }, () => ({ contents: 'export {};', loader: 'js' }));
  },
};

await build({
  entryPoints: [path.join(here, 'ext-host.ts')],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'warning',
  plugins: [optionalBuiltIns],
  // CJS dependencies bundled into ESM still call require() for Node built-ins.
  banner: {
    js: "import { createRequire as __kaniyomiCreateRequire } from 'node:module'; const require = __kaniyomiCreateRequire(import.meta.url);",
  },
});

const size = fs.statSync(outfile).size;
console.log(`[build-ext-host] wrote ${path.relative(root, outfile)} (${(size / 1024).toFixed(0)} KiB)`);
