import { microVmGone } from './cluster-gc.js';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { ensurePrivateDirectory, writeSecretFile } from './fs-acl.js';
import {
  checkCredentialStoreTakesKeys,
  CREDENTIAL_STORE_SCHEMA,
  deleteProfileCredential,
  keepProfileCredential,
  migrateWindowsCredentialFiles,
  persistProfileCredential,
  savedCredentials,
  type KeychainApiKey,
  type SavedCredential,
} from './credential-store.js';
import { withProfilesLock as withProfilesFileLock } from './profiles-lock.js';
import { checkVmLogins, checkVmPort, isOwnLogin, profilesForVm } from './vm-login.js';

export { restrictWindowsAcl } from './fs-acl.js';

// Unified credentials store shared between the desktop and the CLI.
//
// Layout at ~/.appliance/profiles.json (mode 0600):
//   {
//     "version": 1,
//     "activeProfile": "local-runtime",
//     "profiles": {
//       "local-runtime": { "apiUrl": ..., "keyId": ..., "secret": ..., ... },
//       "prod":          { "apiUrl": ..., "keyId": ..., "secret": ..., ... }
//     }
//   }
//
// Backwards compatibility:
//   * If profiles.json is absent but the legacy ~/.appliance/credentials.json
//     exists, it is folded in as a single profile named "default".
//   * Every write to the active profile is mirrored to credentials.json so
//     that downgrading to a pre-multi-profile CLI does not lose access.
//   * The desktop's Rust side dual-writes to its own legacy location (the
//     <app-config>/config.json + macOS keychain) so a desktop downgrade is
//     similarly non-destructive.

export interface Profile {
  apiUrl: string;
  keyId: string;
  secret: string;
  /** ISO timestamp. Set on first save; not currently rewritten on updates. */
  createdAt?: string;
  /** Pulumi state backend URL for clusters bootstrapped from this device. */
  stateBackendUrl?: string | null;
  /** Original BootstrapInput, so Settings can re-run phase 1. Opaque to the CLI. */
  lastBootstrapInput?: unknown;
  /** Informational: which surface created the profile. */
  managed?: 'desktop' | 'cli';
  /** Server/profile generation marker for CloudFormation-owned installs. */
  installGeneration?: 'cloudformation-v1';
  /** CloudFormation stack that owns this profile's substrate. */
  cloudFormationStackName?: string;
  awsAccountId?: string;
  awsRegion?: string;
}

export interface ProfilesFile {
  version: 1;
  activeProfile: string | null;
  profiles: Record<string, Profile>;
  /** Non-secret migration hint only. Store/file reconciliation never trusts it. */
  credentialStore?: {
    schema: typeof CREDENTIAL_STORE_SCHEMA;
    profiles?: Record<string, 'migrated' | 'conflict' | 'missing'>;
  };
}

interface LegacyCredentials {
  apiUrl: string;
  keyId: string;
  secret: string;
}

function defaultApplianceHome(): string {
  return path.join(os.homedir(), '.appliance');
}

function profilePaths(home = defaultApplianceHome()) {
  return {
    home,
    profilesFile: path.join(home, 'profiles.json'),
    legacyCredentialsFile: path.join(home, 'credentials.json'),
    lockFile: path.join(home, 'profiles.json.lock'),
  };
}

const DEFAULT_PROFILE_PATHS = profilePaths();

/** Default profile name used when migrating a legacy single-credentials file. */
export const DEFAULT_PROFILE_NAME = 'default';

function ensureDir(): void {
  ensurePrivateDirectory(DEFAULT_PROFILE_PATHS.home);
}

/**
 * Run `fn` while holding a cross-process advisory lock on profiles.json,
 * so a CLI read-modify-write (e.g. `appliance keys rotate`) can't
 * interleave with another `appliance` process's RMW and lose a write.
 *
 * Implemented as an O_EXCL lockfile (the portable primitive Node exposes
 * without a native flock binding): create-exclusive wins the lock; on
 * contention the shared helper retries and fails closed. Native account writes
 * use this same lock in addition to their OS file lock.
 *
 * SCOPE: this serializes CLI profile RMWs and the nested Windows credential
 * migration. The helper is module-reentrant so lock order stays
 * profiles.json → credential-store without self-deadlocking.
 */
