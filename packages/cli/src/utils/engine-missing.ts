import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const RELEASES = 'https://github.com/lab255/appliance.sh/releases/latest';

export interface MissingEngine {
  /** What is wrong, without a full stop. */
  detail: string;
  remediation: string;
}

/** The packages folder of the source this runs from, or null for what is released: that is a program of its own. */
export function sourcePackages(): string | null {
  if (process.versions.bun) return null;
  const packages = fileURLToPath(new URL('../../..', import.meta.url));
  return fs.existsSync(path.join(packages, 'vm', 'Cargo.toml')) ? packages : null;
}

/** Only the app for Apple silicon installs the engine each time that it is opened. */
const installsWhenOpened = (platform: NodeJS.Platform, arch: NodeJS.Architecture) =>
  platform === 'darwin' && arch === 'arm64';

/** How the desktop app installs its engine in place of one that is there. */
export const engineAgain = (platform = process.platform, arch = process.arch) =>
  installsWhenOpened(platform, arch)
    ? 'quit the Appliance desktop app and open it again'
    : 'open the Appliance desktop app and start the Sandbox';

/** Why no engine was found that runs, and the one thing to do. */
export function missingEngine(
  platform: NodeJS.Platform = process.platform,
  isSource = sourcePackages() !== null,
  arch: NodeJS.Architecture = process.arch,
  applications = ['/Applications', path.join(os.homedir(), 'Applications')]
): MissingEngine {
  const chosen = process.env.APPLIANCE_VM;
  if (chosen) {
    return {
      detail: `the VM engine that APPLIANCE_VM names does not run: ${chosen}`,
      remediation: 'Correct APPLIANCE_VM, or remove it to use the installed engine.',
    };
  }
  if (isSource) {
    return {
      detail: 'the VM engine (appliance-vm) is not built',
      remediation: 'In packages/vm, run `cargo build && ./scripts/sign-dev.sh`.',
    };
  }
  if (platform !== 'darwin' && platform !== 'win32') {
    return {
      detail: 'this computer cannot run the VM: that needs a Mac or Windows',
      remediation: 'Use `appliance login` to work with a server that runs elsewhere.',
    };
  }
  const name = platform === 'win32' ? 'appliance-vm.exe' : 'appliance-vm';
  if (fs.existsSync(path.join(os.homedir(), '.appliance', 'bin', name))) {
    return {
      detail: 'the VM engine is installed, but it does not run. The file may be damaged',
      remediation: `${capital(engineAgain(platform, arch))}, which installs the engine again.`,
    };
  }
  // The app puts it there, and has not yet since it came to this computer.
  const app = applications.map((folder) => path.join(folder, 'Appliance.app')).find((file) => fs.existsSync(file));
  if (app && platform === 'darwin') {
    return {
      detail: `the VM engine is not installed yet. It comes with the Appliance desktop app, which is here: ${app}`,
      remediation: `${
        installsWhenOpened(platform, arch) ? 'Open the app once' : 'Open the app and choose "Set up hosting"'
      }. Then run this command again. If that does not help, update the app first.`,
    };
  }
  return {
    detail: 'the VM engine is not installed. It comes with the Appliance desktop app, and not with this command',
    remediation: `Get the desktop app from ${RELEASES} and ${
      installsWhenOpened(platform, arch) ? 'open it once' : 'open it and choose "Set up hosting"'
    }. Then run this command again.`,
  };
}

/** The same for a person whose command cannot go on. */
export function missingEngineText(missing: MissingEngine = missingEngine()): string {
  const { detail, remediation } = missing;
  return `${capital(detail)}.\nNext: ${remediation}`;
}

const capital = (text: string) => `${text[0]!.toUpperCase()}${text.slice(1)}`;
