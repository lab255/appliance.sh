import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

// @ts-expect-error a script without types
import { checkLike, checkNoOthers, checkPrograms, DIFFERENT, differences, PROGRAMS } from '../scripts/check-inside.mjs';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), Channel: class {} }));
// Without the browser router that the package starts.
vi.mock('@appliance.sh/app', () => import('../../app/src/lib/app-window'));

const read = (file: string) => readFileSync(new URL(`../src-tauri/${file}`, import.meta.url), 'utf8');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it('has an updater, unless it is built for the inside of a package', async () => {
  const { tauriHost } = await import('./host');
  expect(tauriHost.updater).toBeDefined();
  expect(tauriHost.updatedWithPackage).toBeUndefined();
  expect(tauriHost.desktopSwitch).toBeUndefined();
  expect(tauriHost.newerVersion).toBeUndefined();

  vi.resetModules();
  vi.stubEnv('MODE', 'inside');
  const { tauriHost: inside } = await import('./host');
  expect(inside.updater).toBeUndefined();
  expect(inside.updatedWithPackage).toBe(true);
  expect(inside.desktopSwitch).toBeDefined();
  expect(inside.newerVersion).toBeDefined();
});

it('names the updater only where a build without it does not look', () => {
  // build.rs reads this one permissions file alone then.
  expect(readdirSync(new URL('../src-tauri/capabilities', import.meta.url)).sort()).toEqual([
    'default.json',
    'updater.json',
  ]);
  expect(JSON.parse(read('capabilities/default.json')).permissions.join()).not.toMatch(/updater|process/);
  expect(JSON.parse(read('capabilities/updater.json')).permissions).toEqual(['updater:default', 'process:default']);
  // Merged over the ordinary settings: nothing of the feed or its key is left.
  expect(Object.keys(JSON.parse(read('tauri.conf.json')).plugins)).toEqual(['updater']);
  const { bundle, plugins } = JSON.parse(read('tauri.inside.conf.json'));
  expect(plugins).toEqual({ updater: null });
  expect(bundle).toMatchObject({ targets: ['app'], createUpdaterArtifacts: false });
});

it('changes nothing in Info.plist but the shown name and its own mark', () => {
  const keys = [...read('Info.inside.plist').matchAll(/<key>(.+)<\/key>/g)].map(([, key]) => key);
  expect(keys.sort()).toEqual(DIFFERENT);
  const ordinary = { CFBundleName: 'Appliance', CFBundleIdentifier: 'a', NSAppTransportSecurity: { b: { c: true } } };
  const inside = { ...ordinary, CFBundleName: 'Appliance Classic', ApplianceInside: true };
  expect(differences(inside, ordinary)).toEqual(['ApplianceInside', 'CFBundleName']);
  const others = { CFBundleURLTypes: [], CFBundleIdentifier: 'z', NSAppTransportSecurity: { b: { c: false } } };
  expect(differences({ ...ordinary, ...others }, ordinary)).toEqual([
    'CFBundleIdentifier',
    'CFBundleURLTypes',
    'NSAppTransportSecurity',
  ]);
});

const VIRTUALIZATION = 'com.apple.security.virtualization';
const COMPILING = 'com.apple.security.cs.allow-jit';
/** What codesign answers for a program with this one right. */
const newer = (right: string) => `[Dict]\n\t[Key] ${right}\n\t[Value]\n\t\t[Bool] true\n`;
const older = (right: string) =>
  '<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "https://www.apple.com/DTDs/PropertyList-1.0.dtd">' +
  `<plist version="1.0"><dict><key>${right}</key><true/></dict></plist>\n`;
/** The path that a command is about. The scripts run on a Mac, the tests also on Windows. */
const pathIn = (options: string[]) => options.at(-1)!.replaceAll('\\', '/');