export function withProfilesLock<T>(fn: () => T): T {
  return withProfilesFileLock(DEFAULT_PROFILE_PATHS.lockFile, fn);
}

function readJson<T>(p: string): T | null {
  try {
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf-8')) as T;
  } catch {
    return null;
  }
}

function migrateFromLegacy(legacy: LegacyCredentials): ProfilesFile {
  return {
    version: 1,
    activeProfile: DEFAULT_PROFILE_NAME,
    profiles: {
      [DEFAULT_PROFILE_NAME]: {
        apiUrl: legacy.apiUrl,
        keyId: legacy.keyId,
        secret: legacy.secret,
        managed: 'cli',
      },
    },
  };
}

/**
 * Read the profiles file. Reads ~/.appliance/profiles.json when present;
 * otherwise falls back to the legacy credentials.json (folded in as the
 * "default" profile). Returns an empty store when neither file exists.
 */
export function readProfiles(options: { migrateCredentials?: boolean; home?: string } = {}): ProfilesFile {
  const paths = profilePaths(options.home);
  if (options.migrateCredentials !== false) {
    migrateWindowsCredentialFiles({
      home: paths.home,
      profilesFile: paths.profilesFile,
      legacyCredentialsFile: paths.legacyCredentialsFile,
    });
  }
  const parsed = readJson<ProfilesFile>(paths.profilesFile);
  if (parsed && parsed.profiles) {
    return parsed;
  }
  const legacy = readJson<LegacyCredentials>(paths.legacyCredentialsFile);
  if (legacy && legacy.apiUrl && legacy.keyId && legacy.secret) {
    return migrateFromLegacy(legacy);
  }
  return { version: 1, activeProfile: null, profiles: {} };
}

/** Read the profiles without moving a key into the credential store. A damaged
 *  file is an error: a write would drop every login in it. */
export function readProfilesStrict(): ProfilesFile {
  const read = (file: string): Record<string, unknown> | null => {
    let value: unknown;
    try {
      value = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
    }
    if (isObject(value)) return value;
    throw unreadable(file);
  };
  const { profilesFile, legacyCredentialsFile } = DEFAULT_PROFILE_PATHS;
  const file = read(profilesFile);
  if (file) {
    if (isObject(file.profiles) && Object.values(file.profiles).every(isObject)) return file as unknown as ProfilesFile;
    throw unreadable(profilesFile);
  }
  const legacy = read(legacyCredentialsFile) as LegacyCredentials | null;
  if (legacy?.apiUrl && legacy.keyId && legacy.secret) return migrateFromLegacy(legacy);
  return { version: 1, activeProfile: null, profiles: {} };
}

