// Builds the Mac app for a package that is updated as a whole: without its own
// updater, and with `ApplianceInside` in its Info.plist. It makes only the .app.
// That is signed as in a release when a Developer ID is there, and not notarised,
// as Apple looks at the whole package. No key for updates is needed.
//
//   pnpm --filter @appliance.sh/desktop tauri:build:inside
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkInside } from './check-inside.mjs';
import { resolveSigningIdentity } from './macos-signing.mjs';

/** Makes the app and returns its path. `run` starts a program in `desktop`. */
export function buildInside({ desktop, run, identity, check, env = process.env }) {
  const target = join(desktop, 'src-tauri/target');
  const app = join(target, 'release/bundle/macos/Appliance.app');
  env = { ...env, APPLE_NOTARIZE: '0' };
  // With these, Tauri would have the app notarised by itself, or sign updates.
  for (const name of Object.keys(env))
    if (/^(APPLE_ID|APPLE_PASSWORD|APPLE_API_\w+|TAURI_SIGNING_\w+)$/.test(name)) delete env[name];
  // Tauri signs with it, as it does for the app in a disk image and in an update.
  // notarize-macos.mjs signs once more after that, with other entitlements, and
  // that app is in neither.
  const signer = identity();
  if (signer) env.APPLE_SIGNING_IDENTITY = signer;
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

  if (!signer) {
    console.log('No Developer ID is here, so the app is signed for this computer only.');
    step('codesign', '--force', '--deep', '--sign', '-', app);
    // Signs again if the certificate for development is there.
    step('node', 'scripts/sign-macos.mjs', app);
  }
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