it('compares what macOS knows the app by, and takes no empty answer', () => {
  const ordinary = { CFBundleName: 'Appliance', CFBundleDisplayName: 'Appliance' };
  const inside = { CFBundleName: 'Classic', CFBundleDisplayName: 'Classic', ApplianceInside: true };
  /** Stands in for the system's programs. `change` may change what one says of a program. */
  const compare = (change: (right: string, asked: string, app: string) => string, team: string | null = 'ABCDE12345') =>
    checkLike('/in', '/out', team, (program: string, ...options: string[]) => {
      const path = pathIn(options);
      const app = path.startsWith('/in') ? 'in' : 'out';
      if (program === 'plutil') return JSON.stringify(app === 'in' ? inside : ordinary);
      const file = path.split('/').at(-1)!;
      const id = ['in', 'out'].includes(file) ? 'sh.appliance.desktop' : file;
      // Only the command inside the package may compile while it runs.
      const right = file === 'appliance-vm' ? VIRTUALIZATION : path === '/in/Contents/MacOS/appliance' && COMPILING;
      const answers: Record<string, string> = {
        '-d -r-': `designated => identifier "${id}" and anchor apple generic and certificate leaf[subject.OU] = ABCDE12345\n`,
        '-d --entitlements -': right ? newer(right) : '',
        '-d --entitlements - --xml': right ? older(right) : '',
        '-dv': `Identifier=${id}\nCodeDirectory v=20500 flags=0x10000(runtime) hashes=1\n`,
      };
      const what = options.slice(0, -1).join(' ');
      return change(answers[what], `${file} ${what}`, app);
    });
  const only = (asked: string, answer: (right: string) => string) => () =>
    compare((right, what) => (what === asked ? answer(right) : right));

  compare((right) => right);
  // A released program has no older form.
  compare((right, what) => (what.endsWith('--xml') ? '' : right));

  expect(() => compare(() => '')).toThrow(/another identifier/);
  expect(only('appliance -d -r-', () => '')).toThrow(/requirement/);
  expect(only('appliance-vm -d --entitlements -', () => '')).toThrow(/entitlements/);
  expect(only('appliance-vm -dv', () => '')).toThrow(/another identifier/);
  expect(only('appliance -dv', (right) => right.replace('0x10000(runtime)', '0x0(none)'))).toThrow(
    /no hardened runtime/
  );
  // The same in both apps, and wrong.
  for (const what of ['in', 'appliance', 'appliance-credhelper', 'appliance-vm'])
    expect(only(`${what} -d --entitlements -`, (right) => `${right}[Key] com.apple.security.cs.allow-jit\n`)).toThrow(
      /entitlements/
    );
  expect(only('appliance -d --entitlements - --xml', () => '<key>x</key>')).toThrow(/older form/);
  // White space is part of a name.
  for (const wrong of [VIRTUALIZATION.replace('ization', ' ization'), `${VIRTUALIZATION} `, ` ${VIRTUALIZATION}`]) {
    const renamed = (right: string) => right.replace(VIRTUALIZATION, wrong);
    expect(only('appliance-vm -d --entitlements -', renamed)).toThrow(/entitlements/);
    expect(only('appliance-vm -d --entitlements - --xml', renamed)).toThrow(/older form/);
  }
  // The right name with another value, or with none.
  for (const wrong of ['\t\t[Bool] false\n', '\t\t[String] true\n', ''])
    expect(only('appliance-vm -d --entitlements -', (right) => right.replace(/\t\t.*\n/, wrong))).toThrow(
      /entitlements/
    );
  for (const wrong of ['<false/>', '<string>true</string>', ''])
    expect(only('appliance-vm -d --entitlements - --xml', (right) => right.replace('<true/>', wrong))).toThrow(
      /older form/
    );
  expect(only('appliance -d -r-', (right) => right.replace('"appliance"', '"appliance-vm"'))).toThrow(/requirement/);
  expect(only('appliance-vm -d -r-', (right) => right.replace('ABCDE', 'XYZAB'))).toThrow(/requirement/);
  // Only one of the two.
  expect(() =>
    compare((right, what, app) =>
      app === 'in' && what.includes('-r-') ? right.replace('generic', 'generic and x') : right
    )
  ).toThrow();
  for (const team of [null, '', 'ABCDE1234.']) expect(() => compare((right) => right, team)).toThrow(/name the team/);
});

it('needs no other app to look at the programs, nor somebody who signed them', () => {
  const answer =
    (rights: string, command = newer(COMPILING)) =>
    (_: string, ...options: string[]) => {
      const file = pathIn(options).split('/').at(-1)!;
      if (options[0] === '-dv')
        return `Identifier=${file === 'in' ? 'sh.appliance.desktop' : file}\nCodeDirectory flags=0x10002(adhoc,runtime)\n`;
      if (options.includes('--xml')) return '';
      if (file === 'appliance-vm') return newer(VIRTUALIZATION);
      return file === 'appliance' ? command : rights;
    };
  checkPrograms('/in', answer(''));
  expect(() => checkPrograms('/in', answer(newer(VIRTUALIZATION)))).toThrow(/entitlements/);
  // The command has to have its right, and no other.
  expect(() => checkPrograms('/in', answer('', ''))).toThrow(/appliance: entitlements/);
  const wider = newer(COMPILING) + newer('com.apple.security.cs.disable-library-validation').replace('[Dict]\n', '');
  expect(() => checkPrograms('/in', answer('', wider))).toThrow(/appliance: entitlements/);
});

it('refuses a program that it does not know, wherever it is in the app', () => {
  const app = mkdtempSync(join(tmpdir(), 'check-inside-'));
  const put = (path: string, start: number[]) => {
    mkdirSync(dirname(join(app, path)), { recursive: true });
    writeFileSync(join(app, path), Buffer.from([...start, 0, 0]));
  };
  try {
    const known: string[] = PROGRAMS.map(({ path }: { path: string }) => path || 'Contents/MacOS/appliance-desktop');
    for (const path of known) put(path, [0xcf, 0xfa, 0xed, 0xfe]);
    put('Contents/Resources/apiserver-bin/linux', [0x7f, 0x45, 0x4c, 0x46]);
    expect(checkNoOthers(app)).toEqual(known.map((path) => join(app, path)).sort());
    // For one kind of processor, and for several in both sizes.
    for (const start of [
      [0xcf, 0xfa, 0xed, 0xfe],
      [0xca, 0xfe, 0xba, 0xbe],
      [0xca, 0xfe, 0xba, 0xbf],
    ]) {
      put('Contents/Resources/other/program', start);
      expect(() => checkNoOthers(app)).toThrow(/other programs/);
    }
  } finally {
    rmSync(app, { recursive: true });
  }
});
