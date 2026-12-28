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

/** Put the app's engine into `~/.appliance/bin`, as the app does before it
 *  starts a VM. So the CLI works before the app was opened once, and uses the
 *  engine of its own version after an update. A running VM keeps the file that
 *  it was started from. Returns false when the engine could not be put there,
 *  for example on Windows while a VM uses the old one. */
export function installEngine(source: string, destination: string): boolean {
  if (sameContent(source, destination)) return true;
  const candidate = `${destination}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
    fs.copyFileSync(source, candidate);
    fs.chmodSync(candidate, 0o755);
    fs.renameSync(candidate, destination);
    return true;
  } catch {
    fs.rmSync(candidate, { force: true });
    return false;
  }
}

let engineInstalled = false;

/** Resolve the appliance-vm binary that `runVm` would invoke, or null
 *  when none is runnable. Resolution order: explicit override → managed
 *  install → the app this CLI is part of → PATH → the repo build. The
 *  desktop app and its CLI install into ~/.appliance/bin; the repo paths
 *  keep `pnpm`-checkout workflows working.
 *  Returns the path without exiting so callers that only want to inspect
 *  the binary (e.g. the dev-signing preflight) can probe it safely.
 *  `timeLeft` is asked anew before each candidate. */
export function resolveVmBinary(timeLeft?: () => number): string | null {
  const managed = path.join(os.homedir(), '.appliance', 'bin', 'appliance-vm');
  const bundled = bundledEngine();
  if (bundled && !process.env.APPLIANCE_VM && !engineInstalled) {
    engineInstalled = true;
    installEngine(bundled, path.join(path.dirname(managed), path.basename(bundled)));
  }
  const candidates = [
    process.env.APPLIANCE_VM,
    managed,
    bundled,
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
        'https://github.com/lab255/appliance.sh/releases/latest. Open the app once and set up the local runtime.\n' +
        'In a source checkout, run `cargo build && ./scripts/sign-dev.sh` in packages/vm, or set APPLIANCE_VM.';
}

export function vmBinary(): string {
  const bin = resolveVmBinary();
  if (bin) return bin;
  console.error(chalk.red(engineMissing()));
  process.exit(1);
}
