import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';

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
