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
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { here, patch, REV, root, setReady } from './aluminium.mjs';
import { env, getSource } from './source.mjs';

const SOURCE = process.env.ALUMINIUM_SOURCE ?? 'https://github.com/lab255/aluminium';

function run(command, args, cwd) {
  const { status, error } = spawnSync(command, args, { cwd, env, stdio: 'inherit' });
  if (error || status !== 0) {
    console.error(`setup: ${command} ${args[0]} failed${error ? `: ${error.message}` : ''}`);
    process.exit(1);
  }
}

try {
  getSource({ root, rev: REV, source: SOURCE, patch });
} catch (error) {
  console.error(`setup: ${error.message}`);
  process.exit(1);
}
setReady('source');

const only = process.argv[2];
if (only !== '--web') {
  run('cargo', ['build', '--locked', '--release', '-p', 'aluminium-node'], root);
  setReady('native');
}
if (only !== '--native') {
  const web = join(here, 'aluminium', 'web');
  const target = join(root, 'target');
  run('cargo', ['build', '--locked', '--release', '--target', 'wasm32-unknown-unknown', '--target-dir', target], web);
  mkdirSync(join(root, 'public'), { recursive: true });
  copyFileSync(
    join(target, 'wasm32-unknown-unknown', 'release', 'aluminium_web.wasm'),
    join(root, 'public', 'aluminium_web.wasm')
  );
  setReady('web');
}
console.log('Aluminium is ready.');
