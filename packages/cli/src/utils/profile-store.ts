import { microVmGone } from './cluster-gc.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { ensurePrivateDirectory, writeSecretFile } from './fs-acl.js';
import {
  CREDENTIAL_STORE_SCHEMA,
  deleteProfileCredential,
  migrateWindowsCredentialFiles,
  persistProfileCredential,
} from './credential-store.js';
import { withProfilesLock as withProfilesFileLock } from './profiles-lock.js';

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

function atomicWriteJson(p: string, value: unknown): void {
  writeSecretFile(p, JSON.stringify(value, null, 2));
}

/**
 * Write the profiles file and mirror the active profile (if any) to the
 * legacy credentials.json so the pre-multi-profile CLI keeps reading the
 * same set after a downgrade.
 */
export function writeProfiles(file: ProfilesFile): void {
  return withProfilesLock(() => writeProfilesLocked(file));
}

function writeProfilesLocked(file: ProfilesFile): void {
  ensureDir();
  atomicWriteJson(DEFAULT_PROFILE_PATHS.profilesFile, file);

  const active = file.activeProfile ? file.profiles[file.activeProfile] : undefined;
  if (active) {
    const legacy: LegacyCredentials = {
      apiUrl: active.apiUrl,
      keyId: active.keyId,
      secret: active.secret,
    };
    const existing = readJson<Record<string, unknown>>(DEFAULT_PROFILE_PATHS.legacyCredentialsFile) ?? {};
    atomicWriteJson(DEFAULT_PROFILE_PATHS.legacyCredentialsFile, { ...existing, ...legacy });
  } else if (fs.existsSync(DEFAULT_PROFILE_PATHS.legacyCredentialsFile)) {
    const existing = readJson<Record<string, unknown>>(DEFAULT_PROFILE_PATHS.legacyCredentialsFile) ?? {};
    delete existing.apiUrl;
    delete existing.keyId;
    delete existing.secret;
    if (Object.keys(existing).length) atomicWriteJson(DEFAULT_PROFILE_PATHS.legacyCredentialsFile, existing);
    else fs.unlinkSync(DEFAULT_PROFILE_PATHS.legacyCredentialsFile);
  }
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
 * is updated if the saved profile is now active.
 */
export function upsertProfile(
  name: string,
  profile: Profile,
  opts: { makeActive?: boolean } = {}
): { credentialWriteFailed: boolean } {
  return withProfilesLock(() => {
    const file = readProfiles();
    const existing = file.profiles[name];
    const merged: Profile = {
      ...existing,
      ...profile,
      createdAt: existing?.createdAt ?? profile.createdAt ?? new Date().toISOString(),
    };
    const persisted = persistProfileCredential(name, merged);
    file.profiles[name] = persisted.profile;
    if (opts.makeActive || file.activeProfile === null) {
      file.activeProfile = name;
    }
    writeProfiles(file);
    return { credentialWriteFailed: persisted.credentialWriteFailed };
  });
}

/**
 * Save one key to several profiles, with a single write of the file. Unlike
 * `upsertProfile`, a credential store that refuses the key is an error: the
 * key does not go to the file in its place.
 */
export function saveKeyToProfiles(names: string[], key: Pick<Profile, 'apiUrl' | 'keyId' | 'secret'>): void {
  withProfilesLock(() => {
    const file = readProfiles({ migrateCredentials: false });
    for (const name of names) {
      const createdAt = new Date().toISOString();
      const persisted = persistProfileCredential(name, { managed: 'cli', createdAt, ...file.profiles[name], ...key });
      if (persisted.credentialWriteFailed) throw new Error(`The credential store refused the key of '${name}'.`);
      file.profiles[name] = persisted.profile;
    }
    file.activeProfile ??= names[0];
    writeProfiles(file);
  });
}

/**
 * Remove a profile. If it was active, falls back to the first remaining
 * profile (or null when the store is now empty).
 */
export function removeProfile(name: string): boolean {
  return withProfilesLock(() => {
    const file = readProfiles();
    const profile = file.profiles[name];
    // The engine may have removed the profile already, when it deleted the VM.
    // Its key in the Credential Manager would clash with that of a new VM.
    deleteProfileCredential(name, profile ?? {});
    if (!profile) return false;
    delete file.profiles[name];
    if (file.activeProfile === name) {
      const next = Object.keys(file.profiles)[0] ?? null;
      file.activeProfile = next;
    }
    writeProfiles(file);
    return true;
  });
}

/** Switch the active profile. Returns false if the name doesn't exist. */
export function setActiveProfile(name: string): boolean {
  return withProfilesLock(() => {
    const file = readProfiles();
    if (!file.profiles[name]) return false;
    file.activeProfile = name;
    writeProfiles(file);
    return true;
  });
}

export const PROFILES_FILE = DEFAULT_PROFILE_PATHS.profilesFile;
export const LEGACY_CREDENTIALS_FILE = DEFAULT_PROFILE_PATHS.legacyCredentialsFile;
