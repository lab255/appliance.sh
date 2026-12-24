#!/usr/bin/env node
// Gets Aluminium into .aluminium/: its TypeScript package with our patch,
// the native addon for this computer, and the core compiled for browsers.
//
// Aluminium has no published packages yet, so this builds a pinned commit.
// It needs git and Rust, and for the browser once:
//   rustup target add wasm32-unknown-unknown
//
// `--native` or `--web` builds only that half.

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REV = '405fbe53f51792317c96f13b3e52fa40261fd483';
const SOURCE = process.env.ALUMINIUM_SOURCE ?? 'https://github.com/lab255/aluminium';
const here = fileURLToPath(new URL('..', import.meta.url));
const root = join(here, '.aluminium');
const patch = join(here, 'aluminium', 'aluminium.patch');

function run(command, args, cwd) {
  const { status, error } = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (error || status !== 0) {
    console.error(`setup: ${command} ${args[0]} failed${error ? `: ${error.message}` : ''}`);
    process.exit(1);
  }
}

if (!existsSync(join(root, '.git')))
  run('git', ['clone', '-c', 'core.autocrlf=false', '--template=', '--no-checkout', '--quiet', SOURCE, root], here);
// Only ever our own checkout: it is made here, and ignored by git.
run('git', ['checkout', '--quiet', '--force', REV], root);
run('git', ['apply', patch], root);

const only = process.argv[2];
if (only !== '--web') run('cargo', ['build', '--locked', '--release', '-p', 'aluminium-node'], root);
if (only !== '--native') {
  const web = join(here, 'aluminium', 'web');
  const target = join(root, 'target');
  run('cargo', ['build', '--locked', '--release', '--target', 'wasm32-unknown-unknown', '--target-dir', target], web);
  mkdirSync(join(root, 'public'), { recursive: true });
  copyFileSync(
    join(target, 'wasm32-unknown-unknown', 'release', 'aluminium_web.wasm'),
    join(root, 'public', 'aluminium_web.wasm')
  );
}
console.log('Aluminium is ready.');