/** The profiles to change and write, after their keys were moved on Windows. */
function readProfilesToChange(): ProfilesFile {
  readProfiles();
  return readProfilesStrict();
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const unreadable = (file: string) =>
  new Error(`Could not read ${file}, so nothing was changed. Repair this file or move it away, then try again.`);

function atomicWriteJson(p: string, value: unknown): void {
  writeSecretFile(p, JSON.stringify(value, null, 2));
}

/**
 * Write the profiles file and mirror the active profile (if any) to the
 * legacy credentials.json so the pre-multi-profile CLI keeps reading the
 * same set after a downgrade.
 */
export function writeProfiles(file: ProfilesFile): void {
  return withProfilesLock(() => writeProfilesLocked(file, isOldLoginInProfiles(readProfilesStrict())));
}

/** The only function that replaces the login in credentials.json. Before
 *  anything is changed, `isOldLoginInProfiles` tells whether it may. */
function writeProfilesLocked(file: ProfilesFile, mayReplaceOldLogin: boolean): void {
  ensureDir();
  atomicWriteJson(DEFAULT_PROFILE_PATHS.profilesFile, file);
  if (!mayReplaceOldLogin) {
    const reason = 'it cannot be read, or no profile has the login that is in it';
    console.warn(`Warning: ${LEGACY_CREDENTIALS_FILE} was not changed: ${reason}.`);
    return;
  }
  const existing = readLegacyFile();
  if (!existing) return;
  // It can have more than this login, for example the account sign-in.
  const active = file.activeProfile ? file.profiles[file.activeProfile] : undefined;
  if (active) {
    const legacy: LegacyCredentials = {
      apiUrl: active.apiUrl,
      keyId: active.keyId,
      secret: active.secret,
    };
    atomicWriteJson(DEFAULT_PROFILE_PATHS.legacyCredentialsFile, { ...existing, ...legacy });
  } else if (fs.existsSync(DEFAULT_PROFILE_PATHS.legacyCredentialsFile)) {
    delete existing.apiUrl;
    delete existing.keyId;
    delete existing.secret;
    if (Object.keys(existing).length) atomicWriteJson(DEFAULT_PROFILE_PATHS.legacyCredentialsFile, existing);
    else fs.unlinkSync(DEFAULT_PROFILE_PATHS.legacyCredentialsFile);
  }
}

/** What credentials.json has. Null when it is there but damaged: then it is not
 *  written, because nobody knows what would be lost. */
function readLegacyFile(): Record<string, unknown> | null {
  if (!fs.existsSync(LEGACY_CREDENTIALS_FILE)) return {};
  const saved = readJson<unknown>(LEGACY_CREDENTIALS_FILE);
  return saved && typeof saved === 'object' && !Array.isArray(saved) ? (saved as Record<string, unknown>) : null;
}

export interface ResolveOptions {
  /** Explicit profile name override (e.g. from a CLI --profile flag). */
  override?: string;
  /** Logout/removal must work even when the backing VM has disappeared. */
  allowUnavailable?: boolean;
}

export interface ResolvedProfile {
  name: string;
  profile: Profile;
}

/**
 * Pick which profile applies. Precedence: override > APPLIANCE_PROFILE env > activeProfile.
 * Returns null when the resolved name doesn't match an existing profile, or
 * when the store is empty and no override is provided.
 */
export function resolveProfile(file: ProfilesFile, opts: ResolveOptions = {}): ResolvedProfile | null {
  const name = opts.override ?? process.env.APPLIANCE_PROFILE ?? file.activeProfile ?? null;
  if (!name) return null;
  const profile = file.profiles[name];
  if (!profile) return null;
  if (!opts.allowUnavailable && microVmGone(name, undefined, profile.apiUrl)) {
    throw new Error(`Cluster "${name}" is unreachable: its microVM is gone. Run appliance cluster rm ${name}.`);
  }
  return { name, profile };
}

/**
 * Upsert a profile and (optionally) make it active. The legacy credentials.json
 * is updated if the saved profile is now active. When a write fails, all that
 * was written before is put back, except over a stored key that was damaged.
 */
export function upsertProfile(
  name: string,
  profile: Profile,
  opts: { makeActive?: boolean } = {}
): { credentialWriteFailed: boolean } {
  return withProfilesLock(() => {
    const file = readProfilesToChange();
    const mayReplaceOldLogin = isOldLoginInProfiles(file);
    const existing = file.profiles[name];
    const merged: Profile = {
      ...existing,
      ...profile,
      createdAt: existing?.createdAt ?? profile.createdAt ?? new Date().toISOString(),
    };
    const isActive = willBeActive(file, [name], opts.makeActive);
    const restore = keepFiles(isActive && mayReplaceOldLogin);
    succeeds(() => restore.push(keepProfileCredential(name, merged)));
    try {
      const persisted = persistProfileCredential(name, merged);
      file.profiles[name] = persisted.profile;
      if (isActive) {
        file.activeProfile = name;
        writeProfilesLocked(file, mayReplaceOldLogin);
      } else atomicWriteJson(PROFILES_FILE, file);
      return { credentialWriteFailed: persisted.credentialWriteFailed };
    } catch (cause) {
      restore.reverse().forEach(succeeds);
      throw cause;
    }
  });
}

/** Whether one of these profiles is the active one after a save. Only then is
 *  credentials.json, the copy of its login, changed. */
const willBeActive = (file: ProfilesFile, names: readonly string[], makeActive?: boolean) =>
  !!makeActive || file.activeProfile === null || names.includes(file.activeProfile);

/** Whether a profile has this login now, read from the place where it was saved. */
export function isSavedLogin(name: string, { apiUrl, keyId, secret }: KeychainApiKey & { apiUrl: string }): boolean {
  const profile = readProfilesStrict().profiles[name];
  if (profile?.apiUrl !== apiUrl || profile.keyId !== keyId) return false;
  return profile.secret ? profile.secret === secret : hasKey(savedCredentials(name, profile), keyId, secret);
}

const hasKey = (saved: SavedCredential[], keyId?: string, secret?: string) =>
  saved.some(({ key }) => key?.keyId === keyId && key?.secret === secret);

/** The logins that a key of a VM is saved to, as they are at one moment. */
export interface VmLogins {
  file: ProfilesFile;
  /** For each of the VM's profiles, its keys in every place. Null when the
   *  credential store does not give them. */
  keys: Record<string, SavedCredential[] | null>;
  /** All that is saved for each of these profiles, to compare. */
  states: Record<string, string>;
}

/** Changes nothing. Read it before a key is checked, for `saveVmLogins`. */
export function readVmLogins(vm: string): VmLogins {
  const file = readProfilesStrict();
  return { file, ...readLogins(file, profilesForVm(vm)) };
}

function readLogins(file: ProfilesFile, names: readonly string[]): Omit<VmLogins, 'file'> {
  const logins: Omit<VmLogins, 'file'> = { keys: {}, states: {} };
  for (const name of names) {
    const { apiUrl, keyId, secret, managed } = file.profiles[name] ?? { keyId: '', secret: '', managed: 'cli' };
    try {
      logins.keys[name] = savedCredentials(name, { keyId, secret, managed });
    } catch {
      logins.keys[name] = null;
    }
    logins.states[name] = JSON.stringify([apiUrl, keyId, secret, managed, logins.keys[name]]);
  }
  return logins;
}

/**
 * The only way to save keys of a VM. All profiles are checked under the lock
 * first, and none is changed when one of them is a login to another server, is
 * not as it was `seen`, or has a key that cannot be read or that is of no profile. When a write fails,
 * all that was written before is put back. `outcome` says for an error what
 * that leaves. With `storeOnly`, a credential store that refuses a key is an
 * error too: the key does not go to the file in its place.
 */
export function saveVmLogins(
  vm: string,
  apiUrl: string,
  keys: ReadonlyMap<string, KeychainApiKey>,
  seen: VmLogins,
  options: { outcome: string; managed?: Profile['managed']; makeActive?: boolean; storeOnly?: boolean }
): { credentialWriteFailed: boolean } {
  return withProfilesLock(() => {
    const now = readVmLogins(vm);
    const { file } = now;
    const names = [...keys.keys()];
    if (names.some((name) => !(name in now.states)))
      throw new Error(`Not a profile of the VM '${vm}': ${names.join(', ')}`);
    checkVmLogins(vm, file, options.outcome, names);
    const unreadable = names.find((name) => now.keys[name]?.every(({ key }) => key) !== true);
    if (unreadable) {
      throw new Error(`The saved key of the profile '${unreadable}' cannot be read. ${options.outcome}`);
    }
    // Also the logins that are not saved now: what to save depended on them.
    if (Object.keys(now.states).some((name) => now.states[name] !== seen.states[name])) {
      throw new Error(
        `Another program has just changed the saved login of the VM '${vm}'. ${options.outcome} Run this again.`
      );
    }

    for (const [name, { keyId, secret }] of keys) {
      const saved = now.keys[name] ?? [];
      if (file.profiles[name] || saved.every(({ key }) => key?.keyId === keyId && key.secret === secret)) continue;
      throw new Error(`The login '${name}' was not saved: ${keyWithoutProfile(name, saved)} ${options.outcome}`);
    }

    const mayReplaceOldLogin = isOldLoginInProfiles(file);
    const isActive = willBeActive(file, names, options.makeActive);
    const restore = keepFiles(isActive && mayReplaceOldLogin);
    let credentialWriteFailed = false;
    try {
      for (const [name, { keyId, secret }] of keys) {
        const existing = file.profiles[name];
        const managed = options.managed ?? existing?.managed ?? 'cli';
        const createdAt = existing?.createdAt ?? new Date().toISOString();
        const profile: Profile = { ...existing, apiUrl, keyId, secret, managed, createdAt };
        if (isStored(name, profile)) {
          file.profiles[name] = { ...profile, secret: '' };
        } else {
          restore.push(keepProfileCredential(name, profile));
          const persisted = persistProfileCredential(name, profile);
          if (persisted.credentialWriteFailed && options.storeOnly) {
            throw new Error(`The credential store refused the key of '${name}'.`);
          }
          credentialWriteFailed ||= persisted.credentialWriteFailed;
          file.profiles[name] = persisted.profile;
        }
        if (options.makeActive || file.activeProfile === null) file.activeProfile = name;
      }
      // credentials.json is a copy of the active profile, and stays as it is for another.
      if (isActive) writeProfilesLocked(file, mayReplaceOldLogin);
      else atomicWriteJson(PROFILES_FILE, file);
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      const isRestored = restore.reverse().map(succeeds).every(Boolean);
      const rest = isRestored ? '' : ' The saved login could not be put back as it was: run this again to repair it.';
      throw new Error(`${reason.replace(/\.?$/, '.')} ${options.outcome}${rest}`);
    }
    return { credentialWriteFailed };
  });
}

export const keyWithoutProfile = (name: string, saved: SavedCredential[]): string =>
  `${saved[0]?.place} has a key with this name, but no profile says which server it is for. ` +
  `If you do not need that key, remove it with \`appliance profile remove ${name}\`.`;

/** Whether the credential store has this key, and no other, for the profile:
 *  then it is not asked to save it. */
function isStored(name: string, { managed, keyId, secret }: Profile): boolean {
  const found = savedCredentials(name, { managed, keyId: '', secret: '' });
  return found.length > 0 && found.every(({ key }) => key?.keyId === keyId && key.secret === secret);
}

/** Returns how to put the files that a save changes back as they are now. */
function keepFiles(withOldLogin: boolean): (() => void)[] {
  return filesToChange(withOldLogin).map(keepFile);
}

const filesToChange = (withOldLogin: boolean) => [PROFILES_FILE, ...(withOldLogin ? [LEGACY_CREDENTIALS_FILE] : [])];

/** Returns how to put a file back as it is now. */
function keepFile(file: string): () => void {
  const read = () => readFileIfAny(file);
  const before = read();
  return () => {
    if (read() === before) return;
    if (before === null) fs.unlinkSync(file);
    else writeSecretFile(file, before);
  };
}

function readFileIfAny(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw unreadable(file);
  }
}

