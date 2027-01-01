import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
// @ts-expect-error a script without types
import { buildInside } from '../scripts/build-inside.mjs';

const virtualization = fileURLToPath(new URL('../../vm/vz.entitlements', import.meta.url));
const compiling = fileURLToPath(new URL('../scripts/command.entitlements', import.meta.url));

let desktop: string;
let app: string;
let steps: string[][];

const put = (path: string, text: string) => {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'made'), text);
};

/** Builds with stand-ins. `built` is where the app of this build goes. */
const build = (identity: string | null, built = app, env = { PATH: 'x' }) =>
  buildInside({
    desktop,
    env,
    identity: () => identity,
    check: (path: string, version: string) => steps.push(['check', path, version]),
    run: (command: string[], given: Record<string, string>) => {
      steps.push(command);
      // Nothing with which Tauri would sign, or have something notarised, by itself.
      expect(given).toEqual({ PATH: 'x' });
      if (command.includes('tauri')) put(built, 'new');
    },
  });

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  desktop = mkdtempSync(join(tmpdir(), 'build-inside-'));
  writeFileSync(join(desktop, 'package.json'), '{"version":"1.2.3"}');
  const bundles = join(desktop, 'src-tauri/target/release/bundle/macos');
  app = join(bundles, 'Appliance.app');
  put(app, 'old');
  // One that a search for the first app would find.
  put(join(bundles, 'A.app'), 'other');
  steps = [];
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(desktop, { recursive: true });
});

it.each([
  ['a Developer ID', 'Developer ID Application: Some (ABCDE12345)', ['--timestamp']],
  ['no Developer ID', null, []],
])('signs and checks the app that it built, with %s', (_, identity, timestamp) => {
  const env = {
    PATH: 'x',
    TAURI_SIGNING_PRIVATE_KEY: 'x',
    APPLE_ID: 'x',
    APPLE_CERTIFICATE: 'x',
    APPLE_SIGNING_IDENTITY: 'x',
  };
  expect(build(identity, app, env)).toBe(app);
  expect(readFileSync(join(app, 'made'), 'utf8')).toBe('new');
  const sign = (id: string, path: string, ...rights: string[]) => [
    ...['codesign', '--force', '--options', 'runtime', '--identifier', id, '--sign', identity ?? '-'],
    ...timestamp,
    ...rights,
    join(app, path),
  ];
  // Each on its own, the app last, and only two with an entitlement, one each.
  expect(steps.slice(steps.findIndex((step) => step.includes('tauri')) + 1)).toEqual([
    sign('appliance', 'Contents/MacOS/appliance', '--entitlements', compiling),
    sign('appliance-credhelper', 'Contents/MacOS/appliance-credhelper'),
    sign('appliance-vm', 'Contents/Resources/vm-bin/appliance-vm', '--entitlements', virtualization),
    sign('sh.appliance.desktop', ''),
    ['check', app, '1.2.3'],
  ]);
  const keys = (file: string) => readFileSync(file, 'utf8').match(/<key>.*<\/key>/g);
  expect(keys(virtualization)).toEqual(['<key>com.apple.security.virtualization</key>']);
  expect(keys(compiling)).toEqual(['<key>com.apple.security.cs.allow-jit</key>']);
});

it('signs nothing when the build put its app elsewhere', () => {
  expect(() => build(null, join(desktop, 'elsewhere/Appliance.app'))).toThrow(/did not put the app/);
  // The one of an earlier build is gone, and no step followed.
  expect(existsSync(app)).toBe(false);
  expect(steps.at(-1)).toContain('tauri');
  expect(steps.at(-1)!.slice(-2)).toEqual(['--target-dir', join(desktop, 'src-tauri/target')]);
});
