import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterAll, afterEach, expect, it, vi } from 'vitest';

// profile-store.ts reads the home folder when it loads: never the real one.
const { home, state } = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'appliance-secret-files-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return { home, state: { refuse: '', written: [] as string[] } };
});
vi.mock('./fs-acl.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('./fs-acl.js')>();
  const writeSecretFile: typeof original.writeSecretFile = (file, ...rest) => {
    if (file === state.refuse) throw new Error(`cannot restrict ${file}`);
    original.writeSecretFile(file, ...rest);
    state.written.push(file);
  };
  return { ...original, writeSecretFile };
});
const { getOrCreateDeviceSigningKey, writeAgentCredential } = await import('./credential-store.js');
const { writeProfiles } = await import('./profile-store.js');

const other = path.join(home, 'other');
const profile = { apiUrl: 'https://example.com', keyId: 'id', secret: 'top-secret' };

/** What writes secrets, and every file that it writes, in this order. */
const writers: Array<[string, string[], () => unknown]> = [
  [
    'the device key',
    [path.join(other, 'device-entitlement-key.json')],
    () => getOrCreateDeviceSigningKey({ home: other }),
  ],
  [
    'an agent credential',
    [path.join(other, 'agent', 'claude-cred')],
    () => writeAgentCredential('claude', { kind: 'api-key', value: 'top-secret' }, { home: other }),
  ],
  [
    'profiles',
    [path.join(home, '.appliance', 'profiles.json'), path.join(home, '.appliance', 'credentials.json')],
    () => writeProfiles({ version: 1, activeProfile: 'a', profiles: { a: profile } }),
  ],
];

afterEach(() => {
  state.refuse = '';
  state.written = [];
  for (const name of fs.readdirSync(home)) fs.rmSync(path.join(home, name), { recursive: true, force: true });
});
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));

const files = () =>
  fs
    .readdirSync(home, { recursive: true, encoding: 'utf8' })
    .map((name) => path.join(home, name))
    .filter((name) => fs.statSync(name).isFile())
    .sort();

it.each(writers)(
  'writes %s only to private files',
  (_, targets, write) => {
    write();
    expect(state.written).toEqual(targets);
    expect(files()).toEqual([...targets].sort());
    if (process.platform !== 'win32') for (const file of targets) expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  },
  30_000
);

it.each(
  writers.flatMap(([, targets, write]) =>
    targets.map((file, index) => [path.basename(file), targets, index, write] as const)
  )
)(
  'does not write %s when it cannot be private',
  (_, targets, index, write) => {
    state.refuse = targets[index]!;
    let error: unknown;
    try {
      write();
    } catch (cause) {
      error = cause;
    }
    expect(error).toEqual(new Error(`cannot restrict ${targets[index]}`));
    expect(files()).toEqual(targets.slice(0, index).sort());
  },
  30_000
);
