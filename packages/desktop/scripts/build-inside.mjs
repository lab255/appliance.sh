// Builds the Mac app for a package that is updated as a whole: without its own
// updater, and with `ApplianceInside` in its Info.plist. It makes only the .app.
// That is signed with the Developer ID when there is one, and not notarised, as
// Apple looks at the whole package. No key for updates is needed.
//
//   pnpm --filter @appliance.sh/desktop tauri:build:inside
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkInside, PROGRAMS } from './check-inside.mjs';
import { resolveSigningIdentity } from './macos-signing.mjs';

/** The file for each right. None of the programs has more than one. */
const ENTITLEMENTS = {
  'com.apple.security.cs.allow-jit': fileURLToPath(new URL('command.entitlements', import.meta.url)),
  'com.apple.security.virtualization': fileURLToPath(new URL('../../vm/vz.entitlements', import.meta.url)),
};

/**
 * Signs each program on its own, and the app with its main program last. They
 * have the hardened runtime also when there is no identity, as that decides what
 * they can do. Any signature and entitlement from before is gone.
 */
export function signInside(app, identity, step) {
  for (const { path, id, rights } of PROGRAMS) {
    const options = ['--force', '--options', 'runtime', '--identifier', id, '--sign', identity ?? '-'];
    if (identity) options.push('--timestamp');
    if (rights.length) options.push('--entitlements', ENTITLEMENTS[rights]);
    step('codesign', ...options, join(app, path));
  }
}

/** Makes the app and returns its path. `run` starts a program in `desktop`. */
export function buildInside({ desktop, run, identity, check, env = process.env }) {
  const target = join(desktop, 'src-tauri/target');
  const app = join(target, 'release/bundle/macos/Appliance.app');
  const signer = identity();
  env = { ...env };
  // With these, Tauri would sign the app or have it notarised by itself, or sign updates.
  for (const name of Object.keys(env)) if (/^(APPLE|TAURI_SIGNING)_/.test(name)) delete env[name];
  const step = (...command) => run(command, env);

  // The same steps as for a release: see tauri:build:release.
  for (const name of ['deps:build', 'sidecar:build', 'cli:bundle', 'vm:build', 'vm:bundle', 'apiserver:clear'])
    step('pnpm', 'run', name);
  // The version is that of package.json. The one in tauri.conf.json is only changed for a release.
  const { version } = JSON.parse(readFileSync(join(desktop, 'package.json'), 'utf8'));
  const configs = [
    'src-tauri/tauri.release.conf.json',
    'src-tauri/tauri.inside.conf.json',
    JSON.stringify({ version }),
  ];
  const options = configs.flatMap((config) => ['--config', config]);
  const cargo = ['--locked', '--no-default-features', '--features', 'inside', '--target-dir', target];
  // Without the app of an earlier build, what is there afterwards is the new one.
  rmSync(app, { recursive: true, force: true });
  step('pnpm', 'exec', 'tauri', 'build', ...options, '--', ...cargo);
  if (!existsSync(app)) throw new Error(`The build did not put the app in ${app}`);

  if (!signer) console.log('No Developer ID is here, so the app is signed for this computer only.');
  signInside(app, signer, step);
  check(app, version);
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.platform !== 'darwin') {
    console.error('The package is for macOS, so this needs a Mac.');
    process.exit(1);
  }
  const desktop = join(dirname(fileURLToPath(import.meta.url)), '..');
  const run = ([program, ...args], env) => execFileSync(program, args, { cwd: desktop, env, stdio: 'inherit' });
  const app = buildInside({ desktop, run, identity: resolveSigningIdentity, check: checkInside });
  console.log(`Made ${app}`);
}
