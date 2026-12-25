import * as fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { select } from '@inquirer/prompts';
import { apiServerUrlForHostPort } from '@appliance.sh/helper';
import type { ApiKeyRole } from '@appliance.sh/sdk';
import { probeProfileCredential, resolveProfileSecret } from './credential-store.js';
import {
  DEFAULT_VM_NAME,
  LEGACY_MICROVM_PROFILE,
  profileForVm,
  readVmBootstrapToken,
  resolveVmBinary,
  restartAdvice,
  vmPorts,
  type EngineVmStatus,
} from './microvm-up.js';
import { PROFILES_FILE, readProfiles, upsertProfile, withProfilesLock } from './profile-store.js';
import { probeSigned, resolveVmProfile } from './runtime-doctor.js';
import { runVmCapture } from './sandbox.js';

// `appliance vm recover-key`. The server in a VM makes a first key only while
// it has none. When this computer has lost that key, the VM still has it on
// its disk, and only the owner of the VM can read it there.
//
// The key must never be shown: not in output, an error text or a command
// line. So no error here passes on what the VM or a file said.

/** Where the server in a VM keeps its keys, one JSON file each. */
export const VM_KEYS_DIR = '/persist/appliance-data/api-keys';

/** Print every key file on a line of its own. */
export function readKeysScript(dir = VM_KEYS_DIR): string {
  return `for f in ${dir}/*.json; do if [ -f "$f" ]; then cat "$f" && echo || exit 1; fi; done`;
}

export interface VmKey {
  id: string;
  name: string;
  secret: string;
  createdAt: string;
  lastUsedAt?: string;
  role?: ApiKeyRole;
}

/** The keys in the VM's answer, the last used first. Null when one of them
 *  is not what the server stores. */
export function parseKeys(output: string): VmKey[] | null {
  let keys: VmKey[];
  try {
    keys = output
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as VmKey);
  } catch {
    return null;
  }
  const complete = (key: VmKey | null) =>
    [key?.id, key?.name, key?.secret, key?.createdAt].every((value) => value && typeof value === 'string');
  if (!keys.every(complete)) return null;
  const used = (key: VmKey) => key.lastUsedAt ?? key.createdAt;
  return keys.sort((a, b) => used(b).localeCompare(used(a)));
}

/** A key without its secret. The name can come from someone else. */
function describeKey(key: VmKey): string {
  const day = (date: string) => date.slice(0, 10);
  const role = key.role === 'member' ? ', limited access' : '';
  const text = `${key.name} (made ${day(key.createdAt)}, ${key.lastUsedAt ? `last used ${day(key.lastUsedAt)}` : 'never used'}${role})`;
  return text.replace(/\p{Cc}/gu, '');
}

export interface RecoverKeyDeps {
  status(name: string): EngineVmStatus | null;
  /** Null when the VM did not give a whole answer. */
  readKeys(name: string): string | null;
  probe: typeof probeSigned;
  /** Null without a terminal to ask in. */
  choose: ((name: string, keys: VmKey[]) => Promise<string>) | null;
}

const defaultDeps = (): RecoverKeyDeps => ({
  status(name) {
    try {
      return JSON.parse(runVmCapture(['status', name]).stdout) as EngineVmStatus;
    } catch {
      return null;
    }
  },
  readKeys(name) {
    // The engine gives up after `--within` seconds, before this does.
    const args = ['shell', name, '--root', '--within', '30', '--', readKeysScript()];
    const engine = resolveVmBinary();
    const read = engine && spawnSync(engine, args, { encoding: 'utf8', timeout: 40_000, windowsHide: true });
    return read && read.status === 0 ? read.stdout : null;
  },
  probe: probeSigned,
  choose:
    process.stdin.isTTY && process.stdout.isTTY
      ? (name, keys) =>
          select({
            message: `Which key of the VM '${name}' do you want to save on this computer?`,
            choices: keys.map((key) => ({ name: describeKey(key), value: key.id })),
          })
      : null,
});

/** Save a key that the VM still has to this computer. Returns what to tell
 *  the person; every error leaves the saved keys as they were. */
