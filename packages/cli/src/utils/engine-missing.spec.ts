import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { missingEngine, missingEngineText, sourcePackages } from './engine-missing';

describe('when there is no engine that runs', () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'appliance-engine-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('APPLIANCE_VM', '');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  });
  const installed = (name: string) => {
    fs.mkdirSync(path.join(home, '.appliance', 'bin'), { recursive: true });
    fs.writeFileSync(path.join(home, '.appliance', 'bin', name), '');
  };

  it.each([
    ['darwin', 'arm64', 'and open it once'],
    ['darwin', 'x64', 'and open it and choose "Set up hosting"'],
    ['win32', 'x64', 'and open it and choose "Set up hosting"'],
  ] as const)('says where it comes from, and nothing about building it (%s, %s)', (platform, arch, what) => {
    expect(missingEngineText(missingEngine(platform, false, arch, [home]))).toBe(
      'The VM engine is not installed. It comes with the Appliance desktop app, and not with this command.\n' +
        `Next: Get the desktop app from https://github.com/lab255/appliance.sh/releases/latest ${what}. ` +
        'Then run this command again.'
    );
  });

  it.each([
    ['darwin', 'arm64', 'appliance-vm', 'Quit the Appliance desktop app and open it again'],
    ['darwin', 'x64', 'appliance-vm', 'Open the Appliance desktop app and start the Sandbox'],
    ['win32', 'x64', 'appliance-vm.exe', 'Open the Appliance desktop app and start the Sandbox'],
  ] as const)('says so if it is there and does not run (%s, %s)', (platform, arch, name, what) => {
    installed(name);
    const { detail, remediation } = missingEngine(platform, false, arch);
    expect(detail).toContain('is installed, but it does not run');
    expect(remediation).toContain(what);
    expect(remediation).toContain('installs the engine again');
  });

  it.each([
    ['arm64', 'Open the app once.'],
    ['x64', 'Open the app and choose "Set up hosting".'],
  ] as const)('does not send somebody to get the app who has it (%s)', (arch, what) => {
    fs.mkdirSync(path.join(home, 'Applications', 'Appliance.app'), { recursive: true });
    const said = missingEngineText(missingEngine('darwin', false, arch, [path.join(home, 'Applications')]));
    expect(said).toContain(`which is here: ${path.join(home, 'Applications', 'Appliance.app')}`);
    expect(said).toContain(what);
    expect(said).toContain('update the app first');
    expect(said).not.toContain('releases');
  });

  it('sends nobody on Linux to an app that has no engine for it', () => {
    const said = missingEngineText(missingEngine('linux', false));
    expect(said).toContain('needs a Mac or Windows');
    expect(said).not.toContain('releases');
  });

  it('names what APPLIANCE_VM says', () => {
    vi.stubEnv('APPLIANCE_VM', '/none/appliance-vm');
    expect(missingEngineText(missingEngine('darwin', false))).toContain('APPLIANCE_VM names does not run: /none/');
  });

  it('says how to build it only to who runs this from its source', () => {
    expect(sourcePackages()).toBe(path.resolve(import.meta.dirname, '../../..') + path.sep);
    expect(missingEngine('darwin').remediation).toContain('cargo build');
  });
});
