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
import { here, patch, REV, root, setReady } from './aluminium.mjs';

const SOURCE = process.env.ALUMINIUM_SOURCE ?? 'https://github.com/lab255/aluminium';

function run(command, args, cwd) {
  const { status, error } = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (error || status !== 0) {
    console.error(`setup: ${command} ${args[0]} failed${error ? `: ${error.message}` : ''}`);
    process.exit(1);
  }
}

if (!existsSync(join(root, '.git'))) {
  run('git', ['init', '--template=', '--quiet', root], here);
  // The patch has Unix line endings, so on Windows too the files it changes need them.
  run('git', ['config', 'core.autocrlf', 'false'], root);
}
const has = spawnSync('git', ['cat-file', '-e', `${REV}^{commit}`], { cwd: root }).status === 0;
if (!has) run('git', ['fetch', '--quiet', '--depth=1', SOURCE, REV], root);
// Only ever our own checkout: it is made here, and ignored by git.
run('git', ['checkout', '--quiet', '--force', '--detach', REV], root);
run('git', ['apply', patch], root);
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
