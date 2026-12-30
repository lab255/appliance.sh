#!/usr/bin/env node
// Builds the Mac app for a package that is updated as a whole: without its own
// updater, and with `ApplianceInside` in its Info.plist. It makes only the .app.
// That is signed as a release is when a Developer ID is there, and not notarised,
// as Apple looks at the whole package. No key for updates is needed.
//
//   pnpm --filter @appliance.sh/desktop tauri:build:inside
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkInside } from './check-inside.mjs';

if (process.platform !== 'darwin') {
  console.error('The package is for macOS, so this needs a Mac.');
  process.exit(1);
}
const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
const env = { ...process.env, APPLE_NOTARIZE: '0' };
// With these, Tauri would have the app notarised by itself, or sign updates.
for (const name of Object.keys(env))
  if (/^(APPLE_ID|APPLE_PASSWORD|APPLE_API_\w+|TAURI_SIGNING_\w+)$/.test(name)) delete env[name];
const run = (...command) => execFileSync(command[0], command.slice(1), { cwd: desktop, env, stdio: 'inherit' });

// The same steps as for a release: see tauri:build:release.
for (const step of ['deps:build', 'sidecar:build', 'cli:bundle', 'vm:build', 'vm:bundle', 'apiserver:clear'])
  run('pnpm', 'run', step);
// The version is that of package.json. The one in tauri.conf.json is only changed for a release.
const { version } = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'));
const configs = ['src-tauri/tauri.release.conf.json', 'src-tauri/tauri.inside.conf.json', JSON.stringify({ version })];
const options = configs.flatMap((config) => ['--config', config]);
run('pnpm', 'exec', 'tauri', 'build', ...options, '--', '--locked', '--no-default-features');
// Each does nothing without its certificate. The second is the one of a release.
run('node', 'scripts/sign-macos.mjs');
run('node', 'scripts/notarize-macos.mjs');

const app = join(desktop, 'src-tauri/target/release/bundle/macos/Appliance.app');
if (spawnSync('codesign', ['--verify', '--deep', '--strict', app]).status !== 0) {
  console.log('No certificate is here, so the app is signed for this computer only.');
  run('codesign', '--force', '--deep', '--sign', '-', app);
}
checkInside(app, version);
console.log(`Made ${app}`);
