import { describe, expect, it, vi } from 'vitest';
import { savedKeyWorks } from './saved-key.js';

const mocks = vi.hoisted(() => ({
  createApplianceClient: vi.fn(),
  resolveProfileSecret: vi.fn(),
  savedCredentials: vi.fn((): unknown[] => []),
}));
vi.mock('@appliance.sh/sdk', () => ({ createApplianceClient: mocks.createApplianceClient }));
vi.mock('./credential-store.js', () => ({
  resolveProfileSecret: mocks.resolveProfileSecret,
  savedCredentials: mocks.savedCredentials,
}));

const profile = { apiUrl: 'https://api.example.test', keyId: 'key', secret: '', managed: 'cli' as const };

it('asks the server with the key from the credential store, not the empty one in the file', async () => {
  mocks.resolveProfileSecret.mockReturnValue({ keyId: 'key', secret: 'from-the-store' });
  mocks.createApplianceClient.mockReturnValue({ whoami: async () => ({ success: true }) });
  await expect(savedKeyWorks('cloud', profile)).resolves.toBe(true);
  expect(mocks.resolveProfileSecret).toHaveBeenCalledWith('cloud', profile);
  expect(mocks.createApplianceClient.mock.calls[0]![0].credentials).toEqual({
    keyId: 'key',
    secret: 'from-the-store',
  });
});

it('does not call an unreadable key invalid', async () => {
  mocks.resolveProfileSecret.mockImplementation(() => {
    throw new Error('credential store is locked');
  });
  await expect(savedKeyWorks('cloud', profile)).rejects.toThrow('locked');
});

it('does not ask the server about a damaged key', async () => {
  mocks.createApplianceClient.mockClear();
  mocks.savedCredentials.mockReturnValueOnce([{ place: 'the Keychain', key: null }]);
  await expect(savedKeyWorks('cloud', profile)).rejects.toThrow('not replaced');
  expect(mocks.createApplianceClient).not.toHaveBeenCalled();
});

describe('a key that the server does not accept', () => {
  const answer = (message: string) => {
    mocks.resolveProfileSecret.mockReturnValue({ keyId: 'key', secret: 'secret' });
    const result = { success: false, error: new Error(message) };
    mocks.createApplianceClient.mockReturnValue({ whoami: async () => result });
    return savedKeyWorks('cloud', profile);
  };

  it.each(['unknown_key', 'signature_mismatch'])('does not work when the server refuses it (%s)', async (cause) => {
    await expect(answer(`HTTP 401: {"error":"no","cause":"${cause}"}`)).resolves.toBe(false);
  });

  it.each([
    'HTTP 503: unavailable',
    'HTTP 401: {"error":"no","cause":"clock_skew"}',
    'HTTP 401: Unauthorized',
    'HTTP 403: {"error":"Forbidden"}',
    'fetch failed',
  ])('is not called wrong on any other answer (%s)', async (message) => {
    await expect(answer(message)).rejects.toThrow('It was not replaced');
  });
});
