// Builds the page that Appliance hands out itself, and lists its files with what
// is in each. Nothing that is not on the list is handed out: src/serve/files.ts.
//
//   node scripts/with-aluminium.mjs web node scripts/web-files.mjs [folder]

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';

const root = new URL('../', import.meta.url);
const folder = resolve(process.argv[2] ?? fileURLToPath(new URL('dist/desktop', root)));
await build({
  configFile: fileURLToPath(new URL('vite.real.config.ts', root)),
  logLevel: 'warn',
  build: { outDir: folder },
});

const PAGE = 'desktop.html';
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};
const sha256 = (body) => createHash('sha256').update(body).digest('hex');
const paths = readdirSync(folder, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) =>
    join(entry.parentPath, entry.name)
      .slice(folder.length + 1)
      .replaceAll('\\', '/')
  )
  .sort();

// The same files are the same build, and the page has the names of all others in it.
const page = readFileSync(join(folder, PAGE), 'utf8');
if (page.split('%BUILD%').length !== 2) throw new Error(`${PAGE} has not one place for the build`);
const all = paths.map((path) => `${path} ${sha256(readFileSync(join(folder, path)))}`).join('\n');
const id = sha256(all).slice(0, 32);
writeFileSync(join(folder, PAGE), page.replace('%BUILD%', id));

const files = paths.map((path) => {
  const type = TYPES[extname(path)];
  if (!type) throw new Error(`${path} is of no kind that is handed out`);
  return { path, type, sha256: sha256(readFileSync(join(folder, path))) };
});
writeFileSync(join(folder, 'files.json'), `${JSON.stringify({ build: id, files }, null, 2)}\n`);
console.log(`${files.length} files, build ${id}`);