export async function recoverKey(name: string, keyId?: string, deps = defaultDeps()): Promise<string> {
  const start = `\`appliance vm up --cluster --name ${name}\``;
  const status = deps.status(name);
  if (!status) throw new Error(`Could not find out if the VM '${name}' is running. Nothing was changed.`);
  if (!status.exists) throw new Error(`There is no VM named '${name}'.`);
  if (!status.running) throw new Error(`The VM '${name}' is not running. Start it with ${start}, then try again.`);

  const url = apiServerUrlForHostPort(status.hostPort ?? vmPorts(name).hostPort);
  const silent = `The server in the VM '${name}' does not answer. Wait a minute and try again, or start it with ${start}.`;

  checkProfilesFile();
  const before = savedKey(name);
  if (before?.secret) {
    const answer = await deps.probe(url, before.keyId, before.secret);
    if (answer.kind === 'ok') return `The saved key for the VM '${name}' works. Nothing was changed.`;
    if (!refused(answer)) throw new Error(silent);
  }

  const keys = parseKeys(deps.readKeys(name) ?? 'no answer');
  if (!keys) throw new Error(`Could not read the keys in the VM '${name}'. Nothing was changed.`);
  if (keys.length === 0) {
    const make = canMakeKey(name) ? `Make one with ${start}.` : `${restartAdvice(name)} This makes one.`;
    throw new Error(`The VM '${name}' has no key yet. ${make}`);
  }

  const listed = (some: VmKey[]) => some.map((key) => `  ${key.id}  ${describeKey(key)}`).join('\n');
  let id = keyId ?? (keys.length === 1 ? keys[0].id : undefined);
  if (!id) {
    if (!deps.choose)
      throw new Error(`The VM '${name}' has ${keys.length} keys. Choose one with --key <id>:\n${listed(keys)}`);
    id = await deps.choose(name, keys);
  }
  const key = keys.find((candidate) => candidate.id === id);
  if (!key) throw new Error(`The VM '${name}' has no key with this id. It has:\n${listed(keys)}`);

  // The key is from this VM's disk, so a server that accepts it is this VM's.
  const answer = await deps.probe(url, key.id, key.secret);
  if (refused(answer)) {
    const accepted: VmKey[] = [];
    for (const other of keys.filter((candidate) => candidate !== key)) {
      const second = await deps.probe(url, other.id, other.secret);
      if (second.kind === 'ok') accepted.push(other);
      else if (!refused(second)) throw new Error(silent);
    }
    if (accepted.length > 0) {
      throw new Error(
        `The VM '${name}' refused this key, so it was not saved. Choose one that it accepts with --key <id>:\n${listed(accepted)}`
      );
    }
    throw new Error(
      `The VM '${name}' refuses every key that it has, so none was saved. ${restartAdvice(name)} Then run this again.\n` +
        `If it still refuses them, the last resort is a new VM: \`appliance vm reset --name ${name}\`. ` +
        'This deletes all apps and data in the VM.'
    );
  }
  if (answer.kind !== 'ok') throw new Error(silent);

  const profiles = name === DEFAULT_VM_NAME ? [profileForVm(name), LEGACY_MICROVM_PROFILE] : [profileForVm(name)];
  withProfilesLock(() => {
    checkProfilesFile();
    const now = savedKey(name);
    if (now?.keyId !== before?.keyId || now?.secret !== before?.secret) {
      throw new Error(
        `Another program has just saved a key for the VM '${name}'. Nothing was changed. Run this again to check that key.`
      );
    }
    const known = readProfiles().profiles;
    try {
      for (const profile of profiles) {
        const managed = known[profile]?.managed ?? 'cli';
        upsertProfile(profile, { apiUrl: url, keyId: key.id, secret: key.secret, managed });
      }
      if (savedKey(name)?.secret !== key.secret) throw new Error('A different key was read back.');
    } catch (cause) {
      throw new Error(
        `The key works, but it could not be saved: ${reason(cause)} The VM still has it, so you can try again.`
      );
    }
  });
  return `Saved the key ${describeKey(key)} for the VM '${name}' to the profile '${profiles[0]}'.`;
}

function canMakeKey(name: string): boolean {
  try {
    return readVmBootstrapToken(name) !== '';
  } catch {
    return false;
  }
}

function refused(answer: Awaited<ReturnType<typeof probeSigned>>): boolean {
  return answer.kind === 'http' && answer.status === 401;
}

/** The key saved for the VM, without a secret when that is lost. One that is
 *  there but cannot be read now is an error, so that it is never replaced. */
function savedKey(name: string): { keyId: string; secret: string } | null {
  const saved = resolveVmProfile(name);
  if (!saved) return null;
  const { state } = probeProfileCredential(saved.name, saved.profile);
  if (state === 'malformed') return { keyId: saved.profile.keyId, secret: '' };
  if (state === 'denied' || state === 'helper-missing') {
    throw new Error(
      `Could not read the saved key for the VM '${name}', so nothing was changed. Run \`appliance doctor --vm ${name}\` to find out why.`
    );
  }
  return resolveProfileSecret(saved.name, saved.profile);
}

/** A damaged file reads as an empty one, and saving would then drop every
 *  other key in it. */
function checkProfilesFile(): void {
  try {
    const file = JSON.parse(fs.readFileSync(PROFILES_FILE, 'utf8')) as { profiles?: unknown } | null;
    if (file?.profiles && typeof file.profiles === 'object') return;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return;
  }
  throw new Error(
    `Could not read ${PROFILES_FILE}, so nothing was changed. Repair this file or move it away, then try again.`
  );
}

function reason(cause: unknown): string {
  const text = cause instanceof Error ? cause.message : String(cause);
  return /[.!?]$/.test(text) ? text : `${text}.`;
}