function succeeds(action: () => void): boolean {
  try {
    action();
    return true;
  } catch {
    return false;
  }
}

/** Whether nothing is lost when the login in credentials.json is replaced: it has
 *  none, or a profile has the same key for the same server. A key that cannot be
 *  read is not the same. An old version of the CLI saves only there. */
function isOldLoginInProfiles(file: ProfilesFile): boolean {
  let old: Partial<LegacyCredentials> | null;
  try {
    old = JSON.parse(fs.readFileSync(LEGACY_CREDENTIALS_FILE, 'utf8'));
  } catch (cause) {
    return (cause as NodeJS.ErrnoException).code === 'ENOENT';
  }
  if (!isObject(old)) return false;
  if (!old.secret) return true;
  const { apiUrl, keyId, secret } = old;
  const sameServer = Object.entries(file.profiles).filter(([, profile]) => profile.apiUrl === apiUrl);
  // The credential store is asked last: it can ask the person for access.
  return (
    sameServer.some(([, profile]) => profile.keyId === keyId && profile.secret === secret) ||
    sameServer.some(([name, { managed }]) => {
      try {
        return hasKey(savedCredentials(name, { managed, keyId: '', secret: '' }), keyId, secret);
      } catch {
        return false;
      }
    })
  );
}

/** The logins that a new key is to be saved to. */
export interface LoginsToSave {
  names: readonly string[];
  /** Set when they are the logins of this VM. */
  vm?: string;
  makeActive?: boolean;
  /** They must still be as they were then. */
  seen?: LoginStates;
}

