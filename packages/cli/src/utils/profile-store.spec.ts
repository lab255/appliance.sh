import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ home: '', deleteProfileCredential: vi.fn() }));
vi.mock('node:os', async (original) => ({ ...(await original<typeof os>()), homedir: () => mocks.home }));
vi.mock('./credential-store.js', async (original) => ({
  ...(await original<object>()),
  migrateWindowsCredentialFiles: vi.fn(),
  deleteProfileCredential: mocks.deleteProfileCredential,
}));

mocks.home = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-store-'));
afterAll(() => fs.rmSync(mocks.home, { recursive: true, force: true }));

it('deletes the stored key of a profile that the engine has already removed', async () => {
  fs.mkdirSync(path.join(mocks.home, '.appliance'));
  const { removeProfile } = await import('./profile-store.js');
  expect(removeProfile('microvm-gone')).toBe(false);
  expect(mocks.deleteProfileCredential).toHaveBeenCalledWith('microvm-gone', {});
});
