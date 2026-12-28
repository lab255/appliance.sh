import chalk from 'chalk';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Where the CLI finds `appliance-vm`, the engine that runs the VMs.

/** Repo-checkout builds of the engine binary, resolved relative to
 *  this module's emitted file (dist/utils → the repo's packages dir) —
 *  so `appliance dev`/`server start` find it from ANY working
 *  directory, not just the repo root. Empty under the bun single
 *  binary, whose import.meta.url is not a real file. */
function repoVmBinaryCandidates(): string[] {
  if (process.versions.bun) return [];
  try {
    const packagesDir = fileURLToPath(new URL('../../..', import.meta.url));
    return [
      path.join(packagesDir, 'vm', 'target', 'release', 'appliance-vm'),
      path.join(packagesDir, 'vm', 'target', 'debug', 'appliance-vm'),
    ];
  } catch {
    return [];
  }
}

/** The engine in the desktop app that this CLI is part of, or null when the CLI
 *  is not part of one: `Appliance.app/Contents/Resources/vm-bin/` on macOS, and
 *  `vm-bin\` next to the CLI on Windows. */
export function bundledEngine(execPath: string = process.execPath, platform = process.platform): string | null {
  const folder = path.dirname(execPath);
  let engine: string;
  if (platform === 'darwin' && /\.app\/Contents\/MacOS\/appliance$/.test(execPath)) {
    engine = path.join(folder, '..', 'Resources', 'vm-bin', 'appliance-vm');
  } else if (platform === 'win32' && path.basename(execPath).toLowerCase() === 'appliance.exe') {
    engine = path.join(folder, 'vm-bin', 'appliance-vm.exe');
  } else {
    return null;
  }
  return fs.existsSync(engine) ? engine : null;
}

function sameContent(a: string, b: string): boolean {
  try {
    return fs.statSync(a).size === fs.statSync(b).size && fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return false;
  }
}

/** Put the app's engine into `~/.appliance/bin`, where the app looks for it, too.
 *  With `replace`, the one that is there is exchanged for a new file, so a
 *  running VM keeps the one that it was started from. Returns whether the engine
 *  there is now this one. It is not on Windows, for example, while a VM uses the
 *  old one. */
export function installEngine(source: string, destination: string, replace: boolean): boolean {
  if (sameContent(source, destination)) return true;
  if (!replace && fs.existsSync(destination)) return false;
  const candidate = `${destination}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
    fs.copyFileSync(source, candidate);
    fs.chmodSync(candidate, 0o755);
    // Unlike a rename, a link never replaces what is there by now.
    if (replace) fs.renameSync(candidate, destination);
    else fs.linkSync(candidate, destination);
  } catch {
    // Compared below: another command may have done the same at the same time.
  }
  try {
    fs.rmSync(candidate, { force: true });
  } catch {
    // No access to the folder, so the candidate is not there either.
  }
  return sameContent(source, destination);
}

/** The engine for a CLI that is part of the app: always the one of that app, so
 *  that both have the same version.
 *
 *  On macOS it runs from the app. There can be more than one copy of the app, so
 *  the shared engine is only added when there is none, and never replaced: an old
 *  copy must not put its engine in the place of a newer one. The app replaces it
 *  before it starts a VM.
 *
 *  On Windows there is one app per user, and an update can't replace a file that
 *  a VM runs from. So the engine runs from `~/.appliance/bin`, and from the app
 *  only when it could not be put there. */
export function engineOfApp(bundled: string, managed: string, platform = process.platform): string {
  const replace = platform === 'win32';
  return installEngine(bundled, managed, replace) && replace ? managed : bundled;
}

/** Resolve the appliance-vm binary that `runVm` would invoke, or null
 *  when none is runnable. Resolution order: explicit override → the app
 *  this CLI is part of → managed install (~/.appliance/bin) → PATH → the
 *  repo build, which keeps `pnpm`-checkout workflows working.
 *  Returns the path without exiting so callers that only want to inspect
 *  the binary (e.g. the dev-signing preflight) can probe it safely.
 *  `timeLeft` is asked anew before each candidate. */
export function resolveVmBinary(timeLeft?: () => number): string | null {
  const managed = path.join(os.homedir(), '.appliance', 'bin', 'appliance-vm');
  const bundled = bundledEngine();
  const override = process.env.APPLIANCE_VM;
  const candidates = [
    override,
    !override && bundled && engineOfApp(bundled, path.join(path.dirname(managed), path.basename(bundled))),
    managed,
    'appliance-vm',
    // Repo-checkout fallbacks: relative to this module first (works
    // from any cwd), then the working directory (legacy behavior).
    ...repoVmBinaryCandidates(),
    path.resolve('packages/vm/target/release/appliance-vm'),
    path.resolve('packages/vm/target/debug/appliance-vm'),
  ].filter((c): c is string => Boolean(c));
  for (const candidate of candidates) {
    const timeout = timeLeft?.();
    if (timeout !== undefined && timeout <= 0) return null;
    const probe = spawnSync(candidate, ['--version'], { stdio: 'ignore', timeout });
    if (probe.status === 0) return candidate;
  }
  return null;
}

/** What to do when there is no engine. */
export function engineMissing(platform = process.platform): string {
  return platform === 'linux'
    ? 'VMs do not run on Linux yet. Use `appliance login` to work with a server instead.'
    : 'The VM engine (appliance-vm) is not installed. It comes with the Appliance desktop app: ' +
        'https://github.com/lab255/appliance.sh/releases/latest. Open the app and choose Set up hosting.\n' +
        'In a source checkout, run `cargo build && ./scripts/sign-dev.sh` in packages/vm, or set APPLIANCE_VM.';
}

export function vmBinary(): string {
  const bin = resolveVmBinary();
  if (bin) return bin;
  console.error(chalk.red(engineMissing()));
  process.exit(1);
}