/** What is saved for each login at one moment, to compare. */
export type LoginStates = Readonly<Record<string, string>>;

export const readLoginStates = (names: readonly string[]): LoginStates =>
  readLogins(readProfilesStrict(), names).states;

export const areSameStates = (before: LoginStates, now: LoginStates) =>
  Object.keys(before).every((name) => before[name] === now[name]);

/**
 * Throws when these logins could not be saved now. A server is asked for a new
 * key only after this, because most give one out once. Returns what is saved
 * for them, to compare before the save.
 */
export function checkLoginsCanBeSaved({ names, vm, makeActive, seen }: LoginsToSave): LoginStates {
  return withProfilesLock(() => {
    const file = vm === undefined ? readProfilesToChange() : readProfilesStrict();
    if (vm !== undefined) checkVmLogins(vm, file, 'No key was made.');
    const { keys, states } = readLogins(file, names);
    const locked = names.find((name) => !keys[name]);
    if (locked) {
      throw new Error(
        `The saved key of '${locked}' could not be read, so no key was made. ` +
          'Unlock the credential store of this computer and try again.'
      );
    }
    if (seen && !areSameStates(seen, states)) {
      throw new Error(`The login '${names[0]}' has just been changed, so no key was made. Run this again.`);
    }
    ensureDir();
    for (const target of filesToChange(willBeActive(file, names, makeActive) && isOldLoginInProfiles(file))) {
      if (readFileIfAny(target) === null) continue;
      try {
        fs.accessSync(target, fs.constants.W_OK);
      } catch (cause) {
        // Read-only for its owner: a new file can take its place.
        if ((cause as NodeJS.ErrnoException).code !== 'EACCES') throw cause;
      }
    }
    // In the way that a new key is kept, see new-key.ts.
    const test = `${PROFILES_FILE}.test-${randomUUID()}`;
    writeSecretFile(test, 'test', { replace: false });
    fs.unlinkSync(test);
    checkCredentialStoreTakesKeys();
    return states;
  });
}

