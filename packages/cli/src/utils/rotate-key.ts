import { createApplianceClient } from '@appliance.sh/sdk';
import type { ActiveLogin } from './credentials.js';
import { idsOf, isKeyId, saveNewKey, withoutAnswer } from './new-key.js';
import { upsertProfile } from './profile-store.js';

export interface RotatedKey {
  keyId: string;
  /** The Keychain is the place for this key, but did not take it: it is in
   *  profiles.json, and the desktop app keeps using the old one. */
  credentialWriteFailed: boolean;
  /** Set when the list of the server does not confirm that the old key is gone. */
  oldKeyProblem?: string;
  /** Only an admin can get that list. */
  isAdmin: boolean;
}

/**
 * Give a profile a new key and take the old one back.
 *
 * An admin's old key stays valid until the new one is checked and saved. Only
 * an admin may make a key, so for the others, and for an old server, the server
 * does both at once: the old key is gone when the new one arrives.
 */
export async function rotateKey({ name, profile, credentials: old, seen }: ActiveLogin): Promise<RotatedKey> {
  const { apiUrl } = old;
  const clientFor = (keyId: string, secret: string) =>
    createApplianceClient({ baseUrl: apiUrl, credentials: { keyId, secret }, product: 'cli' });
  const oldClient = clientFor(old.keyId, old.secret);

  const self = await oldClient.whoami();
  // An old server does not have this question.
  if (!self.success && !isNotFound(self.error)) throw new Error(withoutAnswer(self.error));
  const isAdmin = self.success && self.data?.role === 'admin';

  const make = async () => {
    const made = isAdmin ? await oldClient.createKey(self.data.name, self.data.role) : await oldClient.rotateKey();
    if (made.success) return made.data;
    if (!isNotFound(made.error)) throw made.error;
    throw new Error(`${made.error.message}. This server may be too old to rotate keys: upgrade it and try again.`);
  };
  let credentialWriteFailed = false;
  const key = await saveNewKey({ apiUrl, savedUrl: profile.apiUrl, names: [name], seen }, make, ({ id, secret }) => {
    ({ credentialWriteFailed } = upsertProfile(name, { ...profile, keyId: id, secret }));
    return [name];
  }).catch((cause: Error) => {
    throw isAdmin ? new Error(`${cause.message}\nThe previous key ${old.keyId} was not revoked.`) : cause;
  });

  const newClient = clientFor(key.id, key.secret);
  const revoked = isAdmin ? await newClient.deleteKey(old.keyId) : null;
  // Only the list says which keys the server still has, and only an admin gets it.
  const list = await newClient.listKeys();
  const ids = list.success ? idsOf(list.data) : null;
  if (ids?.every(isKeyId) && ids.includes(key.id) && !ids.includes(old.keyId)) {
    return { keyId: key.id, credentialWriteFailed, isAdmin };
  }
  const failed = [revoked, list].find((result) => result && !result.success);
  const answer = ids?.includes(old.keyId) ? 'the server still has it' : 'the server gave no full list of its keys';
  const reason = failed && !failed.success ? withoutAnswer(failed.error) : answer;
  return {
    keyId: key.id,
    credentialWriteFailed,
    isAdmin,
    oldKeyProblem:
      `The previous key ${old.keyId} may still work: its removal is not confirmed (${reason}).\n` +
      (isAdmin ? 'Look' : 'Ask an admin to look') +
      ' in the web console, under Settings → People with access, and remove it if it is still there.',
  };
}

const isNotFound = (error: Error) => /^HTTP 404\b/.test(error.message);
