import { createApplianceClient } from '@appliance.sh/sdk';
import type { KeychainApiKey, SavedCredential } from './credential-store.js';
import { saveNewKey } from './new-key.js';
import { keyWithoutProfile, readVmLogins, saveVmLogins, withProfilesLock, type VmLogins } from './profile-store.js';
import { isKeyRefusal } from './saved-key.js';
import { isVmLogin, profilesForVm } from './vm-login.js';

// Which of the saved keys of a VM work. Only the VM's own server can say that,
// and a key is replaced only when the server refuses it.

/** What is known of the key that is saved for one login. */
export type LoginKey =
  | { state: 'none' }
  | { state: 'refused' }
  /** With `isSplit`, another place has a key for it that the server refuses, or the id of one. */
  | { state: 'works'; key: KeychainApiKey; isSplit: boolean }
  /** Not to be changed, although `isUsable` when one of its keys works. */
  | { state: 'unsettled'; reason: string; isUsable: boolean };

/** The different keys that are saved for a login, however many places have them. */
export function distinctKeys(saved: SavedCredential[]): KeychainApiKey[] {
  const keys: KeychainApiKey[] = [];
  for (const { key } of saved) {
    if (key && !keys.some(({ keyId, secret }) => keyId === key.keyId && secret === key.secret)) keys.push(key);
  }
  return keys;
}

/** What a server says of a key. */
export type KeyAnswer = 'accepted' | 'refused' | 'unclear';

export async function askAboutKey(baseUrl: string, credentials: KeychainApiKey, timeout = 30_000): Promise<KeyAnswer> {
  try {
    const result = await createApplianceClient({ baseUrl, credentials, product: 'cli', timeout }).whoami();
    if (result.success) return result.data?.id === credentials.keyId ? 'accepted' : 'unclear';
    return isKeyRefusal(result.error) ? 'refused' : 'unclear';
  } catch {
    return 'unclear';
  }
}

async function checkLoginKey(apiUrl: string, name: string, { file, keys: all }: VmLogins): Promise<LoginKey> {
  const saved = all[name] ?? null;
  const unsettled = (reason: string, isUsable = false): LoginKey => ({
    state: 'unsettled',
    reason: `The login '${name}' was not changed: ${reason}`,
    isUsable,
  });
  const again = 'Log in again with `appliance login --profile ' + name + '` to choose one.';
  if (!saved)
    return unsettled('its key could not be read. Unlock the credential store of this computer and try again.');
  const damaged = saved.find(({ key }) => !key);
  if (damaged) return unsettled(`its key in ${damaged.place} is damaged. ${again}`);

  const keys = distinctKeys(saved);
  if (keys.length === 0) return { state: 'none' };
  const answers = await Promise.all(keys.map((key) => askAboutKey(apiUrl, key)));
  const accepted = keys.filter((_, index) => answers[index] === 'accepted');
  if (answers.includes('unclear')) {
    return unsettled('the server in the VM gives no clear answer about its key. Try again later.', accepted.length > 0);
  }
  // A save that was interrupted can leave the id of the key before in the profile.
  const isOldId = !!file.profiles[name] && file.profiles[name].keyId !== accepted[0]?.keyId;
  if (accepted.length === 1) return { state: 'works', key: accepted[0]!, isSplit: keys.length > 1 || isOldId };
  // Nothing says which server this key is for, so it stays.
  if (!file.profiles[name]) return unsettled(keyWithoutProfile(name, saved));
  if (keys.length === 1) return { state: 'refused' };
  const places = [...new Set(saved.map(({ place }) => place))].join(' and ');
  return unsettled(
    `it has different keys in ${places}, and the VM accepts ${accepted.length === 0 ? 'none' : 'more than one'} of them. ${again}`,
    accepted.length > 0
  );
}

/**
 * Ask the VM about the keys of its logins. When one has different keys in the
 * file and in the credential store, and only one of them works, both places get
 * that one. This also ends a save that was interrupted halfway.
 */
export async function settleVmLogins(
  vm: string,
  apiUrl: string,
  seen: VmLogins,
  names = profilesForVm(vm)
): Promise<{ keys: Map<string, LoginKey>; seen: VmLogins; credentialWriteFailed: boolean }> {
  const check = async (logins: VmLogins) => {
    const keys = new Map<string, LoginKey>();
    for (const name of names) keys.set(name, await checkLoginKey(apiUrl, name, logins));
    return keys;
  };
  const keys = await check(seen);
  const split = [...keys].flatMap(([name, key]) =>
    key.state === 'works' && key.isSplit ? [[name, key.key] as const] : []
  );
  if (split.length === 0) return { keys, seen, credentialWriteFailed: false };
  const saved = withProfilesLock(() => {
    const result = saveVmLogins(vm, apiUrl, new Map(split), seen, { outcome: 'Nothing was changed.' });
    return { ...result, seen: readVmLogins(vm) };
  });
  // What was found before says nothing of the logins as they are now.
  return { ...saved, keys: await check(saved.seen) };
}

/**
 * Give each login of a VM a key that works. One that has its own keeps it, and
 * one without gets the key of the other: the default VM has two. Only when
 * there is none at all, `mint` makes a new one. A login with a port that the VM
 * had before gets its address. With `makeActive`, every login is saved, also
 * when it is right already.
 */
export async function renewVmLogins(
  vm: string,
  apiUrl: string,
  before: VmLogins,
  mint: () => Promise<{ id: string; secret: string }>,
  options: { outcome: string; makeActive?: boolean }
): Promise<{ mintedId?: string; keyId?: string; unsettled: string[] }> {
  const { keys, seen } = await settleVmLogins(vm, apiUrl, before);
  const logins = [...keys];
  const unsettled = logins.flatMap(([, key]) => (key.state === 'unsettled' ? [key.reason] : []));
  const [[, first]] = logins as [[string, LoginKey]];
  if (first.state === 'unsettled' && !first.isUsable) throw new Error(`${options.outcome} ${first.reason}`);

  const save = (working: KeychainApiKey, outcome: string) => {
    const toSave = new Map<string, KeychainApiKey>();
    for (const [name, key] of logins) {
      const isRight = isVmLogin(seen.file.profiles[name]?.apiUrl, apiUrl);
      if (key.state === 'works' && (options.makeActive || !isRight)) toSave.set(name, key.key);
      else if (key.state === 'none' || key.state === 'refused') toSave.set(name, working);
    }
    if (toSave.size === 0) return [];
    saveVmLogins(vm, apiUrl, toSave, seen, { outcome, managed: 'cli', makeActive: options.makeActive });
    return [...toSave.keys()];
  };
  const working = logins.flatMap(([, key]) => (key.state === 'works' ? [key.key] : []))[0];
  if (working) {
    save(working, options.outcome);
    return { keyId: working.keyId, unsettled };
  }
  if (first.state === 'unsettled') return { unsettled };
  const target = { apiUrl, vm, names: profilesForVm(vm), makeActive: options.makeActive, seen: seen.states };
  const { id } = await saveNewKey(target, mint, ({ id, secret }) =>
    save({ keyId: id, secret }, `The new key ${id} was not saved.`)
  );
  return { mintedId: id, keyId: id, unsettled };
}
