import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
// @ts-expect-error a script without types
import { buildInside } from '../scripts/build-inside.mjs';

let desktop: string;
let app: string;
let steps: string[][];

const put = (path: string, text: string) => {
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'made'), text);
};

/** Builds with stand-ins. `built` is where the app of this build goes. */
const build = (identity: string | null, built = app, env = {}) =>
  buildInside({
    desktop,
    env,
    identity: () => identity,
    check: (path: string, version: string) => steps.push(['check', path, version]),
    run: (command: string[], given: Record<string, string>) => {
      steps.push(command);
      expect(given).not.toHaveProperty('TAURI_SIGNING_PRIVATE_KEY');
      expect(given).not.toHaveProperty('APPLE_ID');
      if (!command.includes('tauri')) return;
      expect(given.APPLE_SIGNING_IDENTITY ?? null).toBe(identity);
      put(built, 'new');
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
  ['a Developer ID', 'Developer ID Application: Some (ABCDE12345)', []],
  ['no Developer ID', null, ['codesign', 'sign-macos']],
])('signs and checks the app that it built, with %s', (_, identity, signing) => {
  const env = { TAURI_SIGNING_PRIVATE_KEY: 'x', APPLE_ID: 'x' };
  expect(build(identity, app, env)).toBe(app);
  expect(readFileSync(join(app, 'made'), 'utf8')).toBe('new');
  const after = steps.slice(steps.findIndex((step) => step.includes('tauri')) + 1);
  expect(after).toHaveLength(signing.length + 1);
  signing.forEach((name, index) => expect(after[index].join(' ')).toContain(name));
  for (const step of after.slice(0, -1)) expect(step.at(-1)).toBe(app);
  expect(after.at(-1)).toEqual(['check', app, '1.2.3']);
});

it('signs nothing when the build put its app elsewhere', () => {
  expect(() => build(null, join(desktop, 'elsewhere/Appliance.app'))).toThrow(/did not put the app/);
  // The one of an earlier build is gone, and no step followed.
  expect(existsSync(app)).toBe(false);
  expect(steps.at(-1)).toContain('tauri');
  expect(steps.at(-1)!.slice(-2)).toEqual(['--target-dir', join(desktop, 'src-tauri/target')]);
});