/** Give a login of a VM the address that the VM has now. No key is read,
 *  moved or changed, also when there are different ones. */
export function setVmLoginAddress(vm: string, name: string, from: string, to: string): void {
  withProfilesLock(() => {
    checkVmPort(vm, 'Nothing was changed.');
    const file = readProfilesStrict();
    const profile = file.profiles[name];
    if (profile?.apiUrl !== from || !isOwnLogin(from, vm)) {
      throw new Error(`the profile '${name}' is not as it was, so it was not changed — run this again`);
    }
    file.profiles[name] = { ...profile, apiUrl: to };
    atomicWriteJson(DEFAULT_PROFILE_PATHS.profilesFile, file);
    const copy = readJson<LegacyCredentials>(DEFAULT_PROFILE_PATHS.legacyCredentialsFile);
    const isCopy = copy?.apiUrl === from && copy.keyId === profile.keyId && copy.secret === profile.secret;
    if (isCopy) atomicWriteJson(DEFAULT_PROFILE_PATHS.legacyCredentialsFile, { ...copy, apiUrl: to });
  });
}

/**
 * Remove a profile that the person named, and its stored key, also one that has
 * no profile. If it was active, falls back to the first remaining profile (or
 * null when the store is now empty).
 */
export function removeProfile(name: string): boolean {
  return withProfilesLock(() => {
    const file = readProfilesToChange();
    const mayReplaceOldLogin = isOldLoginInProfiles(file);
    const profile = file.profiles[name];
    const hadKey = !profile && hasStoredKey(name);
    deleteProfileCredential(name, profile ?? {});
    if (!profile) return hadKey;
    dropProfile(file, name);
    writeProfilesLocked(file, mayReplaceOldLogin);
    return true;
  });
}

