import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';
import type * as CredentialStore from './credential-store.js';

const mocks = vi.hoisted(() => ({ home: '', deleteProfileCredential: vi.fn() }));
vi.mock('node:os', async (original) => ({ ...(await original<typeof os>()), homedir: () => mocks.home }));
// As on a system without a credential store of its own.
vi.mock('./credential-store.js', async (original) => {
  const store = await original<typeof CredentialStore>();
  const linux = { platform: 'linux' as const };
  return {
    ...store,
    migrateWindowsCredentialFiles: vi.fn(),
    checkCredentialStoreTakesKeys: () => {},
    deleteProfileCredential: mocks.deleteProfileCredential,
    ...Object.fromEntries(
      (['savedCredentials', 'persistProfileCredential', 'keepProfileCredential'] as const).map((name) => [
        name,
        (id: string, profile: never) => store[name](id, profile, linux),
      ])
    ),
  };
});

mocks.home = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-store-'));
afterAll(() => fs.rmSync(mocks.home, { recursive: true, force: true }));

it('deletes the stored key of a profile that the engine has already removed', async () => {
  fs.mkdirSync(path.join(mocks.home, '.appliance'));
  const { removeProfile } = await import('./profile-store.js');
  expect(removeProfile('microvm-gone')).toBe(false);
  expect(mocks.deleteProfileCredential).toHaveBeenCalledWith('microvm-gone', {});
});

it('keeps what credentials.json has next to the login, and a file that is damaged', async () => {
  const { removeProfile, upsertProfile } = await import('./profile-store.js');
  const file = path.join(mocks.home, '.appliance', 'credentials.json');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const login = { apiUrl: 'https://api.example.com', keyId: 'k', secret: 's', managed: 'cli' } as const;
  const able = { refreshToken: 'r' };
  fs.writeFileSync(file, JSON.stringify({ able }));
  upsertProfile('prod', login);
  expect(read()).toEqual({ able, apiUrl: login.apiUrl, keyId: 'k', secret: 's' });
  removeProfile('prod');
  expect(read()).toEqual({ able });

  for (const damaged of ['{"able":{"refreshTok', '[]']) {
    fs.writeFileSync(file, damaged);
    upsertProfile('prod', login);
    removeProfile('prod');
    expect(fs.readFileSync(file, 'utf8')).toBe(damaged);
  }
});

it.each(['{"profiles": {"work": {"apiUrl"', '[]', '{"profiles": {"work": "x"}}'])(
  'does not write over damaged profiles (%s)',
  async (damaged) => {
    const { PROFILES_FILE, removeProfile, setActiveProfile, upsertProfile } = await import('./profile-store.js');
    fs.writeFileSync(PROFILES_FILE, damaged);
    mocks.deleteProfileCredential.mockClear();
    const login = { apiUrl: 'https://api.example.com', keyId: 'k', secret: 's', managed: 'cli' } as const;
    for (const change of [
      () => upsertProfile('prod', login),
      () => removeProfile('work'),
      () => setActiveProfile('work'),
    ]) {
      expect(change).toThrow(`Could not read ${PROFILES_FILE}, so nothing was changed`);
    }
    expect(fs.readFileSync(PROFILES_FILE, 'utf8')).toBe(damaged);
    expect(mocks.deleteProfileCredential).not.toHaveBeenCalled();
    fs.unlinkSync(PROFILES_FILE);
  }
);
