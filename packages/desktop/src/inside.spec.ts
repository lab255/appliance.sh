import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';

// @ts-expect-error a script without types
import { checkLike, DIFFERENT, differences } from '../scripts/check-inside.mjs';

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

  vi.resetModules();
  vi.stubEnv('MODE', 'inside');
  const { tauriHost: inside } = await import('./host');
  expect(inside.updater).toBeUndefined();
  expect(inside.updatedWithPackage).toBe(true);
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

it('compares what macOS knows the app by, and takes no empty answer', () => {
  const ordinary = { CFBundleName: 'Appliance', CFBundleDisplayName: 'Appliance' };
  const inside = { CFBundleName: 'Classic', CFBundleDisplayName: 'Classic', ApplianceInside: true };
  /** Stands in for the two system programs. `answer` may change what one says. */
  const compare = (answer: (app: string, what: string, right: string) => string) => () =>
    checkLike('/in', '/out', (program: string, ...args: string[]) => {
      const path = args.at(-1)!;
      const app = path.startsWith('/in') ? 'in' : 'out';
      if (program === 'plutil') return JSON.stringify(app === 'in' ? inside : ordinary);
      const file = path.split('/').at(-1)!;
      const id = file === 'in' || file === 'out' || file === 'appliance-desktop' ? 'sh.appliance.desktop' : file;
      if (args.includes('-r-')) {
        const right = `designated => identifier "${id}" and anchor apple generic and certificate leaf[subject.OU] = ABCDE12345\n`;
        return answer(app, `requirement ${id}`, right);
      }
      const right = id === 'appliance-vm' ? '[Key] com.apple.security.virtualization' : '';
      return answer(app, `entitlements ${id}`, right);
    });
  expect(compare((_app, _what, right) => right)).not.toThrow();
  expect(compare(() => '')).toThrow(/no such requirement/);
  expect(compare((_app, what, right) => (what.startsWith('entitlements') ? '' : right))).toThrow();
  // Alike, and wrong all the same.
  expect(compare((_app, what, right) => (what === 'entitlements appliance' ? 'allow-jit' : right))).toThrow(/has ent/);
  expect(compare((_app, what, right) => (what.endsWith('-vm') ? right.replace('ABC', 'XYZ') : right))).toThrow(/team/);
  // Only one of them.
  for (const what of ['requirement appliance-credhelper', 'entitlements sh.appliance.desktop'])
    expect(compare((app, asked, right) => (app === 'in' && asked === what ? `${right}x` : right))).toThrow(/differs/);
});
