import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';

// profile-store.ts reads the home folder when it loads: never the real one.
const { home, state } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'appliance-secret-files-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return { home, state: { refuse: false } };
});
vi.mock('./fs-acl.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./fs-acl.js')>();
  const writeSecretFile: typeof original.writeSecretFile = (...args) => {
    if (state.refuse) throw new Error('cannot restrict: refused');
    original.writeSecretFile(...args);
  };
  return { ...original, writeSecretFile };
});
const { getOrCreateDeviceSigningKey, writeAgentCredential } = await import('./credential-store.js');
const { writeProfiles } = await import('./profile-store.js');

const other = path.join(home, 'other');
const profile = { apiUrl: 'https://example.com', keyId: 'id', secret: 'top-secret' };

const writers: Array<[string, () => unknown]> = [
  ['the device key', () => getOrCreateDeviceSigningKey({ home: other })],
  [
    'an agent credential',
    () => writeAgentCredential('claude', { kind: 'api-key', value: 'top-secret' }, { home: other }),
  ],
  ['profiles', () => writeProfiles({ version: 1, activeProfile: 'a', profiles: { a: profile } })],
];

beforeEach(() => void (state.refuse = false));
afterEach(() => {
  for (const name of fs.readdirSync(home)) fs.rmSync(path.join(home, name), { recursive: true, force: true });
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

const files = () =>
  fs
    .readdirSync(home, { recursive: true, encoding: 'utf8' })
    .filter((name) => fs.statSync(path.join(home, name)).isFile());

it.each(writers)(
  'writes %s only to a file that is private',
  (_, write) => {
    state.refuse = true;
    try {
      write();
    } catch {
      // Some callers report the failure, others throw.
    }
    expect(files()).toEqual([]);

    state.refuse = false;
    write();
    expect(files().length).toBeGreaterThan(0);
    if (process.platform !== 'win32')
      for (const file of files()) expect(fs.statSync(path.join(home, file)).mode & 0o777).toBe(0o600);
  },
  30_000
);