function hasStoredKey(name: string): boolean {
  try {
    return savedCredentials(name, { keyId: '', secret: '' }).length > 0;
  } catch {
    return true;
  }
}

function dropProfile(file: ProfilesFile, name: string): void {
  delete file.profiles[name];
  if (file.activeProfile === name) file.activeProfile = Object.keys(file.profiles)[0] ?? null;
}

/** The logins that go with a VM. Read this before the VM is deleted: it still
 *  has its port then, and the engine removes profiles too. */
export function vmLoginsToRemove(vm: string): VmLogins {
  const logins = readVmLogins(vm);
  const own = profilesForVm(vm).filter((name) => isOwnLogin(logins.file.profiles[name]?.apiUrl, vm));
  return { ...logins, keys: Object.fromEntries(own.map((name) => [name, logins.keys[name]])) };
}

/**
 * Remove the logins of a VM that was deleted, and their stored keys. One that
 * was changed since, or has a key that cannot be read, stays, and so does a
 * stored key that is of no profile.
 */
export function removeVmLogins(vm: string, before: VmLogins): { removed: string[]; kept: string[] } {
  return withProfilesLock(() => {
    const { file } = readVmLogins(vm);
    const mayReplaceOldLogin = isOldLoginInProfiles(file);
    const removed: string[] = [];
    const kept: string[] = [];
    for (const name of Object.keys(before.keys)) {
      const old = before.file.profiles[name]!;
      const profile = file.profiles[name];
      if (profile && JSON.stringify(profile) !== JSON.stringify(old)) {
        kept.push(`the login '${name}' has just been changed, so it was not removed`);
      } else if (!before.keys[name]?.every(({ key }) => key)) {
        kept.push(`the login '${name}' was not removed: its key cannot be read`);
      } else if (
        JSON.stringify(savedCredentials(name, { ...old, secret: '' })) !== JSON.stringify(storedIn(before, name))
      ) {
        kept.push(`the stored key of '${name}' has just been changed, so it was not removed`);
      } else {
        deleteProfileCredential(name, old);
        if (!profile) continue;
        dropProfile(file, name);
        removed.push(name);
      }
    }
    if (removed.length > 0) writeProfilesLocked(file, mayReplaceOldLogin);
    return { removed, kept };
  });
}

const storedIn = (logins: VmLogins, name: string) =>
  logins.keys[name]?.filter(({ place }) => place !== 'profiles.json') ?? [];

/** Switch the active profile. Returns false if the name doesn't exist. */
export function setActiveProfile(name: string): boolean {
  return withProfilesLock(() => {
    const file = readProfilesToChange();
    if (!file.profiles[name]) return false;
    file.activeProfile = name;
    writeProfilesLocked(file, isOldLoginInProfiles(file));
    return true;
  });
}

export const PROFILES_FILE = DEFAULT_PROFILE_PATHS.profilesFile;
export const LEGACY_CREDENTIALS_FILE = DEFAULT_PROFILE_PATHS.legacyCredentialsFile;
